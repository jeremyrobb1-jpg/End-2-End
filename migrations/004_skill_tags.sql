-- 004_skill_tags: free-form tags for finding skills in the library.
alter table skills
  add column tags text[] not null default '{}'
  check (cardinality(tags) <= 12);
create index skills_tags_idx on skills using gin (tags);
