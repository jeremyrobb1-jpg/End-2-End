// Sign-in, import and export through the real HTTP routes.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { withSystem, withTenant } = await import('../src/server/db.js');
const { resetThrottleForTests } = await import('../src/server/auth.js');
const app = createApp();

after(() => pool.end());

const PASSWORD = randomBytes(12).toString('base64url');
const admin = { orgName: 'Acme Finance', name: 'Master Admin', email: 'Admin@Acme.test', password: PASSWORD };
let cookie = '';

const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const authed = (path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
const sessionCookie = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;

const SKILL_MD = `---\nname: month-end-close\ndescription: Runs the month-end close checklist.\n---\n\n# Month-end close\n\nSteps go here.\n`;
const binary = randomBytes(4096);
function skillZip(extra: Record<string, Uint8Array> = {}, wrap = 'month-end-close/') {
  const files: Record<string, Uint8Array> = {
    [`${wrap}SKILL.md`]: strToU8(SKILL_MD),
    [`${wrap}scripts/close.py`]: strToU8('print("closing")\n'),
    [`${wrap}assets/template.bin`]: new Uint8Array(binary),
    [`${wrap}references/notes.md`]: strToU8('Line one\r\nLine two\r\n'),
  };
  for (const [k, v] of Object.entries(extra)) files[`${wrap}${k}`] = v;
  return zipSync(files);
}
const upload = (zip: Uint8Array, query = '') =>
  authed(`/api/skills/import${query}`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: zip });

before(() => resetThrottleForTests());

test('before setup, the app reports setup is needed and the API is closed', async () => {
  const state = await (await app.request('/api/auth/state')).json();
  assert.deepEqual(state, { signedIn: false, setupNeeded: true });
  assert.equal((await app.request('/api/skills')).status, 401);
  assert.equal((await app.request('/api/me')).status, 401);
});

test('setup rejects a short password', async () => {
  const res = await json('/api/auth/setup', { ...admin, password: 'short' });
  assert.equal(res.status, 400);
});

test('setup creates the master admin and signs them in', async () => {
  const res = await json('/api/auth/setup', admin);
  assert.equal(res.status, 201);
  const setCookie = res.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  cookie = sessionCookie(res);
  const me = await (await authed('/api/me')).json();
  assert.equal(me.user.email, 'admin@acme.test');
  assert.equal(me.org.name, 'Acme Finance');
  assert.equal(me.role, 'admin');
});

test('setup works only once', async () => {
  const res = await json('/api/auth/setup', { ...admin, email: 'intruder@evil.test' });
  assert.equal(res.status, 409);
  const state = await (await app.request('/api/auth/state')).json();
  assert.equal(state.setupNeeded, false);
});

test('the password is stored only as a salted hash that other members cannot read', async () => {
  const stored = await withSystem((db) => db.query<{ password_hash: string }>('select password_hash from user_credentials'));
  assert.equal(stored.rowCount, 1);
  assert.match(stored.rows[0]!.password_hash, /^scrypt\$/);
  assert.ok(!stored.rows[0]!.password_hash.includes(PASSWORD));

  // A second member of the same org sees the admin's user row but not the hash or the session.
  const { orgId, otherId } = await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>('select id from orgs')).rows[0]!.id;
    const u = (await db.query<{ id: string }>("insert into users (email, display_name) values ('viewer@acme.test', 'Viewer') returning id")).rows[0]!.id;
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'viewer')", [org, u]);
    return { orgId: org, otherId: u };
  });
  await withTenant(otherId, orgId, async (db) => {
    assert.equal((await db.query('select 1 from users')).rowCount, 2);
    assert.equal((await db.query('select 1 from user_credentials')).rowCount, 0);
    assert.equal((await db.query('select 1 from sessions')).rowCount, 0);
  });
});

