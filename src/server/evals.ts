// Saved tests for a skill, and running them against a vendor's model.
//
// A test is a request someone would really make, plus what a right answer
// must and must not contain, plus a golden answer. A run asks the model to
// answer using the skill and then checks the answer three ways: the required
// phrases, the forbidden phrases, and a comparison with the golden answer
// made by a second "judge" model.
//
// Limit, stated plainly in the app too: the model is given the skill's
// instructions and text files, but scripts in the skill are not executed.
import type { Session } from './auth.js';
import { inBackground } from './background.js';
import { type Db, audit, withOrgJob, withTenant } from './db.js';
import { clientFor } from './deploy.js';
import { InputError, RefusedError } from './skills.js';
import { VENDOR_NAME, type Vendor, VendorError } from './vendors.js';

const MAX_SKILL_CHARS = 200_000;

// ---------------------------------------------------------------- tests

function phrases(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new InputError(`${label} must be a list of phrases.`);
  const out = [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))];
  if (out.length > 20 || out.some((p) => p.length > 200)) throw new InputError(`Keep ${label.toLowerCase()} to 20 phrases of at most 200 characters.`);
  return out;
}

function text(value: unknown, label: string, max: number, required: boolean): string {
  const v = typeof value === 'string' ? value.trim() : '';
  if (required && !v) throw new InputError(`Enter ${label}.`);
  if (v.length > max) throw new InputError(`Keep ${label} under ${max.toLocaleString('en-US')} characters.`);
  return v;
}

export interface TestInput {
  name?: unknown;
  prompt?: unknown;
  mustInclude?: unknown;
  mustNotInclude?: unknown;
  golden?: unknown;
}

export async function listTests(db: Db, skillId: string) {
  // A run still marked as running after half an hour was cut off (a restart, usually). Say so instead of spinning forever.
  await db.query(
    `update test_runs set status = 'error', error = 'This run was interrupted before it finished. Run it again.', finished_at = now()
      where status = 'running' and started_at < now() - interval '30 minutes'
        and test_id in (select id from skill_tests where skill_id = $1)`,
    [skillId],
  );
  const tests = await db.query(
    `select t.id, t.name, t.prompt, t.must_include, t.must_not_include, t.golden, t.created_at, u.display_name as created_by
       from skill_tests t left join users u on u.id = t.created_by
      where t.skill_id = $1 order by t.name`,
    [skillId],
  );
  // The newest run of each test on each model.
  const runs = await db.query(
    `select distinct on (r.test_id, r.vendor, r.model)
            r.id, r.test_id, r.vendor, r.model, r.skill_version, r.trigger, r.status, r.output, r.differences, r.error, r.acknowledged,
            r.started_at, r.finished_at
       from test_runs r join skill_tests t on t.id = r.test_id
      where t.skill_id = $1
      order by r.test_id, r.vendor, r.model, r.started_at desc`,
    [skillId],
  );
  return { tests: tests.rows, runs: runs.rows };
}

