-- 008_vendors: pushing published skills to the vendors' APIs, noticing when
-- what is there no longer matches, and re-running saved tests when a vendor
-- releases a new model.

-- One row per org per vendor. The API key is stored encrypted (AES-256-GCM,
-- key held outside the database); key_hint is its last four characters.
create table vendor_accounts (
  org_id            uuid not null references orgs(id) on delete cascade,
  vendor            text not null check (vendor in ('anthropic', 'openai')),
  key_ciphertext    text not null,
  key_hint          text not null,
  auto_deploy       boolean not null default false,  -- push every newly approved version
  auto_test_new     boolean not null default true,   -- run tests when a new model appears
  tracked_models    text[] not null default '{}',    -- models tests are run against
  judge_model       text,                            -- model that compares an answer with the golden one
  seen_models       text[] not null default '{}',    -- every model id the vendor has listed so far
  last_checked_at   timestamptz,
  last_error        text,
  updated_at        timestamptz not null default now(),
  primary key (org_id, vendor)
);

-- Where a skill stands at one vendor.
create table deployments (
  org_id            uuid not null references orgs(id) on delete cascade,
  skill_id          uuid not null references skills(id) on delete cascade,
  vendor            text not null check (vendor in ('anthropic', 'openai')),
  vendor_skill_id   text not null,
  deployed_version  integer not null,          -- our version number that was pushed
  vendor_version    text not null,             -- the vendor's id for what we pushed
  state             text not null default 'in_sync'
    check (state in ('in_sync', 'drifted', 'missing', 'error')),
  detail            text not null default '',
  deployed_at       timestamptz not null default now(),
  checked_at        timestamptz,
  primary key (skill_id, vendor)
);

-- A saved test: a request someone would make, what a right answer must
-- (and must not) contain, and the golden answer to compare against.
create table skill_tests (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references orgs(id) on delete cascade,
  skill_id           uuid not null references skills(id) on delete cascade,
  name               text not null,
  prompt             text not null,
  must_include       text[] not null default '{}',
  must_not_include   text[] not null default '{}',
  golden             text,
  created_by         uuid references users(id) on delete set null,
  created_at         timestamptz not null default now(),
  unique (skill_id, name)
);

create table test_runs (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  test_id        uuid not null references skill_tests(id) on delete cascade,
  skill_version  integer not null,
  vendor         text not null check (vendor in ('anthropic', 'openai')),
  model          text not null,
  trigger        text not null check (trigger in ('manual', 'new_model', 'new_version')),
  status         text not null default 'running'
    check (status in ('running', 'pass', 'changed', 'failed', 'no_golden', 'error')),
  output         text,
  differences    jsonb not null default '[]'::jsonb,
  error          text,
  acknowledged   boolean not null default false,   -- someone has looked at a changed or failed result
  started_at     timestamptz not null default now(),
  finished_at    timestamptz
);
create index test_runs_test_idx on test_runs (test_id, started_at desc);
create index test_runs_attention_idx on test_runs (org_id) where status in ('changed', 'failed', 'error') and not acknowledged;

alter table vendor_accounts enable row level security;
alter table vendor_accounts force  row level security;
alter table deployments     enable row level security;
alter table deployments     force  row level security;
alter table skill_tests     enable row level security;
alter table skill_tests     force  row level security;
alter table test_runs       enable row level security;
alter table test_runs       force  row level security;

-- The background checker has to find which orgs have vendor accounts, so
-- system mode may read that one table. Everything else is tenant-only.
create policy vendor_accounts_tenant on vendor_accounts for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy vendor_accounts_system_read on vendor_accounts for select
  using (app.is_system());
create policy deployments_tenant on deployments for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy skill_tests_tenant on skill_tests for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy test_runs_tenant on test_runs for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
