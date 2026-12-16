-- 012_record_chain: the activity record becomes tamper-evident.
--
-- Until now the record was append-only by rule: no policy allows an update or
-- a delete, and triggers reject both. That stops the application. It does not
-- stop someone with the database owner's password, which includes whoever
-- operates end2end. From here on every event carries the fingerprint of the
-- event before it, so changing or removing any event breaks every fingerprint
-- after it. An organization can also keep a seal (the newest fingerprint) on
-- its own side; a record rebuilt from scratch cannot match a seal taken earlier.

alter table audit_events add column seq bigint;
alter table audit_events add column prev_hash text;
alter table audit_events add column hash text;

-- The exact text that is fingerprinted for one event. It is handed out with
-- evidence packs so anyone can recompute the fingerprints without end2end.
create or replace function app.audit_line(p_prev text, p_seq bigint, e audit_events) returns text
language sql stable as $$
  select p_prev || '|' || p_seq::text || '|' || e.org_id::text || '|' || coalesce(e.actor_user_id::text, '') || '|' || e.action || '|' ||
         coalesce(e.target_type, '') || '|' || coalesce(e.target_id, '') || '|' || e.source || '|' || e.detail::text || '|' ||
         to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
$$;

-- Chain the events that already exist, oldest first, one chain per organization.
alter table audit_events no force row level security;
alter table audit_events disable trigger audit_no_update_delete;
do $$
declare
  r audit_events;
  v_org uuid;
  v_prev text;
  v_seq bigint;
begin
  for r in select * from audit_events order by org_id, id loop
    if v_org is distinct from r.org_id then
      v_org := r.org_id;
      v_prev := repeat('0', 64);
      v_seq := 0;
    end if;
    v_seq := v_seq + 1;
    update audit_events
       set seq = v_seq, prev_hash = v_prev, hash = encode(sha256(convert_to(app.audit_line(v_prev, v_seq, r), 'UTF8')), 'hex')
     where id = r.id
     returning hash into v_prev;
  end loop;
end $$;
alter table audit_events enable trigger audit_no_update_delete;
alter table audit_events force row level security;

alter table audit_events alter column seq set not null;
alter table audit_events alter column prev_hash set not null;
alter table audit_events alter column hash set not null;
create unique index audit_events_chain_idx on audit_events (org_id, seq);

-- Every new event is chained by the database itself, so no code path can forget.
create or replace function app.audit_chain() returns trigger
language plpgsql as $$
declare
  v_prev text;
  v_seq bigint;
begin
  -- One writer per organization at a time, so two events can never claim the same place.
  perform pg_advisory_xact_lock(hashtextextended('end2end.audit.' || new.org_id::text, 0));
  select a.hash, a.seq into v_prev, v_seq from audit_events a where a.org_id = new.org_id order by a.seq desc limit 1;
  new.seq := coalesce(v_seq, 0) + 1;
  new.prev_hash := coalesce(v_prev, repeat('0', 64));
  new.hash := encode(sha256(convert_to(app.audit_line(new.prev_hash, new.seq, new), 'UTF8')), 'hex');
  return new;
end $$;

create trigger audit_chain_insert
  before insert on audit_events
  for each row execute function app.audit_chain();

-- Recompute every fingerprint of the current organization's record and say where it first fails.
create or replace function app.audit_verify(out events bigint, out intact boolean, out broken_at bigint, out head_seq bigint, out head_hash text)
language plpgsql stable as $$
declare
  r audit_events;
  v_prev text := repeat('0', 64);
  v_expect bigint := 0;
begin
  events := 0;
  intact := true;
  broken_at := null;
  head_seq := 0;
  head_hash := v_prev;
  for r in select * from audit_events where org_id = app.org_id() order by seq loop
    v_expect := v_expect + 1;
    events := events + 1;
    if intact and (r.seq <> v_expect or r.prev_hash <> v_prev
                   or r.hash <> encode(sha256(convert_to(app.audit_line(r.prev_hash, r.seq, r), 'UTF8')), 'hex')) then
      intact := false;
      broken_at := v_expect;
    end if;
    v_prev := r.hash;
    head_seq := r.seq;
    head_hash := r.hash;
  end loop;
end $$;

-- A runner machine inside the company keeps its own seals, and reports what it
-- finds each time it checks the last one against the record held here.
alter table runners add column record_check text;
alter table runners add column record_checked_at timestamptz;
alter table runners add column record_seq bigint;
