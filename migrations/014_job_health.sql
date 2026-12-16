-- 014_job_health: what the health check found for each job, and what was
-- different about each run.
--
-- A runner machine looks at everything a recurring job depends on (its data's
-- shape, the model, the skill, the files it carries forward) and reports what
-- changed since the job's last good run. As with runs, what arrives here is
-- names of sources and counts. Column names, folders and values stay on the
-- machine.

create table job_checks (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references orgs(id) on delete cascade,
  user_id          uuid references users(id) on delete set null,
  computer         text not null default '',
  job_name         text not null,
  skill_name       text not null default '',
  status           text not null check (status in ('ok', 'flagged')),
  trigger          text not null default 'schedule' check (trigger in ('schedule', 'person')),
  compared_with    text,
  findings         jsonb not null default '[]',
  checked_at       timestamptz not null,
  created_at       timestamptz not null default now()
);
create index job_checks_latest_idx on job_checks (org_id, job_name, computer, checked_at desc);

alter table job_checks enable row level security;
alter table job_checks force  row level security;
create policy job_checks_tenant on job_checks for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());

-- What was different about a run compared with the job's last good run. The run went ahead.
alter table job_runs add column flags jsonb not null default '[]';
