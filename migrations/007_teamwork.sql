-- 007_teamwork: joining and leaving cleanly, working across several
-- organizations, team membership, and the connections a skill depends on.

-- A starting password set by an admin must be replaced at first sign-in.
-- last_org_id remembers which organization a person was last working in.
alter table user_credentials
  add column must_change  boolean not null default false,
  add column last_org_id  uuid references orgs(id) on delete set null;

create table team_memberships (
  org_id   uuid not null references orgs(id) on delete cascade,
  team_id  uuid not null references teams(id) on delete cascade,
  user_id  uuid not null references users(id) on delete cascade,
  primary key (team_id, user_id)
);
create index team_memberships_user_idx on team_memberships (user_id);

-- Outside systems a skill expects the assistant to be connected to,
-- described once per org and attached to any number of skills.
create table connections (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  name        text not null,
  address     text not null default '',
  notes       text not null default '',
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

create table skill_connections (
  org_id         uuid not null references orgs(id) on delete cascade,
  skill_id       uuid not null references skills(id) on delete cascade,
  connection_id  uuid not null references connections(id) on delete cascade,
  primary key (skill_id, connection_id)
);

alter table team_memberships  enable row level security;
alter table team_memberships  force  row level security;
alter table connections       enable row level security;
alter table connections       force  row level security;
alter table skill_connections enable row level security;
alter table skill_connections force  row level security;

create policy team_memberships_tenant on team_memberships for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy connections_tenant on connections for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy skill_connections_tenant on skill_connections for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());

-- Now that one person can belong to several organizations, tighten what a
-- membership query returns: inside an organization, only that organization's
-- memberships; with no organization entered, only your own (which is how the
-- list of your organizations and app.enter_org find them).
drop policy memberships_read on memberships;
create policy memberships_read on memberships for select
  using (
    app.is_system()
    or org_id = app.org_id()
    or (app.org_id() is null and user_id = app.user_id())
  );
