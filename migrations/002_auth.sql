-- 002_auth: password sign-in for the master admin, until Microsoft SSO.
--
-- Password hashes live apart from users so that org members, who can read
-- each other's user rows, can never read a hash.

create table user_credentials (
  user_id        uuid primary key references users(id) on delete cascade,
  password_hash  text not null,
  updated_at     timestamptz not null default now()
);

create table sessions (
  token_hash  text primary key,           -- sha-256 of the cookie value; the value itself is never stored
  user_id     uuid not null references users(id) on delete cascade,
  org_id      uuid not null references orgs(id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index sessions_user_idx on sessions (user_id);

alter table user_credentials enable row level security;
alter table user_credentials force  row level security;
alter table sessions         enable row level security;
alter table sessions         force  row level security;

-- Reachable only by the sign-in code path (system mode) or by the owner.
-- Never by other members of the org.
create policy credentials_owner on user_credentials for all
  using (app.is_system() or user_id = app.user_id())
  with check (app.is_system() or user_id = app.user_id());

create policy sessions_owner on sessions for all
  using (app.is_system() or user_id = app.user_id())
  with check (app.is_system() or user_id = app.user_id());
