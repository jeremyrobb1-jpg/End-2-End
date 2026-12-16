// Agents: named workers an organization sets up to do recurring written work.
//
// An agent has a role, an avatar and the skills it follows. People give it
// tasks on a cadence, talk to it, and read its standups. Due tasks from all of
// an organization's agents run side by side.
//
// Limit, stated plainly in the app too: an agent is a model call on the
// organization's own vendor key. It reads its skills' instructions and writes
// text. It cannot open files, reach data, send messages or act in any other
// system, and scripts inside a skill are not executed. Work that needs the
// company's data belongs to the local runner.
import type { Session } from './auth.js';
import { inBackground } from './background.js';
import { type Db, audit, withOrgJob, withSystem, withTenant } from './db.js';
import { clientFor } from './deploy.js';
import { recordRefusal, requireRun } from './access.js';
import { InputError, RefusedError } from './skills.js';
import { VENDOR_NAME, type Vendor, VendorError, isVendor } from './vendors.js';

export const AVATARS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
const CADENCES = ['once', 'daily', 'weekly', 'monthly'] as const;
type Cadence = (typeof CADENCES)[number];
const PERIODS = ['daily', 'weekly', 'monthly'] as const;
export type Period = (typeof PERIODS)[number];
const MAX_AGENTS = 20;
const MAX_TASKS = 30;
const MAX_SKILL_CHARS = 60_000;
const SIDE_BY_SIDE = 4;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canManage = (role: string) => role === 'admin' || role === 'maintainer';

function text(value: unknown, label: string, max: number, required: boolean): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (required && !v) throw new InputError(`Enter ${label}.`);
  if (v.length > max) throw new InputError(`Keep ${label} under ${max.toLocaleString('en-US')} characters.`);
  return v;
}

function timezone(value: unknown): string {
  const tz = typeof value === 'string' && value.trim() ? value.trim() : 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw new InputError('That time zone is not recognized.');
  }
}

