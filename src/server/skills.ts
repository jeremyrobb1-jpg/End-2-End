// Storing, reviewing and retrieving skills. Every function here runs inside
// withTenant, so row-level security already limits it to one org.
import { createHash } from 'node:crypto';
import { structuredPatch } from 'diff';
import { ImportError, MAX_ARCHIVE_BYTES, MAX_FILES, type SkillFile, type SkillMeta, normalizePath, readSkillMeta, writeArchive } from './archive.js';
import { type Db, type Role, audit } from './db.js';
import { type Finding, scanFiles } from './scan.js';

export class InputError extends Error {}
/** The request is understood but not allowed for this person or in this state. */
export class RefusedError extends Error {}

interface Ctx {
  orgId: string;
  userId: string;
  source: 'web' | 'mcp' | 'api';
  via?: string; // which assistant, when the source is mcp
}

interface ManifestEntry {
  path: string;
  sha256: string;
  size: number;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function manifestOf(db: Db, versionId: string): Promise<ManifestEntry[]> {
  return (await db.query<ManifestEntry>('select path, sha256, size from version_files where version_id = $1 order by path', [versionId])).rows;
}

const sameManifest = (a: ManifestEntry[], b: ManifestEntry[]) =>
  a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.sha256 === b[i]!.sha256);

/** Every new version starts pending. Only reviewVersion can make one live. */
async function createVersion(
  db: Db,
  ctx: Ctx,
  skillId: string,
  manifest: ManifestEntry[],
  message: string,
  rollbackOf: number | null,
): Promise<{ id: string; number: number }> {
  const last = await db.query<{ number: number }>('select coalesce(max(number), 0) as number from versions where skill_id = $1', [skillId]);
  const number = last.rows[0]!.number + 1;
  const totalBytes = manifest.reduce((n, f) => n + f.size, 0);
  const id = (
    await db.query<{ id: string }>(
      `insert into versions (org_id, skill_id, number, message, author_user_id, file_count, total_bytes, status, rollback_of)
       values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8) returning id`,
      [ctx.orgId, skillId, number, message, ctx.userId, manifest.length, totalBytes, rollbackOf],
    )
  ).rows[0]!.id;
  await db.query(
    `insert into version_files (org_id, version_id, path, sha256, size)
     select $1, $2, t.path, t.sha256, t.size
       from unnest($3::text[], $4::text[], $5::int[]) as t(path, sha256, size)`,
    [ctx.orgId, id, manifest.map((f) => f.path), manifest.map((f) => f.sha256), manifest.map((f) => f.size)],
  );
  await db.query('update skills set updated_at = now() where id = $1', [skillId]);
  return { id, number };
}

// --------------------------------------------------------------- import

export interface ImportResult {
  skillId: string;
  name: string;
  version: number;
  changed: boolean; // false when the upload is identical to the newest live or pending version
  fileCount: number;
  totalBytes: number;
}

export async function importSkill(
  db: Db,
  ctx: Ctx,
  meta: SkillMeta,
  files: SkillFile[],
  acknowledgedFindings: Finding[],
): Promise<ImportResult> {
  const withContent = files.map((f) => ({ path: f.path, sha256: sha256(f.content), size: f.content.byteLength, content: f.content }));
  const manifest: ManifestEntry[] = withContent.map(({ path, sha256, size }) => ({ path, sha256, size }));
  const totalBytes = manifest.reduce((n, f) => n + f.size, 0);

  // Lock the skill row (if any) so two imports cannot claim the same version number.
  const existing = await db.query<{ id: string }>('select id from skills where name = $1 for update', [meta.name]);
  let skillId = existing.rows[0]?.id;
  const isNew = !skillId;

  if (skillId) {
    const newest = await db.query<{ id: string; number: number }>(
      `select id, number from versions
        where skill_id = $1 and status in ('pending', 'approved')
        order by number desc limit 1`,
      [skillId],
    );
    if (newest.rows[0] && sameManifest(await manifestOf(db, newest.rows[0].id), manifest)) {
      return { skillId, name: meta.name, version: newest.rows[0].number, changed: false, fileCount: manifest.length, totalBytes };
    }
  } else {
    skillId = (
      await db.query<{ id: string }>(
        'insert into skills (org_id, name, description, owner_user_id) values ($1, $2, $3, $4) returning id',
        [ctx.orgId, meta.name, meta.description, ctx.userId],
      )
    ).rows[0]!.id;
  }

  const stored = new Set<string>();
  for (const f of withContent) {
    if (stored.has(f.sha256)) continue;
    stored.add(f.sha256);
    await db.query('insert into blobs (org_id, sha256, size, content) values ($1, $2, $3, $4) on conflict do nothing', [
      ctx.orgId,
      f.sha256,
      f.size,
      Buffer.from(f.content),
    ]);
  }

  const version = await createVersion(db, ctx, skillId, manifest, isNew ? 'Imported' : 'New version imported', null);

  for (const f of acknowledgedFindings) {
    await db.query('insert into version_findings (org_id, version_id, path, line, rule, message) values ($1, $2, $3, $4, $5, $6)', [
      ctx.orgId,
      version.id,
      f.path,
      f.line,
      f.rule,
      f.message,
    ]);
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
      version: version.number,
      files: manifest.length,
      ...(acknowledgedFindings.length ? { secret_warnings_accepted: acknowledgedFindings.length } : {}),
    },
  });

  return { skillId, name: meta.name, version: version.number, changed: true, fileCount: manifest.length, totalBytes };
}

