-- Trying a failed scheduled run again. Each try is its own run. A run says which try it
-- was, out of how many, and when the next one will start if there is one. A job's
-- settings from the website can say how many more tries and how long to wait.

alter table job_runs add column attempt  smallint not null default 1 check (attempt between 1 and 20);
alter table job_runs add column tries    smallint not null default 1 check (tries between 1 and 20);
alter table job_runs add column retry_at timestamptz;

alter table job_settings add column retry jsonb;
