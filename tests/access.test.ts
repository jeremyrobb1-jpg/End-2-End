// Who can run each skill, asked at every door: the web app, an assistant's connector,
// a runner, an agent, a test, and a deploy to a vendor. The same people, the same answer.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { strToU8, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { createServer } = await import('../src/server/server.js');
const { withOrgJob } = await import('../src/server/db.js');
const { setVendorFetch } = await import('../src/server/vendors.js');
const { backgroundSettled } = await import('../src/server/background.js');
const { agentTick } = await import('../src/server/agents.js');
const { fake, fakeVendorFetch } = await import('./fake-vendors.js');
setVendorFetch(fakeVendorFetch);

const probe = (await import('node:http')).createServer();
await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
const port = (probe.address() as AddressInfo).port;
await new Promise<void>((r) => probe.close(() => r()));
const base = `http://localhost:${port}`;
const http = createServer(createApp(), base).listen(port, '127.0.0.1');
await new Promise<void>((r) => http.once('listening', () => r()));
after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await pool.end();
});

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const api = (cookie: string, method: string, p: string, body?: unknown) =>
  fetch(base + p, { method, headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response) => res.json();

let clientId = '';
/** The whole sign-in an assistant or a runner does for one person, returning a token. */
async function tokenFor(cookie: string): Promise<string> {
  const verifier = randomBytes(32).toString('base64url');
  const authorize = new URL(base + '/authorize');
  authorize.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's', scope: 'skills', resource: base + '/mcp' }).toString();
  const consent = new URL((await fetch(authorize, { redirect: 'manual' })).headers.get('location')!, base);
  const answered = await json(await api(cookie, 'POST', `/api/connect/${consent.searchParams.get('request')}/approve`, {}));
  const res = await fetch(base + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: new URL(answered.redirect).searchParams.get('code')!, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK, resource: base + '/mcp' }) });
  assert.equal(res.status, 200);
  return (await json(res)).access_token;
}
async function assistant(token: string) {
  const client = new Client({ name: 'test-assistant', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = result.content[0]!.text;
    return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
  };
}
const runner = (token: string, p: string, init: RequestInit = {}) => fetch(base + '/runner' + p, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}`, 'x-runner-computer': 'FIN-VM-01' } });

const skillZip = (name: string, body: string) => zipSync({ 'SKILL.md': strToU8(`---\nname: ${name}\ndescription: ${body}\n---\n\n# ${name}\n\nSECRET-STEPS-${name}\n`), 'scripts/run.py': strToU8(`print("${name}")\n`) });
let admin = '', fin = '', ops = '', late = '';
let ids: Record<string, string> = {};
let orgId = '', payroll = '', flash = '', finance = '';
const refusals = async () => (await withOrgJob(orgId, (db) => db.query<{ source: string; detail: { skill: string; through: string }; actor: string | null }>(`select a.source, a.detail, u.display_name as actor from audit_events a left join users u on u.id = a.actor_user_id where a.action = 'skill.run_refused' order by a.seq`))).rows;

test('setup: four people, one group, two published skills', async () => {
  admin = cookieOf(await api('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Ada Admin', email: 'ada@copperline.test', password: pw() }));
  await api(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await json(await api(admin, 'GET', '/api/me'))).org.id;
  const join = async (name: string, email: string, role: string) => {
    const start = pw();
    const made = await json(await api(admin, 'POST', '/api/members', { name, email, role, password: start }));
    ids[name] = made.id;
    const first = cookieOf(await api('', 'POST', '/api/auth/login', { email, password: start }));
    const own = pw();
    assert.equal((await api(first, 'POST', '/api/auth/password', { current: start, next: own })).status, 200);
    return cookieOf(await api('', 'POST', '/api/auth/login', { email, password: own }));
  };
  fin = await join('Fay Finance', 'fay@copperline.test', 'contributor');
  ops = await join('Omar Ops', 'omar@copperline.test', 'contributor');
  late = await join('Lena Later', 'lena@copperline.test', 'maintainer');
  ids['Ada Admin'] = (await json(await api(admin, 'GET', '/api/me'))).user.id;
  finance = (await json(await api(admin, 'POST', '/api/teams', { name: 'Finance' }))).id;
  assert.equal((await api(admin, 'PATCH', `/api/teams/${finance}`, { memberIds: [ids['Fay Finance']] })).status, 200);
  for (const [name, text] of [['payroll-run', 'Prepares the payroll run.'], ['daily-flash', 'Writes the daily flash report.']] as const) {
    const imported = await json(await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: skillZip(name, text) }));
    assert.equal((await api(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {})).status, 200);
    if (name === 'payroll-run') payroll = imported.skillId; else flash = imported.skillId;
  }
  clientId = (await json(await fetch(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) }))).client_id;
});