// ------------------------------------------------ edits from assistants

export interface EditInput {
  files: { path: string; content: string }[];
  deletePaths: string[];
  message: string;
}

export interface EditResult {
  skillId: string;
  name: string;
  version: number | null; // null when the edit changes nothing
  basedOn: number | null;
  changedPaths: string[];
}

const MAX_EDIT_FILE_BYTES = 1024 * 1024;

/**
 * An assistant's edit: text files to write and paths to remove, applied on top
 * of the published version. The result is always a pending version for a person
 * to review. Possible secrets stop the edit outright; there is no override here.
 */
export async function proposeEdit(db: Db, ctx: Ctx, role: Role, name: string, input: EditInput): Promise<EditResult> {
  if (role === 'viewer') throw new RefusedError('This person has the viewer role, which cannot propose changes.');
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new InputError('Skill names are 1 to 64 lowercase letters, numbers and hyphens.');
  if (input.files.length === 0 && input.deletePaths.length === 0) throw new InputError('Give at least one file to write or one path to delete.');
  const message = input.message.trim().slice(0, 500);
  if (!message) throw new InputError('Give a short message saying what this change does and why.');

  const writes = new Map<string, Uint8Array>();
  for (const f of input.files) {
    let path: string | null;
    try {
      path = normalizePath(f.path);
    } catch (err) {
      throw new InputError((err as Error).message);
    }
    if (!path) throw new InputError(`"${f.path}" is not a file path that can be stored.`);
    const bytes = new TextEncoder().encode(f.content);
    if (bytes.byteLength > MAX_EDIT_FILE_BYTES) throw new InputError(`${path} is larger than 1 MB.`);
    writes.set(path, bytes);
  }

  const skill = (await db.query<{ id: string; published_version: number | null }>('select id, published_version from skills where name = $1 for update', [name]))
    .rows[0];

  let base: ManifestEntry[] = [];
  let basedOn: number | null = null;
  if (skill) {
    const baseVersion = (
      await db.query<{ id: string; number: number }>(
        `select id, number from versions
          where skill_id = $1 and (number = $2 or ($2::int is null and status = 'pending'))
          order by number desc limit 1`,
        [skill.id, skill.published_version],
      )
    ).rows[0];
    if (baseVersion) {
      base = await manifestOf(db, baseVersion.id);
      basedOn = baseVersion.number;
    }
  }

  const next = new Map(base.map((f) => [f.path, f]));
  for (const raw of input.deletePaths) {
    if (raw === 'SKILL.md') throw new InputError('SKILL.md cannot be deleted; every skill needs one.');
    if (!next.delete(raw)) throw new InputError(`There is no file at ${raw} to delete.`);
  }
  const changedPaths: string[] = [...input.deletePaths];
  for (const [path, bytes] of writes) {
    const entry = { path, sha256: sha256(bytes), size: bytes.byteLength };
    if (next.get(path)?.sha256 !== entry.sha256) changedPaths.push(path);
    next.set(path, entry);
  }
  const manifest = [...next.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (manifest.length > MAX_FILES) throw new InputError(`A skill can hold at most ${MAX_FILES} files.`);
  if (manifest.reduce((n, f) => n + f.size, 0) > MAX_ARCHIVE_BYTES) throw new InputError('The skill would be larger than 30 MB.');

  // SKILL.md must stay valid and keep the skill's name.
  let meta: SkillMeta | null = null;
  const skillMd = writes.get('SKILL.md');
  if (skillMd) {
    try {
      meta = readSkillMeta([{ path: 'SKILL.md', content: skillMd }]);
    } catch (err) {
      if (err instanceof ImportError) throw new InputError(err.message);
      throw err;
    }
    if (meta.name !== name) throw new InputError(`The name in SKILL.md is "${meta.name}" but this skill is "${name}". They must match.`);
  } else if (!skill) {
    throw new InputError(`There is no skill named ${name}. To create it, include a SKILL.md with name and description front matter.`);
  }

  if (skill && sameManifest(base, manifest)) {
    return { skillId: skill.id, name, version: null, basedOn, changedPaths: [] };
  }

  const findings = await scanFiles([...writes].map(([path, content]) => ({ path, content })));
  if (findings.length > 0) {
    const where = findings.map((f) => `${f.path}${f.line ? ` line ${f.line}` : ''} (${f.message})`).join('; ');
    throw new RefusedError(`This change was not stored because it appears to contain secrets: ${where}. Remove them and try again.`);
  }

  const skillId =
    skill?.id ??
    (
      await db.query<{ id: string }>('insert into skills (org_id, name, description, owner_user_id) values ($1, $2, $3, $4) returning id', [
        ctx.orgId,
        name,
        meta!.description,
        ctx.userId,
      ])
    ).rows[0]!.id;

  for (const [, bytes] of writes) {
    await db.query('insert into blobs (org_id, sha256, size, content) values ($1, $2, $3, $4) on conflict do nothing', [
      ctx.orgId,
      sha256(bytes),
      bytes.byteLength,
      Buffer.from(bytes),
    ]);
  }
  const version = await createVersion(db, ctx, skillId, manifest, message, null);

  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'version.proposed',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: name, version: version.number, files_changed: changedPaths.length, ...(ctx.via ? { assistant: ctx.via } : {}) },
  });
  return { skillId, name, version: version.number, basedOn, changedPaths };
}

