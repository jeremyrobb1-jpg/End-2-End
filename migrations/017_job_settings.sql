-- 017_job_settings: changes to a job made on the website.
--
-- A job lives in a file on the runner machine. This table holds what an admin
-- or maintainer asked to change from the website: when it runs, whether it is
-- paused, how often it is checked, and which members are told by email. The
-- machine fetches these at its next check-in and applies what its own job file
-- allows. Recipients are members and groups, by id: no address is stored here
-- that end2end does not already hold for sign-in.

create table job_settings (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  computer    text not null,
  job_name    text not null,
  schedule    jsonb,
  paused      boolean not null default false,
  check_every text check (check_every in ('daily', 'weekly', 'monthly')),
  tell        jsonb not null default '[]',
  rev         integer not null default 1,
  updated_by  uuid references users(id) on delete set null,
  updated_at  timestamptz not null default now(),
  unique (org_id, computer, job_name)
);

alter table job_settings enable row level security;
alter table job_settings force  row level security;
create policy job_settings_tenant on job_settings for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
