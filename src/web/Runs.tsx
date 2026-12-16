import { Link } from 'react-router-dom';
import { JobSettingsForm, type SavedSetting, changeState } from './JobSettings';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type Finding, type JobCheck, type JobRun, type Notice, type RunnerMachine, formatWhen, useJson } from './api';

const KIND: Record<Finding['kind'], string> = { data: 'Data', model: 'Model', skill: 'Skill', reference: 'Carried-over file', delivery: 'Delivery' };

/** Who the runner machine told, in a few words. A message that did not go out is said plainly. */
function Told({ list }: { list: Notice[] }) {
  if (!list?.length) return null;
  const words = (n: Notice) => {
    const people = n.to === 1 ? '1 person' : `${n.to ?? 0} people`;
    if (n.kind === 'teams') return n.ok ? 'Posted to Teams' : 'Teams message not sent';
    return n.ok ? `Emailed ${people}${n.attached ? `, ${n.attached === 1 ? '1 file' : `${n.attached} files`} attached` : ''}` : `Email to ${people} not sent`;
  };
  return (
    <>
      {list.map((n, i) => (
        <span key={i} className={`sub told ${n.ok ? '' : 'fail'}`}>
          {words(n)}
        </span>
      ))}
    </>
  );
}

/** Flags first, then notes, each with what it is about. */
function Findings({ list }: { list: Finding[] }) {
  const ordered = [...list].sort((a, b) => Number(b.level === 'flag') - Number(a.level === 'flag'));
  return (
    <ul className="plain-list findings">
      {ordered.map((f, i) => (
        <li key={i} className={f.level === 'flag' ? 'fail' : 'muted'}>
          <span className="finding-kind">{KIND[f.kind] ?? 'Data'}:</span> {f.text}
        </li>
      ))}
    </ul>
  );
}

