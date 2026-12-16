// A scheduled run that fails with nobody there is tried again by itself. People are
// told when a try succeeds or the tries run out, not after each one. Microsoft's
// identity service, Claude and the mail server are local stand-ins; the runner and
// the server are the real ones.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import httpLib from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { SMTPServer } from 'smtp-server';
import { outside, startOutside } from './fake-keyless.js';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { createServer } = await import('../src/server/server.js');
const { withOrgJob } = await import('../src/server/db.js');

const freePort = async () => {
  const probe = httpLib.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
};
const port = await freePort();
const base = `http://localhost:${port}`;
const http = createServer(createApp(), base).listen(port, '127.0.0.1');
await new Promise<void>((r) => http.once('listening', () => r()));
const world = await startOutside();

const mail = [] as { to: string[]; subject: string; raw: string }[];
const smtp = new SMTPServer({
  disabledCommands: ['STARTTLS', 'AUTH'], authOptional: true, logger: false,
  onData(stream, session, done) {
    let raw = '';
    stream.on('data', (d) => (raw += d));
    // Mail wraps long lines with "=" at the end; put them back together so a sentence can be matched whole.
    stream.on('end', () => (mail.push({ to: session.envelope.rcptTo.map((r) => r.address), subject: /^Subject: (.*)$/m.exec(raw)?.[1] ?? '', raw: raw.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) }), done()));
  },
});
const smtpPort = await freePort();
await new Promise<void>((r) => smtp.listen(smtpPort, '127.0.0.1', () => r()));

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-retry-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-retry-out-'));
const share = mkdtempSync(path.join(os.tmpdir(), 'e2e-retry-share-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
process.env.END2END_IMDS_URL = `${world.url}/metadata/identity/oauth2/token`;
process.env.ANTHROPIC_BASE_URL = world.url;
process.env.END2END_RETRY_MS = '5';
// The wait between tries, shortened from minutes to a moment.
process.env.END2END_RETRY_WAIT_MS = '30';
delete process.env.IDENTITY_ENDPOINT;
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const schedule = await import('../runner/src/schedule.js');
const scheduler = await import('../runner/src/scheduler.js');
const retry = await import('../runner/src/retry.js');
const websettings = await import('../runner/src/websettings.js');
const notifier = await import('../runner/src/notify.js');
const { runUnattended } = await import('../runner/src/unattended.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await new Promise<void>((r) => smtp.close(() => r()));
  await world.close();
  await pool.end();
  for (const d of [home, delivered, share]) rmSync(d, { recursive: true, force: true });
});

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const web = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const SKILL = zipSync({
  'SKILL.md': strToU8('---\nname: ledger-summary\ndescription: Totals the general ledger for a month.\n---\n\n# Ledger summary\n\nRun scripts/summarize.py on actuals.csv, then deliver report.txt.\n'),
  'scripts/summarize.py': strToU8(`import csv, sys
rows = list(csv.DictReader(open(sys.argv[1], newline='', encoding='utf-8')))
open('report.txt', 'w').write('Ledger total: %.2f\\n' % sum(float(r['amount']) for r in rows))
print('rows', len(rows))
`),
});
const KEYLESS = {
  identity_source: 'azure', audience: 'api://1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901', organization_id: '9a8b7c6d-5e4f-4321-8765-0123456789ab',
  federation_rule_id: 'fdrl_01TestRule', service_account_id: 'svac_01TestAccount', workspace_id: '', model: 'claude-sonnet-5-5',
};
const MONTHLY = { cadence: 'monthly', day: 3, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' };
const FILE = path.join(share, 'actuals.csv');
const JOB = (extra: Record<string, unknown> = {}) => ({
  name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [{ name: 'actuals', kind: 'file', path: FILE }], schedule: MONTHLY,
  notify: [{ kind: 'email', to: ['ops@copperline.test'] }], ...extra,
});
const goodRun = (turn: number) =>
  turn === 0 ? { text: 'Starting.', tools: [{ name: 'run_script', input: { script: 'scripts/summarize.py', args: ['actuals.csv'] } }] }
  : { tools: [{ name: 'finish_run', input: { status: 'succeeded', outputs: ['report.txt'] } }] };
const COMPUTER = os.hostname();
let admin = '';
let orgId = '';
let skillId = '';
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const runsOf = async () => (await (await web(admin, 'GET', '/api/runs')).json()).runs as Record<string, any>[];
const machineJob = async () => (await (await web(admin, 'GET', '/api/runners')).json()).runners[0].jobs.find((j: { name: string }) => j.name === 'ledger');
const theFile = (there: boolean) => (there ? writeFileSync(FILE, 'account,amount\n4000 Revenue,1250.50\n5000 COGS,-410.25\n') : rmSync(FILE, { force: true }));
/** Make the job due as if its scheduled time had just passed, and forget any try that was waiting. */
const makeDue = (at = '2026-12-03T12:00:00.000Z') => {
  retry.clearRetry('ledger');
  const job = jobs.getJob('ledger');
  schedule.saveScheduleState('ledger', { ...schedule.scheduleState('ledger', job.schedule!, new Date()), next_run_at: at });
};
/** One look by the scheduler, a minute from now: late enough for a waiting try, far too early for next month's run. */
const look = () => scheduler.tick(new Date(Date.now() + 60_000));
const first = () => scheduler.tick(new Date('2026-12-03T12:00:30Z'));

test('setup: a published skill, keyless sign-in, a signed-in machine that can send mail, and a monthly job whose file has not arrived', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  skillId = (await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: SKILL })).json()).skillId;
  assert.equal((await web(admin, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 200);
  assert.equal((await web(admin, 'PUT', '/api/keyless', KEYLESS)).status, 200);
  const link = await auth.beginSignIn();
  const request = new URL((await fetch(link, { redirect: 'manual' })).headers.get('location')!, base).searchParams.get('request')!;
  await fetch((await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json()).redirect);
  await skills.syncSkills();
  notifier.saveMail({ host: '127.0.0.1', port: smtpPort, from: 'reports@copperline.test' });
  jobs.saveJob(JOB());
  outside.reset();
  outside.script = goodRun;
});

