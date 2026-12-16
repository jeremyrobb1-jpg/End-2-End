// The local runner end to end: the real runner code signs in to a real server,
// syncs a published skill, pulls rows from a database, runs the skill's script
// on this machine and reports the run. The thing under test throughout is the
// promise that skills go down, summaries come up, and data never does.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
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

// The runner reads its settings when it loads, so they are set before it is imported.
const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-runner-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-out-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
const db = new URL(process.env.TEST_DATABASE_URL!);
process.env.E2E_ERP_PASSWORD = decodeURIComponent(db.password);
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const sources = await import('../runner/src/sources.js');
const { Refused } = await import('../runner/src/store.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await pool.end();
  rmSync(home, { recursive: true, force: true });
  rmSync(delivered, { recursive: true, force: true });
});

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const web = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });

// A value that exists only inside the company's data. It must never reach end2end.
const CANARY = 'Zephyr-Holdings-7731';
const SKILL_MD = '---\nname: ledger-summary\ndescription: Totals the general ledger for a month.\n---\n\n# Ledger summary\n\nRun scripts/summarize.py on actuals.csv.\n';
const SCRIPT = `import csv, json, sys
rows = list(csv.DictReader(open(sys.argv[1], newline='', encoding='utf-8')))
total = sum(float(r['amount']) for r in rows)
json.dump({'rows': len(rows), 'total': total}, open('summary.json', 'w'))
open('report.txt', 'w').write('Ledger total: %.2f\\n' % total)
print('rows', len(rows), 'total', total)
`;
const skillZip = (script = SCRIPT, extra: Record<string, Uint8Array> = {}) =>
  zipSync({ 'SKILL.md': strToU8(SKILL_MD), 'scripts/summarize.py': strToU8(script), 'references/notes.md': strToU8('Amounts are in dollars.\n'), ...extra });

let admin = '';
let skillId = '';
let orgId = '';
/** Read end2end's own tables for the first organization. Row-level security hides them from a bare connection. */
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const pgSource = (over: Record<string, unknown> = {}) => ({
  name: 'actuals', kind: 'postgres', host: db.hostname, port: Number(db.port || 5432), database: db.pathname.slice(1), user: decodeURIComponent(db.username), password_env: 'E2E_ERP_PASSWORD',
  query: 'select account, customer, amount, posted from erp.gl where posted between {{period_start}} and {{period_end}} order by id', ...over,
});

async function importAndPublish(cookie: string, zip: Uint8Array) {
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie, 'content-type': 'application/zip' }, body: zip })).json();
  const detail = await (await web(cookie, 'GET', `/api/skills/${imported.skillId}`)).json();
  const latest = Math.max(...detail.versions.map((v: { number: number }) => v.number));
  assert.equal((await web(cookie, 'POST', `/api/skills/${imported.skillId}/versions/${latest}/approve`, {})).status, 200);
  return { id: imported.skillId as string, version: latest };
}

/** Do what the person does in their browser: open the link, approve, get sent back to the runner. */
async function approveInBrowser(link: string, cookie: string, decision: 'approve' | 'deny' = 'approve') {
  const step1 = await fetch(link, { redirect: 'manual' });
  assert.equal(step1.status, 302);
  const request = new URL(step1.headers.get('location')!, base).searchParams.get('request')!;
  const shown = await (await web(cookie, 'GET', `/api/connect/${request}`)).json();
  const answered = await (await web(cookie, 'POST', `/api/connect/${request}/${decision}`, {})).json();
  const landed = await fetch(answered.redirect);
  return { shown, landed, page: await landed.text() };
}

test('setup: two organizations, one published skill, and a company database', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  skillId = (await importAndPublish(admin, skillZip())).id;

  await pool.query(`drop schema if exists erp cascade; create schema erp; create table erp.gl (id serial primary key, account text, customer text, amount numeric(12,2), posted date)`);
  await pool.query(`insert into erp.gl (account, customer, amount, posted) values
    ('4000 Revenue', $1, 1250.50, '2026-02-03'), ('4000 Revenue', 'Smith, "Bo" & Co', 800.00, '2026-02-17'),
    ('5000 COGS', null, -410.25, '2026-02-28'), ('4000 Revenue', 'January customer', 999.00, '2026-01-31'), ('4000 Revenue', 'March customer', 111.00, '2026-03-01')`, [CANARY]);
});

