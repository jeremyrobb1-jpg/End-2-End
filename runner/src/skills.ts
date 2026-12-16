// The local copy of the organization's published skills. Only approved,
// published versions are ever downloaded, and a skill is checked against the
// approved fingerprint again every time one of its scripts is about to run.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';
import { api } from './auth.js';
import { Refused, SLUG, dir, exists, needsAPerson, readJson, sha256, writeJson } from './store.js';

export interface SkillMeta {
  name: string;
  description: string;
  version: number;
  fingerprint: string;
  files: { path: string; sha256: string; size: number }[];
  synced_at: string;
}

const root = () => dir('skills');
const metaFile = (name: string) => path.join(root(), `${name}.json`);
export const skillDir = (name: string) => path.join(root(), name);

export function localSkills(): SkillMeta[] {
  return readdirSync(root())
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson<SkillMeta>(path.join(root(), f)))
    .filter((m): m is SkillMeta => Boolean(m?.name));
}

export function skillMeta(name: string): SkillMeta {
  const m = SLUG.test(name) ? readJson<SkillMeta>(metaFile(name)) : null;
  if (!m) throw needsAPerson(new Refused(`There is no skill named "${name}" on this computer. Either it is not published, or the account this computer is signed in with is not allowed to run it. An admin or maintainer sets who can run a skill in end2end.`, `There is no skill named "${name}" on the machine: not published, or its account is not allowed to run it.`));
  return m;
}

const intact = (m: SkillMeta) =>
  m.files.every((f) => {
    const file = path.join(skillDir(m.name), ...f.path.split('/'));
    return exists(file) && sha256(readFileSync(file)) === f.sha256;
  });

/** Bring this computer in line with what is published: download what changed, remove what is no longer published. */
export async function syncSkills() {
  const res = await api('/runner/skills');
  if (!res.ok) throw new Refused(`end2end answered ${res.status} when asked for the skills.`);
  const { skills } = (await res.json()) as { skills: Omit<SkillMeta, 'synced_at'>[] };
  const report: { name: string; version: number; change: string }[] = [];
  for (const s of skills) {
    if (!SLUG.test(s.name)) continue;
    const have = readJson<SkillMeta>(metaFile(s.name));
    if (have && have.fingerprint === s.fingerprint && have.version === s.version && intact(have)) {
      report.push({ name: s.name, version: s.version, change: 'up to date' });
      continue;
    }
    const dl = await api(`/runner/skills/${s.name}/archive`);
    if (!dl.ok) throw new Refused(`end2end answered ${dl.status} when asked for ${s.name}.`);
    const unpacked = unzipSync(new Uint8Array(await dl.arrayBuffer()));
    const staging = path.join(root(), `.staging-${s.name}-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    for (const f of s.files) {
      const data = unpacked[`${s.name}/${f.path}`];
      if (!data || sha256(data) !== f.sha256) throw new Refused(`The download of ${s.name} did not match the approved files (${f.path}). Nothing was installed.`);
      if (f.path.split('/').some((seg) => seg === '..' || seg === '') || path.isAbsolute(f.path)) throw new Refused(`${s.name} holds an unsafe file path.`);
      const target = path.join(staging, ...f.path.split('/'));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    rmSync(skillDir(s.name), { recursive: true, force: true });
    renameSync(staging, skillDir(s.name));
    writeJson(metaFile(s.name), { ...s, synced_at: new Date().toISOString() } satisfies SkillMeta);
    report.push({ name: s.name, version: s.version, change: !have ? 'installed' : have.version === s.version ? 'restored: the local copy had been changed' : `updated from version ${have.version}` });
  }
  const published = new Set(skills.map((s) => s.name));
  for (const m of localSkills()) {
    if (!published.has(m.name)) {
      rmSync(skillDir(m.name), { recursive: true, force: true });
      rmSync(metaFile(m.name), { force: true });
      report.push({ name: m.name, version: m.version, change: 'removed: no longer published, or this account is no longer allowed to run it' });
    }
  }
  return report;
}

/** Refuse to go on if any file of the skill differs from what was approved. */
export function verifySkill(name: string): SkillMeta {
  const m = skillMeta(name);
  for (const f of m.files) {
    const file = path.join(skillDir(name), ...f.path.split('/'));
    if (!exists(file) || sha256(readFileSync(file)) !== f.sha256) {
      throw new Refused(`${f.path} in the local copy of ${name} has been changed or removed since it was synced, so it is no longer the approved version. Call sync_skills to restore it.`);
    }
  }
  return m;
}

export function readSkillFile(name: string, file: string): string {
  const m = verifySkill(name);
  const entry = m.files.find((f) => f.path === file);
  if (!entry) throw new Refused(`${name} has no file at ${file}. Its files: ${m.files.map((f) => f.path).join(', ')}`);
  const full = path.join(skillDir(name), ...file.split('/'));
  if (statSync(full).size > 400_000) throw new Refused(`${file} is too large to read as text.`);
  const data = readFileSync(full);
  if (data.subarray(0, 8000).includes(0)) throw new Refused(`${file} is a binary file.`);
  return data.toString('utf8');
}