test('the rule: two more tries 15 minutes apart unless the job file says otherwise, and a bad rule is refused', () => {
  assert.deepEqual(retry.retryPolicy(jobs.getJob('ledger')), { times: 2, wait_minutes: 15 });
  assert.equal(retry.describeRetry(retry.retryPolicy(jobs.getJob('ledger'))), 'a failed run is tried 2 more times, 15 minutes apart');
  assert.deepEqual(jobs.saveJob(JOB({ retry: { times: 4, wait_minutes: 30 } })).retry, { times: 4, wait_minutes: 30 });
  assert.deepEqual(jobs.saveJob(JOB({ retry: false })).retry, { times: 0, wait_minutes: 15 });
  assert.equal(retry.describeRetry({ times: 0, wait_minutes: 15 }), 'a failed run is not tried again');
  for (const bad of [{ times: 6 }, { times: -1 }, { times: 1, wait_minutes: 0 }, { times: 1, wait_minutes: 721 }, { times: 1.5 }, 'often', true]) {
    assert.throws(() => jobs.saveJob(JOB({ retry: bad })), /"retry" says what happens when a scheduled run fails/, JSON.stringify(bad));
  }
  jobs.saveJob(JOB());

  // When another try follows, and when it does not.
  const at = new Date('2026-12-03T12:00:00Z');
  const a = { n: 1, of: 3, wait_minutes: 15, before: '2027-01-03T12:00:00.000Z', key: 'k' };
  delete process.env.END2END_RETRY_WAIT_MS;
  assert.deepEqual(retry.planRetry('ledger', '2026-11', a, false, 'why', at), { retry_at: '2026-12-03T12:15:00.000Z' });
  assert.deepEqual({ ...retry.pendingRetry('ledger') }, { key: 'k', period: '2026-11', attempt: 2, of: 3, at: '2026-12-03T12:15:00.000Z', failed_at: at.toISOString(), reason: 'why' });
  assert.deepEqual(retry.planRetry('ledger', '2026-11', { ...a, n: 3 }, false, 'why', at), { retry_at: null, why_not: 'last try' });
  assert.equal(retry.pendingRetry('ledger'), null, 'nothing is left waiting once the tries are used up');
  assert.deepEqual(retry.planRetry('ledger', '2026-11', a, true, 'why', at), { retry_at: null, why_not: 'needs a person' });
  assert.deepEqual(retry.planRetry('ledger', '2026-11', { ...a, before: '2026-12-03T12:10:00.000Z' }, false, 'why', at), { retry_at: null, why_not: 'next run first' });
  assert.deepEqual(retry.planRetry('ledger', '2026-11', { ...a, of: 1 }, false, 'why', at), { retry_at: null, why_not: 'not tried again' });
  assert.deepEqual(retry.planRetry('ledger', '2026-11', undefined, false, 'why', at), { retry_at: null }, 'a run a person started is theirs to try again');
  process.env.END2END_RETRY_WAIT_MS = '30';
});

