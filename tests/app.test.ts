// Sign-in, people, import, review, rollback and export through the real HTTP routes.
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

const pw = () => randomBytes(12).toString('base64url');
const PASSWORD = pw();
const admin = { orgName: 'Acme Finance', name: 'Master Admin', email: 'Admin@Acme.test', password: PASSWORD };
let cookie = ''; // the master admin
let reviewer = ''; // a maintainer
let viewer = '';
let viewerId = '';

const sessionCookie = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const send = (who: string, method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { cookie: who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = (who: string, path: string) => send(who, 'GET', path);
const authed = (path: string) => get(cookie, path);
const signIn = async (email: string, password: string) => sessionCookie(await send('', 'POST', '/api/auth/login', { email, password }));
/** A new member's first sign-in: they must replace the starting password before anything else works. */
const firstSignIn = async (email: string, startingPassword: string) => {
  const who = await signIn(email, startingPassword);
  const res = await send(who, 'POST', '/api/auth/password', { current: startingPassword, next: pw() });
  assert.equal(res.status, 200);
  return who;
};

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
const upload = (zip: Uint8Array, query = '', who = cookie) =>
  app.request(`/api/skills/import${query}`, { method: 'POST', headers: { 'content-type': 'application/zip', cookie: who }, body: zip });
const unzipFrom = async (res: Response) => unzipSync(new Uint8Array(await res.arrayBuffer()));
const text = (b: Uint8Array | undefined) => new TextDecoder().decode(b);
const skill = async () => (await (await authed('/api/skills')).json()).skills[0];
const detail = async (id: string, who = cookie) => (await get(who, `/api/skills/${id}`)).json();

before(() => resetThrottleForTests());

// ------------------------------------------------------------- sign-in

test('before setup, the app reports setup is needed and the API is closed', async () => {
  const state = await (await app.request('/api/auth/state')).json();
  assert.deepEqual(state, { signedIn: false, setupNeeded: true, mustChangePassword: false });
  assert.equal((await app.request('/api/skills')).status, 401);
  assert.equal((await app.request('/api/me')).status, 401);
});

test('setup rejects a short password', async () => {
  assert.equal((await send('', 'POST', '/api/auth/setup', { ...admin, password: 'short' })).status, 400);
});

test('setup creates the master admin and signs them in', async () => {
  const res = await send('', 'POST', '/api/auth/setup', admin);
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
  assert.equal((await send('', 'POST', '/api/auth/setup', { ...admin, email: 'intruder@evil.test' })).status, 409);
  assert.equal((await (await app.request('/api/auth/state')).json()).setupNeeded, false);
});

test('sign-in fails with a wrong password or unknown email, with the same answer', async () => {
  const wrong = await send('', 'POST', '/api/auth/login', { email: admin.email, password: 'not-the-password-1' });
  const unknown = await send('', 'POST', '/api/auth/login', { email: 'nobody@acme.test', password: 'not-the-password-1' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(await wrong.json(), await unknown.json());
});

test('sign-in works, and sign-out ends the session', async () => {
  const second = await signIn('admin@acme.test', PASSWORD);
  assert.equal((await get(second, '/api/me')).status, 200);
  assert.equal((await send(second, 'POST', '/api/auth/logout', {})).status, 200);
  assert.equal((await get(second, '/api/me')).status, 401);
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
    last = (await send('', 'POST', '/api/auth/login', { email: 'throttle@acme.test', password: 'x'.repeat(12) })).status;
  }
  assert.equal(last, 429);
  resetThrottleForTests();
});

// -------------------------------------------------------------- people

test('an admin adds members, who can then sign in with their own role', async () => {
  const reviewerPw = pw();
  const viewerPw = pw();
  assert.equal((await send(cookie, 'POST', '/api/members', { name: 'Rae Reviewer', email: 'rae@acme.test', role: 'maintainer', password: reviewerPw })).status, 201);
  const v = await send(cookie, 'POST', '/api/members', { name: 'Vic Viewer', email: 'vic@acme.test', role: 'viewer', password: viewerPw });
  viewerId = (await v.json()).id;
  reviewer = await firstSignIn('rae@acme.test', reviewerPw);
  viewer = await firstSignIn('vic@acme.test', viewerPw);
  assert.equal((await (await get(reviewer, '/api/me')).json()).role, 'maintainer');
  assert.equal((await (await get(viewer, '/api/me')).json()).role, 'viewer');

  assert.equal((await send(cookie, 'POST', '/api/members', { name: 'Dup', email: 'RAE@acme.test', role: 'viewer', password: pw() })).status, 403);
  assert.equal((await send(cookie, 'POST', '/api/members', { name: 'Weak', email: 'weak@acme.test', role: 'viewer', password: 'short' })).status, 400);
  assert.equal((await send(cookie, 'POST', '/api/members', { name: 'Odd', email: 'odd@acme.test', role: 'owner', password: pw() })).status, 400);
  assert.equal((await send(reviewer, 'POST', '/api/members', { name: 'Sneak', email: 's@acme.test', role: 'admin', password: pw() })).status, 403);
});

test('passwords are stored only as salted hashes that other members cannot read', async () => {
  const stored = await withSystem((db) => db.query<{ password_hash: string }>('select password_hash from user_credentials'));
  assert.equal(stored.rowCount, 3);
  for (const row of stored.rows) assert.match(row.password_hash, /^scrypt\$/);
  assert.ok(!JSON.stringify(stored.rows).includes(PASSWORD));

  const orgId = (await (await authed('/api/me')).json()).org.id;
  await withTenant(viewerId, orgId, async (db) => {
    assert.equal((await db.query('select 1 from users')).rowCount, 3);
    assert.equal((await db.query('select 1 from user_credentials')).rowCount, 1); // only their own
    assert.equal((await db.query('select 1 from sessions where user_id <> $1', [viewerId])).rowCount, 0);
  });
});

test('the only admin cannot be demoted or removed', async () => {
  const me = (await (await authed('/api/me')).json()).user.id;
  assert.equal((await send(cookie, 'PATCH', `/api/members/${me}`, { role: 'viewer' })).status, 403);
  assert.equal((await send(cookie, 'DELETE', `/api/members/${me}`, {})).status, 403);
  assert.match((await (await send(cookie, 'PATCH', `/api/members/${me}`, { role: 'viewer' })).json()).error, /only admin/);
  assert.equal((await send(viewer, 'PATCH', `/api/members/${viewerId}`, { role: 'admin' })).status, 403);
});

// ------------------------------------------------- import, review, export

let skillId = '';

test('an imported skill waits for review and is not exported until approved', async () => {
  const res = await upload(skillZip());
  assert.equal(res.status, 201);
  const imported = await res.json();
  assert.equal(imported.name, 'month-end-close');
  assert.equal(imported.version, 1);
  assert.equal(imported.fileCount, 4);
  skillId = imported.skillId;

  const s = await skill();
  assert.equal(s.published_version, null);
  assert.equal(s.pending, 1);
  assert.equal((await authed(`/api/skills/${skillId}/export`)).status, 404);

  const { reviews } = await (await authed('/api/reviews')).json();
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].name, 'month-end-close');
  assert.equal(reviews[0].author, 'Master Admin');
});

test('the person who proposed a version cannot approve it, and neither can a viewer', async () => {
  const own = await send(cookie, 'POST', `/api/skills/${skillId}/versions/1/approve`, {});
  assert.equal(own.status, 403);
  assert.match((await own.json()).error, /someone else must approve/);
  assert.equal((await send(viewer, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 403);
  assert.equal((await skill()).published_version, null);
});

test('a second person approves, and the skill then exports byte for byte', async () => {
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/1/approve`, { note: 'Looks right.' })).status, 200);
  const s = await skill();
  assert.equal(s.published_version, 1);
  assert.equal(s.pending, 0);
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 403); // already reviewed

  const out = await authed(`/api/skills/${skillId}/export`);
  assert.equal(out.status, 200);
  assert.match(out.headers.get('content-disposition')!, /month-end-close-v1\.zip/);
  const files = await unzipFrom(out);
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

test('a changed import becomes pending version 2 while version 1 stays published', async () => {
  const res = await upload(skillZip({ 'scripts/close.py': strToU8('print("closing, revised")\n'), 'scripts/new.py': strToU8('x = 1\n') }));
  assert.equal(res.status, 201);
  assert.equal((await res.json()).version, 2);
  const s = await skill();
  assert.equal(s.published_version, 1);
  assert.equal(s.pending, 1);
  const live = await unzipFrom(await authed(`/api/skills/${skillId}/export`));
  assert.equal(text(live['month-end-close/scripts/close.py']), 'print("closing")\n');
});

test('the diff shows exactly what a pending version changes', async () => {
  const diff = await (await authed(`/api/skills/${skillId}/diff?from=1&to=2`)).json();
  assert.equal(diff.unchanged, 3);
  assert.deepEqual(diff.files.map((f: { path: string; change: string }) => [f.path, f.change]), [
    ['scripts/close.py', 'changed'],
    ['scripts/new.py', 'added'],
  ]);
  assert.deepEqual(diff.files[0].hunks[0].lines, ['-print("closing")', '+print("closing, revised")']);
  assert.deepEqual(diff.files[1].hunks[0].lines, ['+x = 1']);

  const fromNothing = await (await authed(`/api/skills/${skillId}/diff?from=0&to=1`)).json();
  assert.equal(fromNothing.files.length, 4);
  assert.ok(fromNothing.files.every((f: { change: string }) => f.change === 'added'));
  const bin = fromNothing.files.find((f: { path: string }) => f.path === 'assets/template.bin');
  assert.match(bin.note, /Binary/);
  assert.equal((await authed(`/api/skills/${skillId}/diff?from=1&to=9`)).status, 404);
});

test('rejecting needs a reason, and a rejected version cannot go live', async () => {
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/2/reject`, {})).status, 400);
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/2/reject`, { note: 'new.py is not needed.' })).status, 200);
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/2/approve`, {})).status, 403);
  const d = await detail(skillId);
  assert.equal(d.skill.published_version, 1);
  assert.equal(d.versions[0].status, 'rejected');
  assert.equal(d.versions[0].review_note, 'new.py is not needed.');
  assert.equal(d.versions[0].reviewer, 'Rae Reviewer');
});

