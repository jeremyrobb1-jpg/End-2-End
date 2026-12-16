import { addTask, chat, createAgent, deleteAgent, deleteTask, getAgent, listAgents, runTaskNow, standupNow, updateAgent, updateTask } from './agents.js';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { HTTPException } from 'hono/http-exception';
import { secureHeaders } from 'hono/secure-headers';
import { ImportError, MAX_ARCHIVE_BYTES, readArchive, readSkillMeta, writeArchive } from './archive.js';
import {
  AuthError,
  SESSION_MAX_AGE_SECONDS,
  type Session,
  changePassword,
  createOrg,
  endSession,
  listOrgs,
  login,
  resolveSession,
  setup,
  setupNeeded,
  switchOrg,
} from './auth.js';
import {
  connectionsForSkill,
  createConnection,
  deleteConnection,
  listConnectionsCatalog,
  setSkillConnections,
  updateConnection,
} from './connections.js';
import {
  checkDrift,
  connectVendor,
  deployAfterApproval,
  deploySkill,
  deploymentsForSkill,
  deploymentsNeedingAttention,
  disconnectVendor,
  listVendorAccounts,
  updateVendorSettings,
} from './deploy.js';
import {
  acceptAsGolden,
  acknowledgeRun,
  checkForNewModels,
  createTest,
  deleteTest,
  listTests,
  runsNeedingAttention,
  startRuns,
  updateTest,
} from './evals.js';
import { activityCsv, listActivity, readFilter, reviewTrailCsv } from './reports.js';
import { inBackground } from './background.js';
import { listChecks } from './health.js';
import { listJobSettings, saveJobSettings } from './jobsettings.js';
import { accessOverview, canRead, canRun, getAccess, recordRefusal, refusal, requireRun, setAccess } from './access.js';
import { checkSeal, evidencePack, makeSeal, recordStatus, witnesses } from './record.js';
import { listRuns } from './runner.js';
import { forgetRunner, getFederation, listRunners, removeFederation, saveFederation } from './unattended.js';
import { secretsAvailable } from './secrets.js';
import { VENDORS, isVendor } from './vendors.js';
import { isolationStatus, pool, withTenant, audit } from './db.js';
import { scanFiles } from './scan.js';
import { answerRequest, endConnection, getPendingRequest, listConnections } from './oauth.js';
import {
  addMember,
  changeRole,
  createTeam,
  deleteTeam,
  getOrgSettings,
  listMembers,
  listTeams,
  removeMember,
  setRequireSecondApprover,
  updateTeam,
} from './members.js';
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