/** The calendar as the agent's own time zone sees it. */
export function localParts(tz: string, at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const y = Number(parts.year), m = Number(parts.month), d = Number(parts.day);
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday!) + 1;
  // ISO week: the week that holds this week's Thursday names the year and the number.
  const thursday = new Date(Date.UTC(y, m - 1, d + 4 - weekday));
  const week = Math.ceil(((thursday.getTime() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  return {
    hour: Number(parts.hour), weekday, day: d,
    keys: { daily: `${parts.year}-${parts.month}-${parts.day}`, weekly: `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`, monthly: `${parts.year}-${parts.month}` } as Record<Period, string>,
  };
}

export function nextRun(cadence: Cadence, from: Date, now = new Date()): Date | null {
  if (cadence === 'once') return null;
  const d = new Date(from);
  do {
    if (cadence === 'daily') d.setUTCDate(d.getUTCDate() + 1);
    else if (cadence === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
    else d.setUTCMonth(d.getUTCMonth() + 1);
  } while (d <= now);
  return d;
}

// ---------------------------------------------------------------- reading

interface AgentRow {
  id: string;
  name: string;
  avatar: string;
  role: string;
  vendor: Vendor;
  model: string;
  skill_ids: string[];
  timezone: string;
  standup_hour: number;
  standup_daily: boolean;
  standup_weekly: boolean;
  standup_monthly: boolean;
  paused: boolean;
  created_at: string;
}
const AGENT_COLUMNS = 'id, name, avatar, role, vendor, model, skill_ids, timezone, standup_hour, standup_daily, standup_weekly, standup_monthly, paused, created_at';

export async function listAgents(db: Db, role: string) {
  const agents = await db.query(
    `select ${AGENT_COLUMNS},
            (select count(*)::int from agent_tasks t where t.agent_id = a.id and t.status = 'active') as active_tasks,
            (select max(created_at) from agent_entries e where e.agent_id = a.id and e.kind = 'work') as last_work_at,
            (select body from agent_entries e where e.agent_id = a.id and e.kind = 'standup' order by created_at desc limit 1) as last_standup
       from agents a order by lower(name)`,
  );
  const vendors = await db.query<{ vendor: Vendor; seen_models: string[] }>('select vendor, seen_models from vendor_accounts order by vendor');
  const skills = await db.query('select id, name from skills where published_version is not null order by name');
  return {
    agents: agents.rows,
    vendors: vendors.rows.map((v) => ({ vendor: v.vendor, label: VENDOR_NAME[v.vendor], models: [...v.seen_models].sort() })),
    skills: skills.rows,
    avatars: AVATARS,
    canManage: canManage(role),
    canTalk: role !== 'viewer',
  };
}

export async function getAgent(db: Db, role: string, id: string) {
  const agent = (await db.query<AgentRow>(`select ${AGENT_COLUMNS} from agents where id = $1`, [id])).rows[0];
  if (!agent) return null;
  const tasks = await db.query(
    `select t.id, t.title, t.instructions, t.cadence, t.status, t.next_run_at, t.last_run_at, t.running_since is not null as running,
            (select body from agent_entries e where e.task_id = t.id and e.kind in ('work', 'problem') order by created_at desc limit 1) as last_result
       from agent_tasks t where t.agent_id = $1 order by (t.status = 'done'), t.created_at`,
    [id],
  );
  const entries = (kinds: string[], limit: number) =>
    db.query(
      `select * from (
         select e.id, e.kind, e.period, e.task_title, e.body, e.created_at, u.display_name as person
           from agent_entries e left join users u on u.id = e.user_id
          where e.agent_id = $1 and e.kind = any($2) order by e.created_at desc limit $3
       ) recent order by created_at`,
      [id, kinds, limit],
    );
  const [chat, work, standups] = await Promise.all([entries(['said', 'reply'], 60), entries(['work', 'problem'], 40), entries(['standup'], 40)]);
  return { agent, tasks: tasks.rows, chat: chat.rows, work: work.rows, standups: standups.rows, canManage: canManage(role), canTalk: role !== 'viewer' };
}

// ---------------------------------------------------------------- settings

async function settings(db: Db, input: Record<string, unknown>, current?: AgentRow) {
  const out: Record<string, unknown> = {};
  if (input.name !== undefined || !current) out.name = text(input.name, 'a name', 40, true);
  if (input.role !== undefined || !current) out.role = text(input.role, "what the agent is for", 2000, !current);
  if (input.avatar !== undefined) {
    if (typeof input.avatar !== 'string' || !AVATARS.includes(input.avatar)) throw new InputError('Choose one of the avatars.');
    out.avatar = input.avatar;
  }
  if (input.vendor !== undefined || input.model !== undefined || !current) {
    const vendor = input.vendor ?? current?.vendor;
    const model = input.model ?? current?.model;
    if (!isVendor(vendor) || typeof model !== 'string') throw new InputError('Choose a model.');
    const account = (await db.query<{ seen_models: string[] }>('select seen_models from vendor_accounts where vendor = $1', [vendor])).rows[0];
    if (!account) throw new RefusedError(`${VENDOR_NAME[vendor]} is not connected. An admin connects it under Admin settings, Vendors.`);
    if (!account.seen_models.includes(model)) throw new InputError('Choose a model from the list.');
    out.vendor = vendor;
    out.model = model;
  }
  if (input.skillIds !== undefined) {
    const ids = input.skillIds;
    if (!Array.isArray(ids) || ids.length > 10 || ids.some((i) => typeof i !== 'string' || !UUID.test(i))) throw new InputError('Choose at most 10 skills.');
    const found = await db.query('select id from skills where id = any($1::uuid[]) and published_version is not null', [ids]);
    if (found.rowCount !== new Set(ids).size) throw new InputError('An agent can only follow published skills.');
    out.skill_ids = [...new Set(ids as string[])];
    // An agent must not become a way around the list: whoever adds a skill to it must be allowed to run that skill.
    const added = (out.skill_ids as string[]).filter((i) => !(current?.skill_ids ?? []).includes(i));
    const blocked = (await db.query<{ name: string }>('select name from skills where id = any($1::uuid[]) and not app.can_run(id, app.user_id()) order by name', [added])).rows;
    if (blocked.length) throw new RefusedError(`You can only give an agent skills you are allowed to run yourself. Not allowed: ${blocked.map((b) => b.name).join(', ')}.`);
  }
  if (input.timezone !== undefined) out.timezone = timezone(input.timezone);
  if (input.standupHour !== undefined) {
    const hour = Number(input.standupHour);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new InputError('Choose an hour for standups.');
    out.standup_hour = hour;
  }
  for (const [key, column] of [['standupDaily', 'standup_daily'], ['standupWeekly', 'standup_weekly'], ['standupMonthly', 'standup_monthly'], ['paused', 'paused']] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new InputError('That setting is on or off.');
      out[column] = input[key];
    }
  }
  return out;
}

export async function createAgent(session: Session, input: Record<string, unknown>): Promise<string> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only an admin or maintainer can create agents.');
    const count = (await db.query<{ n: number }>('select count(*)::int as n from agents')).rows[0]!.n;
    if (count >= MAX_AGENTS) throw new RefusedError(`An organization can have at most ${MAX_AGENTS} agents.`);
    const s = await settings(db, input);
    if ((await db.query('select 1 from agents where lower(name) = lower($1)', [s.name])).rowCount) throw new RefusedError('There is already an agent with that name.');
    const columns = ['org_id', 'created_by', ...Object.keys(s)];
    const values = [session.orgId, session.userId, ...Object.values(s)];
    const id = (
      await db.query<{ id: string }>(`insert into agents (${columns.join(', ')}) values (${columns.map((_, i) => `$${i + 1}`).join(', ')}) returning id`, values)
    ).rows[0]!.id;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'agent.created', targetType: 'agent', targetId: id, source: 'web', detail: { agent: s.name, model: s.model } });
    return id;
  });
}

