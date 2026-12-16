// Saved jobs and their runs. A job is: which skill, where the data comes from,
// and where the result goes. It is set up once and run again each period.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { api } from './auth.js';
import { type Baseline, type Finding, jobFolder, readBaseline, runFindings, writeBaseline } from './baseline.js';
import { type Channel, type Sent, forReport, machine, notify, validateChannel } from './notify.js';
import { pythonFor, runPython } from './python.js';
import { type Attempt, type RetryPolicy, clearRetry, planRetry, triesLine, validateRetry } from './retry.js';
import { type Schedule, validateSchedule } from './schedule.js';
import { skillDir, skillMeta, syncSkills, verifySkill } from './skills.js';
import { type Source, type SourceResult, runSource, validateSource } from './sources.js';
import { COMPUTER, Refused, SLUG, dir, exists, inside, readJson, sha256, writeJson } from './store.js';
import type { Vendor } from './vendor.js';

export interface Job {
  name: string;
  skill: string;
  description: string;
  output_folder: string;
  sources: Source[];
  /** When the unattended runner starts this job by itself. A job without one only runs when someone asks. */
  schedule?: Schedule;
  /** Which AI does the work when the job runs with nobody there. Claude when not given. */
  vendor?: Vendor;
  /** Who is told when the job finishes, fails or is flagged: Teams channels and email addresses. Sent from this machine. */
  notify?: Channel[];
  /** Members chosen on the end2end website to be told by email. Managed by the website, kept apart from the list above. */
  notify_web?: Channel[];
  /** Set from the website: the schedule is kept but the job does not start by itself. */
  paused?: boolean;
  /** What the website may change for this job. The schedule, and who gets the message (not the files), unless said otherwise here. */
  website?: { schedule?: boolean; recipients?: 'message' | 'files' | false };
  /** How often the health check looks at this job between runs. Weekly when not given. */
  check?: 'daily' | 'weekly' | 'monthly';
  /** What happens when a scheduled run fails. Two more tries, 15 minutes apart, when not given. */
  retry?: RetryPolicy;
  updated_at: string;
}

/** How a run was started and what did the work. Reported with the run; names and counts only. */
export interface RunMeta {
  trigger: 'person' | 'schedule';
  model?: string;
  /** Which try of a scheduled run this is. Absent when a person started it. */
  attempt?: Attempt;
}

interface RunState {
  job: string;
  skill: string;
  skill_version: number;
  fingerprint: string;
  period: string | null;
  started_at: string;
  sources: SourceResult[];
  data_files: string[];
  meta?: RunMeta;
  finished?: boolean;
}

const jobDir = (name: string) => path.join(dir('jobs'), name);
const jobFile = (name: string) => path.join(jobDir(name), 'job.json');

export function listJobs(): Job[] {
  return readdirSync(dir('jobs'))
    .map((n) => readJson<Job>(jobFile(n)))
    .filter((j): j is Job => Boolean(j?.name));
}

export function getJob(name: string): Job {
  const j = SLUG.test(name) ? readJson<Job>(jobFile(name)) : null;
  if (!j) throw new Refused(`There is no job named "${name}". Call list_jobs.`);
  return j;
}

