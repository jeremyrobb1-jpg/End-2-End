// Tenant isolation: the done-when test for the foundation step.
// Needs TEST_DATABASE_URL pointing at an empty database whose role is NOT a superuser.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { withTenant, withUser, withSystem, audit, isolationStatus } = await import('../src/server/db.js');

interface Fixture {
  orgA: string;
  orgB: string;
  alice: string; // admin of org A only
  bob: string; // admin of org B only
  teamB: string;
}
let f: Fixture;

before(async () => {
  f = await withSystem(async (db) => {
    const org = async (name: string, slug: string) =>
      (await db.query<{ id: string }>('insert into orgs (name, slug) values ($1, $2) returning id', [name, slug])).rows[0]!.id;
    const user = async (email: string, name: string) =>
      (await db.query<{ id: string }>('insert into users (email, display_name) values ($1, $2) returning id', [email, name])).rows[0]!.id;
    const orgA = await org('Org A', 'org-a');
    const orgB = await org('Org B', 'org-b');
    const alice = await user('alice@a.test', 'Alice');
    const bob = await user('bob@b.test', 'Bob');
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin'), ($3, $4, 'admin')", [orgA, alice, orgB, bob]);
    return { orgA, orgB, alice, bob, teamB: '' };
  });
  await withTenant(f.alice, f.orgA, async (db) => {
    await db.query("insert into teams (org_id, name) values ($1, 'A team')", [f.orgA]);
    await audit(db, { orgId: f.orgA, actorUserId: f.alice, action: 'team.created', source: 'web' });
  });
  f.teamB = await withTenant(f.bob, f.orgB, async (db) => {
    const t = await db.query<{ id: string }>("insert into teams (org_id, name) values ($1, 'B team') returning id", [f.orgB]);
    await audit(db, { orgId: f.orgB, actorUserId: f.bob, action: 'team.created', source: 'web' });
    return t.rows[0]!.id;
  });
});

after(() => pool.end());

test('the database role cannot bypass RLS and every table is protected', async () => {
  const iso = await isolationStatus();
  assert.equal(iso.roleIsSafe, true);
  assert.deepEqual(iso.unprotectedTables, []);
});

test('a user in org A sees only org A rows, with no WHERE clause', async () => {
  await withTenant(f.alice, f.orgA, async (db) => {
    const teams = await db.query('select name from teams');
    assert.deepEqual(teams.rows.map((r) => r.name), ['A team']);
    const orgs = await db.query('select slug from orgs');
    assert.deepEqual(orgs.rows.map((r) => r.slug), ['org-a']);
    const users = await db.query('select email from users');
    assert.deepEqual(users.rows.map((r) => r.email), ['alice@a.test']);
    const members = await db.query('select user_id from memberships');
    assert.deepEqual(members.rows.map((r) => r.user_id), [f.alice]);
    const events = await db.query('select org_id from audit_events');
    assert.ok(events.rows.length > 0);
    assert.ok(events.rows.every((r) => r.org_id === f.orgA));
  });
});

test('a user in org A cannot read an org B row even by its id', async () => {
  await withTenant(f.alice, f.orgA, async (db) => {
    const r = await db.query('select * from teams where id = $1', [f.teamB]);
    assert.equal(r.rowCount, 0);
  });
});

test('a user cannot enter an org they do not belong to', async () => {
  await assert.rejects(
    withTenant(f.alice, f.orgB, async () => {}),
    /not a member/,
  );
});

test('a user in org A cannot write a row into org B', async () => {
  await assert.rejects(
    withTenant(f.alice, f.orgA, (db) => db.query("insert into teams (org_id, name) values ($1, 'planted')", [f.orgB])),
    /row-level security/,
  );
  await assert.rejects(
    withTenant(f.alice, f.orgA, (db) => db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [f.orgB, f.alice])),
    /row-level security/,
  );
});

test('a user in org A cannot change or delete org B rows', async () => {
  await withTenant(f.alice, f.orgA, async (db) => {
    const upd = await db.query("update teams set name = 'hijacked' where id = $1", [f.teamB]);
    assert.equal(upd.rowCount, 0);
    const del = await db.query('delete from teams where id = $1', [f.teamB]);
    assert.equal(del.rowCount, 0);
  });
  await withTenant(f.bob, f.orgB, async (db) => {
    const r = await db.query('select name from teams where id = $1', [f.teamB]);
    assert.equal(r.rows[0]?.name, 'B team');
  });
});

test('with no context at all, every table reads as empty', async () => {
  for (const table of ['orgs', 'users', 'memberships', 'teams', 'audit_events', 'user_credentials', 'sessions', 'skills', 'blobs', 'versions', 'version_files', 'version_findings']) {
    const r = await pool.query(`select count(*)::int as n from ${table}`);
    assert.equal(r.rows[0].n, 0, table);
  }
});

test('a user with no org entered sees only their own profile and org list', async () => {
  await withUser(f.alice, async (db) => {
    assert.deepEqual((await db.query('select slug from orgs')).rows.map((r) => r.slug), ['org-a']);
    assert.deepEqual((await db.query('select email from users')).rows.map((r) => r.email), ['alice@a.test']);
    assert.equal((await db.query('select 1 from teams')).rowCount, 0);
  });
});

test('a person in two orgs sees only the org they have entered', async () => {
  await withSystem((db) => db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'viewer')", [f.orgB, f.alice]));
  await withTenant(f.alice, f.orgA, async (db) => {
    assert.deepEqual((await db.query('select org_id from memberships')).rows.map((r) => r.org_id), [f.orgA]);
    assert.deepEqual((await db.query('select slug from orgs')).rows.map((r) => r.slug), ['org-a']);
    assert.deepEqual((await db.query('select name from teams')).rows.map((r) => r.name), ['A team']);
  });
  await withTenant(f.alice, f.orgB, async (db, role) => {
    assert.equal(role, 'viewer');
    assert.deepEqual((await db.query('select name from teams')).rows.map((r) => r.name), ['B team']);
    assert.equal((await db.query('select 1 from memberships')).rowCount, 2); // Alice and Bob, org B only
  });
  await withUser(f.alice, async (db) => {
    assert.deepEqual((await db.query('select slug from orgs order by slug')).rows.map((r) => r.slug), ['org-a', 'org-b']);
  });
  await withSystem((db) => db.query('delete from memberships where org_id = $1 and user_id = $2', [f.orgB, f.alice]));
});

test('system mode does not open tenant tables', async () => {
  await withSystem(async (db) => {
    assert.equal((await db.query('select 1 from teams')).rowCount, 0);
    assert.equal((await db.query('select 1 from audit_events')).rowCount, 0);
  });
});

test('the audit log is append-only', async () => {
  await assert.rejects(
    withTenant(f.alice, f.orgA, (db) => db.query("update audit_events set action = 'rewritten'")),
    /append-only/,
  );
  await assert.rejects(
    withTenant(f.alice, f.orgA, (db) => db.query('delete from audit_events')),
    /append-only/,
  );
  await assert.rejects(pool.query('truncate audit_events'), /append-only/);
});

test('context does not leak between transactions on a pooled connection', async () => {
  await withTenant(f.alice, f.orgA, async () => {});
  for (let i = 0; i < 20; i++) {
    const r = await pool.query('select count(*)::int as n from teams');
    assert.equal(r.rows[0].n, 0);
  }
});