export async function updateAgent(session: Session, id: string, input: Record<string, unknown>): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError("Only an admin or maintainer can change an agent's settings.");
    const current = (await db.query<AgentRow>(`select ${AGENT_COLUMNS} from agents where id = $1 for update`, [id])).rows[0];
    if (!current) return false;
    const s = await settings(db, input, current);
    if (s.name && (await db.query('select 1 from agents where lower(name) = lower($1) and id <> $2', [s.name, id])).rowCount) throw new RefusedError('There is already an agent with that name.');
    const keys = Object.keys(s);
    if (keys.length === 0) return true;
    await db.query(`update agents set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...Object.values(s)]);
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'agent.updated', targetType: 'agent', targetId: id, source: 'web', detail: { agent: s.name ?? current.name, changed: keys.join(', ') } });
    return true;
  });
}

export async function deleteAgent(session: Session, id: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only an admin or maintainer can delete an agent.');
    const gone = (await db.query<{ name: string }>('delete from agents where id = $1 returning name', [id])).rows[0];
    if (!gone) return false;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'agent.deleted', targetType: 'agent', targetId: id, source: 'web', detail: { agent: gone.name } });
    return true;
  });
}

// ---------------------------------------------------------------- tasks

function cadence(value: unknown): Cadence {
  if (typeof value !== 'string' || !(CADENCES as readonly string[]).includes(value)) throw new InputError('Choose how often the task repeats.');
  return value as Cadence;
}

/** Giving an agent work is running its skills, so the person must be allowed to run each one. */
async function mustRunSkillsOf(session: Session, by: { agentId: string } | { taskId: string }): Promise<void> {
  const agent = await withTenant(session.userId, session.orgId, async (db) =>
    (
      await db.query<{ name: string; skill_ids: string[] }>(
        'agentId' in by ? 'select name, skill_ids from agents where id = $1' : 'select a.name, a.skill_ids from agents a join agent_tasks t on t.agent_id = a.id where t.id = $1',
        ['agentId' in by ? by.agentId : by.taskId],
      )
    ).rows[0],
  );
  if (agent) await requireRun(session, agent.skill_ids, `agent ${agent.name}`);
}

export async function addTask(session: Session, agentId: string, input: Record<string, unknown>): Promise<string | null> {
  const title = text(input.title, 'a title for the task', 120, true);
  const instructions = text(input.instructions, 'the instructions', 8000, false);
  const every = cadence(input.cadence);
  await mustRunSkillsOf(session, { agentId });
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError('Only an admin or maintainer can give an agent tasks.');
    const agent = (await db.query<{ name: string }>('select name from agents where id = $1', [agentId])).rows[0];
    if (!agent) return null;
    const count = (await db.query<{ n: number }>(`select count(*)::int as n from agent_tasks where agent_id = $1 and status <> 'done'`, [agentId])).rows[0]!.n;
    if (count >= MAX_TASKS) throw new RefusedError(`An agent can have at most ${MAX_TASKS} open tasks.`);
    const id = (
      await db.query<{ id: string }>(
        `insert into agent_tasks (org_id, agent_id, title, instructions, cadence, next_run_at, created_by) values ($1, $2, $3, $4, $5, now(), $6) returning id`,
        [session.orgId, agentId, title, instructions, every, session.userId],
      )
    ).rows[0]!.id;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'agent.task_added', targetType: 'agent', targetId: agentId, source: 'web', detail: { agent: agent.name, task: title, cadence: every } });
    return id;
  });
}

export async function updateTask(session: Session, taskId: string, input: Record<string, unknown>): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError("Only an admin or maintainer can change an agent's tasks.");
    const task = (await db.query<{ status: string; cadence: Cadence; next_run_at: Date | null }>('select status, cadence, next_run_at from agent_tasks where id = $1 for update', [taskId])).rows[0];
    if (!task) return false;
    const set: Record<string, unknown> = {};
    if (input.title !== undefined) set.title = text(input.title, 'a title for the task', 120, true);
    if (input.instructions !== undefined) set.instructions = text(input.instructions, 'the instructions', 8000, false);
    if (input.cadence !== undefined) set.cadence = cadence(input.cadence);
    if (input.status !== undefined) {
      if (input.status !== 'active' && input.status !== 'paused') throw new InputError('A task is active or paused.');
      set.status = input.status;
      // Resuming picks up from now rather than firing once for every run that was missed.
      set.next_run_at = input.status === 'active' ? new Date() : null;
    }
    const keys = Object.keys(set);
    if (keys.length) await db.query(`update agent_tasks set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [taskId, ...Object.values(set)]);
    return true;
  });
}