export function saveJob(input: Record<string, unknown>): Job {
  const name = String(input.name ?? '').trim();
  if (!SLUG.test(name)) throw new Refused('A job name must be lowercase letters, digits and hyphens, such as month-end-deck.');
  const skill = String(input.skill ?? '').trim();
  skillMeta(skill);
  const output = String(input.output_folder ?? '').trim();
  if (!output || !path.isAbsolute(output)) throw new Refused('output_folder must be the full path of a folder on this computer, where finished files are saved.');
  const sources = (Array.isArray(input.sources) ? input.sources : []).map(validateSource);
  if (sources.length === 0) throw new Refused('A job needs at least one source.');
  if (sources.length > 12) throw new Refused('A job can have at most 12 sources.');
  if (new Set(sources.map((s) => s.name)).size !== sources.length) throw new Refused('Each source in a job needs its own name.');
  const schedule = input.schedule === undefined || input.schedule === null ? undefined : validateSchedule(input.schedule);
  const check = input.check === undefined || input.check === null ? undefined : input.check;
  if (check !== undefined && check !== 'daily' && check !== 'weekly' && check !== 'monthly') throw new Refused('check must be daily, weekly or monthly. It says how often the health check looks at this job.');
  const retry = input.retry === undefined || input.retry === null ? undefined : validateRetry(input.retry);
  // "chatgpt" and "claude" are what people say; the job file may use either those or the companies' names.
  const said = input.vendor === undefined || input.vendor === null ? undefined : String(input.vendor).trim().toLowerCase();
  const vendor: Vendor | undefined = said === undefined ? undefined : said === 'openai' || said === 'chatgpt' ? 'openai' : said === 'anthropic' || said === 'claude' ? 'anthropic' : (() => { throw new Refused('vendor must be claude or chatgpt. It says which AI does the work when the job runs with nobody there.'); })();
  if (input.notify !== undefined && input.notify !== null && !Array.isArray(input.notify)) throw new Refused('"notify" is a list of Teams channels and email recipients.');
  const tell = (Array.isArray(input.notify) ? input.notify : []).map(validateChannel);
  if (tell.length > 6) throw new Refused('A job can tell at most 6 channels.');
  let website: Job['website'];
  if (input.website !== undefined && input.website !== null) {
    const w = input.website as Record<string, unknown>;
    if (typeof w !== 'object' || (w.schedule !== undefined && typeof w.schedule !== 'boolean') || (w.recipients !== undefined && w.recipients !== 'message' && w.recipients !== 'files' && w.recipients !== false)) {
      throw new Refused('"website" says what the end2end website may change: schedule true or false, and recipients "message", "files" or false.');
    }
    website = { ...(w.schedule !== undefined ? { schedule: w.schedule as boolean } : {}), ...(w.recipients !== undefined ? { recipients: w.recipients as 'message' | 'files' | false } : {}) };
  }
  // What the website manages is carried over when the job file is saved again.
  const before = readJson<Job>(jobFile(name));
  const job: Job = {
    name, skill, description: String(input.description ?? '').trim().slice(0, 400), output_folder: output, sources, ...(schedule ? { schedule } : {}), ...(vendor === 'openai' ? { vendor } : {}), ...(check ? { check } : {}), ...(retry ? { retry } : {}),
    ...(tell.length ? { notify: tell } : {}), ...(website ? { website } : {}), ...(before?.notify_web?.length && website?.recipients !== false ? { notify_web: before.notify_web } : {}), ...(before?.paused ? { paused: true } : {}),
    updated_at: new Date().toISOString(),
  };
  writeJson(jobFile(name), job);
  return job;
}

// --------------------------------------------------------------------- runs

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

function runPaths(run: string) {
  const [job, stamp] = String(run).split('/');
  if (!job || !stamp || !SLUG.test(job) || !/^[0-9A-Za-z._-]{1,60}$/.test(stamp)) throw new Refused('That is not a run id. Use the run id that start_run returned.');
  const root = path.join(jobDir(job), 'runs', stamp);
  const state = readJson<RunState>(path.join(root, '.run.json'));
  if (!state) throw new Refused(`There is no run ${run}.`);
  return { root, state, job };
}

/** Make a run folder, bring in what the job saved last time, and pull every source. */
export async function startRun(jobName: string, periodInput?: string | null, meta?: RunMeta) {
  const job = getJob(jobName);
  const period = periodInput ? String(periodInput).trim() : null;
  if (period && !PERIOD.test(period)) throw new Refused('period must look like 2026-02.');
  // Every run starts by asking end2end for the current approved version, so a skill that changed
  // since the last run is picked up without anyone remembering to sync.
  let upToDate = 'checked with end2end: this is the current approved version';
  try {
    await syncSkills();
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    upToDate = `not checked: ${err.message} Using the copy already on this computer.`;
  }
  let skill: ReturnType<typeof verifySkill>;
  try {
    skill = verifySkill(job.skill);
  } catch (err) {
    // With nobody there, a skill that is gone or no longer allowed must not fail in silence.
    if (err instanceof Refused && meta?.trigger === 'schedule') await reportFailedStart(jobName, period, err.message, meta, err.final, err.reported).catch(() => false);
    throw err;
  }
  const started = new Date();
  // Seconds are not enough: two runs started in the same second must not share a folder.
  const base = `${started.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')}${period ? `-${period}` : ''}`;
  let stamp = base;
  for (let n = 2; exists(path.join(jobDir(job.name), 'runs', stamp)); n++) stamp = `${base}.${n}`;
  const root = path.join(jobDir(job.name), 'runs', stamp);
  mkdirSync(root, { recursive: true });

  const saved = path.join(jobDir(job.name), 'saved');
  const carried: string[] = [];
  if (exists(saved)) {
    for (const f of readdirSync(saved)) {
      copyFileSync(path.join(saved, f), path.join(root, f));
      carried.push(f);
    }
  }
  const results: SourceResult[] = [];
  const state: RunState = { job: job.name, skill: job.skill, skill_version: skill.version, fingerprint: skill.fingerprint, period, started_at: started.toISOString(), sources: results, data_files: [], ...(meta ? { meta } : {}) };
  try {
    for (const s of job.sources) {
      const r = await runSource(s, period, root);
      results.push(r);
      state.data_files.push(r.file);
    }
  } catch (err) {
    writeJson(path.join(root, '.run.json'), state);
    // end2end gets the version of the reason with no folder path and no database message in it.
    await finishRun(`${job.name}/${stamp}`, { status: 'failed', error: (err as Refused).reported ?? (err as Error).message, local_error: (err as Error).message, final: (err as Refused).final === true }).catch(() => {});
    throw err;
  }
  writeJson(path.join(root, '.run.json'), state);
  return { run: `${job.name}/${stamp}`, folder: root, skill: job.skill, skill_version: skill.version, skill_check: upToDate, period, sources: results, carried_over: carried };
}

