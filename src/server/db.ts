import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not set');
}

export const pool = new pg.Pool({ connectionString, max: 10 });

export type Db = pg.PoolClient;
export type Role = 'admin' | 'maintainer' | 'contributor' | 'viewer';

async function inTransaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Run queries as a user inside one org. Row-level security limits every
 * statement in `fn` to that org. Throws if the user is not a member.
 */
export function withTenant<T>(
  userId: string,
  orgId: string,
  fn: (db: Db, role: Role) => Promise<T>,
): Promise<T> {
  return inTransaction(async (db) => {
    await db.query("select set_config('app.user_id', $1, true)", [userId]);
    const entered = await db.query<{ role: Role }>('select app.enter_org($1) as role', [orgId]);
    return fn(db, entered.rows[0]!.role);
  });
}

/** Run queries as a user with no org entered: own profile and own org list only. */
export function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return inTransaction(async (db) => {
    await db.query("select set_config('app.user_id', $1, true)", [userId]);
    return fn(db);
  });
}

/**
 * Provisioning only: creating an org, a user, or a first membership.
 * Opens orgs, users and memberships and nothing else. Keep callers few.
 */
export function withSystem<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return inTransaction(async (db) => {
    await db.query("select set_config('app.system', 'on', true)");
    return fn(db);
  });
}

/**
 * Background work for one organization, with no person behind it: scheduled
 * drift checks, recording a finished test run. Never reachable from a request.
 */
export function withOrgJob<T>(orgId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  return inTransaction(async (db) => {
    await db.query("select set_config('app.org_id', $1, true)", [orgId]);
    return fn(db);
  });
}

export interface AuditInput {
  orgId: string;
  actorUserId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  source: 'web' | 'mcp' | 'api' | 'system' | 'runner';
  detail?: Record<string, unknown>;
}

/** The single place audit rows are written. Call inside withTenant. */
export async function audit(db: Db, e: AuditInput): Promise<void> {
  await db.query(
    `insert into audit_events (org_id, actor_user_id, action, target_type, target_id, source, detail)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [e.orgId, e.actorUserId, e.action, e.targetType ?? null, e.targetId ?? null, e.source, e.detail ?? {}],
  );
}

export interface IsolationStatus {
  roleIsSafe: boolean;
  unprotectedTables: string[];
}

/**
 * Isolation depends on two facts about the live database: the connecting role
 * cannot bypass RLS, and every table has RLS enabled and forced.
 */
export async function isolationStatus(): Promise<IsolationStatus> {
  const role = await pool.query<{ unsafe: boolean }>(
    'select (rolsuper or rolbypassrls) as unsafe from pg_roles where rolname = current_user',
  );
  const tables = await pool.query<{ relname: string }>(
    `select c.relname
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relkind = 'r'
        and c.relname <> 'schema_migrations'
        and not (c.relrowsecurity and c.relforcerowsecurity)
      order by 1`,
  );
  return {
    roleIsSafe: role.rows[0]?.unsafe === false,
    unprotectedTables: tables.rows.map((r) => r.relname),
  };
}
