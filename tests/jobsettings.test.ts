// Changing a job from the website. An admin or maintainer sets when it runs and which
// members are told; the runner machine picks the change up, applies what its own job
// file allows, and says what it refused. The mail server is a local stand-in.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import httpLib from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { SMTPServer } from 'smtp-server';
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

const mail = [] as { to: string[]; raw: string }[];
const smtp = new SMTPServer({
  disabledCommands: ['STARTTLS', 'AUTH'], authOptional: true, logger: false,
  onData(stream, session, done) {
    let raw = '';
    stream.on('data', (d) => (raw += d));
    stream.on('end', () => (mail.push({ to: session.envelope.rcptTo.map((r) => r.address), raw }), done()));
  },
});
const smtpPort = await freePort();
await new Promise<void>((r) => smtp.listen(smtpPort, '127.0.0.1', () => r()));

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-jobset-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-jobset-out-'));
const share = mkdtempSync(path.join(os.tmpdir(), 'e2e-jobset-share-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
delete process.env.END2END_CHECK_MS;
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const scheduler = await import('../runner/src/scheduler.js');
const websettings = await import('../runner/src/websettings.js');
const notifier = await import('../runner/src/notify.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await new Promise<void>((r) => smtp.close(() => r()));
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
`),
});
const JOB = (extra: Record<string, unknown> = {}) => ({ name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [{ name: 'actuals', kind: 'file', path: path.join(share, 'actuals.csv') }], ...extra });
const MONTHLY = { cadence: 'monthly', day: 3, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' };
const COMPUTER = os.hostname();
let admin = '', maintainer = '', viewer = '';
let orgId = '', finance = '';
const ids: Record<string, string> = {};
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const put = (who: string, body: Record<string, unknown>) => web(who, 'PUT', '/api/job-settings', { computer: COMPUTER, job: 'ledger', ...body });
const machineJob = async () => (await (await web(admin, 'GET', '/api/runners')).json()).runners[0].jobs.find((j: { name: string }) => j.name === 'ledger');
const onDisk = () => JSON.parse(readFileSync(path.join(home, 'jobs', 'ledger', 'job.json'), 'utf8'));
const run = async () => {
  const started = await jobs.startRun('ledger', '2026-11');
  await jobs.runScript(started.run, 'scripts/summarize.py', ['actuals.csv']);
  return jobs.finishRun(started.run, { status: 'succeeded', outputs: ['report.txt'] });
};

test('setup: people, a group, a published skill, a signed-in machine with one unscheduled job', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Ada Admin', email: 'ada@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  const join = async (name: string, email: string, role: string) => {
    const start = pw(), own = pw();
    ids[name] = (await (await web(admin, 'POST', '/api/members', { name, email, role, password: start })).json()).id;
    const first = cookieOf(await web('', 'POST', '/api/auth/login', { email, password: start }));
    await web(first, 'POST', '/api/auth/password', { current: start, next: own });
    return cookieOf(await web('', 'POST', '/api/auth/login', { email, password: own }));
  };
  maintainer = await join('Mo Maintainer', 'mo@copperline.test', 'maintainer');
  viewer = await join('Fay Finance', 'fay@copperline.test', 'viewer');
  await join('Omar Ops', 'omar@copperline.test', 'contributor');
  finance = (await (await web(admin, 'POST', '/api/teams', { name: 'Finance' })).json()).id;
  await web(admin, 'PATCH', `/api/teams/${finance}`, { memberIds: [ids['Fay Finance']] });
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: SKILL })).json();
  await web(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {});
  const link = await auth.beginSignIn();
  const request = new URL((await fetch(link, { redirect: 'manual' })).headers.get('location')!, base).searchParams.get('request')!;
  await fetch((await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json()).redirect);
  await skills.syncSkills();
  writeFileSync(path.join(share, 'actuals.csv'), 'account,amount\n4000 Revenue,1250.50\n5000 COGS,-410.25\n');
  jobs.saveJob(JOB());
  notifier.saveMail({ host: '127.0.0.1', port: smtpPort, from: 'reports@copperline.test' });
});

test('the machine reports every job, scheduled or not, with what the website may change', async () => {
  await scheduler.checkIn();
  const j = await machineJob();
  assert.equal(j.schedule, 'No schedule: runs only when asked');
  assert.equal(j.next_run_at, null);
  assert.deepEqual(j.settings, { schedule: null, paused: false, check: 'weekly', retry: { times: 2, wait_minutes: 15 }, vendor: 'anthropic', may: { schedule: true, recipients: 'message' }, web_rev: 0, web_refused: [], tell: [] });
});

test('only an admin or maintainer changes a job, and a mistake is caught before it travels', async () => {
  assert.equal((await put(viewer, { schedule: MONTHLY })).status, 403);
  const bad = async (body: Record<string, unknown>, why: RegExp) => {
    const res = await put(admin, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, why);
  };
  await bad({ schedule: { ...MONTHLY, time: '6am' } }, /hours and minutes/);
  await bad({ schedule: { ...MONTHLY, timezone: 'Mars/Olympus' } }, /time zone name/);
  await bad({ schedule: { ...MONTHLY, day: 31 } }, /1 to 28/);
  await bad({ schedule: { cadence: 'weekly', time: '06:00', timezone: 'America/Chicago' } }, /day of the week/);
  await bad({ schedule: MONTHLY, tell: [{ team_id: finance, on: [] }] }, /at least one of/);
  await bad({ schedule: MONTHLY, tell: [{ team_id: '00000000-0000-4000-8000-000000000000', on: ['success'] }] }, /no longer exists/);
  await bad({ schedule: MONTHLY, tell: [{ user_id: ids['Omar Ops'], on: ['failure'] }, { user_id: ids['Omar Ops'], on: ['flag'] }] }, /listed twice/);
  assert.equal((await web(admin, 'PUT', '/api/job-settings', { computer: COMPUTER, job: 'not-a-job', schedule: MONTHLY })).status, 404);
  assert.equal((await web(admin, 'PUT', '/api/job-settings', { computer: 'SOME-OTHER-PC', job: 'ledger', schedule: MONTHLY })).status, 404);
  assert.deepEqual(await inOrg('select 1 from job_settings'), [], 'nothing was stored by a refused change');
});

test('a change is saved with members by id, recorded in words, and waits for the machine', async () => {
  const res = await put(maintainer, { schedule: MONTHLY, check: 'daily', tell: [{ team_id: finance, on: ['success'], attach: true }, { user_id: ids['Omar Ops'], on: ['failure', 'flag'] }] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { rev: 1 });
  const stored = JSON.stringify(await inOrg('select * from job_settings'));
  assert.ok(!stored.includes('@'), 'end2end stores who by id, not by address');
  const [event] = await inOrg<{ detail: Record<string, unknown> }>(`select detail from audit_events where action = 'job.settings_changed'`);
  assert.deepEqual(event!.detail, { job: 'ledger', computer: COMPUTER, runs: 'Day 3 of each month at 06:00 (America/Chicago)', checked: 'every day', tells: 'Finance (group), Omar Ops', change: 1 });
  const listed = await (await web(viewer, 'GET', '/api/job-settings')).json();
  assert.deepEqual({ rev: listed.settings[0].rev, by: listed.settings[0].updated_by, canEdit: listed.canEdit }, { rev: 1, by: 'Mo Maintainer', canEdit: false });
  assert.equal((await machineJob()).settings.web_rev, 0, 'the machine has not seen it yet');
});

test('the machine takes the change: the schedule, the rhythm, and the group turned into addresses, without the files', async () => {
  const lines: string[] = [];
  assert.equal(await websettings.applyWebSettings((l) => lines.push(l)), 1);
  const job = onDisk();
  assert.deepEqual(job.schedule, MONTHLY);
  assert.equal(job.check, 'daily');
  assert.deepEqual(job.notify_web, [{ kind: 'email', to: ['fay@copperline.test'], on: ['success'] }, { kind: 'email', to: ['omar@copperline.test'], on: ['failure', 'flag'] }]);
  assert.match(lines[0]!, /^ledger: took change 1 from the website, except: People chosen on the website get the message without the files\./);
  assert.equal(await websettings.applyWebSettings(), 0, 'the same change is not applied twice');

  const due = scheduler.scheduled(new Date());
  assert.equal(due.length, 1);
  assert.ok(new Date(due[0]!.state.next_run_at).getTime() > Date.now(), 'a new schedule waits for its next time');
  await scheduler.checkIn();
  const j = await machineJob();
  assert.equal(j.schedule, 'Day 3 of each month at 06:00 (America/Chicago), for the month before');
  assert.deepEqual({ rev: j.settings.web_rev, refused: j.settings.web_refused.length, tell: j.settings.tell }, { rev: 1, refused: 1, tell: [{ via: 'website', kind: 'email', on: ['success'], people: 1, attach: false }, { via: 'website', kind: 'email', on: ['failure', 'flag'], people: 1, attach: false }] });
  assert.ok(!JSON.stringify(await inOrg('select jobs from runners')).includes('@'), 'the machine reports counts, not addresses');

  mail.length = 0;
  const out = await run();
  assert.deepEqual(out.told, ['email: sent to 1']);
  assert.deepEqual(mail[0]!.to, ['fay@copperline.test']);
  assert.ok(!/filename=report\.txt/.test(mail[0]!.raw), 'the message, not the file');
});

test('a group that changes, and a person who leaves, change who is told with no new save', async () => {
  await web(admin, 'PATCH', `/api/teams/${finance}`, { memberIds: [ids['Fay Finance'], ids['Mo Maintainer']] });
  const lines: string[] = [];
  assert.equal(await websettings.applyWebSettings((l) => lines.push(l)), 1);
  assert.deepEqual(lines, ['ledger: the people to tell changed with their groups']);
  assert.deepEqual(onDisk().notify_web[0].to, ['fay@copperline.test', 'mo@copperline.test']);
  assert.equal((await web(admin, 'DELETE', `/api/members/${ids['Omar Ops']}`)).status, 200);
  await websettings.applyWebSettings();
  assert.deepEqual(onDisk().notify_web.map((c: { to: string[] }) => c.to), [['fay@copperline.test', 'mo@copperline.test']], 'someone who has left is told nothing');
});

test('pausing from the website keeps the schedule and stops the job starting by itself', async () => {
  assert.deepEqual(await (await put(admin, { schedule: MONTHLY, paused: true, check: 'daily', tell: [{ team_id: finance, on: ['success'] }] })).json(), { rev: 2 });
  await websettings.applyWebSettings();
  assert.equal(onDisk().paused, true);
  assert.deepEqual(scheduler.scheduled(new Date()), []);
  await scheduler.checkIn();
  const j = await machineJob();
  assert.deepEqual({ text: j.schedule, next: j.next_run_at, paused: j.settings.paused, rev: j.settings.web_rev }, { text: 'Day 3 of each month at 06:00 (America/Chicago), for the month before (paused)', next: null, paused: true, rev: 2 });
  await put(admin, { schedule: MONTHLY, check: 'daily', tell: [{ team_id: finance, on: ['success'], attach: true }] });
  await websettings.applyWebSettings();
  assert.equal(onDisk().paused, undefined);
  assert.equal(scheduler.scheduled(new Date()).length, 1);
});

test('the machine has the last word: IT can allow files, or lock the schedule and the recipients', async () => {
  // IT allows files for people chosen on the website.
  jobs.saveJob(JOB({ schedule: MONTHLY, website: { recipients: 'files' } }));
  assert.equal(onDisk().notify_web.length, 1, 'saving the job file again keeps what the website manages');
  await put(admin, { schedule: MONTHLY, tell: [{ team_id: finance, on: ['success'], attach: true }] });
  await websettings.applyWebSettings();
  mail.length = 0;
  await run();
  assert.match(mail[0]!.raw, /filename=report\.txt/);
  await scheduler.checkIn();
  assert.deepEqual((await machineJob()).settings.web_refused, []);

  // IT locks both.
  jobs.saveJob(JOB({ schedule: MONTHLY, website: { schedule: false, recipients: false } }));
  assert.equal(onDisk().notify_web, undefined, 'locking recipients drops the ones the website chose');
  await put(admin, { schedule: { cadence: 'daily', time: '01:00', timezone: 'UTC', period: 'none' }, tell: [{ team_id: finance, on: ['success'] }] });
  const lines: string[] = [];
  await websettings.applyWebSettings((l) => lines.push(l));
  assert.deepEqual(onDisk().schedule, MONTHLY, 'the schedule in the file stands');
  assert.equal(onDisk().notify_web, undefined);
  assert.match(lines[0]!, /The schedule is locked in the job file on this machine\. Recipients are locked in the job file on this machine\./);
  await scheduler.checkIn();
  const j = await machineJob();
  assert.deepEqual(j.settings.may, { schedule: false, recipients: false });
  assert.deepEqual(j.settings.web_refused, ['The schedule is locked in the job file on this machine.', 'Recipients are locked in the job file on this machine.']);

  // A change that asks for the schedule the file already has is not a refusal of the schedule.
  await put(admin, { schedule: MONTHLY, tell: [] });
  await websettings.applyWebSettings();
  await scheduler.checkIn();
  assert.deepEqual((await machineJob()).settings.web_refused, []);
  assert.throws(() => jobs.saveJob(JOB({ website: { recipients: 'everything' } })), /says what the end2end website may change/);
});

test('a machine is handed only the changes for its own jobs', async () => {
  const mine = await (await auth.api('/runner/job-settings')).json();
  assert.deepEqual(mine.settings.map((s: { job: string }) => s.job), ['ledger']);
  const other = await (await fetch(base + '/runner/job-settings', { headers: { authorization: `Bearer ${(JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8')) as { access_token: string }).access_token}`, 'x-runner-computer': 'SOME-OTHER-PC' } })).json();
  assert.deepEqual(other.settings, []);
  assert.equal((await fetch(base + '/runner/job-settings')).status, 401);
});
