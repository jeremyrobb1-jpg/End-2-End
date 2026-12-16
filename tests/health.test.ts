// The health check: between runs, the runner machine looks at everything a recurring
// job depends on and says what changed since the job's last good run. It keeps no
// data, asks no model anything, and stops nothing. Microsoft and Claude are local
// stand-ins; the runner, the server and the company database are real.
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

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-health-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-health-out-'));
const share = mkdtempSync(path.join(os.tmpdir(), 'e2e-health-share-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
process.env.END2END_IMDS_URL = `${world.url}/metadata/identity/oauth2/token`;
process.env.ANTHROPIC_BASE_URL = world.url;
process.env.END2END_RETRY_MS = '5';
delete process.env.IDENTITY_ENDPOINT;
delete process.env.END2END_CHECK_MS;
const db = new URL(process.env.TEST_DATABASE_URL!);
process.env.E2E_ERP_PASSWORD = decodeURIComponent(db.password);
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const health = await import('../runner/src/health.js');
const { readBaseline } = await import('../runner/src/baseline.js');
const { forgetVendorToken } = await import('../runner/src/vendor.js');
const { runUnattended } = await import('../runner/src/unattended.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await world.close();
  await pool.end();
  for (const d of [home, delivered, share]) rmSync(d, { recursive: true, force: true });
});

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const web = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

// A value that exists only inside the company's data. It must reach neither end2end nor Claude.
const CANARY = 'Zephyr-Holdings-7731';
const skillZip = (extra = '') => zipSync({
  'SKILL.md': strToU8(`---\nname: ledger-summary\ndescription: Totals the general ledger for a month.\n---\n\n# Ledger summary\n\nRun scripts/summarize.py on actuals.csv, then deliver report.txt.${extra}\n`),
  'scripts/summarize.py': strToU8(`import csv, json, sys
rows = list(csv.DictReader(open(sys.argv[1], newline='', encoding='utf-8')))
total = sum(float(r['amount']) for r in rows)
json.dump({'rows': len(rows), 'total': total}, open('summary.json', 'w'))
open('report.txt', 'w').write('Ledger total: %.2f\\n' % total)
`),
});
const KEYLESS = {
  identity_source: 'azure', audience: 'api://1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901', organization_id: '9a8b7c6d-5e4f-4321-8765-0123456789ab',
  federation_rule_id: 'fdrl_01TestRule', service_account_id: 'svac_01TestAccount', workspace_id: '', model: 'claude-sonnet-5-5',
};
const goodRun = (turn: number) =>
  turn === 0 ? { text: 'Starting.', tools: [{ name: 'run_script', input: { script: 'scripts/summarize.py', args: ['actuals.csv'] } }] }
  : { tools: [{ name: 'finish_run', input: { status: 'succeeded', outputs: ['report.txt'], save: ['summary.json'] } }] };

let admin = '';
let orgId = '';
let skillId = '';
const VIEW = (columns: string) => pool.query(`create or replace view erp.v_gl as select ${columns} from erp.gl`);
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const shown = async () => (await (await web(admin, 'GET', '/api/checks')).json()).checks as { job_name: string; status: string; compared_with: string | null; findings: { kind: string; level: string; text: string }[]; trigger: string; computer: string }[];
const flagsOf = (r: { findings: { level: string; text: string }[] }) => r.findings.filter((f) => f.level === 'flag').map((f) => f.text);
const notesOf = (r: { findings: { level: string; text: string }[] }) => r.findings.filter((f) => f.level === 'note').map((f) => f.text);
const recorded = async (action: string) => (await inOrg<{ detail: Record<string, unknown> }>('select detail from audit_events where action = $1 order by seq', [action])).map((r) => r.detail);

test('setup: a published skill, a company database, keyless sign-in, a signed-in machine and a monthly job', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: skillZip() })).json();
  skillId = imported.skillId;
  assert.equal((await web(admin, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 200);
  assert.equal((await web(admin, 'PUT', '/api/keyless', KEYLESS)).status, 200);

  await pool.query(`drop schema if exists erp cascade; create schema erp; create table erp.gl (id serial primary key, account text, customer text, amount numeric(12,2), posted date, region text)`);
  await pool.query(`insert into erp.gl (account, customer, amount, posted) values
    ('4000 Revenue', $1, 1250.50, '2026-11-03'), ('4000 Revenue', 'Smith & Co', 800.00, '2026-11-17'), ('5000 COGS', null, -410.25, '2026-11-28'),
    ('4000 Revenue', 'October customer', 999.00, '2026-10-31')`, [CANARY]);
  await VIEW('id, account, customer, amount, posted');
  writeFileSync(path.join(share, 'mapping.csv'), 'account,group\n4000 Revenue,Revenue\n5000 COGS,Cost\n');

  const link = await auth.beginSignIn();
  const step1 = await fetch(link, { redirect: 'manual' });
  const request = new URL(step1.headers.get('location')!, base).searchParams.get('request')!;
  const answered = await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json();
  await fetch(answered.redirect);
  await skills.syncSkills();
  const source = { name: 'actuals', kind: 'postgres', host: db.hostname, port: Number(db.port || 5432), database: db.pathname.slice(1), user: decodeURIComponent(db.username), password_env: 'E2E_ERP_PASSWORD',
    query: 'select * from erp.v_gl where posted between {{period_start}} and {{period_end}} order by id' };
  const job = { name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [source, { name: 'mapping', kind: 'file', path: path.join(share, 'mapping.csv') }],
    schedule: { cadence: 'monthly', day: 3, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' } };
  assert.throws(() => jobs.saveJob({ ...job, check: 'yearly' }), /check must be daily, weekly or monthly/);
  jobs.saveJob(job);
});

test('before the first run there is nothing to compare with, and the check says so without raising a flag', async () => {
  assert.equal(health.checkDue(jobs.getJob('ledger')), true, 'never checked, so it is due');
  const r = await health.checkJob('ledger', 'schedule');
  assert.equal(r.status, 'ok');
  assert.equal(r.compared_with, null);
  assert.ok(notesOf(r).includes('This job has not had a good run yet, so there is nothing to compare with.'));
  assert.equal(r.reported, true);
  const [row] = await shown();
  assert.deepEqual({ job: row!.job_name, status: row!.status, with: row!.compared_with, trigger: row!.trigger, computer: row!.computer }, { job: 'ledger', status: 'ok', with: null, trigger: 'schedule', computer: os.hostname() });
  assert.equal(health.checkDue(jobs.getJob('ledger')), false, 'just checked');
});

test('a good run leaves a baseline on the machine, with the detail end2end is never sent', async () => {
  outside.reset();
  outside.script = goodRun;
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  const b = readBaseline('ledger')!;
  assert.deepEqual({ period: b.period, version: b.skill_version, model: b.model }, { period: '2026-11', version: 1, model: 'claude-sonnet-5-5' });
  assert.deepEqual(b.sources.map((s) => [s.name, s.rows, s.columns.join(',')]), [['actuals', 3, 'id,account,customer,amount,posted'], ['mapping', null, 'account,group']]);
  assert.match(b.sources[1]!.sha256!, /^[0-9a-f]{64}$/);
  assert.deepEqual(b.kept.map((k) => k.file), ['summary.json']);
  const run = (await (await web(admin, 'GET', '/api/runs')).json()).runs[0];
  assert.deepEqual(run.flags, [], 'a first run has nothing to differ from');
});

test('a quiet check: nothing changed, nothing is kept, no model is asked anything, and the record stays quiet', async () => {
  const calls = outside.calls.length;
  const r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ status: r.status, findings: r.findings, with: r.compared_with }, { status: 'ok', findings: [], with: '2026-11' });
  assert.equal(outside.calls.length, calls, 'no question was sent to a model');
  assert.deepEqual(outside.modelLookups.slice(-1), ['claude-sonnet-5-5'], 'the model was looked up, which costs nothing');
  assert.deepEqual(readdirSync(path.join(home, 'jobs', 'ledger')).filter((f) => f.startsWith('.check')), [], 'the data read for the check was deleted');
  assert.deepEqual(await recorded('job.check_flagged'), []);
});

