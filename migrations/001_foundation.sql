-- 001_foundation: tenants, people, roles, audit log, and the row-level
-- security pattern every later table must follow.
--
-- How isolation works
--   The server opens a transaction and sets two transaction-local settings:
--     app.user_id  who is acting
--     app.org_id   which org they are acting in (set only by app.enter_org,
--                  which refuses unless the user is a member)
--   Every table has RLS ENABLED and FORCED, so the policies apply even to the
--   role that owns the tables. A query that forgets its WHERE clause still
--   returns only the current org's rows; a query with no context returns none.
--
--   app.system is a third setting used only by provisioning code paths
--   (creating an org, creating a user at sign-in). It opens orgs, users and
--   memberships and nothing else.

create schema if not exists app;

create or replace function app.user_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

create or replace function app.org_id() returns uuid
language sql stable as $$
  select nullif(current_setting('app.org_id', true), '')::uuid
$$;

create or replace function app.is_system() returns boolean
language sql stable as $$
  select coalesce(current_setting('app.system', true), '') = 'on'
$$;

-- ---------------------------------------------------------------- tables

create table orgs (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  slug        text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  created_at  timestamptz not null default now()
);

create table users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique check (email = lower(email)),
  display_name  text not null,
  created_at    timestamptz not null default now()
);

create table memberships (
  org_id      uuid not null references orgs(id) on delete cascade,
  user_id     uuid not null references users(id) on delete cascade,
  role        text not null check (role in ('admin', 'maintainer', 'contributor', 'viewer')),
  created_at  timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index memberships_user_idx on memberships (user_id);

create table teams (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  name        text not null,
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

create table audit_events (
  id             bigint generated always as identity primary key,
  -- No cascade on purpose: history outlives the rows it describes. An org or
  -- user that has audit history is deactivated, not hard-deleted.
  org_id         uuid not null references orgs(id),
  actor_user_id  uuid references users(id),
  action         text not null,
  target_type    text,
  target_id      text,
  source         text not null check (source in ('web', 'mcp', 'api', 'system')),
  detail         jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);
create index audit_events_org_time_idx on audit_events (org_id, created_at desc);

-- ------------------------------------------------------- entering an org

-- The only way app.org_id gets set. Returns the caller's role in the org.
create or replace function app.enter_org(p_org uuid) returns text
language plpgsql as $$
declare
  v_role text;
begin
  if app.user_id() is null then
    raise exception 'no acting user set' using errcode = '42501';
  end if;
  select m.role into v_role
    from memberships m
   where m.user_id = app.user_id() and m.org_id = p_org;
  if v_role is null then
    raise exception 'user is not a member of this org' using errcode = '42501';
  end if;
  perform set_config('app.org_id', p_org::text, true);
  return v_role;
end;
$$;

-- -------------------------------------------------------------- policies

alter table orgs         enable row level security;
alter table orgs         force  row level security;
alter table users        enable row level security;
alter table users        force  row level security;
alter table memberships  enable row level security;
alter table memberships  force  row level security;
alter table teams        enable row level security;
alter table teams        force  row level security;
alter table audit_events enable row level security;
alter table audit_events force  row level security;

-- memberships: your own rows, plus everyone in the org you have entered.
-- This policy must not query any table, or orgs/users policies would recurse.
create policy memberships_read on memberships for select
  using (app.is_system() or user_id = app.user_id() or org_id = app.org_id());
create policy memberships_insert on memberships for insert
  with check (app.is_system() or org_id = app.org_id());
create policy memberships_update on memberships for update
  using (org_id = app.org_id()) with check (org_id = app.org_id());
create policy memberships_delete on memberships for delete
  using (org_id = app.org_id());

-- orgs: the ones you belong to.
create policy orgs_read on orgs for select
  using (app.is_system()
         or id in (select m.org_id from memberships m where m.user_id = app.user_id()));
create policy orgs_insert on orgs for insert
  with check (app.is_system());
create policy orgs_update on orgs for update
  using (id = app.org_id()) with check (id = app.org_id());

-- users: yourself, plus members of the org you have entered.
create policy users_read on users for select
  using (app.is_system()
         or id = app.user_id()
         or id in (select m.user_id from memberships m where m.org_id = app.org_id()));
create policy users_insert on users for insert
  with check (app.is_system());
create policy users_update on users for update
  using (id = app.user_id()) with check (id = app.user_id());

-- teams: the standard tenant pattern. Every org-owned table added later
-- copies exactly this.
create policy teams_tenant on teams for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());

-- audit_events: read and append within the org. No update or delete policy
-- exists, and the statement-level triggers below reject any attempt outright,
-- including ones that would match no rows.
create policy audit_read on audit_events for select
  using (org_id = app.org_id());
create policy audit_append on audit_events for insert
  with check (org_id = app.org_id());

create or replace function app.audit_is_append_only() returns trigger
language plpgsql as $$
begin
  raise exception 'audit_events is append-only' using errcode = '42501';
end;
$$;

create trigger audit_no_update_delete
  before update or delete on audit_events
  for each statement execute function app.audit_is_append_only();

create trigger audit_no_truncate
  before truncate on audit_events
  for each statement execute function app.audit_is_append_only();
