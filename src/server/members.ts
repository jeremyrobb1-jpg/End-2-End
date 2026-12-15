// People and organization settings. Admin-only changes; every one is audited.
import { AuthError, EMAIL, type Session, checkPassword, clean, hashPassword } from './auth.js';
import { type Db, type Role, audit, withSystem, withTenant } from './db.js';
import { InputError, RefusedError } from './skills.js';

const ROLES: Role[] = ['admin', 'maintainer', 'contributor', 'viewer'];

function asRole(value: unknown): Role {
  if (typeof value !== 'string' || !ROLES.includes(value as Role)) throw new InputError('Choose a valid role.');
  return value as Role;
}

function requireAdmin(role: Role) {
  if (role !== 'admin') throw new RefusedError('Only an admin can manage people and organization settings.');
}

async function adminCount(db: Db): Promise<number> {
  return (await db.query<{ n: number }>("select count(*)::int as n from memberships where role = 'admin'")).rows[0]!.n;
}

export interface NewMember {
  name: unknown;
  email: unknown;
  role: unknown;
  password: unknown;
}

/**
 * Adds a person with a starting password the admin gives them directly.
 * A stopgap until Microsoft sign-in, when members arrive through SSO instead.
 */
export async function addMember(session: Session, input: NewMember): Promise<string> {
  let name: string;
  let email: string;
  let password: string;
  try {
    name = clean(input.name, 'a name', 80);
    email = clean(input.email, 'an email address', 200).toLowerCase();
    password = checkPassword(input.password);
  } catch (err) {
    if (err instanceof AuthError) throw new InputError(err.message);
    throw err;
  }
  if (!EMAIL.test(email)) throw new InputError('Enter a valid email address.');
  const role = asRole(input.role);
  const hash = await hashPassword(password);

  await withTenant(session.userId, session.orgId, async (_db, myRole) => requireAdmin(myRole));

  const memberId = await withSystem(async (db) => {
    const existing = (
      await db.query<{ id: string; has_password: boolean }>(
        `select u.id, exists (select 1 from user_credentials c where c.user_id = u.id) as has_password
           from users u where u.email = $1`,
        [email],
      )
    ).rows[0];
    if (existing?.has_password) throw new RefusedError('That email already has an account.');
    const id =
      existing?.id ??
      (await db.query<{ id: string }>('insert into users (email, display_name) values ($1, $2) returning id', [email, name])).rows[0]!.id;
    await db.query('insert into memberships (org_id, user_id, role) values ($1, $2, $3)', [session.orgId, id, role]);
    await db.query('insert into user_credentials (user_id, password_hash) values ($1, $2)', [id, hash]);
    if (existing) {
      // A returning person: refresh the name, acting as them so the ordinary policy applies.
      await db.query("select set_config('app.user_id', $1, true)", [id]);
      await db.query('update users set display_name = $2 where id = $1', [id, name]);
    }
    return id;
  });

  await withTenant(session.userId, session.orgId, (db) =>
    audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'member.added',
      targetType: 'user',
      targetId: memberId,
      source: 'web',
      detail: { name, role },
    }),
  );
  return memberId;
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

export async function removeMember(session: Session, memberId: string): Promise<boolean> {
  if (memberId === session.userId) throw new RefusedError('You cannot remove yourself.');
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
    await db.query('delete from memberships where user_id = $1', [memberId]);
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'member.removed',
      targetType: 'user',
      targetId: memberId,
      source: 'web',
      detail: { name: current.display_name },
    });
    return true;
  });
  if (removed) {
    // Signed out everywhere at once, and the password stops working.
    await withSystem(async (db) => {
      await db.query('delete from sessions where user_id = $1 and org_id = $2', [memberId, session.orgId]);
      await db.query('delete from oauth_grants where user_id = $1 and org_id = $2', [memberId, session.orgId]);
      const left = await db.query('select 1 from memberships where user_id = $1 limit 1', [memberId]);
      if (left.rowCount === 0) await db.query('delete from user_credentials where user_id = $1', [memberId]);
    });
  }
  return removed;
}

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
