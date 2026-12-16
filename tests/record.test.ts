// The activity record as evidence. The promise under test: nobody can change,
// remove or rebuild history without it showing, including someone who holds
// the database owner's password, which is to say, including whoever runs end2end.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { unzipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { resetThrottleForTests } = await import('../src/server/auth.js');
const { withOrgJob } = await import('../src/server/db.js');
const app = createApp();
after(() => pool.end());

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const send = (who: string, method: string, p: string, body?: unknown) =>
  app.request(p, { method, headers: { cookie: who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response) => res.json();

let admin = '', viewer = '', other = '', orgId = '';
const status = async (who = admin) => json(await send(who, 'GET', '/api/record'));
const events = async () => (await withOrgJob(orgId, (db) => db.query<{ seq: string; prev_hash: string; hash: string; action: string }>('select seq, prev_hash, hash, action from audit_events order by seq'))).rows;

/** What only someone with the database owner's password can do: switch off the protections and edit history. */
async function asRogueOperator(sql: string, params: unknown[] = []) {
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
}

test('setup: an organization with some history, and a second organization', async () => {
  admin = cookieOf(await send('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Cora Controller', email: 'cora@copperline.test', password: pw() }));
  orgId = (await json(await send(admin, 'GET', '/api/me'))).org.id;
  const start = pw(), own = pw();
  assert.equal((await send(admin, 'POST', '/api/members', { name: 'Vic Viewer', email: 'vic@copperline.test', role: 'viewer', password: start })).status, 201);
  const first = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: start }));
  assert.equal((await send(first, 'POST', '/api/auth/password', { current: start, next: own })).status, 200);
  viewer = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'vic@copperline.test', password: own }));
  resetThrottleForTests();
  for (const name of ['Finance', 'Controllers', 'Accounting']) assert.equal((await send(admin, 'POST', '/api/teams', { name })).status, 201);
  // A second organization, made the way the claim flow makes one.
  const { withSystem } = await import('../src/server/db.js');
  const { hashPassword } = await import('../src/server/auth.js');
  const otherPw = pw();
  await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>(`insert into orgs (name, slug) values ('Northwind', 'northwind') returning id`)).rows[0]!.id;
    const user = (await db.query<{ id: string }>(`insert into users (email, display_name) values ('nora@northwind.test', 'Nora North') returning id`)).rows[0]!.id;
    await db.query(`insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')`, [org, user]);
    await db.query(`insert into user_credentials (user_id, password_hash, must_change) values ($1, $2, false)`, [user, await hashPassword(otherPw)]);
  });
  other = cookieOf(await send('', 'POST', '/api/auth/login', { email: 'nora@northwind.test', password: otherPw }));
});

test('every event carries the fingerprint of the one before it', async () => {
  const rows = await events();
  assert.ok(rows.length >= 4);
  assert.equal(rows[0]!.prev_hash, '0'.repeat(64));
  rows.forEach((r, i) => {
    assert.equal(Number(r.seq), i + 1, 'numbered with no gaps');
    assert.match(r.hash, /^[0-9a-f]{64}$/);
    if (i > 0) assert.equal(r.prev_hash, rows[i - 1]!.hash);
  });
  const s = await status();
  assert.deepEqual({ intact: s.intact, events: s.events, broken_at: s.broken_at, head_hash: s.head_hash }, { intact: true, events: rows.length, broken_at: null, head_hash: rows.at(-1)!.hash });
  assert.equal((await status(viewer)).intact, true, 'anyone in the organization can see that the record is intact');
  assert.equal((await send('', 'GET', '/api/record')).status, 401);
});

test('many things happening at once still make one unbroken chain', async () => {
  const before = (await status()).events;
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => send(admin, 'POST', '/api/teams', { name: `Team ${i}` })));
  assert.ok(results.every((r) => r.status === 201));
  const s = await status();
  assert.equal(s.intact, true);
  assert.equal(s.events, before + 24);
  assert.equal(new Set((await events()).map((r) => r.seq)).size, s.events, 'no two events share a place');
});

test('the application itself cannot rewrite the record', async () => {
  await assert.rejects(() => withOrgJob(orgId, (db) => db.query("update audit_events set action = 'rewritten'")), /append-only/);
  await assert.rejects(() => withOrgJob(orgId, (db) => db.query('delete from audit_events')), /append-only/);
  // An insert that tries to choose its own place or fingerprint gets the real ones from the database instead.
  const before = (await status()).events;
  await withOrgJob(orgId, (db) => db.query(`insert into audit_events (org_id, action, source, seq, prev_hash, hash) values ($1, 'test.forged_place', 'web', 1, 'x', 'y')`, [orgId]));
  const last = (await events()).at(-1)!;
  assert.equal(Number(last.seq), before + 1);
  assert.match(last.hash, /^[0-9a-f]{64}$/);
  assert.equal((await status()).intact, true);
});

let seal: Record<string, unknown>;
test('a seal: taken by an admin, kept by the organization, checked any time later', async () => {
  assert.equal((await send(viewer, 'POST', '/api/record/seal', {})).status, 403);
  const sealed = await send(admin, 'POST', '/api/record/seal', {});
  seal = await json(sealed);
  assert.equal(sealed.status, 200, JSON.stringify(seal));
  const s = await status();
  assert.equal(seal.organization, 'Copperline');
  assert.equal(seal.head_seq, s.events);
  assert.equal(seal.head_hash, s.head_hash);
  assert.equal((await events()).at(-1)!.action, 'record.sealed', 'taking a seal is itself on the record, and under the seal');

  let check = await json(await send(viewer, 'POST', '/api/record/check', seal));
  assert.equal(check.verdict, 'matches');
  for (const name of ['Audit', 'Tax']) await send(admin, 'POST', '/api/teams', { name });
  check = await json(await send(admin, 'POST', '/api/record/check', seal));
  assert.equal(check.verdict, 'matches');
  assert.match(check.message, /Nothing in the first \d+ events has been changed or removed.*2 events have been added since/);

  assert.equal((await send(other, 'POST', '/api/record/check', seal)).status, 403, "another organization cannot test this organization's seal");
  assert.equal((await send(admin, 'POST', '/api/record/check', { hello: 'world' })).status, 400);
  assert.equal((await send(admin, 'POST', '/api/record/check', { ...seal, head_hash: 'zz' })).status, 400);
});

