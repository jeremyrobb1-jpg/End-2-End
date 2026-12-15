# end2end

One library for a company's AI skills across Claude and ChatGPT: real skill folders, versioned, reviewed, and audited.

Status: build step 1 of 5 (foundation). There is no sign-in yet; the app runs as one seeded test admin. Use test data only.

## What exists

- Web service (Hono + React) and Postgres, deployed from `render.yaml`.
- Orgs, users, memberships, teams, and an append-only audit log.
- Tenant isolation by Postgres row-level security, enabled and forced on every table. The server refuses to start if the database role can bypass RLS or any table is unprotected.
- Screens: Library (empty until import ships), People, Activity, Status.

## How isolation works

Every request runs in a transaction that sets `app.user_id` and then calls `app.enter_org(org)`, which refuses unless that user is a member. Policies compare each row's `org_id` to the entered org, so a query that forgets its `WHERE` still returns only that org's rows, and a query with no context returns nothing. See `migrations/001_foundation.sql` and `src/server/db.ts`.

Known limit, to fix before go-live: the app connects as the role that owns the tables. Forced RLS covers that role, but a dedicated least-privilege login role is the stronger setup.

### Adding a table

Every org-owned table must have an `org_id` column, `enable` and `force` row level security, and the same policy as `teams`. `tests/isolation.test.ts` fails if any table is left unprotected.

## Run locally

```
npm ci
export DATABASE_URL=postgres://USER:PASS@localhost:5432/end2end_dev   # role must not be a superuser
npm run build && npm start
```

## Test

```
TEST_DATABASE_URL=postgres://USER:PASS@localhost:5432/end2end_test npm test
```

The test database is wiped on every run.

## Design

One theme, desktop only. Tokens and layout rules are in `DESIGN.md`. Check pages with `npx impeccable detect http://localhost:3000`.
