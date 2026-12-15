// Storing and retrieving skills. Every function here runs inside withTenant,
// so row-level security already limits it to one org.
import { createHash } from 'node:crypto';
import { type SkillFile, type SkillMeta, writeArchive } from './archive.js';
import { type Db, audit } from './db.js';
import type { Finding } from './scan.js';

export interface ImportResult {
  skillId: string;
  name: string;
  version: number;
  changed: boolean; // false when the upload is identical to the latest version
  fileCount: number;
  totalBytes: number;
}

interface Ctx {
  orgId: string;
  userId: string;
  source: 'web' | 'mcp' | 'api';
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export async function importSkill(
  db: Db,
  ctx: Ctx,
  meta: SkillMeta,
  files: SkillFile[],
  acknowledgedFindings: Finding[],
): Promise<ImportResult> {
  const manifest = files.map((f) => ({ path: f.path, sha256: sha256(f.content), size: f.content.byteLength, content: f.content }));
  const totalBytes = manifest.reduce((n, f) => n + f.size, 0);

  // Lock the skill row (if any) so two imports cannot claim the same version number.
  const existing = await db.query<{ id: string }>('select id from skills where name = $1 for update', [meta.name]);
  let skillId = existing.rows[0]?.id;
  const isNew = !skillId;
  let latest = 0;

  if (skillId) {
    const v = await db.query<{ id: string; number: number }>(
      'select id, number from versions where skill_id = $1 order by number desc limit 1',
      [skillId],
    );
    if (v.rows[0]) {
      latest = v.rows[0].number;
      const prev = await db.query<{ path: string; sha256: string }>(
        'select path, sha256 from version_files where version_id = $1 order by path',
        [v.rows[0].id],
      );
      const same =
        prev.rows.length === manifest.length &&
        prev.rows.every((r, i) => r.path === manifest[i]!.path && r.sha256 === manifest[i]!.sha256);
      if (same) {
        return { skillId, name: meta.name, version: latest, changed: false, fileCount: manifest.length, totalBytes };
      }
    }
    await db.query('update skills set description = $2, updated_at = now() where id = $1', [skillId, meta.description]);
  } else {
    skillId = (
      await db.query<{ id: string }>(
        'insert into skills (org_id, name, description, owner_user_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, meta.name, meta.description, ctx.userId],
      )
    ).rows[0]!.id;
  }

  const stored = new Set<string>();
  for (const f of manifest) {
    if (stored.has(f.sha256)) continue;
    stored.add(f.sha256);
    await db.query(
      'insert into blobs (org_id, sha256, size, content) values ($1, $2, $3, $4) on conflict do nothing',
      [ctx.orgId, f.sha256, f.size, Buffer.from(f.content)],
    );
  }

  const number = latest + 1;
  const versionId = (
    await db.query<{ id: string }>(
      `insert into versions (org_id, skill_id, number, message, author_user_id, file_count, total_bytes)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [ctx.orgId, skillId, number, isNew ? 'Imported' : 'New version imported', ctx.userId, manifest.length, totalBytes],
    )
  ).rows[0]!.id;

  await db.query(
    `insert into version_files (org_id, version_id, path, sha256, size)
     select $1, $2, t.path, t.sha256, t.size
       from unnest($3::text[], $4::text[], $5::int[]) as t(path, sha256, size)`,
    [ctx.orgId, versionId, manifest.map((f) => f.path), manifest.map((f) => f.sha256), manifest.map((f) => f.size)],
  );

  for (const f of acknowledgedFindings) {
    await db.query(
      'insert into version_findings (org_id, version_id, path, line, rule, message) values ($1, $2, $3, $4, $5, $6)',
      [ctx.orgId, versionId, f.path, f.line, f.rule, f.message],
    );
  }

  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: isNew ? 'skill.imported' : 'skill.version_created',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: {
      skill: meta.name,
      version: number,
      files: manifest.length,
      ...(acknowledgedFindings.length ? { secret_warnings_accepted: acknowledgedFindings.length } : {}),
    },
  });

  return { skillId, name: meta.name, version: number, changed: true, fileCount: manifest.length, totalBytes };
}

export interface ExportResult {
  name: string;
  version: number;
  archive: Uint8Array;
}

export async function exportSkill(db: Db, ctx: Ctx, skillId: string, versionNumber?: number): Promise<ExportResult | null> {
  const v = await db.query<{ id: string; number: number; name: string }>(
    `select v.id, v.number, s.name
       from versions v join skills s on s.id = v.skill_id
      where s.id = $1 and ($2::int is null or v.number = $2)
      order by v.number desc
      limit 1`,
    [skillId, versionNumber ?? null],
  );
  const version = v.rows[0];
  if (!version) return null;

  const rows = await db.query<{ path: string; content: Buffer }>(
    `select f.path, b.content
       from version_files f join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where f.version_id = $1
      order by f.path`,
    [version.id],
  );
  const files: SkillFile[] = rows.rows.map((r) => ({ path: r.path, content: new Uint8Array(r.content) }));

  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'skill.exported',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: version.name, version: version.number },
  });

  return { name: version.name, version: version.number, archive: writeArchive(version.name, files) };
}

export async function listSkills(db: Db) {
  const r = await db.query(
    `select s.id, s.name, s.description, s.status, s.updated_at,
            u.display_name as owner,
            v.number as version, v.file_count, v.total_bytes,
            (select count(*)::int from version_findings f where f.version_id = v.id) as warnings
       from skills s
       left join users u on u.id = s.owner_user_id
       left join lateral (
         select id, number, file_count, total_bytes from versions where skill_id = s.id order by number desc limit 1
       ) v on true
      order by s.name`,
  );
  return r.rows;
}
