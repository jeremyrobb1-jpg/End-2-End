-- 011_unattended: runs that happen with nobody present. A runner on an
-- always-on company machine follows a schedule, signs in to the AI vendor
-- without an API key, and reports the same summary a person's run does.

-- How a run was started, which model did the work, and how much it used.
alter table job_runs add column trigger    text not null default 'person' check (trigger in ('person', 'schedule'));
alter table job_runs add column model      text;
alter table job_runs add column tokens_in  integer;
alter table job_runs add column tokens_out integer;

-- Keyless sign-in to a vendor. Every column is an identifier the company's
-- admin copies from their own consoles. None of them is a secret: on their own
-- they open nothing, because the vendor only honours them together with an
-- identity token that the company's own machine gets from the company's own
-- identity provider.
create table vendor_federation (
  org_id              uuid not null references orgs(id) on delete cascade,
  vendor              text not null check (vendor in ('anthropic')),
  identity_source     text not null check (identity_source in ('azure', 'token_file')),
  audience            text not null default '',   -- azure: the app registration tokens are requested for
  identity_client_id  text not null default '',   -- azure: which user-assigned identity, when there are several
  organization_id     text not null,
  federation_rule_id  text not null,
  service_account_id  text not null default '',
  workspace_id        text not null default '',
  model               text not null,
  updated_by          uuid references users(id) on delete set null,
  updated_at          timestamptz not null default now(),
  primary key (org_id, vendor)
);

-- One row per machine running the unattended runner: when it last checked in
-- and what it has scheduled. Job names and times only.
create table runners (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references orgs(id) on delete cascade,
  user_id       uuid references users(id) on delete set null,   -- who signed the machine in
  computer      text not null,
  version       text not null default '',
  keyless       text not null default '',    -- 'ok', or why the last keyless sign-in check failed
  jobs          jsonb not null default '[]'::jsonb,  -- [{name, skill, schedule, next_run_at, last_run_at, last_status}]
  started_at    timestamptz,
  last_seen_at  timestamptz not null default now(),
  unique (org_id, computer)
);

alter table vendor_federation enable row level security;
alter table vendor_federation force  row level security;
alter table runners           enable row level security;
alter table runners           force  row level security;
create policy vendor_federation_tenant on vendor_federation for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy runners_tenant on runners for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
