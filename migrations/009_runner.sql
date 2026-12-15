-- 009_runner: the local runner. A desktop extension syncs published skills and
-- runs them on a person's own computer. end2end is told that a run happened
-- and how it went. It is never sent the data.

alter table audit_events drop constraint audit_events_source_check;
alter table audit_events add constraint audit_events_source_check
  check (source in ('web', 'mcp', 'api', 'system', 'runner'));

-- One row per run reported by a runner: counts, names and timings only.
create table job_runs (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  user_id        uuid references users(id) on delete set null,
  skill_id       uuid references skills(id) on delete set null,
  skill_name     text not null,
  skill_version  integer not null,
  fingerprint    text,                          -- of the skill files the runner actually used
  matches_published boolean not null,            -- did that fingerprint equal the approved version's
  job_name       text not null,
  period         text,
  status         text not null check (status in ('succeeded', 'failed')),
  started_at     timestamptz not null,
  duration_ms    integer not null,
  computer       text not null default '',
  sources        jsonb not null default '[]'::jsonb,   -- [{name, kind, rows}]
  outputs        jsonb not null default '[]'::jsonb,   -- file names only
  error          text,
  reported_at    timestamptz not null default now()
);
create index job_runs_org_idx on job_runs (org_id, started_at desc);

alter table job_runs enable row level security;
alter table job_runs force  row level security;
create policy job_runs_tenant on job_runs for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
