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
    `select s.id, s.name, s.description, s.status, s.tags, s.updated_at,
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

// ------------------------------------------------------------ one skill

export async function getSkill(db: Db, skillId: string, versionNumber?: number) {
  const skill = (
    await db.query(
      `select s.id, s.name, s.description, s.status, s.tags, s.created_at, s.updated_at,
              s.owner_user_id, u.display_name as owner, s.team_id, t.name as team
         from skills s
         left join users u on u.id = s.owner_user_id
         left join teams t on t.id = s.team_id
        where s.id = $1`,
      [skillId],
    )
  ).rows[0];
  if (!skill) return null;

  const versions = (
    await db.query<{ id: string; number: number }>(
      `select v.id, v.number, v.message, v.created_at, v.file_count, v.total_bytes,
              u.display_name as author,
              (select count(*)::int from version_findings f where f.version_id = v.id) as warnings
         from versions v left join users u on u.id = v.author_user_id
        where v.skill_id = $1
        order by v.number desc`,
      [skillId],
    )
  ).rows;

  const shown = versionNumber === undefined ? versions[0] : versions.find((v) => v.number === versionNumber);
  if (!shown) return null;

  const files = (await db.query('select path, size, sha256 from version_files where version_id = $1 order by path', [shown.id])).rows;
  const findings = (
    await db.query('select path, line, rule, message from version_findings where version_id = $1 order by path, line', [shown.id])
  ).rows;

  return {
    skill,
    versions: versions.map(({ id: _id, ...rest }) => rest),
    shownVersion: shown.number,
    files,
    findings,
  };
}

const MAX_TEXT_VIEW = 400 * 1024;

export async function getFile(db: Db, skillId: string, versionNumber: number, path: string) {
  const r = await db.query<{ size: number; content: Buffer }>(
    `select f.size, b.content
       from versions v
       join version_files f on f.version_id = v.id
       join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where v.skill_id = $1 and v.number = $2 and f.path = $3`,
    [skillId, versionNumber, path],
  );
  const row = r.rows[0];
  if (!row) return null;

  const bytes = row.content;
  let text: string | null = null;
  if (!bytes.subarray(0, 8000).includes(0)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, MAX_TEXT_VIEW));
    } catch {
      // A multi-byte character cut at the size limit also lands here; retry leniently for long files.
      text = bytes.byteLength > MAX_TEXT_VIEW ? new TextDecoder('utf-8').decode(bytes.subarray(0, MAX_TEXT_VIEW)) : null;
    }
  }
  return { path, size: row.size, binary: text === null, text, truncated: text !== null && bytes.byteLength > MAX_TEXT_VIEW };
}

export class InputError extends Error {}

export interface SkillPatch {
  status?: unknown;
  tags?: unknown;
  ownerUserId?: unknown;
  teamId?: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function cleanTags(input: unknown): string[] {
  if (!Array.isArray(input)) throw new InputError('Tags must be a list.');
  const tags = [...new Set(input.map((t) => (typeof t === 'string' ? t.trim().toLowerCase() : '')))].filter(Boolean);
  if (tags.length > 12) throw new InputError('Use at most 12 tags.');
  for (const t of tags) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(t)) {
      throw new InputError(`Tag "${t.slice(0, 40)}" must be up to 32 lowercase letters, numbers and hyphens.`);
    }
  }
  return tags.sort();
}

/** Change a skill's status, tags, owner or team. Returns false when the skill does not exist. */
export async function updateSkill(db: Db, ctx: Ctx, skillId: string, patch: SkillPatch): Promise<boolean> {
  const current = (
    await db.query<{ name: string; status: string; tags: string[]; owner_user_id: string | null; team_id: string | null }>(
      'select name, status, tags, owner_user_id, team_id from skills where id = $1 for update',
      [skillId],
    )
  ).rows[0];
  if (!current) return false;

  const changes: Record<string, unknown> = {};
  const sets: string[] = [];
  const values: unknown[] = [skillId];
  const set = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };

  if (patch.status !== undefined) {
    if (patch.status !== 'draft' && patch.status !== 'active' && patch.status !== 'deprecated') {
      throw new InputError('Status must be draft, active or deprecated.');
    }
    if (patch.status !== current.status) {
      set('status', patch.status);
      changes.status = `${current.status} to ${patch.status}`;
    }
  }

  if (patch.tags !== undefined) {
    const tags = cleanTags(patch.tags);
    if (tags.join(',') !== [...current.tags].sort().join(',')) {
      set('tags', tags);
      changes.tags = tags.join(' ') || 'none';
    }
  }

  if (patch.ownerUserId !== undefined) {
    const owner = patch.ownerUserId;
    if (owner !== null && (typeof owner !== 'string' || !UUID.test(owner))) throw new InputError('Choose a valid owner.');
    if (owner !== current.owner_user_id) {
      if (owner !== null) {
        // RLS limits memberships to this org, so this also proves the owner belongs to it.
        const member = await db.query<{ display_name: string }>(
          'select u.display_name from memberships m join users u on u.id = m.user_id where m.user_id = $1',
          [owner],
        );
        if (!member.rows[0]) throw new InputError('The owner must be a member of this organization.');
        changes.owner = member.rows[0].display_name;
      } else {
        changes.owner = 'none';
      }
      set('owner_user_id', owner);
    }
  }

  if (patch.teamId !== undefined) {
    const team = patch.teamId;
    if (team !== null && (typeof team !== 'string' || !UUID.test(team))) throw new InputError('Choose a valid team.');
    if (team !== current.team_id) {
      if (team !== null) {
        const found = await db.query<{ name: string }>('select name from teams where id = $1', [team]);
        if (!found.rows[0]) throw new InputError('That team does not exist.');
        changes.team = found.rows[0].name;
      } else {
        changes.team = 'none';
      }
      set('team_id', team);
    }
  }

  if (sets.length === 0) return true;
  await db.query(`update skills set ${sets.join(', ')}, updated_at = now() where id = $1`, values);
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'skill.updated',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: current.name, ...changes },
  });
  return true;
}
