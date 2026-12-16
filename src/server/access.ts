// Who is allowed to run each skill.
//
// One rule, asked at every door a skill can leave by: the connector an
// assistant uses, the live link (which goes through that connector), the local
// and unattended runners, agents, and tests. A skill is open to everyone in the
// organization, or limited to chosen groups and people. Roles do not grant it:
// an admin or maintainer can change the list, and the change is recorded, but
// is not on the list by being an admin.
import { type Db, audit, withTenant } from './db.js';
import { InputError, RefusedError } from './skills.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Source = 'web' | 'mcp' | 'api' | 'system' | 'runner';

export async function canRun(db: Db, skillId: string, userId: string | null): Promise<boolean> {
  if (!userId) return (await db.query(`select 1 from skills where id = $1 and run_access = 'everyone'`, [skillId])).rowCount === 1;
  return (await db.query<{ ok: boolean }>('select app.can_run($1, $2) as ok', [skillId, userId])).rows[0]!.ok;
}

/** Reading a skill's files in the web app: the people who run it, and the people who must review or look after it. */
export async function canRead(db: Db, role: string, skillId: string, userId: string): Promise<boolean> {
  if (role === 'admin' || role === 'maintainer') return true;
  if ((await db.query('select 1 from skills where id = $1 and owner_user_id = $2', [skillId, userId])).rowCount) return true;
  return canRun(db, skillId, userId);
}

export interface Access {
  run_access: 'everyone' | 'restricted';
  teams: { id: string; name: string; members: number }[];
  people: { id: string; name: string; email: string }[];
  /** How many people can run it today, groups and named people counted once each. */
  allowed: number;
  members: number;
}

export async function getAccess(db: Db, skillId: string): Promise<Access | null> {
  const skill = (await db.query<{ run_access: Access['run_access'] }>('select run_access from skills where id = $1', [skillId])).rows[0];
  if (!skill) return null;
  const teams = (
    await db.query<{ id: string; name: string; members: number }>(
      `select t.id, t.name, (select count(*)::int from team_memberships m where m.team_id = t.id) as members
         from skill_run_grants g join teams t on t.id = g.team_id where g.skill_id = $1 order by t.name`,
      [skillId],
    )
  ).rows;
  const people = (
    await db.query<{ id: string; name: string; email: string }>(
      `select u.id, u.display_name as name, u.email from skill_run_grants g join users u on u.id = g.user_id where g.skill_id = $1 order by u.display_name`,
      [skillId],
    )
  ).rows;
  const counts = (
    await db.query<{ members: number; allowed: number }>(
      `select count(*)::int as members, (count(*) filter (where app.can_run($1, m.user_id)))::int as allowed from memberships m`,
      [skillId],
    )
  ).rows[0]!;
  return { run_access: skill.run_access, teams, people, ...counts };
}

/** "Everyone", or the groups and people by name, for messages and the record. */
export function describeAccess(a: Access): string {
  if (a.run_access === 'everyone') return 'Everyone';
  const names = [...a.teams.map((t) => `${t.name} (group)`), ...a.people.map((p) => p.name)];
  return names.length ? names.join(', ') : 'Nobody';
}

export interface AccessInput {
  mode?: unknown;
  teamIds?: unknown;
  userIds?: unknown;
}