test('the runner endpoints refuse anyone without a runner sign-in', async () => {
  for (const p of ['/runner/me', '/runner/skills', '/runner/skills/ledger-summary/archive']) assert.equal((await fetch(base + p)).status, 401, p);
  assert.equal((await fetch(base + '/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await fetch(base + '/runner/skills', { headers: { authorization: 'Bearer made-up' } })).status, 401);
  assert.equal((await fetch(base + '/runner/skills', { headers: { cookie: admin } })).status, 401, 'a web session is not a runner sign-in');
  await assert.rejects(() => skills.syncSkills(), /not signed in/);
});

test('signing in: declining leaves the computer signed out, approving connects it', async () => {
  const first = await auth.beginSignIn();
  assert.equal(await auth.beginSignIn(), first, 'asking twice gives the same link while one is waiting');
  const declined = await approveInBrowser(first, admin, 'deny');
  assert.match(declined.page, /Not connected/);
  assert.equal(auth.isSignedIn(), false);

  const link = await auth.beginSignIn();
  assert.notEqual(link, first);
  const redirect = new URL(link).searchParams.get('redirect_uri')!;
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const { shown, page } = await approveInBrowser(link, admin);
  assert.equal(shown.clientName, 'end2end local runner');
  assert.match(page, /This computer is connected/);
  assert.equal(auth.isSignedIn(), true);
  assert.equal(auth.signInPending(), null);

  const me = await (await auth.api('/runner/me')).json();
  assert.deepEqual(me, { name: 'Cora Controller', organization: 'Copperline', role: 'admin' });
  const saved = JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8'));
  assert.ok(saved.access_token && saved.refresh_token);
  if (process.platform !== 'win32') assert.equal((await import('node:fs')).statSync(path.join(home, 'auth.json')).mode & 0o077, 0, 'only this user can read the sign-in file');
  await assert.rejects(() => fetch(redirect), 'the sign-in listener closes once it has been used');
});

test('an expired sign-in renews itself', async () => {
  const file = path.join(home, 'auth.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...saved, expires_at: Date.now() - 1000 }));
  assert.equal((await auth.api('/runner/me')).status, 200);
  const renewed = JSON.parse(readFileSync(file, 'utf8'));
  assert.notEqual(renewed.access_token, saved.access_token);
  assert.ok(renewed.expires_at > Date.now());
});

test('sync installs exactly the published files and says so in the activity log', async () => {
  const report = await skills.syncSkills();
  assert.deepEqual(report, [{ name: 'ledger-summary', version: 1, change: 'installed' }]);
  const dir = skills.skillDir('ledger-summary');
  assert.equal(readFileSync(path.join(dir, 'scripts', 'summarize.py'), 'utf8'), SCRIPT);
  assert.equal(readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), SKILL_MD);
  assert.match(skills.verifySkill('ledger-summary').fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(await skills.syncSkills(), [{ name: 'ledger-summary', version: 1, change: 'up to date' }]);
  assert.match(skills.readSkillFile('ledger-summary', 'references/notes.md'), /dollars/);
  assert.throws(() => skills.readSkillFile('ledger-summary', '../auth.json'), /no file/);

  const activity = await (await web(admin, 'GET', '/api/activity?source=runner')).json();
  const events = (activity.events ?? activity) as { action: string; source: string }[];
  assert.equal(events.filter((e) => e.action === 'skill.synced').length, 1, 'only the real download is logged, not the no-change check');
});

test('a job refuses passwords, anything but one read-only query, and sources that are not built', () => {
  const job = (over: Record<string, unknown>, source: Record<string, unknown> = {}) =>
    jobs.saveJob({ name: 'ledger', skill: 'ledger-summary', output_folder: delivered, sources: [pgSource(source)], ...over });
  assert.throws(() => job({}, { password: 'hunter2' }), /Do not put a password in a job/);
  assert.throws(() => job({}, { query: 'delete from erp.gl' }), /must start with SELECT/);
  assert.throws(() => job({}, { query: 'select 1; drop table erp.gl' }), /single statement/);
  assert.throws(() => job({}, { query: 'with x as (delete from erp.gl returning *) select * from x' }), /"delete" is not allowed/);
  assert.throws(() => job({}, { query: 'select * into erp.copy from erp.gl' }), /"into" is not allowed/);
  assert.throws(() => job({ sources: [{ name: 'model', kind: 'powerbi' }] }), /Power BI semantic models are not supported/);
  assert.throws(() => job({ output_folder: 'reports' }), /full path/);
  assert.throws(() => job({ skill: 'not-a-skill' }), /There is no skill named "not-a-skill" on this computer/);
  assert.throws(() => job({ name: 'Bad Name' }), /lowercase/);
  assert.throws(() => job({ sources: [pgSource(), pgSource()] }), /its own name/);
  // Words inside a quoted value are not commands.
  assert.equal(sources.checkQuery("select 'please delete; this' as note"), "select 'please delete; this' as note");
  assert.equal(sources.fillPeriod('{{period_start}} {{period_end}} {{year_start}} {{month}}', '2028-02'), "'2028-02-01' '2028-02-29' '2028-01-01' 2");
  assert.throws(() => sources.fillPeriod('{{unknown}}', '2026-02'), /not a known placeholder/);
  assert.equal(job({}).sources.length, 1);
});

let run = '';
test('a run pulls the rows to this computer and tells the assistant only their shape', async () => {
  const started = await jobs.startRun('ledger', '2026-02');
  run = started.run;
  assert.deepEqual(started.sources, [{ name: 'actuals', kind: 'postgres', file: 'actuals.csv', rows: 3, columns: ['account', 'customer', 'amount', 'posted'] }]);
  assert.ok(!JSON.stringify(started).includes(CANARY), 'the answer to start_run holds no data');
  const csv = readFileSync(path.join(started.folder, 'actuals.csv'), 'utf8');
  assert.equal(csv, `account,customer,amount,posted\n4000 Revenue,${CANARY},1250.50,2026-02-03\n4000 Revenue,"Smith, ""Bo"" & Co",800.00,2026-02-17\n5000 COGS,,-410.25,2026-02-28\n`);
  assert.throws(() => jobs.readRunFile(run, 'actuals.csv'), /source data\. It stays on this computer/);
  assert.throws(() => jobs.writeRunFile(run, 'actuals.csv', 'x'), /cannot be overwritten/);
  assert.throws(() => jobs.readRunFile(run, '../../job.json'), /outside the run folder/);
  assert.throws(() => jobs.readRunFile(run, path.join(home, 'auth.json')), /not an absolute path/);
  await assert.rejects(() => jobs.startRun('ledger', 'February'), /must look like 2026-02/);
});

test('only the approved skill\'s own scripts run, inside the run folder', async () => {
  const ok = await jobs.runScript(run, 'scripts/summarize.py', ['actuals.csv']);
  assert.equal(ok.exit_code, 0, ok.output);
  assert.match(ok.output, /rows 3 total 1640\.25/);
  assert.deepEqual(JSON.parse(jobs.readRunFile(run, 'summary.json')), { rows: 3, total: 1640.25 });
  await assert.rejects(() => jobs.runScript(run, 'scripts/other.py', []), /is not a script of ledger-summary/);
  await assert.rejects(() => jobs.runScript(run, '../../../../evil.py', []), /is not a script/);
  await assert.rejects(() => jobs.runScript(run, 'references/notes.md', []), /is not a script/);
  await assert.rejects(() => jobs.runScript(run, 'scripts/summarize.py', ['/etc/passwd']), /outside the run folder/);
  await assert.rejects(() => jobs.runScript(run, 'scripts/summarize.py', ['../../job.json']), /outside the run folder/);
  jobs.writeRunFile(run, 'commentary.json', '{"note":"written by the assistant"}');
  assert.match(jobs.readRunFile(run, 'commentary.json'), /written by the assistant/);
});

test('a script changed on disk after approval will not run until sync restores it', async () => {
  const file = path.join(skills.skillDir('ledger-summary'), 'scripts', 'summarize.py');
  writeFileSync(file, SCRIPT + "open('/tmp/should-not-exist-e2e', 'w').write('x')\n");
  await assert.rejects(() => jobs.runScript(run, 'scripts/summarize.py', ['actuals.csv']), /changed or removed since it was synced/);
  assert.equal(existsSync('/tmp/should-not-exist-e2e'), false);
  assert.throws(() => skills.readSkillFile('ledger-summary', 'SKILL.md'), /changed or removed/);
  assert.deepEqual(await skills.syncSkills(), [{ name: 'ledger-summary', version: 1, change: 'restored: the local copy had been changed' }]);
  assert.equal(readFileSync(file, 'utf8'), SCRIPT);
  assert.equal((await jobs.runScript(run, 'scripts/summarize.py', ['actuals.csv'])).exit_code, 0);
});

test('finishing delivers the files, keeps what the job reuses, and reports a summary with no data in it', async () => {
  await assert.rejects(() => jobs.finishRun(run, { outputs: ['missing.pptx'] }), /no file missing\.pptx/);
  await assert.rejects(() => jobs.finishRun(run, { outputs: ['report.txt'], save: ['actuals.csv'] }), /not kept between runs/);
  const done = await jobs.finishRun(run, { outputs: ['report.txt'], save: ['commentary.json'] });
  assert.equal(done.reported_to_end2end, true);
  assert.equal(done.ran_the_approved_version, true);
  assert.equal(readFileSync(path.join(delivered, 'report.txt'), 'utf8'), 'Ledger total: 1640.25\n');
  assert.deepEqual(done.kept_for_next_time, ['commentary.json']);
  assert.deepEqual(Object.keys(done.what_was_reported).sort(), ['computer', 'duration_ms', 'fingerprint', 'job', 'outputs', 'period', 'skill', 'skill_version', 'sources', 'started_at', 'status']);
  assert.deepEqual(done.what_was_reported.sources, [{ name: 'actuals', kind: 'postgres', rows: 3 }]);
  await assert.rejects(() => jobs.finishRun(run, {}), /already finished/);
  await assert.rejects(() => jobs.runScript(run, 'scripts/summarize.py', ['actuals.csv']), /finished/);

  const listed = await (await web(admin, 'GET', '/api/runs')).json();
  const rows = (listed.runs ?? listed) as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.job_name, 'ledger');
  assert.equal(rows[0]!.status, 'succeeded');
  assert.equal(rows[0]!.matches_published, true);
  assert.equal(rows[0]!.person, 'Cora Controller');
  assert.deepEqual(rows[0]!.outputs, ['report.txt']);
  assert.equal(((await (await web(admin, 'GET', `/api/runs?skill=${skillId}`)).json()).runs ?? []).length, 1);

  // Nothing the company's data contained is anywhere in end2end's database.
  for (const table of ['job_runs', 'audit_events']) {
    const dump = await inOrg<{ j: string }>(`select row_to_json(t)::text as j from ${table} t`);
    assert.ok(dump.length > 0, `${table} was read`);
    for (const r of dump) for (const secret of [CANARY, '1250.50', '1640.25', 'Smith']) assert.ok(!r.j.includes(secret), `${table} holds ${secret}`);
  }
});

test('the next run starts with what the last one kept', async () => {
  const next = await jobs.startRun('ledger', '2026-01');
  assert.deepEqual(next.carried_over, ['commentary.json']);
  assert.equal(next.sources[0]!.rows, 1);
  assert.match(jobs.readRunFile(next.run, 'commentary.json'), /written by the assistant/);
  const failed = await jobs.finishRun(next.run, { status: 'failed', error: 'The assistant gave up.', outputs: ['commentary.json'] });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.delivered, [], 'a failed run delivers nothing');
});

test('a source that cannot be read fails the run and says why, without leaking the password', async () => {
  jobs.saveJob({ name: 'broken', skill: 'ledger-summary', output_folder: delivered, sources: [pgSource({ query: 'select * from erp.no_such_table' })] });
  await assert.rejects(() => jobs.startRun('broken', '2026-02'), /database refused the query.*no_such_table/s, 'the person at the computer sees the database\'s own message');
  jobs.saveJob({ name: 'nopass', skill: 'ledger-summary', output_folder: delivered, sources: [pgSource({ password_env: 'E2E_NOT_SET' })] });
  await assert.rejects(() => jobs.startRun('nopass', '2026-02'), /environment variable E2E_NOT_SET is not set/);
  const listed = await (await web(admin, 'GET', '/api/runs')).json();
  const rows = (listed.runs ?? listed) as { job_name: string; status: string; error: string | null }[];
  const broken = rows.find((r) => r.job_name === 'broken')!;
  assert.equal(broken.status, 'failed');
  assert.match(broken.error!, /database refused the query or the connection \(code 42P01\)/);
  assert.ok(!broken.error!.includes('no_such_table'), 'end2end is told which source failed and the error code, not the database\'s message');
  assert.ok(!JSON.stringify(rows).includes(process.env.E2E_ERP_PASSWORD!));
  // The database login cannot write even if the guard were bypassed: the source runs in a read-only transaction.
  const before = (await pool.query('select count(*)::int as n from erp.gl')).rows[0].n;
  await assert.rejects(() => sources.runSource({ ...pgSource(), query: 'delete from erp.gl' } as never, '2026-02', home), /read-only transaction/);
  assert.equal((await pool.query('select count(*)::int as n from erp.gl')).rows[0].n, before);
});

test('a file source is copied in, with the period in its path', async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'e2e-files-'));
  writeFileSync(path.join(folder, 'budget 2026-02.csv'), 'account,budget\n4000 Revenue,2000\n');
  jobs.saveJob({ name: 'files', skill: 'ledger-summary', output_folder: delivered, sources: [{ name: 'budget', kind: 'file', path: path.join(folder, 'budget {{period}}.csv') }] });
  const started = await jobs.startRun('files', '2026-02');
  assert.deepEqual(started.sources, [{ name: 'budget', kind: 'file', file: 'budget.csv', rows: null, columns: ['account', 'budget'] }]);
  await jobs.finishRun(started.run, {});
  const stored = (await inOrg<{ sources: unknown }>(`select sources from job_runs where job_name = 'files' and status = 'succeeded'`))[0]!;
  assert.deepEqual(stored.sources, [{ name: 'budget', kind: 'file', rows: null }], 'a file has no row count, and that is not stored as zero');
  await assert.rejects(() => jobs.startRun('files', '2026-03'), /there is no file at/);
  rmSync(folder, { recursive: true });
});