test('data: columns go missing. The job is flagged with a count; the names stay on the machine', async () => {
  await pool.query('drop view erp.v_gl');
  await VIEW('id, account, amount, posted, region');
  const r = await health.checkJob('ledger', 'schedule');
  assert.equal(r.status, 'flagged');
  assert.deepEqual(flagsOf(r), ['actuals: 1 column that was there at the last good run is gone.']);
  assert.deepEqual(notesOf(r), ['actuals: 1 new column since the last good run.']);
  assert.deepEqual(r.findings.map((f) => f.local), ['actuals: gone: customer', 'actuals: new: region']);

  const [row] = await shown();
  assert.equal(row!.status, 'flagged');
  const sent = JSON.stringify(await inOrg('select * from job_checks')) + JSON.stringify(await inOrg(`select detail from audit_events where action like 'job.%'`));
  for (const secret of ['customer', 'region', CANARY, 'erp.', share, delivered]) assert.ok(!sent.includes(secret), `end2end must not hold "${secret}"`);
  assert.deepEqual(await recorded('job.check_flagged'), [{ job: 'ledger', computer: os.hostname(), to_look_at: 1, first: 'actuals: 1 column that was there at the last good run is gone.' }]);
  await health.checkJob('ledger', 'schedule');
  assert.equal((await recorded('job.check_flagged')).length, 1, 'the same flag again is not recorded twice');
  assert.match(readFileSync(health.healthLog('ledger'), 'utf8').trim().split('\n').at(-1)!, /"local":"actuals: gone: customer"/);
});

