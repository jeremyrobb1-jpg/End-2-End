// What the health check found for each job.
//
// A runner machine checks, between runs, everything a recurring job depends on,
// and reports here what changed since the job's last good run. A flag does not
// stop the job: it is shown, and recorded when a job goes from healthy to
// flagged or back. Only names of sources and counts arrive here.
import { type Db, audit } from './db.js';
import { InputError } from './skills.js';

const short = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const KINDS = ['data', 'model', 'skill', 'reference', 'delivery'];

export interface StoredFinding {
  kind: string;
  level: 'flag' | 'note';
  text: string;
}

/** Findings as they are kept: a known kind, a level, and one short sentence. */
export function cleanFindings(input: unknown, max = 30): StoredFinding[] {
  return (Array.isArray(input) ? input : [])
    .slice(0, max)
    .map((f) => {
      const o = (f ?? {}) as Record<string, unknown>;
      return { kind: KINDS.includes(String(o.kind)) ? String(o.kind) : 'data', level: o.level === 'flag' ? ('flag' as const) : ('note' as const), text: short(o.text, 400) };
    })
    .filter((f) => f.text);
}

export interface StoredNotice {
  kind: 'teams' | 'email';
  ok: boolean;
  to?: number;
  attached?: number;
}

/** That messages went out: the road, whether it worked, and counts. Anything else in the report is dropped. */
export function cleanNotified(input: unknown): StoredNotice[] {
  const int = (v: unknown, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
  return (Array.isArray(input) ? input : [])
    .slice(0, 10)
    .map((n) => (n ?? {}) as Record<string, unknown>)
    .filter((o) => o.kind === 'teams' || o.kind === 'email')
    .map((o) => {
      const to = int(o.to, 500);
      const attached = int(o.attached, 50);
      return { kind: o.kind as 'teams' | 'email', ok: o.ok === true, ...(to !== undefined ? { to } : {}), ...(attached ? { attached } : {}) };
    });
}

export async function reportCheck(db: Db, ctx: { orgId: string; userId: string; computer: string }, body: Record<string, unknown>) {
  const job = short(body.job, 80);
  if (!job) throw new InputError('A health check report needs the job it is about.');
  const checkedAt = new Date(String(body.checked_at));
  if (Number.isNaN(checkedAt.getTime()) || checkedAt.getTime() > Date.now() + 600_000) throw new InputError('The time in the report is not valid.');
  const findings = cleanFindings(body.findings);
  // The status is worked out here from the findings, not taken on trust.
  const status = findings.some((f) => f.level === 'flag') ? 'flagged' : 'ok';
  const computer = short(body.computer, 80) || ctx.computer;
  const before = (await db.query<{ status: string; findings: StoredFinding[] }>('select status, findings from job_checks where job_name = $1 and computer = $2 order by checked_at desc limit 1', [job, computer])).rows[0];
  const id = (
    await db.query<{ id: string }>(
      `insert into job_checks (org_id, user_id, computer, job_name, skill_name, status, trigger, compared_with, findings, checked_at, notified)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [ctx.orgId, ctx.userId, computer, job, short(body.skill, 64), status, body.trigger === 'person' ? 'person' : 'schedule', short(body.compared_with, 20) || null, JSON.stringify(findings), checkedAt.toISOString(), JSON.stringify(cleanNotified(body.notified))],
    )
  ).rows[0]!.id;
  // Keep the newest sixty checks of each job on each machine.
  await db.query(
    `delete from job_checks where job_name = $1 and computer = $2 and id not in (select id from job_checks where job_name = $1 and computer = $2 order by checked_at desc limit 60)`,
    [job, computer],
  );
  // The record hears about a change of state, and about new flags on a job already flagged. Not about every quiet check.
  const flags = findings.filter((f) => f.level === 'flag').map((f) => f.text);
  const flagsBefore = (before?.findings ?? []).filter((f) => f.level === 'flag').map((f) => f.text);
  if (status === 'flagged' && (before?.status !== 'flagged' || flags.some((f) => !flagsBefore.includes(f)))) {
    await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'job.check_flagged', targetType: 'job', targetId: job, source: 'runner', detail: { job, computer, to_look_at: flags.length, first: flags[0] } });
  } else if (status === 'ok' && before?.status === 'flagged') {
    await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'job.check_cleared', targetType: 'job', targetId: job, source: 'runner', detail: { job, computer } });
  }
  return { id, status };
}

/** The newest check of every job on every machine, flagged ones first. */
export async function listChecks(db: Db) {
  const r = await db.query(
    `select distinct on (c.job_name, c.computer) c.id, c.job_name, c.skill_name, c.computer, c.status, c.trigger, c.compared_with, c.findings, c.checked_at,
            -- who was told when this job's health last changed, which may be an earlier check than the newest
            coalesce((select n.notified from job_checks n where n.job_name = c.job_name and n.computer = c.computer and n.notified <> '[]'::jsonb order by n.checked_at desc limit 1), '[]'::jsonb) as notified,
            extract(epoch from (now() - c.checked_at))::int as seconds_since_check,
            (select count(*)::int from job_checks h where h.job_name = c.job_name and h.computer = c.computer) as checks_kept,
            (select min(f.checked_at) from job_checks f where f.job_name = c.job_name and f.computer = c.computer and f.status = 'flagged'
               and f.checked_at > coalesce((select max(o.checked_at) from job_checks o where o.job_name = c.job_name and o.computer = c.computer and o.status = 'ok'), '-infinity')) as flagged_since
       from job_checks c
      order by c.job_name, c.computer, c.checked_at desc`,
  );
  return r.rows.sort((a, b) => Number(b.status === 'flagged') - Number(a.status === 'flagged'));
}
