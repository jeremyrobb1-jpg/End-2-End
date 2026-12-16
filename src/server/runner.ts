// What the local runner talks to. The runner is a desktop extension that runs
// approved skills on a person's own computer, against their own data. It signs
// in with the same OAuth flow as an assistant and acts as that person.
//
// The design rule for this file: skills go down, summaries come up, data never
// does. A run report carries counts, names and timings. There is no field a
// runner could put a row of data in.
import { createHash } from 'node:crypto';
import express from 'express';
import { writeArchive } from './archive.js';
import { type Db, audit, withTenant } from './db.js';
import { InputError } from './skills.js';
import { canRun, recordRefusal, refusal } from './access.js';
import { cleanFindings, cleanNotified, reportCheck } from './health.js';
import { settingsForRunner } from './jobsettings.js';
import { witnessSeal } from './record.js';
import { getFederation, heartbeat, isKeylessVendor } from './unattended.js';

const fingerprintOf = (files: { path: string; sha256: string }[]) =>
  createHash('sha256')
    .update(files.map((f) => `${f.path}\0${f.sha256}\n`).join(''))
    .digest('hex');

async function publishedFiles(db: Db, skillId: string, version: number) {
  const r = await db.query<{ path: string; sha256: string; size: number }>(
    `select f.path, f.sha256, f.size from versions v join version_files f on f.version_id = v.id
      where v.skill_id = $1 and v.number = $2 order by f.path`,
    [skillId, version],
  );
  return r.rows;
}

/** Published skills with a fingerprint of each one's exact files, so a runner can tell what it holds is what was approved. */
export async function runnerSkills(db: Db, userId: string) {
  // Only what this person is allowed to run. A skill they lose access to drops off this list, and the runner deletes its copy.
  const skills = await db.query<{ id: string; name: string; description: string; status: string; published_version: number }>(
    `select id, name, description, status, published_version from skills where published_version is not null and app.can_run(id, $1) order by name`,
    [userId],
  );
  const out = [];
  for (const s of skills.rows) {
    const files = await publishedFiles(db, s.id, s.published_version);
    out.push({ name: s.name, description: s.description, status: s.status, version: s.published_version, fingerprint: fingerprintOf(files), files });
  }
  return out;
}

export async function runnerArchive(db: Db, ctx: { orgId: string; userId: string; via: string; computer: string }, name: string) {
  const skill = (await db.query<{ id: string; published_version: number | null }>('select id, published_version from skills where name = $1', [name])).rows[0];
  if (!skill?.published_version) return null;
  if (!(await canRun(db, skill.id, ctx.userId))) {
    await recordRefusal(db, ctx, 'runner', { id: skill.id, name }, ctx.computer ? `runner on ${ctx.computer}` : 'a runner');
    return { refused: await refusal(db, skill.id, name) };
  }
  const rows = await db.query<{ path: string; sha256: string; content: Buffer }>(
    `select f.path, f.sha256, b.content
       from versions v join version_files f on f.version_id = v.id
       join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where v.skill_id = $1 and v.number = $2 order by f.path`,
    [skill.id, skill.published_version],
  );
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'skill.synced',
    targetType: 'skill',
    targetId: skill.id,
    source: 'runner',
    detail: { skill: name, version: skill.published_version, ...(ctx.computer ? { computer: ctx.computer } : {}) },
  });
  return {
    version: skill.published_version,
    fingerprint: fingerprintOf(rows.rows),
    archive: writeArchive(name, rows.rows.map((r) => ({ path: r.path, content: new Uint8Array(r.content) }))),
  };
}

const short = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');

export class ReportError extends Error {}

