// The live database was seeded with a placeholder admin before sign-in existed.
// Setup must take that account over rather than create a second org.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { freshDatabase } from './helpers.js';

const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { withSystem, withTenant, audit } = await import('../src/server/db.js');
const app = createApp();
after(() => pool.end());

test('setup claims the placeholder admin and keeps its org, team and history', async () => {
  const { orgId, userId } = await withSystem(async (db) => {
    const org = (await db.query<{ id: string }>("insert into orgs (name, slug) values ('Test Org', 'test-org') returning id")).rows[0]!.id;
    const user = (await db.query<{ id: string }>("insert into users (email, display_name) values ('test.admin@end2end.test', 'Test Admin') returning id")).rows[0]!.id;
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [org, user]);
    return { orgId: org, userId: user };
  });
  await withTenant(userId, orgId, async (db) => {
    await db.query("insert into teams (org_id, name) values ($1, 'Automation')", [orgId]);
    await audit(db, { orgId, actorUserId: null, action: 'org.created', source: 'system' });
  });

  const res = await app.request('/api/auth/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orgName: 'Real Org', name: 'Real Admin', email: 'real@admin.test', password: randomBytes(12).toString('base64url') }),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.get('set-cookie')!.split(';')[0]!;

  const me = await (await app.request('/api/me', { headers: { cookie } })).json();
  assert.equal(me.user.id, userId);
  assert.equal(me.user.email, 'real@admin.test');
  assert.equal(me.user.display_name, 'Real Admin');
  assert.equal(me.org.id, orgId);
  assert.equal(me.org.name, 'Real Org');

  await withSystem(async (db) => {
    assert.equal((await db.query('select 1 from orgs')).rowCount, 1);
    assert.equal((await db.query('select 1 from users')).rowCount, 1);
  });
  const teams = await (await app.request('/api/teams', { headers: { cookie } })).json();
  assert.deepEqual(teams.teams.map((t: { name: string }) => t.name), ['Automation']);
});