test('the first try fails: nobody is told yet, end2end shows "try 1 of 3" and when the next one starts', async () => {
  theFile(false);
  makeDue();
  mail.length = 0;
  await first();
  assert.equal(mail.length, 0, 'no failure message while another try is coming');
  const waiting = retry.pendingRetry('ledger')!;
  assert.deepEqual({ period: waiting.period, attempt: waiting.attempt, of: waiting.of }, { period: '2026-11', attempt: 2, of: 3 });
  assert.match(waiting.reason, /there is no file at/, 'the full reason, with its folder, stays on the machine');
  const [run] = await runsOf();
  assert.deepEqual({ status: run!.status, attempt: run!.attempt, tries: run!.tries, retry: run!.retry_at, retried: run!.retried, notified: run!.notified }, { status: 'failed', attempt: 1, tries: 3, retry: waiting.at, retried: false, notified: [] });
  assert.equal(run!.error, 'actuals: the file actuals.csv was not found in the folder the job points to.');
  const job = await machineJob();
  assert.deepEqual(job.retry, { attempt: 2, of: 3, at: waiting.at });
  assert.deepEqual(job.settings.retry, { times: 2, wait_minutes: 15 });
  assert.ok(new Date(job.next_run_at) > new Date('2026-12-15T00:00:00Z'), 'the schedule itself has moved on to next month');
  assert.ok(!JSON.stringify(await inOrg('select jobs from runners')).includes('there is no file'), 'the reason is not in the check-in');

  // Before the wait is over, nothing runs.
  await scheduler.tick(new Date(new Date(waiting.at).getTime() - 5));
  assert.equal((await runsOf()).length, 1);
});

test('the second try fails too, the file arrives, and the third try succeeds: one message, and it says which try', async () => {
  await look();
  assert.equal(mail.length, 0);
  assert.equal(retry.pendingRetry('ledger')!.attempt, 3);
  theFile(true);
  await look();
  assert.equal(retry.pendingRetry('ledger'), null);
  assert.equal(mail.length, 1, 'one message for three tries');
  assert.equal(mail[0]!.subject, '[end2end] ledger: finished for 2026-11');
  assert.match(mail[0]!.raw, /Result: Succeeded on try 3 of 3/);
  const runs = await runsOf();
  assert.deepEqual(runs.map((r) => [r.status, r.attempt, r.tries, Boolean(r.retry_at), r.retried, r.period]), [['succeeded', 3, 3, false, false, '2026-11'], ['failed', 2, 3, true, true, '2026-11'], ['failed', 1, 3, true, true, '2026-11']]);
  assert.equal(readFileSync(path.join(delivered, 'report.txt'), 'utf8'), 'Ledger total: 840.25\n');
  assert.equal((await machineJob()).retry, undefined);
  await look();
  assert.equal((await runsOf()).length, 3, 'a try that succeeded is not tried again');
  const events = await inOrg<{ action: string; detail: Record<string, unknown> }>(`select action, detail from audit_events where action like 'job.run_%' order by seq`);
  assert.deepEqual(events.map((e) => [e.action, e.detail.try, e.detail.next]), [['job.run_failed', '1 of 3', 'will try again'], ['job.run_failed', '2 of 3', 'will try again'], ['job.run_succeeded', '3 of 3', undefined]]);
});

test('the tries run out: three failed runs, and one message after the third', async () => {
  theFile(false);
  makeDue();
  mail.length = 0;
  await first();
  await look();
  assert.equal(mail.length, 0);
  await look();
  assert.equal(mail.length, 1);
  assert.equal(mail[0]!.subject, '[end2end] ledger: failed for 2026-11 after 3 tries');
  assert.match(mail[0]!.raw, /Tries: Try 3 of 3\. No more tries\./);
  assert.match(mail[0]!.raw, /Reason: actuals: there is no file at/);
  assert.equal(retry.pendingRetry('ledger'), null);
  const runs = (await runsOf()).slice(0, 3);
  assert.deepEqual(runs.map((r) => [r.status, r.attempt, Boolean(r.retry_at), r.notified.length]), [['failed', 3, false, 1], ['failed', 2, true, 0], ['failed', 1, true, 0]]);
  await look();
  assert.equal((await runsOf()).length, 6, 'nothing more happens until the next scheduled time');
  const last = (await inOrg<{ detail: Record<string, unknown> }>(`select detail from audit_events where action = 'job.run_failed' order by seq desc limit 1`))[0]!.detail;
  assert.deepEqual({ try: last.try, next: last.next }, { try: '3 of 3', next: 'not tried again' });
});