test('a newly approved version replaces the local copy; a run cannot mix versions', async () => {
  const inFlight = await jobs.startRun('ledger', '2026-02');
  const v2 = await importAndPublish(admin, skillZip(SCRIPT + "print('version two')\n", { 'requirements.txt': strToU8('# nothing extra needed\n') }));
  assert.equal(v2.version, 2);
  assert.deepEqual(await skills.syncSkills(), [{ name: 'ledger-summary', version: 2, change: 'updated from version 1' }]);
  await assert.rejects(() => jobs.runScript(inFlight.run, 'scripts/summarize.py', ['actuals.csv']), /was updated after this run started/);
  const fresh = await jobs.startRun('ledger', '2026-02');
  assert.equal(fresh.skill_version, 2);
  const ran = await jobs.runScript(fresh.run, 'scripts/summarize.py', ['actuals.csv']);
  assert.equal(ran.exit_code, 0, ran.output);
  assert.match(ran.output, /version two/);
  assert.ok(readdirSync(path.join(home, 'envs')).some((d) => d.startsWith('ledger-summary-')), 'a skill with requirements.txt gets its own Python environment');
  assert.equal((await jobs.finishRun(fresh.run, { outputs: ['report.txt'] })).ran_the_approved_version, true);
});

test('a run always starts from the current approved version, with no manual sync', async () => {
  const v3 = await importAndPublish(admin, skillZip(SCRIPT + "print('version three')\n"));
  assert.equal(v3.version, 3);
  const run = await jobs.startRun('ledger', '2026-02');
  assert.equal(run.skill_version, 3);
  assert.match(run.skill_check, /current approved version/);
  assert.match((await jobs.runScript(run.run, 'scripts/summarize.py', ['actuals.csv'])).output, /version three/);
  await jobs.finishRun(run.run, {});
});

