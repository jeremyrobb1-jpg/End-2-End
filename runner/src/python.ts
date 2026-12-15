// Running a skill's scripts with Python on this computer. A skill that ships a
// requirements.txt gets its own environment, built once per approved version.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { skillDir, type SkillMeta } from './skills.js';
import { Refused, dir, exists } from './store.js';
import { writeFileSync } from 'node:fs';

interface Ran {
  code: number | null;
  out: string;
  timedOut: boolean;
}

function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv }): Promise<Ran> {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, opts.timeoutMs);
    const take = (d: Buffer) => {
      out += d.toString('utf8');
      if (out.length > 400_000) out = out.slice(-200_000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, out: err.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, timedOut });
    });
  });
}

let system: string[] | null = null;
function systemPython(): string[] {
  if (system) return system;
  const candidates = process.platform === 'win32' ? [['py', '-3'], ['python'], ['python3']] : [['python3'], ['python']];
  for (const c of candidates) {
    const r = spawnSync(c[0]!, [...c.slice(1), '-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], { encoding: 'utf8', windowsHide: true });
    const m = r.status === 0 ? r.stdout.trim().match(/^(\d+) (\d+)$/) : null;
    if (m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 9))) return (system = c);
  }
  throw new Refused('Python 3.9 or newer was not found on this computer. Skills with scripts need it. Install Python from python.org or the Microsoft Store, then try again.');
}

/** The Python to run this skill's scripts with, building its environment on first use. */
export async function pythonFor(skill: SkillMeta): Promise<string[]> {
  const sys = systemPython();
  if (!skill.files.some((f) => f.path === 'requirements.txt')) return sys;
  const env = dir('envs', `${skill.name}-${skill.fingerprint.slice(0, 12)}`);
  const exe = process.platform === 'win32' ? path.join(env, 'Scripts', 'python.exe') : path.join(env, 'bin', 'python');
  if (exists(path.join(env, '.ready'))) return [exe];
  const made = await run(sys[0]!, [...sys.slice(1), '-m', 'venv', env], { timeoutMs: 180_000 });
  if (made.code !== 0) throw new Refused(`Could not create a Python environment for ${skill.name}: ${made.out.trim().slice(-400)}`);
  const pip = await run(exe, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '-r', path.join(skillDir(skill.name), 'requirements.txt')], { timeoutMs: 900_000 });
  if (pip.code !== 0) throw new Refused(`Could not install what ${skill.name} needs (requirements.txt): ${pip.out.trim().slice(-600)}`);
  writeFileSync(path.join(env, '.ready'), new Date().toISOString());
  return [exe];
}

export async function runPython(python: string[], script: string, args: string[], cwd: string): Promise<Ran> {
  // Scripts get the user's normal environment minus anything that looks like a credential.
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL)/i.test(k)) env[k] = v;
  Object.assign(env, { PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' });
  return run(python[0]!, [...python.slice(1), script, ...args], { cwd, timeoutMs: 300_000, env });
}
