-- 006_assistants: letting Claude and ChatGPT connect as a specific person.
--
-- The assistant goes through a standard OAuth sign-in: it registers itself,
-- the person approves the connection in the browser, and the assistant gets
-- a token tied to that person and org. Every tool call then runs under the
-- same row-level security as that person's own browser session.
--
-- These tables hold protocol state, not org data. Only the sign-in code path
-- (system mode) reaches them, except that a person can see and end their own
-- connections.

create table oauth_clients (
  client_id   text primary key,
  info        jsonb not null,
  created_at  timestamptz not null default now()
);

-- A sign-in the person has not yet approved or declined.
create table oauth_requests (
  id              text primary key,
  client_id       text not null references oauth_clients(client_id) on delete cascade,
  redirect_uri    text not null,
  code_challenge  text not null,
  state           text,
  scopes          text[] not null default '{}',
  resource        text,
  expires_at      timestamptz not null
);

-- One row per approved connection: "Claude, connected by Rae".
create table oauth_grants (
  id            uuid primary key default gen_random_uuid(),
  client_id     text not null references oauth_clients(client_id) on delete cascade,
  user_id       uuid not null references users(id) on delete cascade,
  org_id        uuid not null references orgs(id) on delete cascade,
  scopes        text[] not null default '{}',
  resource      text,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz
);
create index oauth_grants_user_idx on oauth_grants (user_id);

-- Single-use codes, stored hashed, exchanged once for tokens.
create table oauth_codes (
  code_hash       text primary key,
  client_id       text not null references oauth_clients(client_id) on delete cascade,
  user_id         uuid not null references users(id) on delete cascade,
  org_id          uuid not null references orgs(id) on delete cascade,
  redirect_uri    text not null,
  code_challenge  text not null,
  scopes          text[] not null default '{}',
  resource        text,
  expires_at      timestamptz not null
);

-- Access and refresh tokens, stored hashed. Deleting the grant deletes them.
create table oauth_tokens (
  token_hash  text primary key,
  kind        text not null check (kind in ('access', 'refresh')),
  grant_id    uuid not null references oauth_grants(id) on delete cascade,
  expires_at  timestamptz not null
);
create index oauth_tokens_grant_idx on oauth_tokens (grant_id);

alter table oauth_clients  enable row level security;
alter table oauth_clients  force  row level security;
alter table oauth_requests enable row level security;
alter table oauth_requests force  row level security;
alter table oauth_grants   enable row level security;
alter table oauth_grants   force  row level security;
alter table oauth_codes    enable row level security;
alter table oauth_codes    force  row level security;
alter table oauth_tokens   enable row level security;
alter table oauth_tokens   force  row level security;

create policy oauth_clients_system  on oauth_clients  for all using (app.is_system()) with check (app.is_system());
create policy oauth_requests_system on oauth_requests for all using (app.is_system()) with check (app.is_system());
create policy oauth_codes_system    on oauth_codes    for all using (app.is_system()) with check (app.is_system());
create policy oauth_tokens_system   on oauth_tokens   for all using (app.is_system()) with check (app.is_system());

create policy oauth_grants_owner on oauth_grants for all
  using (app.is_system() or user_id = app.user_id())
  with check (app.is_system());
