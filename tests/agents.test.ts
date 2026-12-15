// Agents: created with a role and an avatar, given tasks on a cadence, talked to,
// and asked for standups. The vendor is a stand-in, so nothing leaves the machine.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { freshDatabase } from './helpers.js';

process.env.SECRETS_KEY ??= 'test-secrets-key-0000000000000000';
const pool = await freshDatabase();
const { createApp } = await import('../src/server/app.js');
const { resetThrottleForTests } = await import('../src/server/auth.js');
const { setVendorFetch } = await import('../src/server/vendors.js');
const { backgroundSettled } = await import('../src/server/background.js');
const { agentTick, localParts, nextRun } = await import('../src/server/agents.js');
const { withOrgJob } = await import('../src/server/db.js');
const app = createApp();
after(() => pool.end());

const { fake, fakeVendorFetch } = await import('./fake-vendors.js');
setVendorFetch(fakeVendorFetch);

const pw = () => randomBytes(12).toString('base64url');
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const send = (who: string, method: string, path: string, body?: unknown) =>
  app.request(path, { method, headers: { cookie: who, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (res: Response) => res.json();
const member = async (admin: string, name: string, email: string, role: string) => {
  const start = pw(), own = pw();
  assert.equal((await send(admin, 'POST', '/api/members', { name, email, role, password: start })).status, 201);
  const first = cookieOf(await send('', 'POST', '/api/auth/login', { email, password: start }));
  assert.equal((await send(first, 'POST', '/api/auth/password', { current: start, next: own })).status, 200);
  const cookie = cookieOf(await send('', 'POST', '/api/auth/login', { email, password: own }));
  resetThrottleForTests();
  return cookie;
};

let admin = '', contributor = '', viewer = '', orgId = '', skillId = '', agentId = '', dailyTask = '';
const prompts: string[] = [];
const agent = async (who = admin) => json(await send(who, 'GET', `/api/agents/${agentId}`));
const inOrg = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await withOrgJob(orgId, (c) => c.query<T>(sql, params))).rows;

test('setup: an organization with a published skill and three roles', async () => {
  admin = cookieOf(await send('', 'POST', '/api/auth/setup', { orgName: 'Copperline', name: 'Dana Okafor', email: 'dana@copperline.test', password: pw() }));
  resetThrottleForTests();
  await send(admin, 'PATCH', '/api/org', { requireSecondApprover: false });
  orgId = (await json(await send(admin, 'GET', '/api/me'))).org.id;
  contributor = await member(admin, 'Sam Rivera', 'sam@copperline.test', 'contributor');
  viewer = await member(admin, 'Vi Viewer', 'vi@copperline.test', 'viewer');
  const imported = await json(await app.request('/api/skills/import', {
    method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' },
    body: zipSync({ 'SKILL.md': strToU8('---\nname: variance-notes\ndescription: Writes variance notes.\n---\nAlways lead with the largest variance.\n'), 'scripts/run.py': strToU8('print("never shown to an agent")\n') }),
  }));
  skillId = imported.skillId;
  assert.equal((await send(admin, 'POST', `/api/skills/${skillId}/versions/1/approve`, {})).status, 200);
  await backgroundSettled();
  fake.answer = (_model, prompt) => {
    prompts.push(prompt);
    if (prompt.includes('Write your')) return 'Done\n- Flash report written.\nNext\n- Flash report (daily)\nBlocked\n- Nothing';
    if (prompt.includes('Person:')) return 'I finished the flash report this morning.';
    return 'Flash report: revenue is up 11% against budget.';
  };
});

test('an agent needs a connected vendor, a listed model and a published skill', async () => {
  const make = (body: Record<string, unknown>, who = admin) => send(who, 'POST', '/api/agents', { name: 'Penny', role: 'Writes the daily flash report.', avatar: 'a3', vendor: 'anthropic', model: 'claude-sonnet-5-5', ...body });
  const before = await make({});
  assert.equal(before.status, 403);
  assert.match((await json(before)).error, /is not connected/);
  assert.equal((await send(admin, 'PUT', '/api/vendors/anthropic/key', { apiKey: fake.keys.anthropic })).status, 200);

  assert.equal((await make({}, contributor)).status, 403, 'a contributor cannot create agents');
  assert.equal((await make({ model: 'made-up-model' })).status, 400);
  assert.equal((await make({ avatar: 'https://example.com/a.png' })).status, 400, 'avatars are picked from the built-in set');
  assert.equal((await make({ name: '' })).status, 400);
  assert.equal((await make({ skillIds: ['00000000-0000-4000-8000-000000000000'] })).status, 400);
  assert.equal((await make({ timezone: 'Mars/Olympus' })).status, 400);

  const made = await make({ skillIds: [skillId], timezone: 'America/Chicago' });
  assert.equal(made.status, 201);
  agentId = (await json(made)).id;
  assert.equal((await make({ name: 'penny' })).status, 403, 'names are unique');

  const list = await json(await send(viewer, 'GET', '/api/agents'));
  assert.equal(list.agents.length, 1);
  assert.equal(list.agents[0].avatar, 'a3');
  assert.equal(list.canManage, false);
  assert.deepEqual(list.vendors.map((v: { vendor: string }) => v.vendor), ['anthropic']);
  const a = (await agent()).agent;
  assert.deepEqual([a.standup_hour, a.standup_daily, a.standup_weekly, a.standup_monthly, a.timezone], [8, true, true, false, 'America/Chicago']);
});

test('a task runs on the next tick, with the role and the skill text but not the scripts', async () => {
  assert.equal((await send(contributor, 'POST', `/api/agents/${agentId}/tasks`, { title: 'Flash report', cadence: 'daily' })).status, 403);
  assert.equal((await send(admin, 'POST', `/api/agents/${agentId}/tasks`, { title: 'Flash report', cadence: 'hourly' })).status, 400);
  const made = await send(admin, 'POST', `/api/agents/${agentId}/tasks`, { title: 'Flash report', instructions: 'Summarize yesterday in three lines.', cadence: 'daily' });
  assert.equal(made.status, 201);
  dailyTask = (await json(made)).id;
  fake.systems.length = 0;
  await agentTick();
  const seen = await agent();
  assert.equal(seen.work.length, 1);
  assert.equal(seen.work[0].body, 'Flash report: revenue is up 11% against budget.');
  assert.equal(seen.work[0].task_title, 'Flash report');
  const system = fake.systems.at(-1)!;
  assert.match(system, /You are Penny, an agent working for Copperline/);
  assert.match(system, /Writes the daily flash report/);
  assert.match(system, /Always lead with the largest variance/);
  assert.ok(!system.includes('never shown to an agent'), 'scripts are not given to the agent');
  assert.match(prompts.find((p) => p.includes('Your task: Flash report'))!, /Summarize yesterday in three lines/);

  const task = seen.tasks[0];
  assert.equal(task.status, 'active');
  const gap = new Date(task.next_run_at).getTime() - Date.now();
  assert.ok(gap > 23.9 * 3600_000 && gap <= 24 * 3600_000, 'a daily task is next due a day later');
  const calls = prompts.length;
  await agentTick();
  assert.equal(prompts.filter((p) => p.includes('Your task:')).length, 1, 'it does not run again until it is due');
  assert.ok(prompts.length >= calls);
});

test('due tasks from several agents run side by side, and a one-off task finishes', async () => {
  const second = (await json(await send(admin, 'POST', '/api/agents', { name: 'Otto', role: 'Chases open items.', avatar: 'a5', vendor: 'anthropic', model: 'claude-haiku-5-5' }))).id;
  for (const title of ['Open items list', 'Reminder draft']) assert.equal((await send(admin, 'POST', `/api/agents/${second}/tasks`, { title, cadence: 'once' })).status, 201);
  assert.equal((await send(admin, 'POST', `/api/agents/${agentId}/tasks`, { title: 'Weekly recap', cadence: 'weekly' })).status, 201);
  let running = 0, most = 0;
  const answer = fake.answer;
  const realFetch = fakeVendorFetch;
  setVendorFetch(async (input, init) => {
    const isModel = String(input).endsWith('/messages');
    if (isModel) most = Math.max(most, ++running);
    if (isModel) await new Promise((r) => setTimeout(r, 40));
    try {
      return await realFetch(input, init);
    } finally {
      if (isModel) running--;
    }
  });
  await agentTick();
  setVendorFetch(fakeVendorFetch);
  fake.answer = answer;
  assert.ok(most >= 2, `tasks overlapped (${most} at once)`);
  const otto = await json(await send(admin, 'GET', `/api/agents/${second}`));
  assert.deepEqual(otto.tasks.map((t: { status: string; next_run_at: string | null }) => [t.status, t.next_run_at]), [['done', null], ['done', null]]);
  assert.equal(otto.work.length, 2);
  assert.equal((await agent()).work.length, 2);
});

test('a vendor outage is recorded as a problem; a failed one-off task is paused, not retried', async () => {
  const id = (await json(await send(admin, 'POST', `/api/agents/${agentId}/tasks`, { title: 'One-off check', cadence: 'once' }))).id;
  fake.down = true;
  await agentTick();
  fake.down = false;
  const seen = await agent();
  const task = seen.tasks.find((t: { id: string }) => t.id === id);
  assert.equal(task.status, 'paused');
  assert.equal(seen.work.at(-1).kind, 'problem');
  const before = prompts.length;
  await agentTick();
  assert.equal(prompts.length, before, 'nothing is retried by itself');
  assert.equal((await send(admin, 'DELETE', `/api/agent-tasks/${id}`, {})).status, 200);
});

test('run now, pause and resume', async () => {
  assert.equal((await send(viewer, 'POST', `/api/agent-tasks/${dailyTask}/run`, {})).status, 403);
  assert.deepEqual(await json(await send(contributor, 'POST', `/api/agent-tasks/${dailyTask}/run`, {})), { started: true });
  await backgroundSettled();
  assert.equal((await agent()).work.filter((w: { task_title: string }) => w.task_title === 'Flash report').length, 2);
  assert.equal((await send(admin, 'PATCH', `/api/agent-tasks/${dailyTask}`, { status: 'paused' })).status, 200);
  await withOrgJob(orgId, (db) => db.query(`update agent_tasks set next_run_at = now() - interval '1 hour' where id = $1`, [dailyTask]));
  const before = prompts.length;
  await agentTick();
  assert.equal(prompts.filter((p) => p.includes('Your task: Flash report')).length, 2, 'a paused task does not run');
  assert.ok(prompts.length >= before);
  assert.equal((await send(admin, 'PATCH', `/api/agent-tasks/${dailyTask}`, { status: 'active' })).status, 200);
  await agentTick();
  assert.equal(prompts.filter((p) => p.includes('Your task: Flash report')).length, 3, 'resuming runs it once, not once per missed day');
});

test('talking to an agent: it answers from its tasks and recent work, and the conversation is kept', async () => {
  assert.equal((await send(viewer, 'POST', `/api/agents/${agentId}/chat`, { text: 'hello' })).status, 403);
  assert.equal((await send(contributor, 'POST', `/api/agents/${agentId}/chat`, { text: '' })).status, 400);
  const res = await json(await send(contributor, 'POST', `/api/agents/${agentId}/chat`, { text: 'What did you get done today?' }));
  assert.deepEqual(res, { ok: true, reply: 'I finished the flash report this morning.' });
  const sent = prompts.at(-1)!;
  assert.match(sent, /Your current tasks: Flash report \(daily\); Weekly recap \(weekly\)/);
  assert.match(sent, /Your most recent work:[\s\S]*revenue is up 11%/);
  assert.match(sent, /Person: What did you get done today\?/);
  await send(contributor, 'POST', `/api/agents/${agentId}/chat`, { text: 'Thanks.' });
  assert.match(prompts.at(-1)!, /The conversation so far:[\s\S]*Person: What did you get done today\?[\s\S]*Penny: I finished the flash report/);
  const chat = (await agent(viewer)).chat;
  assert.deepEqual(chat.map((m: { kind: string; person: string | null }) => [m.kind, m.person]), [['said', 'Sam Rivera'], ['reply', null], ['said', 'Sam Rivera'], ['reply', null]]);
  fake.down = true;
  const failed = await json(await send(contributor, 'POST', `/api/agents/${agentId}/chat`, { text: 'Still there?' }));
  fake.down = false;
  assert.equal(failed.ok, false);
});

test('standups: on demand, on the morning clock once per day, and only when there is work to report', async () => {
  assert.equal((await send(admin, 'POST', `/api/agents/${agentId}/standup`, { period: 'hourly' })).status, 400);
  assert.equal((await send(viewer, 'POST', `/api/agents/${agentId}/standup`, { period: 'daily' })).status, 403);
  await withOrgJob(orgId, (db) => db.query(`delete from agent_entries where kind = 'standup'`));
  assert.deepEqual(await json(await send(contributor, 'POST', `/api/agents/${agentId}/standup`, { period: 'weekly' })), { written: true });
  const log = prompts.at(-1)!;
  assert.match(log, /Write your weekly standup/);
  assert.match(log, /Finished "Flash report": Flash report: revenue is up 11%/);
  assert.match(log, /PROBLEM on "One-off check"/);
  assert.match((await agent()).standups.at(-1).body, /^Done\n/);

  // The clock: nothing before the agent's standup hour, one daily standup after it, none twice.
  await withOrgJob(orgId, (db) => db.query(`delete from agent_entries where kind = 'standup'`));
  const count = async () => (await inOrg<{ n: number }>(`select count(*)::int as n from agent_entries where kind = 'standup' and agent_id = $1 and period_key is not null`, [agentId]))[0]!.n;
  const chicago = (hour: number) => new Date(Date.UTC(2026, 11, 16, hour + 6));   // a Wednesday in December: Chicago is UTC-6
  await withOrgJob(orgId, (db) => db.query(`update agent_tasks set next_run_at = '2027-06-01'`));
  await agentTick(chicago(7));
  assert.equal(await count(), 0, 'not before 8 in the morning, Chicago time');
  await agentTick(chicago(8));
  assert.equal(await count(), 1);
  await agentTick(chicago(9));
  assert.equal(await count(), 1, 'one daily standup per day');
  const keys = await inOrg<{ period: string; period_key: string }>(`select period, period_key from agent_entries where kind = 'standup' and agent_id = $1`, [agentId]);
  assert.deepEqual(keys, [{ period: 'daily', period_key: '2026-12-16' }]);

  // Settings change the schedule: daily off, monthly on, and the first of the month brings a monthly one.
  assert.equal((await send(admin, 'PATCH', `/api/agents/${agentId}`, { standupDaily: false, standupMonthly: true, standupHour: 6 })).status, 200);
  await agentTick(new Date(Date.UTC(2027, 0, 1, 13)));
  const after = await inOrg<{ period: string; period_key: string }>(`select period, period_key from agent_entries where kind = 'standup' and agent_id = $1 order by created_at`, [agentId]);
  assert.deepEqual(after.at(-1), { period: 'monthly', period_key: '2027-01' });
  assert.equal(after.filter((s) => s.period === 'daily').length, 1);

  // An agent with nothing done writes no scheduled standup, and says so plainly when asked.
  const idle = (await json(await send(admin, 'POST', '/api/agents', { name: 'Idle', role: 'Waits.', vendor: 'anthropic', model: 'claude-haiku-5-5' }))).id;
  const before = prompts.length;
  await agentTick(chicago(10));
  assert.equal((await inOrg(`select 1 from agent_entries where agent_id = $1`, [idle])).length, 0);
  assert.deepEqual(await json(await send(admin, 'POST', `/api/agents/${idle}/standup`, { period: 'daily' })), { written: true });
  assert.equal(prompts.length, before, 'no model call when there is nothing to summarize');
  assert.match((await json(await send(admin, 'GET', `/api/agents/${idle}`))).standups[0].body, /Nothing to report/);
});

test('settings: rename, new avatar, pause; a paused agent does no scheduled work', async () => {
  assert.equal((await send(contributor, 'PATCH', `/api/agents/${agentId}`, { name: 'Penelope' })).status, 403);
  assert.equal((await send(admin, 'PATCH', `/api/agents/${agentId}`, { name: 'Penelope', avatar: 'a7', role: 'Writes the flash report and the weekly recap.', paused: true })).status, 200);
  const a = (await agent()).agent;
  assert.deepEqual([a.name, a.avatar, a.paused], ['Penelope', 'a7', true]);
  await withOrgJob(orgId, (db) => db.query(`update agent_tasks set next_run_at = now() - interval '1 minute' where agent_id = $1 and status = 'active'`, [agentId]));
  const tasksRun = () => prompts.filter((p) => p.includes('Your task:')).length;
  const before = tasksRun();
  await agentTick();
  assert.equal(tasksRun(), before, 'a paused agent runs nothing');
  assert.equal((await send(admin, 'PATCH', `/api/agents/${agentId}`, { paused: false })).status, 200);
});

test('another organization sees no agents, and deleting an agent removes its tasks and history', async () => {
  const home = (await json(await send(admin, 'GET', '/api/orgs'))).current;
  assert.ok((await send(admin, 'POST', '/api/orgs', { name: 'Other Co' })).status < 300);
  assert.deepEqual((await json(await send(admin, 'GET', '/api/agents'))).agents, []);
  assert.equal((await send(admin, 'GET', `/api/agents/${agentId}`)).status, 404);
  assert.equal((await send(admin, 'POST', `/api/agents/${agentId}/chat`, { text: 'hi' })).status, 404);
  assert.equal((await send(admin, 'PATCH', `/api/agent-tasks/${dailyTask}`, { status: 'paused' })).status, 404);
  assert.ok((await send(admin, 'POST', '/api/orgs/switch', { orgId: home })).status < 300);

  assert.equal((await send(contributor, 'DELETE', `/api/agents/${agentId}`, {})).status, 403);
  assert.equal((await send(admin, 'DELETE', `/api/agents/${agentId}`, {})).status, 200);
  assert.equal((await inOrg('select 1 from agent_tasks where agent_id = $1', [agentId])).length, 0);
  assert.equal((await inOrg('select 1 from agent_entries where agent_id = $1', [agentId])).length, 0);
  const activity = JSON.stringify(await json(await send(admin, 'GET', '/api/activity?limit=200')));
  for (const action of ['agent.created', 'agent.task_added', 'agent.task_ran', 'agent.task_failed', 'agent.updated', 'agent.deleted']) assert.ok(activity.includes(action), action);
});

test('the calendar helpers', () => {
  assert.deepEqual(localParts('America/Chicago', new Date('2026-12-15T05:30:00Z')).keys, { daily: '2026-12-14', weekly: '2026-W51', monthly: '2026-12' });
  assert.equal(localParts('America/Chicago', new Date('2026-12-15T05:30:00Z')).hour, 23);
  assert.equal(localParts('UTC', new Date('2027-01-01T00:00:00Z')).keys.weekly, '2026-W53');
  assert.equal(localParts('UTC', new Date('2026-12-14T12:00:00Z')).weekday, 1);
  assert.equal(nextRun('once', new Date()), null);
  assert.equal(nextRun('monthly', new Date('2026-01-31T09:00:00Z'), new Date('2026-01-31T09:00:01Z'))!.toISOString().slice(0, 7), '2026-03');
  assert.equal(nextRun('daily', new Date('2026-12-01T09:00:00Z'), new Date('2026-12-15T10:00:00Z'))!.toISOString(), '2026-12-16T09:00:00.000Z');
});

test('a live link is a pointer skill: the real name and description, and an order to fetch the current version from end2end', async () => {
  const { unzipSync, strFromU8 } = await import('fflate');
  const draft = await json(await app.request('/api/skills/import', {
    method: 'POST', headers: { cookie: admin, 'content-type': 'application/zip' },
    body: zipSync({ 'SKILL.md': strToU8('---\nname: not-published\ndescription: Waiting.\n---\nBody.\n') }),
  }));
  assert.equal((await send(admin, 'GET', `/api/skills/${draft.skillId}/export?format=live`)).status, 404, 'nothing to point at until a version is published');
  const res = await send(viewer, 'GET', `/api/skills/${skillId}/export?format=live`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition')!, /variance-notes-live\.skill/);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(files), ['variance-notes/SKILL.md']);
  const text = strFromU8(files['variance-notes/SKILL.md']!);
  assert.match(text, /^---\nname: variance-notes\ndescription: "Writes variance notes\."\n---\n/);
  assert.match(text, /`get_skill` tool with the name `variance-notes`/);
  assert.match(text, /connector address: http:\/\/localhost\/mcp/);
  assert.ok(!text.includes('Always lead with the largest variance'), 'the pointer carries none of the instructions');

  // A full copy goes stale, so only the people who look after the library can take one.
  for (const who of [viewer, contributor]) {
    const refused = await send(who, 'GET', `/api/skills/${skillId}/export`);
    assert.equal(refused.status, 403);
    assert.match((await json(refused)).error, /a copy does not update/);
  }
  assert.equal((await send(admin, 'GET', `/api/skills/${skillId}/export?format=skill`)).status, 200);
});
