// Changing a job from the website.
//
// The job itself is a file on the runner machine. What is kept here is the
// change an admin or maintainer asked for: schedule, pause, check rhythm, and
// which members and groups are told by email. The machine applies it at its
// next check-in, within what its own job file allows, and says what it refused.
import { type Db, audit } from './db.js';
import { InputError, RefusedError } from './skills.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENTS = ['success', 'failure', 'flag'] as const;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
type Event = (typeof EVENTS)[number];

export interface Schedule {
  cadence: 'daily' | 'weekly' | 'monthly';
  time: string;
  weekday?: number;
  day?: number;
  timezone: string;
  period: 'previous_month' | 'current_month' | 'none';
}

/** The same rules the runner applies, so a mistake is caught here, in words, before it travels. */
export function validateSchedule(input: unknown): Schedule {
  const s = (input ?? {}) as Record<string, unknown>;
  if (s.cadence !== 'daily' && s.cadence !== 'weekly' && s.cadence !== 'monthly') throw new InputError('Choose how often the job runs: every day, every week or every month.');
  const time = String(s.time ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new InputError('Give the time as hours and minutes, such as 06:00.');
  const timezone = String(s.timezone ?? '').trim();
  try {
    if (!timezone) throw new Error('empty');
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new InputError('Give a time zone name such as America/Chicago.');
  }
  const period = s.period ?? 'none';
  if (period !== 'previous_month' && period !== 'current_month' && period !== 'none') throw new InputError('Choose which month a run is for.');
  const out: Schedule = { cadence: s.cadence, time, timezone, period };
  if (s.cadence === 'weekly') {
    const weekday = Number(s.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new InputError('Choose the day of the week.');
    out.weekday = weekday;
  }
  if (s.cadence === 'monthly') {
    const day = Number(s.day);
    if (!Number.isInteger(day) || day < 1 || day > 28) throw new InputError('Choose a day of the month from 1 to 28, so it exists in every month.');
    out.day = day;
  }
  return out;
}

export function describeSchedule(s: Schedule | null, paused: boolean): string {
  if (!s) return 'No schedule';
  const when = s.cadence === 'daily' ? 'Every day' : s.cadence === 'weekly' ? `Every ${DAYS[s.weekday ?? 0]}` : `Day ${s.day} of each month`;
  return `${when} at ${s.time} (${s.timezone})${paused ? ', paused' : ''}`;
}

interface TellEntry {
  team_id?: string;
  user_id?: string;
  on: Event[];
  attach: boolean;
}

export interface Retry {
  times: number;
  wait_minutes: number;
}

/** What a job does after a failed scheduled run. Null means "leave it as the machine has it". */
export function validateRetry(input: unknown): Retry | null {
  if (input === null || input === undefined) return null;
  const r = input as Record<string, unknown>;
  if (typeof input !== 'object' || !Number.isInteger(r.times) || (r.times as number) < 0 || (r.times as number) > 5) throw new InputError('Choose from 0 to 5 more tries after a failed run.');
  if (!Number.isInteger(r.wait_minutes) || (r.wait_minutes as number) < 1 || (r.wait_minutes as number) > 720) throw new InputError('The wait between tries is from 1 to 720 minutes.');
  return { times: r.times as number, wait_minutes: r.wait_minutes as number };
}

export const describeRetry = (r: Retry | null) =>
  !r ? 'as before' : r.times === 0 ? 'not tried again' : `tried ${r.times === 1 ? 'once more' : `${r.times} more times`}, ${r.wait_minutes} ${r.wait_minutes === 1 ? 'minute' : 'minutes'} apart`;

async function cleanTell(db: Db, input: unknown): Promise<TellEntry[]> {
  if (input !== undefined && !Array.isArray(input)) throw new InputError('The list of people to tell is not valid.');
  const out: TellEntry[] = [];
  for (const raw of (input as unknown[] | undefined) ?? []) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const team = typeof o.team_id === 'string' && UUID.test(o.team_id) ? o.team_id : undefined;
    const user = typeof o.user_id === 'string' && UUID.test(o.user_id) ? o.user_id : undefined;
    if (Boolean(team) === Boolean(user)) throw new InputError('Each entry names one group or one person.');
    const on = [...new Set((Array.isArray(o.on) ? o.on : []).filter((e): e is Event => (EVENTS as readonly string[]).includes(e as string)))];
    if (on.length === 0) throw new InputError('Choose at least one of: when it finishes, when it fails, when it is flagged.');
    out.push({ ...(team ? { team_id: team } : { user_id: user }), on, attach: o.attach === true });
  }
  if (out.length > 20) throw new InputError('A job can tell at most 20 groups and people from the website.');
  const teams = out.flatMap((t) => (t.team_id ? [t.team_id] : []));
  const users = out.flatMap((t) => (t.user_id ? [t.user_id] : []));
  if (new Set([...teams, ...users]).size !== out.length) throw new InputError('A group or person is listed twice.');
  if ((await db.query('select 1 from teams where id = any($1::uuid[])', [teams])).rowCount !== teams.length) throw new InputError('One of those groups no longer exists.');
  if ((await db.query('select 1 from memberships where user_id = any($1::uuid[])', [users])).rowCount !== users.length) throw new InputError('One of those people is not a member of this organization.');
  return out;
}

async function names(db: Db, tell: TellEntry[]): Promise<string[]> {
  const teams = (await db.query<{ id: string; name: string }>('select id, name from teams where id = any($1::uuid[])', [tell.flatMap((t) => (t.team_id ? [t.team_id] : []))])).rows;
  const users = (await db.query<{ id: string; name: string }>('select id, display_name as name from users where id = any($1::uuid[])', [tell.flatMap((t) => (t.user_id ? [t.user_id] : []))])).rows;
  return tell.map((t) => (t.team_id ? `${teams.find((x) => x.id === t.team_id)?.name ?? 'a removed group'} (group)` : (users.find((x) => x.id === t.user_id)?.name ?? 'a removed person')));
}

/** Save what a job should become. The machine must have reported the job, so a change cannot be parked for a job that does not exist. */
export async function saveJobSettings(db: Db, ctx: { orgId: string; userId: string }, role: string, input: Record<string, unknown>) {
  if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only an admin or maintainer can change a job.');
  const computer = typeof input.computer === 'string' ? input.computer.trim().slice(0, 80) : '';
  const job = typeof input.job === 'string' ? input.job.trim().slice(0, 80) : '';
  const runner = (await db.query<{ jobs: { name: string }[] }>('select jobs from runners where computer = $1', [computer])).rows[0];
  if (!runner?.jobs.some((j) => j.name === job)) return null;
  const schedule = input.schedule === null || input.schedule === undefined ? null : validateSchedule(input.schedule);
  const paused = input.paused === true;
  const check = input.check === 'daily' || input.check === 'weekly' || input.check === 'monthly' ? input.check : null;
  const retry = validateRetry(input.retry);
  const tell = await cleanTell(db, input.tell);
  const saved = (
    await db.query<{ rev: number }>(
      `insert into job_settings (org_id, computer, job_name, schedule, paused, check_every, tell, updated_by, retry)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (org_id, computer, job_name) do update set schedule = excluded.schedule, paused = excluded.paused, check_every = excluded.check_every,
         tell = excluded.tell, retry = excluded.retry, rev = job_settings.rev + 1, updated_by = excluded.updated_by, updated_at = now()
       returning rev`,
      [ctx.orgId, computer, job, schedule ? JSON.stringify(schedule) : null, paused, check, JSON.stringify(tell), ctx.userId, retry ? JSON.stringify(retry) : null],
    )
  ).rows[0]!;
  const told = await names(db, tell);
  await audit(db, {
    orgId: ctx.orgId, actorUserId: ctx.userId, action: 'job.settings_changed', targetType: 'job', targetId: job, source: 'web',
    detail: { job, computer, runs: describeSchedule(schedule, paused), checked: check ? `every ${check === 'daily' ? 'day' : check === 'weekly' ? 'week' : 'month'}` : 'as before', ...(retry ? { after_a_failed_run: describeRetry(retry) } : {}), tells: told.length ? told.join(', ') : 'nobody from the website', change: saved.rev },
  });
  return { rev: saved.rev };
}

/** For the website: every change on file, with the people and groups by name. */
export async function listJobSettings(db: Db) {
  const rows = (
    await db.query<{ computer: string; job_name: string; schedule: Schedule | null; paused: boolean; check_every: string | null; retry: Retry | null; tell: TellEntry[]; rev: number; updated_at: Date; updated_by: string | null }>(
      `select s.computer, s.job_name, s.schedule, s.paused, s.check_every, s.retry, s.tell, s.rev, s.updated_at, u.display_name as updated_by
         from job_settings s left join users u on u.id = s.updated_by order by s.computer, s.job_name`,
    )
  ).rows;
  return rows;
}

/**
 * For the machine: the changes for its jobs, with each group and person turned into the
 * email addresses end2end already holds for them. Someone who has left is simply not there.
 */
export async function settingsForRunner(db: Db, computer: string) {
  const rows = (
    await db.query<{ job_name: string; schedule: Schedule | null; paused: boolean; check_every: string | null; retry: Retry | null; tell: TellEntry[]; rev: number }>(
      'select job_name, schedule, paused, check_every, retry, tell, rev from job_settings where computer = $1 order by job_name',
      [computer],
    )
  ).rows;
  const out = [];
  for (const r of rows) {
    const tell = [];
    for (const t of r.tell) {
      const to = (
        await db.query<{ email: string }>(
          t.team_id
            ? 'select u.email from team_memberships tm join memberships m on m.user_id = tm.user_id join users u on u.id = tm.user_id where tm.team_id = $1 order by u.email'
            : 'select u.email from memberships m join users u on u.id = m.user_id where m.user_id = $1',
          [t.team_id ?? t.user_id],
        )
      ).rows.map((x) => x.email);
      if (to.length) tell.push({ to, on: t.on, attach: t.attach });
    }
    out.push({ job: r.job_name, rev: r.rev, schedule: r.schedule, paused: r.paused, check: r.check_every, retry: r.retry, tell });
  }
  return out;
}