test('approving a newer version supersedes older pending ones', async () => {
  assert.equal((await (await upload(skillZip({ 'scripts/close.py': strToU8('print(3)\n') }))).json()).version, 3);
  assert.equal((await (await upload(skillZip({ 'scripts/close.py': strToU8('print(4)\n') }))).json()).version, 4);
  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/4/approve`, {})).status, 200);
  const d = await detail(skillId);
  assert.equal(d.skill.published_version, 4);
  assert.deepEqual(d.versions.map((v: { number: number; status: string }) => [v.number, v.status]), [
    [4, 'approved'],
    [3, 'superseded'],
    [2, 'rejected'],
    [1, 'approved'],
  ]);
});

test('a rollback is a new version with the old files, and it also needs approval', async () => {
  assert.equal((await send(cookie, 'POST', `/api/skills/${skillId}/versions/2/rollback`, {})).status, 403); // was rejected
  assert.equal((await send(cookie, 'POST', `/api/skills/${skillId}/versions/4/rollback`, {})).status, 403); // already live
  assert.equal((await send(viewer, 'POST', `/api/skills/${skillId}/versions/1/rollback`, {})).status, 403);

  const res = await send(cookie, 'POST', `/api/skills/${skillId}/versions/1/rollback`, {});
  assert.equal(res.status, 201);
  assert.equal((await res.json()).version, 5);
  assert.equal((await send(cookie, 'POST', `/api/skills/${skillId}/versions/1/rollback`, {})).status, 403); // one at a time
  assert.equal((await skill()).published_version, 4);

  assert.equal((await send(reviewer, 'POST', `/api/skills/${skillId}/versions/5/approve`, {})).status, 200);
  assert.equal((await skill()).published_version, 5);
  const live = await unzipFrom(await authed(`/api/skills/${skillId}/export`));
  assert.equal(text(live['month-end-close/scripts/close.py']), 'print("closing")\n');
  const same = await (await authed(`/api/skills/${skillId}/diff?from=1&to=5`)).json();
  assert.equal(same.files.length, 0);
});

test('an admin can lift the second-approver rule and then approve their own version', async () => {
  assert.equal((await send(reviewer, 'PATCH', '/api/org', { requireSecondApprover: false })).status, 403);
  assert.equal((await send(cookie, 'PATCH', '/api/org', { requireSecondApprover: 'no' })).status, 400);
  assert.equal((await send(cookie, 'PATCH', '/api/org', { requireSecondApprover: false })).status, 200);
  assert.equal((await (await authed('/api/org')).json()).requireSecondApprover, false);

  const v = (await (await upload(skillZip({ 'scripts/close.py': strToU8('print(6)\n') }))).json()).version;
  assert.equal((await send(cookie, 'POST', `/api/skills/${skillId}/versions/${v}/approve`, {})).status, 200);
  assert.equal((await skill()).published_version, v);
  assert.equal((await send(cookie, 'PATCH', '/api/org', { requireSecondApprover: true })).status, 200);
});

test('junk files are dropped on import', async () => {
  const res = await upload(skillZip({ '.DS_Store': strToU8('x'), '.git/config': strToU8('x'), 'scripts/close.py': strToU8('print(7)\n') }));
  assert.equal((await res.json()).fileCount, 4);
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
  assert.equal((await upload(new Uint8Array(32 * 1024 * 1024))).status, 413);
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

  const accepted = await upload(zip, '?acknowledge=1');
  assert.equal(accepted.status, 201);
  const d = await detail(skillId);
  assert.equal(d.versions[0].status, 'pending');
  assert.equal(d.versions[0].warnings, 2);
});

test('a skill page shows the published version by default, with files and contents', async () => {
  const d = await detail(skillId);
  assert.equal(d.skill.name, 'month-end-close');
  assert.equal(d.canEdit, true);
  assert.equal(d.canReview, true);
  assert.equal(d.requireSecondApprover, true);
  assert.equal(d.shownVersion, d.skill.published_version);
  assert.ok(d.files.some((f: { path: string }) => f.path === 'SKILL.md'));

  const v1 = await (await authed(`/api/skills/${skillId}?version=1`)).json();
  assert.equal(v1.shownVersion, 1);
  assert.equal(v1.files.length, 4);

  const file = await (await authed(`/api/skills/${skillId}/file?version=1&path=${encodeURIComponent('scripts/close.py')}`)).json();
  assert.equal(file.binary, false);
  assert.equal(file.text, 'print("closing")\n');
  const bin = await (await authed(`/api/skills/${skillId}/file?version=1&path=${encodeURIComponent('assets/template.bin')}`)).json();
  assert.equal(bin.binary, true);
  assert.equal(bin.text, null);
  assert.equal(bin.size, 4096);

  assert.equal((await authed(`/api/skills/${skillId}/file?version=1&path=nope.txt`)).status, 404);
  assert.equal((await authed(`/api/skills/${skillId}?version=99`)).status, 404);
  assert.equal((await authed('/api/skills/00000000-0000-4000-8000-000000000000')).status, 404);
});

test('an admin can set status, tags and owner, and bad values are refused', async () => {
  const patch = (body: unknown) => send(cookie, 'PATCH', `/api/skills/${skillId}`, body);
  assert.equal((await patch({ status: 'deprecated', tags: ['Close', 'finance', 'close'] })).status, 200);
  const after = (await detail(skillId)).skill;
  assert.equal(after.status, 'deprecated');
  assert.deepEqual(after.tags, ['close', 'finance']);

  assert.equal((await patch({ status: 'archived' })).status, 400);
  assert.equal((await patch({ tags: ['has space'] })).status, 400);
  assert.equal((await patch({ ownerUserId: '00000000-0000-4000-8000-000000000000' })).status, 400);
  assert.equal((await patch({ ownerUserId: null })).status, 200);
  assert.equal((await detail(skillId)).skill.owner, null);
});

test('a viewer can read a skill but cannot import or change it', async () => {
  assert.equal((await upload(skillZip({ 'x.md': strToU8('viewer was here') }), '', viewer)).status, 403);
  assert.equal((await send(viewer, 'PATCH', `/api/skills/${skillId}`, { status: 'draft' })).status, 403);
  const d = await detail(skillId, viewer);
  assert.equal(d.canEdit, false);
  assert.equal(d.canReview, false);
  assert.equal(d.canPropose, false);
});

test('a removed member is signed out at once and cannot sign back in', async () => {
  const goneSoonPw = pw();
  const id = (await (await send(cookie, 'POST', '/api/members', { name: 'Temp', email: 'temp@acme.test', role: 'contributor', password: goneSoonPw })).json()).id;
  const temp = await firstSignIn('temp@acme.test', goneSoonPw);
  assert.equal((await get(temp, '/api/me')).status, 200);
  assert.equal((await send(cookie, 'PATCH', `/api/members/${id}`, { role: 'maintainer' })).status, 200);
  assert.equal((await (await get(temp, '/api/me')).json()).role, 'maintainer');
  assert.equal((await send(cookie, 'DELETE', `/api/members/${id}`, {})).status, 200);
  assert.equal((await get(temp, '/api/me')).status, 401);
  assert.equal((await send('', 'POST', '/api/auth/login', { email: 'temp@acme.test', password: goneSoonPw })).status, 401);
});

test('every one of these actions is in the audit log', async () => {
  const { events } = await (await authed('/api/activity?limit=200')).json();
  const actions = new Set(events.map((e: { action: string }) => e.action));
  for (const a of [
    'auth.setup_completed',
    'auth.signed_in',
    'member.added',
    'member.role_changed',
    'member.removed',
    'skill.imported',
    'skill.version_created',
    'version.approved',
    'version.rejected',
    'version.rollback_proposed',
    'org.review_rule_changed',
    'skill.exported',
    'skill.updated',
  ]) {
    assert.ok(actions.has(a), a);
  }
});

test('another org cannot see, diff, review or export these skills', async () => {
  const { orgB, userB } = await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>("insert into orgs (name, slug) values ('Other', 'other-org') returning id")).rows[0]!.id;
    const u = (await db.query<{ id: string }>("insert into users (email, display_name) values ('b@other.test', 'B') returning id")).rows[0]!.id;
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [org, u]);
    return { orgB: org, userB: u };
  });
  await withTenant(userB, orgB, async (db) => {
    for (const t of ['skills', 'versions', 'version_files', 'blobs', 'version_findings']) {
      assert.equal((await db.query(`select 1 from ${t}`)).rowCount, 0, t);
    }
  });
  const token = randomBytes(32).toString('base64url');
  await withSystem((db) =>
    db.query("insert into sessions (token_hash, user_id, org_id, expires_at) values ($1, $2, $3, now() + interval '1 hour')", [
      createHash('sha256').update(token).digest('hex'),
      userB,
      orgB,
    ]),
  );
  const other = `e2e_session=${token}`;
  assert.equal((await get(other, `/api/skills/${skillId}`)).status, 404);
  assert.equal((await get(other, `/api/skills/${skillId}/diff?from=0&to=1`)).status, 404);
  assert.equal((await get(other, `/api/skills/${skillId}/export?version=1`)).status, 404);
  assert.equal((await send(other, 'POST', `/api/skills/${skillId}/versions/1/rollback`, {})).status, 404);
  assert.equal((await (await get(other, '/api/reviews')).json()).reviews.length, 0);
  assert.equal((await (await get(other, '/api/members')).json()).members.length, 1);
});
