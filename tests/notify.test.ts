// Telling people. When a job finishes, fails, or the health check finds something, the
// runner machine sends the Teams message and the email itself. The Teams channel and the
// mail server here are local stand-ins; the runner and the end2end server are real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

// A Teams channel: anything posted to its workflow address is kept.
const teams = { posts: [] as any[], status: 202 };
const teamsServer = httpLib.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    teams.posts.push({ path: req.url, type: req.headers['content-type'], body: JSON.parse(raw) });
    res.writeHead(teams.status).end();
  });
});
await new Promise<void>((r) => teamsServer.listen(0, '127.0.0.1', r));
const TEAMS_URL = `http://127.0.0.1:${(teamsServer.address() as AddressInfo).port}/workflows/finance-channel-SECRETSIG`;

// The company's mail server: an internal relay that needs a sign-in.
const mail = { messages: [] as { from: string; to: string[]; raw: string }[], logins: [] as string[] };
const MAIL_PASSWORD = randomBytes(12).toString('base64url');
const smtp = new SMTPServer({
  disabledCommands: ['STARTTLS'], allowInsecureAuth: true, authOptional: false, logger: false,
  onAuth(a, _s, done) {
    mail.logins.push(String(a.username));
    return a.username === 'reports' && a.password === MAIL_PASSWORD ? done(null, { user: 'reports' }) : done(new Error('Invalid login'));
  },
  onData(stream, session, done) {
    let raw = '';
    stream.on('data', (d) => (raw += d));
    stream.on('end', () => {
      mail.messages.push({ from: (session.envelope.mailFrom as { address: string }).address, to: session.envelope.rcptTo.map((r) => r.address), raw });
      done();
    });
  },
});
const smtpPort = await freePort();
await new Promise<void>((r) => smtp.listen(smtpPort, '127.0.0.1', () => r()));

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-notify-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-notify-out-'));
const share = mkdtempSync(path.join(os.tmpdir(), 'e2e-notify-share-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
process.env.TEAMS_FINANCE = TEAMS_URL;
process.env.E2E_MAIL_PASSWORD = MAIL_PASSWORD;
delete process.env.END2END_CHECK_MS;
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const health = await import('../runner/src/health.js');
const notifier = await import('../runner/src/notify.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  teamsServer.closeAllConnections();
  await new Promise<void>((r) => teamsServer.close(() => r()));
  await new Promise<void>((r) => smtp.close(() => r()));
  await pool.end();
  for (const d of [home, delivered, share]) rmSync(d, { recursive: true, force: true });
});

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const web = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const CANARY = 'Zephyr-Holdings-7731';
const SKILL = zipSync({
  'SKILL.md': strToU8('---\nname: ledger-summary\ndescription: Totals the general ledger for a month.\n---\n\n# Ledger summary\n\nRun scripts/summarize.py on actuals.csv, then deliver report.txt.\n'),
  'scripts/summarize.py': strToU8(`import csv, json, sys
rows = list(csv.DictReader(open(sys.argv[1], newline='', encoding='utf-8')))
total = sum(float(r['amount']) for r in rows)
json.dump({'rows': len(rows), 'total': total}, open('summary.json', 'w'))
open('report.txt', 'w').write('Ledger total: %.2f\\n' % total)
`),
});
const LEDGER = `account,customer,amount\n4000 Revenue,${CANARY},1250.50\n4000 Revenue,Smith & Co,800.00\n5000 COGS,,-410.25\n`;
const JOB = () => ({
  name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [{ name: 'actuals', kind: 'file', path: path.join(share, 'actuals.csv') }],
  notify: [
    { kind: 'teams', webhook_env: 'TEAMS_FINANCE' },
    { kind: 'email', to: ['cfo@copperline.test', 'controller@copperline.test'], attach: true, on: ['success'] },
    { kind: 'email', to: ['it-oncall@copperline.test'], on: ['failure', 'flag'] },
  ],
});
let admin = '';
let orgId = '';
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const reset = () => { teams.posts.length = 0; mail.messages.length = 0; teams.status = 202; };
const card = (post: any) => post.body.attachments[0].content;
const cardText = (post: any) => JSON.stringify(card(post));
const goodRun = async () => {
  const started = await jobs.startRun('ledger', '2026-11');
  await jobs.runScript(started.run, 'scripts/summarize.py', ['actuals.csv']);
  return jobs.finishRun(started.run, { status: 'succeeded', outputs: ['report.txt'], save: ['summary.json'] });
};
const latestRun = async () => (await (await web(admin, 'GET', '/api/runs')).json()).runs[0];
/** Everything end2end holds that could carry a message: runs, checks and the record. */
const heldByEnd2end = async () => JSON.stringify([await inOrg('select * from job_runs'), await inOrg('select * from job_checks'), await inOrg('select detail from audit_events')]);

test('setup: a published skill and a signed-in runner machine', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: SKILL })).json();
  assert.equal((await web(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {})).status, 200);
  const link = await auth.beginSignIn();
  const request = new URL((await fetch(link, { redirect: 'manual' })).headers.get('location')!, base).searchParams.get('request')!;
  await fetch((await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json()).redirect);
  await skills.syncSkills();
  writeFileSync(path.join(share, 'actuals.csv'), LEDGER);
});

