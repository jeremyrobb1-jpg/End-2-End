// People, teams and organization settings. Admin-only changes; every one is audited.
import { AuthError, EMAIL, type Session, checkPassword, clean, hashPassword } from './auth.js';
import { type Db, type Role, audit, withSystem, withTenant } from './db.js';
import { InputError, RefusedError } from './skills.js';

const ROLES: Role[] = ['admin', 'maintainer', 'contributor', 'viewer'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function asRole(value: unknown): Role {
  if (typeof value !== 'string' || !ROLES.includes(value as Role)) throw new InputError('Choose a valid role.');
  return value as Role;
}

function asIds(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !UUID.test(v))) throw new InputError(`Choose valid ${label}.`);
  return [...new Set(value as string[])];
}

function requireAdmin(role: Role) {
  if (role !== 'admin') throw new RefusedError('Only an admin can manage people and organization settings.');
}

async function adminCount(db: Db): Promise<number> {
  return (await db.query<{ n: number }>("select count(*)::int as n from memberships where role = 'admin'")).rows[0]!.n;
}

// -------------------------------------------------------------- members

export async function listMembers(db: Db) {
  const r = await db.query(
    `select u.id, u.display_name, u.email, m.role, m.created_at,
            coalesce((select array_agg(tm.team_id) from team_memberships tm where tm.user_id = u.id), '{}') as team_ids,
            (select count(*)::int from skills s where s.owner_user_id = u.id) as owned_skills
       from memberships m join users u on u.id = m.user_id
      order by u.display_name`,
  );
  return r.rows;
}

export interface NewMember {
  name: unknown;
  email: unknown;
  role: unknown;
  password: unknown;
  teamIds?: unknown;
}

/**
 * Adds a person to this organization and to any teams chosen for them, so
 * they have the right skills from their first sign-in.
 *
 * Someone new gets a starting password that they must replace when they first
 * sign in. Someone who already has an end2end account (for example a
 * consultant in another organization) is simply added; their password is
 * untouched and the one given here is ignored.
 */
export async function addMember(session: Session, input: NewMember): Promise<{ id: string; existingAccount: boolean }> {
  let name: string;
  let email: string;
  try {
    name = clean(input.name, 'a name', 80);
    email = clean(input.email, 'an email address', 200).toLowerCase();
  } catch (err) {
    if (err instanceof AuthError) throw new InputError(err.message);
    throw err;
  }
  if (!EMAIL.test(email)) throw new InputError('Enter a valid email address.');
  const role = asRole(input.role);
  const teamIds = asIds(input.teamIds, 'teams');

  await withTenant(session.userId, session.orgId, async (db, myRole) => {
    requireAdmin(myRole);
    if (teamIds.length > 0) {
      const found = await db.query('select 1 from teams where id = any($1)', [teamIds]);
      if (found.rowCount !== teamIds.length) throw new InputError('One of those teams does not exist.');
    }
  });

  const existing = await withSystem(async (db) => {
    const r = await db.query<{ id: string; has_password: boolean; is_member: boolean }>(
      `select u.id,
              exists (select 1 from user_credentials c where c.user_id = u.id) as has_password,
              exists (select 1 from memberships m where m.user_id = u.id and m.org_id = $2) as is_member
         from users u where u.email = $1`,
      [email, session.orgId],
    );
    return r.rows[0];
  });
  if (existing?.is_member) throw new RefusedError('That person is already a member of this organization.');

  let hash: string | null = null;
  if (!existing?.has_password) {
    try {
      hash = await hashPassword(checkPassword(input.password));
    } catch (err) {
      if (err instanceof AuthError) throw new InputError(err.message);
      throw err;
    }
  }

  const memberId = await withSystem(async (db) => {
    const id =
      existing?.id ??
      (await db.query<{ id: string }>('insert into users (email, display_name) values ($1, $2) returning id', [email, name])).rows[0]!.id;
    await db.query('insert into memberships (org_id, user_id, role) values ($1, $2, $3)', [session.orgId, id, role]);
    if (hash) {
      await db.query('insert into user_credentials (user_id, password_hash, must_change) values ($1, $2, true)', [id, hash]);
      if (existing) {
        // A returning person with no password: refresh the name, acting as them so the ordinary policy applies.
        await db.query("select set_config('app.user_id', $1, true)", [id]);
        await db.query('update users set display_name = $2 where id = $1', [id, name]);
      }
    }
    return id;
  });

  await withTenant(session.userId, session.orgId, async (db) => {
    for (const teamId of teamIds) {
      await db.query('insert into team_memberships (org_id, team_id, user_id) values ($1, $2, $3)', [session.orgId, teamId, memberId]);
    }
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'member.added',
      targetType: 'user',
      targetId: memberId,
      source: 'web',
      detail: { name: existing?.has_password ? email : name, role, ...(teamIds.length ? { teams: teamIds.length } : {}) },
    });
  });
  return { id: memberId, existingAccount: Boolean(existing?.has_password) };
}

