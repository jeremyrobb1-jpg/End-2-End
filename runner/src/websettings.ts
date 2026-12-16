// Changes made on the end2end website: when a job runs, how often it is checked,
// whether it is paused, and which members are told by email. The machine asks for
// them at each check-in and applies only what its own job file allows. The machine
// has the last word: what it refuses, it says, and the website shows it.
import path from 'node:path';
import { api } from './auth.js';
import { jobFolder } from './baseline.js';
import { type Job, listJobs } from './jobs.js';
import type { Channel, NotifyEvent } from './notify.js';
import { retryPolicy, validateRetry } from './retry.js';
import { type Schedule, validateSchedule } from './schedule.js';
import { Refused, dir, readJson, writeJson } from './store.js';

export interface WebSetting {
  job: string;
  rev: number;
  schedule: unknown;
  paused: boolean;
  check: string | null;
  /** What happens after a failed run. Absent or null: as the job file has it. */
  retry?: { times: number; wait_minutes: number } | null;
  tell: { to: string[]; on: NotifyEvent[]; attach: boolean }[];
}

/** What this machine did with the newest change from the website. */
export interface WebState {
  rev: number;
  applied_at: string;
  /** Parts the machine did not take, each with the reason. Empty when everything was applied. */
  refused: string[];
  /** The addresses as they stood when applied. A group that gains or loses a member changes them with no new change on the website. */
  tell_key?: string;
}

const stateFile = (job: string) => path.join(jobFolder(job), 'website.json');
export const webState = (job: string) => readJson<WebState>(stateFile(job));

/** What the job file lets the website change. With nothing said: the schedule, and who gets the message, but not the files. */
export function allowed(job: Job): { schedule: boolean; recipients: 'message' | 'files' | false } {
  return { schedule: job.website?.schedule !== false, recipients: job.website?.recipients === undefined ? 'message' : job.website.recipients };
}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const EVENTS: NotifyEvent[] = ['success', 'failure', 'flag'];

const shape = (x: unknown): string => {
  try {
    return x === null || x === undefined ? 'none' : JSON.stringify(Object.entries(validateSchedule(x)).sort(([a], [b]) => a.localeCompare(b)));
  } catch {
    return 'not valid';
  }
};
/** True when the website asks for a schedule, pause or check rhythm other than the one the job file has. */
function asksForAnotherSchedule(s: WebSetting, job: Job): boolean {
  if (shape(s.schedule) !== shape(job.schedule)) return true;
  if (Boolean(s.paused) !== (job.paused === true)) return true;
  if ((s.check === 'daily' || s.check === 'weekly' || s.check === 'monthly') && s.check !== (job.check ?? 'weekly')) return true;
  const now = retryPolicy(job);
  return Boolean(s.retry) && (Number(s.retry!.times) !== now.times || Number(s.retry!.wait_minutes) !== now.wait_minutes);
}

/** Ask end2end for changes and apply the new ones. Never throws: a machine that cannot reach end2end carries on as it was. */
export async function applyWebSettings(say: (line: string) => void = () => {}): Promise<number> {
  let settings: WebSetting[];
  try {
    const res = await api('/runner/job-settings');
    if (!res.ok) return 0;
    settings = ((await res.json()) as { settings: WebSetting[] }).settings;
  } catch (err) {
    if (err instanceof Refused) return 0;
    throw err;
  }
  let applied = 0;
  const jobs = listJobs();
  for (const s of Array.isArray(settings) ? settings : []) {
    const job = jobs.find((j) => j.name === s.job);
    if (!job || !Number.isInteger(s.rev)) continue;
    const have = webState(job.name);
    const tellKey = JSON.stringify(s.tell);
    if ((have?.rev ?? 0) >= s.rev && have?.tell_key === tellKey) continue;
    const fresh = (have?.rev ?? 0) < s.rev;
    const may = allowed(job);
    const refused: string[] = [];
    const next: Job = { ...job };

    if (may.schedule) {
      if (s.schedule === null || s.schedule === undefined) delete next.schedule;
      else {
        try {
          next.schedule = validateSchedule(s.schedule) as Schedule;
        } catch (err) {
          refused.push(`The schedule was not taken: ${(err as Error).message}`);
        }
      }
      if (s.paused) next.paused = true;
      else delete next.paused;
      if (s.check === 'daily' || s.check === 'weekly' || s.check === 'monthly') next.check = s.check;
      if (s.retry) {
        try {
          next.retry = validateRetry(s.retry);
        } catch (err) {
          refused.push(`What happens after a failed run was not taken: ${(err as Error).message}`);
        }
      }
    } else if (asksForAnotherSchedule(s, job)) {
      // A change that leaves the schedule as the file has it (new recipients, say) is not a refusal.
      refused.push('The schedule is locked in the job file on this machine.');
    }

    if (may.recipients === false) {
      if (s.tell.length) refused.push('Recipients are locked in the job file on this machine.');
    } else {
      const channels: Channel[] = [];
      let withheld = false;
      for (const t of s.tell.slice(0, 20)) {
        const to = (Array.isArray(t.to) ? t.to : []).filter((a) => typeof a === 'string' && ADDRESS.test(a)).slice(0, 50);
        const on = (Array.isArray(t.on) ? t.on : []).filter((e) => EVENTS.includes(e));
        if (!to.length || !on.length) continue;
        if (t.attach && may.recipients !== 'files') withheld = true;
        channels.push({ kind: 'email', to, on, ...(t.attach && may.recipients === 'files' ? { attach: true } : {}) });
      }
      if (channels.length) next.notify_web = channels;
      else delete next.notify_web;
      if (withheld) refused.push('People chosen on the website get the message without the files. Sending them files has to be allowed in the job file on this machine.');
    }

    next.updated_at = new Date().toISOString();
    writeJson(path.join(dir('jobs'), job.name, 'job.json'), next);
    writeJson(stateFile(job.name), { rev: s.rev, applied_at: new Date().toISOString(), refused, tell_key: tellKey } satisfies WebState);
    applied++;
    say(fresh ? `${job.name}: took change ${s.rev} from the website${refused.length ? `, except: ${refused.join(' ')}` : ''}` : `${job.name}: the people to tell changed with their groups`);
  }
  return applied;
}
