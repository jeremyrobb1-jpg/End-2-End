# end2end

One library for a company's AI skills across Claude and ChatGPT: real skill folders, versioned, reviewed, and audited.

Status: all five build steps are in place. Before go-live: Microsoft sign-in, a least-privilege database role, and a paid database plan. Sign-in is a single master admin with a password; Microsoft SSO replaces it before go-live.

## What exists

- Web service (Hono + React) and Postgres, deployed from `render.yaml`.
- Orgs, users, memberships, teams, and an append-only audit log.
- Tenant isolation by Postgres row-level security, enabled and forced on every table. The server refuses to start if the database role can bypass RLS or any table is unprotected.
- Sign-in: the first visitor creates the master admin account; after that, setup is closed. Passwords are stored as salted scrypt hashes in a table other org members cannot read. Sessions are random tokens in an HttpOnly cookie, stored hashed.
- Import: drop a skill folder, `.zip`, or `.skill`. The archive is checked for size (30 MB), file count, and unsafe paths; `SKILL.md` front matter supplies the name and description. Importing a skill that already exists adds a version; identical files add nothing.
- Secret scan on import (secretlint's recommended rules plus PEM private keys). A hit holds the import until the person removes the secret or explicitly continues. The secret itself is never stored in findings or echoed back.
- Export: any version, as `.zip` or `.skill`, byte for byte what was imported.
- Library: search across name, description, tags and owner; filter by status and tag.
- Skill page: SKILL.md rendered (front matter stripped, no remote images), a file browser for any version, version history with per-version export, and settings for status, owner, team and tags.
- Review: every import or rollback creates a pending version. Only an admin or maintainer can approve it, and by default not the person who proposed it. Approving makes it the published version; exports default to the published version. Rejecting requires a reason.
- Diff: file-level and line-level comparison between any two versions.
- Rollback: proposes a new version holding an earlier approved version's files; it goes through review like any change.
- People: an admin adds members with a starting password, changes roles, and removes members (which signs them out everywhere). The last admin cannot be demoted or removed.
- Assistant connector at `/mcp` (Model Context Protocol, streamable HTTP). Claude and ChatGPT sign in per person with OAuth: dynamic client registration, PKCE, and an approval screen in this app. Tokens are stored hashed, access tokens last an hour, refresh tokens rotate. Tools: `list_skills`, `get_skill`, `read_file`, `skill_history`, `propose_change`. A proposal is always a pending version; an assistant cannot publish, and an edit that looks like it holds a secret is refused. Assistant reads and proposals are in the audit log.
- Joining and leaving: a new member is placed in teams when added and must replace their starting password at first sign-in (nothing else works until they do). Removing a member signs them out, disconnects their assistants, takes them out of every team, and hands the skills they owned to a named person.
- Several organizations: one account can belong to many organizations with a different role in each, switch between them, and start a new one (for example one per client). Organizations share nothing.
- Connections: outside systems a skill depends on are described once per organization and attached to skills; the skill page and the assistant's `get_skill` tool both list what must be connected first.
- Auditor exports: the activity log (filterable by text, source and date) and each skill's review trail download as CSV. The review trail carries a SHA-256 fingerprint of every version's exact files, so an approval can be tied to what was approved. Exports are admin-only where they cover the whole log, and are themselves recorded.
- Vendor accounts: an admin connects the organization's own Anthropic and OpenAI API keys. A key is checked against the vendor before it is stored, stored encrypted with AES-256-GCM under `SECRETS_KEY` (which lives in the environment, never the database), and never returned; only its last four characters are shown.
- Deploy: an admin or maintainer pushes a skill's published version to a vendor's API skill library (Anthropic `POST /v1/skills` and `/versions`; OpenAI the same, plus moving the default version). Optionally every approval deploys on its own. This does not reach the skills list inside the Claude or ChatGPT chat apps; neither vendor has an API for that.
- Drift: every six hours, and on "Check now", each deployment is compared with what the vendor holds. A skill changed or deleted at the vendor is flagged in Reviews and can be restored from the skill page. A vendor outage is not treated as drift.
- Tests: a saved request per skill with phrases the answer must and must not contain and a golden answer. A run gives the model the skill's text files as instructions (scripts are read, not executed), applies the phrase rules, then has a judge model compare the answer with the golden one. Results are pass, changed, failed, no golden answer yet, or could not run; an unclear judge verdict is never a pass.
- New models: when a vendor lists a model in a family the organization already tests against, every saved test runs on it and anything that changed lands in Reviews.
- Local runner: a Claude Desktop extension (`runner/`, built to `dist/web/downloads/end2end-runner.mcpb` and offered on the Assistants page). It signs in as a person through the same OAuth flow, syncs the published skills to their computer, pulls data from SQL Server (Windows sign-in), PostgreSQL or local files into a run folder, runs the skill's own scripts there, and saves the outputs to a folder the person chose. Jobs (skill + sources + output folder) are saved on the computer and rerun each period.
- Runs: the runner reports each run to `/runner/runs`. A report is names, row counts, file names and times; the server has no field that could hold data and drops anything else. The Runs screen shows who ran what, on which computer, and whether the files that ran matched the approved version.
- See how it works (`/how-it-works`, public, linked from sign-in and the footer): an animated, clickable replay of one month-end at a made-up company, in eight high-level steps. Each step plays by itself and starts over five seconds after it ends (it holds off while someone is clicking or typing in it); moving between steps is always the viewer's choice. It calls no API; its figures are copied from a real test run (`src/web/HowItWorks.tsx`). `?speed=2` plays it faster; with the system's reduced-motion setting on, text appears at once and nothing loops.
- Agents (`src/server/agents.ts`, `src/web/Agents.tsx`): named workers with one of eight built-in avatars, a role, a model and the published skills they follow. An admin or maintainer gives an agent tasks that run once or every day, week or month; a clock in the web service runs every due task once a minute, up to four side by side. Anyone but a viewer can talk to an agent, run a task now, or ask for a standup. Standups are written at the agent's chosen hour in its time zone (every morning, Mondays, the 1st) when there is work to report. Name, role, avatar, model, skills, standup days and time, and pause are all settings.
- What an agent is: a model call on the organization's own vendor key with the agent's role and its skills' instruction files. It writes text. It cannot open files, reach data, send messages or act in another system, and a skill's scripts are not run. A failed one-off task is paused, not retried. Every run, chat reply and standup with work in it is a paid call on that key.
- Packs: one archive or folder holding several skills, each in its own folder with a SKILL.md, is split in the browser into one import per skill (`splitPack` in `src/web/upload.ts`), so each is scanned, stored and reviewed by itself. Files outside every skill folder are left out and named. Front matter with an unquoted description containing a colon, which strict YAML rejects and the chat apps accept, is read line by line.
- Copies: a full export (`.zip` or `.skill`) stops following the skill the moment it is downloaded, so only an admin or maintainer can take one. Everyone else, and the Library's Install column, gets the live link. The local runner asks end2end for the current approved version at the start of every run.
- Live link: a published skill's Versions tab offers a one-file pointer `.skill` (`/api/skills/:id/export?format=live`). Installed once in a chat app, it carries the skill's name and description and tells the assistant to fetch the current published version from end2end through the connector each time, so an update here reaches everyone without a new upload. Not yet tried in real Claude or ChatGPT.
- Menu: Library, Reviews, Agents, Runs, People, Admin settings (Assistants, Vendors, Activity). The library lists at most two short sentences of a skill's description (`src/web/brief.ts`).
- Screens: Library, Skill, Reviews, Agents, Agent, Runs, People, Admin settings, Account, Status, See how it works.

Agents use the same vendor calls and have likewise only been run against the stand-in. The vendor calls in `src/server/vendors.ts` follow the vendors' API references and are covered by tests against a stand-in (`tests/fake-vendors.ts`). They have not yet been run against the live vendor APIs.

The OAuth protocol handling (PKCE checks, registration, metadata, bearer checks) is the MCP SDK's; `src/server/oauth.ts` only supplies storage. `PUBLIC_URL` sets the address the connector advertises; on Render it defaults to `RENDER_EXTERNAL_URL`.

### Lost admin password

There is no email reset yet. Ship a one-off migration that runs `delete from sessions; delete from user_credentials;` and the next visitor gets the setup screen again. Do this only when you are ready to complete setup immediately.

## How isolation works

Every request runs in a transaction that sets `app.user_id` and then calls `app.enter_org(org)`, which refuses unless that user is a member. Policies compare each row's `org_id` to the entered org, so a query that forgets its `WHERE` still returns only that org's rows, and a query with no context returns nothing. See `migrations/001_foundation.sql` and `src/server/db.ts`.

Known limit, to fix before go-live: the app connects as the role that owns the tables. Forced RLS covers that role, but a dedicated least-privilege login role is the stronger setup.

### Adding a table

Every org-owned table must have an `org_id` column, `enable` and `force` row level security, and the same policy as `teams`. `tests/isolation.test.ts` fails if any table is left unprotected.

## Public pages

Three pages need no account and ask the server for nothing: the homepage (`/`, shown to anyone not signed in), `/privacy` and `/terms`, all in `src/web/Public.tsx` and `src/web/Legal.tsx`. Sign-in is at `/signin`. A brand-new install with no organization still opens on setup.

The homepage tells one story as the page scrolls: messy, organized, mature. It is drawn by `Scene` in `src/web/Story.tsx` from a single number, so the same code shows three still pictures when a visitor has asked for less motion.

The privacy policy and terms describe what this code does. Change them when the code changes what is stored or sent. Facts about who runs the site (legal name, contact address, governing law, the date shown) live in `src/web/site.ts`; a value left empty there is left out of the pages.

## The local runner

Rules the runner holds itself to, each covered in `tests/runner.test.ts`:

- It executes only Python scripts that belong to a synced, published skill, and checks every file of that skill against the approved hashes immediately before each script runs. A file edited on disk stops the run until a sync restores it.
- A source query must be one `SELECT` (or `WITH ... SELECT`). PostgreSQL sources run inside a read-only transaction; SQL Server sources run inside a transaction that is always rolled back. The right protection is still a database login that can only read.
- No password is stored or accepted in a job. SQL Server uses the signed-in Windows account; PostgreSQL reads its password from an environment variable the job names.
- Source data files cannot be read through the runner's tools. The assistant sees column names, row counts and whatever the skill's scripts print. That output does go to the AI vendor the person is chatting with; nothing from it goes to end2end.
- Script arguments and file paths must stay inside the run folder.

Not yet verified: the extension has been driven end to end by a stand-in MCP client on Linux, not installed in Claude Desktop on Windows, and the SQL Server path (`runner/src/sources.ts`, Windows PowerShell with `System.Data.SqlClient`) has never run against a real server. Power BI semantic models are refused with a message; they are not built.

## The unattended runner

The same runner with no person and no Claude Desktop: one file (`/downloads/end2end-runner-service.mjs`, built from `runner/src/service.ts`) that runs on an always-on machine the company owns. Staff computers can be off.

```
node end2end-runner-service.mjs signin          # prints a link; approve it in a browser on the machine
node end2end-runner-service.mjs check           # proves keyless sign-in to Claude; asks Claude nothing
node end2end-runner-service.mjs add-job job.json
node end2end-runner-service.mjs serve           # stays running and follows the schedules
```

- **Keyless sign-in.** No API key exists on the machine or in end2end. The machine gets an identity token from the company's own identity provider (an Azure managed identity, or a token file), and exchanges it at `POST /v1/oauth/token` for a Claude token that expires by itself (Workload Identity Federation). An admin enters the organization, rule and service-account IDs once on the Vendors screen; none is a secret, and the form refuses anything shaped like a key.
- **Schedules.** A job may carry `schedule: { cadence, time, timezone, day | weekday, period }`. Times are worked out in the job's own time zone. A run missed while the machine was off is made up once when it comes back, for the month it was scheduled for.
- **The run.** Claude is given the same small tool set as the desktop extension and the same limits: approved scripts only, no reading of source data, paths inside the run folder. A token that expires mid-run is replaced without anyone; a busy service is retried.
- **What end2end hears.** The run summary (now with how it was started, the model, and token counts), and a check-in once a minute listing job names and next run times. When a source fails, end2end gets the source name and an error code; the folder path and the database's own message stay on the machine. When Claude gives up, its reason stays on the machine.
- **What it does not do yet.** Sign-in was tested against stand-ins for Microsoft and Anthropic (`tests/fake-keyless.ts`), never the real services. Only Claude is supported for unattended runs. A failed run is not retried. There is no Windows service installer: start `serve` from Task Scheduler or systemd. Keyless sign-in from a machine outside Azure is undocumented by Anthropic and untested here.

## Who can run each skill

A skill is open to everyone in the organization (the default, and how every existing skill stays) or limited to chosen groups and people (migration 013: `skills.run_access`, `skill_run_grants`). Groups are the existing teams, shown as "Groups" on screen.

- **One rule.** `app.can_run(skill, user)` in the database is the only definition. Roles do not enter into it: an admin or maintainer can change the list, and that change is recorded, but is not on the list by being an admin.
- **Asked at every door** (`src/server/access.ts`): the connector (`get_skill`, `read_file`, `propose_change`), which is also what the live link uses; the runner's skill list and downloads, so a machine is offered only what its person may run and deletes a copy it is no longer allowed; agents (adding a skill to an agent, giving it work, talking to it, and each scheduled run, which stands on the permission of the person who set the task); tests; and file contents and diffs in the web app, which also stay open to the people who review (admins, maintainers, the owner).
- **Deploys.** A limited skill cannot be deployed to a vendor, because the copy there is open to that whole workspace. The live link is the way to use it.
- **On the record.** `skill.access_changed` holds the old and new list. `skill.run_refused` holds who, which skill, and through which door. A run reported by a runner for a skill its person may no longer run is recorded and flagged (`skill.ran_without_access`).
- **Screens.** An Access tab on each skill with a type-to-find picker; a "Who can run it" column in the library; and on People, a search box and "Who can run what": every skill against every group, and one person's skills with the reason for each.
- **Limits.** A runner that cannot reach end2end uses the copy it already holds, so a removal takes effect at its next sync. A copy deployed to a vendor before a skill was limited is outside this check; the Access tab says so. Groups are kept by hand until Microsoft sign-in can bring them in.

Tests: `tests/access.test.ts`.

## Scheduled runs with ChatGPT

The unattended runner can do a job with ChatGPT (the OpenAI API) instead of Claude: the same machine, the same tools and limits, the same health check. A job file says `"vendor": "chatgpt"`; every other job uses Claude. One machine can run both kinds.

- **Keyless sign-in.** OpenAI's workload identity federation: the machine's identity token (the same Azure managed identity or token file) is exchanged at `https://auth.openai.com/oauth/token` with `grant_type` `urn:ietf:params:oauth:grant-type:token-exchange`, the Workload Identity Provider ID and the service account ID, for a token good for at most an hour. An admin enters those two IDs, the audience and the model on the Vendors page (migration 015). No key is stored anywhere.
- **The run.** `runner/src/model.ts` holds one conversation in plain terms and turns it into Claude's Messages format or OpenAI's Responses format with function tools. The whole conversation is sent each turn with `store: false`, so nothing is kept at OpenAI between turns.
- **The health check.** The model lookup is `GET /v1/models/{id}` at OpenAI, which says whether the model exists. OpenAI does not report deprecation there, so for ChatGPT the check catches a model that is gone, not one that is on its way out.
- **Limits.** Tested against a stand-in that follows OpenAI's published formats, never the real service. Keeping reasoning items across turns with `store: false` relies on `include: ["reasoning.encrypted_content"]`, as documented, and has not been tried against a real reasoning model. Agents and tests in the web app still use an API key.

Tests: `tests/chatgpt.test.ts`.

## Telling people

When a job finishes, fails, or the health check changes its mind about a job, the runner machine sends the message itself (`runner/src/notify.ts`). A job names who to tell:

```json
"notify": [
  { "kind": "teams", "webhook_env": "TEAMS_FINANCE" },
  { "kind": "email", "to": ["cfo@yourco.com"], "attach": true, "on": ["success"] },
  { "kind": "email", "to": ["it-oncall@yourco.com"], "on": ["failure", "flag"] }
]
```

- **Teams.** The job names an environment variable on the machine that holds the address of a Teams workflow ("Post to a channel when a webhook request is received"). The address never goes in a file. The message is one Adaptive Card.
- **Email.** Through the company's own mail server, saved once per machine with `set-mail mail.json` (`host`, `port`, `from`, and optionally `user` and `password_env`). A password in the file is refused. `attach` adds the finished files when they total under 20 MB.
- **When.** `on` picks from `success`, `failure` and `flag`; all three when left out. A health flag is sent when a job becomes flagged, when a new flag appears, and when it clears; not at every check.
- **What people get.** The detail a person inside the company needs: the real reason for a failure, the folder, which columns are gone.
- **What end2end gets.** `notified` on the run or the check: the road, whether it worked, how many people, how many files. No addresses, no message text, no reason a message failed (migration 016).
- **A message that cannot be sent never stops a job.** It shows on the Runs page as not sent; the reason is in the run's result on the machine.
- `node end2end-runner-service.mjs notify-test <job>` sends a test to every channel.
- **Limits.** Tested against a stand-in Teams channel and a stand-in mail server, not real Teams or Microsoft 365 mail. Mail is SMTP only; sending through Microsoft Graph with the machine's managed identity, which would need no mail password, is not built. Recipients in the job file are typed in; members and groups can be chosen on the website instead.

Tests: `tests/notify.test.ts`.

## When a scheduled run fails

A scheduled run that fails is tried again by the machine, with nobody there (`runner/src/retry.ts`, the `tick` in `runner/src/scheduler.ts`, migration 018).

- **The rule.** Two more tries, 15 minutes apart, unless the job says otherwise: `"retry": { "times": 0 to 5, "wait_minutes": 1 to 720 }` in the job file, `"retry": false` for none, or "If a run fails" in the job form on the Runs page.
- **Each try is its own run.** It reads the data again and starts the skill from the top, for the same period as the first try. end2end shows every try: "Try 1 of 3. Trying again …", then the outcome.
- **Who is told, and when.** Nobody after a try that will be followed by another. One message when a try succeeds ("Succeeded on try 3 of 3") or when the tries run out ("failed for 2026-11 after 3 tries").
- **Not tried again.** A failure that waiting cannot fix: the machine is signed out of end2end, keyless sign-in is not set up, or the skill is not published or not allowed for the machine's account. People are told at once. Runs a person starts are never tried again by the machine.
- **A try that is waiting** is a file (`jobs/<name>/retry.json`), so a restart keeps it. It never runs after the job's next scheduled time. If it will not happen (the schedule was changed or removed, or the next scheduled run came due first), the failure that was held back is sent then. A paused job keeps its waiting try until it is resumed.
- **What end2end is told.** Which try, out of how many, and when the next one starts. The machine's own wording of the reason stays on the machine, as before.
- **Limits.** A try costs what a run costs: the data is read again and the AI is asked again. The wait is fixed, not growing. A run that fails because its skill is gone cannot be recorded as a run at end2end (there is no version to record it against); people are told by Teams or email instead.

Tests: `tests/retry.test.ts`.

## Changing a job from the website

A job is a file on the runner machine. An admin or maintainer can change parts of it on the Runs page, and the machine applies the change at its next check-in (`src/server/jobsettings.ts`, `runner/src/websettings.ts`, migration 017).

- **What can be changed.** When it runs (daily, weekly, monthly, time, time zone, which month a run is for), pause and resume, how often the health check looks, and which members and groups are told by email.
- **How it travels.** The website stores the change with a revision number. The machine asks `GET /runner/job-settings` each minute, applies a newer revision to its job file, and reports the revision it holds in its check-in. The Runs page shows "waiting for the machine", "applied", or what the machine refused.
- **The machine has the last word.** The job file may say `"website": { "schedule": false }` to lock the schedule, and `"recipients": false`, `"message"` (the default) or `"files"`. People chosen on the website get the message without the finished files unless the file says `"files"`. Refusals are shown on the Runs page in the machine's own words.
- **Recipients.** Stored at end2end as member and group ids. The machine is handed the email addresses end2end already holds for those members. A group that gains or loses a member, or a member who is removed, changes who is told with no new save. Recipients in the job file itself stay on the machine and are not shown.
- **On the record.** `job.settings_changed`, with the schedule and the names in words.
- **Limits.** A job's skill, sources, output folder and Teams channels can only be changed on the machine. A new job cannot be created from the website. The time zone is typed, not picked from a list.

Tests: `tests/jobsettings.test.ts`.

## The health check

Between runs, the runner machine checks everything a recurring job depends on and says what changed since the job's last good run (`runner/src/health.ts`, `runner/src/baseline.ts`). It reads the data's shape and deletes what it read, sends no question to a model, and stops nothing: a flagged job still runs on schedule.

- **Baseline.** Each good run leaves `jobs/<name>/baseline.json` on the machine: the period, skill version, model, each source's row count and column names, and a fingerprint of every file the job carries forward.
- **What is checked.** Data: every source is read as a run would read it, for the period of the last good run. Columns gone, no rows, or rows changed by more than half are flags; new columns, a changed row count for a period already run, and a changed source file are notes. Model: one lookup of the model at the vendor (`GET /v1/models/{id}`); missing, retired or deprecated is a flag, a different model than last time is a note. Skill: no longer published or no longer allowed for the machine's account is a flag; a new approved version is a note. Carried-over files: missing or edited outside a run is a flag. Delivery folder: not writable is a flag.
- **When.** By itself in `serve`, weekly unless the job says `"check": "daily"` or `"monthly"`. On demand with `node end2end-runner-service.mjs health [job]`. Every run is also compared with the baseline, and what differs is attached to the run.
- **What end2end hears.** `POST /runner/checks`: the job, and each finding as a kind, a level and one sentence with source names and counts. Column names, folder paths and the database's own error text stay in `jobs/<name>/health-log.jsonl` on the machine. end2end works the status out from the findings itself, keeps the newest sixty checks per job and machine, and records `job.check_flagged` and `job.check_cleared` when a job changes state.
- **Where it shows.** "Job health" on the Runs page, flagged jobs first; flags and notes under each run.
- **Limits.** The model lookup was tested against a stand-in; how the real service marks a deprecated model is read loosely from its documentation. File sources that are not CSV are checked for presence and change, not shape. The delivery-folder check has no automated test.

Tests: `tests/health.test.ts`.

## The record as evidence

The activity record was append-only by rule: no policy allows an update or a delete, and triggers reject both. That stops the application. It does not stop someone holding the database owner's password, which includes whoever operates end2end. Migration 012 makes the record tamper-evident instead of only rule-protected.

- **The chain.** Every event carries `seq`, `prev_hash` and `hash`. The hash is the SHA-256 of one line of text (`app.audit_line`) that begins with the previous event's hash, so changing, removing or inserting any event breaks every hash after it. A database trigger does the chaining, under a per-organization lock, so no code path can skip it or choose its own place. `app.audit_verify()` recomputes the chain and reports the first broken event; the Activity page shows the result.
- **Seals.** A seal is a small JSON file: the newest hash, how many events stand behind it, and when. An admin or maintainer downloads one from the Activity page ("Take a seal") and keeps it outside end2end. "Check a seal" says whether the record still holds, unchanged, everything that seal covered. A record rebuilt from scratch is consistent with itself, and still cannot match a seal taken earlier.
- **The machine as witness.** The unattended runner takes a seal once a day and keeps it in `<END2END_HOME>/record/seals.jsonl`, on the company's side. Before each new seal it asks end2end what hash it now holds for the event sealed last time and compares the two itself (`runner/src/witness.ts`). A mismatch is logged on the machine, shown on Activity and Runs, and written to the record once. `node end2end-runner-service.mjs seals` runs the check on demand.
- **Evidence pack.** An admin downloads a zip with `events.csv`, `chain.jsonl` (each event's exact hashed text and hash), `seal.json`, a README and `verify.py`, a short script with no dependencies that checks the whole chain offline. The download is itself recorded, and the pack contains that event.
- **What this does not do.** Events added after the newest seal could still be rewritten without a seal noticing, so the protection is as fresh as the last seal; the daily machine seal bounds that to a day. A seal proves that history was changed, not what it said before; an earlier evidence pack does that. Nothing here has been reviewed by an outside auditor.

Tests: `tests/record.test.ts`, and the last three tests in `tests/unattended.test.ts`, which edit and rebuild history the way a rogue operator with the owner's password would.

## Run locally

```
npm ci
export DATABASE_URL=postgres://USER:PASS@localhost:5432/end2end_dev   # role must not be a superuser
export SECRETS_KEY=...   # any long random string; without it the Vendors screen is switched off
npm run build && npm start
```

## Test

```
TEST_DATABASE_URL=postgres://USER:PASS@localhost:5432/end2end_test npm test
```

The test database is wiped on every run.

## Design

One theme, desktop only. Tokens and layout rules are in `DESIGN.md`. Check pages with `npx impeccable detect http://localhost:3000`.
