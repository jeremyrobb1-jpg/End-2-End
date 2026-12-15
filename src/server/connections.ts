// Connections: outside systems a skill expects the assistant to be hooked up
// to (an ERP, a planning tool, a data warehouse). Described once per org and
// attached to the skills that need them, so nobody has to guess what to
// connect before a skill will work.
import type { Session } from './auth.js';
import { type Db, audit, withTenant } from './db.js';
import { InputError, RefusedError } from './skills.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function text(value: unknown, label: string, max: number, required: boolean): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (required && !v) throw new InputError(`Enter ${label}.`);
  if (v.length > max) throw new InputError(`Keep ${label} under ${max} characters.`);
  return v;
}

function address(value: unknown): string {
  const v = text(value, 'the address', 500, false);
  if (v && !/^https:\/\/[^\s]+$/i.test(v)) throw new InputError('The address must start with https://');
  return v;
}

const canManage = (role: string) => role === 'admin' || role === 'maintainer';

export async function listConnectionsCatalog(db: Db) {
  const r = await db.query(
    `select c.id, c.name, c.address, c.notes,
            (select count(*)::int from skill_connections sc where sc.connection_id = c.id) as skills
       from connections c order by c.name`,
  );
  return r.rows;
}

export async function connectionsForSkill(db: Db, skillId: string) {
  const r = await db.query<{ id: string; name: string; address: string; notes: string }>(
    `select c.id, c.name, c.address, c.notes
       from skill_connections sc join connections c on c.id = sc.connection_id
      where sc.skill_id = $1 order by c.name`,
    [skillId],
  );
  return r.rows;
}

export interface ConnectionInput {
  name?: unknown;
  address?: unknown;
  notes?: unknown;
}

export async function createConnection(session: Session, input: ConnectionInput): Promise<string> {
  const name = text(input.name, 'a name', 60, true);
  const addr = address(input.address);
  const notes = text(input.notes, 'the notes', 1000, false);
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only admins and maintainers can manage connections.');
    const dup = await db.query('select 1 from connections where lower(name) = lower($1)', [name]);
    if (dup.rowCount) throw new RefusedError('A connection with that name already exists.');
    const id = (
      await db.query<{ id: string }>('insert into connections (org_id, name, address, notes) values ($1, $2, $3, $4) returning id', [
        session.orgId,
        name,
        addr,
        notes,
      ])
    ).rows[0]!.id;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'connection.created', targetType: 'connection', targetId: id, source: 'web', detail: { name } });
    return id;
  });
}

export async function updateConnection(session: Session, id: string, input: ConnectionInput): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only admins and maintainers can manage connections.');
    const current = (await db.query<{ name: string; address: string; notes: string }>('select name, address, notes from connections where id = $1 for update', [id]))
      .rows[0];
    if (!current) return false;
    const name = input.name === undefined ? current.name : text(input.name, 'a name', 60, true);
    const addr = input.address === undefined ? current.address : address(input.address);
    const notes = input.notes === undefined ? current.notes : text(input.notes, 'the notes', 1000, false);
    if (name.toLowerCase() !== current.name.toLowerCase()) {
      const dup = await db.query('select 1 from connections where lower(name) = lower($1) and id <> $2', [name, id]);
      if (dup.rowCount) throw new RefusedError('A connection with that name already exists.');
    }
    if (name === current.name && addr === current.address && notes === current.notes) return true;
    await db.query('update connections set name = $2, address = $3, notes = $4 where id = $1', [id, name, addr, notes]);
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'connection.changed', targetType: 'connection', targetId: id, source: 'web', detail: { name } });
    return true;
  });
}

export async function deleteConnection(session: Session, id: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only admins and maintainers can manage connections.');
    const gone = await db.query<{ name: string }>('delete from connections where id = $1 returning name', [id]);
    if (!gone.rows[0]) return false;
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'connection.deleted',
      targetType: 'connection',
      targetId: id,
      source: 'web',
      detail: { name: gone.rows[0].name },
    });
    return true;
  });
}

/** Replace the set of connections a skill needs. */
export async function setSkillConnections(session: Session, skillId: string, idsInput: unknown): Promise<boolean> {
  if (!Array.isArray(idsInput) || idsInput.some((v) => typeof v !== 'string' || !UUID.test(v))) throw new InputError('Choose valid connections.');
  const ids = [...new Set(idsInput as string[])];
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only admins and maintainers can change what a skill needs.');
    const skill = (await db.query<{ name: string }>('select name from skills where id = $1 for update', [skillId])).rows[0];
    if (!skill) return false;
    const found = await db.query<{ id: string; name: string }>('select id, name from connections where id = any($1) order by name', [ids]);
    if (found.rowCount !== ids.length) throw new InputError('One of those connections does not exist.');
    const before = (await db.query<{ connection_id: string }>('select connection_id from skill_connections where skill_id = $1', [skillId])).rows
      .map((r) => r.connection_id)
      .sort();
    if (before.join() === [...ids].sort().join()) return true;
    await db.query('delete from skill_connections where skill_id = $1', [skillId]);
    for (const id of ids) {
      await db.query('insert into skill_connections (org_id, skill_id, connection_id) values ($1, $2, $3)', [session.orgId, skillId, id]);
    }
    await audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'skill.connections_changed',
      targetType: 'skill',
      targetId: skillId,
      source: 'web',
      detail: { skill: skill.name, needs: found.rows.map((c) => c.name).join(', ') || 'nothing' },
    });
    return true;
  });
}
