// end2end local runner: a small server Claude Desktop starts on this computer.
// It gives the assistant a fixed set of tools for running approved skills
// against local data. It is the only thing that touches the data, and the only
// thing it ever tells end2end is that a run happened.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { api, beginSignIn, isSignedIn, signInPending, signOut } from './auth.js';
import { finishRun, getJob, listJobs, listRunFiles, readRunFile, runScript, saveJob, sendUnsent, startRun, writeRunFile } from './jobs.js';
import { localSkills, readSkillFile, syncSkills, verifySkill } from './skills.js';
import { COMPUTER, HOME, Refused, SERVER } from './store.js';

declare const __VERSION__: string;
const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : 'dev';

const server = new McpServer(
  { name: 'end2end local runner', version: VERSION },
  {
    instructions: [
      'This runs your organization\'s approved end2end skills on this computer, against data that stays on this computer.',
      'To run a saved job: list_jobs, then start_run, then read_skill for the job\'s skill and follow it, using run_script, read_run_file and write_run_file inside the run, then finish_run.',
      'To set one up the first time: sync_skills, list_skills, ask the person where the data comes from and where results should go, then save_job.',
      'Source data is deliberately not shown to you. Work from column names, row counts and what the skill\'s scripts print. Never ask the person to paste the data instead.',
      'Never ask for a password or key in chat. Database sign-ins use the Windows account or an environment variable named in the job.',
    ].join(' '),
  },
);

const answer = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });

/** Every tool answers in plain words, including when it has to say no. */
function tool<S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown> | unknown) {
  server.registerTool(name, { description, inputSchema: shape }, (async (args: z.infer<z.ZodObject<S>>) => {
    try {
      return answer(await run(args));
    } catch (err) {
      const text = err instanceof Refused ? err.message : `Something went wrong inside the runner: ${(err as Error).message}`;
      return { content: [{ type: 'text' as const, text }], isError: true };
    }
  }) as never);
}

tool('status', 'Whether this computer is signed in to end2end, where the runner keeps its files, and what is set up.', {}, async () => {
  let who: unknown = null;
  if (isSignedIn()) {
    const res = await api('/runner/me').catch(() => null);
    who = res?.ok ? await res.json() : 'signed in, but end2end could not be reached just now';
  }
  return {
    signed_in: isSignedIn(), account: who, sign_in_waiting_for_approval: signInPending(), end2end: SERVER, computer: COMPUTER, folder: HOME, runner_version: VERSION,
    skills: localSkills().map((s) => `${s.name} (version ${s.version})`), jobs: listJobs().map((j) => j.name),
  };
});

tool('sign_in', 'Connect this computer to the person\'s end2end account. Opens their browser to approve; no password is typed here. Returns a link to give them in case the browser did not open.', {}, async () => {
  if (isSignedIn()) {
    const res = await api('/runner/me').catch(() => null);
    if (res?.ok) return { already_signed_in: true, account: await res.json() };
  }
  const url = await beginSignIn();
  return { approve_here: url, next: 'Ask the person to approve in the browser tab that opened (or open the link). Then call status to confirm, and sync_skills.' };
});

tool('sign_out', 'Disconnect this computer from end2end. Skills and jobs already on the computer stay.', {}, () => {
  signOut();
  return 'This computer is signed out of end2end.';
});

tool('sync_skills', 'Download the organization\'s published skills to this computer, update changed ones, remove ones that are no longer published.', {}, async () => {
  const skills = await syncSkills();
  const sent = await sendUnsent().catch(() => 0);
  return { skills, ...(sent ? { earlier_run_reports_sent: sent } : {}) };
});

tool('list_skills', 'The skills on this computer, as last synced.', {}, () =>
  localSkills().map((s) => ({ name: s.name, version: s.version, description: s.description, synced_at: s.synced_at, files: s.files.map((f) => f.path) })),
);