/** What the health check found for each job: the things a recurring job depends on, compared with its last good run. */
export function JobHealth({ checks }: { checks: JobCheck[] }) {
  const flagged = checks.filter((c) => c.status === 'flagged').length;
  return (
    <section className="section" aria-labelledby="health-h">
      <h2 id="health-h">Job health</h2>
      <p className="section-lead">
        Between runs, the runner machine checks what each job depends on: the shape of its data, the model, the skill, and the files it carries
        forward. It compares them with the job's last good run. A flag does not stop the job. It tells you before the run does.
      </p>
      <p className={`access-now ${flagged ? 'fail' : ''}`} role={flagged ? 'alert' : undefined}>
        {flagged ? `${flagged} of ${checks.length} ${checks.length === 1 ? 'job has' : 'jobs have'} something to look at.` : checks.length === 1 ? 'The one job checked has nothing to look at.' : `All ${checks.length} jobs checked have nothing to look at.`}
      </p>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Job</th>
            <th scope="col">Health</th>
            <th scope="col">What was found</th>
            <th scope="col">Checked</th>
          </tr>
        </thead>
        <tbody>
          {checks.map((c) => {
            const stale = c.seconds_since_check > 35 * 86_400;
            return (
              <tr key={c.id}>
                <td>
                  {c.job_name}
                  <span className="sub mono nowrap">{c.skill_name}</span>
                  {c.computer ? <span className="sub">{c.computer}</span> : null}
                </td>
                <td className={c.status === 'flagged' ? 'fail' : 'pass'}>
                  {c.status === 'flagged' ? 'Flagged' : 'Healthy'}
                  {c.status === 'flagged' && c.flagged_since ? <span className="sub">Since {formatWhen(c.flagged_since)}</span> : null}
                  {c.status === 'flagged' ? <span className="sub">The job still runs</span> : null}
                  <Told list={c.notified} />
                </td>
                <td>{c.findings.length === 0 ? <span className="muted">Nothing changed since the last good run</span> : <Findings list={c.findings} />}</td>
                <td className={stale ? 'fail' : 'muted'}>
                  <span className="nowrap">{formatWhen(c.checked_at)}</span>
                  <span className="sub">{c.trigger === 'person' ? 'Asked for by a person' : 'By itself'}</span>
                  <span className="sub">{c.compared_with ? `Compared with ${/^\d{4}-\d{2}$/.test(c.compared_with) ? `the run for ${c.compared_with}` : `the run of ${c.compared_with}`}` : 'No good run yet to compare with'}</span>
                  {stale ? <span className="sub">No check for over a month</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

const seconds = (ms: number) => (ms < 1000 ? 'under 1 s' : ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Where a scheduled run stands among its tries. Says nothing for a run that only ever gets one. */
function tryNote(r: JobRun): { text: string; pending: boolean } | null {
  if (!r.tries || r.tries <= 1) return null;
  if (r.status === 'succeeded') return r.attempt > 1 ? { text: `On try ${r.attempt} of ${r.tries}`, pending: false } : null;
  const which = `Try ${r.attempt} of ${r.tries}.`;
  if (!r.retry_at) return { text: `${which} ${r.attempt >= r.tries ? 'No more tries.' : 'Not tried again.'}`, pending: false };
  if (r.retried) return { text: `${which} Tried again ${formatWhen(r.retry_at)}.`, pending: false };
  // A try that is more than a few minutes late has not been reported: say that, not that it is still coming.
  return new Date(r.retry_at).getTime() > Date.now() - 5 * 60_000
    ? { text: `${which} Trying again ${formatWhen(r.retry_at)}.`, pending: true }
    : { text: `${which} Was to be tried again ${formatWhen(r.retry_at)}. No later try has been reported.`, pending: false };
}

export function RunsTable({ runs, showSkill }: { runs: JobRun[]; showSkill: boolean }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th scope="col">When</th>
          <th scope="col">Job</th>
          {showSkill ? <th scope="col">Skill</th> : null}
          <th scope="col">Version run</th>
          <th scope="col">Result</th>
          <th scope="col">Data read</th>
          <th scope="col">Who and where</th>
        </tr>
      </thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id}>
            <td className="muted nowrap">
              {formatWhen(r.started_at)}
              <span className="sub">{seconds(r.duration_ms)}</span>
            </td>
            <td>
              {r.job_name}
              {r.period ? <span className="sub nowrap">Period {r.period}</span> : null}
            </td>
            {showSkill ? <td className="mono">{r.skill_id ? <Link to={`/skills/${r.skill_id}?tab=versions`}>{r.skill_name}</Link> : r.skill_name}</td> : null}
            <td>
              Version {r.skill_version}
              {!r.matches_published ? (
                <span className="sub fail">Files did not match the approved version</span>
              ) : r.published_version && r.published_version !== r.skill_version ? (
                <span className="sub waiting">Version {r.published_version} is published now</span>
              ) : (
                <span className="sub">Matched the approved files</span>
              )}
            </td>
            <td className={r.status === 'succeeded' ? 'pass' : tryNote(r)?.pending ? 'waiting' : 'fail'}>
              {r.status === 'succeeded' ? 'Succeeded' : tryNote(r)?.pending ? 'Failed, trying again' : 'Failed'}
              {tryNote(r) ? <span className="sub">{tryNote(r)!.text}</span> : null}
              {r.error ? <span className="sub">{r.error}</span> : null}
              {r.outputs.length > 0 ? <span className="sub">Made {r.outputs.join(', ')}</span> : null}
              <Told list={r.notified} />
              {r.flags?.length ? (
                <>
                  <span className="sub">Different from the last good run:</span>
                  <Findings list={r.flags} />
                </>
              ) : null}
            </td>
            <td>
              {r.sources.length === 0 ? (
                <span className="muted">Nothing reported</span>
              ) : (
                <ul className="plain-list">
                  {r.sources.map((s) => (
                    <li key={s.name}>
                      {s.name}: {typeof s.rows === 'number' ? `${s.rows.toLocaleString('en-US')} rows` : s.kind === 'file' ? 'a file' : 'row count not reported'}
                    </li>
                  ))}
                </ul>
              )}
            </td>
            <td>
              <span className="nowrap">{r.trigger === 'schedule' ? 'On a schedule' : (r.person ?? <span className="muted">Unknown</span>)}</span>
              {r.computer ? <span className="sub">{r.computer}</span> : null}
              {r.model ? <span className="sub nowrap">{r.model}</span> : null}
              {typeof r.tokens_in === 'number' && typeof r.tokens_out === 'number' && r.tokens_in + r.tokens_out > 0 ? (
                <span className="sub nowrap">{(r.tokens_in + r.tokens_out).toLocaleString('en-US')} tokens</span>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const ago = (seconds: number) =>
  seconds < 90 ? `${Math.max(seconds, 1)} s ago` : seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : seconds < 172_800 ? `${Math.round(seconds / 3600)} hours ago` : `${Math.round(seconds / 86_400)} days ago`;

/** The always-on machines that run jobs with nobody present: alive or not, and what each will run next. */
export function RunnerMachines({ machines, onChanged }: { machines: RunnerMachine[]; onChanged?: () => void }) {
  const now = Date.now();
  const [refresh, setRefresh] = useState(0);
  const web = useJson<{ settings: SavedSetting[]; canEdit: boolean }>(`/api/job-settings?r=${refresh}:${machines.map((m) => m.seconds_since_seen).join()}`);
  const [editing, setEditing] = useState<{ machine: string; job: string } | null>(null);
  const [note, setNote] = useState('');
  const savedFor = (computer: string, job: string) => (web.state === 'ready' ? web.data.settings.find((x) => x.computer === computer && x.job_name === job) : undefined);
  const canEdit = web.state === 'ready' && web.data.canEdit;
  const open = editing ? machines.find((m) => m.id === editing.machine) : undefined;
  const openJob = open?.jobs.find((j) => j.name === editing?.job);
  // While a change is on its way to a machine, look again every few seconds, for a few minutes, so "waiting" turns into "applied" without a reload.
  const waiting = machines.some((m) => m.jobs.some((j) => changeState(j, savedFor(m.computer, j.name))?.tone === 'waiting'));
  const looks = useRef(0);
  useEffect(() => {
    if (!waiting || !onChanged) return;
    const t = setInterval(() => {
      if (looks.current++ < 40) onChanged();
    }, 5_000);
    return () => clearInterval(t);
  }, [waiting, onChanged]);
  return (
    <section className="section" aria-labelledby="machines-h">
      <h2 id="machines-h">Runner machines</h2>
      <p className="section-lead">Each always-on machine that runs scheduled jobs checks in once a minute. A machine that goes quiet, or a job that is overdue, shows here.</p>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Machine</th>
            <th scope="col">Status</th>
            <th scope="col">Sign-in to Claude</th>
            <th scope="col">end2end's record</th>
            <th scope="col">Jobs</th>
          </tr>
        </thead>
        <tbody>
          {machines.map((m) => {
            const alive = m.seconds_since_seen < 180;
            return (
              <tr key={m.id}>
                <td>
                  {m.computer}
                  <span className="sub">Runner {m.version || 'version unknown'}</span>
                  {m.signed_in_by ? <span className="sub">Connected by {m.signed_in_by}</span> : null}
                </td>
                <td className={alive ? 'pass' : 'fail'}>
                  {alive ? 'Running' : 'Not responding'}
                  <span className="sub">Last checked in {ago(m.seconds_since_seen)}</span>
                </td>
                <td className={m.keyless === 'ok' ? 'pass' : m.keyless ? 'fail' : 'muted'}>{m.keyless === 'ok' ? 'Working, no key stored' : m.keyless || 'Not checked yet'}</td>
                <td className={m.record_check === 'ok' ? 'pass' : m.record_check ? 'fail' : 'muted'}>
                  {m.record_check === 'ok' ? 'Matches the seal kept on this machine' : m.record_check || 'Not checked yet'}
                  {m.record_check && m.record_checked_at ? (
                    <span className="sub">
                      Checked {formatWhen(m.record_checked_at)}
                      {m.record_seq ? `, sealed through event ${Number(m.record_seq).toLocaleString('en-US')}` : ''}
                    </span>
                  ) : null}
                </td>
                <td>
                  {m.jobs.length === 0 ? (
                    <span className="muted">No jobs on this machine</span>
                  ) : (
                    <ul className="plain-list">
                      {m.jobs.map((j) => {
                        const overdue = !j.running && j.next_run_at !== null && new Date(j.next_run_at).getTime() < now - 10 * 60_000;
                        return (
                          <li key={j.name}>
                            {j.name}
                            <span className="sub">{j.schedule}</span>
                            <span className={`sub ${j.running ? 'waiting' : overdue ? 'fail' : ''}`}>
                              {j.running ? 'Running now' : j.next_run_at ? `${overdue ? 'Overdue since' : 'Next run'} ${formatWhen(j.next_run_at)}` : 'No next run'}
                            </span>
                            {j.last_status ? <span className={`sub ${j.last_status === 'succeeded' ? '' : j.retry ? 'waiting' : 'fail'}`}>Last run {j.last_status === 'succeeded' ? 'succeeded' : 'failed'}{j.last_run_at ? `, ${formatWhen(j.last_run_at)}` : ''}</span> : null}
                            {j.retry && !j.running ? (
                              <span className="sub waiting">
                                Trying again {formatWhen(j.retry.at)} (try {j.retry.attempt} of {j.retry.of})
                              </span>
                            ) : null}
                            {(() => {
                              const st = changeState(j, savedFor(m.computer, j.name));
                              return st ? (
                                <>
                                  <span className={`sub ${st.tone}`}>{st.text}</span>
                                  {st.refused.map((r) => (
                                    <span key={r} className="sub fail">
                                      {r}
                                    </span>
                                  ))}
                                </>
                              ) : null;
                            })()}
                            {canEdit && j.settings ? (
                              <button type="button" className="button secondary small job-change" onClick={() => (setEditing({ machine: m.id, job: j.name }), setNote(''))} aria-label={`Change ${j.name}`}>
                                Change
                              </button>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {note ? (
        <p className="form-ok narrow" role="status">
          {note}
        </p>
      ) : null}
      {open && openJob ? (
        <JobSettingsForm
          key={`${open.id}:${openJob.name}`}
          machine={open}
          job={openJob}
          saved={savedFor(open.computer, openJob.name)}
          onDone={(changed) => {
            setEditing(null);
            if (changed) {
              setNote(`Saved. ${open.computer} picks it up within a minute.`);
              setRefresh((n) => n + 1);
              onChanged?.();
            }
          }}
        />
      ) : null}
    </section>
  );
}

export function Runs() {
  // The page keeps itself current, so a run that just finished or a machine that just went quiet shows without a reload.
  const [beat, setBeat] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setBeat((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  const lookAgain = useCallback(() => setBeat((n) => n + 1), []);
  const runs = useJson<{ runs: JobRun[] }>(`/api/runs?r=${beat}`);
  const machines = useJson<{ runners: RunnerMachine[] }>(`/api/runners?r=${beat}`);
  const checks = useJson<{ checks: JobCheck[] }>(`/api/checks?r=${beat}`);
  return (
    <>
      <header className="page-head">
        <h1>Runs</h1>
        <p>Every time a skill was run by the end2end runner, by a person or on a schedule, and whether it ran the approved version.</p>
      </header>
      <p className="notice inline center" role="note">
        A run happens on your own machines. end2end is sent this summary and nothing else: names, row counts and timings. The data itself never leaves
        your machines for end2end.
      </p>
      {machines.state === 'ready' && machines.data.runners.length > 0 ? <RunnerMachines machines={machines.data.runners} onChanged={lookAgain} /> : null}
      {checks.state === 'ready' && checks.data.checks.length > 0 ? <JobHealth checks={checks.data.checks} /> : null}
      {runs.state === 'loading' ? (
        <p className="state">Loading…</p>
      ) : runs.state === 'error' ? (
        <p className="state error" role="alert">
          Could not load runs. {runs.message}
        </p>
      ) : runs.data.runs.length === 0 ? (
        <div className="empty">
          <h2>No runs yet</h2>
          <p>
            Install a runner from the <Link to="/admin/assistants">Assistants page</Link>: the local runner to run a job by hand with Claude, or the
            unattended runner to run jobs on a schedule.
          </p>
        </div>
      ) : (
        <section className="section" aria-labelledby="every-run-h">
          <h2 id="every-run-h">Every run</h2>
          <RunsTable runs={runs.data.runs} showSkill />
        </section>
      )}
    </>
  );
}
