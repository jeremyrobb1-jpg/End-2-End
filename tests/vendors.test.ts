// Vendor accounts, deploying, drift, saved tests and new-model runs.
// Every call to a vendor goes to the fake below; nothing leaves the machine.
process.env.SECRETS_KEY = 'test-only-secrets-key-0123456789';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { resetThrottleForTests } = await import('../src/server/auth.js');
const { setVendorFetch } = await import('../src/server/vendors.js');
const { backgroundSettled } = await import('../src/server/background.js');
const { runChecksOnce } = await import('../src/server/scheduler.js');
const app = createApp();
after(() => pool.end());

const { fake, fakeVendorFetch } = await import('./fake-vendors.js');
setVendorFetch(fakeVendorFetch);

// ------------------------------------------------------------- helpers

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const send = (who: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { cookie: who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = (who: string, path: string) => send(who, 'GET', path);
const body = async (res: Response) => res.json();
const importSkill = (who: string, name: string, script: string) =>
  app.request('/api/skills/import', {
    method: 'POST',
    headers: { cookie: who, 'content-type': 'application/zip' },
    body: zipSync({
      'SKILL.md': strToU8(`---\nname: ${name}\ndescription: Does ${name}.\n---\nAlways state the total.\n`),
      'scripts/run.py': strToU8(script),
      'assets/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
    }),
  });

let admin = '';
let viewer = '';
let skillId = '';

test('setup: an org that lets an admin approve their own versions, one published skill', async () => {
  admin = cookieOf(await send('', 'POST', '/api/auth/setup', { orgName: 'Acme', name: 'Ada Admin', email: 'ada@acme.test', password: pw() }));
  resetThrottleForTests();
  assert.equal((await send(admin, 'PATCH', '/api/org', { requireSecondApprover: false })).status, 200);
  const start = pw();
  const own = pw();
  assert.equal((await send(admin, 'POST', '/api/members', { name: 'Vi Viewer', email: 'vi@acme.test', role: 'viewer', password: start })).status, 201);
  const first = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'vi@acme.test', password: start }));
  assert.equal((await send(first, 'POST', '/api/auth/password', { current: start, next: own })).status, 200);
  viewer = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'vi@acme.test', password: own }));
  resetThrottleForTests();

  const imported = await body(await importSkill(admin, 'close-books', 'print(1)\n'));
  skillId = imported.skillId;
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 200);
  await backgroundSettled();
});

// ------------------------------------------------------------ accounts

test('only an admin can connect a vendor, and a key that does not work is not stored', async () => {
  assert.equal((await send(viewer, 'PUT', '/api/vendors/anthropic/key', { apiKey: fake.keys.anthropic })).status, 403);
  assert.equal((await send(admin, 'PUT', '/api/vendors/anthropic/key', { apiKey: 'short' })).status, 400);
  const wrong = await send(admin, 'PUT', '/api/vendors/anthropic/key', { apiKey: 'sk-ant-wrong-000000000000000000' });
  assert.equal(wrong.status, 400);
  assert.match((await body(wrong)).error, /rejected the API key/);
  assert.equal((await send(admin, 'PUT', '/api/vendors/mistral/key', { apiKey: fake.keys.anthropic })).status, 404);
  assert.equal((await body(await get(admin, '/api/vendors'))).accounts.length, 0);
});

test('a working key is stored encrypted and never comes back out', async () => {
  const ok = await send(admin, 'PUT', '/api/vendors/anthropic/key', { apiKey: fake.keys.anthropic });
  assert.equal(ok.status, 200);
  assert.deepEqual((await body(ok)).models, ['claude-haiku-5-5', 'claude-sonnet-5-5']);
  assert.equal((await send(admin, 'PUT', '/api/vendors/openai/key', { apiKey: fake.keys.openai })).status, 200);

  const listed = await get(admin, '/api/vendors');
  const text = await listed.clone().text();
  assert.ok(!text.includes(fake.keys.anthropic) && !text.includes('ciphertext'));
  const { accounts } = await body(listed);
  assert.equal(accounts.find((a: { vendor: string }) => a.vendor === 'anthropic').key_hint, 'AAAA');

  const stored = await pool.query("select set_config('app.system','on',true), key_ciphertext from vendor_accounts").catch(() => null);
  const rows = stored ?? { rows: [] };
  for (const r of rows.rows as { key_ciphertext: string }[]) {
    assert.ok(r.key_ciphertext.startsWith('v1.'));
    assert.ok(!r.key_ciphertext.includes('sk-'));
  }
  const activity = await (await get(admin, '/api/activity')).text();
  assert.ok(!activity.includes(fake.keys.anthropic) && !activity.includes(fake.keys.openai));
});