test('a failure that waiting cannot fix is not tried again, and people hear at once', async () => {
  theFile(true);
  // Keyless sign-in is taken away: an admin has to put it back.
  assert.equal((await web(admin, 'DELETE', '/api/keyless')).status, 200);
  makeDue();
  mail.length = 0;
  let before = (await runsOf()).length;
  await first();
  assert.equal(mail.length, 1);
  assert.equal(mail[0]!.subject, '[end2end] ledger: failed for 2026-11');
  assert.match(mail[0]!.raw, /Tries: Try 1 of 3\. Not tried again: waiting will not fix this, someone has to\./);
  assert.equal(retry.pendingRetry('ledger'), null);
  let runs = await runsOf();
  assert.equal(runs.length, before + 1);
  assert.deepEqual({ attempt: runs[0]!.attempt, tries: runs[0]!.tries, retry: runs[0]!.retry_at }, { attempt: 1, tries: 3, retry: null });
  assert.equal((await web(admin, 'PUT', '/api/keyless', KEYLESS)).status, 200);

  // The skill is restricted to nobody, so this machine may no longer run it.
  assert.equal((await web(admin, 'PUT', `/api/skills/${skillId}/access`, { mode: 'restricted', teamIds: [], userIds: [] })).status, 200);
  makeDue();
  mail.length = 0;
  before = (await runsOf()).length;
  await first();
  assert.equal(mail.length, 1, 'a skill that is gone must not fail in silence');
  assert.match(mail[0]!.raw, /Result: Failed before it started/);
  assert.match(mail[0]!.raw, /There is no skill named "ledger-summary" on this computer/);
  assert.match(mail[0]!.raw, /Not tried again: waiting will not fix this/);
  assert.equal(retry.pendingRetry('ledger'), null);
  assert.equal((await runsOf()).length, before, 'with no copy of the skill there is no version to report a run against');
  assert.equal((await web(admin, 'PUT', `/api/skills/${skillId}/access`, { mode: 'everyone' })).status, 200);
  await skills.syncSkills();
});

test('with retries turned off, and for a run a person started, a failure is told at once', async () => {
  theFile(false);
  jobs.saveJob(JOB({ retry: false }));
  makeDue();
  mail.length = 0;
  await first();
  assert.equal(mail.length, 1);
  assert.equal(mail[0]!.subject, '[end2end] ledger: failed for 2026-11');
  assert.ok(!/Tries:/.test(mail[0]!.raw), 'a job that never tries again says nothing about tries');
  assert.equal(retry.pendingRetry('ledger'), null);
  const [off] = await runsOf();
  assert.deepEqual({ attempt: off!.attempt, tries: off!.tries, retry: off!.retry_at }, { attempt: 1, tries: 1, retry: null });

  jobs.saveJob(JOB());
  mail.length = 0;
  const out = await runUnattended('ledger', '2026-11', 'person');
  assert.equal(out.status, 'failed');
  assert.equal(mail.length, 1);
  assert.equal(retry.pendingRetry('ledger'), null);
  const [byHand] = await runsOf();
  assert.deepEqual({ trigger: byHand!.trigger, attempt: byHand!.attempt, tries: byHand!.tries }, { trigger: 'person', attempt: 1, tries: 1 });
});