test('a job names who to tell; the Teams address and the mail password never go in a file', () => {
  const bad = (notify: unknown, why: RegExp) => assert.throws(() => jobs.saveJob({ ...JOB(), notify }), why);
  bad([{ kind: 'teams', webhook_env: TEAMS_URL }], /NAME of an environment variable/);
  bad([{ kind: 'teams' }], /NAME of an environment variable/);
  bad([{ kind: 'email', to: [] }], /between 1 and 20 email addresses/);
  bad([{ kind: 'email', to: ['not an address'] }], /between 1 and 20 email addresses/);
  bad([{ kind: 'slack', webhook_env: 'SLACK_X' }], /kind: teams or email/);
  bad([{ kind: 'teams', webhook_env: 'TEAMS_FINANCE', on: ['sometimes'] }], /any of success, failure, flag/);
  bad(Array.from({ length: 7 }, () => ({ kind: 'teams', webhook_env: 'TEAMS_FINANCE' })), /at most 6/);
  bad('everyone', /is a list/);
  const saved = jobs.saveJob(JOB());
  assert.equal(saved.notify!.length, 3);
  assert.ok(!readFileSync(path.join(home, 'jobs', 'ledger', 'job.json'), 'utf8').includes('SECRETSIG'));

  const settings = { host: '127.0.0.1', port: smtpPort, from: 'end2end runner <reports@copperline.test>', user: 'reports', password_env: 'E2E_MAIL_PASSWORD' };
  assert.throws(() => notifier.saveMail({ ...settings, password: MAIL_PASSWORD }), /Do not put the password in the file/);
  assert.throws(() => notifier.saveMail({ ...settings, password_env: '' }), /NAME of an environment variable/);
  assert.throws(() => notifier.saveMail({ ...settings, host: 'smtp server' }), /name of your mail server/);
  assert.throws(() => notifier.saveMail({ ...settings, from: 'nobody' }), /address messages come from/);
  notifier.saveMail(settings);
  const file = path.join(home, 'mail.json');
  assert.ok(!readFileSync(file, 'utf8').includes(MAIL_PASSWORD));
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a finished run: Teams gets a card, two people get the file by email, and end2end learns only that they were told', async () => {
  reset();
  const out = await goodRun();
  assert.deepEqual(out.told, ['teams: sent', 'email: sent to 2']);

  assert.equal(teams.posts.length, 1);
  const post = teams.posts[0];
  assert.match(post.path, /SECRETSIG$/);
  assert.match(post.type, /^application\/json/);
  assert.deepEqual({ type: post.body.type, n: post.body.attachments.length, content: post.body.attachments[0].contentType, url: post.body.attachments[0].contentUrl }, { type: 'message', n: 1, content: 'application/vnd.microsoft.card.adaptive', url: null });
  assert.deepEqual({ type: card(post).type, version: card(post).version }, { type: 'AdaptiveCard', version: '1.4' });
  assert.equal(card(post).body[0].text, 'ledger: finished for 2026-11');
  const facts = Object.fromEntries(card(post).body[1].facts.map((f: { title: string; value: string }) => [f.title, f.value]));
  assert.deepEqual(facts, { Result: 'Succeeded', Files: 'report.txt', 'Saved to': delivered, Skill: 'ledger-summary, version 1', Machine: os.hostname() });

  assert.equal(mail.messages.length, 1, 'the failure-only address heard nothing');
  const m = mail.messages[0]!;
  assert.deepEqual({ from: m.from, to: m.to }, { from: 'reports@copperline.test', to: ['cfo@copperline.test', 'controller@copperline.test'] });
  assert.match(m.raw, /Subject: \[end2end\] ledger: finished for 2026-11/);
  assert.match(m.raw, /Result: Succeeded/);
  assert.match(m.raw, /filename=report\.txt/);
  assert.ok(m.raw.includes(Buffer.from('Ledger total: 1640.25\n').toString('base64')), 'the finished file is attached');
  assert.deepEqual(mail.logins.slice(-1), ['reports'], 'the machine signed in to the mail server with the password from its environment');

  const run = await latestRun();
  assert.deepEqual(run.notified, [{ kind: 'teams', ok: true }, { kind: 'email', ok: true, to: 2, attached: 1 }]);
  const held = await heldByEnd2end();
  for (const secret of ['cfo@', 'controller@', 'SECRETSIG', TEAMS_URL, MAIL_PASSWORD, 'Ledger total', CANARY, delivered]) assert.ok(!held.includes(secret), `end2end must not hold "${secret}"`);
});

