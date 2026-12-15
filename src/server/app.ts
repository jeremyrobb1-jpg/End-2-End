import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { isolationStatus, pool, withTenant } from './db.js';
import type { Session } from './seed.js';

type Env = { Variables: { session: Session } };

/**
 * `getSession` is the one seam authentication plugs into. Today it returns
 * the seeded test admin; at go-live it reads the signed-in Microsoft user.
 */
export function createApp(getSession: () => Promise<Session>, authMode: string) {
  const app = new Hono<Env>();

  app.use('*', secureHeaders());

  app.get('/healthz', async (c) => {
    try {
      await pool.query('select 1');
      const iso = await isolationStatus();
      const ok = iso.roleIsSafe && iso.unprotectedTables.length === 0;
      return c.json({ ok, database: 'up', isolation: iso }, ok ? 200 : 503);
    } catch {
      return c.json({ ok: false, database: 'down' }, 503);
    }
  });

  app.use('/api/*', async (c, next) => {
    c.set('session', await getSession());
    c.header('Cache-Control', 'no-store');
    await next();
  });

  app.get('/api/me', async (c) => {
    const { userId, orgId } = c.get('session');
    const data = await withTenant(userId, orgId, async (db, role) => {
      const user = await db.query('select id, email, display_name from users where id = $1', [userId]);
      const org = await db.query('select id, name, slug from orgs where id = $1', [orgId]);
      return { user: user.rows[0], org: org.rows[0], role };
    });
    return c.json({ ...data, authMode });
  });

  app.get('/api/members', async (c) => {
    const { userId, orgId } = c.get('session');
    const rows = await withTenant(userId, orgId, async (db) => {
      const r = await db.query(
        `select u.id, u.display_name, u.email, m.role, m.created_at
           from memberships m join users u on u.id = m.user_id
          order by u.display_name`,
      );
      return r.rows;
    });
    return c.json({ members: rows });
  });

  app.get('/api/teams', async (c) => {
    const { userId, orgId } = c.get('session');
    const rows = await withTenant(userId, orgId, async (db) => {
      const r = await db.query('select id, name, created_at from teams order by name');
      return r.rows;
    });
    return c.json({ teams: rows });
  });

  app.get('/api/activity', async (c) => {
    const { userId, orgId } = c.get('session');
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 200);
    const rows = await withTenant(userId, orgId, async (db) => {
      const r = await db.query(
        `select e.id, e.action, e.target_type, e.target_id, e.source, e.detail, e.created_at,
                u.display_name as actor
           from audit_events e left join users u on u.id = e.actor_user_id
          order by e.created_at desc, e.id desc
          limit $1`,
        [limit],
      );
      return r.rows;
    });
    return c.json({ events: rows });
  });

  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  app.onError((err, c) => {
    console.error(err);
    return c.json({ error: 'internal error' }, 500);
  });

  return app;
}