export async function skillIdByName(db: Db, name: string): Promise<string | null> {
  return (await db.query<{ id: string }>('select id from skills where name = $1', [name])).rows[0]?.id ?? null;
}

/** Assistants' reads are recorded; a person browsing in the web app is not. */
export async function recordRead(db: Db, ctx: Ctx, skillId: string, name: string, version: number, path?: string): Promise<void> {
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: path ? 'skill.file_read' : 'skill.read',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: name, version, ...(path ? { path } : {}), ...(ctx.via ? { assistant: ctx.via } : {}) },
  });
}

// --------------------------------------------------------------- review

export async function reviewVersion(
  db: Db,
  ctx: Ctx,
  role: Role,
  skillId: string,
  number: number,
  decision: 'approve' | 'reject',
  noteInput: unknown,
): Promise<boolean> {
  const note = typeof noteInput === 'string' ? noteInput.trim() : '';
  if (note.length > 2000) throw new InputError('Keep the note under 2,000 characters.');
  if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only admins and maintainers can review a version.');

  const skill = (await db.query<{ name: string }>('select name from skills where id = $1 for update', [skillId])).rows[0];
  if (!skill) return false;
  const version = (
    await db.query<{ id: string; status: string; author_user_id: string | null }>(
      'select id, status, author_user_id from versions where skill_id = $1 and number = $2',
      [skillId, number],
    )
  ).rows[0];
  if (!version) return false;
  if (version.status !== 'pending') throw new RefusedError('This version has already been reviewed.');

  if (decision === 'approve') {
    const org = (await db.query<{ require_second_approver: boolean }>('select require_second_approver from orgs where id = $1', [ctx.orgId])).rows[0]!;
    if (org.require_second_approver && version.author_user_id === ctx.userId) {
      throw new RefusedError('You proposed this version, so someone else must approve it.');
    }
    const description = await descriptionOf(db, version.id);
    await db.query("update versions set status = 'approved', reviewed_by = $2, reviewed_at = now(), review_note = $3 where id = $1", [
      version.id,
      ctx.userId,
      note,
    ]);
    // Older proposals are overtaken by this one.
    await db.query("update versions set status = 'superseded' where skill_id = $1 and status = 'pending' and number < $2", [skillId, number]);
    await db.query('update skills set published_version = $2, description = coalesce($3, description), updated_at = now() where id = $1', [
      skillId,
      number,
      description,
    ]);
  } else {
    if (!note) throw new InputError('Say why you are rejecting this version.');
    await db.query("update versions set status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3 where id = $1", [
      version.id,
      ctx.userId,
      note,
    ]);
    await db.query('update skills set updated_at = now() where id = $1', [skillId]);
  }

  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: decision === 'approve' ? 'version.approved' : 'version.rejected',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: skill.name, version: number, ...(note ? { note } : {}) },
  });
  return true;
}

