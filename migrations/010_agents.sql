-- 010_agents: agents an organization sets up to do recurring written work.
-- An agent has a name, an avatar, a role and the skills it follows. People give
-- it tasks on a cadence, talk to it, and read its standups. Agents run on the
-- organization's own vendor key and produce text only: they cannot reach files,
-- data or other systems.

create table agents (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id) on delete cascade,
  name            text not null,
  avatar          text not null default 'a1',
  role            text not null default '',
  vendor          text not null check (vendor in ('anthropic', 'openai')),
  model           text not null,
  skill_ids       uuid[] not null default '{}',
  timezone        text not null default 'UTC',
  standup_hour    smallint not null default 8 check (standup_hour between 0 and 23),
  standup_daily   boolean not null default true,
  standup_weekly  boolean not null default true,
  standup_monthly boolean not null default false,
  paused          boolean not null default false,
  created_by      uuid references users(id) on delete set null,
  created_at      timestamptz not null default now()
);
create unique index agents_name_idx on agents (org_id, lower(name));

create table agent_tasks (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  agent_id      uuid not null references agents(id) on delete cascade,
  title         text not null,
  instructions  text not null default '',
  cadence       text not null check (cadence in ('once', 'daily', 'weekly', 'monthly')),
  status        text not null default 'active' check (status in ('active', 'paused', 'done')),
  next_run_at   timestamptz,
  last_run_at   timestamptz,
  running_since timestamptz,
  created_by    uuid references users(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index agent_tasks_due_idx on agent_tasks (org_id, next_run_at) where status = 'active';

-- Everything an agent and the people around it have written: chat both ways,
-- the result of each task run, standups, and problems.
create table agent_entries (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  agent_id    uuid not null references agents(id) on delete cascade,
  kind        text not null check (kind in ('said', 'reply', 'work', 'standup', 'problem')),
  period      text check (period in ('daily', 'weekly', 'monthly')),
  period_key  text,
  task_id     uuid references agent_tasks(id) on delete set null,
  task_title  text,
  user_id     uuid references users(id) on delete set null,
  body        text not null,
  created_at  timestamptz not null default now()
);
create index agent_entries_idx on agent_entries (agent_id, kind, created_at desc);
-- One scheduled standup for each agent, period and day, week or month.
create unique index agent_standup_once on agent_entries (agent_id, period, period_key) where kind = 'standup' and period_key is not null;

alter table agents        enable row level security;
alter table agents        force  row level security;
alter table agent_tasks   enable row level security;
alter table agent_tasks   force  row level security;
alter table agent_entries enable row level security;
alter table agent_entries force  row level security;
create policy agents_tenant on agents for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy agent_tasks_tenant on agent_tasks for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy agent_entries_tenant on agent_entries for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
-- The scheduler needs to know which organizations have agents. It may read that one table and nothing else.
create policy agents_system_read on agents for select
  using (app.is_system());