/** Record that a run happened. Everything is a name, a count or a time; nothing else is accepted. */
export async function reportRun(db: Db, ctx: { orgId: string; userId: string }, body: Record<string, unknown>) {
  const skillName = short(body.skill, 64);
  const jobName = short(body.job, 80);
  const version = Number(body.skill_version);
  const status = body.status;
  const started = new Date(String(body.started_at));
  const duration = Number(body.duration_ms);
  if (!skillName || !jobName) throw new ReportError('A run report needs the job and the skill.');
  if (!Number.isInteger(version) || version < 1) throw new ReportError('A run report needs the skill version that ran.');
  if (status !== 'succeeded' && status !== 'failed') throw new ReportError('status must be succeeded or failed.');
  if (Number.isNaN(started.getTime()) || !Number.isFinite(duration) || duration < 0 || duration > 86_400_000) throw new ReportError('The times in the report are not valid.');
  const period = short(body.period, 20) || null;
  if (period && !/^\d{4}(-\d{2})?$/.test(period)) throw new ReportError('period must look like 2026-02.');

  const sources = (Array.isArray(body.sources) ? body.sources : []).slice(0, 20).map((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    // A file source has no row count. Only a real number counts; null must not turn into zero.
    const rows = typeof o.rows === 'number' && Number.isInteger(o.rows) && o.rows >= 0 ? o.rows : null;
    return { name: short(o.name, 60), kind: short(o.kind, 20), rows };
  });
  // File names only: the last path segment, so a report cannot carry a folder tree either.
  const outputs = (Array.isArray(body.outputs) ? body.outputs : []).slice(0, 20).map((o) => short(String(o).split(/[\\/]/).pop(), 120)).filter(Boolean);
  const fingerprint = /^[0-9a-f]{64}$/.test(String(body.fingerprint)) ? String(body.fingerprint) : null;
  // How the run was started, and what the model work cost. Counts and names again.
  const trigger = body.trigger === 'schedule' ? 'schedule' : 'person';
  const model = short(body.model, 80) || null;
  const count = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 2_000_000_000 ? v : null);

  // What was different from the job's last good run. Short sentences with counts; the run went ahead regardless.
  const flags = cleanFindings(body.flags, 12);
  // Which try of a scheduled run this was, and when the next one starts if this one failed and another follows.
  const whole = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 20 ? v : 1);
  const attempt = whole(body.attempt);
  const tries = Math.max(attempt, whole(body.tries));
  const retryDate = status === 'failed' && typeof body.retry_at === 'string' ? new Date(body.retry_at) : null;
  const retryAt = retryDate && !Number.isNaN(retryDate.getTime()) && attempt < tries ? retryDate.toISOString() : null;

  const skill = (await db.query<{ id: string }>('select id from skills where name = $1', [skillName])).rows[0];
  let matches = false;
  if (skill && fingerprint) {
    const exists = await db.query('select 1 from versions where skill_id = $1 and number = $2 and status = $3', [skill.id, version, 'approved']);
    matches = Boolean(exists.rowCount) && fingerprintOf(await publishedFiles(db, skill.id, version)) === fingerprint;
  }
  const row = await db.query<{ id: string }>(
    `insert into job_runs (org_id, user_id, skill_id, skill_name, skill_version, fingerprint, matches_published, job_name, period, status,
                           started_at, duration_ms, computer, sources, outputs, error, trigger, model, tokens_in, tokens_out, flags, notified,
                           attempt, tries, retry_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25) returning id`,
    [ctx.orgId, ctx.userId, skill?.id ?? null, skillName, version, fingerprint, matches, jobName, period, status, started.toISOString(), Math.round(duration),
     short(body.computer, 80), JSON.stringify(sources), JSON.stringify(outputs), status === 'failed' ? short(body.error, 500) || 'No reason was given.' : null,
     trigger, model, count(body.tokens_in), count(body.tokens_out), JSON.stringify(flags), JSON.stringify(cleanNotified(body.notified)), attempt, tries, retryAt],
  );
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: status === 'succeeded' ? 'job.run_succeeded' : 'job.run_failed',
    targetType: 'skill',
    targetId: skill?.id,
    source: 'runner',
    detail: { job: jobName, skill: skillName, version, ...(period ? { period } : {}), ...(trigger === 'schedule' ? { started: 'on a schedule' } : {}), ...(matches ? {} : { warning: 'skill files did not match the approved version' }), ...(flags.some((f) => f.level === 'flag') ? { to_look_at: flags.filter((f) => f.level === 'flag').length } : {}),
      ...(tries > 1 ? { try: `${attempt} of ${tries}`, ...(status === 'failed' ? { next: retryAt ? 'will try again' : 'not tried again' } : {}) } : {}) },
  });
  // A run that finished with a skill its person may not run means a copy was used after access was taken away. Say so.
  if (skill && status === 'succeeded' && !(await canRun(db, skill.id, ctx.userId))) {
    await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'skill.ran_without_access', targetType: 'skill', targetId: skill.id, source: 'runner', detail: { job: jobName, skill: skillName, version } });
  }
  return { id: row.rows[0]!.id, matches_published: matches };
}

export async function listRuns(db: Db, skillId?: string) {
  const r = await db.query(
    `select r.id, r.skill_id, r.skill_name, r.skill_version, r.matches_published, r.job_name, r.period, r.status, r.started_at, r.duration_ms,
            r.computer, r.sources, r.outputs, r.error, r.trigger, r.model, r.tokens_in, r.tokens_out, r.flags, r.notified, u.display_name as person,
            r.attempt, r.tries, r.retry_at,
            -- Whether the try that was promised has been reported since: the job's next scheduled run on that machine is the next try for the same period.
            (r.retry_at is not null and (select n.attempt = r.attempt + 1 and n.period is not distinct from r.period
                                           from job_runs n
                                          where n.job_name = r.job_name and n.computer is not distinct from r.computer and n.trigger = 'schedule' and n.started_at > r.started_at
                                          order by n.started_at limit 1) is true) as retried,
            (select published_version from skills s where s.id = r.skill_id) as published_version
       from job_runs r left join users u on u.id = r.user_id
      where ($1::uuid is null or r.skill_id = $1)
      order by r.started_at desc limit 200`,
    [skillId ?? null],
  );
  return r.rows;
}

