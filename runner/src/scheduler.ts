// The part of the unattended runner that decides what is due, runs it, and
// tells end2end the machine is alive. Kept apart from the command line so it
// can be driven directly.
import { api } from './auth.js';
import { type Job, listJobs, reportFailedStart } from './jobs.js';
import { machine, notify } from './notify.js';
import { type Attempt, type Pending, clearRetry, pendingRetry, retryPolicy } from './retry.js';
import { describeSchedule, nextAfter, periodFor, saveScheduleState, scheduleState } from './schedule.js';
import { COMPUTER, Refused } from './store.js';
import { runUnattended } from './unattended.js';
import { type Vendor, KeylessRefused, aiName, forgetVendorToken, keylessSettings, vendorToken } from './vendor.js';
import { allowed, webState } from './websettings.js';
import { lastWitnessed } from './witness.js';

declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev';
export const say = (text: string) => console.log(`${new Date().toISOString()}  ${text}`);

/** Prove the keyless sign-in works for every AI this machine's scheduled jobs use, without asking a model anything. */
export async function checkKeyless(): Promise<string> {
  const used = [...new Set(listJobs().filter((j) => j.schedule).map((j) => j.vendor ?? 'anthropic'))] as Vendor[];
  // With nothing scheduled yet, try both and report whichever is set up.
  const vendors: Vendor[] = used.length ? used : ['anthropic', 'openai'];
  const ok: string[] = [];
  let notSetUp = '';
  for (const vendor of vendors) {
    try {
      forgetVendorToken();
      const k = await keylessSettings(vendor);
      const t = await vendorToken(k, true);
      ok.push(`${aiName(vendor)} accepted this machine's identity and gave it a token good for ${Math.round(t.expires_in_seconds / 60)} minutes (model ${k.model})`);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      if (!used.length && err instanceof KeylessRefused && /is not set up yet/.test(err.message)) {
        notSetUp ||= err.message;
        continue;
      }
      return err.message;
    }
  }
  return ok.length ? `ok: ${ok.join('; ')}` : notSetUp;
}

let keyless = '';
let running: string | null = null;
export const noteKeyless = (result: string) => void (keyless = result);
const startedAt = new Date().toISOString();

export function scheduled(now: Date) {
  return listJobs()
    .filter((j): j is Job & { schedule: NonNullable<Job['schedule']> } => Boolean(j.schedule) && !j.paused)
    .map((job) => ({ job, state: scheduleState(job.name, job.schedule, now) }));
}

export async function checkIn() {
  const now = new Date();
  // Every job on the machine, scheduled or not, with what the website needs to show and change it. Names, times and counts.
  const jobs = listJobs().map((job) => {
    const state = job.schedule ? scheduleState(job.name, job.schedule, now) : null;
    const web = webState(job.name);
    return {
      name: job.name, skill: job.skill, schedule: job.schedule ? `${describeSchedule(job.schedule)}${job.paused ? ' (paused)' : ''}` : 'No schedule: runs only when asked',
      next_run_at: state && !job.paused ? state.next_run_at : null, last_run_at: state?.last_run_at ?? null, last_status: state?.last_status ?? null, running: running === job.name,
      // A failed run that is waiting for another try: which try, and when. The reason stays here.
      retry: job.schedule && !job.paused ? ((p) => (p ? { attempt: p.attempt, of: p.of, at: p.at } : null))(pendingRetry(job.name)) : null,
      settings: {
        schedule: job.schedule ?? null, paused: job.paused === true, check: job.check ?? 'weekly', retry: retryPolicy(job), vendor: job.vendor ?? 'anthropic', may: allowed(job),
        web_rev: web?.rev ?? 0, web_refused: web?.refused ?? [],
        tell: [
          ...(job.notify ?? []).map((c) => ({ via: 'machine', kind: c.kind, on: c.on ?? ['success', 'failure', 'flag'], ...(c.kind === 'email' ? { people: c.to.length, attach: c.attach === true } : {}) })),
          ...(job.notify_web ?? []).map((c) => ({ via: 'website', kind: c.kind, on: c.on ?? [], ...(c.kind === 'email' ? { people: c.to.length, attach: c.attach === true } : {}) })),
        ],
      },
    };
  });
  await api('/runner/heartbeat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ computer: COMPUTER, version: VERSION, started_at: startedAt, keyless: keyless.startsWith('ok') ? 'ok' : keyless, jobs, record: lastWitnessed() ?? undefined }),
  }).catch(() => null);
}

