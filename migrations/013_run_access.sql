-- 013_run_access: who is allowed to run each skill.
--
-- A skill is open to everyone in the organization (the default, and how every
-- existing skill stays), or limited to chosen groups and people. "Run" means
-- getting the skill's files through any door that leads to running it: an
-- assistant's connector, the live link, a runner, an agent, a test.

alter table skills add column run_access text not null default 'everyone'
  check (run_access in ('everyone', 'restricted'));

create table skill_run_grants (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references orgs(id) on delete cascade,
  skill_id    uuid not null references skills(id) on delete cascade,
  team_id     uuid references teams(id) on delete cascade,
  user_id     uuid references users(id) on delete cascade,
  granted_by  uuid references users(id) on delete set null,
  created_at  timestamptz not null default now(),
  -- Each row names exactly one group or one person.
  check ((team_id is null) <> (user_id is null))
);
create unique index skill_run_grants_team_idx on skill_run_grants (skill_id, team_id) where team_id is not null;
create unique index skill_run_grants_user_idx on skill_run_grants (skill_id, user_id) where user_id is not null;
create index skill_run_grants_who_idx on skill_run_grants (user_id) where user_id is not null;

alter table skill_run_grants enable row level security;
alter table skill_run_grants force  row level security;
create policy skill_run_grants_tenant on skill_run_grants for all
  using (org_id = app.org_id()) with check (org_id = app.org_id());

-- The one definition of "may this person run this skill". Every door asks this.
-- Roles do not enter into it: an admin can change the list, and that change is
-- recorded, but is not on the list by being an admin.
create or replace function app.can_run(p_skill uuid, p_user uuid) returns boolean
language sql stable as $$
  select exists (
    select 1 from skills s
     where s.id = p_skill
       and (s.run_access = 'everyone'
            or exists (select 1 from skill_run_grants g where g.skill_id = s.id and g.user_id = p_user)
            or exists (select 1 from skill_run_grants g join team_memberships m on m.team_id = g.team_id
                        where g.skill_id = s.id and m.user_id = p_user)))
$$;