test('sign-in fails with a wrong password or unknown email, with the same answer', async () => {
  const wrong = await json('/api/auth/login', { email: admin.email, password: 'not-the-password-1' });
  const unknown = await json('/api/auth/login', { email: 'nobody@acme.test', password: 'not-the-password-1' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await wrong.json(), await unknown.json());
});

test('sign-in works, and sign-out ends the session', async () => {
  const res = await json('/api/auth/login', { email: 'admin@acme.test', password: PASSWORD });
  assert.equal(res.status, 200);
  const second = sessionCookie(res);
  const hit = () => app.request('/api/me', { headers: { cookie: second } });
  assert.equal((await hit()).status, 200);
  const out = await app.request('/api/auth/logout', {
    method: 'POST',
    headers: { cookie: second, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(out.status, 200);
  assert.equal((await hit()).status, 401);
});

test('a form post from another site is refused', async () => {
  const res = await app.request('http://end2end.test/api/auth/logout', {
    method: 'POST',
    headers: { cookie, host: 'end2end.test', origin: 'https://evil.test', 'content-type': 'text/plain' },
    body: 'x',
  });
  assert.equal(res.status, 403);
  assert.equal((await authed('/api/me')).status, 200);
});

test('repeated failed sign-ins are throttled', async () => {
  let last = 0;
  for (let i = 0; i < 10; i++) {
    last = (await json('/api/auth/login', { email: 'throttle@acme.test', password: 'x'.repeat(12) })).status;
  }
  assert.equal(last, 429);
  resetThrottleForTests();
});

test('a skill folder imports, lists, and exports byte for byte', async () => {
  const res = await upload(skillZip());
  assert.equal(res.status, 201);
  const imported = await res.json();
  assert.equal(imported.name, 'month-end-close');
  assert.equal(imported.version, 1);
  assert.equal(imported.fileCount, 4);

  const { skills } = await (await authed('/api/skills')).json();
  assert.equal(skills.length, 1);
  assert.equal(skills[0].description, 'Runs the month-end close checklist.');
  assert.equal(skills[0].version, 1);

  const out = await authed(`/api/skills/${imported.skillId}/export`);
  assert.equal(out.status, 200);
  assert.match(out.headers.get('content-disposition')!, /month-end-close-v1\.zip/);
  const files = unzipSync(new Uint8Array(await out.arrayBuffer()));
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  assert.deepEqual(Object.keys(files).sort(), [
    'month-end-close/SKILL.md',
    'month-end-close/assets/template.bin',
    'month-end-close/references/notes.md',
    'month-end-close/scripts/close.py',
  ]);
  assert.equal(sha(files['month-end-close/SKILL.md']!), sha(strToU8(SKILL_MD)));
  assert.equal(sha(files['month-end-close/assets/template.bin']!), sha(binary));
  assert.equal(sha(files['month-end-close/references/notes.md']!), sha(strToU8('Line one\r\nLine two\r\n')));
});

test('importing identical files again creates no new version', async () => {
  const res = await upload(skillZip({}, '')); // same files, no wrapping folder
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.changed, false);
  assert.equal(body.version, 1);
});

test('importing changed files creates version 2 and keeps version 1 intact', async () => {
  const res = await upload(skillZip({ 'scripts/close.py': strToU8('print("closing, revised")\n') }));
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.version, 2);
  const v1 = unzipSync(new Uint8Array(await (await authed(`/api/skills/${body.skillId}/export?version=1`)).arrayBuffer()));
  const v2 = unzipSync(new Uint8Array(await (await authed(`/api/skills/${body.skillId}/export?version=2`)).arrayBuffer()));
  assert.equal(new TextDecoder().decode(v1['month-end-close/scripts/close.py']), 'print("closing")\n');
  assert.equal(new TextDecoder().decode(v2['month-end-close/scripts/close.py']), 'print("closing, revised")\n');
});

test('junk files are dropped on import', async () => {
  const res = await upload(
    skillZip({ '.DS_Store': strToU8('x'), '.git/config': strToU8('x'), 'scripts/close.py': strToU8('print(3)\n') }),
  );
  const body = await res.json();
  assert.equal(body.fileCount, 4);
});

test('bad archives are refused with a plain reason', async () => {
  const cases: [Uint8Array, RegExp][] = [
    [strToU8('this is not a zip'), /not a readable/],
    [zipSync({ 'readme.md': strToU8('hi') }), /No SKILL\.md/],
    [zipSync({ 'SKILL.md': strToU8('# no front matter') }), /front matter/],
    [zipSync({ 'SKILL.md': strToU8('---\nname: Bad Name\ndescription: x\n---\n') }), /lowercase/],
    [zipSync({ 'SKILL.md': strToU8(SKILL_MD), '../escape.txt': strToU8('x') }), /unsafe path/],
    [zipSync({ 'SKILL.md': strToU8(SKILL_MD), 'a/../../b.txt': strToU8('x') }), /unsafe path/],
  ];
  for (const [zip, reason] of cases) {
    const res = await upload(zip);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, reason);
  }
});

test('an upload over 30 MB is refused', async () => {
  const res = await upload(new Uint8Array(32 * 1024 * 1024));
  assert.equal(res.status, 413);
});

test('a file holding a secret blocks the import until it is acknowledged', async () => {
  // Assembled at run time so no secret-shaped string sits in this repository.
  const token = 'ghp_' + randomBytes(27).toString('base64url').replace(/[-_]/g, 'a').slice(0, 36);
  const key = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ') + '\nabc\n';
  const zip = skillZip({ 'scripts/.env': strToU8(`GITHUB_TOKEN=${token}\n`), 'keys/id_rsa': strToU8(key) });

  const blocked = await upload(zip);
  assert.equal(blocked.status, 422);
  const body = await blocked.json();
  assert.equal(body.error, 'secrets_found');
  assert.deepEqual(body.findings.map((f: { path: string }) => f.path).sort(), ['keys/id_rsa', 'scripts/.env']);
  assert.ok(!JSON.stringify(body).includes(token), 'the secret itself must never be echoed back');

  const before = (await (await authed('/api/skills')).json()).skills[0].version;
  const accepted = await upload(zip, '?acknowledge=1');
  assert.equal(accepted.status, 201);
  const { skills } = await (await authed('/api/skills')).json();
  assert.equal(skills[0].version, before + 1);
  assert.equal(skills[0].warnings, 2);
});

test('a skill page lists versions and files, and serves file contents', async () => {
  const id = (await (await authed('/api/skills')).json()).skills[0].id;
  const detail = await (await authed(`/api/skills/${id}`)).json();
  assert.equal(detail.skill.name, 'month-end-close');
  assert.equal(detail.canEdit, true);
  assert.ok(detail.versions.length >= 3);
  assert.equal(detail.shownVersion, detail.versions[0].number);
  assert.ok(detail.files.some((f: { path: string }) => f.path === 'SKILL.md'));

  const v1 = await (await authed(`/api/skills/${id}?version=1`)).json();
  assert.equal(v1.shownVersion, 1);
  assert.equal(v1.files.length, 4);

  const text = await (await authed(`/api/skills/${id}/file?version=1&path=${encodeURIComponent('scripts/close.py')}`)).json();
  assert.equal(text.binary, false);
  assert.equal(text.text, 'print("closing")\n');
  const bin = await (await authed(`/api/skills/${id}/file?version=1&path=${encodeURIComponent('assets/template.bin')}`)).json();
  assert.equal(bin.binary, true);
  assert.equal(bin.text, null);
  assert.equal(bin.size, 4096);

  assert.equal((await authed(`/api/skills/${id}/file?version=1&path=nope.txt`)).status, 404);
  assert.equal((await authed(`/api/skills/${id}?version=99`)).status, 404);
  assert.equal((await authed('/api/skills/00000000-0000-4000-8000-000000000000')).status, 404);
});

test('an admin can set status, tags and owner, and bad values are refused', async () => {
  const id = (await (await authed('/api/skills')).json()).skills[0].id;
  const patch = (body: unknown) =>
    authed(`/api/skills/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal((await patch({ status: 'deprecated', tags: ['Close', 'finance', 'close'] })).status, 200);
  const after = (await (await authed(`/api/skills/${id}`)).json()).skill;
  assert.equal(after.status, 'deprecated');
  assert.deepEqual(after.tags, ['close', 'finance']);

  assert.equal((await patch({ status: 'archived' })).status, 400);
  assert.equal((await patch({ tags: ['has space'] })).status, 400);
  assert.equal((await patch({ ownerUserId: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await patch({ ownerUserId: null })).status, 200);
  assert.equal((await (await authed(`/api/skills/${id}`)).json()).skill.owner, null);

  const { events } = await (await authed('/api/activity')).json();
  assert.ok(events.some((e: { action: string }) => e.action === 'skill.updated'));
});

test('every import and export is in the audit log', async () => {
  const { events } = await (await authed('/api/activity')).json();
  const actions = events.map((e: { action: string }) => e.action);
  for (const a of ['auth.setup_completed', 'auth.signed_in', 'skill.imported', 'skill.version_created', 'skill.exported']) {
    assert.ok(actions.includes(a), a);
  }
});

test('a viewer can read a skill but cannot import or change it', async () => {
  const { orgId, viewerId } = await withSystem(async (db) => {
    const m = (await db.query<{ org_id: string; user_id: string }>("select org_id, user_id from memberships where role = 'viewer'")).rows[0]!;
    return { orgId: m.org_id, viewerId: m.user_id };
  });
  const token = randomBytes(32).toString('base64url');
  await withSystem((db) =>
    db.query("insert into sessions (token_hash, user_id, org_id, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [
      createHash('sha256').update(token).digest('hex'),
      viewerId,
      orgId,
    ]),
  );
  const res = await app.request('/api/skills/import', {
    method: 'POST',
    headers: { 'content-type': 'application/zip', cookie: `e2e_session=${token}` },
    body: skillZip({ 'x.md': strToU8('viewer was here') }),
  });
  assert.equal(res.status, 403);

  const id = (await (await authed('/api/skills')).json()).skills[0].id;
  const edit = await app.request(`/api/skills/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie: `e2e_session=${token}` },
    body: JSON.stringify({ status: 'draft' }),
  });
  assert.equal(edit.status, 403);
  const read = await app.request(`/api/skills/${id}`, { headers: { cookie: `e2e_session=${token}` } });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).canEdit, false);
});

test('another org cannot see or export these skills', async () => {
  const { orgB, userB } = await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>("insert into orgs (name, slug) values ('Other', 'other-org') returning id")).rows[0]!.id;
    const u = (await db.query<{ id: string }>("insert into users (email, display_name) values ('b@other.test', 'B') returning id")).rows[0]!.id;
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [org, u]);
    return { orgB: org, userB: u };
  });
  const skillId = (await (await authed('/api/skills')).json()).skills[0].id;
  await withTenant(userB, orgB, async (db) => {
    for (const t of ['skills', 'versions', 'version_files', 'blobs', 'version_findings']) {
      assert.equal((await db.query(`select 1 from ${t}`)).rowCount, 0, t);
    }
    assert.equal((await db.query('select 1 from skills where id = $1', [skillId])).rowCount, 0);
  });
});