export async function createTest(session: Session, skillId: string, input: TestInput): Promise<string | null> {
  const name = text(input.name, 'a name', 80, true);
  const prompt = text(input.prompt, 'the request to test', 20_000, true);
  const golden = text(input.golden, 'the golden answer', 50_000, false) || null;
  const mustInclude = phrases(input.mustInclude, 'Must include');
  const mustNotInclude = phrases(input.mustNotInclude, 'Must not include');
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot add tests.');
    const skill = (await db.query<{ name: string }>('select name from skills where id = $1', [skillId])).rows[0];
    if (!skill) return null;
    const dup = await db.query('select 1 from skill_tests where skill_id = $1 and lower(name) = lower($2)', [skillId, name]);
    if (dup.rowCount) throw new RefusedError('This skill already has a test with that name.');
    const count = await db.query<{ n: number }>('select count(*)::int as n from skill_tests where skill_id = $1', [skillId]);
    if (count.rows[0]!.n >= 50) throw new RefusedError('A skill can have at most 50 tests.');
    const id = (
      await db.query<{ id: string }>(
        `insert into skill_tests (org_id, skill_id, name, prompt, must_include, must_not_include, golden, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [session.orgId, skillId, name, prompt, mustInclude, mustNotInclude, golden, session.userId],
      )
    ).rows[0]!.id;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'test.created', targetType: 'skill', targetId: skillId, source: 'web', detail: { skill: skill.name, test: name } });
    return id;
  });
}

export async function updateTest(session: Session, testId: string, input: TestInput): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot change tests.');
    const current = (
      await db.query<{ skill_id: string; name: string; skill: string }>(
        'select t.skill_id, t.name, s.name as skill from skill_tests t join skills s on s.id = t.skill_id where t.id = $1 for update of t',
        [testId],
      )
    ).rows[0];
    if (!current) return false;
    const sets: string[] = [];
    const values: unknown[] = [testId];
    const set = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    if (input.name !== undefined) set('name', text(input.name, 'a name', 80, true));
    if (input.prompt !== undefined) set('prompt', text(input.prompt, 'the request to test', 20_000, true));
    if (input.golden !== undefined) set('golden', text(input.golden, 'the golden answer', 50_000, false) || null);
    if (input.mustInclude !== undefined) set('must_include', phrases(input.mustInclude, 'Must include'));
    if (input.mustNotInclude !== undefined) set('must_not_include', phrases(input.mustNotInclude, 'Must not include'));
    if (sets.length === 0) return true;
    await db.query(`update skill_tests set ${sets.join(', ')} where id = $1`, values);
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'test.changed', targetType: 'skill', targetId: current.skill_id, source: 'web', detail: { skill: current.skill, test: current.name } });
    return true;
  });
}

export async function deleteTest(session: Session, testId: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only admins and maintainers can delete a test.');
    const gone = await db.query<{ skill_id: string; name: string }>('delete from skill_tests where id = $1 returning skill_id, name', [testId]);
    if (!gone.rows[0]) return false;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'test.deleted', targetType: 'skill', targetId: gone.rows[0].skill_id, source: 'web', detail: { test: gone.rows[0].name } });
    return true;
  });
}

// ----------------------------------------------------------------- runs

export type Trigger = 'manual' | 'new_model' | 'new_version';

/**
 * Queue a run of every test (or the given ones) on one model. Returns the run
 * ids at once; the runs themselves finish in the background.
 */
export async function startRuns(
  orgId: string,
  actor: string | null,
  skillId: string,
  vendor: Vendor,
  model: string,
  trigger: Trigger,
  opts: { version?: number; testIds?: string[] } = {},
): Promise<string[] | null> {
  const queued = await withOrgJob(orgId, async (db) => {
    const skill = (await db.query<{ name: string; published_version: number | null }>('select name, published_version from skills where id = $1', [skillId])).rows[0];
    if (!skill) return null;
    const version =
      opts.version ??
      skill.published_version ??
      (await db.query<{ number: number }>("select number from versions where skill_id = $1 and status = 'pending' order by number desc limit 1", [skillId])).rows[0]?.number;
    if (!version) throw new RefusedError('This skill has no version to test yet.');
    const exists = await db.query('select 1 from versions where skill_id = $1 and number = $2', [skillId, version]);
    if (!exists.rowCount) throw new InputError(`This skill has no version ${version}.`);
    const tests = await db.query<{ id: string }>('select id from skill_tests where skill_id = $1 and ($2::uuid[] is null or id = any($2)) order by name', [
      skillId,
      opts.testIds ?? null,
    ]);
    if (tests.rowCount === 0) throw new RefusedError('This skill has no tests yet. Add one first.');
    const ids: string[] = [];
    for (const t of tests.rows) {
      ids.push(
        (
          await db.query<{ id: string }>(
            'insert into test_runs (org_id, test_id, skill_version, vendor, model, trigger) values ($1, $2, $3, $4, $5, $6) returning id',
            [orgId, t.id, version, vendor, model, trigger],
          )
        ).rows[0]!.id,
      );
    }
    await audit(db, {
      orgId,
      actorUserId: actor,
      action: 'test.run_started',
      targetType: 'skill',
      targetId: skillId,
      source: actor ? 'web' : 'system',
      detail: { skill: skill.name, version, model, tests: ids.length, ...(trigger === 'new_model' ? { reason: 'new model released' } : {}) },
    });
    return ids;
  });
  if (queued) inBackground(runAll(orgId, queued));
  return queued;
}

/** Runs are executed one after another so a large suite does not trip the vendor's rate limit. */
async function runAll(orgId: string, runIds: string[]): Promise<void> {
  for (const id of runIds) {
    try {
      await executeRun(orgId, id);
    } catch (err) {
      console.error(err);
      await finish(orgId, id, { status: 'error', error: 'The run failed unexpectedly.' }).catch(() => {});
    }
  }
}

interface Outcome {
  status: 'pass' | 'changed' | 'failed' | 'no_golden' | 'error';
  output?: string;
  differences?: string[];
  error?: string;
}

async function finish(orgId: string, runId: string, o: Outcome): Promise<void> {
  await withOrgJob(orgId, (db) =>
    db.query('update test_runs set status = $2, output = $3, differences = $4, error = $5, finished_at = now() where id = $1', [
      runId,
      o.status,
      o.output ?? null,
      JSON.stringify(o.differences ?? []),
      o.error ?? null,
    ]),
  );
}

function skillPrompt(name: string, files: { path: string; text: string }[]): string {
  let used = 0;
  const parts: string[] = [];
  const ordered = [...files].sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path < b.path ? -1 : 1));
  for (const f of ordered) {
    if (used + f.text.length > MAX_SKILL_CHARS) continue;
    used += f.text.length;
    parts.push(`<file path="${f.path}">\n${f.text}\n</file>`);
  }
  return [
    `You have been given a skill named "${name}": a folder of instructions and reference files for doing one kind of task.`,
    'Follow the skill to answer the request. You cannot run code here, so where the skill refers to a script, read its source and do what it would do.',
    `<skill>\n${parts.join('\n')}\n</skill>`,
  ].join('\n\n');
}

const JUDGE_SYSTEM = [
  'You compare two answers to the same request and decide whether the NEW answer differs in substance from the GOLDEN answer.',
  'Substance means facts, figures, conclusions, required sections, and instructions given to the reader.',
  'Ignore wording, ordering and formatting unless the request itself depends on them.',
  'Reply with JSON only, in this exact shape: {"verdict":"same"|"changed","differences":["one short sentence per difference"]}',
].join(' ');

function readVerdict(raw: string): { verdict: 'same' | 'changed'; differences: string[] } | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(raw.slice(start, end + 1)) as { verdict?: unknown; differences?: unknown };
    if (v.verdict !== 'same' && v.verdict !== 'changed') return null;
    const differences = Array.isArray(v.differences) ? v.differences.filter((d): d is string => typeof d === 'string').slice(0, 20) : [];
    return { verdict: v.verdict, differences };
  } catch {
    return null;
  }
}

export async function executeRun(orgId: string, runId: string): Promise<void> {
  const loaded = await withOrgJob(orgId, async (db) => {
    const run = (
      await db.query<{
        vendor: Vendor;
        model: string;
        skill_version: number;
        skill_id: string;
        skill: string;
        prompt: string;
        must_include: string[];
        must_not_include: string[];
        golden: string | null;
      }>(
        `select r.vendor, r.model, r.skill_version, t.skill_id, s.name as skill, t.prompt, t.must_include, t.must_not_include, t.golden
           from test_runs r join skill_tests t on t.id = r.test_id join skills s on s.id = t.skill_id
          where r.id = $1 and r.status = 'running'`,
        [runId],
      )
    ).rows[0];
    if (!run) return null;
    const files = await db.query<{ path: string; content: Buffer }>(
      `select f.path, b.content
         from versions v
         join version_files f on f.version_id = v.id
         join blobs b on b.org_id = f.org_id and b.sha256 = f.sha256
        where v.skill_id = $1 and v.number = $2 order by f.path`,
      [run.skill_id, run.skill_version],
    );
    const texts: { path: string; text: string }[] = [];
    for (const f of files.rows) {
      if (f.content.subarray(0, 8000).includes(0)) continue;
      try {
        texts.push({ path: f.path, text: new TextDecoder('utf-8', { fatal: true }).decode(f.content) });
      } catch {
        /* not text */
      }
    }
    return { run, texts };
  });
  if (!loaded) return;
  const { run, texts } = loaded;

  const ready = await clientFor(orgId, run.vendor);
  if (!ready) return finish(orgId, runId, { status: 'error', error: `${VENDOR_NAME[run.vendor]} is not connected.` });

  let output: string;
  try {
    output = await ready.client.complete({ model: run.model, system: skillPrompt(run.skill, texts), prompt: run.prompt });
  } catch (err) {
    if (!(err instanceof VendorError)) console.error(err);
    return finish(orgId, runId, { status: 'error', error: err instanceof VendorError ? err.message : 'The model call failed unexpectedly.' });
  }
  if (!output.trim()) return finish(orgId, runId, { status: 'error', output, error: 'The model returned an empty answer.' });

  // 1. Hard rules. These need no judgment and always win.
  const lower = output.toLowerCase();
  const broken = [
    ...run.must_include.filter((p) => !lower.includes(p.toLowerCase())).map((p) => `The answer does not include "${p}".`),
    ...run.must_not_include.filter((p) => lower.includes(p.toLowerCase())).map((p) => `The answer includes "${p}", which it must not.`),
  ];
  if (broken.length > 0) return finish(orgId, runId, { status: 'failed', output, differences: broken });

  // 2. No golden answer yet: nothing to compare with. A person decides whether to accept this one.
  if (!run.golden) return finish(orgId, runId, { status: 'no_golden', output });
  if (run.golden.trim() === output.trim()) return finish(orgId, runId, { status: 'pass', output });

  // 3. Compare with the golden answer.
  let verdict: ReturnType<typeof readVerdict>;
  try {
    const raw = await ready.client.complete({
      model: ready.account.judge_model ?? run.model,
      system: JUDGE_SYSTEM,
      prompt: `<request>\n${run.prompt}\n</request>\n\n<golden>\n${run.golden}\n</golden>\n\n<new>\n${output}\n</new>`,
    });
    verdict = readVerdict(raw);
  } catch (err) {
    if (!(err instanceof VendorError)) console.error(err);
    return finish(orgId, runId, { status: 'error', output, error: 'The answer was produced, but comparing it with the golden answer failed.' });
  }
  if (!verdict) return finish(orgId, runId, { status: 'error', output, error: 'The answer was produced, but the comparison did not return a clear verdict.' });
  return finish(orgId, runId, { status: verdict.verdict === 'same' ? 'pass' : 'changed', output, differences: verdict.differences });
}

// ------------------------------------------------------ acting on a run

/** "This answer is right": it becomes the golden answer every later run is compared with. */
export async function acceptAsGolden(session: Session, runId: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only admins and maintainers can accept a golden answer.');
    const run = (
      await db.query<{ test_id: string; output: string | null; status: string; skill_id: string; test: string; skill: string }>(
        `select r.test_id, r.output, r.status, t.skill_id, t.name as test, s.name as skill
           from test_runs r join skill_tests t on t.id = r.test_id join skills s on s.id = t.skill_id where r.id = $1`,
        [runId],
      )
    ).rows[0];
    if (!run) return false;
    if (!run.output || run.status === 'running') throw new RefusedError('This run has no answer to accept.');
    if (run.status === 'failed') throw new RefusedError('This answer breaks one of the test\'s own rules, so it cannot be the golden answer. Change the rules first.');
    await db.query('update skill_tests set golden = $2 where id = $1', [run.test_id, run.output]);
    await db.query("update test_runs set status = 'pass', acknowledged = true, differences = '[]' where id = $1", [runId]);
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'test.golden_accepted', targetType: 'skill', targetId: run.skill_id, source: 'web', detail: { skill: run.skill, test: run.test } });
    return true;
  });
}

/** "I have seen this": clears a changed, failed or errored result from the review queue without changing the test. */
export async function acknowledgeRun(session: Session, runId: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role === 'viewer') throw new RefusedError('Your role cannot dismiss test results.');
    const r = await db.query('update test_runs set acknowledged = true where id = $1', [runId]);
    return Boolean(r.rowCount);
  });
}

/** Results a person should look at: the newest run of each test on each model, if it changed, failed or could not run. */
export async function runsNeedingAttention(db: Db) {
  const r = await db.query(
    `select * from (
       select distinct on (r.test_id, r.vendor, r.model)
              r.id, r.vendor, r.model, r.status, r.trigger, r.differences, r.error, r.skill_version, r.finished_at, r.acknowledged,
              t.name as test, s.id as skill_id, s.name as skill
         from test_runs r join skill_tests t on t.id = r.test_id join skills s on s.id = t.skill_id
        where r.status <> 'running'
        order by r.test_id, r.vendor, r.model, r.started_at desc
     ) newest
     where status in ('changed', 'failed', 'error') and not acknowledged
     order by finished_at desc nulls last
     limit 200`,
  );
  return r.rows;
}

// ---------------------------------------------------------- new models

const NOT_TEXT = /(image|audio|tts|embed|realtime|transcri|moderation|whisper|dall|sora|search|speech|video)/i;
/** "claude-sonnet-5-5" and "claude-sonnet-6" are one family; so are "gpt-5.2" and "gpt-6". */
const family = (id: string) => id.replace(/[0-9].*$/, '');

/**
 * Ask the vendor which models exist. Any id not seen before is recorded, and
 * if it belongs to the same family as a model this org already tests against,
 * every test of every skill is run on it.
 */
export async function checkForNewModels(orgId: string, vendor: Vendor): Promise<string[]> {
  const ready = await clientFor(orgId, vendor);
  if (!ready) return [];
  let models: string[];
  try {
    models = await ready.client.listModels();
  } catch (err) {
    const message = err instanceof VendorError ? err.message : 'Listing models failed.';
    await withOrgJob(orgId, (db) => db.query('update vendor_accounts set last_error = $2, last_checked_at = now() where vendor = $1', [vendor, message]));
    return [];
  }
  const fresh = models.filter((m) => !ready.account.seen_models.includes(m));
  const families = new Set(ready.account.tracked_models.map(family));
  const toTest = ready.account.auto_test_new ? fresh.filter((m) => families.has(family(m)) && !NOT_TEXT.test(m)) : [];

  const skills = await withOrgJob(orgId, async (db) => {
    await db.query(
      `update vendor_accounts
          set seen_models = (select array(select distinct unnest(seen_models || $2::text[]))),
              tracked_models = (select array(select distinct unnest(tracked_models || $3::text[]))),
              last_error = null, last_checked_at = now()
        where vendor = $1`,
      [vendor, fresh, toTest],
    );
    for (const m of fresh) {
      await audit(db, { orgId, actorUserId: null, action: 'vendor.new_model', targetType: 'vendor', targetId: vendor, source: 'system', detail: { vendor: VENDOR_NAME[vendor], model: m } });
    }
    if (toTest.length === 0) return [];
    return (await db.query<{ id: string }>('select distinct skill_id as id from skill_tests')).rows.map((r) => r.id);
  });
  for (const model of toTest) {
    for (const skillId of skills) {
      await startRuns(orgId, null, skillId, vendor, model, 'new_model').catch((err) => console.error(err));
    }
  }
  return toTest;
}
