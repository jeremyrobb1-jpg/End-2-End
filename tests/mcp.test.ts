// The assistant connector end to end: the OAuth sign-in exactly as Claude or
// ChatGPT performs it, then real tool calls through the MCP client library.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { strToU8, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { createServer } = await import('../src/server/server.js');
const { withSystem } = await import('../src/server/db.js');

let http: Server;
let base = '';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const pw = () => randomBytes(12).toString('base64url');

before(async () => {
  // Bind first to learn the port, because the server needs to know its own public address.
  const probe = (await import('node:http')).createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  base = `http://localhost:${port}`;
  http = createServer(createApp(), base).listen(port, '127.0.0.1');
  await new Promise<void>((r) => http.once('listening', () => r()));
});

after(async () => {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  await pool.end();
});

const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const api = (cookie: string, method: string, path: string, body?: unknown) =>
  fetch(base + path, {
    method,
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

let admin = '';
let viewer = '';
let clientId = '';

/** The whole sign-in an assistant does, returning its tokens. */
async function connect(cookie: string, opts: { deny?: boolean } = {}) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(8).toString('hex');
  const authorize = new URL(base + '/authorize');
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    scope: 'skills',
    resource: base + '/mcp',
  }).toString();
  const step1 = await fetch(authorize, { redirect: 'manual' });
  assert.equal(step1.status, 302);
  const consent = new URL(step1.headers.get('location')!, base);
  assert.equal(consent.pathname, '/connect');
  const request = consent.searchParams.get('request')!;

  const shown = await (await api(cookie, 'GET', `/api/connect/${request}`)).json();
  assert.equal(shown.clientName, 'Claude');
  assert.equal(shown.redirectHost, 'claude.ai');

  const answered = await (await api(cookie, 'POST', `/api/connect/${request}/${opts.deny ? 'deny' : 'approve'}`, {})).json();
  const back = new URL(answered.redirect);
  assert.equal(back.origin + back.pathname, CALLBACK);
  assert.equal(back.searchParams.get('state'), state);
  return { back, verifier, request };
}

const token = (params: Record<string, string>) =>
  fetch(base + '/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });

async function tokensFor(cookie: string) {
  const { back, verifier } = await connect(cookie);
  const res = await token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK, resource: base + '/mcp' });
  assert.equal(res.status, 200);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

