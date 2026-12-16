// Where the runner keeps things on this computer, and small file helpers.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const setting = (name: string) => {
  const v = (process.env[name] ?? '').trim();
  // An unfilled extension setting arrives as its own template text; treat that as not set.
  return v && !v.startsWith('${') ? v : '';
};

export const SERVER = (setting('END2END_URL') || 'https://end2end-pf6v.onrender.com').replace(/\/+$/, '');
export const HOME = path.resolve(setting('END2END_HOME') || path.join(os.homedir(), 'end2end'));
export const COMPUTER = os.hostname();

export const dir = (...parts: string[]) => {
  const p = path.join(HOME, ...parts);
  mkdirSync(p, { recursive: true });
  return p;
};

/**
 * A plain-words "no". `reported` is the version of the reason that is safe to send to end2end
 * when the full one may carry a folder path or a database's own message, which can quote data.
 */
export class Refused extends Error {
  /** True when waiting cannot fix it: someone has to do something first. A scheduled run that fails this way is not tried again. */
  final = false;
  constructor(message: string, public reported?: string) {
    super(message);
  }
}

/** Mark a refusal as one that waiting cannot fix. */
export const needsAPerson = <T extends Refused>(refusal: T): T => {
  refusal.final = true;
  return refusal;
};

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Write through a temporary file so a crash never leaves half a file behind. */
export function writeJson(file: string, value: unknown, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), mode === undefined ? {} : { mode });
  renameSync(tmp, file);
}

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

/** Resolve a path a caller gave against a folder, refusing anything that would land outside it. */
export function inside(root: string, relative: string): string {
  if (typeof relative !== 'string' || !relative.trim() || relative.includes('\0')) throw new Refused('Give a file path.');
  if (path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative) || relative.startsWith('\\')) throw new Refused(`"${relative}" must be a path inside the run folder, not an absolute path.`);
  const full = path.resolve(root, relative);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Refused(`"${relative}" points outside the run folder.`);
  return full;
}

export const exists = existsSync;