test('a try that is waiting and will not happen is not swallowed: the held-back failure goes out', async () => {
  theFile(false);
  makeDue();
  mail.length = 0;
  await first();
  assert.equal(mail.length, 0);
  assert.ok(retry.pendingRetry('ledger'));

  // Paused: the try waits. It does not run, and it is not dropped.
  writeFileSync(path.join(home, 'jobs', 'ledger', 'job.json'), JSON.stringify({ ...jobs.getJob('ledger'), paused: true }));
  const before = (await runsOf()).length;
  await look();
  assert.equal((await runsOf()).length, before);
  assert.ok(retry.pendingRetry('ledger'));
  await scheduler.checkIn();
  assert.equal((await machineJob()).retry, undefined, 'a paused job is not shown as about to try again');
  writeFileSync(path.join(home, 'jobs', 'ledger', 'job.json'), JSON.stringify({ ...jobs.getJob('ledger'), paused: undefined }));

  // The schedule is changed while the try waits: it belonged to the old schedule.
  jobs.saveJob(JOB({ schedule: { ...MONTHLY, day: 5 } }));
  await look();
  assert.equal((await runsOf()).length, before, 'the old try does not run');
  assert.equal(retry.pendingRetry('ledger'), null);
  assert.equal(mail.length, 1);
  assert.equal(mail[0]!.subject, '[end2end] ledger: failed for 2026-11');
  assert.match(mail[0]!.raw, /Tries: 1 of 3\. Not tried again: the schedule was changed\./);
  assert.match(mail[0]!.raw, /Reason: actuals: there is no file at/);
  await look();
  assert.equal(mail.length, 1, 'told once');

  // The next scheduled time arrives while a try is still waiting: the new run takes over, and the old failure is told.
  jobs.saveJob(JOB());
  makeDue();
  await first();
  mail.length = 0;
  theFile(true);
  const job = jobs.getJob('ledger');
  schedule.saveScheduleState('ledger', { ...schedule.scheduleState('ledger', job.schedule!, new Date()), next_run_at: '2027-01-03T12:00:00.000Z' });
  await scheduler.tick(new Date('2027-01-03T12:00:30Z'));
  assert.deepEqual(mail.map((m) => m.subject), ['[end2end] ledger: failed for 2026-11', '[end2end] ledger: finished for 2026-12']);
  assert.match(mail[0]!.raw, /Not tried again: the next scheduled run is due\./);
  const [fresh] = await runsOf();
  assert.deepEqual({ status: fresh!.status, period: fresh!.period, attempt: fresh!.attempt }, { status: 'succeeded', period: '2026-12', attempt: 1 });
});

test('a waiting try survives a restart, because it is a file', () => {
  retry.planRetry('ledger', '2026-11', { n: 1, of: 3, wait_minutes: 15, before: null, key: JSON.stringify(MONTHLY) }, false, 'the file was late');
  assert.ok(existsSync(path.join(home, 'jobs', 'ledger', 'retry.json')));
  assert.equal(JSON.parse(readFileSync(path.join(home, 'jobs', 'ledger', 'retry.json'), 'utf8')).attempt, 2);
  retry.clearRetry('ledger');
});

test('the rule can be set on the website, within what the machine allows', async () => {
  await scheduler.checkIn();
  const put = (body: Record<string, unknown>) => web(admin, 'PUT', '/api/job-settings', { computer: COMPUTER, job: 'ledger', schedule: MONTHLY, ...body });
  for (const bad of [{ times: 9, wait_minutes: 15 }, { times: 1, wait_minutes: 0 }, { times: 1 }, 'twice']) assert.equal((await put({ retry: bad })).status, 400, JSON.stringify(bad));
  assert.equal((await put({ retry: { times: 1, wait_minutes: 5 } })).status, 200);
  const [event] = await inOrg<{ detail: Record<string, unknown> }>(`select detail from audit_events where action = 'job.settings_changed' order by seq desc limit 1`);
  assert.equal(event!.detail.after_a_failed_run, 'tried once more, 5 minutes apart');
  await websettings.applyWebSettings();
  assert.deepEqual(jobs.getJob('ledger').retry, { times: 1, wait_minutes: 5 });
  await scheduler.checkIn();
  let job = await machineJob();
  assert.deepEqual({ retry: job.settings.retry, refused: job.settings.web_refused }, { retry: { times: 1, wait_minutes: 5 }, refused: [] });

  // A change that says nothing about retries leaves them alone.
  assert.equal((await put({})).status, 200);
  await websettings.applyWebSettings();
  assert.deepEqual(jobs.getJob('ledger').retry, { times: 1, wait_minutes: 5 });

  // With the schedule locked on the machine, the rule is locked with it.
  jobs.saveJob(JOB({ retry: { times: 1, wait_minutes: 5 }, website: { schedule: false } }));
  assert.equal((await put({ retry: { times: 5, wait_minutes: 1 } })).status, 200);
  await websettings.applyWebSettings();
  assert.deepEqual(jobs.getJob('ledger').retry, { times: 1, wait_minutes: 5 });
  await scheduler.checkIn();
  job = await machineJob();
  assert.deepEqual(job.settings.web_refused, ['The schedule is locked in the job file on this machine.']);
});

test('what end2end holds about tries: numbers and times, not the reason kept on the machine', async () => {
  const held = JSON.stringify([await runsOf(), await (await web(admin, 'GET', '/api/runners')).json(), await inOrg('select detail from audit_events')]);
  assert.ok(!held.includes(share), 'no folder path');
  assert.ok(!held.includes('ops@copperline.test'), 'no address');
  assert.ok(!held.includes('there is no file at'), 'not the machine\'s own wording of the reason');
});
