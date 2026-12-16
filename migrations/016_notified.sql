-- 016_notified: that people were told about a run or a health check.
--
-- The runner machine sends the Teams message or the email itself, through the
-- company's own Teams and mail server. What arrives here is only that a
-- message went out, by which road, and to how many people. No addresses, no
-- message text, no reason for a failure.

alter table job_runs   add column notified jsonb not null default '[]';
alter table job_checks add column notified jsonb not null default '[]';
