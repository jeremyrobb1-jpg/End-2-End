import { audit, withSystem, withTenant } from './db.js';

export interface Session {
  userId: string;
  orgId: string;
}

const DEV_EMAIL = 'test.admin@end2end.test';

/**
 * Until Microsoft sign-in is wired up (the last step before go-live), the app
 * runs as one seeded test admin in one seeded test org. Idempotent.
 */
export async function ensureDevSession(): Promise<Session> {
  const { userId, orgId, created } = await withSystem(async (db) => {
    const existing = await db.query<{ user_id: string; org_id: string }>(
      `select u.id as user_id, m.org_id
         from users u join memberships m on m.user_id = u.id
        where u.email = $1
        order by m.created_at
        limit 1`,
      [DEV_EMAIL],
    );
    if (existing.rows[0]) {
      return { userId: existing.rows[0].user_id, orgId: existing.rows[0].org_id, created: false };
    }
    const org = await db.query<{ id: string }>(
      "insert into orgs (name, slug) values ('Test Org', 'test-org') returning id",
    );
    const user = await db.query<{ id: string }>(
      "insert into users (email, display_name) values ($1, 'Test Admin') returning id",
      [DEV_EMAIL],
    );
    await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [
      org.rows[0]!.id,
      user.rows[0]!.id,
    ]);
    return { userId: user.rows[0]!.id, orgId: org.rows[0]!.id, created: true };
  });

  if (created) {
    await withTenant(userId, orgId, async (db) => {
      await audit(db, { orgId, actorUserId: null, action: 'org.created', targetType: 'org', targetId: orgId, source: 'system' });
      await audit(db, {
        orgId,
        actorUserId: null,
        action: 'member.added',
        targetType: 'user',
        targetId: userId,
        source: 'system',
        detail: { role: 'admin' },
      });
      const team = await db.query<{ id: string }>(
        "insert into teams (org_id, name) values ($1, 'Automation') returning id",
        [orgId],
      );
      await audit(db, {
        orgId,
        actorUserId: userId,
        action: 'team.created',
        targetType: 'team',
        targetId: team.rows[0]!.id,
        source: 'system',
        detail: { name: 'Automation' },
      });
    });
  }
  return { userId, orgId };
}