/** The description that goes live comes from the approved version's own SKILL.md. */
async function descriptionOf(db: Db, versionId: string): Promise<string | null> {
  const r = await db.query<{ content: Buffer }>(
    `select b.content from version_files f join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where f.version_id = $1 and f.path = 'SKILL.md'`,
    [versionId],
  );
  if (!r.rows[0]) return null;
  const text = r.rows[0].content.toString('utf8');
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const line = m?.[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim();
  if (!line || /^[>|]/.test(line)) return null; // block scalars keep the stored description
  return line.replace(/^(['"])(.*)\1$/, '$2').slice(0, 1024);
}

/** Propose going back: a new pending version with exactly the files of an earlier approved one. */
export async function proposeRollback(db: Db, ctx: Ctx, role: Role, skillId: string, toNumber: number): Promise<number | null> {
  if (role === 'viewer') throw new RefusedError('Your role cannot propose changes.');
  const skill = (
    await db.query<{ name: string; published_version: number | null }>('select name, published_version from skills where id = $1 for update', [skillId])
  ).rows[0];
  if (!skill) return null;
  const target = (await db.query<{ id: string; status: string }>('select id, status from versions where skill_id = $1 and number = $2', [skillId, toNumber]))
    .rows[0];
  if (!target) return null;
  if (target.status !== 'approved') throw new RefusedError('You can only roll back to a version that was approved.');
  if (skill.published_version === toNumber) throw new RefusedError('That version is already the published one.');
  const open = await db.query("select 1 from versions where skill_id = $1 and status = 'pending' and rollback_of = $2", [skillId, toNumber]);
  if (open.rowCount) throw new RefusedError('A rollback to that version is already awaiting review.');

  const version = await createVersion(db, ctx, skillId, await manifestOf(db, target.id), `Roll back to version ${toNumber}`, toNumber);
  await audit(db, {
    orgId: ctx.orgId,
    actorUserId: ctx.userId,
    action: 'version.rollback_proposed',
    targetType: 'skill',
    targetId: skillId,
    source: ctx.source,
    detail: { skill: skill.name, version: version.number, back_to: toNumber },
  });
  return version.number;
}

export async function listReviews(db: Db) {
  return (
    await db.query(
      `select s.id as skill_id, s.name, s.published_version, v.number, v.message, v.created_at, v.file_count,
              v.author_user_id, u.display_name as author
         from versions v
         join skills s on s.id = v.skill_id
         left join users u on u.id = v.author_user_id
        where v.status = 'pending'
        order by v.created_at`,
    )
  ).rows;
}

// ----------------------------------------------------------------- diff

const MAX_DIFF_BYTES = 400 * 1024;

export interface FileDiff {
  path: string;
  change: 'added' | 'removed' | 'changed';
  note: string | null; // why there is no line-by-line view
  hunks: { oldStart: number; newStart: number; lines: string[] }[];
}

async function versionId(db: Db, skillId: string, number: number): Promise<string | null> {
  return (await db.query<{ id: string }>('select id from versions where skill_id = $1 and number = $2', [skillId, number])).rows[0]?.id ?? null;
}

function asText(bytes: Buffer | undefined): string | null {
  if (!bytes) return '';
  if (bytes.byteLength > MAX_DIFF_BYTES || bytes.subarray(0, 8000).includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** What changed going from one version to another. `from` of 0 means "from nothing". */
export async function diffVersions(db: Db, skillId: string, from: number, to: number) {
  const toId = await versionId(db, skillId, to);
  const fromId = from === 0 ? null : await versionId(db, skillId, from);
  if (!toId || (from !== 0 && !fromId)) return null;

  const before = new Map((fromId ? await manifestOf(db, fromId) : []).map((f) => [f.path, f]));
  const after = new Map((await manifestOf(db, toId)).map((f) => [f.path, f]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();

  const files: FileDiff[] = [];
  let unchanged = 0;
  for (const path of paths) {
    const a = before.get(path);
    const b = after.get(path);
    if (a && b && a.sha256 === b.sha256) {
      unchanged += 1;
      continue;
    }
    const hashes = [a?.sha256, b?.sha256].filter((h): h is string => Boolean(h));
    const blobs = new Map(
      (await db.query<{ sha256: string; content: Buffer }>('select sha256, content from blobs where sha256 = any($1)', [hashes])).rows.map((r) => [
        r.sha256,
        r.content,
      ]),
    );
    const oldText = asText(a ? blobs.get(a.sha256) : undefined);
    const newText = asText(b ? blobs.get(b.sha256) : undefined);
    const change = !a ? 'added' : !b ? 'removed' : 'changed';
    if (oldText === null || newText === null) {
      files.push({ path, change, note: 'Binary or too large to compare line by line.', hunks: [] });
      continue;
    }
    const patch = structuredPatch(path, path, oldText, newText, '', '', { context: 3 });
    files.push({
      path,
      change,
      note: null,
      hunks: patch.hunks.map((h) => ({ oldStart: h.oldStart, newStart: h.newStart, lines: h.lines })),
    });
  }
  return { from, to, files, unchanged };
}

// ------------------------------------------------------------- reading

export interface ExportResult {
  name: string;
  version: number;
  archive: Uint8Array;
}

/** With no version given, exports the published one: only reviewed content leaves by default. */
export async function exportSkill(db: Db, ctx: Ctx, skillId: string, versionNumber?: number): Promise<ExportResult | null> {
  const v = await db.query<{ id: string; number: number; name: string }>(
    `select v.id, v.number, s.name
       from versions v join skills s on s.id = v.skill_id
      where s.id = $1 and v.number = coalesce($2::int, s.published_version)`,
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
    `select s.id, s.name, s.description, s.status, s.tags, s.updated_at, s.published_version,
            u.display_name as owner, s.team_id, t.name as team,
            s.run_access, app.can_run(s.id, app.user_id()) as can_run,
            coalesce((select array_agg(gt.name order by gt.name) from skill_run_grants g join teams gt on gt.id = g.team_id where g.skill_id = s.id), '{}') as run_teams,
            (select count(*)::int from skill_run_grants g where g.skill_id = s.id and g.user_id is not null) as run_people,
            (select count(*)::int from versions p where p.skill_id = s.id and p.status = 'pending') as pending,
            (select count(*)::int from version_findings f join versions pv on pv.id = f.version_id
              where pv.skill_id = s.id and pv.number = s.published_version) as warnings
       from skills s
       left join users u on u.id = s.owner_user_id
       left join teams t on t.id = s.team_id
      order by s.name`,
  );
  return r.rows;
}

interface VersionRow {
  id: string;
  number: number;
  message: string;
  created_at: string;
  file_count: number;
  total_bytes: string;
  status: 'pending' | 'approved' | 'rejected' | 'superseded';
  rollback_of: number | null;
  author_user_id: string | null;
  author: string | null;
  reviewer: string | null;
  reviewed_at: string | null;
  review_note: string;
  warnings: number;
}

export async function getSkill(db: Db, skillId: string, versionNumber?: number) {
  const skill = (
    await db.query(
      `select s.id, s.name, s.description, s.status, s.tags, s.created_at, s.updated_at, s.published_version,
              s.owner_user_id, u.display_name as owner, s.team_id, t.name as team, s.run_access
         from skills s
         left join users u on u.id = s.owner_user_id
         left join teams t on t.id = s.team_id
        where s.id = $1`,
      [skillId],
    )
  ).rows[0];
  if (!skill) return null;

  const versions = (
    await db.query<VersionRow>(
      `select v.id, v.number, v.message, v.created_at, v.file_count, v.total_bytes, v.status, v.rollback_of,
              v.author_user_id, u.display_name as author,
              r.display_name as reviewer, v.reviewed_at, v.review_note,
              (select count(*)::int from version_findings f where f.version_id = v.id) as warnings
         from versions v
         left join users u on u.id = v.author_user_id
         left join users r on r.id = v.reviewed_by
        where v.skill_id = $1
        order by v.number desc`,
      [skillId],
    )
  ).rows;

  const wanted = versionNumber ?? (skill.published_version as number | null) ?? versions[0]?.number;
  const shown = versions.find((v) => v.number === wanted);
  if (!shown) return null;

  const files = await manifestOf(db, shown.id);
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

// ------------------------------------------------------------- settings

export interface SkillPatch {
  status?: unknown;
  tags?: unknown;
  ownerUserId?: unknown;
  teamId?: unknown;
}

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