test('a flag does not stop the job: the run goes ahead, carries what was different, and becomes the new baseline', async () => {
  outside.reset();
  outside.script = goodRun;
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  const run = (await (await web(admin, 'GET', '/api/runs')).json()).runs[0];
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.flags, [
    { kind: 'data', level: 'flag', text: 'actuals: 1 column that was there at the last good run is gone.' },
    { kind: 'data', level: 'note', text: 'actuals: 1 new column since the last good run.' },
  ]);
  const r = await health.checkJob('ledger', 'schedule');
  assert.equal(r.status, 'ok', 'compared with the newest good run, nothing is different');
  assert.deepEqual(await recorded('job.check_cleared'), [{ job: 'ledger', computer: os.hostname() }]);
});

test('data: a period already reported changes, rows collapse, a source stops answering', async () => {
  await pool.query(`insert into erp.gl (account, customer, amount, posted) values ('4000 Revenue', 'Late entry', 10, '2026-11-30')`);
  let r = await health.checkJob('ledger', 'schedule');
  assert.equal(r.status, 'ok');
  assert.deepEqual(notesOf(r), ['actuals: 2026-11 now has 4 rows. It had 3 when it was run, so the data for a period already reported has changed.']);

  await pool.query(`update erp.gl set posted = '2026-10-15' where posted > '2026-11-04'`);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['actuals: rows went from 3 to 1 (-67%) for 2026-11, a period already run.']);

  await pool.query(`update erp.gl set posted = '2026-10-15'`);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['actuals: returns no rows now. The last good run had 3.']);

  await pool.query('drop view erp.v_gl');
  r = await health.checkJob('ledger', 'schedule');
  assert.equal(flagsOf(r).length, 1);
  assert.match(flagsOf(r)[0]!, /^actuals: /);
  assert.ok(!flagsOf(r)[0]!.includes('v_gl') && !flagsOf(r)[0]!.includes('erp'), 'the database\'s own message, which can quote data, is not sent');
  assert.match(r.findings.find((f) => f.level === 'flag')!.local!, /v_gl/, 'the machine keeps the full reason');

  writeFileSync(path.join(share, 'mapping.csv'), 'account,group\n4000 Revenue,Sales\n5000 COGS,Cost\n');
  await VIEW('id, account, amount, posted, region');
  await pool.query(`update erp.gl set posted = '2026-11-15' where id <= 3`);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ status: r.status, notes: notesOf(r) }, { status: 'ok', notes: ['mapping: the file for 2026-11, a period already run, has been changed since that run.'] });
  rmSync(path.join(share, 'mapping.csv'));
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['mapping: the file mapping.csv was not found in the folder the job points to.']);
  writeFileSync(path.join(share, 'mapping.csv'), 'account,group\n4000 Revenue,Revenue\n5000 COGS,Cost\n');
});

test('model: deprecated, gone, or swapped for another', async () => {
  outside.models['claude-sonnet-5-5'] = 'deprecated';
  let r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['Claude has marked the model claude-sonnet-5-5 as deprecated, with 2027-03-01 as its date. Choose a newer one before it is retired.']);
  outside.models['claude-sonnet-5-5'] = 'retired';
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['Claude has retired the model claude-sonnet-5-5. An admin chooses another under Admin settings, Vendors.']);
  delete outside.models['claude-sonnet-5-5'];
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['Claude no longer offers the model claude-sonnet-5-5. An admin chooses another under Admin settings, Vendors.']);

  assert.equal((await web(admin, 'PUT', '/api/keyless', { ...KEYLESS, model: 'claude-haiku-5-5' })).status, 200);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ status: r.status, notes: notesOf(r) }, { status: 'ok', notes: ['The model changed from claude-sonnet-5-5 to claude-haiku-5-5 since the last good run.'] });

  outside.identityDown = true;
  forgetVendorToken();
  r = await health.checkJob('ledger', 'schedule');
  assert.equal(r.status, 'flagged', 'a machine that cannot sign in to Claude cannot run the job');
  assert.equal(r.findings.find((f) => f.level === 'flag')!.kind, 'model');
  outside.identityDown = false;
  outside.models['claude-sonnet-5-5'] = 'active';
  assert.equal((await web(admin, 'PUT', '/api/keyless', KEYLESS)).status, 200);
  assert.equal((await health.checkJob('ledger', 'schedule')).status, 'ok');
});