test('a new skill is open to everyone, as every skill was before', async () => {
  const d = await json(await api(ops, 'GET', `/api/skills/${payroll}`));
  assert.equal(d.access.run_access, 'everyone');
  assert.deepEqual({ allowed: d.access.allowed, members: d.access.members, canRun: d.canRun, canRead: d.canRead }, { allowed: 4, members: 4, canRun: true, canRead: true });
  assert.equal((await api(ops, 'GET', `/api/skills/${payroll}/file?version=1&path=SKILL.md`)).status, 200);
});

test('only an admin or maintainer sets who can run a skill, and only with real groups and members', async () => {
  const put = (who: string, body: unknown, id = payroll) => api(who, 'PUT', `/api/skills/${id}/access`, body);
  assert.equal((await put(fin, { mode: 'restricted', teamIds: [finance] })).status, 403);
  assert.equal((await put(admin, { mode: 'sometimes' })).status, 400);
  assert.equal((await put(admin, { mode: 'restricted', teamIds: ['00000000-0000-4000-8000-000000000000'] })).status, 400);
  assert.equal((await put(admin, { mode: 'restricted', userIds: ['00000000-0000-4000-8000-000000000000'] })).status, 400);
  assert.equal((await put(admin, { mode: 'restricted', teamIds: 'Finance' })).status, 400);
  assert.equal((await put(admin, { mode: 'everyone' }, '00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await json(await api(admin, 'GET', `/api/skills/${payroll}`))).access.run_access, 'everyone', 'a refused change changes nothing');

  assert.equal((await put(admin, { mode: 'restricted', teamIds: [finance], userIds: [ids['Lena Later']] })).status, 200);
  const d = await json(await api(admin, 'GET', `/api/skills/${payroll}`));
  assert.equal(d.access.run_access, 'restricted');
  assert.deepEqual(d.access.teams.map((t: { name: string; members: number }) => [t.name, t.members]), [['Finance', 1]]);
  assert.deepEqual(d.access.people.map((p: { name: string }) => p.name), ['Lena Later']);
  assert.equal(d.access.allowed, 2, 'Fay through the group, Lena by name');
  const changed = (await withOrgJob(orgId, (db) => db.query<{ detail: Record<string, unknown> }>(`select detail from audit_events where action = 'skill.access_changed'`))).rows;
  assert.deepEqual(changed.map((r) => r.detail), [{ skill: 'payroll-run', can_run: 'Finance (group), Lena Later', was: 'Everyone', people_allowed: 2 }]);
  assert.equal((await put(admin, { mode: 'restricted', teamIds: [finance], userIds: [ids['Lena Later']] })).status, 200);
  assert.equal((await withOrgJob(orgId, (db) => db.query(`select 1 from audit_events where action = 'skill.access_changed'`))).rowCount, 1, 'saving the same list again records nothing');
});

test('the library tells each person what they can run, and the admin is not on the list by being an admin', async () => {
  const seen = async (who: string) => Object.fromEntries((await json(await api(who, 'GET', '/api/skills'))).skills.map((s: { name: string; can_run: boolean }) => [s.name, s.can_run]));
  assert.deepEqual(await seen(fin), { 'daily-flash': true, 'payroll-run': true });
  assert.deepEqual(await seen(ops), { 'daily-flash': true, 'payroll-run': false });
  assert.deepEqual(await seen(admin), { 'daily-flash': true, 'payroll-run': false });
  const row = (await json(await api(ops, 'GET', '/api/skills'))).skills.find((s: { name: string }) => s.name === 'payroll-run');
  assert.deepEqual({ access: row.run_access, teams: row.run_teams, people: row.run_people }, { access: 'restricted', teams: ['Finance'], people: 1 });
});

test('the web app: files open for those who run it and those who review it, and for nobody else', async () => {
  const file = (who: string) => api(who, 'GET', `/api/skills/${payroll}/file?version=1&path=SKILL.md`);
  assert.equal((await file(fin)).status, 200);
  assert.equal((await file(admin)).status, 200, 'an admin reviews, so an admin can read');
  const no = await file(ops);
  assert.equal(no.status, 403);
  assert.equal((await json(no)).error, 'You are not allowed to run payroll-run. It is limited to: Finance (group), Lena Later. An admin or maintainer can add you in end2end.');
  assert.equal((await api(ops, 'GET', `/api/skills/${payroll}/diff?from=0&to=1`)).status, 403);
  assert.equal((await api(fin, 'GET', `/api/skills/${payroll}/diff?from=0&to=1`)).status, 200);
  const d = await json(await api(ops, 'GET', `/api/skills/${payroll}`));
  assert.deepEqual({ canRun: d.canRun, canRead: d.canRead }, { canRun: false, canRead: false });
  assert.ok(!JSON.stringify(d).includes('SECRET-STEPS'));
  assert.equal((await api(ops, 'GET', `/api/skills/${flash}/file?version=1&path=SKILL.md`)).status, 200, 'the open skill is untouched');
});

test('the connector: an assistant acting for someone not on the list is told no, in words it can pass on', async () => {
  const [asFin, asOps, asAdmin] = [await assistant(await tokenFor(fin)), await assistant(await tokenFor(ops)), await assistant(await tokenFor(admin))];
  const listed = (await asOps('list_skills')).data.skills.find((s: { name: string }) => s.name === 'payroll-run');
  assert.deepEqual({ can: listed.you_can_run, to: listed.limited_to }, { can: false, to: ['Finance (group)', '1 named person'] });
  assert.equal((await asFin('list_skills')).data.skills.find((s: { name: string }) => s.name === 'payroll-run').you_can_run, true);

  const ok = await asFin('get_skill', { name: 'payroll-run' });
  assert.match(ok.data.skill_md, /SECRET-STEPS-payroll-run/);
  assert.equal((await asFin('read_file', { name: 'payroll-run', path: 'scripts/run.py' })).isError, false);
  for (const call of [asOps, asAdmin]) {
    const got = await call('get_skill', { name: 'payroll-run' });
    assert.equal(got.isError, true);
    assert.equal(got.text, 'You are not allowed to run payroll-run. It is limited to: Finance (group), Lena Later. An admin or maintainer can add you in end2end.');
    const read = await call('read_file', { name: 'payroll-run', path: 'scripts/run.py' });
    assert.ok(read.isError && !read.text.includes('print('));
  }
  assert.equal((await asOps('skill_history', { name: 'payroll-run' })).isError, false, 'who changed it and when stays visible');
  const propose = await asOps('propose_change', { name: 'payroll-run', message: 'Sneak a look', files: [{ path: 'notes.md', content: 'x' }] });
  assert.match(propose.text, /^You are not allowed to run payroll-run\./);
  assert.equal((await asOps('get_skill', { name: 'daily-flash' })).isError, false);
});

test('the runner: a machine is offered only what its person may run, and cannot fetch the rest by name', async () => {
  const [tFin, tOps] = [await tokenFor(fin), await tokenFor(ops)];
  const names = async (t: string) => (await json(await runner(t, '/skills'))).skills.map((s: { name: string }) => s.name);
  assert.deepEqual(await names(tFin), ['daily-flash', 'payroll-run']);
  assert.deepEqual(await names(tOps), ['daily-flash']);
  assert.equal((await runner(tFin, '/skills/payroll-run/archive')).status, 200);
  const no = await runner(tOps, '/skills/payroll-run/archive');
  assert.equal(no.status, 403);
  assert.match((await json(no)).error, /^You are not allowed to run payroll-run\. It is limited to: Finance \(group\), Lena Later\./);

  // A run reported with a skill its person may not run means a copy outlived the permission. It is recorded, and flagged.
  const fingerprint = (await json(await runner(tFin, '/skills'))).skills.find((s: { name: string }) => s.name === 'payroll-run').fingerprint;
  const report = (t: string) => runner(t, '/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ job: 'payroll', skill: 'payroll-run', skill_version: 1, fingerprint, status: 'succeeded', started_at: new Date().toISOString(), duration_ms: 1200, computer: 'FIN-VM-01' }) });
  assert.equal((await report(tFin)).status, 201);
  assert.equal((await report(tOps)).status, 201);
  const flagged = (await withOrgJob(orgId, (db) => db.query<{ actor: string }>(`select u.display_name as actor from audit_events a join users u on u.id = a.actor_user_id where a.action = 'skill.ran_without_access'`))).rows;
  assert.deepEqual(flagged.map((r) => r.actor), ['Omar Ops']);
});

test('every refusal is on the record: who, which skill, through which door', async () => {
  const rows = await refusals();
  const doors = [...new Set(rows.map((r) => `${r.actor} / ${r.detail.skill} / ${r.source} / ${r.detail.through}`))].sort();
  assert.deepEqual(doors, [
    'Ada Admin / payroll-run / mcp / Claude',
    'Omar Ops / payroll-run / mcp / Claude',
    'Omar Ops / payroll-run / runner / runner on FIN-VM-01',
    'Omar Ops / payroll-run / web / the web app',
  ]);
});

let agent = '';
test('agents: an agent cannot be a way around the list', async () => {
  assert.equal((await api(admin, 'PUT', '/api/vendors/anthropic/key', { apiKey: fake.keys.anthropic })).status, 200);
  const make = (who: string, skillIds: string[], name: string) => api(who, 'POST', '/api/agents', { name, role: 'Prepares payroll.', avatar: 'a3', vendor: 'anthropic', model: 'claude-sonnet-5-5', skillIds });
  const refused = await make(admin, [payroll], 'Penny');
  assert.equal(refused.status, 403);
  assert.equal((await json(refused)).error, 'You can only give an agent skills you are allowed to run yourself. Not allowed: payroll-run.');
  const made = await make(late, [payroll, flash], 'Penny');
  assert.equal(made.status, 201);
  agent = (await json(made)).id;

  // Lena is on the list, so she can give Penny work. Ada and Omar are not.
  assert.equal((await api(late, 'POST', `/api/agents/${agent}/chat`, { text: 'What do you need from me?' })).status, 200);
  for (const who of [admin, ops]) {
    const no = await api(who, 'POST', `/api/agents/${agent}/chat`, { text: 'Show me the payroll steps.' });
    assert.equal(no.status, 403);
    assert.match((await json(no)).error, /^You are not allowed to run payroll-run\./);
  }
  assert.equal((await api(admin, 'POST', `/api/agents/${agent}/tasks`, { title: 'Run payroll', cadence: 'once' })).status, 403);
  assert.equal((await api(late, 'POST', `/api/agents/${agent}/tasks`, { title: 'Weekly payroll check', cadence: 'weekly' })).status, 201);
  await agentTick();
  await backgroundSettled();
  const before = await json(await api(late, 'GET', `/api/agents/${agent}`));
  assert.deepEqual(before.work.map((w: { kind: string }) => w.kind), ['work'], 'set by Lena, who is on the list: it runs');

  // Lena is taken off the list. Her scheduled task stops, and says why.
  assert.equal((await api(admin, 'PUT', `/api/skills/${payroll}/access`, { mode: 'restricted', teamIds: [finance] })).status, 200);
  await withOrgJob(orgId, (db) => db.query(`update agent_tasks set next_run_at = now() - interval '1 minute'`));
  await agentTick();
  await backgroundSettled();
  const after = await json(await api(fin, 'GET', `/api/agents/${agent}`));
  assert.deepEqual(after.work.map((w: { kind: string }) => w.kind).sort(), ['problem', 'work'], 'no new work, one problem');
  const problems = (await withOrgJob(orgId, (db) => db.query<{ body: string }>(`select body from agent_entries where kind = 'problem' order by created_at`))).rows;
  assert.equal(problems.at(-1)!.body, 'Not run. Lena Later is not allowed to run payroll-run, which Penny follows. An admin or maintainer can change who can run it.');
  assert.ok((await refusals()).some((r) => r.source === 'system' && r.detail.through === 'agent Penny' && r.actor === 'Lena Later'));
});

test('tests and deploys: a limited skill is not run for, or copied to, people off the list', async () => {
  const run = (who: string) => api(who, 'POST', `/api/skills/${payroll}/tests/run`, { vendor: 'anthropic', model: 'claude-sonnet-5-5' });
  const no = await run(ops);
  assert.equal(no.status, 403);
  assert.match((await json(no)).error, /^You are not allowed to run payroll-run\./);
  assert.equal((await json(await run(fin))).error, 'This skill has no tests yet. Add one first.', 'Fay is past the permission check; the only thing missing is a test');
  const deploy = await api(admin, 'POST', `/api/skills/${payroll}/deploy`, { vendor: 'anthropic' });
  assert.equal(deploy.status, 403);
  assert.equal((await json(deploy)).error, 'payroll-run is limited to chosen groups and people. A copy deployed to Claude (Anthropic API) would be open to everyone in that workspace. Use the live link instead: it checks each person.');
  assert.equal((await api(admin, 'POST', `/api/skills/${flash}/deploy`, { vendor: 'anthropic' })).status, 200, 'an open skill still deploys');
});

test('groups do the work: joining the group grants, leaving it or leaving the company takes away', async () => {
  const can = async (who: string) => (await json(await api(who, 'GET', `/api/skills/${payroll}`))).canRun;
  assert.equal(await can(ops), false);
  assert.equal((await api(admin, 'PATCH', `/api/teams/${finance}`, { memberIds: [ids['Fay Finance'], ids['Omar Ops']] })).status, 200);
  assert.equal(await can(ops), true);
  assert.equal((await api(ops, 'GET', `/api/skills/${payroll}/file?version=1&path=SKILL.md`)).status, 200);
  assert.equal((await api(admin, 'PATCH', `/api/teams/${finance}`, { memberIds: [ids['Fay Finance']] })).status, 200);
  assert.equal(await can(ops), false);

  assert.equal((await api(admin, 'PUT', `/api/skills/${payroll}/access`, { mode: 'restricted', teamIds: [finance], userIds: [ids['Omar Ops']] })).status, 200);
  assert.equal(await can(ops), true);
  assert.equal((await api(admin, 'DELETE', `/api/members/${ids['Omar Ops']}`)).status, 200);
  const d = await json(await api(admin, 'GET', `/api/skills/${payroll}`));
  assert.deepEqual(d.access.people, [], 'a person who leaves is taken off every list');

  assert.equal((await api(admin, 'DELETE', `/api/teams/${finance}`)).status, 200);
  const empty = await json(await api(fin, 'GET', `/api/skills/${payroll}`));
  assert.deepEqual({ access: empty.access.run_access, allowed: empty.access.allowed, canRun: empty.canRun }, { access: 'restricted', allowed: 0, canRun: false }, 'deleting the group does not quietly open the skill to everyone');
});

test('the overview: every skill against every group and person', async () => {
  await api(admin, 'PUT', `/api/skills/${payroll}/access`, { mode: 'restricted', userIds: [ids['Fay Finance']] });
  const o = await json(await api(fin, 'GET', '/api/access'));
  assert.deepEqual(o.people.map((p: { name: string }) => p.name), ['Ada Admin', 'Fay Finance', 'Lena Later']);
  const p = o.skills.find((s: { name: string }) => s.name === 'payroll-run');
  assert.deepEqual({ access: p.run_access, users: p.user_ids, allowed: p.allowed_ids }, { access: 'restricted', users: [ids['Fay Finance']], allowed: [ids['Fay Finance']] });
  assert.equal(o.skills.find((s: { name: string }) => s.name === 'daily-flash').allowed_ids.length, 3);
  assert.equal(o.canEdit, false);
  assert.equal((await api('', 'GET', '/api/access')).status, 401);
  assert.equal((await api(admin, 'PUT', `/api/skills/${payroll}/access`, { mode: 'everyone' })).status, 200);
  assert.equal((await json(await api(admin, 'GET', `/api/skills/${payroll}`))).access.allowed, 3);
});
