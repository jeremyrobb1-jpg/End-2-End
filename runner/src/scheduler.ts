// The part of the unattended runner that decides what is due, runs it, and
// tells end2end the machine is alive. Kept apart from the command line so it
// can be driven directly.
import { api } from './auth.js';
import { type Job, listJobs } from './jobs.js';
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
      settings: {
        schedule: job.schedule ?? null, paused: job.paused === true, check: job.check ?? 'weekly', vendor: job.vendor ?? 'anthropic', may: allowed(job),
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

/** Run whatever is due, one job at a time. A run missed while the machine was off is made up once. */
export async function tick(now = new Date()) {
  for (const { job, state } of scheduled(now)) {
    const due = new Date(state.next_run_at);
    if (due.getTime() > now.getTime()) continue;
    const period = periodFor(job.schedule, due);
    const late = Math.round((now.getTime() - due.getTime()) / 60_000);
    const howLate = late >= 2880 ? `${Math.round(late / 1440)} days` : late >= 120 ? `${Math.round(late / 60)} hours` : `${late} minutes`;
    say(`${job.name}: starting${period ? ` for ${period}` : ''}${late > 5 ? ` (${howLate} late: this machine was not running at the scheduled time)` : ''}`);
    running = job.name;
    await checkIn();
    let status: 'succeeded' | 'failed' = 'failed';
    let reason = '';
    try {
      const out = await runUnattended(job.name, period, 'schedule');
      status = out.status;
      reason = out.reason ?? '';
      say(`${job.name}: ${out.status}${out.delivered.length ? `, delivered ${out.delivered.join(', ')}` : ''}${reason ? `: ${reason}` : ''} (${out.turns} steps, ${out.tokens_in + out.tokens_out} tokens)`);
      if (!out.reported) say(`${job.name}: end2end could not be told just now; the report is kept and will be sent later`);
    } catch (err) {
      reason = (err as Error).message;
      say(`${job.name}: failed: ${reason}`);
    }
    running = null;
    // The next time is counted from now, so a long outage is made up once, not once per missed day.
    saveScheduleState(job.name, { ...state, next_run_at: nextAfter(job.schedule, new Date()).toISOString(), last_run_at: new Date().toISOString(), last_status: status, ...(reason ? { last_reason: reason } : {}) });
    if (status === 'succeeded') keyless = 'ok';
    else if (/identity|sign-in|Keyless/i.test(reason)) keyless = reason;
    await checkIn();
  }
}

