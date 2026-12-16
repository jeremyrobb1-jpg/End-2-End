// The health check: between runs, look at everything a recurring job depends on
// and say what changed since its last good run. It reads the data's shape, never
// keeps the data, asks no model anything, and stops nothing: a job with a flag
// still runs on schedule. What goes to end2end is counts and source names. The
// detail (which columns, which folder) stays in a log on this machine.
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { api } from './auth.js';
import { type Finding, compareSource, jobFolder, readBaseline } from './baseline.js';
import { type Job, getJob, listJobs } from './jobs.js';
import { periodFor, scheduleState } from './schedule.js';
import { syncSkills, verifySkill } from './skills.js';
import { forReport, machine, notify } from './notify.js';
import { runSource } from './sources.js';
import { COMPUTER, Refused, exists, readJson, sha256, writeJson } from './store.js';
import { aiName, keylessSettings, modelState } from './vendor.js';

export interface CheckResult {
  job: string;
  skill: string;
  status: 'ok' | 'flagged';
  checked_at: string;
  trigger: 'schedule' | 'person';
  /** The last good run this was compared with: its period, or the day it ran. Null when the job has never run. */
  compared_with: string | null;
  findings: Finding[];
  reported?: boolean;
  /** Who was told, when the job's health changed. */
  told?: string[];
}

export const healthFile = (job: string) => path.join(jobFolder(job), 'health.json');
export const healthLog = (job: string) => path.join(jobFolder(job), 'health-log.jsonl');
export const lastCheck = (job: string) => readJson<CheckResult>(healthFile(job));

const EVERY: Record<NonNullable<Job['check']>, number> = { daily: 86_400_000, weekly: 7 * 86_400_000, monthly: 30 * 86_400_000 };
export const describeCheck = (job: Job) => ({ daily: 'every day', weekly: 'every week', monthly: 'every month' })[job.check ?? 'weekly'];

export function checkDue(job: Job, now = new Date()): boolean {
  const last = lastCheck(job.name);
  const every = Number(process.env.END2END_CHECK_MS) || EVERY[job.check ?? 'weekly'];
  return !last || now.getTime() - new Date(last.checked_at).getTime() >= every;
}

