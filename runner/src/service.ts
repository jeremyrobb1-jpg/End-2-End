// end2end unattended runner: the same runner, with no person and no Claude
// Desktop. It sits on an always-on company machine, follows each job's
// schedule, signs in to Claude without an API key, and tells end2end only that
// a run happened. Start it with:  node end2end-runner-service.mjs serve
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, beginSignIn, isSignedIn } from './auth.js';
import { checkDueJobs, checkJob, describeCheck } from './health.js';
import { getJob, listJobs, saveJob, sendUnsent } from './jobs.js';
import { mailSettings, notify, saveMail } from './notify.js';
import { describeSchedule, scheduleState } from './schedule.js';
import { VERSION, checkIn, checkKeyless, noteKeyless, say, scheduled, tick } from './scheduler.js';
import { localSkills, syncSkills } from './skills.js';
import { COMPUTER, HOME, Refused, SERVER, readJson } from './store.js';
import { runUnattended } from './unattended.js';
import { describeRetry, pendingRetry, retryPolicy } from './retry.js';
import { applyWebSettings } from './websettings.js';
import { keptSeals, sealsFile, witness } from './witness.js';

let saidRecord = '';
/** Compare end2end's record with the seal kept here and keep a new one. Speaks only when there is something new to say. */
async function watchRecord(force = false) {
  const w = await witness(force).catch(() => null);
  if (!w) return;
  const line = w.check === 'ok' ? `record: end2end's record matches the seal kept on this machine. New seal kept for the first ${w.seq} events, in ${sealsFile()}` : `record: ${w.check} The seals are in ${sealsFile()}`;
  if (line !== saidRecord) say(line);
  saidRecord = line;
}