export async function deleteTask(session: Session, taskId: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (!canManage(role)) throw new RefusedError("Only an admin or maintainer can remove an agent's tasks.");
    return ((await db.query('delete from agent_tasks where id = $1', [taskId])).rowCount ?? 0) > 0;
  });
}

// ---------------------------------------------------------------- the model

interface Loaded {
  agent: AgentRow;
  org: string;
  skills: string;
}

/** The organization's name, for the agent's introduction. A background job has no person, so it asks as the system. */
const orgName = (orgId: string) =>
  withSystem(async (db) => (await db.query<{ name: string }>('select name from orgs where id = $1', [orgId])).rows[0]?.name ?? 'the organization');

async function load(db: Db, agentId: string, org: string): Promise<Loaded | null> {
  const agent = (await db.query<AgentRow>(`select ${AGENT_COLUMNS} from agents where id = $1`, [agentId])).rows[0];
  if (!agent) return null;
  const files = await db.query<{ skill: string; path: string; content: Buffer }>(
    `select s.name as skill, f.path, b.content
       from skills s
       join versions v on v.skill_id = s.id and v.number = s.published_version
       join version_files f on f.version_id = v.id
       join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
      where s.id = any($1::uuid[]) and (f.path = 'SKILL.md' or f.path like '%.md')
      order by s.name, (f.path <> 'SKILL.md'), f.path`,
    [agent.skill_ids],
  );
  let skills = '';
  for (const f of files.rows) {
    if (f.content.subarray(0, 8000).includes(0)) continue;
    const piece = `\n\n--- skill ${f.skill}, file ${f.path} ---\n${f.content.toString('utf8')}`;
    if (skills.length + piece.length > MAX_SKILL_CHARS) break;
    skills += piece;
  }
  return { agent, org, skills };
}

