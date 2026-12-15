import { Link } from 'react-router-dom';
import { type JobRun, formatWhen, useJson } from './api';

const seconds = (ms: number) => (ms < 1000 ? 'under 1 s' : ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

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
            <td className={r.status === 'succeeded' ? 'pass' : 'fail'}>
              {r.status === 'succeeded' ? 'Succeeded' : 'Failed'}
              {r.error ? <span className="sub">{r.error}</span> : null}
              {r.outputs.length > 0 ? <span className="sub">Made {r.outputs.join(', ')}</span> : null}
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
              {r.person ?? <span className="muted">Unknown</span>}
              {r.computer ? <span className="sub">{r.computer}</span> : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Runs() {
  const runs = useJson<{ runs: JobRun[] }>('/api/runs');
  return (
    <>
      <header className="page-head">
        <h1>Runs</h1>
        <p>Every time a skill was run on someone's computer by the end2end local runner, and whether it ran the approved version.</p>
      </header>
      <p className="notice inline center" role="note">
        A run happens on the person's own computer. end2end is sent this summary and nothing else: names, row counts and timings. The data itself never
        leaves that computer for end2end.
      </p>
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
            Install the local runner from the <Link to="/admin/assistants">Assistants page</Link>, then ask Claude on that computer to run a job.
          </p>
        </div>
      ) : (
        <RunsTable runs={runs.data.runs} showSkill />
      )}
    </>
  );
}
