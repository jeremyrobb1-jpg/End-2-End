// When a job runs by itself. A schedule is a cadence, a clock time and a time
// zone. The times here are worked out in that zone, so "06:00 on the 3rd" stays
// 06:00 when the clocks change.
import path from 'node:path';
import { Refused, dir, readJson, writeJson } from './store.js';

export interface Schedule {
  cadence: 'daily' | 'weekly' | 'monthly';
  time: string; // HH:MM, 24-hour
  weekday?: number; // weekly: 0 Sunday … 6 Saturday
  day?: number; // monthly: 1–28
  timezone: string;
  /** Which month the run is for. A month-end job that runs on the 3rd is for the month before. */
  period: 'previous_month' | 'current_month' | 'none';
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function validateSchedule(input: unknown): Schedule {
  const s = (input ?? {}) as Record<string, unknown>;
  if (s.cadence !== 'daily' && s.cadence !== 'weekly' && s.cadence !== 'monthly') throw new Refused('schedule.cadence must be daily, weekly or monthly.');
  const time = String(s.time ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Refused('schedule.time must be a 24-hour time such as 06:00.');
  const timezone = String(s.timezone ?? '');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    throw new Refused('schedule.timezone must be a time zone name such as America/Chicago.');
  }
  if (!timezone) throw new Refused('schedule.timezone must be a time zone name such as America/Chicago.');
  const period = s.period === undefined ? 'none' : s.period;
  if (period !== 'previous_month' && period !== 'current_month' && period !== 'none') throw new Refused('schedule.period must be previous_month, current_month or none.');
  const out: Schedule = { cadence: s.cadence, time, timezone, period };
  if (s.cadence === 'weekly') {
    const weekday = Number(s.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Refused('A weekly schedule needs weekday: 0 for Sunday up to 6 for Saturday.');
    out.weekday = weekday;
  }
  if (s.cadence === 'monthly') {
    const day = Number(s.day);
    if (!Number.isInteger(day) || day < 1 || day > 28) throw new Refused('A monthly schedule needs day: 1 to 28, so it exists in every month.');
    out.day = day;
  }
  return out;
}

export function describeSchedule(s: Schedule): string {
  const at = `at ${s.time} (${s.timezone})`;
  const what = s.cadence === 'daily' ? `Every day ${at}` : s.cadence === 'weekly' ? `Every ${DAYS[s.weekday!]} ${at}` : `Day ${s.day} of each month ${at}`;
  return s.period === 'previous_month' ? `${what}, for the month before` : s.period === 'current_month' ? `${what}, for that month` : what;
}

function localParts(timezone: string, at: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute) };
}

/** The instant at which a wall-clock time happens in a zone. */
function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timezone: string): Date {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  let t = wanted;
  for (let i = 0; i < 3; i++) {
    const p = localParts(timezone, new Date(t));
    t += wanted - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  return new Date(t);
}

/** The first scheduled time strictly after a moment. */
export function nextAfter(s: Schedule, after: Date): Date {
  const [hour, minute] = s.time.split(':').map(Number) as [number, number];
  const start = localParts(s.timezone, after);
  for (let offset = 0; offset < 64; offset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
    if (s.cadence === 'weekly' && date.getUTCDay() !== s.weekday) continue;
    if (s.cadence === 'monthly' && date.getUTCDate() !== s.day) continue;
    const t = zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, s.timezone);
    if (t.getTime() > after.getTime()) return t;
  }
  throw new Error('no next time found for this schedule');
}

/** The month a run scheduled for a given moment is about, as YYYY-MM, or null. */
export function periodFor(s: Schedule, scheduledFor: Date): string | null {
  if (s.period === 'none') return null;
  const p = localParts(s.timezone, scheduledFor);
  const d = new Date(Date.UTC(p.year, p.month - 1 - (s.period === 'previous_month' ? 1 : 0), 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// What the runner remembers about each job's schedule between ticks and restarts.
export interface ScheduleState {
  key: string; // the schedule this state belongs to; a changed schedule starts over
  next_run_at: string;
  last_run_at?: string;
  last_status?: 'succeeded' | 'failed';
  last_reason?: string;
}

const stateFile = (job: string) => path.join(dir('jobs'), job, 'schedule.json');

export function scheduleState(job: string, s: Schedule, now: Date): ScheduleState {
  const key = JSON.stringify(s);
  const have = readJson<ScheduleState>(stateFile(job));
  if (have && have.key === key && !Number.isNaN(new Date(have.next_run_at).getTime())) return have;
  // First sight of this schedule: wait for its next time rather than running at once.
  const fresh: ScheduleState = { key, next_run_at: nextAfter(s, now).toISOString(), ...(have?.last_run_at ? { last_run_at: have.last_run_at, last_status: have.last_status } : {}) };
  writeJson(stateFile(job), fresh);
  return fresh;
}

export function saveScheduleState(job: string, state: ScheduleState) {
  writeJson(stateFile(job), state);
}