export async function changeRole(session: Session, memberId: string, roleInput: unknown): Promise<boolean> {
  const role = asRole(roleInput);
  return withTenant(session.userId, session.orgId, async (db, myRole) => {
    requireAdmin(myRole);
    const current = (
      await db.query<{ role: Role; display_name: string }>(
        'select m.role, u.display_name from memberships m join users u on u.id = m.user_id where m.user_id = $1 for update of m',
        [memberId],
      )
    ).rows[0];
    if (!current) return false;
    if (current.role === role) return true;
    if (current.role === 'admin' && (await adminCount(db)) <= 1) {
      throw new RefusedError('This is the only admin. Make someone else an admin first.');
    }
    await db.query('update memberships set role = $2 where user_id = $1', [memberId, role]);
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'member.role_changed',
      targetType: 'user',
      targetId: memberId,
      source: 'web',
      detail: { name: current.display_name, role: `${current.role} to ${role}` },
    });
    return true;
  });
}

/**
 * Removes a person from this organization: their sessions and connected
 * assistants stop at once, they leave every team, and the skills they owned
 * pass to `transferTo` (or are left without an owner).
 */
export async function removeMember(session: Session, memberId: string, transferToInput?: unknown): Promise<boolean> {
  if (memberId === session.userId) throw new RefusedError('You cannot remove yourself.');
  const transferTo = transferToInput === undefined || transferToInput === null || transferToInput === '' ? null : transferToInput;
  if (transferTo !== null && (typeof transferTo !== 'string' || !UUID.test(transferTo))) throw new InputError('Choose a valid new owner.');
  if (transferTo === memberId) throw new InputError('Choose someone other than the person being removed.');

  const removed = await withTenant(session.userId, session.orgId, async (db, myRole) => {
    requireAdmin(myRole);
    const current = (
      await db.query<{ role: Role; display_name: string }>(
        'select m.role, u.display_name from memberships m join users u on u.id = m.user_id where m.user_id = $1 for update of m',
        [memberId],
      )
    ).rows[0];
    if (!current) return false;
    if (current.role === 'admin' && (await adminCount(db)) <= 1) {
      throw new RefusedError('This is the only admin. Make someone else an admin first.');
    }
    let newOwner: string | null = null;
    if (transferTo) {
      const target = await db.query<{ display_name: string }>(
        'select u.display_name from memberships m join users u on u.id = m.user_id where m.user_id = $1',
        [transferTo],
      );
      if (!target.rows[0]) throw new InputError('The new owner must be a member of this organization.');
      newOwner = target.rows[0].display_name;
    }
    const moved = await db.query('update skills set owner_user_id = $2, updated_at = now() where owner_user_id = $1', [memberId, transferTo]);
    await db.query('delete from team_memberships where user_id = $1', [memberId]);
    await db.query('delete from skill_run_grants where user_id = $1', [memberId]);
    await db.query('delete from memberships where user_id = $1', [memberId]);
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'member.removed',
      targetType: 'user',
      targetId: memberId,
      source: 'web',
      detail: {
        name: current.display_name,
        ...(moved.rowCount ? { skills_owned: moved.rowCount, new_owner: newOwner ?? 'none' } : {}),
      },
    });
    return true;
  });
  if (removed) {
    // Signed out everywhere at once; with no organizations left, the password stops working too.
    await withSystem(async (db) => {
      await db.query('delete from sessions where user_id = $1 and org_id = $2', [memberId, session.orgId]);
      await db.query('delete from oauth_grants where user_id = $1 and org_id = $2', [memberId, session.orgId]);
      const left = await db.query('select 1 from memberships where user_id = $1 limit 1', [memberId]);
      if (left.rowCount === 0) await db.query('delete from user_credentials where user_id = $1', [memberId]);
    });
  }
  return removed;
}

// ---------------------------------------------------------------- teams

