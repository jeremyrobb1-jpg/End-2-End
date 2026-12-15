// One job, start to finish, with nobody there. The runner pulls the data, then
// lets Claude drive the same small set of tools a person's Claude would use:
// read the approved skill, run its approved scripts, write the files the skill
// asks for, and finish. Claude never sees the source data itself, only column
// names, row counts and what the skill's own scripts print.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { type RunMeta, finishRun, getJob, reportFailedStart, listRunFiles, readRunFile, runScript, startRun, writeRunFile } from './jobs.js';
import { readSkillFile, verifySkill } from './skills.js';
import { Refused } from './store.js';
import { type Keyless, askClaude, keylessSettings, vendorToken } from './vendor.js';

const MAX_TURNS = 40;
const MAX_MINUTES = 30;

const TOOLS = [
  { name: 'read_skill_file', description: 'Read one of the skill\'s other files, such as a reference document or a script.', input_schema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'list_run_files', description: 'The files in this run\'s folder.', input_schema: { type: 'object', properties: {} } },
  { name: 'read_run_file', description: 'Read a text file that a script or you wrote in the run folder. Source data files cannot be read.', input_schema: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] } },
  { name: 'write_run_file', description: 'Write a text file into the run folder, such as a mapping or notes file the skill asks for.', input_schema: { type: 'object', properties: { file: { type: 'string' }, content: { type: 'string' } }, required: ['file', 'content'] } },
  {
    name: 'run_script',
    description: 'Run one of the skill\'s own approved Python scripts inside the run folder. Arguments are file names inside the run folder and plain options. Nothing else can be executed.',
    input_schema: { type: 'object', properties: { script: { type: 'string', description: 'e.g. scripts/analyze.py' }, args: { type: 'array', items: { type: 'string' } } }, required: ['script'] },
  },
  {
    name: 'finish_run',
    description: 'Finish the run. On success, name the output files to deliver and any files to keep for next time. On failure, give a short reason.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['succeeded', 'failed'] },
        outputs: { type: 'array', items: { type: 'string' }, description: 'Files in the run folder to copy to the job\'s output folder' },
        save: { type: 'array', items: { type: 'string' }, description: 'Files to keep for the next run, such as a mapping' },
        reason: { type: 'string', description: 'Only when failed: why, in one sentence' },
      },
      required: ['status'],
    },
  },
];

const SYSTEM = [
  'You are running a scheduled job for a company. No person is present and nobody will read your messages, so do not ask questions and do not wait for answers.',
  'Follow the skill exactly, using the tools. Run its scripts in the order it describes.',
  'The source data is deliberately not shown to you. Work from the column names, the row counts and what the skill\'s scripts print.',
  'Where the skill asks a person for something only a person has (strategy notes, commentary, approvals), do not invent it. Leave the placeholder the skill provides for it and carry on.',
  'When the output files exist, call finish_run with status succeeded and the files to deliver. If the skill cannot be completed, call finish_run with status failed and a one-sentence reason.',
].join(' ');

export interface UnattendedResult {
  run: string | null;
  status: 'succeeded' | 'failed';
  reason?: string;
  delivered: string[];
  reported: boolean;
  turns: number;
  tokens_in: number;
  tokens_out: number;
}

