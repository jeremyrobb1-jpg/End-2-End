// Runs with nobody present, done by ChatGPT instead of Claude: the same machine,
// the same no-key sign-in idea, the same tools and limits, the same health check.
// Microsoft's identity service and OpenAI are local stand-ins that follow OpenAI's
// published token exchange and Responses formats; the runner and the server are real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const home = mkdtempSync(path.join(os.tmpdir(), 'e2e-chatgpt-'));
const delivered = mkdtempSync(path.join(os.tmpdir(), 'e2e-chatgpt-out-'));
process.env.END2END_URL = base;
process.env.END2END_HOME = home;
process.env.END2END_NO_BROWSER = '1';
process.env.END2END_IMDS_URL = `${world.url}/metadata/identity/oauth2/token`;
process.env.ANTHROPIC_BASE_URL = world.url;
process.env.OPENAI_BASE_URL = world.url;
process.env.OPENAI_AUTH_URL = `${world.url}/oauth/token`;
process.env.END2END_RETRY_MS = '5';
delete process.env.IDENTITY_ENDPOINT;
delete process.env.END2END_CHECK_MS;
const db = new URL(process.env.TEST_DATABASE_URL!);
process.env.E2E_ERP_PASSWORD = decodeURIComponent(db.password);
const auth = await import('../runner/src/auth.js');
const skills = await import('../runner/src/skills.js');
const jobs = await import('../runner/src/jobs.js');
const health = await import('../runner/src/health.js');
const scheduler = await import('../runner/src/scheduler.js');
const vendor = await import('../runner/src/vendor.js');
const { runUnattended } = await import('../runner/src/unattended.js');

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await world.close();
  await pool.end();
  for (const d of [home, delivered]) rmSync(d, { recursive: true, force: true });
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
print('rows', len(rows), 'total', total)
`),
});
const CLAUDE = { identity_source: 'azure', audience: 'api://1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901', organization_id: '9a8b7c6d-5e4f-4321-8765-0123456789ab', federation_rule_id: 'fdrl_01TestRule', service_account_id: 'svac_01TestAccount', workspace_id: '', model: 'claude-sonnet-5-5' };
const CHATGPT = { vendor: 'openai', identity_source: 'azure', audience: 'api://7f6e5d4c-3b2a-4190-8f7e-6d5c4b3a2910', identity_provider_id: 'wip_01TestProvider', service_account_id: 'user-svc-01TestAccount', model: 'gpt-5.2' };
const goodRun = (turn: number) =>
  turn === 0 ? { text: 'Starting.', tools: [{ name: 'read_run_file', input: { file: 'actuals.csv' } }, { name: 'run_script', input: { script: 'scripts/summarize.py', args: ['actuals.csv'] } }] }
  : turn === 1 ? { tools: [{ name: 'read_run_file', input: { file: 'report.txt' } }] }
  : { tools: [{ name: 'finish_run', input: { status: 'succeeded', outputs: ['report.txt'], save: ['summary.json'] } }] };

let admin = '';
let viewer = '';
let orgId = '';
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;
const pgSource = () => ({ name: 'actuals', kind: 'postgres', host: db.hostname, port: Number(db.port || 5432), database: db.pathname.slice(1), user: decodeURIComponent(db.username), password_env: 'E2E_ERP_PASSWORD',
  query: 'select account, customer, amount, posted from erp.gl where posted between {{period_start}} and {{period_end}} order by id' });

test('setup: a published skill, a company database, and a signed-in runner machine', async () => {
  admin = cookieOf(await web('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  await web(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await (await web(admin, 'GET', '/api/me')).json()).org.id;
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: SKILL })).json();
  assert.equal((await web(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {})).status, 200);
  const start = pw(), own = pw();
  await web(admin, 'POST', '/api/members', { name: 'Vic Viewer', email: 'vic@copperline.test', role: 'viewer', password: start });
  const first = cookieOf(await web('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: start }));
  await web(first, 'POST', '/api/auth/password', { current: start, next: own });
  viewer = cookieOf(await web('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: own }));
  await pool.query(`drop schema if exists erp cascade; create schema erp; create table erp.gl (id serial primary key, account text, customer text, amount numeric(12,2), posted date)`);
  await pool.query(`insert into erp.gl (account, customer, amount, posted) values ('4000 Revenue', $1, 1250.50, '2026-11-03'), ('4000 Revenue', 'Smith & Co', 800.00, '2026-11-17'), ('5000 COGS', null, -410.25, '2026-11-28')`, [CANARY]);
  const link = await auth.beginSignIn();
  const request = new URL((await fetch(link, { redirect: 'manual' })).headers.get('location')!, base).searchParams.get('request')!;
  await fetch((await (await web(admin, 'POST', `/api/connect/${request}/approve`, {})).json()).redirect);
  await skills.syncSkills();
});

test('keyless settings for ChatGPT: only an admin, only plain IDs, never a key, and kept apart from Claude\'s', async () => {
  const put = (who: string, body: Record<string, unknown>) => web(who, 'PUT', '/api/keyless', body);
  assert.equal((await put(viewer, CHATGPT)).status, 403);
  assert.equal((await put(admin, { ...CHATGPT, identity_provider_id: '' })).status, 400);
  assert.equal((await put(admin, { ...CHATGPT, service_account_id: 'has a space' })).status, 400);
  assert.equal((await put(admin, { ...CHATGPT, audience: '' })).status, 400);
  assert.equal((await put(admin, { ...CHATGPT, model: 'GPT 5' })).status, 400);
  const key = ['sk', 'proj', randomBytes(24).toString('base64url')].join('-');
  const refused = await put(admin, { ...CHATGPT, service_account_id: key });
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /^That looks like an API key\./);
  assert.deepEqual(await (await web(admin, 'GET', '/api/keyless')).json(), { keyless: null, openai: null });

  assert.equal((await put(admin, CHATGPT)).status, 200);
  assert.equal((await put(admin, CLAUDE)).status, 200);
  const both = await (await web(viewer, 'GET', '/api/keyless')).json();
  assert.deepEqual({ v: both.openai.vendor, provider: both.openai.identity_provider_id, account: both.openai.service_account_id, model: both.openai.model }, { v: 'openai', provider: 'wip_01TestProvider', account: 'user-svc-01TestAccount', model: 'gpt-5.2' });
  assert.deepEqual({ v: both.keyless.vendor, rule: both.keyless.federation_rule_id, model: both.keyless.model }, { v: 'anthropic', rule: 'fdrl_01TestRule', model: 'claude-sonnet-5-5' });
  const stored = JSON.stringify(await inOrg('select * from vendor_federation'));
  assert.ok(!stored.includes(key));
  const saved = (await inOrg<{ detail: Record<string, unknown> }>(`select detail from audit_events where action = 'vendor.keyless_saved' order by seq`)).map((r) => r.detail);
  assert.deepEqual(saved[0], { vendor: 'ChatGPT (OpenAI API)', provider: 'wip_01TestProvider', model: 'gpt-5.2', identity: 'Azure managed identity' });
  assert.equal((await auth.api('/runner/vendor?vendor=openai')).status, 200);
});

test('signing in to ChatGPT with no key: the machine\'s identity token is exchanged for one that lasts an hour', async () => {
  outside.reset();
  vendor.forgetVendorToken();
  const k = await vendor.keylessSettings('openai');
  const t = await vendor.vendorToken(k);
  assert.match(t.token, /^eyJ/);
  assert.equal(t.expires_in_seconds, 3600);
  const asked = new URL(outside.identityRequests[0]!.url, 'http://x');
  assert.equal(asked.searchParams.get('resource'), CHATGPT.audience, 'Microsoft is asked for a token for the OpenAI app registration');
  const sent = outside.openai.exchanges[0]!;
  assert.deepEqual(Object.keys(sent).sort(), ['grant_type', 'identity_provider_id', 'service_account_id', 'subject_token', 'subject_token_type']);
  assert.equal(sent.grant_type, 'urn:ietf:params:oauth:grant-type:token-exchange');
  assert.equal(sent.subject_token_type, 'urn:ietf:params:oauth:token-type:jwt');
  assert.equal(String(sent.subject_token).split('.').length, 3);
  await vendor.vendorToken(k);
  assert.equal(outside.openai.exchanges.length, 1, 'a token that is still good is reused');
  assert.equal(outside.exchanges.length, 0, 'Claude\'s sign-in was not involved');

  outside.openai.denyExchange = true;
  vendor.forgetVendorToken();
  await assert.rejects(() => vendor.vendorToken(k), /^Error: ChatGPT did not accept this machine's identity \(401\): JWT subject token verification failed\. The usual causes: /);
  outside.openai.denyExchange = false;
});

test('a job says which AI does the work, in the words people use', () => {
  const job = { name: 'ledger', skill: 'ledger-summary', description: 'Monthly ledger total', output_folder: delivered, sources: [pgSource()], schedule: { cadence: 'monthly', day: 3, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' } };
  assert.throws(() => jobs.saveJob({ ...job, vendor: 'gemini' }), /vendor must be claude or chatgpt/);
  assert.equal(jobs.saveJob({ ...job, vendor: 'claude' }).vendor, undefined, 'Claude is the default and is not written down');
  assert.equal(jobs.saveJob({ ...job, vendor: 'ChatGPT' }).vendor, 'openai');
});

test('an unattended run by ChatGPT: the same tools and limits, the result delivered, the data sent to nobody', async () => {
  outside.reset();
  outside.script = goodRun;
  const out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  assert.equal(readFileSync(path.join(delivered, 'report.txt'), 'utf8'), 'Ledger total: 1640.25\n');
  assert.equal(out.turns, 3);
  assert.deepEqual({ in: out.tokens_in, out: out.tokens_out }, { in: 900 + 901 + 902, out: 120 });
  assert.equal(outside.calls.length, 0, 'Claude was not called');
  assert.equal(outside.openai.calls.length, 3);

  const first = outside.openai.calls[0]!;
  assert.match(first.authorization, /^Bearer eyJ/);
  assert.deepEqual({ model: first.body.model, store: first.body.store, include: first.body.include }, { model: 'gpt-5.2', store: false, include: ['reasoning.encrypted_content'] }, 'ChatGPT is asked not to keep the conversation');
  assert.match(first.body.instructions, /No person is present/);
  assert.deepEqual(first.body.tools.map((t: { type: string; name: string }) => `${t.type}:${t.name}`), ['function:read_skill_file', 'function:list_run_files', 'function:read_run_file', 'function:write_run_file', 'function:run_script', 'function:finish_run']);
  assert.ok(first.body.tools.every((t: { parameters: { type: string } }) => t.parameters.type === 'object'));

  // The second request carries the first turn's calls back, with what each produced.
  const second = outside.openai.calls[1]!.body.input as any[];
  const outputs = second.filter((i) => i.type === 'function_call_output');
  assert.deepEqual(outputs.map((o) => o.call_id), ['call_0_0', 'call_0_1']);
  assert.match(outputs[0].output, /^Refused: actuals\.csv is source data/, 'ChatGPT asked to read the data and was refused');
  assert.match(outputs[1].output, /rows 3 total 1640\.25/);
  assert.ok(second.some((i) => i.type === 'function_call' && i.call_id === 'call_0_1'), 'its own calls are handed back as it gave them');

  const everything = JSON.stringify(outside.openai.calls.map((c) => c.body));
  for (const secret of [CANARY, 'Smith & Co', '1250.50', decodeURIComponent(db.password)]) assert.ok(!everything.includes(secret), `ChatGPT must not be sent "${secret}"`);
  const run = (await (await web(admin, 'GET', '/api/runs')).json()).runs[0];
  assert.deepEqual({ status: run.status, trigger: run.trigger, model: run.model, tokens: run.tokens_in + run.tokens_out, matches: run.matches_published }, { status: 'succeeded', trigger: 'schedule', model: 'gpt-5.2', tokens: 2823, matches: true });
  assert.ok(!JSON.stringify(await inOrg('select * from job_runs')).includes(CANARY));
});

test('a busy ChatGPT is retried, and a token that stops working mid-run is replaced without a person', async () => {
  outside.reset();
  outside.script = goodRun;
  outside.openai.failNext = 2;
  let out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  assert.equal(outside.openai.calls.length, 5, 'two busy answers, then three turns');

  outside.reset();
  outside.script = (turn: number) => {
    if (turn === 1) outside.openai.validTokens.clear();
    return goodRun(turn);
  };
  out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  assert.ok(outside.openai.exchanges.length >= 1, 'the machine signed in again by itself');
});

test('when ChatGPT declines, gives up, or cannot be signed in to, the run fails visibly and says which AI', async () => {
  outside.reset();
  outside.script = () => ({ refusal: true });
  let out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.deepEqual({ status: out.status, reason: out.reason }, { status: 'failed', reason: 'ChatGPT declined to carry out this run.' });

  outside.reset();
  outside.script = () => ({ text: 'Shall I go ahead?' });
  out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.equal(out.reason, 'ChatGPT stopped without finishing the run.');

  outside.reset();
  outside.script = () => ({ tools: [{ name: 'finish_run', input: { status: 'failed', reason: `The total for ${CANARY} looks wrong.` } }] });
  out = await runUnattended('ledger', '2026-11', 'schedule');
  const run = (await (await web(admin, 'GET', '/api/runs')).json()).runs[0];
  assert.equal(run.error, 'ChatGPT stopped the run. Its reason is in the run log on the runner machine.');
  assert.ok(!JSON.stringify(run).includes(CANARY));

  outside.reset();
  outside.openai.denyExchange = true;
  vendor.forgetVendorToken();
  const pulls = (await inOrg(`select 1 from job_runs`)).length;
  out = await runUnattended('ledger', '2026-11', 'schedule');
  assert.match(out.reason!, /^ChatGPT did not accept this machine's identity/);
  assert.equal(out.run, null, 'no data was read');
  assert.equal((await inOrg(`select 1 from job_runs`)).length, pulls + 1, 'the failed run is still reported');
  outside.openai.denyExchange = false;
});

test('the health check works the same: ChatGPT is asked whether the model still exists, and nothing else', async () => {
  outside.reset();
  outside.script = goodRun;
  assert.equal((await runUnattended('ledger', '2026-11', 'schedule')).status, 'succeeded');
  const calls = outside.openai.calls.length;
  let r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual({ status: r.status, findings: r.findings }, { status: 'ok', findings: [] });
  assert.equal(outside.openai.calls.length, calls, 'no question was sent to a model');
  assert.equal(outside.modelLookups.at(-1), 'gpt-5.2');

  delete outside.models['gpt-5.2'];
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(r.findings.filter((f) => f.level === 'flag').map((f) => f.text), ['ChatGPT no longer offers the model gpt-5.2. An admin chooses another under Admin settings, Vendors.']);
  outside.models['gpt-5.2'] = 'active';

  assert.equal((await web(admin, 'DELETE', '/api/keyless?vendor=openai')).status, 200);
  r = await health.checkJob('ledger', 'schedule');
  assert.deepEqual(r.findings.filter((f) => f.level === 'flag').map((f) => f.text), ['Keyless sign-in to ChatGPT is not set up yet. An admin fills it in on end2end under Admin settings, Vendors.']);
  assert.equal((await (await web(admin, 'GET', '/api/keyless')).json()).keyless.vendor, 'anthropic', 'removing ChatGPT\'s leaves Claude\'s alone');
  assert.equal((await web(admin, 'PUT', '/api/keyless', CHATGPT)).status, 200);
});

test('the machine checks the sign-in of each AI its scheduled jobs use, and a Claude job on the same machine still runs with Claude', async () => {
  const one = await scheduler.checkKeyless();
  assert.match(one, /^ok: ChatGPT accepted this machine's identity and gave it a token good for 60 minutes \(model gpt-5\.2\)$/);
  jobs.saveJob({ name: 'ledger-claude', skill: 'ledger-summary', description: 'The same job with Claude', output_folder: delivered, sources: [pgSource()], schedule: { cadence: 'monthly', day: 4, time: '06:00', timezone: 'America/Chicago', period: 'previous_month' } });
  const two = await scheduler.checkKeyless();
  assert.match(two, /^ok: ChatGPT accepted .*; Claude accepted this machine's identity and gave it a token good for 10 minutes \(model claude-sonnet-5-5\)$/);

  outside.reset();
  outside.script = goodRun;
  const out = await runUnattended('ledger-claude', '2026-11', 'schedule');
  assert.equal(out.status, 'succeeded', out.reason);
  assert.deepEqual({ claude: outside.calls.length, chatgpt: outside.openai.calls.length }, { claude: 3, chatgpt: 0 });
  const runs = (await (await web(admin, 'GET', '/api/runs')).json()).runs;
  assert.equal(runs[0].model, 'claude-sonnet-5-5');
});
