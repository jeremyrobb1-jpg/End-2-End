// Evidence for auditors: the activity log and a skill's review trail as CSV
// files that open in Excel.
import { createHash } from 'node:crypto';
import { type Db, audit } from './db.js';

/** Quote for CSV, and defuse cells a spreadsheet would run as a formula. */
function cell(value: unknown): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const csv = (rows: unknown[][]) => '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

export interface ActivityFilter {
  from?: string; // YYYY-MM-DD, inclusive
  to?: string; // YYYY-MM-DD, inclusive
  source?: string;
  query?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCES = ['web', 'mcp', 'api', 'system', 'runner'];

export function readFilter(q: Record<string, string | undefined>): ActivityFilter {
  return {
    from: q.from && DAY.test(q.from) ? q.from : undefined,
    to: q.to && DAY.test(q.to) ? q.to : undefined,
    source: q.source && SOURCES.includes(q.source) ? q.source : undefined,
    query: q.q?.trim().slice(0, 100) || undefined,
  };
}

export async function listActivity(db: Db, filter: ActivityFilter, limit: number) {
  const r = await db.query(
    `select e.id, e.seq, e.action, e.target_type, e.target_id, e.source, e.detail, e.created_at,
            u.display_name as actor
       from audit_events e left join users u on u.id = e.actor_user_id
      where ($1::date is null or e.created_at >= ($1::date)::timestamp at time zone 'UTC')
        and ($2::date is null or e.created_at < ($2::date + 1)::timestamp at time zone 'UTC')
        and ($3::text is null or e.source = $3)
        and ($4::text is null or e.action ilike '%' || $4 || '%' or e.detail::text ilike '%' || $4 || '%' or u.display_name ilike '%' || $4 || '%')
      order by e.created_at desc, e.id desc
      limit $5`,
    [filter.from ?? null, filter.to ?? null, filter.source ?? null, filter.query ?? null, limit],
  );
  return r.rows;
}

export async function activityCsv(db: Db, ctx: { orgId: string; userId: string }, filter: ActivityFilter): Promise<string> {
  const rows = await listActivity(db, filter, 50000);
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'audit.exported',
    targetType: 'org',
    targetId: ctx.orgId,
    source: 'web',
    detail: { rows: rows.length, ...(filter.from ? { from: filter.from } : {}), ...(filter.to ? { to: filter.to } : {}) },
  });
  return csv([
    ['Event', 'When (UTC)', 'Who', 'Action', 'Through', 'Target type', 'Target id', 'Detail'],
    ...rows.map((e) => [
      e.seq,
      new Date(e.created_at).toISOString(),
      e.actor ?? 'System',
      e.action,
      e.source,
      e.target_type,
      e.target_id,
      Object.entries(e.detail as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${String(v)}`)
        .join('; '),
    ]),
  ]);
}

/**
 * One row per version of a skill: who proposed it, who decided, and a
 * fingerprint of its exact contents, so an approval can be tied to the files
 * that were approved.
 */
export async function reviewTrailCsv(db: Db, ctx: { orgId: string; userId: string }, skillId: string): Promise<{ name: string; body: string } | null> {
  const skill = (await db.query<{ name: string; published_version: number | null }>('select name, published_version from skills where id = $1', [skillId])).rows[0];
  if (!skill) return null;
  const versions = await db.query(
    `select v.id, v.number, v.status, v.message, v.created_at, v.file_count, v.total_bytes, v.rollback_of,
            a.display_name as author, r.display_name as reviewer, v.reviewed_at, v.review_note,
            (select count(*)::int from version_findings f where f.version_id = v.id) as warnings
       from versions v
       left join users a on a.id = v.author_user_id
       left join users r on r.id = v.reviewed_by
      where v.skill_id = $1 order by v.number`,
    [skillId],
  );
  const rows: unknown[][] = [];
  for (const v of versions.rows) {
    const files = await db.query<{ path: string; sha256: string }>('select path, sha256 from version_files where version_id = $1 order by path', [v.id]);
    const fingerprint = createHash('sha256')
      .update(files.rows.map((f) => `${f.path}\0${f.sha256}\n`).join(''))
      .digest('hex');
    rows.push([
      skill.name,
      v.number,
      v.number === skill.published_version ? 'published' : v.status,
      v.message,
      v.author ?? '',
      new Date(v.created_at).toISOString(),
      v.reviewer ?? '',
      v.reviewed_at ? new Date(v.reviewed_at).toISOString() : '',
      v.review_note,
      v.rollback_of ?? '',
      v.file_count,
      v.total_bytes,
      v.warnings,
      fingerprint,
    ]);
  }
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'audit.exported',
    targetType: 'skill',
    targetId: skillId,
    source: 'web',
    detail: { skill: skill.name, report: 'review trail', rows: rows.length },
  });
  return {
    name: skill.name,
    body: csv([
      [
        'Skill',
        'Version',
        'State',
        'Change note',
        'Proposed by',
        'Proposed at (UTC)',
        'Reviewed by',
        'Reviewed at (UTC)',
        'Review note',
        'Rollback of version',
        'Files',
        'Bytes',
        'Secret warnings accepted',
        'Content fingerprint (SHA-256)',
      ],
      ...rows,
    ]),
  };
}