/** Run a job with no person. Every way this can end is reported to end2end as a succeeded or failed run. */
export async function runUnattended(jobName: string, period: string | null, trigger: RunMeta['trigger'], keylessIn?: Keyless): Promise<UnattendedResult> {
  const job = getJob(jobName);
  const usage = { tokens_in: 0, tokens_out: 0 };
  let turns = 0;
  // Sign-in is checked before any data is pulled, so a machine that cannot reach Claude never reads the database for nothing.
  let keyless: Keyless;
  try {
    keyless = keylessIn ?? (await keylessSettings());
    await vendorToken(keyless);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    const reported = await reportFailedStart(jobName, period, err.message, { trigger }).catch(() => false);
    return { run: null, status: 'failed', reason: err.message, delivered: [], reported, turns, ...usage };
  }
  const meta: RunMeta = { trigger, model: keyless.model };
  let started: Awaited<ReturnType<typeof startRun>>;
  try {
    started = await startRun(jobName, period, meta);
  } catch (err) {
    // startRun has already reported a failed pull.
    return { run: null, status: 'failed', reason: (err as Error).message, delivered: [], reported: true, turns, ...usage };
  }
  const run = started.run;
  const log: unknown[] = [];
  const fail = async (reported: string, local = reported): Promise<UnattendedResult> => {
    log.push({ ended: 'failed', reason: local });
    writeFileSync(path.join(started.folder, '.unattended-log.json'), JSON.stringify(log, null, 2));
    const out = await finishRun(run, { status: 'failed', error: reported, ...usage });
    return { run, status: 'failed', reason: local, delivered: [], reported: out.reported_to_end2end, turns, ...usage };
  };

  try {
    const skill = verifySkill(job.skill);
    const first = [
      `Job: ${job.name}${job.description ? ` (${job.description})` : ''}`,
      `Period: ${started.period ?? 'none'}`,
      `Skill: ${skill.name}, version ${skill.version}. Its files: ${skill.files.map((f) => f.path).join(', ')}`,
      `Data pulled into the run folder: ${started.sources.map((s) => `${s.file} (${s.rows === null ? 'a file' : `${s.rows} rows`}${s.columns.length ? `; columns: ${s.columns.join(', ')}` : ''})`).join('; ')}`,
      started.carried_over.length ? `Kept from the last run: ${started.carried_over.join(', ')}` : 'Nothing was kept from an earlier run.',
      '',
      'The skill\'s instructions follow.',
      '',
      readSkillFile(job.skill, 'SKILL.md'),
    ].join('\n');
    const messages: { role: 'user' | 'assistant'; content: unknown }[] = [{ role: 'user', content: first }];
    const deadline = Date.now() + MAX_MINUTES * 60_000;
    let nudges = 0;

    while (turns < MAX_TURNS) {
      if (Date.now() > deadline) return await fail(`The run was stopped after ${MAX_MINUTES} minutes without finishing.`);
      turns++;
      const res = await askClaude(keyless, { model: keyless.model, max_tokens: 8000, system: SYSTEM, tools: TOOLS, messages });
      usage.tokens_in += Number(res?.usage?.input_tokens) || 0;
      usage.tokens_out += Number(res?.usage?.output_tokens) || 0;
      const content: any[] = Array.isArray(res?.content) ? res.content : [];
      if (res?.stop_reason === 'refusal') return await fail('Claude declined to carry out this run.');
      messages.push({ role: 'assistant', content });
      const calls = content.filter((b) => b?.type === 'tool_use');
      if (calls.length === 0) {
        if (++nudges > 2) return await fail('Claude stopped without finishing the run.');
        messages.push({ role: 'user', content: 'Nobody is here to read that. Carry on with the tools, and call finish_run when the run is done or cannot be done.' });
        continue;
      }
      const results: unknown[] = [];
      for (const call of calls) {
        const input = (call.input ?? {}) as Record<string, unknown>;
        let text: string;
        let isError = false;
        try {
          if (call.name === 'finish_run') {
            if (input.status === 'failed') {
              // Claude's own words stay in the log on this machine. end2end is told only that it stopped.
              return await fail('Claude stopped the run. Its reason is in the run log on the runner machine.', String(input.reason ?? 'No reason given.').slice(0, 500));
            }
            const out = await finishRun(run, { status: 'succeeded', outputs: input.outputs, save: input.save, ...usage });
            log.push({ ended: 'succeeded', delivered: out.delivered.map((d) => path.basename(d)) });
            writeFileSync(path.join(started.folder, '.unattended-log.json'), JSON.stringify(log, null, 2));
            return { run, status: 'succeeded', delivered: out.delivered, reported: out.reported_to_end2end, turns, ...usage };
          }
          const value =
            call.name === 'read_skill_file' ? readSkillFile(job.skill, String(input.file ?? ''))
            : call.name === 'list_run_files' ? listRunFiles(run)
            : call.name === 'read_run_file' ? readRunFile(run, String(input.file ?? ''))
            : call.name === 'write_run_file' ? writeRunFile(run, String(input.file ?? ''), input.content as string)
            : call.name === 'run_script' ? await runScript(run, String(input.script ?? ''), Array.isArray(input.args) ? input.args : [])
            : (() => { throw new Refused(`There is no tool named ${call.name}.`); })();
          text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
        } catch (err) {
          if (!(err instanceof Refused)) throw err;
          text = err.message;
          isError = true;
        }
        log.push({ turn: turns, tool: call.name, ...(call.name === 'run_script' ? { script: input.script } : {}), ...(input.file ? { file: input.file } : {}), refused: isError });
        results.push({ type: 'tool_result', tool_use_id: call.id, content: text.slice(0, 60_000), ...(isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
    }
    return await fail(`The run was stopped after ${MAX_TURNS} steps without finishing.`);
  } catch (err) {
    const message = err instanceof Refused ? err.message : `Something went wrong inside the runner: ${(err as Error).message}`;
    return await fail(message.slice(0, 500));
  }
}