const visible = (root: string) => readdirSync(root).filter((f) => !f.startsWith('.'));

export function listRunFiles(run: string) {
  const { root, state } = runPaths(run);
  return visible(root).map((f) => ({ file: f, bytes: statSync(path.join(root, f)).size, source_data: state.data_files.includes(f) }));
}

export function readRunFile(run: string, file: string): string {
  const { root, state } = runPaths(run);
  const full = inside(root, file);
  if (state.data_files.includes(path.relative(root, full))) {
    throw new Refused(`${file} is source data. It stays on this computer and is not shown here. Work from the column names start_run returned and from what the skill's scripts print.`);
  }
  if (!exists(full)) throw new Refused(`There is no file ${file} in this run. Files: ${visible(root).join(', ')}`);
  if (statSync(full).size > 300_000) throw new Refused(`${file} is too large to read here. Have a script print the part you need.`);
  const data = readFileSync(full);
  if (data.subarray(0, 8000).includes(0)) throw new Refused(`${file} is a binary file.`);
  return data.toString('utf8');
}

export function writeRunFile(run: string, file: string, content: string) {
  const { root, state } = runPaths(run);
  if (state.finished) throw new Refused('This run is finished. Start a new one.');
  const full = inside(root, file);
  const rel = path.relative(root, full);
  if (state.data_files.includes(rel)) throw new Refused(`${file} is source data and cannot be overwritten.`);
  if (rel.startsWith('.')) throw new Refused('That file name is reserved.');
  if (typeof content !== 'string' || content.length > 500_000) throw new Refused('The content is missing or larger than 500,000 characters.');
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return { file: rel, bytes: Buffer.byteLength(content) };
}

/** Run one of the approved skill's scripts in the run folder. Nothing else can be executed through the runner. */
export async function runScript(run: string, script: string, args: unknown[]) {
  const { root, state } = runPaths(run);
  if (state.finished) throw new Refused('This run is finished. Start a new one.');
  const skill = verifySkill(state.skill);
  if (skill.fingerprint !== state.fingerprint) throw new Refused(`${state.skill} was updated after this run started. Start a new run so one approved version is used throughout.`);
  const entry = skill.files.find((f) => f.path === script);
  if (!entry || !/^scripts\/[A-Za-z0-9_./-]+\.py$/.test(script)) {
    const scripts = skill.files.map((f) => f.path).filter((p) => p.startsWith('scripts/') && p.endsWith('.py'));
    throw new Refused(`${script} is not a script of ${state.skill}. Its scripts: ${scripts.join(', ') || 'none'}`);
  }
  if (!Array.isArray(args) || args.length > 40) throw new Refused('args must be a list of at most 40 values.');
  const clean = args.map((a) => {
    const s = String(a);
    if (s.length > 500 || s.includes('\0')) throw new Refused('An argument is too long.');
    if (path.isAbsolute(s) || /^[A-Za-z]:/.test(s) || s.startsWith('\\') || s.split(/[\\/]/).includes('..')) throw new Refused(`Argument "${s}" points outside the run folder. Use file names inside the run folder.`);
    return s;
  });
  const python = await pythonFor(skill);
  const r = await runPython(python, path.join(skillDir(state.skill), ...script.split('/')), clean, root);
  const out = r.out.length > 30_000 ? `[earlier output cut]\n${r.out.slice(-30_000)}` : r.out;
  return { exit_code: r.code, timed_out: r.timedOut, output: out, files: visible(root) };
}

