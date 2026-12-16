// What the last good run of a job looked like, kept on this machine, and how to
// compare something newer against it. The baseline holds column names and file
// fingerprints, so it never leaves the machine: end2end is told counts, not names.
import path from 'node:path';
import type { SourceResult } from './sources.js';
import { dir, readJson, writeJson } from './store.js';

export interface Finding {
  kind: 'data' | 'model' | 'skill' | 'reference' | 'delivery';
  /** flag: someone should look. note: something changed, and may be fine. */
  level: 'flag' | 'note';
  /** Safe to send to end2end: names of sources and counts, nothing from inside the data. */
  text: string;
  /** The same finding with the detail a person at the machine needs. Stays on the machine. */
  local?: string;
}

export interface BaselineSource {
  name: string;
  kind: string;
  rows: number | null;
  columns: string[];
  sha256?: string;
}

export interface Baseline {
  at: string;
  run: string;
  period: string | null;
  skill_version: number;
  model: string | null;
  sources: BaselineSource[];
  kept: { file: string; sha256: string }[];
}

export const jobFolder = (name: string) => path.join(dir('jobs'), name);
export const baselineFile = (job: string) => path.join(jobFolder(job), 'baseline.json');
export const readBaseline = (job: string) => readJson<Baseline>(baselineFile(job));
export const writeBaseline = (job: string, b: Baseline) => writeJson(baselineFile(job), b);

const n = (v: number) => v.toLocaleString('en-US');
const count = (v: number, one: string) => `${n(v)} ${one}${v === 1 ? '' : 's'}`;

/** Compare one source as it is now with how it was at the last good run. */
export function compareSource(was: BaselineSource, now: Pick<SourceResult, 'rows' | 'columns'> & { sha256?: string }, samePeriod: string | false): Finding[] {
  const out: Finding[] = [];
  const name = was.name;
  const gone = was.columns.filter((c) => !now.columns.includes(c));
  const added = now.columns.filter((c) => !was.columns.includes(c));
  if (gone.length) {
    out.push({ kind: 'data', level: 'flag', text: `${name}: ${count(gone.length, 'column')} that ${gone.length === 1 ? 'was' : 'were'} there at the last good run ${gone.length === 1 ? 'is' : 'are'} gone.`, local: `${name}: gone: ${gone.join(', ')}` });
  }
  if (added.length) out.push({ kind: 'data', level: 'note', text: `${name}: ${count(added.length, 'new column')} since the last good run.`, local: `${name}: new: ${added.join(', ')}` });
  if (was.rows !== null && now.rows !== null) {
    const change = was.rows > 0 ? Math.round(((now.rows - was.rows) / was.rows) * 100) : 0;
    if (now.rows === 0 && was.rows > 0) {
      out.push({ kind: 'data', level: 'flag', text: `${name}: returns no rows now. The last good run had ${n(was.rows)}.` });
    } else if (was.rows > 0 && Math.abs(now.rows - was.rows) / was.rows > 0.5) {
      out.push({ kind: 'data', level: 'flag', text: `${name}: rows went from ${n(was.rows)} to ${n(now.rows)} (${change > 0 ? '+' : ''}${change}%)${samePeriod ? ` for ${samePeriod}, a period already run` : ' compared with the last good run'}.` });
    } else if (samePeriod && now.rows !== was.rows) {
      out.push({ kind: 'data', level: 'note', text: `${name}: ${samePeriod} now has ${n(now.rows)} rows. It had ${n(was.rows)} when it was run, so the data for a period already reported has changed.` });
    }
  }
  if (samePeriod && was.sha256 && now.sha256 && was.sha256 !== now.sha256) {
    out.push({ kind: 'data', level: 'note', text: `${name}: the file for ${samePeriod}, a period already run, has been changed since that run.` });
  }
  return out;
}

/** What is different about this run compared with the last good one. Attached to the run; the run goes ahead. */
export function runFindings(base: Baseline | null, run: { skill_version: number; model: string | null; sources: SourceResult[] }): Finding[] {
  if (!base) return [];
  const out: Finding[] = [];
  for (const s of run.sources) {
    const was = base.sources.find((b) => b.name === s.name);
    if (was) out.push(...compareSource(was, s, false));
  }
  if (run.skill_version !== base.skill_version) out.push({ kind: 'skill', level: 'note', text: `The skill changed from version ${base.skill_version} to version ${run.skill_version} since the last good run.` });
  if (base.model && run.model && base.model !== run.model) out.push({ kind: 'model', level: 'note', text: `The model changed from ${base.model} to ${run.model} since the last good run.` });
  return out;
}