/** Look at one job now. Never throws for a problem with the job: a problem is a finding. */
export async function checkJob(jobName: string, trigger: CheckResult['trigger'] = 'person'): Promise<CheckResult> {
  const job = getJob(jobName);
  const base = readBaseline(job.name);
  const findings: Finding[] = [];
  const add = (kind: Finding['kind'], level: Finding['level'], text: string, local?: string) => findings.push({ kind, level, text, ...(local && local !== text ? { local } : {}) });
  const refused = (err: unknown): Refused => {
    if (err instanceof Refused) return err;
    throw err;
  };

  // The skill: still published, still allowed for this machine's account, and the approved files.
  try {
    await syncSkills();
  } catch (err) {
    refused(err);
    add('skill', 'note', 'end2end could not be reached, so the skill was checked against the copy on this machine.');
  }
  try {
    const skill = verifySkill(job.skill);
    if (base && skill.version !== base.skill_version) add('skill', 'note', `The skill changed from version ${base.skill_version} to version ${skill.version} since the last good run.`);
  } catch (err) {
    const r = refused(err);
    add('skill', 'flag', r.reported ?? r.message, r.message);
  }

  // The data: read every source the way a run would, keep only its shape, then delete what was read.
  // Compared for the period of the last good run, so "the same question" is asked twice.
  const period = base ? base.period : job.schedule ? periodFor(job.schedule, new Date(scheduleState(job.name, job.schedule, new Date()).next_run_at)) : null;
  const tmp = path.join(jobFolder(job.name), `.check-${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    for (const s of job.sources) {
      // A job with no schedule and no good run yet has no month to read for: nothing to say about a source that needs one.
      if (!base && !period && JSON.stringify(s).includes('{{period')) continue;
      try {
        const now = await runSource(s, period, tmp);
        const was = base?.sources.find((b) => b.name === s.name);
        if (was) findings.push(...compareSource(was, { ...now, ...(s.kind === 'file' ? { sha256: sha256(readFileSync(path.join(tmp, now.file))) } : {}) }, period ?? false));
        else if (base) add('data', 'note', `${s.name}: is a new source since the last good run.`);
      } catch (err) {
        const r = refused(err);
        // With no good run yet, a file for a period still to come is not a problem.
        add('data', base ? 'flag' : 'note', r.reported ?? `${s.name}: could not be read.`, r.message);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (base) for (const b of base.sources) if (!job.sources.some((s) => s.name === b.name)) add('data', 'note', `${b.name}: was a source at the last good run and is no longer in the job.`);
  if (!base) add('data', 'note', 'This job has not had a good run yet, so there is nothing to compare with.');

  // The model: still offered, not on its way out, and the same one as last time.
  try {
    const k = await keylessSettings(job.vendor ?? 'anthropic');
    const ai = aiName(k.vendor);
    const m = await modelState(k);
    if (m.state === 'missing') add('model', 'flag', `${ai} no longer offers the model ${k.model}. An admin chooses another under Admin settings, Vendors.`);
    else if (m.state === 'retired') add('model', 'flag', `${ai} has retired the model ${k.model}. An admin chooses another under Admin settings, Vendors.`);
    else if (m.state === 'deprecated') add('model', 'flag', `${ai} has marked the model ${k.model} as deprecated${m.retires ? `, with ${m.retires} as its date` : ''}. Choose a newer one before it is retired.`);
    else if (m.state === 'unknown') add('model', 'note', `Whether ${k.model} is still offered could not be confirmed: ${m.reason}.`);
    if (base?.model && base.model !== k.model) add('model', 'note', `The model changed from ${base.model} to ${k.model} since the last good run.`);
  } catch (err) {
    const r = refused(err);
    // A job that only runs when a person asks, inside Claude, needs no keyless sign-in.
    if (job.schedule) add('model', 'flag', r.reported ?? r.message, r.message);
  }

  // What the job carries from one run to the next: still there, and not edited by hand in between.
  for (const k of base?.kept ?? []) {
    const file = path.join(jobFolder(job.name), 'saved', k.file);
    if (!exists(file)) add('reference', 'flag', `${k.file}, which the job carries from one run to the next, is missing.`);
    else if (sha256(readFileSync(file)) !== k.sha256) add('reference', 'flag', `${k.file}, which the job carries from one run to the next, was changed outside a run.`);
  }

  // Where the result goes.
  if (exists(job.output_folder)) {
    try {
      accessSync(job.output_folder, constants.W_OK);
    } catch {
      add('delivery', 'flag', 'The folder the job delivers to cannot be written to.', `Cannot write to ${job.output_folder}`);
    }
  }

  const result: CheckResult = {
    job: job.name, skill: job.skill, status: findings.some((f) => f.level === 'flag') ? 'flagged' : 'ok', checked_at: new Date().toISOString(), trigger,
    compared_with: base ? base.period ?? base.at.slice(0, 10) : null, findings,
  };
  // People are told when the job's health changes: newly flagged, flagged for something new, or clear again. Not at every quiet check.
  const before = lastCheck(job.name);
  const flags = findings.filter((f) => f.level === 'flag');
  const flagsBefore = (before?.findings ?? []).filter((f) => f.level === 'flag').map((f) => f.text);
  const news = result.status === 'flagged' ? before?.status !== 'flagged' || flags.some((f) => !flagsBefore.includes(f.text)) : before?.status === 'flagged';
  const sent = news && (job.notify?.length || job.notify_web?.length)
    ? await notify(job, result.status === 'flagged'
        ? {
            event: 'flag', title: `${job.name}: the health check found ${flags.length} ${flags.length === 1 ? 'thing' : 'things'} to look at`, files: [],
            facts: [['Compared with', result.compared_with ? `the last good run (${result.compared_with})` : 'nothing yet'], machine()],
            lines: [...flags.map((f) => `- ${f.local ?? f.text}`), ...findings.filter((f) => f.level === 'note').map((f) => `- Also changed: ${f.local ?? f.text}`), 'The job still runs on schedule.'],
          }
        : { event: 'cleared', title: `${job.name}: the health check is clear again`, files: [], facts: [machine()], lines: ['Everything that was flagged has been dealt with.'] })
    : [];
  if (sent.length) result.told = sent.map((s) => (s.ok ? `${s.kind}: sent${s.to ? ` to ${s.to}` : ''}` : `${s.kind}: not sent. ${s.error}`));
  try {
    const res = await api('/runner/checks', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...result, told: undefined, computer: COMPUTER, findings: findings.map((f) => ({ kind: f.kind, level: f.level, text: f.text })), ...(sent.length ? { notified: forReport(sent) } : {}) }),
    });
    result.reported = res.ok;
  } catch (err) {
    refused(err);
    result.reported = false;
  }
  writeJson(healthFile(job.name), result);
  appendFileSync(healthLog(job.name), JSON.stringify(result) + '\n');
  return result;
}

/** Check every job whose turn has come. One line each, for the service log. */
export async function checkDueJobs(say: (line: string) => void, now = new Date()): Promise<void> {
  for (const job of listJobs()) {
    if (!checkDue(job, now)) continue;
    try {
      const r = await checkJob(job.name, 'schedule');
      const flags = r.findings.filter((f) => f.level === 'flag');
      say(`health check, ${job.name}: ${flags.length ? `${flags.length} to look at. ${flags.map((f) => f.local ?? f.text).join(' ')}` : 'nothing to look at'}${r.findings.length > flags.length ? ` (${r.findings.length - flags.length} change${r.findings.length - flags.length === 1 ? '' : 's'} noted)` : ''}${r.reported ? '' : '; end2end could not be told just now'}`);
    } catch (err) {
      say(`health check, ${job.name}: could not be done: ${(err as Error).message}`);
    }
  }
}
