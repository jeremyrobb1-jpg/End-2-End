-- 003_skills: skills stored as real files, in immutable versions.
--
-- A version is a manifest: a list of paths, each pointing at a blob by its
-- sha-256. Unchanged files are stored once per org. Every table follows the
-- tenant pattern from 001.

create table skills (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references orgs(id) on delete cascade,
  team_id        uuid references teams(id) on delete set null,
  name           text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  description    text not null default '',
  status         text not null default 'active' check (status in ('draft', 'active', 'deprecated')),
  owner_user_id  uuid references users(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (org_id, name)
);

create table blobs (
  org_id   uuid not null references orgs(id) on delete cascade,
  sha256   text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size     integer not null check (size >= 0),
  content  bytea not null,
  primary key (org_id, sha256)
);

create table versions (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references orgs(id) on delete cascade,
  skill_id        uuid not null references skills(id) on delete cascade,
  number          integer not null check (number >= 1),
  message         text not null default '',
  author_user_id  uuid references users(id) on delete set null,
  file_count      integer not null,
  total_bytes     bigint not null,
  created_at      timestamptz not null default now(),
  unique (skill_id, number)
);

create table version_files (
  org_id      uuid not null,
  version_id  uuid not null references versions(id) on delete cascade,
  path        text not null,
  sha256      text not null,
  size        integer not null,
  primary key (version_id, path),
  foreign key (org_id, sha256) references blobs (org_id, sha256)
);

-- Possible secrets found when a version was imported, kept masked.
-- Present only when the importer chose to continue past the warning.
create table version_findings (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references orgs(id) on delete cascade,
  version_id  uuid not null references versions(id) on delete cascade,
  path        text not null,
  line        integer,
  rule        text not null,
  message     text not null
);
create index version_findings_version_idx on version_findings (version_id);

alter table skills           enable row level security;
alter table skills           force  row level security;
alter table blobs            enable row level security;
alter table blobs            force  row level security;
alter table versions         enable row level security;
alter table versions         force  row level security;
alter table version_files    enable row level security;
alter table version_files    force  row level security;
alter table version_findings enable row level security;
alter table version_findings force  row level security;

create policy skills_tenant on skills for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy blobs_tenant on blobs for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy versions_tenant on versions for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy version_files_tenant on version_files for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy version_findings_tenant on version_findings for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