tool('read_skill', 'Read a skill\'s instructions (its SKILL.md). Do this before running its scripts.', { skill: z.string() }, ({ skill }) => {
  const m = verifySkill(skill);
  return `# ${m.name}, version ${m.version}\nFiles: ${m.files.map((f) => f.path).join(', ')}\n\n${readSkillFile(skill, 'SKILL.md')}`;
});

tool('read_skill_file', 'Read one of a skill\'s other files, such as a reference document or a script.', { skill: z.string(), file: z.string() }, ({ skill, file }) => readSkillFile(skill, file));

tool('list_jobs', 'The jobs set up on this computer: which skill each runs, where its data comes from, where results go.', {}, () => listJobs());

const sourceShape = z
  .object({
    name: z.string().describe('Short name; becomes the file name, e.g. "actuals" gives actuals.csv'),
    kind: z.enum(['sqlserver', 'postgres', 'file', 'powerbi']),
    server: z.string().optional().describe('sqlserver: server or server\\instance'),
    host: z.string().optional().describe('postgres: host name'),
    port: z.number().optional(),
    database: z.string().optional(),
    user: z.string().optional().describe('postgres: user name'),
    password_env: z.string().optional().describe('postgres: NAME of an environment variable on this computer that holds the password. Never the password itself.'),
    ssl: z.boolean().optional(),
    trust_server_certificate: z.boolean().optional().describe('sqlserver: accept a self-signed certificate'),
    query: z.string().optional().describe('One read-only SELECT. May use {{period_start}}, {{period_end}}, {{year_start}}, {{period}}, {{year}}, {{month}}.'),
    path: z.string().optional().describe('file: full path on this computer. May use {{year}}, {{month}}, {{period}}.'),
  })
  .passthrough();

tool(
  'save_job',
  'Create or replace a job: a skill, its data sources and an output folder. SQL Server sources sign in as the Windows user. Queries must be a single read-only SELECT. Confirm the sources and folder with the person before saving.',
  { name: z.string(), skill: z.string(), description: z.string().optional(), output_folder: z.string().describe('Full path of the folder finished files are saved to'), sources: z.array(sourceShape) },
  (args) => saveJob(args as Record<string, unknown>),
);

tool('get_job', 'One job\'s full definition.', { job: z.string() }, ({ job }) => getJob(job));

tool(
  'start_run',
  'Start a run of a job: pulls every source into a new run folder on this computer and brings in files the job saved last time. Returns column names and row counts, not the data.',
  { job: z.string(), period: z.string().optional().describe('The month the run is for, as YYYY-MM') },
  ({ job, period }) => startRun(job, period),
);

tool('list_run_files', 'The files in a run folder.', { run: z.string() }, ({ run }) => listRunFiles(run));

tool('read_run_file', 'Read a text file a script or you wrote in the run folder. Source data files are not readable here.', { run: z.string(), file: z.string() }, ({ run, file }) => readRunFile(run, file));

tool('write_run_file', 'Write a text file into the run folder, such as a mapping or commentary file the skill asks for.', { run: z.string(), file: z.string(), content: z.string() }, ({ run, file, content }) =>
  writeRunFile(run, file, content),
);

tool(
  'run_script',
  'Run one of the skill\'s own approved Python scripts inside the run folder. Arguments are file names inside the run folder and plain options. Nothing else can be executed.',
  { run: z.string(), script: z.string().describe('e.g. scripts/analyze.py'), args: z.array(z.string()).optional() },
  ({ run, script, args }) => runScript(run, script, args ?? []),
);

tool(
  'finish_run',
  'Finish a run: copy the output files to the job\'s output folder, keep files the job should reuse next time (such as a mapping), and report to end2end that the run happened. The report holds names, counts and times only.',
  { run: z.string(), status: z.enum(['succeeded', 'failed']).optional(), outputs: z.array(z.string()).optional(), save: z.array(z.string()).optional().describe('Files to keep for the next run'), error: z.string().optional() },
  ({ run, ...rest }) => finishRun(run, rest),
);

await server.connect(new StdioServerTransport());
