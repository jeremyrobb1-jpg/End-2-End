-- 005_review: nothing becomes the published version of a skill until a
-- reviewer approves it.
--
-- A version is pending, approved, rejected, or superseded (a pending version
-- overtaken when a newer one was approved). skills.published_version points
-- at the approved version that is live.

alter table versions
  add column status       text not null default 'approved'
    check (status in ('pending', 'approved', 'rejected', 'superseded')),
  add column reviewed_by  uuid references users(id) on delete set null,
  add column reviewed_at  timestamptz,
  add column review_note  text not null default '',
  add column rollback_of  integer;

-- Versions imported before review existed stay live; new ones start pending.
alter table versions alter column status set default 'pending';

alter table skills add column published_version integer;

-- Data fix-up needs to see every org's rows, so lift the force for this one statement.
alter table skills no force row level security;
alter table versions no force row level security;
update skills s
   set published_version = (select max(v.number) from versions v where v.skill_id = s.id);
alter table versions force row level security;
alter table skills force row level security;

-- On by default: the person who proposed a version cannot approve it.
alter table orgs add column require_second_approver boolean not null default true;