async function mcp(accessToken: string) {
  const client = new Client({ name: 'test-assistant', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = result.content[0]!.text;
    return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
  };
  return { client, call };
}

const SKILL_MD = '---\nname: month-end-close\ndescription: Runs the month-end close checklist.\n---\n\n# Month-end close\n\nSteps go here.\n';

test('setup: an org with an admin, a viewer, and one published skill', async () => {
  const adminPw = pw();
  const viewerPw = pw();
  admin = cookieOf(await api('', 'POST', '/api/auth/setup', { orgName: 'Acme', name: 'Ada Admin', email: 'ada@acme.test', password: adminPw }));
  await api(admin, 'POST', '/api/members', { name: 'Vic Viewer', email: 'vic@acme.test', role: 'viewer', password: viewerPw });
  viewer = cookieOf(await api('', 'POST', '/api/auth/login', { email: 'vic@acme.test', password: viewerPw }));
  assert.equal((await api(viewer, 'POST', '/api/auth/password', { current: viewerPw, next: pw() })).status, 200);
  await api(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  const zip = zipSync({ 'SKILL.md': strToU8(SKILL_MD), 'scripts/close.py': strToU8('print("closing")\n'), 'assets/logo.bin': new Uint8Array([0, 1, 2, 3]) });
  const imported = await (await fetch(base + '/api/skills/import', { method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' }, body: zip })).json();
  assert.equal((await api(admin, 'POST', `/api/skills/${imported.skillId}/versions/1/approve`, {})).status, 200);
});

test('the server advertises how to sign in, and refuses calls without a token', async () => {
  const resource = await (await fetch(base + '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, base + '/mcp');
  assert.deepEqual(resource.authorization_servers, [base + '/']);

  const meta = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
  assert.equal(meta.authorization_endpoint, base + '/authorize');
  assert.equal(meta.token_endpoint, base + '/token');
  assert.equal(meta.registration_endpoint, base + '/register');
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);

  const bare = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(bare.status, 401);
  assert.match(bare.headers.get('www-authenticate')!, /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/);
  const forged = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer made-up' }, body: '{}' });
  assert.equal(forged.status, 401);
});

test('an assistant registers itself', async () => {
  const res = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(res.status, 201);
  clientId = (await res.json()).client_id;
  assert.ok(clientId);
});

test('sign-in refuses an unregistered return address and a missing PKCE challenge', async () => {
  const bad = new URL(base + '/authorize');
  bad.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://evil.test/cb', code_challenge: 'x', code_challenge_method: 'S256' }).toString();
  assert.equal((await fetch(bad, { redirect: 'manual' })).status, 400);

  const noPkce = new URL(base + '/authorize');
  noPkce.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK }).toString();
  const res = await fetch(noPkce, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location')!, /error=invalid_request/);
});

test('the approval screen needs a signed-in person, and declining sends back a refusal', async () => {
  const { request } = await connect(admin, { deny: true }).then(async (r) => {
    assert.equal(r.back.searchParams.get('error'), 'access_denied');
    assert.equal(r.back.searchParams.get('code'), null);
    return r;
  });
  assert.equal((await api(admin, 'POST', `/api/connect/${request}/approve`, {})).status, 404); // already answered
  assert.equal((await api('', 'POST', '/api/connect/anything/approve', {})).status, 401);
});

test('a code works once, and only with the right PKCE verifier', async () => {
  const first = await connect(admin);
  const wrong = await token({ grant_type: 'authorization_code', code: first.back.searchParams.get('code')!, code_verifier: randomBytes(32).toString('base64url'), client_id: clientId, redirect_uri: CALLBACK });
  assert.equal(wrong.status, 400);

  const second = await connect(admin);
  const code = second.back.searchParams.get('code')!;
  const good = await token({ grant_type: 'authorization_code', code, code_verifier: second.verifier, client_id: clientId, redirect_uri: CALLBACK });
  assert.equal(good.status, 200);
  const replay = await token({ grant_type: 'authorization_code', code, code_verifier: second.verifier, client_id: clientId, redirect_uri: CALLBACK });
  assert.equal(replay.status, 400);
});

test('tokens are stored only as hashes', async () => {
  const t = await tokensFor(admin);
  const rows = await withSystem((db) => db.query<{ token_hash: string }>('select token_hash from oauth_tokens'));
  assert.ok(rows.rowCount! >= 2);
  assert.ok(!rows.rows.some((r) => r.token_hash === t.access_token || r.token_hash === t.refresh_token));
  assert.ok(rows.rows.some((r) => r.token_hash === createHash('sha256').update(t.access_token).digest('hex')));
});

let adminTokens: { access_token: string; refresh_token: string };

test('a connected assistant lists and reads skills', async () => {
  adminTokens = await tokensFor(admin);
  const { client, call } = await mcp(adminTokens.access_token);
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ['get_skill', 'list_skills', 'propose_change', 'read_file', 'skill_history']);

  const list = await call('list_skills');
  assert.deepEqual(list.data.skills.map((s: { name: string }) => s.name), ['month-end-close']);
  assert.equal(list.data.skills[0].published_version, 1);
  assert.equal((await call('list_skills', { query: 'nothing-matches' })).data.skills.length, 0);

  const skill = await call('get_skill', { name: 'month-end-close' });
  assert.equal(skill.data.skill_md, SKILL_MD);
  assert.deepEqual(skill.data.files.map((f: { path: string }) => f.path), ['SKILL.md', 'assets/logo.bin', 'scripts/close.py']);

  assert.equal((await call('read_file', { name: 'month-end-close', path: 'scripts/close.py' })).data.text, 'print("closing")\n');
  assert.match((await call('read_file', { name: 'month-end-close', path: 'assets/logo.bin' })).text, /binary file/);
  assert.equal((await call('read_file', { name: 'month-end-close', path: 'nope.txt' })).isError, true);
  assert.equal((await call('get_skill', { name: 'no-such-skill' })).isError, true);
  await client.close();
});

test('a proposed change lands as a pending version and publishes nothing', async () => {
  const { client, call } = await mcp(adminTokens.access_token);
  const proposed = await call('propose_change', {
    name: 'month-end-close',
    message: 'Print the period being closed.',
    files: [{ path: 'scripts/close.py', content: 'print("closing period")\n' }, { path: 'references/notes.md', content: 'New notes.\n' }],
    delete_paths: ['assets/logo.bin'],
  });
  assert.equal(proposed.isError, false);
  assert.equal(proposed.data.version, 2);
  assert.equal(proposed.data.state, 'awaiting review');
  assert.equal(proposed.data.based_on_version, 1);
  assert.match(proposed.data.review_url, /\/skills\/[0-9a-f-]{36}\?tab=changes&from=1&to=2$/);

  // Still version 1 for everyone until a person approves.
  assert.equal((await call('get_skill', { name: 'month-end-close' })).data.showing_version, 1);
  assert.equal((await call('read_file', { name: 'month-end-close', path: 'scripts/close.py' })).data.text, 'print("closing")\n');

  const { reviews } = await (await api(admin, 'GET', '/api/reviews')).json();
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].message, 'Print the period being closed.');
  assert.equal(reviews[0].author, 'Ada Admin');

  const diff = await (await api(admin, 'GET', `/api/skills/${reviews[0].skill_id}/diff?from=1&to=2`)).json();
  assert.deepEqual(diff.files.map((f: { path: string; change: string }) => [f.path, f.change]), [
    ['assets/logo.bin', 'removed'],
    ['references/notes.md', 'added'],
    ['scripts/close.py', 'changed'],
  ]);

  const history = await call('skill_history', { name: 'month-end-close' });
  assert.deepEqual(history.data.versions.map((v: { version: number; state: string }) => [v.version, v.state]), [[2, 'awaiting review'], [1, 'published']]);

  const again = await call('propose_change', { name: 'month-end-close', message: 'Same thing.', files: [{ path: 'scripts/close.py', content: 'print("closing")\n' }] });
  assert.equal(again.data.stored, false);
  await client.close();
});

test('an assistant cannot store secrets, break SKILL.md, escape the folder, or delete what is not there', async () => {
  const { client, call } = await mcp(adminTokens.access_token);
  const ghToken = 'ghp_' + randomBytes(27).toString('base64url').replace(/[-_]/g, 'a').slice(0, 36);
  const propose = (extra: Record<string, unknown>) => call('propose_change', { name: 'month-end-close', message: 'Try it.', ...extra });

  const leaked = await propose({ files: [{ path: 'scripts/.env', content: `GITHUB_TOKEN=${ghToken}\n` }] });
  assert.equal(leaked.isError, true);
  assert.match(leaked.text, /appears to contain secrets/);
  assert.ok(!leaked.text.includes(ghToken));

  assert.match((await propose({ files: [{ path: '../outside.txt', content: 'x' }] })).text, /unsafe path/);
  assert.match((await propose({ files: [{ path: 'SKILL.md', content: '---\nname: other-name\ndescription: x\n---\n' }] })).text, /must match/);
  assert.match((await propose({ delete_paths: ['SKILL.md'] })).text, /cannot be deleted/);
  assert.match((await propose({ delete_paths: ['missing.txt'] })).text, /no file at/);
  assert.match((await call('propose_change', { name: 'brand-new', message: 'New.', files: [{ path: 'a.md', content: 'x' }] })).text, /include a SKILL\.md/);

  const created = await call('propose_change', {
    name: 'brand-new',
    message: 'First draft of a new skill.',
    files: [{ path: 'SKILL.md', content: '---\nname: brand-new\ndescription: A new skill.\n---\nBody.\n' }],
  });
  assert.equal(created.data.version, 1);
  assert.equal(created.data.based_on_version, null);
  const list = await call('list_skills', { query: 'brand-new' });
  assert.equal(list.data.skills[0].published_version, null);
  await client.close();
});

test('a viewer\'s assistant can read but not propose', async () => {
  const { client, call } = await mcp((await tokensFor(viewer)).access_token);
  assert.equal((await call('get_skill', { name: 'month-end-close' })).isError, false);
  const refused = await call('propose_change', { name: 'month-end-close', message: 'Nope.', files: [{ path: 'x.md', content: 'x' }] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /viewer role/);
  await client.close();
});

test('assistant activity is in the audit log, marked as coming through the assistant', async () => {
  const { events } = await (await api(admin, 'GET', '/api/activity?limit=200')).json();
  const viaMcp = events.filter((e: { source: string }) => e.source === 'mcp');
  const actions = new Set(viaMcp.map((e: { action: string }) => e.action));
  for (const a of ['skill.read', 'skill.file_read', 'version.proposed']) assert.ok(actions.has(a), a);
  assert.ok(viaMcp.every((e: { detail: { assistant?: string } }) => e.detail.assistant === 'Claude'));
  assert.ok(events.some((e: { action: string }) => e.action === 'assistant.connected'));
});

test('refresh tokens rotate, and the old one stops working', async () => {
  const refreshed = await token({ grant_type: 'refresh_token', refresh_token: adminTokens.refresh_token, client_id: clientId });
  assert.equal(refreshed.status, 200);
  const next = (await refreshed.json()) as { access_token: string; refresh_token: string };
  assert.notEqual(next.refresh_token, adminTokens.refresh_token);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: adminTokens.refresh_token, client_id: clientId })).status, 400);
  const old = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTokens.access_token}` }, body: '{}' });
  assert.equal(old.status, 401);
  adminTokens = next;
  const { client, call } = await mcp(next.access_token);
  assert.equal((await call('list_skills')).isError, false);
  await client.close();
});

test('a person can see their connections and end one, which cuts the assistant off', async () => {
  const { connections } = await (await api(admin, 'GET', '/api/connections')).json();
  assert.ok(connections.length >= 1);
  assert.ok(connections.every((c: { assistant: string }) => c.assistant === 'Claude'));
  assert.equal((await (await api(viewer, 'GET', '/api/connections')).json()).connections.length, 1);

  assert.equal((await api(viewer, 'DELETE', `/api/connections/${connections[0].id}`, {})).status, 404); // not theirs
  for (const c of connections) assert.equal((await api(admin, 'DELETE', `/api/connections/${c.id}`, {})).status, 200);
  const cut = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminTokens.access_token}` }, body: '{}' });
  assert.equal(cut.status, 401);
  assert.equal((await token({ grant_type: 'refresh_token', refresh_token: adminTokens.refresh_token, client_id: clientId })).status, 400);
});

