// Runs with nobody present: a schedule fires on a company machine, the machine
// signs in to Claude with no API key, Claude drives the approved skill through
// the runner's tools, and end2end hears only that it happened. Microsoft's
// identity service and Claude are local stand-ins; everything else is the real
// runner talking to the real server.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { outside, startOutside } from './fake-keyless.js';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { createServer } = await import('../src/server/server.js');
const { withOrgJob } = await import('../src/server/db.js');

const probe = (await import('node:http')).createServer();
await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
const port = (probe.address() as AddressInfo).port;
await new Promise<void>((r) => probe.close(() => r()));
const base = `http://localhost:${port}`;
const http = createServer(createApp(), base).listen(port, '127.0.0.1');
await new Promise<void>((r) => http.once('listening', () => r()));
const world = await startOutside();

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-unattended-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-unattended-out-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
process.env.END2END_IMDS_URL = `${world.url}/metadata/identity/oauth2/token`;
process.env.ANTHROPIC_BASE_URL = world.url;
process.env.END2END_RETRY_MS = '5';
delete process.env.IDENTITY_ENDPOINT;
const db = new URL(process.env.TEST_DATABASE_URL!);
process.env.E2E_ERP_PASSWORD = decodeURIComponent(db.password);
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const schedule = await import('../runner/src/schedule.js');
const scheduler = await import('../runner/src/scheduler.js');
const vendor = await import('../runner/src/vendor.js');
const { runUnattended } = await import('../runner/src/unattended.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await world.close();
  await pool.end();
  rmSync(home, { recursive: true, force: true });
  rmSync(delivered, { recursive: true, force: true });
});

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const web = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