let folder = '';
test('the evidence pack checks out with nothing but the files in it', async () => {
  assert.equal((await send(viewer, 'GET', '/api/record/evidence')).status, 403);
  const res = await send(admin, 'GET', '/api/record/evidence');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition')!, /end2end-evidence-\d{4}-\d{2}-\d{2}\.zip/);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  const names = Object.keys(files).map((n) => n.split('/').pop()).sort();
  assert.deepEqual(names, ['README.txt', 'chain.jsonl', 'events.csv', 'seal.json', 'verify.py']);
  folder = mkdtempSync(path.join(os.tmpdir(), 'e2e-evidence-'));
  for (const [name, data] of Object.entries(files)) writeFileSync(path.join(folder, name.split('/').pop()!), data);

  const out = execFileSync('python3', ['-I', 'verify.py'], { cwd: folder, encoding: 'utf8' });
  const count = (await status()).events;
  assert.match(out, new RegExp(`^OK: ${count} events, each one locked to the one before it`));
  const csv = readFileSync(path.join(folder, 'events.csv'), 'utf8');
  assert.equal(csv.trim().split('\r\n').length, count + 1);
  assert.match(csv, /Cora Controller,record\.exported,web/, 'the pack contains the event of its own making');
  assert.match(readFileSync(path.join(folder, 'README.txt'), 'utf8'), /Organization: Copperline/);

  // Change one word of one event in the pack and the check fails, naming the event.
  const chain = readFileSync(path.join(folder, 'chain.jsonl'), 'utf8');
  writeFileSync(path.join(folder, 'chain.jsonl'), chain.replace('Finance', 'Finances'));
  assert.throws(() => execFileSync('python3', ['-I', 'verify.py'], { cwd: folder, encoding: 'utf8', stdio: 'pipe' }), (err: { stdout: string }) => /FAILED: event \d+ has been changed/.test(err.stdout));
  writeFileSync(path.join(folder, 'chain.jsonl'), chain.split('\n').filter((_, i) => i !== 3).join('\n'));
  assert.throws(() => execFileSync('python3', ['-I', 'verify.py'], { cwd: folder, encoding: 'utf8', stdio: 'pipe' }), (err: { stdout: string }) => /FAILED: event 4 is out of order/.test(err.stdout));
  rmSync(folder, { recursive: true, force: true });
});

test('someone with the database password edits one event: the record says exactly where it broke', async () => {
  const target = (await events()).find((r) => r.action === 'team.created' || /team/.test(r.action))!;
  await asRogueOperator(`update audit_events set detail = detail || '{"name":"Quietly renamed"}'::jsonb where org_id = $1 and seq = $2`, [orgId, target.seq]);
  const s = await status();
  assert.equal(s.intact, false);
  assert.equal(s.broken_at, Number(target.seq));
  const check = await json(await send(admin, 'POST', '/api/record/check', seal));
  assert.equal(check.verdict, 'broken');
  assert.match(check.message, new RegExp(`broken at event ${target.seq}, which this seal covers`));
  assert.equal((await send(admin, 'POST', '/api/record/seal', {})).status, 403, 'a broken record cannot be sealed');
  assert.equal((await send(admin, 'GET', '/api/record/evidence')).status, 403, 'or packed as evidence');
});

test('they cover their tracks by rebuilding every fingerprint: the record looks whole, and the seal still catches it', async () => {
  await asRogueOperator(
    `do $$ declare r audit_events; v_prev text := repeat('0', 64); begin
       for r in select * from audit_events where org_id = '${orgId}' order by seq loop
         update audit_events set prev_hash = v_prev, hash = encode(sha256(convert_to(app.audit_line(v_prev, r.seq, r), 'UTF8')), 'hex') where id = r.id returning hash into v_prev;
       end loop; end $$`,
  );
  assert.equal((await status()).intact, true, 'a full rebuild is consistent with itself');
  const check = await json(await send(admin, 'POST', '/api/record/check', seal));
  assert.equal(check.verdict, 'different');
  assert.match(check.message, /has been rewritten/);
});

test('they delete the newest events instead: the seal shows the record is shorter than it was', async () => {
  const late = await json(await send(admin, 'POST', '/api/record/seal', {}));
  await asRogueOperator('delete from audit_events where org_id = $1 and seq > $2', [orgId, Number(late.head_seq) - 3]);
  assert.equal((await status()).intact, true, 'cutting off the end leaves a shorter chain that is still consistent');
  const check = await json(await send(admin, 'POST', '/api/record/check', late));
  assert.equal(check.verdict, 'missing');
  assert.match(check.message, /Events have been removed/);
});

test("one organization's record says nothing about another's", async () => {
  const theirs = await status(other);
  assert.equal(theirs.intact, true);
  assert.ok(theirs.events < 5);
  const s = await json(await send(other, 'POST', '/api/record/seal', {}));
  assert.equal(s.organization, 'Northwind');
  assert.equal((await send(admin, 'POST', '/api/record/check', s)).status, 403);
});