/** A failed run was waiting for another try that will now not happen. Its failure message was held back, so it goes out now. */
async function dropRetry(job: Job, pending: Pending, why: string) {
  clearRetry(job.name);
  say(`${job.name}: the try that was waiting${pending.period ? ` for ${pending.period}` : ''} will not happen: ${why}`);
  if (!job.notify?.length && !job.notify_web?.length) return;
  await notify(job, {
    event: 'failure', title: `${job.name}: failed${pending.period ? ` for ${pending.period}` : ''}`, files: [],
    facts: [['Result', 'Failed'], ['Reason', pending.reason || 'No reason was given.'], ['Tries', `${pending.attempt - 1} of ${pending.of}. Not tried again: ${why}.`], machine()], lines: ['Nothing was delivered.'],
  }).catch(() => []);
}

/**
 * Run whatever is due, one job at a time. A run missed while the machine was off is made up once.
 * A scheduled run that failed is tried again after a wait, as many times as the job allows.
 */
export async function tick(now = new Date()) {
  // A try that is waiting belongs to a schedule. With the schedule gone or changed it will not happen, and people are told.
  for (const job of listJobs()) {
    const pending = pendingRetry(job.name);
    if (!pending) continue;
    if (!job.schedule) await dropRetry(job, pending, 'the job no longer has a schedule');
    else if (pending.key !== JSON.stringify(job.schedule)) await dropRetry(job, pending, 'the schedule was changed');
  }
  for (const { job, state } of scheduled(now)) {
    const due = new Date(state.next_run_at);
    const isDue = due.getTime() <= now.getTime();
    let pending = pendingRetry(job.name);
    if (pending && isDue) {
      await dropRetry(job, pending, 'the next scheduled run is due');
      pending = null;
    }
    if (!isDue && !(pending && new Date(pending.at).getTime() <= now.getTime())) continue;
    const policy = retryPolicy(job);
    const period = pending ? pending.period : periodFor(job.schedule, due);
    // If the job now allows fewer tries than when the first one failed, the try that is waiting is the last.
    const attempt: Attempt = pending
      ? { n: pending.attempt, of: Math.max(pending.attempt, Math.min(pending.of, 1 + policy.times)), wait_minutes: policy.wait_minutes, before: state.next_run_at, key: state.key }
      : { n: 1, of: 1 + policy.times, wait_minutes: policy.wait_minutes, before: nextAfter(job.schedule, now).toISOString(), key: state.key };
    const late = pending ? 0 : Math.round((now.getTime() - due.getTime()) / 60_000);
    const howLate = late >= 2880 ? `${Math.round(late / 1440)} days` : late >= 120 ? `${Math.round(late / 60)} hours` : `${late} minutes`;
    say(`${job.name}: starting${period ? ` for ${period}` : ''}${attempt.n > 1 ? ` (try ${attempt.n} of ${attempt.of})` : ''}${late > 5 ? ` (${howLate} late: this machine was not running at the scheduled time)` : ''}`);
    running = job.name;
    await checkIn();
    let status: 'succeeded' | 'failed' = 'failed';
    let reason = '';
    try {
      const out = await runUnattended(job.name, period, 'schedule', undefined, attempt);
      status = out.status;
      reason = out.reason ?? '';
      say(`${job.name}: ${out.status}${out.delivered.length ? `, delivered ${out.delivered.join(', ')}` : ''}${reason ? `: ${reason}` : ''} (${out.turns} steps, ${out.tokens_in + out.tokens_out} tokens)`);
      if (!out.reported) say(`${job.name}: end2end could not be told just now; the report is kept and will be sent later`);
    } catch (err) {
      reason = (err as Error).message;
      say(`${job.name}: failed: ${reason}`);
      // Something broke outside the run's own handling. It still counts as a failed try.
      await reportFailedStart(job.name, period, reason, { trigger: 'schedule', attempt }).catch(() => false);
    }
    running = null;
    const again = status === 'failed' ? pendingRetry(job.name) : null;
    if (again) say(`${job.name}: will try again at ${again.at} (try ${again.attempt} of ${again.of})`);
    else if (status === 'failed' && attempt.of > 1) say(`${job.name}: not tried again${attempt.n >= attempt.of ? `: that was try ${attempt.n} of ${attempt.of}` : ''}`);
    // The next time is counted from now, so a long outage is made up once, not once per missed day. A retry leaves the schedule where it was.
    saveScheduleState(job.name, { ...state, ...(pending ? {} : { next_run_at: nextAfter(job.schedule, new Date()).toISOString() }), last_run_at: new Date().toISOString(), last_status: status, ...(reason ? { last_reason: reason } : {}) });
    if (status === 'succeeded') keyless = 'ok';
    else if (/identity|sign-in|Keyless/i.test(reason)) keyless = reason;
    await checkIn();
  }
}