test('a failed run: the people on call get the real reason; end2end still gets only the safe one', async () => {
  reset();
  rmSync(path.join(share, 'actuals.csv'));
  await assert.rejects(() => jobs.startRun('ledger', '2026-11'), /there is no file at/);
  assert.equal(teams.posts.length, 1);
  assert.equal(card(teams.posts[0]).body[0].text, 'ledger: failed for 2026-11');
  assert.ok(cardText(teams.posts[0]).includes(path.join(share, 'actuals.csv')), 'inside the company, the message says which file');
  assert.equal(mail.messages.length, 1);
  assert.deepEqual(mail.messages[0]!.to, ['it-oncall@copperline.test'], 'only the address that asked for failures');
  assert.match(mail.messages[0]!.raw, /Subject: \[end2end\] ledger: failed for 2026-11/);
  assert.match(mail.messages[0]!.raw, /Nothing was delivered\./);

  const run = await latestRun();
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'actuals: the file actuals.csv was not found in the folder the job points to.');
  assert.deepEqual(run.notified, [{ kind: 'teams', ok: true }, { kind: 'email', ok: true, to: 1 }]);
  assert.ok(!(await heldByEnd2end()).includes(share));
  writeFileSync(path.join(share, 'actuals.csv'), LEDGER);
});

test('the health check tells people once when a job is flagged, with the detail, and once when it is clear again', async () => {
  await goodRun();
  reset();
  assert.equal((await health.checkJob('ledger', 'schedule')).status, 'ok');
  assert.deepEqual({ teams: teams.posts.length, mail: mail.messages.length }, { teams: 0, mail: 0 }, 'a quiet check tells nobody');

  writeFileSync(path.join(share, 'actuals.csv'), LEDGER.split('\n').map((l) => l.split(',').filter((_, i) => i !== 1).join(',')).join('\n'));
  const flagged = await health.checkJob('ledger', 'schedule');
  assert.equal(flagged.status, 'flagged');
  assert.deepEqual(flagged.told, ['teams: sent', 'email: sent to 1']);
  assert.equal(card(teams.posts[0]).body[0].text, 'ledger: the health check found 1 thing to look at');
  assert.ok(cardText(teams.posts[0]).includes('actuals: gone: customer'), 'the message names the column; end2end is told only a count');
  assert.ok(cardText(teams.posts[0]).includes('The job still runs on schedule.'));
  assert.deepEqual(mail.messages.map((m) => m.to), [['it-oncall@copperline.test']]);

  await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ teams: teams.posts.length, mail: mail.messages.length }, { teams: 1, mail: 1 }, 'the same flag again is not sent again');

  writeFileSync(path.join(share, 'actuals.csv'), LEDGER);
  const clear = await health.checkJob('ledger', 'schedule');
  assert.equal(clear.status, 'ok');
  assert.equal(card(teams.posts[1]).body[0].text, 'ledger: the health check is clear again');
  assert.equal(mail.messages.length, 2);

  const [shown] = (await (await web(admin, 'GET', '/api/checks')).json()).checks;
  assert.deepEqual(shown.notified, [{ kind: 'teams', ok: true }, { kind: 'email', ok: true, to: 1 }]);
  const held = await heldByEnd2end();
  for (const secret of ['customer', 'it-oncall@', 'SECRETSIG']) assert.ok(!held.includes(secret), `end2end must not hold "${secret}"`);
});