// A value that exists only inside the company's data. It must reach neither end2end nor Claude.
const CANARY = 'Zephyr-Holdings-7731';
const SKILL_MD = '---\nname: ledger-summary\ndescription: Totals the general ledger for a month.\n---\n\n# Ledger summary\n\nRun scripts/summarize.py on actuals.csv, then deliver report.txt.\n';
const SCRIPT = `import csv, json, sys
rows = list(csv.DictReader(open(sys.argv[1], newline='', encoding='utf-8')))
total = sum(float(r['amount']) for r in rows)
json.dump({'rows': len(rows), 'total': total}, open('summary.json', 'w'))
open('report.txt', 'w').write('Ledger total: %.2f\\n' % total)
print('rows', len(rows), 'total', total)
`;
const KEYLESS = {
  identity_source: 'azure', audience: 'api://1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901', organization_id: '9a8b7c6d-5e4f-4321-8765-0123456789ab',
  federation_rule_id: 'fdrl_01TestRule', service_account_id: 'svac_01TestAccount', workspace_id: '', model: 'claude-sonnet-5-5',
};
const MONTHLY = { cadence: 'monthly', day: 3, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' };

let admin = '';
let viewer = '';
let orgId = '';
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const pgSource = () => ({
  name: 'actuals', kind: 'postgres', host: db.hostname, port: Number(db.port || 5432), database: db.pathname.slice(1), user: decodeURIComponent(db.username), password_env: 'E2E_ERP_PASSWORD',
  query: 'select account, customer, amount, posted from erp.gl where posted between {{period_start}} and {{period_end}} order by id',
});
/** What a sensible Claude does with this skill: try the data (refused), run the script, read the result, finish. */
const goodRun = (turn: number) =>
  turn === 0 ? { text: 'Starting.', tools: [{ name: 'read_run_file', input: { file: 'actuals.csv' } }, { name: 'run_script', input: { script: 'scripts/summarize.py', args: ['actuals.csv'] } }] }
  : turn === 1 ? { tools: [{ name: 'read_run_file', input: { file: 'report.txt' } }] }
  : { tools: [{ name: 'finish_run', input: { status: 'succeeded', outputs: ['report.txt'], save: ['summary.json'] } }] };
const runsOf = async () => (await (await web(admin, 'GET', '/api/runs')).json()).runs as Record<string, any>[];

test('setup: an organization, a published skill, a company database, and a signed-in runner machine', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: zipSync({ 'SKILL.md': strToU8(SKILL_MD), 'scripts/summarize.py': strToU8(SCRIPT) }) })).json();
  assert.equal((await web(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {})).status, 200);

  const start = pw(), own = pw();
  assert.equal((await web(admin, 'POST', '/api/members', { name: 'Vic Viewer', email: 'vic@copperline.test', role: 'viewer', password: start })).status, 201);
  const firstLogin = cookieOf(await web('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: start }));
  assert.equal((await web(firstLogin, 'POST', '/api/auth/password', { current: start, next: own })).status, 200);
  viewer = cookieOf(await web('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: own }));

  await pool.query(`drop schema if exists erp cascade; create schema erp; create table erp.gl (id serial primary key, account text, customer text, amount numeric(12,2), posted date)`);
  await pool.query(`insert into erp.gl (account, customer, amount, posted) values
    ('4000 Revenue', $1, 1250.50, '2026-11-03'), ('4000 Revenue', 'Smith & Co', 800.00, '2026-11-17'), ('5000 COGS', null, -410.25, '2026-11-28'),
    ('4000 Revenue', 'October customer', 999.00, '2026-10-31')`, [CANARY]);

  const link = await auth.beginSignIn();
  const step1 = await fetch(link, { redirect: 'manual' });
  const request = new URL(step1.headers.get('location')!, base).searchParams.get('request')!;
  const answered = await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json();
  await fetch(answered.redirect);
  assert.equal(auth.isSignedIn(), true);
  await skills.syncSkills();
});

test('keyless settings: only an admin, only well-formed IDs, and never a key', async () => {
  assert.equal((await auth.api('/runner/vendor')).status, 404, 'nothing to hand a runner before an admin sets it up');
  assert.equal((await fetch(base + '/runner/vendor')).status, 401);
  assert.deepEqual(await (await web(admin, 'GET', '/api/keyless')).json(), { keyless: null, openai: null });

  const put = (cookie: string, body: Record<string, unknown>) => web(cookie, 'PUT', '/api/keyless', body);
  const refused = async (over: Record<string, unknown>, status: number, why: RegExp) => {
    const res = await put(admin, { ...KEYLESS, ...over });
    assert.equal(res.status, status);
    assert.match((await res.json()).error, why);
  };
  await refused({ federation_rule_id: 'rule-1' }, 400, /starts with fdrl_/);
  await refused({ organization_id: 'copperline' }, 400, /organization ID should look like/);
  await refused({ audience: '' }, 400, /Give the audience/);
  await refused({ service_account_id: 'robot' }, 400, /starts with svac_/);
  await refused({ workspace_id: 'default' }, 400, /starts with wrkspc_/);
  await refused({ model: '' }, 400, /Give the model/);
  await refused({ identity_source: 'laptop' }, 400, /Choose how the runner machine proves/);
  await refused({ audience: `sk-ant-${'api03'}-${'A'.repeat(32)}` }, 403, /looks like an API key/); // built here so the file holds nothing shaped like a key
  assert.equal((await put(viewer, KEYLESS)).status, 403, 'a viewer cannot set it up');
  assert.deepEqual(await inOrg('select 1 from vendor_federation'), [], 'nothing was stored by a refused attempt');

  assert.equal((await put(admin, KEYLESS)).status, 200);
  const saved = (await (await web(admin, 'GET', '/api/keyless')).json()).keyless;
  assert.equal(saved.federation_rule_id, 'fdrl_01TestRule');
  assert.equal(saved.model, 'claude-sonnet-5-5');
  const handed = await (await auth.api('/runner/vendor')).json();
  assert.equal(handed.audience, KEYLESS.audience);
  assert.deepEqual(await inOrg('select 1 from vendor_accounts'), [], 'no API key is stored anywhere for this organization');
  const events = (await (await web(admin, 'GET', '/api/activity')).json()).events as { action: string }[];
  assert.equal(events.filter((e) => e.action === 'vendor.keyless_saved').length, 1);
});

test('signing in to Claude with no key: the machine asks Microsoft who it is, then trades that for a short-lived token', async () => {
  outside.reset();
  vendor.forgetVendorToken();
  const k = await vendor.keylessSettings();
  const first = await vendor.vendorToken(k);
  assert.match(first.token, /^sk-ant-oat01-/);
  assert.equal(first.expires_in_seconds, 600);

  const asked = new URL(outside.identityRequests[0]!.url, world.url);
  assert.equal(outside.identityRequests[0]!.metadata, 'true');
  assert.equal(asked.searchParams.get('resource'), KEYLESS.audience);
  assert.equal(asked.searchParams.get('api-version'), '2018-02-01');
  const sent = outside.exchanges[0]!;
  assert.deepEqual(Object.keys(sent).sort(), ['assertion', 'federation_rule_id', 'grant_type', 'organization_id', 'service_account_id']);
  assert.equal(sent.grant_type, 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  assert.equal(sent.organization_id, KEYLESS.organization_id);
  assert.equal(String(sent.assertion).split('.').length, 3);

  assert.equal((await vendor.vendorToken(k)).token, first.token, 'a token with time left is reused');
  assert.equal(outside.exchanges.length, 1);

  // A token about to expire is replaced before it is used.
  outside.expiresIn = 100;
  const short = await vendor.vendorToken(k, true);
  const next = await vendor.vendorToken(k);
  assert.notEqual(next.token, short.token, 'under two minutes left: a new one is fetched');
  assert.match(await scheduler.checkKeyless(), /^ok: Claude accepted this machine's identity/);
});

test('when Claude or Microsoft says no, the reason is one a person can act on', async () => {
  const k = await vendor.keylessSettings();
  outside.reset();
  outside.denyExchange = true;
  await assert.rejects(() => vendor.vendorToken(k, true), /did not accept this machine's identity.*Claude Console under Workload identity/s);
  outside.reset();
  outside.identityDown = true;
  await assert.rejects(() => vendor.vendorToken(k, true), /Azure did not give this machine an identity token \(400\).*Azure said: Identity not found/s);
  assert.equal(outside.exchanges.length, 0, 'with no identity there is nothing to send Claude');
  const dead = process.env.END2END_IMDS_URL;
  process.env.END2END_IMDS_URL = 'http://127.0.0.1:9/none';
  await assert.rejects(() => vendor.vendorToken(k, true), /could not reach Azure's identity service/);
  process.env.END2END_IMDS_URL = dead;
  outside.reset();
});

test('a schedule works in its own time zone, through a clock change, and knows which month a run is for', () => {
  const monthly = schedule.validateSchedule(MONTHLY);
  assert.equal(schedule.nextAfter(monthly, new Date('2026-12-15T22:00:00Z')).toISOString(), '2027-01-03T12:00:00.000Z', '06:00 in Chicago in winter is 12:00 UTC');
  assert.equal(schedule.nextAfter(monthly, new Date('2027-01-03T11:59:00Z')).toISOString(), '2027-01-03T12:00:00.000Z');
  assert.equal(schedule.nextAfter(monthly, new Date('2027-01-03T12:00:00Z')).toISOString(), '2027-02-03T12:00:00.000Z', 'strictly after');
  assert.equal(schedule.nextAfter(monthly, new Date('2027-06-20T00:00:00Z')).toISOString(), '2027-07-03T11:00:00.000Z', 'summer time: still 06:00 on the wall clock');
  assert.equal(schedule.periodFor(monthly, new Date('2027-01-03T12:00:00Z')), '2026-12', 'a run on 3 January is for December');
  assert.equal(schedule.periodFor({ ...monthly, period: 'current_month' }, new Date('2027-01-03T12:00:00Z')), '2027-01');
  assert.equal(schedule.periodFor({ ...monthly, period: 'none' }, new Date()), null);

  const weekly = schedule.validateSchedule({ cadence: 'weekly', weekday: 1, time: '09:00', timezone: 'America/Chicago' });
  assert.equal(schedule.nextAfter(weekly, new Date('2027-03-08T16:00:00Z')).toISOString(), '2027-03-15T14:00:00.000Z', 'the Monday after the clocks go forward');
  const daily = schedule.validateSchedule({ cadence: 'daily', time: '23:30', timezone: 'Asia/Tokyo' });
  assert.equal(schedule.nextAfter(daily, new Date('2026-12-15T12:00:00Z')).toISOString(), '2026-12-15T14:30:00.000Z');
  assert.equal(schedule.describeSchedule(monthly), 'Day 3 of each month at 06:00 (America/Chicago), for the month before');

  assert.throws(() => schedule.validateSchedule({ ...MONTHLY, day: 31 }), /1 to 28/);
  assert.throws(() => schedule.validateSchedule({ ...MONTHLY, time: '6am' }), /24-hour time/);
  assert.throws(() => schedule.validateSchedule({ ...MONTHLY, timezone: 'Chicago' }), /time zone name/);
  assert.throws(() => schedule.validateSchedule({ cadence: 'hourly', time: '06:00', timezone: 'UTC' }), /daily, weekly or monthly/);
});

test('an unattended run: Claude works through the tools, the result is delivered, and the data reaches neither Claude nor end2end', async () => {
  jobs.saveJob({ name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [pgSource()], schedule: MONTHLY });
  outside.reset();
  outside.script = goodRun;
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  assert.equal(out.reported, true);
  assert.equal(readFileSync(path.join(delivered, 'report.txt'), 'utf8'), 'Ledger total: 1640.25\n');
  assert.ok(existsSync(path.join(home, 'jobs', 'ledger', 'saved', 'summary.json')), 'kept for next time');
  assert.equal(out.turns, 3);

  // What Claude was sent.
  assert.equal(outside.calls.length, 3);
  for (const c of outside.calls) {
    assert.match(c.authorization, /^Bearer sk-ant-oat01-/);
    assert.equal(c.body.model, 'claude-sonnet-5-5');
  }
  const first = outside.calls[0]!.body.messages[0].content as string;
  assert.match(first, /actuals\.csv \(3 rows; columns: account, customer, amount, posted\)/);
  assert.match(first, /# Ledger summary/);
  const results = outside.calls[1]!.body.messages[2].content as { content: string; is_error?: boolean }[];
  assert.equal(results[0]!.is_error, true);
  assert.match(results[0]!.content, /is source data\. It stays on this computer/);
  assert.match(results[1]!.content, /rows 3 total 1640\.25/);
  assert.ok(!JSON.stringify(outside.calls).includes(CANARY), 'Claude saw what the script printed, not the rows');

  // What end2end was told.
  const run = (await runsOf())[0]!;
  assert.equal(run.status, 'succeeded');
  assert.equal(run.trigger, 'schedule');
  assert.equal(run.model, 'claude-sonnet-5-5');
  assert.equal(run.tokens_in, 3003);
  assert.equal(run.tokens_out, 150);
  assert.equal(run.period, '2026-11');
  assert.equal(run.matches_published, true);
  assert.deepEqual(run.sources, [{ name: 'actuals', kind: 'postgres', rows: 3 }]);
  assert.deepEqual(run.outputs, ['report.txt']);
  for (const table of ['job_runs', 'audit_events', 'runners', 'vendor_federation']) {
    const rows = await inOrg(`select to_jsonb(t)::text as row from ${table} t`);
    assert.ok(!rows.some((r) => String(r.row).includes(CANARY)), `${table} holds nothing from inside the data`);
    assert.ok(!rows.some((r) => String(r.row).includes('1640.25')), `${table} holds no figure from the result`);
  }
  // The log of what Claude did stays on the machine.
  const runDir = path.join(home, 'jobs', 'ledger', 'runs', readdirSync(path.join(home, 'jobs', 'ledger', 'runs'))[0]!);
  const log = JSON.parse(readFileSync(path.join(runDir, '.unattended-log.json'), 'utf8')) as { tool?: string }[];
  assert.deepEqual(log.filter((l) => l.tool).map((l) => l.tool), ['read_run_file', 'run_script', 'read_run_file']);
});

test('a busy Claude is retried, and a token that stops working mid-run is replaced without a person', async () => {
  outside.reset();
  outside.script = goodRun;
  outside.failNext = 2;
  const busy = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(busy.status, 'succeeded', busy.reason);
  assert.equal(outside.calls.length, 5, 'two refusals for being busy, then the three real turns');

  outside.reset();
  outside.script = (turn) => {
    if (turn === 1) outside.validTokens.clear(); // the token dies between the first and second turns
    return goodRun(turn);
  };
  const before = outside.exchanges.length;
  const renewed = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(renewed.status, 'succeeded', renewed.reason);
  assert.ok(outside.exchanges.length > before, 'the machine signed in again by itself');
});

test('when sign-in fails, no data is read and the failed run is still reported', async () => {
  outside.reset();
  outside.denyExchange = true;
  vendor.forgetVendorToken();
  const runsBefore = readdirSync(path.join(home, 'jobs', 'ledger', 'runs')).length;
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'failed');
  assert.match(out.reason!, /did not accept this machine's identity/);
  assert.equal(out.reported, true);
  assert.equal(readdirSync(path.join(home, 'jobs', 'ledger', 'runs')).length, runsBefore, 'the database was never queried');
  assert.equal(outside.calls.length, 0);
  const run = (await runsOf())[0]!;
  assert.equal(run.status, 'failed');
  assert.equal(run.trigger, 'schedule');
  assert.match(run.error, /did not accept this machine's identity/);
  outside.reset();
});

test('what Claude says when it gives up stays on the machine; end2end hears only that it stopped', async () => {
  outside.reset();
  outside.script = () => ({ tools: [{ name: 'finish_run', input: { status: 'failed', reason: `The customer ${CANARY} has no account mapping.` } }] });
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'failed');
  assert.match(out.reason!, new RegExp(CANARY), 'the machine keeps the real reason');
  const run = (await runsOf())[0]!;
  assert.equal(run.error, 'Claude stopped the run. Its reason is in the run log on the runner machine.');
  assert.ok(!JSON.stringify(await runsOf()).includes(CANARY));

  outside.script = () => ({ text: 'Shall I go ahead?' });
  const stuck = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(stuck.status, 'failed');
  assert.equal(stuck.reason, 'Claude stopped without finishing the run.');
  assert.equal(stuck.turns, 3, 'reminded twice that nobody is there, then stopped');

  outside.script = (turn) => (turn === 0 ? { tools: [{ name: 'run_script', input: { script: '../../etc/passwd' } }, { name: 'delete_everything', input: {} }] } : goodRun(turn - 1));
  const odd = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(odd.status, 'succeeded', 'a refused tool call is an answer Claude can recover from');
  const refusals = outside.calls.at(-3)!.body.messages.at(-1).content as { content: string; is_error?: boolean }[];
  assert.match(refusals[0]!.content, /is not a script of ledger-summary/);
  assert.match(refusals[1]!.content, /no tool named delete_everything/);
});

test('when a source fails, end2end is told which one, without the folder path or the database\'s own message', async () => {
  outside.reset();
  outside.script = goodRun;
  jobs.saveJob({ name: 'bad-query', skill: 'ledger-summary', output_folder: delivered, sources: [{ ...pgSource(), query: 'select customer::int as n from erp.gl where id = 1' }] });
  const query = await runUnattended('bad-query', null, 'schedule');
  assert.equal(query.status, 'failed');
  assert.match(query.reason!, new RegExp(CANARY), 'the machine keeps the database\'s message, which quotes a value');
  let run = (await runsOf())[0]!;
  assert.equal(run.error, 'actuals: the database refused the query or the connection (code 22P02). The database\'s own message is kept on the machine that ran it.');

  jobs.saveJob({ name: 'no-file', skill: 'ledger-summary', output_folder: delivered, sources: [{ name: 'statements', kind: 'file', path: path.join(home, 'project-falcon', '11 2026 financials.xlsx') }] });
  const file = await runUnattended('no-file', null, 'schedule');
  assert.match(file.reason!, /project-falcon/);
  run = (await runsOf())[0]!;
  assert.equal(run.error, 'statements: the file 11 2026 financials.xlsx was not found in the folder the job points to.');
  const everything = JSON.stringify(await runsOf());
  assert.ok(!everything.includes('project-falcon') && !everything.includes(CANARY));
  assert.equal(outside.calls.length, 0, 'Claude is not asked anything when the data could not be pulled');
});

test('the schedule: nothing runs early, a due job runs once, a run missed while the machine was off is made up once', async () => {
  outside.reset();
  outside.script = goodRun;
  const job = jobs.getJob('ledger');
  const now = new Date('2026-12-15T22:00:00Z');
  const state = schedule.scheduleState('ledger', job.schedule!, now);
  assert.equal(state.next_run_at, '2027-01-03T12:00:00.000Z', 'a new schedule waits for its time');
  const count = async () => (await runsOf()).length;
  const before = await count();
  await scheduler.tick(now);
  assert.equal(await count(), before, 'not due: nothing ran');

  // The machine was off on 3 December and comes back on the 15th.
  schedule.saveScheduleState('ledger', { ...state, next_run_at: '2026-12-03T12:00:00.000Z' });
  await scheduler.tick(now);
  const runs = await runsOf();
  assert.equal(runs.length, before + 1);
  assert.equal(runs[0]!.period, '2026-11', 'the run is for the month it was scheduled for, however late it starts');
  assert.equal(runs[0]!.trigger, 'schedule');
  const after1 = schedule.scheduleState('ledger', job.schedule!, new Date());
  assert.ok(new Date(after1.next_run_at) > new Date(), 'the next time is in the future');
  assert.equal(after1.last_status, 'succeeded');
  await scheduler.tick(now);
  assert.equal(await count(), before + 1, 'made up once, not again');

  // Changing the schedule starts it over.
  jobs.saveJob({ ...job, schedule: { ...MONTHLY, day: 5 } });
  assert.match(schedule.scheduleState('ledger', jobs.getJob('ledger').schedule!, now).next_run_at, /-05T12:00/);
});

test('the machine checks in, and end2end shows it with its schedule and nothing else', async () => {
  scheduler.noteKeyless('ok');
  await scheduler.checkIn();
  const { runners } = await (await web(admin, 'GET', '/api/runners')).json();
  assert.equal(runners.length, 1);
  assert.equal(runners[0].computer, os.hostname());
  assert.equal(runners[0].keyless, 'ok');
  assert.equal(runners[0].signed_in_by, 'Cora Controller');
  assert.ok(runners[0].seconds_since_seen < 30);
  // Every job on the machine is listed, so one with no schedule can be given one from the website.
  const ledger = runners[0].jobs.find((j: { name: string }) => j.name === 'ledger');
  assert.equal(ledger.schedule, 'Day 5 of each month at 06:00 (America/Chicago), for the month before');
  assert.ok(ledger.next_run_at);
  for (const j of runners[0].jobs.filter((x: { name: string }) => x.name !== 'ledger')) {
    assert.equal(j.schedule, 'No schedule: runs only when asked');
    assert.equal(j.next_run_at, null);
  }
  assert.ok(!JSON.stringify(runners).includes(db.hostname + ':'), 'no connection details');
  assert.ok(!JSON.stringify(runners).includes('erp.gl'), 'no query text');
  await scheduler.checkIn();
  assert.equal((await (await web(admin, 'GET', '/api/runners')).json()).runners.length, 1, 'one row per machine');

  assert.equal((await fetch(base + '/runner/heartbeat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await web(viewer, 'DELETE', `/api/runners/${runners[0].id}`)).status, 403);
  assert.equal((await web(admin, 'DELETE', `/api/runners/${runners[0].id}`)).status, 200);
  assert.equal((await web(admin, 'DELETE', '/api/keyless')).status, 200);
  assert.equal((await auth.api('/runner/vendor')).status, 404);
  const none = await runUnattended('ledger', '2026-11', 'schedule');
  assert.match(none.reason!, /Keyless sign-in is not set up yet/);
});

// The runner machine as an independent witness of end2end's record: it keeps seals in a file
// on the company's side, and compares the record against the last one by itself.
const witnessing = await import('../runner/src/witness.js');
const rewriteHistory = async (sql: string, params: unknown[] = []) => {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query('alter table audit_events no force row level security');
    await c.query('alter table audit_events disable trigger audit_no_update_delete');
    await c.query(sql, params);
    await c.query('alter table audit_events enable trigger audit_no_update_delete');
    await c.query('alter table audit_events force row level security');
    await c.query('commit');
  } catch (err) {
    await c.query('rollback');
    throw err;
  } finally {
    c.release();
  }
};
const recordNow = async () => (await web(admin, 'GET', '/api/record')).json();

test('the machine keeps a seal of the record on the company side, and each new check agrees with the last', async () => {
  assert.equal((await fetch(base + '/runner/record/seal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.deepEqual(witnessing.keptSeals(), []);
  const first = await witnessing.witness(true);
  assert.equal(first!.check, 'ok');
  const kept = witnessing.keptSeals();
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.organization, 'Copperline');
  assert.equal(first!.seq, kept[0]!.head_seq);
  assert.match(readFileSync(witnessing.sealsFile(), 'utf8'), /^\{"end2end_seal":1,/);
  assert.equal((await recordNow()).head_hash, kept[0]!.head_hash, 'the seal covers the event of its own taking');

  assert.equal((await witnessing.witness())!.checked_at, first!.checked_at, 'not again the same day');
  await web(admin, 'POST', '/api/teams', { name: 'Close team' });
  const second = await witnessing.witness(true);
  assert.equal(second!.check, 'ok');
  assert.equal(witnessing.keptSeals().length, 2);
  assert.ok(second!.seq! > first!.seq!);

  await scheduler.checkIn();
  const r = await recordNow();
  assert.equal(r.intact, true);
  assert.equal(r.witnesses.length, 1);
  assert.deepEqual({ computer: r.witnesses[0].computer, check: r.witnesses[0].record_check, seq: r.witnesses[0].record_seq }, { computer: os.hostname(), check: 'ok', seq: second!.seq });
  const { runners } = await (await web(admin, 'GET', '/api/runners')).json();
  assert.equal(runners[0].record_check, 'ok');
});

test('history is rewritten and every fingerprint rebuilt: end2end looks whole, and the machine still catches it', async () => {
  const sealed = witnessing.keptSeals().at(-1)!;
  await rewriteHistory(`update audit_events set detail = '{"name":"Something else"}'::jsonb where org_id = $1 and action = 'team.created'`, [orgId]);
  assert.equal((await recordNow()).intact, false);
  await rewriteHistory(
    `do $$ declare r audit_events; v_prev text := repeat('0', 64); begin
       for r in select * from audit_events where org_id = '${orgId}' order by seq loop
         update audit_events set prev_hash = v_prev, hash = encode(sha256(convert_to(app.audit_line(v_prev, r.seq, r), 'UTF8')), 'hex') where id = r.id returning hash into v_prev;
       end loop; end $$`,
  );
  assert.equal((await recordNow()).intact, true, 'rebuilt, it is consistent with itself');

  const found = await witnessing.witness(true);
  assert.match(found!.check, new RegExp(`^Event ${sealed.head_seq} at end2end no longer has the fingerprint this machine sealed on \\d{4}-\\d{2}-\\d{2}\\. The record has been rewritten\\.$`));
  assert.equal(found!.seq, sealed.head_seq);
  assert.equal(witnessing.keptSeals().length, 2, 'no new seal is kept for a record that does not match the last one');

  await scheduler.checkIn();
  await scheduler.checkIn();
  const r = await recordNow();
  assert.match(r.witnesses[0].record_check, /has been rewritten/);
  const reported = (await withOrgJob(orgId, (d) => d.query<{ detail: { computer: string; finding: string } }>(`select detail from audit_events where action = 'record.mismatch_reported'`))).rows;
  assert.equal(reported.length, 1, 'the finding goes on the record once, not at every check-in');
  assert.equal(reported[0]!.detail.computer, os.hostname());
});

test('the newest events are cut off instead: the machine sees the record is shorter than the one it sealed', async () => {
  rmSync(witnessing.sealsFile());
  const fresh = await witnessing.witness(true);
  assert.equal(fresh!.check, 'ok');
  await rewriteHistory('delete from audit_events where org_id = $1 and seq > $2', [orgId, fresh!.seq! - 2]);
  assert.equal((await recordNow()).intact, true);
  const found = await witnessing.witness(true);
  assert.match(found!.check, new RegExp(`^end2end's record no longer holds event ${fresh!.seq}, which this machine sealed on .* Events have been removed\\.$`));
});