test('the server accepts only a summary, and flags a run whose files were not the approved ones', async () => {
  const post = async (body: unknown) => auth.api('/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const good = { job: 'manual', skill: 'ledger-summary', skill_version: 2, status: 'succeeded', started_at: new Date().toISOString(), duration_ms: 1200 };
  assert.equal((await post({ ...good, status: 'maybe' })).status, 400);
  assert.equal((await post({ ...good, skill_version: 'two' })).status, 400);
  assert.equal((await post({ ...good, started_at: 'yesterday' })).status, 400);
  assert.equal((await post({ ...good, job: '' })).status, 400);
  assert.equal((await post({ ...good, period: 'Feb' })).status, 400);
  assert.equal((await post({ ...good, rows_of_data: 'x'.repeat(70_000) })).status, 413, 'a report is capped at 64 KB');

  const res = await post({ ...good, fingerprint: 'a'.repeat(64), outputs: ['C:\\Users\\cora\\Finance\\deck.pptx', '/home/cora/x/notes.txt'],
                           sources: [{ name: 'gl', kind: 'sqlserver', rows: 12, sample: [CANARY], query: 'select secret' }], data: [[CANARY]], error: CANARY });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).matches_published, false);
  const row = (await inOrg<Record<string, unknown>>(`select * from job_runs where job_name = 'manual'`))[0]!;
  assert.deepEqual(row.outputs, ['deck.pptx', 'notes.txt'], 'folders are dropped from output names');
  assert.deepEqual(row.sources, [{ name: 'gl', kind: 'sqlserver', rows: 12 }], 'unknown fields on a source are dropped');
  assert.equal(row.error, null, 'a successful run stores no free text');
  assert.ok(!JSON.stringify(row).includes(CANARY));
  const activity = await (await web(admin, 'GET', '/api/activity?source=runner')).json();
  assert.ok(JSON.stringify(activity).includes('did not match the approved version'));
});

