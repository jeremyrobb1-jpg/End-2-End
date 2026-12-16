// Trying a failed scheduled run again. A run that fails with nobody there is tried
// again after a wait, a set number of times. People are told when a try succeeds or
// when the tries run out, not about each try in between. What is waiting to be tried
// again is kept in a file, so a restart does not forget it.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { Refused, dir, readJson, writeJson } from './store.js';

export interface RetryPolicy {
  /** How many more tries after the first one fails. 0 means never try again. */
  times: number;
  /** Minutes to wait after a failure before the next try. */
  wait_minutes: number;
}
export const DEFAULT_RETRY: RetryPolicy = { times: 2, wait_minutes: 15 };

/** `false` or `{ times: 0 }` turns retries off. Leaving it out means the default: two more tries, 15 minutes apart. */
export function validateRetry(input: unknown): RetryPolicy {
  if (input === false) return { times: 0, wait_minutes: DEFAULT_RETRY.wait_minutes };
  const r = (input ?? {}) as Record<string, unknown>;
  const times = r.times === undefined ? DEFAULT_RETRY.times : Number(r.times);
  const wait = r.wait_minutes === undefined ? DEFAULT_RETRY.wait_minutes : Number(r.wait_minutes);
  if (typeof input !== 'object' || input === null || !Number.isInteger(times) || times < 0 || times > 5 || !Number.isInteger(wait) || wait < 1 || wait > 720) {
    throw new Refused('"retry" says what happens when a scheduled run fails: times from 0 to 5 (how many more tries) and wait_minutes from 1 to 720. Use false for no more tries.');
  }
  return { times, wait_minutes: wait };
}

export const retryPolicy = (job: { retry?: RetryPolicy }): RetryPolicy => job.retry ?? DEFAULT_RETRY;
export const describeRetry = (p: RetryPolicy) => (p.times === 0 ? 'a failed run is not tried again' : `a failed run is tried ${p.times === 1 ? 'once more' : `${p.times} more times`}, ${p.wait_minutes} minutes apart`);

/** Which try this is. Travels with the run so its ending can decide whether another try follows. */
export interface Attempt {
  n: number;
  of: number;
  wait_minutes: number;
  /** The job's next scheduled time. A retry is never planned for after it: the next run takes over. */
  before: string | null;
  /** The schedule this try belongs to. */
  key: string;
}

/** A try that is waiting to happen. The reason stays on this machine. */
export interface Pending {
  key: string;
  period: string | null;
  attempt: number;
  of: number;
  at: string;
  failed_at: string;
  reason: string;
}

export type WhyNot = 'last try' | 'needs a person' | 'next run first' | 'not tried again';
export interface Plan {
  /** When the next try will start, or null when this failure is the end of it. */
  retry_at: string | null;
  why_not?: WhyNot;
}

const file = (job: string) => path.join(dir('jobs'), job, 'retry.json');
export const pendingRetry = (job: string) => readJson<Pending>(file(job));
export const clearRetry = (job: string) => rmSync(file(job), { force: true });
const waitMs = (a: Attempt) => Number(process.env.END2END_RETRY_WAIT_MS) || a.wait_minutes * 60_000;

/**
 * A scheduled try just failed: is there another one? Writes the answer down.
 * `final` marks a failure that waiting cannot fix, such as a skill this machine may no longer run.
 */
export function planRetry(job: string, period: string | null, attempt: Attempt | undefined, final: boolean, reason: string, now = new Date()): Plan {
  if (!attempt) return { retry_at: null }; // a person started this run; they are there to try again themselves
  clearRetry(job);
  if (attempt.of <= 1) return { retry_at: null, why_not: 'not tried again' };
  if (final) return { retry_at: null, why_not: 'needs a person' };
  if (attempt.n >= attempt.of) return { retry_at: null, why_not: 'last try' };
  const at = new Date(now.getTime() + waitMs(attempt));
  if (attempt.before && at.getTime() >= new Date(attempt.before).getTime()) return { retry_at: null, why_not: 'next run first' };
  writeJson(file(job), { key: attempt.key, period, attempt: attempt.n + 1, of: attempt.of, at: at.toISOString(), failed_at: now.toISOString(), reason: reason.slice(0, 500) } satisfies Pending);
  return { retry_at: at.toISOString() };
}

/** The words for a message or a log line about where the tries stand. */
export function triesLine(attempt: Attempt | undefined, plan: Plan): string | null {
  if (!attempt || attempt.of <= 1) return null;
  if (plan.retry_at) return `Try ${attempt.n} of ${attempt.of}. Trying again at ${plan.retry_at}.`;
  if (plan.why_not === 'needs a person') return `Try ${attempt.n} of ${attempt.of}. Not tried again: waiting will not fix this, someone has to.`;
  if (plan.why_not === 'next run first') return `Try ${attempt.n} of ${attempt.of}. Not tried again: the next scheduled run comes first.`;
  return `Try ${attempt.n} of ${attempt.of}. No more tries.`;
}