/** Deliver the outputs, keep what the job should remember, and tell end2end that the run happened. */
export async function finishRun(run: string, input: { status?: string; outputs?: unknown; save?: unknown; error?: string; local_error?: string; final?: boolean; tokens_in?: number; tokens_out?: number }) {
  const { root, state, job } = runPaths(run);
  if (state.finished) throw new Refused('This run is already finished.');
  const status = input.status === 'failed' ? 'failed' : 'succeeded';
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const delivered: string[] = [];
  const kept: string[] = [];
  if (status === 'succeeded') {
    const definition = getJob(job);
    for (const f of list(input.outputs)) {
      const full = inside(root, f);
      if (!exists(full)) throw new Refused(`There is no file ${f} in this run to deliver.`);
      mkdirSync(definition.output_folder, { recursive: true });
      const target = path.join(definition.output_folder, path.basename(full));
      copyFileSync(full, target);
      delivered.push(target);
    }
    for (const f of list(input.save)) {
      const full = inside(root, f);
      const rel = path.relative(root, full);
      if (state.data_files.includes(rel)) throw new Refused(`${f} is source data and is not kept between runs.`);
      if (!exists(full)) throw new Refused(`There is no file ${f} in this run to keep.`);
      const savedDir = path.join(jobDir(job), 'saved');
      mkdirSync(savedDir, { recursive: true });
      copyFileSync(full, path.join(savedDir, path.basename(full)));
      kept.push(path.basename(full));
    }
  }
  state.finished = true;
  writeJson(path.join(root, '.run.json'), state);

  // What changed since the last good run. The run is not stopped by any of it: it is flagged.
  const flags: Finding[] = state.sources.length ? runFindings(readBaseline(job), { skill_version: state.skill_version, model: state.meta?.model ?? null, sources: state.sources }) : [];
  if (flags.length) writeJson(path.join(root, '.flags.json'), flags);
  if (status === 'succeeded') {
    const savedDir = path.join(jobFolder(job), 'saved');
    const baseline: Baseline = {
      at: new Date().toISOString(), run, period: state.period, skill_version: state.skill_version, model: state.meta?.model ?? null,
      sources: state.sources.map((s) => ({ name: s.name, kind: s.kind, rows: s.rows, columns: s.columns, ...(s.kind === 'file' && exists(path.join(root, s.file)) ? { sha256: sha256(readFileSync(path.join(root, s.file))) } : {}) })),
      kept: exists(savedDir) ? readdirSync(savedDir).sort().map((f) => ({ file: f, sha256: sha256(readFileSync(path.join(savedDir, f))) })) : [],
    };
    writeBaseline(job, baseline);
  }

  // A scheduled run that failed may get another try. If it does, people hear about the outcome of that try, not about this one.
  const attempt = state.meta?.attempt;
  const plan = status === 'failed' ? planRetry(job, state.period, attempt, input.final === true, String(input.local_error ?? input.error ?? '')) : { retry_at: null };
  if (status === 'succeeded' && attempt) clearRetry(job);
  const tries = triesLine(attempt, plan);

  // Tell the people the job names, from this machine. They get the detail; end2end gets only that a message went out.
  const definition = readJson<Job>(jobFile(job));
  const when = state.period ? ` for ${state.period}` : '';
  const sent: Sent[] = (definition?.notify?.length || definition?.notify_web?.length) && !plan.retry_at
    ? await notify(definition, status === 'succeeded'
        ? {
            event: 'success', title: `${job}: finished${when}`, files: delivered,
            facts: [['Result', attempt && attempt.n > 1 ? `Succeeded on try ${attempt.n} of ${attempt.of}` : 'Succeeded'], ['Files', delivered.map((d) => path.basename(d)).join(', ') || 'None'], ['Saved to', definition.output_folder], ['Skill', `${state.skill}, version ${state.skill_version}`], ...(state.meta?.model ? [['Model', state.meta.model] as [string, string]] : []), machine()],
            lines: flags.length ? ['Different from the last good run:', ...flags.map((f) => `- ${f.local ?? f.text}`)] : [],
          }
        : {
            event: 'failure', title: `${job}: failed${when}${attempt && attempt.n > 1 ? ` after ${attempt.n} tries` : ''}`, files: [],
            facts: [['Result', 'Failed'], ['Reason', String(input.local_error ?? input.error ?? 'No reason was given.').slice(0, 500)], ...(tries ? [['Tries', tries] as [string, string]] : []), ['Skill', `${state.skill}, version ${state.skill_version}`], machine()],
            lines: ['Nothing was delivered.'],
          })
    : [];
  if (sent.length) writeJson(path.join(root, '.notified.json'), sent);

  // The whole report. Names, counts and times: nothing from inside the data.
  const report = {
    job, skill: state.skill, skill_version: state.skill_version, fingerprint: state.fingerprint, period: state.period, status,
    started_at: state.started_at, duration_ms: Date.now() - new Date(state.started_at).getTime(), computer: COMPUTER,
    sources: state.sources.map((s) => ({ name: s.name, kind: s.kind, rows: s.rows })), outputs: delivered.map((d) => path.basename(d)),
    ...(status === 'failed' ? { error: String(input.error ?? '').slice(0, 500) } : {}),
    ...(state.meta ? { trigger: state.meta.trigger, ...(state.meta.model ? { model: state.meta.model } : {}) } : {}),
    ...(Number.isInteger(input.tokens_in) ? { tokens_in: input.tokens_in } : {}), ...(Number.isInteger(input.tokens_out) ? { tokens_out: input.tokens_out } : {}),
    ...(flags.length ? { flags: flags.map((f) => ({ kind: f.kind, level: f.level, text: f.text })) } : {}),
    ...(sent.length ? { notified: forReport(sent) } : {}),
    ...(attempt ? { attempt: attempt.n, tries: attempt.of, ...(plan.retry_at ? { retry_at: plan.retry_at } : {}) } : {}),
  };
  let reported = false;
  let matches: boolean | null = null;
  try {
    const res = await api('/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) });
    reported = res.ok;
    if (res.ok) matches = ((await res.json()) as { matches_published: boolean }).matches_published;
  } catch {
    reported = false;
  }
  if (!reported) writeJson(path.join(dir('unsent'), `${run.replace('/', '--')}.json`), report);
  return { status, delivered, kept_for_next_time: kept, reported_to_end2end: reported, ran_the_approved_version: matches, ...(plan.retry_at ? { trying_again_at: plan.retry_at } : {}), changed_since_last_good_run: flags.map((f) => f.local ?? f.text), told: sent.map((s) => (s.ok ? `${s.kind}: sent${s.to ? ` to ${s.to}` : ''}` : `${s.kind}: not sent. ${s.error}`)), what_was_reported: report };
}

/** A run that could not even start (no sign-in to the AI vendor, say) is still a failed run, and end2end is told. */
export async function reportFailedStart(jobName: string, period: string | null, reason: string, meta: RunMeta, final = false, reported?: string): Promise<boolean> {
  const job = getJob(jobName);
  const attempt = meta.attempt;
  const plan = planRetry(job.name, period, attempt, final, reason);
  const tries = triesLine(attempt, plan);
  // A run that never started is news too, unless another try is on its way.
  const sent = (job.notify?.length || job.notify_web?.length) && !plan.retry_at
    ? await notify(job, {
        event: 'failure', title: `${job.name}: failed${period ? ` for ${period}` : ''}${attempt && attempt.n > 1 ? ` after ${attempt.n} tries` : ''}`, files: [],
        facts: [['Result', 'Failed before it started'], ['Reason', reason.slice(0, 500)], ...(tries ? [['Tries', tries] as [string, string]] : []), machine()], lines: ['No data was read and nothing was delivered.'],
      })
    : [];
  let skill;
  try {
    skill = skillMeta(job.skill);
  } catch {
    // end2end keeps runs by skill version. With no copy of the skill here there is none to name, so this one is told to people only.
    return false;
  }
  const report = {
    job: job.name, skill: job.skill, skill_version: skill.version, fingerprint: skill.fingerprint, period, status: 'failed', started_at: new Date().toISOString(), duration_ms: 0,
    computer: COMPUTER, sources: [], outputs: [], error: (reported ?? reason).slice(0, 500), trigger: meta.trigger, ...(meta.model ? { model: meta.model } : {}),
    ...(sent.length ? { notified: forReport(sent) } : {}),
    ...(attempt ? { attempt: attempt.n, tries: attempt.of, ...(plan.retry_at ? { retry_at: plan.retry_at } : {}) } : {}),
  };
  const res = await api('/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) }).catch(() => null);
  if (!res?.ok) writeJson(path.join(dir('unsent'), `${job.name}--failed-start-${Date.now()}.json`), report);
  return Boolean(res?.ok);
}

/** Reports that could not be sent at the time (offline, signed out) go out with the next sync. */
export async function sendUnsent(): Promise<number> {
  const folder = dir('unsent');
  let sent = 0;
  for (const f of readdirSync(folder)) {
    const report = readJson<unknown>(path.join(folder, f));
    if (!report) continue;
    const res = await api('/runner/runs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) }).catch(() => null);
    if (res?.ok) {
      const { rmSync } = await import('node:fs');
      rmSync(path.join(folder, f));
      sent++;
    }
  }
  return sent;
}