test('skill: a new approved version is noted; a skill this machine may no longer run is flagged', async () => {
  const again = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: skillZip('\n\nRound to cents.') })).json();
  assert.equal((await web(admin, 'POST', `/api/skills/${again.skillId}/versions/2/approve`, {})).status, 200);
  let r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ status: r.status, notes: notesOf(r) }, { status: 'ok', notes: ['The skill changed from version 1 to version 2 since the last good run.'] });

  assert.equal((await web(admin, 'PUT', `/api/skills/${skillId}/access`, { mode: 'restricted' })).status, 200);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['There is no skill named "ledger-summary" on the machine: not published, or its account is not allowed to run it.']);
  assert.equal((await web(admin, 'PUT', `/api/skills/${skillId}/access`, { mode: 'everyone' })).status, 200);
  assert.equal((await health.checkJob('ledger', 'schedule')).status, 'ok');
});

test('carried-over files: edited by hand between runs, or gone', async () => {
  const kept = path.join(home, 'jobs', 'ledger', 'saved', 'summary.json');
  const original = readFileSync(kept);
  writeFileSync(kept, '{"rows": 3, "total": 999999}');
  let r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['summary.json, which the job carries from one run to the next, was changed outside a run.']);
  assert.equal(r.findings[r.findings.length - 1]!.kind, 'reference');
  rmSync(kept);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(flagsOf(r), ['summary.json, which the job carries from one run to the next, is missing.']);
  writeFileSync(kept, original);
});

test('it runs by itself: each job on its own rhythm, one line in the machine\'s log', async () => {
  const lines: string[] = [];
  await health.checkDueJobs((l) => lines.push(l));
  assert.deepEqual(lines, [], 'checked a moment ago, weekly by default: not due');
  await health.checkDueJobs((l) => lines.push(l), new Date(Date.now() + 8 * 86_400_000));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^health check, ledger: nothing to look at \(1 change noted\)$/);
  assert.equal((await shown())[0]!.trigger, 'schedule');
  jobs.saveJob({ ...jobs.getJob('ledger'), check: 'monthly' });
  lines.length = 0;
  await health.checkDueJobs((l) => lines.push(l), new Date(Date.now() + 8 * 86_400_000));
  assert.deepEqual(lines, [], 'a monthly check is not due after eight days');
  assert.equal(health.describeCheck(jobs.getJob('ledger')), 'every month');
});

test('end2end works the status out for itself, keeps a bounded history, and takes reports only from a signed-in machine', async () => {
  assert.equal((await fetch(base + '/runner/checks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await auth.api('/runner/checks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ checked_at: new Date().toISOString() }) })).status, 400);
  const lie = await auth.api('/runner/checks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job: 'other-job', status: 'ok', checked_at: new Date().toISOString(), findings: [{ kind: 'data', level: 'flag', text: 'x'.repeat(900) }, { kind: 'nonsense', level: 'loud', text: 'kept as a note' }] }) });
  assert.equal(lie.status, 201);
  assert.equal((await lie.json()).status, 'flagged');
  const rows = await shown();
  assert.deepEqual(rows.map((r) => [r.job_name, r.status]), [['other-job', 'flagged'], ['ledger', 'ok']], 'flagged jobs first');
  assert.equal(rows[0]!.findings[0]!.text.length, 400);
  assert.deepEqual(rows[0]!.findings[1], { kind: 'data', level: 'note', text: 'kept as a note' });
  for (let i = 0; i < 70; i++) await withOrgJob(orgId, (c) => c.query(`insert into job_checks (org_id, computer, job_name, status, checked_at) values ($1, $2, 'ledger', 'ok', now() - ($3 || ' hours')::interval)`, [orgId, os.hostname(), String(i + 1)]));
  await health.checkJob('ledger', 'person');
  assert.equal((await inOrg(`select 1 from job_checks where job_name = 'ledger'`)).length, 60);
  assert.equal((await shown()).find((r) => r.job_name === 'ledger')!.trigger, 'person');
});
