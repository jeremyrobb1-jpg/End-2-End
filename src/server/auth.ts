// Password sign-in for the master admin. Replaced by Microsoft SSO before go-live;
// the session shape ({ userId, orgId }) stays the same when that happens.
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { audit, withSystem, withTenant } from './db.js';

export interface Session {
  userId: string;
  orgId: string;
}

export class AuthError extends Error {
  constructor(
    public code: 'setup_closed' | 'invalid_input' | 'bad_credentials' | 'rate_limited',
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------ passwords

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 96 * 1024 * 1024 };

function scrypt(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password.normalize('NFKC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[4]!, 'base64');
  const expected = Buffer.from(parts[5]!, 'base64');
  const actual = await scrypt(password, salt);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Verified against when the email is unknown, so both paths take the same time.
const DUMMY_HASH = hashPassword(randomBytes(18).toString('base64'));

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 12) {
    throw new AuthError('invalid_input', 'Use a password of at least 12 characters.');
  }
  if (password.length > 200) throw new AuthError('invalid_input', 'Use a password of at most 200 characters.');
  return password;
}

export function clean(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new AuthError('invalid_input', `Enter ${label}.`);
  const v = value.trim();
  if (v.length > max) throw new AuthError('invalid_input', `Keep ${label} under ${max} characters.`);
  return v;
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s.length >= 2 ? s : 'org';
}

// ------------------------------------------------------------- sessions

const SESSION_DAYS = 14;
export const SESSION_MAX_AGE_SECONDS = SESSION_DAYS * 24 * 60 * 60;

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

async function createSession(db: import('./db.js').Db, userId: string, orgId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(
    `insert into sessions (token_hash, user_id, org_id, expires_at)
     values ($1, $2, $3, now() + make_interval(days => $4))`,
    [tokenHash(token), userId, orgId, SESSION_DAYS],
  );
  return token;
}

export async function resolveSession(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  return withSystem(async (db) => {
    const r = await db.query<{ user_id: string; org_id: string }>(
      'select user_id, org_id from sessions where token_hash = $1 and expires_at > now()',
      [tokenHash(token)],
    );
    return r.rows[0] ? { userId: r.rows[0].user_id, orgId: r.rows[0].org_id } : null;
  });
}

export async function endSession(token: string | undefined): Promise<void> {
  if (!token) return;
  await withSystem(async (db) => {
    await db.query('delete from sessions where token_hash = $1 or expires_at <= now()', [tokenHash(token)]);
  });
}

// ---------------------------------------------------------- first setup

export async function setupNeeded(): Promise<boolean> {
  return withSystem(async (db) => {
    const r = await db.query('select 1 from user_credentials limit 1');
    return r.rowCount === 0;
  });
}

export interface SetupInput {
  orgName: unknown;
  name: unknown;
  email: unknown;
  password: unknown;
}

/**
 * Creates the master admin. Works exactly once: as soon as any password
 * exists, setup is closed for good.
 */
export async function setup(input: SetupInput): Promise<string> {
  const orgName = clean(input.orgName, 'an organization name', 80);
  const name = clean(input.name, 'your name', 80);
  const email = clean(input.email, 'an email address', 200).toLowerCase();
  if (!EMAIL.test(email)) throw new AuthError('invalid_input', 'Enter a valid email address.');
  const hash = await hashPassword(checkPassword(input.password));

  return withSystem(async (db) => {
    await db.query('select pg_advisory_xact_lock(727101)');
    const taken = await db.query('select 1 from user_credentials limit 1');
    if (taken.rowCount) throw new AuthError('setup_closed', 'Setup has already been completed.');

    // Claim the placeholder admin from the pre-login build if one exists; otherwise start clean.
    const existing = await db.query<{ user_id: string; org_id: string }>(
      "select user_id, org_id from memberships where role = 'admin' order by created_at limit 1",
    );
    let userId: string;
    let orgId: string;
    if (existing.rows[0]) {
      userId = existing.rows[0].user_id;
      orgId = existing.rows[0].org_id;
    } else {
      orgId = (
        await db.query<{ id: string }>('insert into orgs (name, slug) values ($1, $2) returning id', [orgName, slugify(orgName)])
      ).rows[0]!.id;
      userId = (
        await db.query<{ id: string }>('insert into users (email, display_name) values ($1, $2) returning id', [email, name])
      ).rows[0]!.id;
      await db.query("insert into memberships (org_id, user_id, role) values ($1, $2, 'admin')", [orgId, userId]);
    }

    // From here on act as that admin inside their org, so the ordinary policies apply.
    await db.query("select set_config('app.user_id', $1, true)", [userId]);
    await db.query('select app.enter_org($1)', [orgId]);
    await db.query('update users set email = $2, display_name = $3 where id = $1', [userId, email, name]);
    await db.query('update orgs set name = $2, slug = $3 where id = $1', [orgId, orgName, slugify(orgName)]);
    await db.query('insert into user_credentials (user_id, password_hash) values ($1, $2)', [userId, hash]);
    await audit(db, { orgId, actorUserId: userId, action: 'auth.setup_completed', targetType: 'user', targetId: userId, source: 'web' });
    return createSession(db, userId, orgId);
  });
}

// --------------------------------------------------------------- sign in

const WINDOW_MS = 15 * 60 * 1000;
const attempts = new Map<string, { count: number; resetAt: number }>();

function throttle(key: string, limit: number): void {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  entry.count += 1;
  if (entry.count > limit) {
    throw new AuthError('rate_limited', 'Too many sign-in attempts. Wait 15 minutes and try again.');
  }
}

export function resetThrottleForTests(): void {
  attempts.clear();
}

export async function login(emailInput: unknown, passwordInput: unknown, clientIp: string): Promise<string> {
  const email = typeof emailInput === 'string' ? emailInput.trim().toLowerCase() : '';
  const password = typeof passwordInput === 'string' ? passwordInput : '';
  throttle(`ip:${clientIp}`, 20);
  throttle(`email:${email}`, 8);

  const found = await withSystem(async (db) => {
    const r = await db.query<{ id: string; password_hash: string; org_id: string | null }>(
      `select u.id, c.password_hash,
              (select m.org_id from memberships m where m.user_id = u.id order by m.created_at limit 1) as org_id
         from users u join user_credentials c on c.user_id = u.id
        where u.email = $1`,
      [email],
    );
    return r.rows[0];
  });

  const ok = await verifyPassword(password, found?.password_hash ?? (await DUMMY_HASH));
  if (!found || !ok || !found.org_id) {
    throw new AuthError('bad_credentials', 'That email and password do not match.');
  }
  const orgId = found.org_id;
  attempts.delete(`email:${email}`);

  return withTenant(found.id, orgId, async (db) => {
    await audit(db, { orgId, actorUserId: found.id, action: 'auth.signed_in', targetType: 'user', targetId: found.id, source: 'web' });
    return createSession(db, found.id, orgId);
  });
}