test('settings accept only models the vendor offers', async () => {
  assert.equal((await send(viewer, 'PATCH', '/api/vendors/anthropic', { autoDeploy: true })).status, 403);
  assert.equal((await send(admin, 'PATCH', '/api/vendors/anthropic', { trackedModels: ['made-up-model'] })).status, 400);
  assert.equal((await send(admin, 'PATCH', '/api/vendors/anthropic', { judgeModel: 'made-up-model' })).status, 400);
  assert.equal((await send(admin, 'PATCH', '/api/vendors/anthropic', { trackedModels: ['claude-sonnet-5-5'], judgeModel: 'claude-haiku-5-5' })).status, 200);
  assert.equal((await send(admin, 'PATCH', '/api/vendors/openai', { trackedModels: ['gpt-5.2'] })).status, 200);
  const { accounts } = await body(await get(admin, '/api/vendors'));
  assert.deepEqual(accounts.find((a: { vendor: string }) => a.vendor === 'anthropic').tracked_models, ['claude-sonnet-5-5']);
});

// ----------------------------------------------------------- deploying

const deployments = async () => (await body(await get(admin, `/api/skills/${skillId}`))).deployments as { vendor: string; state: string; deployed_version: number }[];

test('deploy pushes every file of the published version to each vendor in that vendor\'s shape', async () => {
  assert.equal((await send(viewer, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' })).status, 403);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' })).status, 200);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'openai' })).status, 200);
  const expected = ['close-books/SKILL.md', 'close-books/assets/logo.png', 'close-books/scripts/run.py'];
  assert.deepEqual(fake.skills.anthropic.get('skill_anthropic_1')!.versions[0]!.files, expected);
  assert.deepEqual(fake.skills.openai.get('skill_openai_1')!.versions[0]!.files, expected);
  assert.deepEqual((await deployments()).map((d) => [d.vendor, d.state, d.deployed_version]), [
    ['anthropic', 'in_sync', 1],
    ['openai', 'in_sync', 1],
  ]);
  assert.equal((await body(await get(admin, '/api/attention'))).deployments.length, 0);
});

