import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { ImportError, MAX_ARCHIVE_BYTES, readArchive, readSkillMeta } from './archive.js';
import { AuthError, SESSION_MAX_AGE_SECONDS, type Session, endSession, login, resolveSession, setup, setupNeeded } from './auth.js';
import { isolationStatus, pool, withTenant } from './db.js';
import { scanFiles } from './scan.js';
import { answerRequest, endConnection, getPendingRequest, listConnections } from './oauth.js';
import { addMember, changeRole, getOrgSettings, removeMember, setRequireSecondApprover } from './members.js';
import {
  InputError,
  RefusedError,
  diffVersions,
  exportSkill,
  getFile,
  getSkill,
  importSkill,
  listReviews,
  listSkills,
  proposeRollback,
  reviewVersion,
  updateSkill,
} from './skills.js';

type Env = { Variables: { session: Session } };

const COOKIE = 'e2e_session';
const secureCookies = process.env.NODE_ENV === 'production';

function startSession(c: Context, token: string) {
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    secure: secureCookies,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
}

function clientIp(c: Context): string {
  return c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
}

const AUTH_STATUS = { setup_closed: 409, invalid_input: 400, bad_credentials: 401, rate_limited: 429 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createApp() {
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

  // Reject state-changing requests that do not come from this site's own pages.
  // The service sits behind a TLS-terminating proxy, so compare hosts rather than full origins.
  app.use(
    '/api/*',
    csrf({
      origin: (origin, c) => {
        try {
          return new URL(origin).host === c.req.header('host');
        } catch {
          return false;
        }
      },
    }),
  );
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });

  // ------------------------------------------------------------- sign-in

  app.get('/api/auth/state', async (c) => {
    const session = await resolveSession(getCookie(c, COOKIE));
    return c.json({ signedIn: session !== null, setupNeeded: session ? false : await setupNeeded() });
  });

  app.post('/api/auth/setup', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    startSession(c, await setup({ orgName: body.orgName, name: body.name, email: body.email, password: body.password }));
    return c.json({ ok: true }, 201);
  });

  app.post('/api/auth/login', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    startSession(c, await login(body.email, body.password, clientIp(c)));
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', async (c) => {
    await endSession(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // Everything below needs a signed-in user.
  app.use('/api/*', async (c, next) => {
    const session = await resolveSession(getCookie(c, COOKIE));
    if (!session) return c.json({ error: 'Sign in to continue.' }, 401);
    c.set('session', session);
    await next();
  });

  app.get('/api/me', async (c) => {
    const { userId, orgId } = c.get('session');
    const data = await withTenant(userId, orgId, async (db, role) => {
      const user = await db.query('select id, email, display_name from users where id = $1', [userId]);
      const org = await db.query('select id, name, slug from orgs where id = $1', [orgId]);
      return { user: user.rows[0], org: org.rows[0], role };
    });
    return c.json(data);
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

  app.post('/api/members', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const id = await addMember(c.get('session'), { name: body.name, email: body.email, role: body.role, password: body.password });
    return c.json({ id }, 201);
  });

  app.patch('/api/members/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await changeRole(c.get('session'), id, body.role))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/members/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await removeMember(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/org', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, (db) => getOrgSettings(db, orgId)));
  });

  app.patch('/api/org', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    await setRequireSecondApprover(c.get('session'), body.requireSecondApprover);
    return c.json({ ok: true });
  });

  // --------------------------------------------------------- assistants

  app.get('/api/connect/:id', async (c) => {
    const pending = await getPendingRequest(c.req.param('id'));
    return pending ? c.json(pending) : c.json({ error: 'This connection request has expired. Start again from the assistant.' }, 404);
  });

  app.post('/api/connect/:id/:answer', async (c) => {
    const answer = c.req.param('answer');
    if (answer !== 'approve' && answer !== 'deny') return c.json({ error: 'not found' }, 404);
    const redirect = await answerRequest(c.get('session'), c.req.param('id'), answer === 'approve');
    return redirect ? c.json({ redirect }) : c.json({ error: 'This connection request has expired. Start again from the assistant.' }, 404);
  });

  app.get('/api/connections', async (c) => c.json({ connections: await listConnections(c.get('session')) }));

  app.delete('/api/connections/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await endConnection(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/reviews', async (c) => {
    const { userId, orgId } = c.get('session');
    const reviews = await withTenant(userId, orgId, (db) => listReviews(db));
    return c.json({ reviews });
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

  // -------------------------------------------------------------- skills

  app.get('/api/skills', async (c) => {
    const { userId, orgId } = c.get('session');
    const skills = await withTenant(userId, orgId, (db) => listSkills(db));
    return c.json({ skills });
  });

  app.post(
    '/api/skills/import',
    bodyLimit({
      maxSize: MAX_ARCHIVE_BYTES + 1024 * 1024,
      onError: (c) => c.json({ error: 'The upload is larger than 30 MB.' }, 413),
    }),
    async (c) => {
      const { userId, orgId } = c.get('session');
      const acknowledged = c.req.query('acknowledge') === '1';
      const bytes = new Uint8Array(await c.req.arrayBuffer());

      const files = readArchive(bytes);
      const meta = readSkillMeta(files);
      const findings = await scanFiles(files);
      if (findings.length > 0 && !acknowledged) {
        return c.json({ error: 'secrets_found', skill: meta.name, findings }, 422);
      }

      const result = await withTenant(userId, orgId, async (db, role) => {
        if (role === 'viewer') return null;
        return importSkill(db, { orgId, userId, source: 'web' }, meta, files, findings);
      });
      if (!result) return c.json({ error: 'Your role cannot import skills.' }, 403);
      return c.json(result, result.changed ? 201 : 200);
    },
  );

  const versionFrom = (raw: string | undefined): number | undefined | 'bad' => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 ? n : 'bad';
  };

  app.get('/api/skills/:id', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const version = versionFrom(c.req.query('version'));
    if (!UUID.test(id) || version === 'bad') return c.json({ error: 'not found' }, 404);
    const detail = await withTenant(userId, orgId, async (db, role) => {
      const d = await getSkill(db, id, version);
      if (!d) return null;
      const settings = await getOrgSettings(db, orgId);
      return {
        ...d,
        canEdit: role === 'admin' || role === 'maintainer',
        canPropose: role !== 'viewer',
        canReview: role === 'admin' || role === 'maintainer',
        requireSecondApprover: settings.requireSecondApprover,
        me: userId,
      };
    });
    return detail ? c.json(detail) : c.json({ error: 'not found' }, 404);
  });

  app.get('/api/skills/:id/file', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const version = versionFrom(c.req.query('version'));
    const path = c.req.query('path');
    if (!UUID.test(id) || typeof version !== 'number' || !path) return c.json({ error: 'not found' }, 404);
    const file = await withTenant(userId, orgId, (db) => getFile(db, id, version, path));
    return file ? c.json(file) : c.json({ error: 'not found' }, 404);
  });

  app.patch('/api/skills/:id', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const outcome = await withTenant(userId, orgId, async (db, role) => {
      if (role !== 'admin' && role !== 'maintainer') return 'forbidden' as const;
      const found = await updateSkill(db, { orgId, userId, source: 'web' }, id, {
        status: body.status,
        tags: body.tags,
        ownerUserId: body.ownerUserId,
        teamId: body.teamId,
      });
      return found ? ('ok' as const) : ('missing' as const);
    });
    if (outcome === 'forbidden') return c.json({ error: 'Only admins and maintainers can change a skill.' }, 403);
    if (outcome === 'missing') return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/skills/:id/diff', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const from = Number(c.req.query('from') ?? '0');
    const to = Number(c.req.query('to'));
    if (!UUID.test(id) || !Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 1) return c.json({ error: 'not found' }, 404);
    const diff = await withTenant(userId, orgId, (db) => diffVersions(db, id, from, to));
    return diff ? c.json(diff) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/skills/:id/versions/:n/:action', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const n = Number(c.req.param('n'));
    const action = c.req.param('action');
    if (!UUID.test(id) || !Number.isInteger(n) || n < 1) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const ctx = { orgId, userId, source: 'web' as const };

    if (action === 'approve' || action === 'reject') {
      const found = await withTenant(userId, orgId, (db, role) => reviewVersion(db, ctx, role, id, n, action, body.note));
      return found ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
    }
    if (action === 'rollback') {
      const version = await withTenant(userId, orgId, (db, role) => proposeRollback(db, ctx, role, id, n));
      return version ? c.json({ version }, 201) : c.json({ error: 'not found' }, 404);
    }
    return c.json({ error: 'not found' }, 404);
  });

  app.get('/api/skills/:id/export', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.json({ error: 'not found' }, 404);
    const versionParam = c.req.query('version');
    const version = versionParam ? Number(versionParam) : undefined;
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) return c.json({ error: 'not found' }, 404);
    const ext = c.req.query('format') === 'skill' ? 'skill' : 'zip';

    const out = await withTenant(userId, orgId, (db) => exportSkill(db, { orgId, userId, source: 'web' }, id, version));
    if (!out) return c.json({ error: 'No published version of this skill exists yet.' }, 404);
    return c.body(out.archive as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${out.name}-v${out.version}.${ext}"`,
    });
  });

  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

  app.onError((err, c) => {
    if (err instanceof AuthError) return c.json({ error: err.message, code: err.code }, AUTH_STATUS[err.code]);
    if (err instanceof ImportError || err instanceof InputError) return c.json({ error: err.message }, 400);
    if (err instanceof RefusedError) return c.json({ error: err.message }, 403);
    if (err instanceof HTTPException) return c.json({ error: 'Request refused.' }, err.status);
    console.error(err);
    return c.json({ error: 'Something went wrong on the server.' }, 500);
  });

  return app;
}