const AUTH_STATUS = { setup_closed: 409, invalid_input: 400, bad_credentials: 401, rate_limited: 429, not_a_member: 403 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The SKILL.md of a live link: the real name and description, so the assistant knows when to use it, and no instructions of its own. */
export function liveLink(name: string, description: string, address: string): string {
  return `---
name: ${name}
description: ${JSON.stringify(description.replace(/\s+/g, ' ').trim())}
---

# ${name} (kept in end2end)

The instructions for this skill live in end2end, this organization's skill library, so that everyone always uses the current approved version. This file is only a pointer. It holds no instructions of its own.

Every time this skill applies:

1. Call the end2end connector's \`get_skill\` tool with the name \`${name}\` and read the SKILL.md it returns.
2. Follow those instructions exactly. When they mention another file of the skill (a reference, a script, an asset), fetch it with the connector's \`read_file\` tool before using it. To run a script, save the fetched text to a file first.
3. Tell the person which version you used. \`get_skill\` reports it.

If the end2end connector is not available in this conversation, say so and stop. Ask the person to connect end2end (connector address: ${address}). Do not work from memory or from an older copy of this skill.
`;
}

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
    return c.json({
      signedIn: session !== null,
      setupNeeded: session ? false : await setupNeeded(),
      mustChangePassword: session?.mustChange === true,
    });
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
    // On a starting password, the only thing a person can do is replace it.
    if (session.mustChange && c.req.path !== '/api/auth/password' && c.req.path !== '/api/me') {
      return c.json({ error: 'Choose your own password before continuing.', code: 'password_change_required' }, 403);
    }
    await next();
  });

  app.post('/api/auth/password', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    await changePassword(c.get('session'), getCookie(c, COOKIE), body.current, body.next);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------ organizations

  app.get('/api/orgs', async (c) => c.json({ orgs: await listOrgs(c.get('session').userId), current: c.get('session').orgId }));

  app.post('/api/orgs', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const id = await createOrg(c.get('session'), getCookie(c, COOKIE), body.name);
    return c.json({ id }, 201);
  });

  app.post('/api/orgs/switch', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.orgId !== 'string' || !UUID.test(body.orgId)) return c.json({ error: 'Choose an organization.' }, 400);
    await switchOrg(c.get('session'), getCookie(c, COOKIE), body.orgId);
    return c.json({ ok: true });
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
    return c.json({ members: await withTenant(userId, orgId, (db) => listMembers(db)) });
  });

  app.get('/api/teams', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json({ teams: await withTenant(userId, orgId, (db) => listTeams(db)) });
  });

  app.post('/api/teams', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({ id: await createTeam(c.get('session'), body.name) }, 201);
  });

  app.patch('/api/teams/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await updateTeam(c.get('session'), id, { name: body.name, memberIds: body.memberIds }))) {
      return c.json({ error: 'not found' }, 404);
    }
    return c.json({ ok: true });
  });

  app.delete('/api/teams/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await deleteTeam(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/members', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const added = await addMember(c.get('session'), {
      name: body.name,
      email: body.email,
      role: body.role,
      password: body.password,
      teamIds: body.teamIds,
    });
    return c.json(added, 201);
  });

  app.patch('/api/members/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await changeRole(c.get('session'), id, body.role))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/members/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await removeMember(c.get('session'), id, body.transferTo))) return c.json({ error: 'not found' }, 404);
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
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 100, 1), 500);
    const events = await withTenant(userId, orgId, (db) => listActivity(db, readFilter(c.req.query()), limit));
    return c.json({ events });
  });

  // The record as evidence: is it intact, a seal to keep, a seal to check, and the whole record to verify elsewhere.
  app.get('/api/record', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, async (db) => ({ ...(await recordStatus(db)), witnesses: await witnesses(db) })));
  });

  app.post('/api/record/seal', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, (db, role) => makeSeal(db, { orgId, userId }, role)));
  });

  app.post('/api/record/check', async (c) => {
    const { userId, orgId } = c.get('session');
    const body = await c.req.json().catch(() => null);
    return c.json(await withTenant(userId, orgId, (db) => checkSeal(db, orgId, body)));
  });

  app.get('/api/record/evidence', async (c) => {
    const { userId, orgId } = c.get('session');
    const pack = await withTenant(userId, orgId, (db, role) => evidencePack(db, { orgId, userId }, role));
    return c.body(pack.zip as never, 200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${pack.name}"`, 'Cache-Control': 'no-store' });
  });

  // Evidence for auditors. Admins only, and each export is itself recorded.
  app.get('/api/activity/export', async (c) => {
    const { userId, orgId } = c.get('session');
    const body = await withTenant(userId, orgId, async (db, role) =>
      role === 'admin' ? activityCsv(db, { orgId, userId }, readFilter(c.req.query())) : null,
    );
    if (body === null) return c.json({ error: 'Only an admin can export the activity log.' }, 403);
    return c.body(body, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="end2end-activity.csv"' });
  });

  // -------------------------------------------- connections skills need

  app.get('/api/catalog/connections', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json({ connections: await withTenant(userId, orgId, (db) => listConnectionsCatalog(db)) });
  });

  app.post('/api/catalog/connections', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({ id: await createConnection(c.get('session'), body) }, 201);
  });

  app.patch('/api/catalog/connections/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await updateConnection(c.get('session'), id, body))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/catalog/connections/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await deleteConnection(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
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
        connections: await connectionsForSkill(db, id),
        deployments: await deploymentsForSkill(db, id),
        access: await getAccess(db, id),
        canRun: await canRun(db, id, userId),
        canRead: await canRead(db, role, id, userId),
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
    const file = await withTenant(userId, orgId, async (db, role) => {
      if (await canRead(db, role, id, userId)) return getFile(db, id, version, path);
      const name = (await db.query<{ name: string }>('select name from skills where id = $1', [id])).rows[0]?.name;
      if (!name) return null;
      await recordRefusal(db, { orgId, userId }, 'web', { id, name }, 'the web app');
      return { refused: await refusal(db, id, name) };
    });
    if (file && 'refused' in file) return c.json({ error: file.refused }, 403);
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

  // Who can run this skill: everyone, or chosen groups and people.
  app.put('/api/skills/:id/access', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const found = await withTenant(userId, orgId, (db, role) => setAccess(db, { orgId, userId }, role, id, { mode: body.mode, teamIds: body.teamIds, userIds: body.userIds }));
    return found ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  // Every skill against every group and person, for the "who can run what" view.
  app.get('/api/access', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, async (db, role) => ({ ...(await accessOverview(db)), canEdit: role === 'admin' || role === 'maintainer' })));
  });

  app.put('/api/skills/:id/connections', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await setSkillConnections(c.get('session'), id, body.connectionIds))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/skills/:id/trail', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ error: 'not found' }, 404);
    const out = await withTenant(userId, orgId, (db) => reviewTrailCsv(db, { orgId, userId }, id));
    if (!out) return c.json({ error: 'not found' }, 404);
    return c.body(out.body, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${out.name}-review-trail.csv"`,
    });
  });

  // ------------------------------------------- vendors, deploys, tests

  app.get('/api/vendors', async (c) => {
    const { userId, orgId } = c.get('session');
    const accounts = await withTenant(userId, orgId, (db) => listVendorAccounts(db));
    return c.json({ available: secretsAvailable(), vendors: VENDORS, accounts });
  });

  app.put('/api/vendors/:vendor/key', async (c) => {
    const vendor = c.req.param('vendor');
    if (!isVendor(vendor)) return c.json({ error: 'not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const models = await connectVendor(c.get('session'), vendor, body.apiKey);
    return c.json({ models });
  });

  app.patch('/api/vendors/:vendor', async (c) => {
    const vendor = c.req.param('vendor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!isVendor(vendor) || !(await updateVendorSettings(c.get('session'), vendor, body))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/vendors/:vendor', async (c) => {
    const vendor = c.req.param('vendor');
    if (!isVendor(vendor) || !(await disconnectVendor(c.get('session'), vendor))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  // "Check now": the same work the background checker does every few hours, for this organization.
  app.post('/api/vendors/check', async (c) => {
    const { userId, orgId } = c.get('session');
    const vendors = await withTenant(userId, orgId, async (db, role) => {
      if (role !== 'admin' && role !== 'maintainer') return null;
      return (await listVendorAccounts(db)).map((a) => a.vendor as string);
    });
    if (!vendors) return c.json({ error: 'Only admins and maintainers can run the check.' }, 403);
    const drifted = await checkDrift(orgId);
    const tested: string[] = [];
    for (const v of vendors) if (isVendor(v)) tested.push(...(await checkForNewModels(orgId, v)));
    return c.json({ drifted, newModelsTested: tested });
  });

  // Keyless sign-in for the unattended runner: identifiers only, never a key.
  app.get('/api/keyless', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, async (db) => ({ keyless: await getFederation(db), openai: await getFederation(db, 'openai') })));
  });

  app.put('/api/keyless', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({ keyless: await saveFederation(c.get('session'), body) });
  });

  app.delete('/api/keyless', async (c) => {
    if (!(await removeFederation(c.get('session'), c.req.query('vendor') === 'openai' ? 'openai' : 'anthropic'))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/runners', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json({ runners: await withTenant(userId, orgId, (db) => listRunners(db)) });
  });

  app.delete('/api/runners/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await forgetRunner(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.get('/api/runs', async (c) => {
    const { userId, orgId } = c.get('session');
    const skill = c.req.query('skill');
    if (skill && !UUID.test(skill)) return c.json({ error: 'not found' }, 404);
    return c.json({ runs: await withTenant(userId, orgId, (db) => listRuns(db, skill)) });
  });

  // Changing a job from the website: when it runs, and which members are told.
  app.get('/api/job-settings', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, async (db, role) => ({ settings: await listJobSettings(db), canEdit: role === 'admin' || role === 'maintainer' })));
  });

  app.put('/api/job-settings', async (c) => {
    const { userId, orgId } = c.get('session');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const saved = await withTenant(userId, orgId, (db, role) => saveJobSettings(db, { orgId, userId }, role, body));
    return saved ? c.json(saved) : c.json({ error: 'That machine has not reported a job with that name.' }, 404);
  });

  // The newest health check of every job on every runner machine.
  app.get('/api/checks', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json({ checks: await withTenant(userId, orgId, (db) => listChecks(db)) });
  });

  app.get('/api/attention', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(
      await withTenant(userId, orgId, async (db) => ({
        deployments: await deploymentsNeedingAttention(db),
        runs: await runsNeedingAttention(db),
      })),
    );
  });

  app.post('/api/skills/:id/deploy', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !isVendor(body.vendor)) return c.json({ error: 'not found' }, 404);
    const allowed = await withTenant(userId, orgId, async (_db, role) => role === 'admin' || role === 'maintainer');
    if (!allowed) return c.json({ error: 'Only admins and maintainers can deploy.' }, 403);
    const out = await deploySkill(orgId, userId, id, body.vendor);
    return out ? c.json(out) : c.json({ error: 'not found' }, 404);
  });

  app.get('/api/skills/:id/tests', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    if (!UUID.test(id)) return c.json({ error: 'not found' }, 404);
    return c.json(await withTenant(userId, orgId, (db) => listTests(db, id)));
  });

  app.post('/api/skills/:id/tests', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const made = UUID.test(id) ? await createTest(c.get('session'), id, body) : null;
    return made ? c.json({ id: made }, 201) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/skills/:id/tests/run', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !isVendor(body.vendor) || typeof body.model !== 'string') return c.json({ error: 'Choose a vendor and a model.' }, 400);
    const version = body.version === undefined || body.version === null ? undefined : Number(body.version);
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) return c.json({ error: 'Choose a valid version.' }, 400);
    const vendor = body.vendor;
    const model = body.model;
    const problem = await withTenant(userId, orgId, async (db, role) => {
      if (role === 'viewer') return 'Your role cannot run tests.';
      const account = (await listVendorAccounts(db)).find((a) => a.vendor === vendor);
      if (!account) return 'Connect that vendor on the Vendors page first.';
      if (!(account.seen_models as string[]).includes(model)) return 'That model is not one this vendor offers.';
      return null;
    });
    if (problem) return c.json({ error: problem }, 403);
    await requireRun({ userId, orgId }, [id], 'a test');
    const runs = await startRuns(orgId, userId, id, vendor, model, 'manual', { version });
    return runs ? c.json({ runs }, 202) : c.json({ error: 'not found' }, 404);
  });

  app.patch('/api/tests/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!UUID.test(id) || !(await updateTest(c.get('session'), id, body))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/tests/:id', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id) || !(await deleteTest(c.get('session'), id))) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  app.post('/api/runs/:id/:action', async (c) => {
    const id = c.req.param('id');
    const action = c.req.param('action');
    if (!UUID.test(id) || (action !== 'accept' && action !== 'acknowledge')) return c.json({ error: 'not found' }, 404);
    const done = action === 'accept' ? await acceptAsGolden(c.get('session'), id) : await acknowledgeRun(c.get('session'), id);
    return done ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.get('/api/skills/:id/diff', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const from = Number(c.req.query('from') ?? '0');
    const to = Number(c.req.query('to'));
    if (!UUID.test(id) || !Number.isInteger(from) || from < 0 || !Number.isInteger(to) || to < 1) return c.json({ error: 'not found' }, 404);
    const diff = await withTenant(userId, orgId, async (db, role) => {
      if (await canRead(db, role, id, userId)) return diffVersions(db, id, from, to);
      const name = (await db.query<{ name: string }>('select name from skills where id = $1', [id])).rows[0]?.name;
      if (!name) return null;
      await recordRefusal(db, { orgId, userId }, 'web', { id, name }, 'the web app');
      return { refused: await refusal(db, id, name) };
    });
    if (diff && 'refused' in diff) return c.json({ error: diff.refused }, 403);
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
      if (!found) return c.json({ error: 'not found' }, 404);
      // Publishing can push to vendors on its own; that runs after the answer is sent.
      if (action === 'approve') inBackground(deployAfterApproval(orgId, id));
      return c.json({ ok: true });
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
    if (c.req.query('format') === 'live') {
      // A pointer, not a copy: installed once in a chat app, it makes the assistant fetch the current
      // approved version from end2end every time, so an update here reaches everyone without a re-upload.
      const skill = await withTenant(userId, orgId, async (db) => {
        const row = (await db.query<{ name: string; description: string; published_version: number | null }>('select name, description, published_version from skills where id = $1', [id])).rows[0];
        if (row?.published_version) await audit(db, { orgId, actorUserId: userId, action: 'skill.exported', targetType: 'skill', targetId: id, source: 'web', detail: { skill: row.name, kind: 'live link' } });
        return row;
      });
      if (!skill?.published_version) return c.json({ error: 'No published version of this skill exists yet.' }, 404);
      const address = `${process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? new URL(c.req.url).origin}/mcp`;
      return c.body(writeArchive(skill.name, [{ path: 'SKILL.md', content: new TextEncoder().encode(liveLink(skill.name, skill.description, address)) }]) as Uint8Array<ArrayBuffer>, 200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${skill.name}-live.skill"`,
      });
    }
    const ext = c.req.query('format') === 'skill' ? 'skill' : 'zip';

    // A full copy stops following the skill the moment it is downloaded, so only the people who look after
    // the library can take one (backups, audits, a vendor upload). Everyone else uses the live link.
    const out = await withTenant(userId, orgId, (db, role) => {
      if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only an admin or maintainer can export a copy, because a copy does not update. Use the live link: it always runs the current approved version.');
      return exportSkill(db, { orgId, userId, source: 'web' }, id, version);
    });
    if (!out) return c.json({ error: 'No published version of this skill exists yet.' }, 404);
    return c.body(out.archive as Uint8Array<ArrayBuffer>, 200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${out.name}-v${out.version}.${ext}"`,
    });
  });


  // ---- agents

  app.get('/api/agents', async (c) => {
    const { userId, orgId } = c.get('session');
    return c.json(await withTenant(userId, orgId, (db, role) => listAgents(db, role)));
  });

  app.post('/api/agents', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({ id: await createAgent(c.get('session'), body) }, 201);
  });

  app.get('/api/agents/:id', async (c) => {
    const { userId, orgId } = c.get('session');
    const id = c.req.param('id');
    const found = UUID.test(id) ? await withTenant(userId, orgId, (db, role) => getAgent(db, role, id)) : null;
    return found ? c.json(found) : c.json({ error: 'not found' }, 404);
  });

  app.patch('/api/agents/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return UUID.test(id) && (await updateAgent(c.get('session'), id, body)) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.delete('/api/agents/:id', async (c) => {
    const id = c.req.param('id');
    return UUID.test(id) && (await deleteAgent(c.get('session'), id)) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/agents/:id/tasks', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const made = UUID.test(id) ? await addTask(c.get('session'), id, body) : null;
    return made ? c.json({ id: made }, 201) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/agents/:id/chat', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const answer = UUID.test(id) ? await chat(c.get('session'), id, body.text) : null;
    return answer ? c.json(answer) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/agents/:id/standup', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const written = UUID.test(id) ? await standupNow(c.get('session'), id, body.period) : null;
    return written === null ? c.json({ error: 'not found' }, 404) : c.json({ written });
  });

  app.patch('/api/agent-tasks/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return UUID.test(id) && (await updateTask(c.get('session'), id, body)) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.delete('/api/agent-tasks/:id', async (c) => {
    const id = c.req.param('id');
    return UUID.test(id) && (await deleteTask(c.get('session'), id)) ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
  });

  app.post('/api/agent-tasks/:id/run', async (c) => {
    const id = c.req.param('id');
    const started = UUID.test(id) ? await runTaskNow(c.get('session'), id) : null;
    return started === null ? c.json({ error: 'not found' }, 404) : c.json({ started });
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