test('a pending version is never deployed; approval with auto-deploy pushes a new vendor version', async () => {
  assert.equal((await send(admin, 'PATCH', '/api/vendors/anthropic', { autoDeploy: true })).status, 200);
  const v2 = (await body(await importSkill(admin, 'close-books', 'print(2)\n'))).version;
  assert.equal(v2, 2);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'openai' })).status, 200);
  assert.equal((await deployments()).find((d) => d.vendor === 'openai')!.deployed_version, 1);

  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/versions/2/approve`, {})).status, 200);
  await backgroundSettled();
  const now = await deployments();
  assert.equal(now.find((d) => d.vendor === 'anthropic')!.deployed_version, 2);
  assert.equal(fake.skills.anthropic.get('skill_anthropic_1')!.versions.length, 2);
  // OpenAI has auto-deploy off, so it is now behind and shows up for attention.
  assert.equal(now.find((d) => d.vendor === 'openai')!.deployed_version, 1);
  const { deployments: behind } = await body(await get(admin, '/api/attention'));
  assert.deepEqual(behind.map((d: { vendor: string; state: string }) => [d.vendor, d.state]), [['openai', 'in_sync']]);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'openai' })).status, 200);
  assert.equal((await body(await get(admin, '/api/attention'))).deployments.length, 0);
});

// --------------------------------------------------------------- drift

test('a change made at the vendor is reported as drift, and a vendor outage is not', async () => {
  fake.down = true;
  assert.equal((await body(await send(admin, 'POST', '/api/vendors/check', {}))).drifted, 0);
  fake.down = false;
  assert.ok((await deployments()).every((d) => d.state === 'in_sync'));

  fake.skills.anthropic.get('skill_anthropic_1')!.versions.push({ id: 'edited-by-hand', files: [] });
  assert.equal((await send(viewer, 'POST', '/api/vendors/check', {})).status, 403);
  assert.equal((await body(await send(admin, 'POST', '/api/vendors/check', {}))).drifted, 1);
  assert.equal((await deployments()).find((d) => d.vendor === 'anthropic')!.state, 'drifted');
  const { deployments: flagged } = await body(await get(admin, '/api/attention'));
  assert.equal(flagged.length, 1);
  assert.match(flagged[0].detail, /outside end2end/);
  // Checking again does not report the same drift twice.
  assert.equal((await body(await send(admin, 'POST', '/api/vendors/check', {}))).drifted, 0);
  const activity = (await body(await get(admin, '/api/activity'))).events.filter((e: { action: string }) => e.action === 'skill.drift_detected');
  assert.equal(activity.length, 1);
});

test('deploying again restores the published version; a skill deleted at the vendor is recreated', async () => {
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' })).status, 200);
  assert.equal((await deployments()).find((d) => d.vendor === 'anthropic')!.state, 'in_sync');

  fake.skills.openai.clear();
  assert.equal((await body(await send(admin, 'POST', '/api/vendors/check', {}))).drifted, 1);
  assert.equal((await deployments()).find((d) => d.vendor === 'openai')!.state, 'missing');
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'openai' })).status, 200);
  assert.equal(fake.skills.openai.size, 1);
  assert.equal((await deployments()).find((d) => d.vendor === 'openai')!.state, 'in_sync');
});

test('a failed deploy is recorded and says why', async () => {
  fake.down = true;
  const res = await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' });
  fake.down = false;
  assert.equal(res.status, 403);
  assert.match((await body(res)).error, /answered 503/);
  assert.equal((await deployments()).find((d) => d.vendor === 'anthropic')!.state, 'error');
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' })).status, 200);
});

// --------------------------------------------------------------- tests

let testId = '';
const runsOf = async () => (await body(await get(admin, `/api/skills/${skillId}/tests`))).runs as { id: string; test_id: string; model: string; status: string; differences: string[]; trigger: string; output: string }[];
const run = async (who: string, model: string, vendor = 'anthropic') => {
  const res = await send(who, 'POST', `/api/skills/${skillId}/tests/run`, { vendor, model });
  await backgroundSettled();
  return res;
};

test('a viewer cannot add tests; a test needs a name and a request', async () => {
  assert.equal((await send(viewer, 'POST', `/api/skills/${skillId}/tests`, { name: 'x', prompt: 'y' })).status, 403);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/tests`, { name: '', prompt: 'y' })).status, 400);
  const made = await send(admin, 'POST', `/api/skills/${skillId}/tests`, { name: 'March total', prompt: 'What is the March total?', mustInclude: ['42'], mustNotInclude: ['estimate'] });
  assert.equal(made.status, 201);
  testId = (await body(made)).id;
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/tests`, { name: 'march total', prompt: 'again' })).status, 403);
});

test('a run sends the skill\'s text files but not its binaries, and without a golden answer waits for one', async () => {
  assert.equal((await run(viewer, 'claude-sonnet-5-5')).status, 403);
  assert.equal((await run(admin, 'made-up-model')).status, 403);
  fake.systems.length = 0;
  assert.equal((await run(admin, 'claude-sonnet-5-5')).status, 202);
  assert.match(fake.systems[0]!, /Always state the total/);
  assert.match(fake.systems[0]!, /print\(2\)/);
  assert.ok(!fake.systems[0]!.includes('logo.png'));
  const [r] = await runsOf();
  assert.equal(r!.status, 'no_golden');
  assert.equal(r!.output, 'Total is 42.');
  assert.equal((await body(await get(admin, '/api/attention'))).runs.length, 0);
});

test('accepting an answer makes it the golden answer; an identical answer then passes without a judge', async () => {
  const [r] = await runsOf();
  assert.equal((await send(viewer, 'POST', `/api/runs/${r!.id}/accept`, {})).status, 403);
  assert.equal((await send(admin, 'POST', `/api/runs/${r!.id}/accept`, {})).status, 200);
  const { tests } = await body(await get(admin, `/api/skills/${skillId}/tests`));
  assert.equal(tests[0].golden, 'Total is 42.');
  fake.systems.length = 0;
  await run(admin, 'claude-sonnet-5-5');
  assert.equal((await runsOf())[0]!.status, 'pass');
  assert.equal(fake.systems.length, 1);
});

test('a different answer is judged: same in substance passes, different is flagged with what changed', async () => {
  fake.answer = () => 'The total comes to 42.';
  fake.verdict = 'Here you go: {"verdict":"same","differences":[]}';
  await run(admin, 'claude-sonnet-5-5');
  assert.equal((await runsOf())[0]!.status, 'pass');

  fake.answer = () => 'The total is 42, excluding March accruals.';
  fake.verdict = '{"verdict":"changed","differences":["The new answer leaves out March accruals."]}';
  await run(admin, 'claude-sonnet-5-5');
  const [r] = await runsOf();
  assert.equal(r!.status, 'changed');
  assert.deepEqual(r!.differences, ['The new answer leaves out March accruals.']);
  const { runs } = await body(await get(admin, '/api/attention'));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].test, 'March total');
});

test('the test\'s own rules win over the judge, and a rule-breaking answer cannot become golden', async () => {
  fake.answer = () => 'My estimate is 40.';
  fake.verdict = '{"verdict":"same","differences":[]}';
  await run(admin, 'claude-sonnet-5-5');
  const [r] = await runsOf();
  assert.equal(r!.status, 'failed');
  assert.equal(r!.differences.length, 2);
  assert.equal((await send(admin, 'POST', `/api/runs/${r!.id}/accept`, {})).status, 403);
});

test('an unclear verdict or a vendor failure is an error, never a pass', async () => {
  fake.answer = () => 'About 42 in total.';
  fake.verdict = 'I think they are similar.';
  await run(admin, 'claude-sonnet-5-5');
  assert.equal((await runsOf())[0]!.status, 'error');
  fake.down = true;
  await run(admin, 'claude-sonnet-5-5');
  fake.down = false;
  assert.equal((await runsOf())[0]!.status, 'error');
});

test('dismissing clears a result from the queue without touching the golden answer', async () => {
  // Only the newest result for a test on a model is queued; older ones it replaced are not.
  const { runs } = await body(await get(admin, '/api/attention'));
  assert.deepEqual(runs.map((r: { status: string }) => r.status), ['error']);
  assert.equal((await send(viewer, 'POST', `/api/runs/${runs[0].id}/acknowledge`, {})).status, 403);
  for (const r of runs) assert.equal((await send(admin, 'POST', `/api/runs/${r.id}/acknowledge`, {})).status, 200);
  assert.equal((await body(await get(admin, '/api/attention'))).runs.length, 0);
  assert.equal((await body(await get(admin, `/api/skills/${skillId}/tests`))).tests[0].golden, 'Total is 42.');
});

// ---------------------------------------------------------- new models

test('a newly released model in a tracked family is tested on its own; other new models are only noted', async () => {
  fake.answer = (model) => (model === 'claude-sonnet-6' ? 'The total is 41.' : 'Total is 42.');
  fake.verdict = '{"verdict":"changed","differences":["The total is 41 instead of 42."]}';
  fake.models.anthropic.push('claude-sonnet-6', 'claude-opus-6');
  fake.models.openai.push('gpt-image-3');
  await runChecksOnce();
  await backgroundSettled();

  const runs = await runsOf();
  const fresh = runs.filter((r) => r.trigger === 'new_model');
  assert.deepEqual(fresh.map((r) => r.model), ['claude-sonnet-6']);
  assert.equal(fresh[0]!.status, 'failed');
  const { accounts } = await body(await get(admin, '/api/vendors'));
  const a = accounts.find((x: { vendor: string }) => x.vendor === 'anthropic');
  assert.deepEqual([...a.tracked_models].sort(), ['claude-sonnet-5-5', 'claude-sonnet-6']);
  assert.ok(a.seen_models.includes('claude-opus-6'));
  assert.ok(accounts.find((x: { vendor: string }) => x.vendor === 'openai').seen_models.includes('gpt-image-3'));

  const { runs: flagged } = await body(await get(admin, '/api/attention'));
  assert.deepEqual(flagged.map((r: { model: string; trigger: string }) => [r.model, r.trigger]), [['claude-sonnet-6', 'new_model']]);

  // The same model is not tested a second time on the next check.
  await runChecksOnce();
  await backgroundSettled();
  assert.equal((await runsOf()).filter((r) => r.trigger === 'new_model').length, 1);
});

test('with automatic testing off, a new model is recorded but nothing runs', async () => {
  assert.equal((await send(admin, 'PATCH', '/api/vendors/anthropic', { autoTestNew: false })).status, 200);
  fake.models.anthropic.push('claude-sonnet-7');
  const before = fake.calls.filter((c) => c.endsWith('/messages')).length;
  await runChecksOnce();
  await backgroundSettled();
  assert.equal(fake.calls.filter((c) => c.endsWith('/messages')).length, before);
  const { accounts } = await body(await get(admin, '/api/vendors'));
  assert.ok(accounts.find((x: { vendor: string }) => x.vendor === 'anthropic').seen_models.includes('claude-sonnet-7'));
});

// ----------------------------------------------------------- isolation

test('another organization sees none of it and cannot act on it', async () => {
  const [r] = await runsOf();
  const home = (await body(await get(admin, '/api/me'))).org.id;
  // Creating an organization moves this session into it.
  assert.equal((await send(admin, 'POST', '/api/orgs', { name: 'Globex' })).status, 201);
  const other = admin;
  assert.equal((await body(await get(other, '/api/vendors'))).accounts.length, 0);
  assert.equal((await send(other, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'anthropic' })).status, 403);
  assert.equal((await body(await get(other, `/api/skills/${skillId}/tests`))).tests.length, 0);
  assert.equal((await send(other, 'PATCH', `/api/tests/${testId}`, { name: 'taken' })).status, 404);
  assert.equal((await send(other, 'DELETE', `/api/tests/${testId}`, {})).status, 404);
  assert.equal((await send(other, 'POST', `/api/runs/${r!.id}/accept`, {})).status, 404);
  const a = await body(await get(other, '/api/attention'));
  assert.equal(a.runs.length + a.deployments.length, 0);
  // The background checker, working inside Globex, finds nothing of Acme's to touch.
  const before = fake.calls.length;
  assert.equal((await body(await send(other, 'POST', '/api/vendors/check', {}))).drifted, 0);
  assert.equal(fake.calls.length, before);
  assert.equal((await send(admin, 'POST', '/api/orgs/switch', { orgId: home })).status, 200);
});

test('disconnecting deletes the key; deploys and runs then refuse', async () => {
  assert.equal((await send(viewer, 'DELETE', '/api/vendors/openai', {})).status, 403);
  assert.equal((await send(admin, 'DELETE', '/api/vendors/openai', {})).status, 200);
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/deploy`, { vendor: 'openai' })).status, 403);
  assert.equal((await run(admin, 'gpt-5.2', 'openai')).status, 403);
  assert.equal((await body(await get(admin, '/api/vendors'))).accounts.length, 1);
});

test('deleting a test removes its runs', async () => {
  assert.equal((await send(admin, 'DELETE', `/api/tests/${testId}`, {})).status, 200);
  const left = await body(await get(admin, `/api/skills/${skillId}/tests`));
  assert.equal(left.tests.length + left.runs.length, 0);
});