/** Set who can run a skill. Admins and maintainers only. Returns false when the skill does not exist. */
export async function setAccess(db: Db, ctx: { orgId: string; userId: string }, role: string, skillId: string, input: AccessInput): Promise<boolean> {
  if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only an admin or maintainer can change who can run a skill.');
  const skill = (await db.query<{ name: string }>('select name from skills where id = $1 for update', [skillId])).rows[0];
  if (!skill) return false;
  if (input.mode !== 'everyone' && input.mode !== 'restricted') throw new InputError('Choose everyone, or chosen groups and people.');
  const ids = (v: unknown, what: string) => {
    if (v === undefined) return [] as string[];
    if (!Array.isArray(v) || v.length > 200 || v.some((i) => typeof i !== 'string' || !UUID.test(i))) throw new InputError(`That list of ${what} is not valid.`);
    return [...new Set(v as string[])];
  };
  const teamIds = input.mode === 'restricted' ? ids(input.teamIds, 'groups') : [];
  const userIds = input.mode === 'restricted' ? ids(input.userIds, 'people') : [];
  if ((await db.query('select 1 from teams where id = any($1::uuid[])', [teamIds])).rowCount !== teamIds.length) throw new InputError('One of those groups no longer exists.');
  if ((await db.query('select 1 from memberships where user_id = any($1::uuid[])', [userIds])).rowCount !== userIds.length) throw new InputError('One of those people is not a member of this organization.');

  const before = describeAccess((await getAccess(db, skillId))!);
  await db.query('update skills set run_access = $2, updated_at = now() where id = $1', [skillId, input.mode]);
  await db.query('delete from skill_run_grants where skill_id = $1', [skillId]);
  for (const t of teamIds) await db.query('insert into skill_run_grants (org_id, skill_id, team_id, granted_by) values ($1, $2, $3, $4)', [ctx.orgId, skillId, t, ctx.userId]);
  for (const u of userIds) await db.query('insert into skill_run_grants (org_id, skill_id, user_id, granted_by) values ($1, $2, $3, $4)', [ctx.orgId, skillId, u, ctx.userId]);
  const after = await getAccess(db, skillId);
  const now = describeAccess(after!);
  if (now !== before) {
    await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'skill.access_changed', targetType: 'skill', targetId: skillId, source: 'web', detail: { skill: skill.name, can_run: now, was: before, people_allowed: after!.allowed } });
  }
  return true;
}

/** The sentence a person or an assistant is told when the answer is no. */
export async function refusal(db: Db, skillId: string, name: string): Promise<string> {
  const a = await getAccess(db, skillId);
  const who = a ? describeAccess(a) : 'chosen people';
  return `You are not allowed to run ${name}. It is limited to: ${who}. An admin or maintainer can add you in end2end.`;
}

/** Write a refusal to the record. Call it in a transaction that will commit, not one about to be thrown away. */
export async function recordRefusal(db: Db, ctx: { orgId: string; userId: string | null }, source: Source, skill: { id: string; name: string }, through: string): Promise<void> {
  await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'skill.run_refused', targetType: 'skill', targetId: skill.id, source, detail: { skill: skill.name, through } });
}

/**
 * For doors that throw to refuse (agents, tests): check in a transaction of its own so the
 * refusal stays on the record, then throw after it has committed.
 */
export async function requireRun(session: { userId: string; orgId: string }, skillIds: string[], through: string, source: Source = 'web'): Promise<void> {
  if (skillIds.length === 0) return;
  const message = await withTenant(session.userId, session.orgId, async (db) => {
    const blocked = (
      await db.query<{ id: string; name: string }>('select id, name from skills where id = any($1::uuid[]) and not app.can_run(id, $2) order by name', [skillIds, session.userId])
    ).rows;
    if (blocked.length === 0) return null;
    for (const s of blocked) await recordRefusal(db, session, source, s, through);
    return blocked.length === 1 ? await refusal(db, blocked[0]!.id, blocked[0]!.name) : `You are not allowed to run ${blocked.map((s) => s.name).join(', ')}. An admin or maintainer can add you in end2end.`;
  });
  if (message) throw new RefusedError(message);
}

/** Everything the "who can run what" view needs, in one read. */
export async function accessOverview(db: Db) {
  const teams = (
    await db.query<{ id: string; name: string; member_ids: string[] }>(
      `select t.id, t.name, coalesce((select array_agg(m.user_id) from team_memberships m where m.team_id = t.id), '{}') as member_ids from teams t order by t.name`,
    )
  ).rows;
  const people = (
    await db.query<{ id: string; name: string; email: string; role: string }>(
      `select u.id, u.display_name as name, u.email, m.role from memberships m join users u on u.id = m.user_id order by u.display_name`,
    )
  ).rows;
  const skills = (
    await db.query<{ id: string; name: string; status: string; run_access: string; published_version: number | null; team_ids: string[]; user_ids: string[]; allowed_ids: string[] }>(
      `select s.id, s.name, s.status, s.run_access, s.published_version,
              coalesce((select array_agg(g.team_id) from skill_run_grants g where g.skill_id = s.id and g.team_id is not null), '{}') as team_ids,
              coalesce((select array_agg(g.user_id) from skill_run_grants g where g.skill_id = s.id and g.user_id is not null), '{}') as user_ids,
              coalesce((select array_agg(m.user_id) from memberships m where app.can_run(s.id, m.user_id)), '{}') as allowed_ids
         from skills s order by s.name`,
    )
  ).rows;
  return { teams, people, skills };
}