test('removing a member cuts off their assistant too', async () => {
  const t = await tokensFor(viewer);
  const { members } = await (await api(admin, 'GET', '/api/members')).json();
  const vic = members.find((m: { email: string }) => m.email === 'vic@acme.test');
  assert.equal((await api(admin, 'DELETE', `/api/members/${vic.id}`, {})).status, 200);
  const cut = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t.access_token}` }, body: '{}' });
  assert.equal(cut.status, 401);
});

test('an assistant connected to one org cannot reach another org\'s skills', async () => {
  // A second org with its own skill of the same name, created directly.
  const other = await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>("insert into orgs (name, slug) values ('Other', 'other-org') returning id")).rows[0]!.id;
    const u = (await db.query<{ id: string }>("insert into users (email, display_name) values ('b@other.test', 'B') returning id")).rows[0]!.id;
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [org, u]);
    const raw = randomBytes(32).toString('base64url');
    await db.query("insert into sessions (token_hash, user_id, org_id, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [
      createHash('sha256').update(raw).digest('hex'),
      u,
      org,
    ]);
    return `e2e_session=${raw}`;
  });
  const { client, call } = await mcp((await tokensFor(other)).access_token);
  assert.deepEqual((await call('list_skills')).data.skills, []);
  assert.equal((await call('get_skill', { name: 'month-end-close' })).isError, true);
  assert.equal((await call('read_file', { name: 'month-end-close', path: 'SKILL.md' })).isError, true);
  // Proposing under an existing name in another org creates nothing in the first org.
  assert.match((await call('propose_change', { name: 'month-end-close', message: 'x', files: [{ path: 'a.md', content: 'x' }] })).text, /no skill named/);
  await client.close();
});