async function serve() {
  if (!isSignedIn()) throw new Refused('This machine is not signed in to end2end. Run:  node end2end-runner-service.mjs signin');
  const lock = path.join(HOME, 'service.lock');
  const other = readJson<{ pid: number }>(lock);
  if (other?.pid && other.pid !== process.pid) {
    try {
      process.kill(other.pid, 0);
      throw new Refused(`The runner is already running on this machine (process ${other.pid}).`);
    } catch (err) {
      if (err instanceof Refused) throw err;
    }
  }
  writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  say(`end2end unattended runner ${VERSION} on ${COMPUTER}, talking to ${SERVER}, files in ${HOME}`);
  await syncSkills().then((r) => say(`skills: ${r.map((s) => `${s.name} v${s.version} (${s.change})`).join(', ') || 'none published'}`)).catch((err: Error) => say(`skills could not be synced: ${err.message}`));
  const first = await checkKeyless();
  noteKeyless(first);
  say(`keyless sign-in: ${first}`);
  for (const { job, state } of scheduled(new Date())) say(`${job.name}: ${describeSchedule(job.schedule)}; next run ${state.next_run_at}`);
  await applyWebSettings(say);
  await watchRecord();
  await checkDueJobs(say);
  await checkIn();

  let stopping = false;
  let busy = false;
  const every = Number(process.env.END2END_TICK_MS) || 30_000;
  let lastCheckIn = Date.now();
  let lastKeyless = Date.now();
  const timer = setInterval(() => {
    if (busy || stopping) return;
    busy = true;
    (async () => {
      await tick();
      if (Date.now() - lastKeyless > 6 * 3600_000) {
        lastKeyless = Date.now();
        noteKeyless(await checkKeyless());
      }
      if (Date.now() - lastCheckIn >= Math.min(60_000, every * 2)) {
        lastCheckIn = Date.now();
        await sendUnsent().catch(() => 0);
        await applyWebSettings(say);
        await watchRecord();
        await checkDueJobs(say);
        await checkIn();
      }
    })()
      .catch((err: Error) => say(`problem: ${err.message}`))
      .finally(() => (busy = false));
  }, every);
  const stop = () => {
    stopping = true;
    clearInterval(timer);
    rmSync(lock, { force: true });
    say('stopped');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const HELP = `end2end unattended runner ${VERSION}

  signin              Connect this machine to end2end. Prints a link to approve in a browser on this machine.
  status              Whether this machine is signed in, and what is set up.
  sync                Download the published skills.
  add-job <file>      Save a job from a JSON file (the same shape Claude shows for a job, plus a schedule).
  jobs                The jobs on this machine and when each runs next.
  check               Test keyless sign-in to Claude. Asks Claude nothing and costs nothing.
  run <job> [period]  Run one job now, with no person. period looks like 2026-02.
  set-mail <file>     Save how this machine sends email: a JSON file with host, port, from, and optionally user and password_env.
  notify-test <job>   Send a test message to every Teams channel and email address the job names.
  health [job]        Check what a job depends on: its data, model, skill and carried-over files. Reads no model and stops nothing.
  seals               Check end2end's activity record against the seal kept on this machine, and keep a new seal.
  serve               Stay running and follow the schedules. This is what the machine runs all the time.

A scheduled run that fails is tried again by itself: two more times, 15 minutes apart, unless the job file says otherwise
with "retry": { "times": 0 to 5, "wait_minutes": 1 to 720 }, or "retry": false. People are told when a try succeeds or
the tries run out, not in between.

Settings (environment variables): END2END_HOME (where files are kept), END2END_URL (your end2end address).`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'signin': {
      if (isSignedIn() && (await api('/runner/me').catch(() => null))?.ok) return void console.log('This machine is already signed in to end2end.');
      const url = await beginSignIn();
      console.log(`Open this link in a browser on this machine and approve:\n\n${url}\n\nWaiting up to ten minutes…`);
      for (let i = 0; i < 600 && !isSignedIn(); i++) await new Promise((r) => setTimeout(r, 1000));
      if (!isSignedIn()) throw new Refused('Nobody approved in time. Run signin again.');
      console.log('This machine is connected to end2end.');
      return void process.exit(0);
    }
    case 'status': {
      const me = isSignedIn() ? await api('/runner/me').then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
      console.log(JSON.stringify({ signed_in: isSignedIn(), account: me, end2end: SERVER, machine: COMPUTER, folder: HOME, version: VERSION, skills: localSkills().map((s) => `${s.name} v${s.version}`), jobs: listJobs().map((j) => j.name) }, null, 2));
      return;
    }
    case 'set-mail': {
      if (!rest[0]) throw new Refused('Give the JSON file with the mail settings: host, port, from, and optionally user and password_env.');
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(readFileSync(rest[0], 'utf8')) as Record<string, unknown>;
      } catch {
        throw new Refused(`${rest[0]} could not be read as JSON.`);
      }
      const saved = saveMail(input);
      return void console.log(JSON.stringify({ saved: true, sends_through: `${saved.host}:${saved.port}`, from: saved.from, signs_in: saved.user ? `as ${saved.user}, password from ${saved.password_env}` : 'no sign-in' }, null, 2));
    }
    case 'notify-test': {
      if (!rest[0]) throw new Refused('Name the job whose channels to test.');
      const job = getJob(rest[0]);
      if (!job.notify?.length) throw new Refused(`${job.name} names nobody to tell. Add "notify" to its job file and save it again with add-job.`);
      const sent = await notify({ notify: job.notify.map((c) => ({ ...c, on: ['success'] })) }, { event: 'success', title: `${job.name}: this is a test`, files: [], facts: [['Sent by', 'the end2end runner'], ['Machine', COMPUTER]], lines: ['If you can read this, messages from this job reach you.'] });
      return void console.log(JSON.stringify({ mail: mailSettings() ? 'set' : 'not set', results: sent.map((s) => ({ channel: s.kind, ...(s.to ? { people: s.to } : {}), result: s.ok ? 'sent' : `not sent: ${s.error}` })) }, null, 2));
    }
    case 'health': {
      const names = rest[0] ? [getJob(rest[0]).name] : listJobs().map((j) => j.name);
      const out = [];
      for (const name of names) {
        const r = await checkJob(name, 'person');
        out.push({ job: r.job, status: r.status === 'ok' ? 'nothing to look at' : 'flagged', compared_with: r.compared_with ?? 'no good run yet', checked: describeCheck(getJob(name)), told_end2end: r.reported, ...(r.told ? { told_people: r.told } : {}), findings: r.findings.map((f) => `${f.level === 'flag' ? 'LOOK' : 'changed'}: ${f.local ?? f.text}`) });
      }
      return void console.log(JSON.stringify(out, null, 2));
    }
    case 'seals': {
      const w = await witness(true);
      const kept = keptSeals();
      console.log(JSON.stringify({ file: sealsFile(), seals_kept: kept.length, newest: kept.at(-1) ?? null, check: w?.check ?? 'end2end could not be reached just now' }, null, 2));
      return;
    }
    case 'sync':
      return void console.log(JSON.stringify(await syncSkills(), null, 2));
    case 'add-job': {
      if (!rest[0]) throw new Refused('Give the JSON file that describes the job.');
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(readFileSync(rest[0], 'utf8')) as Record<string, unknown>;
      } catch {
        throw new Refused(`${rest[0]} could not be read as JSON.`);
      }
      await syncSkills().catch(() => null);
      const job = saveJob(input);
      console.log(`Saved ${job.name}.${job.schedule ? ` ${describeSchedule(job.schedule)}. Next run: ${scheduleState(job.name, job.schedule, new Date()).next_run_at}. If a run fails, ${describeRetry(retryPolicy(job))}.` : ' It has no schedule, so it only runs when asked.'}`);
      return;
    }
    case 'jobs': {
      const now = new Date();
      console.log(JSON.stringify(listJobs().map((j) => {
        const waiting = pendingRetry(j.name);
        return {
          name: j.name, skill: j.skill, schedule: j.schedule ? `${describeSchedule(j.schedule)}${j.paused ? ' (paused)' : ''}` : 'none',
          ...(j.schedule ? { next_run_at: scheduleState(j.name, j.schedule, now).next_run_at, if_a_run_fails: describeRetry(retryPolicy(j)) } : {}),
          ...(waiting ? { trying_again: `try ${waiting.attempt} of ${waiting.of} at ${waiting.at}${waiting.period ? `, for ${waiting.period}` : ''}`, last_try_failed_because: waiting.reason } : {}),
        };
      }), null, 2));
      return;
    }
    case 'check':
      return void console.log(await checkKeyless());
    case 'run': {
      if (!rest[0]) throw new Refused('Name the job to run.');
      getJob(rest[0]);
      const out = await runUnattended(rest[0], rest[1] ?? null, 'person');
      console.log(JSON.stringify(out, null, 2));
      process.exitCode = out.status === 'succeeded' ? 0 : 1;
      return;
    }
    case 'serve':
      return serve();
    default:
      console.log(HELP);
  }
}

main().catch((err: Error) => {
  console.error(err instanceof Refused ? err.message : err);
  process.exit(1);
});
