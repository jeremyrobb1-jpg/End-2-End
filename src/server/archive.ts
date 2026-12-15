// Turning an uploaded .zip / .skill into a clean list of files, and back.
// Everything here treats the upload as hostile: sizes, counts and paths are
// all checked before anything is stored.
import { unzipSync, zipSync, type Zippable } from 'fflate';
import { parse as parseYaml } from 'yaml';

export const MAX_ARCHIVE_BYTES = 30 * 1024 * 1024; // matches the vendors' 30 MB skill cap
export const MAX_FILES = 2000;
const MAX_PATH = 400;

export class ImportError extends Error {}

export interface SkillFile {
  path: string;
  content: Uint8Array;
}

const NOISE_SEGMENTS = new Set(['__MACOSX', '.git']);
const NOISE_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Returns a clean relative path, null for entries to skip, and throws on anything unsafe. */
export function normalizePath(raw: string): string | null {
  const p = raw.replace(/\\/g, '/');
  if (p.endsWith('/')) return null; // directory entry
  if (p.includes('\0') || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) {
    throw new ImportError(`The archive contains an unsafe path: ${JSON.stringify(raw)}.`);
  }
  const segments = p.split('/');
  if (segments.some((s) => s === '..' || s === '.' || s === '')) {
    throw new ImportError(`The archive contains an unsafe path: ${JSON.stringify(raw)}.`);
  }
  if (segments.some((s) => NOISE_SEGMENTS.has(s)) || NOISE_FILES.has(segments.at(-1)!)) return null;
  if (p.length > MAX_PATH) throw new ImportError(`A file path is longer than ${MAX_PATH} characters.`);
  return p;
}

export function readArchive(bytes: Uint8Array): SkillFile[] {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new ImportError('The upload is larger than 30 MB.');

  let declared = 0;
  let count = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter(file) {
        if (file.name.endsWith('/')) return false;
        count += 1;
        declared += file.originalSize;
        if (count > MAX_FILES) throw new ImportError(`The archive holds more than ${MAX_FILES} files.`);
        if (declared > MAX_ARCHIVE_BYTES) throw new ImportError('The archive unpacks to more than 30 MB.');
        return true;
      },
    });
  } catch (err) {
    if (err instanceof ImportError) throw err;
    throw new ImportError('That file is not a readable .zip or .skill archive.');
  }

  let files: SkillFile[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const path = normalizePath(name);
    if (path) files.push({ path, content });
  }
  if (files.length === 0) throw new ImportError('The archive is empty.');

  // A zipped folder usually wraps everything in one top-level directory. Unwrap it.
  if (!files.some((f) => f.path === 'SKILL.md')) {
    const first = files[0]!.path.split('/')[0]!;
    if (files.every((f) => f.path.startsWith(`${first}/`))) {
      files = files.map((f) => ({ path: f.path.slice(first.length + 1), content: f.content }));
    }
  }

  const seen = new Set<string>();
  let total = 0;
  for (const f of files) {
    if (seen.has(f.path)) throw new ImportError(`The archive lists ${f.path} twice.`);
    seen.add(f.path);
    total += f.content.byteLength;
  }
  if (total > MAX_ARCHIVE_BYTES) throw new ImportError('The archive unpacks to more than 30 MB.');

  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface SkillMeta {
  name: string;
  description: string;
}

/** Top-level "key: value" lines only, each value taken whole. Anything nested or continued means it is not simple enough to guess at. */
function lenientFrontMatter(block: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const m = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!m) return null;
    out[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

export function readSkillMeta(files: SkillFile[]): SkillMeta {
  const skillMd = files.find((f) => f.path === 'SKILL.md');
  if (!skillMd) {
    throw new ImportError('No SKILL.md was found at the top of the folder. A skill needs one.');
  }
  const text = new TextDecoder('utf-8').decode(skillMd.content).replace(/^﻿/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) {
    throw new ImportError('SKILL.md must start with a front matter block (--- lines) holding name and description.');
  }
  let front: unknown;
  try {
    front = parseYaml(match[1]!);
  } catch {
    // Skills in the wild often carry a description with ": " in it and no quotes, which strict YAML
    // rejects and the chat apps accept. Read such front matter the way they do: one "key: rest of line" each.
    front = lenientFrontMatter(match[1]!);
    if (!front) throw new ImportError('The front matter at the top of SKILL.md is not valid YAML.');
  }
  const fm = (front ?? {}) as Record<string, unknown>;
  const name = typeof fm.name === 'string' ? fm.name.trim() : '';
  const description = typeof fm.description === 'string' ? fm.description.trim() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
    throw new ImportError(
      'The name in SKILL.md must be 1 to 64 characters of lowercase letters, numbers and hyphens.',
    );
  }
  if (!description) throw new ImportError('SKILL.md needs a description in its front matter.');
  if (description.length > 1024) throw new ImportError('The description in SKILL.md is longer than 1,024 characters.');
  return { name, description };
}

/** Pack files under one top-level folder, the layout both vendors accept. */
export function writeArchive(folder: string, files: SkillFile[]): Uint8Array {
  const tree: Zippable = {};
  for (const f of files) tree[`${folder}/${f.path}`] = [f.content, { level: 6 }];
  return zipSync(tree);
}