test('a message that cannot be sent never stops the job, and is said plainly', async () => {
  reset();
  teams.status = 500;
  process.env.E2E_MAIL_PASSWORD = 'wrong';
  let out = await goodRun();
  assert.equal(out.status, 'succeeded');
  assert.equal(readFileSync(path.join(delivered, 'report.txt'), 'utf8'), 'Ledger total: 1640.25\n');
  assert.equal(out.told[0], 'teams: not sent. Teams answered 500.');
  assert.match(out.told[1]!, /^email: not sent\. The mail server did not accept the message: /);
  let run = await latestRun();
  assert.deepEqual({ status: run.status, notified: run.notified }, { status: 'succeeded', notified: [{ kind: 'teams', ok: false }, { kind: 'email', ok: false, to: 2 }] });
  assert.ok(!(await heldByEnd2end()).includes('Invalid login'), 'why a message failed stays on the machine');

  process.env.E2E_MAIL_PASSWORD = MAIL_PASSWORD;
  delete process.env.TEAMS_FINANCE;
  out = await goodRun();
  assert.equal(out.told[0], 'teams: not sent. The environment variable TEAMS_FINANCE is not set on this machine.');
  assert.equal(out.told[1], 'email: sent to 2');
  process.env.TEAMS_FINANCE = TEAMS_URL;
  teams.status = 202;

  rmSync(path.join(home, 'mail.json'));
  out = await goodRun();
  assert.match(out.told[1]!, /This machine has no mail settings\. Save them once with: set-mail mail\.json$/);
  run = await latestRun();
  assert.deepEqual(run.notified, [{ kind: 'teams', ok: true }, { kind: 'email', ok: false, to: 2 }]);
  notifier.saveMail({ host: '127.0.0.1', port: smtpPort, from: 'reports@copperline.test', user: 'reports', password_env: 'E2E_MAIL_PASSWORD' });
});

test('files too large for mail are left in the folder, and the message says so', async () => {
  reset();
  const big = path.join(delivered, 'big-export.bin');
  writeFileSync(big, Buffer.alloc(21 * 1024 * 1024));
  const sent = await notifier.notify({ notify: [{ kind: 'email', to: ['cfo@copperline.test'], attach: true }] }, { event: 'success', title: 'ledger: finished', facts: [['Saved to', delivered]], lines: [], files: [big] });
  assert.deepEqual(sent, [{ kind: 'email', ok: true, to: 1, attached: 0 }]);
  assert.match(mail.messages[0]!.raw, /The files are too large to attach\. They are in the folder named above\./);
  assert.ok(mail.messages[0]!.raw.length < 5000);
  rmSync(big);
});

test('end2end keeps only the road, the result and the counts, whatever a report claims', async () => {
  const report = { job: 'ledger', skill: 'ledger-summary', skill_version: 1, status: 'succeeded', started_at: new Date().toISOString(), duration_ms: 10, notified: [
    { kind: 'email', ok: true, to: 2, attached: 1, error: 'smtp.internal refused cfo@copperline.test', addresses: ['cfo@copperline.test'] },
    { kind: 'pager', ok: true }, { kind: 'teams', ok: 'yes', to: 9999 },
  ] };
  assert.equal((await auth.api('/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) })).status, 201);
  assert.deepEqual((await latestRun()).notified, [{ kind: 'email', ok: true, to: 2, attached: 1 }, { kind: 'teams', ok: false }]);
  assert.ok(!(await heldByEnd2end()).includes('cfo@'));
});