export async function listTeams(db: Db) {
  const r = await db.query(
    `select t.id, t.name, t.created_at,
            coalesce((select array_agg(tm.user_id) from team_memberships tm where tm.team_id = t.id), '{}') as member_ids,
            (select count(*)::int from skills s where s.team_id = t.id) as skills
       from teams t order by t.name`,
  );
  return r.rows;
}

function teamName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new InputError('Enter a team name.');
  const name = value.trim();
  if (name.length > 60) throw new InputError('Keep the team name under 60 characters.');
  return name;
}

export async function createTeam(session: Session, nameInput: unknown): Promise<string> {
  const name = teamName(nameInput);
  return withTenant(session.userId, session.orgId, async (db, role) => {
    requireAdmin(role);
    const dup = await db.query('select 1 from teams where lower(name) = lower($1)', [name]);
    if (dup.rowCount) throw new RefusedError('A team with that name already exists.');
    const id = (await db.query<{ id: string }>('insert into teams (org_id, name) values ($1, $2) returning id', [session.orgId, name])).rows[0]!.id;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'team.created', targetType: 'team', targetId: id, source: 'web', detail: { name } });
    return id;
  });
}

export interface TeamPatch {
  name?: unknown;
  memberIds?: unknown;
}

export async function updateTeam(session: Session, teamId: string, patch: TeamPatch): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    requireAdmin(role);
    const team = (await db.query<{ name: string }>('select name from teams where id = $1 for update', [teamId])).rows[0];
    if (!team) return false;
    const detail: Record<string, unknown> = { name: team.name };

    if (patch.name !== undefined) {
      const name = teamName(patch.name);
      if (name !== team.name) {
        const dup = await db.query('select 1 from teams where lower(name) = lower($1) and id <> $2', [name, teamId]);
        if (dup.rowCount) throw new RefusedError('A team with that name already exists.');
        await db.query('update teams set name = $2 where id = $1', [teamId, name]);
        detail.renamed_to = name;
      }
    }

    if (patch.memberIds !== undefined) {
      const wanted = asIds(patch.memberIds, 'members');
      const valid = await db.query<{ user_id: string }>('select user_id from memberships where user_id = any($1)', [wanted]);
      if (valid.rowCount !== wanted.length) throw new InputError('Team members must belong to this organization.');
      const before = new Set(
        (await db.query<{ user_id: string }>('select user_id from team_memberships where team_id = $1', [teamId])).rows.map((r) => r.user_id),
      );
      const added = wanted.filter((id) => !before.has(id));
      const removed = [...before].filter((id) => !wanted.includes(id));
      if (removed.length) await db.query('delete from team_memberships where team_id = $1 and user_id = any($2)', [teamId, removed]);
      for (const id of added) {
        await db.query('insert into team_memberships (org_id, team_id, user_id) values ($1, $2, $3)', [session.orgId, teamId, id]);
      }
      if (added.length) detail.members_added = added.length;
      if (removed.length) detail.members_removed = removed.length;
    }

    if (Object.keys(detail).length > 1) {
      await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'team.changed', targetType: 'team', targetId: teamId, source: 'web', detail });
    }
    return true;
  });
}

export async function deleteTeam(session: Session, teamId: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    requireAdmin(role);
    const gone = await db.query<{ name: string }>('delete from teams where id = $1 returning name', [teamId]);
    if (!gone.rows[0]) return false;
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'team.deleted',
      targetType: 'team',
      targetId: teamId,
      source: 'web',
      detail: { name: gone.rows[0].name },
    });
    return true;
  });
}

// ------------------------------------------------------------- settings

export async function getOrgSettings(db: Db, orgId: string) {
  const r = await db.query<{ require_second_approver: boolean }>('select require_second_approver from orgs where id = $1', [orgId]);
  return { requireSecondApprover: r.rows[0]!.require_second_approver };
}

export async function setRequireSecondApprover(session: Session, value: unknown): Promise<void> {
  if (typeof value !== 'boolean') throw new InputError('Choose on or off.');
  await withTenant(session.userId, session.orgId, async (db, myRole) => {
    requireAdmin(myRole);
    const before = (await getOrgSettings(db, session.orgId)).requireSecondApprover;
    if (before === value) return;
    await db.query('update orgs set require_second_approver = $2 where id = $1', [session.orgId, value]);
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'org.review_rule_changed',
      targetType: 'org',
      targetId: session.orgId,
      source: 'web',
      detail: { second_approver_required: value },
    });
  });
}