/** Routes under /runner, all behind the bearer token of a signed-in runner. */
export function runnerRoutes(bearer: express.RequestHandler): express.Router {
  const router = express.Router();
  router.use(bearer);
  const who = (req: express.Request) => ({
    userId: String(req.auth!.extra?.userId),
    orgId: String(req.auth!.extra?.orgId),
    via: String(req.auth!.extra?.clientName ?? 'Local runner'),
    computer: short(req.get('x-runner-computer'), 80),
  });
  const safely = (handler: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler => (req, res) => {
    handler(req, res).catch((err) => {
      if (err instanceof ReportError || err instanceof InputError) return void res.status(400).json({ error: err.message });
      console.error(err);
      res.status(500).json({ error: 'Something went wrong on the server.' });
    });
  };

  router.get('/me', safely(async (req, res) => {
    const ctx = who(req);
    const me = await withTenant(ctx.userId, ctx.orgId, async (db, role) => {
      const r = await db.query<{ display_name: string; org: string }>(
        'select u.display_name, o.name as org from users u, orgs o where u.id = $1 and o.id = $2', [ctx.userId, ctx.orgId]);
      return { name: r.rows[0]?.display_name ?? '', organization: r.rows[0]?.org ?? '', role };
    });
    res.json(me);
  }));

  router.get('/skills', safely(async (req, res) => {
    const ctx = who(req);
    res.json({ skills: await withTenant(ctx.userId, ctx.orgId, (db) => runnerSkills(db, ctx.userId)) });
  }));

  router.get('/skills/:name/archive', safely(async (req, res) => {
    const ctx = who(req);
    const name = String(req.params.name);
    const found = /^[a-z0-9][a-z0-9-]{0,63}$/.test(name) ? await withTenant(ctx.userId, ctx.orgId, (db) => runnerArchive(db, ctx, name)) : null;
    if (!found) return void res.status(404).json({ error: 'There is no published skill with that name.' });
    if ('refused' in found) return void res.status(403).json({ error: found.refused });
    res.set({ 'content-type': 'application/zip', 'x-skill-version': String(found.version), 'x-skill-fingerprint': found.fingerprint, 'cache-control': 'no-store' });
    res.send(Buffer.from(found.archive));
  }));

  router.post('/runs', express.json({ limit: '64kb' }), safely(async (req, res) => {
    const ctx = who(req);
    const body = { ...(req.body ?? {}), computer: (req.body ?? {}).computer ?? ctx.computer };
    res.status(201).json(await withTenant(ctx.userId, ctx.orgId, (db) => reportRun(db, ctx, body)));
  }));

  // The keyless sign-in IDs an admin entered. Identifiers only; there is no key here to hand out.
  router.get('/vendor', safely(async (req, res) => {
    const ctx = who(req);
    const vendor = isKeylessVendor(req.query.vendor) ? req.query.vendor : 'anthropic';
    const f = await withTenant(ctx.userId, ctx.orgId, (db) => getFederation(db, vendor));
    if (!f) return void res.status(404).json({ error: 'Keyless sign-in has not been set up for this organization.' });
    res.json(f);
  }));

  // A fresh seal for the machine to keep, and the fingerprint held here for the event it sealed last time.
  router.post('/record/seal', express.json({ limit: '8kb' }), safely(async (req, res) => {
    const ctx = who(req);
    res.json(await withTenant(ctx.userId, ctx.orgId, (db) => witnessSeal(db, ctx, req.body)));
  }));

  // What the health check found for one job. Names of sources and counts.
  router.post('/checks', express.json({ limit: '64kb' }), safely(async (req, res) => {
    const ctx = who(req);
    res.status(201).json(await withTenant(ctx.userId, ctx.orgId, (db) => reportCheck(db, ctx, (req.body ?? {}) as Record<string, unknown>)));
  }));

  // Changes made on the website for this machine's jobs.
  router.get('/job-settings', safely(async (req, res) => {
    const ctx = who(req);
    res.json({ settings: await withTenant(ctx.userId, ctx.orgId, (db) => settingsForRunner(db, ctx.computer)) });
  }));

  router.post('/heartbeat', express.json({ limit: '64kb' }), safely(async (req, res) => {
    const ctx = who(req);
    res.json(await withTenant(ctx.userId, ctx.orgId, (db) => heartbeat(db, ctx, (req.body ?? {}) as Record<string, unknown>)));
  }));

  // A report that is too large or is not JSON gets a short refusal, not a stack trace.
  router.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err?.status === 413 ? 413 : 400;
    res.status(status).json({ error: status === 413 ? 'A run report is a short summary. This one is too large.' : 'The report could not be read.' });
  });
  return router;
}