function persona({ agent, org, skills }: Loaded): string {
  return [
    `You are ${agent.name}, an agent working for ${org}.`,
    agent.role ? `Your role: ${agent.role}` : '',
    'You produce written work only. You cannot open files, look anything up, send messages or change anything in another system, and you cannot run the scripts inside a skill.',
    'If a task needs data or a decision you were not given, say exactly what you need instead of inventing it. Never make up figures, names or events.',
    'Write plainly and keep it short.',
    skills ? `You follow these skills, approved by ${org}:${skills}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function ask(orgId: string, loaded: Loaded, prompt: string): Promise<string> {
  const connected = await clientFor(orgId, loaded.agent.vendor);
  if (!connected) throw new RefusedError(`${VENDOR_NAME[loaded.agent.vendor]} is not connected, so ${loaded.agent.name} cannot work. An admin connects it under Admin settings, Vendors.`);
  const answer = (await connected.client.complete({ model: loaded.agent.model, system: persona(loaded), prompt })).trim();
  if (!answer) throw new VendorError(`${VENDOR_NAME[loaded.agent.vendor]} returned an empty answer.`, 502);
  return answer.slice(0, 40_000);
}

const why = (err: unknown) => (err instanceof RefusedError || err instanceof VendorError ? err.message : 'Something went wrong while the agent was working.');

// ---------------------------------------------------------------- running tasks

/** Run one task that has already been claimed. Always leaves the task free again. */
async function executeTask(orgId: string, taskId: string, actor: string | null): Promise<void> {
  const org = await orgName(orgId);
  const found = await withOrgJob(orgId, async (db) => {
    const task = (await db.query<{ id: string; agent_id: string; title: string; instructions: string; cadence: Cadence; next_run_at: Date | null; created_by: string | null; setter: string | null }>(
      `select t.id, t.agent_id, t.title, t.instructions, t.cadence, t.next_run_at, t.created_by, u.display_name as setter
         from agent_tasks t left join users u on u.id = t.created_by where t.id = $1`, [taskId],
    )).rows[0];
    if (!task) return null;
    const loaded = await load(db, task.agent_id, org);
    // A scheduled run stands on the permission of the person who set the task; a run started by hand, on that person's.
    const blocked = loaded
      ? (await db.query<{ id: string; name: string }>('select id, name from skills where id = any($1::uuid[]) and not app.can_run(id, $2) order by name', [loaded.agent.skill_ids, actor ?? task.created_by])).rows
      : [];
    return { task, loaded, blocked };
  });
  if (!found?.loaded) return;
  const { task, loaded, blocked } = found;
  let body: string;
  let ok = true;
  if (blocked.length) {
    ok = false;
    body = `Not run. ${actor ? 'You are' : `${task.setter ?? 'The person who set this task'} is`} not allowed to run ${blocked.map((b) => b.name).join(', ')}, which ${loaded.agent.name} follows. An admin or maintainer can change who can run it.`;
  } else try {
    const today = localParts(loaded.agent.timezone).keys.daily;
    body = await ask(orgId, loaded, `Today is ${today}.\n\nYour task: ${task.title}\n\n${task.instructions || 'No further instructions were given.'}\n\nDo the task now and give the finished result.`);
  } catch (err) {
    ok = false;
    body = why(err);
    if (!(err instanceof RefusedError) && !(err instanceof VendorError)) console.error('agent task failed', err);
  }
  await withOrgJob(orgId, async (db) => {
    for (const b of blocked) await recordRefusal(db, { orgId, userId: actor ?? task.created_by }, actor ? 'web' : 'system', b, `agent ${loaded.agent.name}`);
    await db.query(`insert into agent_entries (org_id, agent_id, kind, task_id, task_title, body) values ($1, $2, $3, $4, $5, $6)`, [orgId, task.agent_id, ok ? 'work' : 'problem', task.id, task.title, body]);
    const next = nextRun(task.cadence, task.next_run_at ?? new Date());
    // A one-off task that failed is paused, not retried forever on the organization's bill.
    const status = task.cadence === 'once' ? (ok ? 'done' : 'paused') : 'active';
    // If a person paused the task while it was running, it stays paused.
    await db.query(
      `update agent_tasks set running_since = null, last_run_at = now(),
              next_run_at = case when status = 'paused' then null else $2::timestamptz end,
              status = case when status = 'paused' then 'paused' else $3 end
        where id = $1`,
      [task.id, status === 'active' ? next : null, status],
    );
    await audit(db, { orgId, actorUserId: actor, action: ok ? 'agent.task_ran' : 'agent.task_failed', targetType: 'agent', targetId: task.agent_id, source: actor ? 'web' : 'system', detail: { agent: loaded.agent.name, task: task.title } });
  });
}

async function claim(db: Db, where: string, params: unknown[]): Promise<string[]> {
  const r = await db.query<{ id: string }>(
    `update agent_tasks set running_since = now()
      where ${where} and (running_since is null or running_since < now() - interval '15 minutes') returning id`,
    params,
  );
  return r.rows.map((x) => x.id);
}

async function sideBySide<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(SIDE_BY_SIDE, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item).catch((err) => console.error('agent work failed', err));
  }));
}

export async function runTaskNow(session: Session, taskId: string): Promise<boolean | null> {
  await mustRunSkillsOf(session, { taskId });
  const claimed = await withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot run tasks.');
    if (!(await db.query('select 1 from agent_tasks where id = $1', [taskId])).rowCount) return null;
    return (await claim(db, 'id = $1', [taskId])).length > 0;
  });
  if (claimed) inBackground(executeTask(session.orgId, taskId, session.userId));
  return claimed;
}

// ---------------------------------------------------------------- standups

const WINDOW_DAYS: Record<Period, number> = { daily: 1, weekly: 7, monthly: 31 };
const PERIOD_WORDS: Record<Period, string> = { daily: 'the last day', weekly: 'the last week', monthly: 'the last month' };

/** Write a standup from what the agent actually did. With nothing done, it says so without calling the model. */
async function writeStandup(orgId: string, agentId: string, period: Period, key: string | null, always: boolean): Promise<boolean> {
  const org = await orgName(orgId);
  const found = await withOrgJob(orgId, async (db) => {
    const loaded = await load(db, agentId, org);
    if (!loaded) return null;
    const work = await db.query<{ kind: string; task_title: string | null; body: string; created_at: Date }>(
      `select kind, task_title, body, created_at from agent_entries
        where agent_id = $1 and kind in ('work', 'problem') and created_at > now() - make_interval(days => $2) order by created_at`,
      [agentId, WINDOW_DAYS[period]],
    );
    const upcoming = await db.query<{ title: string; cadence: string }>(`select title, cadence from agent_tasks where agent_id = $1 and status = 'active' order by next_run_at limit 10`, [agentId]);
    return { loaded, work: work.rows, upcoming: upcoming.rows };
  });
  if (!found) return false;
  if (found.work.length === 0 && !always) return false;
  let body: string;
  if (found.work.length === 0) {
    body = `Nothing to report for ${PERIOD_WORDS[period]}: no tasks ran.${found.upcoming.length ? ` Next up: ${found.upcoming.map((t) => t.title).join('; ')}.` : ''}`;
  } else {
    const log = found.work.map((w) => `[${w.created_at.toISOString().slice(0, 10)}] ${w.kind === 'problem' ? 'PROBLEM on' : 'Finished'} "${w.task_title ?? 'a task'}": ${w.body.slice(0, 1500)}`).join('\n\n');
    try {
      body = await ask(orgId, found.loaded,
        `Write your ${period} standup for ${PERIOD_WORDS[period]}, for the people you work for. Use three short headings: Done, Next, Blocked. Under Done, say what each finished task found or produced, in one line each. Under Next, list the upcoming tasks. Under Blocked, list problems and anything you need from a person, or "Nothing". At most 150 words. Use only what is in the log below.\n\nWork log:\n${log}\n\nUpcoming tasks: ${found.upcoming.map((t) => `${t.title} (${t.cadence})`).join('; ') || 'none'}`);
    } catch (err) {
      body = `The standup could not be written: ${why(err)}`;
    }
  }
  return withOrgJob(orgId, async (db) => {
    const r = await db.query(
      `insert into agent_entries (org_id, agent_id, kind, period, period_key, body) values ($1, $2, 'standup', $3, $4, $5) on conflict do nothing`,
      [orgId, agentId, period, key, body],
    );
    return (r.rowCount ?? 0) > 0;
  });
}

export async function standupNow(session: Session, agentId: string, period: unknown): Promise<boolean | null> {
  if (typeof period !== 'string' || !(PERIODS as readonly string[]).includes(period)) throw new InputError('Choose daily, weekly or monthly.');
  const exists = await withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot ask for a standup.');
    return ((await db.query('select 1 from agents where id = $1', [agentId])).rowCount ?? 0) > 0;
  });
  if (!exists) return null;
  return writeStandup(session.orgId, agentId, period as Period, null, true);
}

// ---------------------------------------------------------------- talking

export async function chat(session: Session, agentId: string, input: unknown) {
  const said = text(input, 'a message', 4000, true);
  await mustRunSkillsOf(session, { agentId });
  const org = await orgName(session.orgId);
  const found = await withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot talk to agents.');
    const loaded = await load(db, agentId, org);
    if (!loaded) return null;
    const history = await db.query<{ kind: string; body: string }>(
      `select kind, body from (select kind, body, created_at from agent_entries where agent_id = $1 and kind in ('said', 'reply') order by created_at desc limit 12) h order by created_at`,
      [agentId],
    );
    const tasks = await db.query<{ title: string; cadence: string; status: string }>(`select title, cadence, status from agent_tasks where agent_id = $1 and status <> 'done' order by created_at limit 20`, [agentId]);
    const work = await db.query<{ task_title: string | null; body: string; created_at: Date }>(
      `select task_title, body, created_at from agent_entries where agent_id = $1 and kind = 'work' order by created_at desc limit 3`,
      [agentId],
    );
    await db.query(`insert into agent_entries (org_id, agent_id, kind, user_id, body) values ($1, $2, 'said', $3, $4)`, [session.orgId, agentId, session.userId, said]);
    return { loaded, history: history.rows, tasks: tasks.rows, work: work.rows };
  });
  if (!found) return null;
  const prompt = [
    `Your current tasks: ${found.tasks.map((t) => `${t.title} (${t.cadence}${t.status === 'paused' ? ', paused' : ''})`).join('; ') || 'none'}.`,
    found.work.length ? `Your most recent work:\n${found.work.reverse().map((w) => `[${w.created_at.toISOString().slice(0, 10)}] ${w.task_title ?? 'task'}: ${w.body.slice(0, 1200)}`).join('\n\n')}` : 'You have not finished any task yet.',
    found.history.length ? `The conversation so far:\n${found.history.map((h) => `${h.kind === 'said' ? 'Person' : found.loaded.agent.name}: ${h.body.slice(0, 1500)}`).join('\n')}` : '',
    `Person: ${said}`,
    `Reply as ${found.loaded.agent.name}. You cannot add or change your own tasks: a person does that on your Tasks tab.`,
  ]
    .filter(Boolean)
    .join('\n\n');
  let reply: string;
  let ok = true;
  try {
    reply = await ask(session.orgId, found.loaded, prompt);
  } catch (err) {
    ok = false;
    reply = why(err);
    if (!(err instanceof RefusedError) && !(err instanceof VendorError)) console.error('agent chat failed', err);
  }
  await withOrgJob(session.orgId, (db) => db.query(`insert into agent_entries (org_id, agent_id, kind, body) values ($1, $2, $3, $4)`, [session.orgId, agentId, ok ? 'reply' : 'problem', reply]));
  return { ok, reply };
}

// ---------------------------------------------------------------- the clock

let ticking = false;

/** Called every minute: run every due task, side by side, and write the standups that have come due. */
export async function agentTick(now = new Date()): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const orgs = await withSystem(async (db) => (await db.query<{ org_id: string }>('select distinct org_id from agents where not paused')).rows.map((r) => r.org_id));
    for (const orgId of orgs) {
      const { due, agents } = await withOrgJob(orgId, async (db) => ({
        due: await claim(db, `status = 'active' and next_run_at <= $1 and agent_id in (select id from agents where not paused)`, [now]),
        agents: (await db.query<AgentRow>(`select ${AGENT_COLUMNS} from agents where not paused`)).rows,
      }));
      await sideBySide(due, (taskId) => executeTask(orgId, taskId, null));
      const standups: { agentId: string; period: Period; key: string }[] = [];
      for (const a of agents) {
        const local = localParts(a.timezone, now);
        if (local.hour < a.standup_hour) continue;
        if (a.standup_daily) standups.push({ agentId: a.id, period: 'daily', key: local.keys.daily });
        if (a.standup_weekly && local.weekday === 1) standups.push({ agentId: a.id, period: 'weekly', key: local.keys.weekly });
        if (a.standup_monthly && local.day === 1) standups.push({ agentId: a.id, period: 'monthly', key: local.keys.monthly });
      }
      const missing = await withOrgJob(orgId, async (db) => {
        const have = await db.query<{ agent_id: string; period: string; period_key: string }>(`select agent_id, period, period_key from agent_entries where kind = 'standup' and period_key is not null and created_at > now() - interval '40 days'`);
        const seen = new Set(have.rows.map((h) => `${h.agent_id}|${h.period}|${h.period_key}`));
        return standups.filter((s) => !seen.has(`${s.agentId}|${s.period}|${s.key}`));
      });
      await sideBySide(missing, async (s) => void (await writeStandup(orgId, s.agentId, s.period, s.key, false)));
    }
  } catch (err) {
    console.error('agent tick failed', err);
  } finally {
    ticking = false;
  }
}