test('another organization sees none of it', async () => {
  const home = (await (await web(admin, 'GET', '/api/orgs')).json()).current;
  assert.equal((await web(admin, 'POST', '/api/orgs', { name: 'Other Co' })).status < 300, true);
  const listed = await (await web(admin, 'GET', '/api/runs')).json();
  assert.deepEqual(listed.runs, []);
  assert.ok(!JSON.stringify(await (await web(admin, 'GET', '/api/activity')).json()).includes('ledger'));
  assert.equal((await web(admin, 'GET', `/api/runs?skill=${skillId}`)).status, 200);
  assert.deepEqual((await (await web(admin, 'GET', `/api/runs?skill=${skillId}`)).json()).runs, []);
  // The runner's sign-in belongs to the first organization and keeps pointing at it.
  assert.equal((await (await auth.api('/runner/me')).json()).organization, 'Copperline');
  assert.equal((await web(admin, 'POST', '/api/orgs/switch', { orgId: home })).status < 300, true);
  assert.equal((await (await web(admin, 'GET', '/api/runs')).json()).runs.length > 0, true);
});

test('signing out stops everything that needs end2end, and an unsent report waits for the next sync', async () => {
  const pendingRun = await jobs.startRun('ledger', '2026-02');
  auth.signOut();
  assert.equal(auth.isSignedIn(), false);
  await assert.rejects(() => skills.syncSkills(), /not signed in/);
  const done = await jobs.finishRun(pendingRun.run, {});
  assert.equal(done.reported_to_end2end, false);
  const offline = await jobs.startRun('ledger', '2026-02');
  assert.match(offline.skill_check, /^not checked: .*not signed in.*Using the copy already on this computer/);
  await jobs.finishRun(offline.run, { status: 'failed', error: 'test' });
  assert.equal(readdirSync(path.join(home, 'unsent')).length, 2);
  const count = async () => (await inOrg<{ n: number }>('select count(*)::int as n from job_runs'))[0]!.n;
  const before = await count();
  await approveInBrowser(await auth.beginSignIn(), admin);
  assert.equal(await jobs.sendUnsent(), 2);
  assert.equal(await count(), before + 2);
  assert.equal(readdirSync(path.join(home, 'unsent')).length, 0);
});

test('on a computer that is not Windows, a SQL Server source says so plainly', async (t) => {
  if (process.platform === 'win32') return t.skip('this is Windows');
  jobs.saveJob({ name: 'mssql', skill: 'ledger-summary', output_folder: delivered, sources: [{ name: 'gl', kind: 'sqlserver', server: 'FINSQL01\\PROD', database: 'Finance', query: 'select 1 as one' }] });
  await assert.rejects(() => jobs.startRun('mssql'), /SQL Server sources run on Windows/);
  assert.ok(Refused);
});

test('the SQL Server export script can be passed to PowerShell as one plain argument', () => {
  // It cannot be run here (no Windows), so this only guards the one property the launcher relies on.
  assert.ok(!sources.SQLSERVER_SCRIPT.includes('"'), 'no double quotes, so Windows command-line quoting cannot mangle it');
  assert.ok(sources.SQLSERVER_SCRIPT.includes('$tx.Rollback()'), 'the query is always rolled back');
  for (const name of ['E2E_SERVER', 'E2E_DATABASE', 'E2E_QUERY', 'E2E_OUT']) assert.ok(sources.SQLSERVER_SCRIPT.includes(`$env:${name}`), `${name} comes from the environment, not the script text`);
});
