import { type FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  RUN_LABEL,
  type SkillDetail,
  type SkillTest,
  type TestRun,
  VENDOR_LABEL,
  type Vendor,
  type VendorList,
  deleteJson,
  formatWhen,
  patchJson,
  postJson,
  useJson,
} from './api';

const lines = (value: FormDataEntryValue | null) =>
  String(value ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

function TestForm({ skillId, test, onDone, onCancel }: { skillId: string; test?: SkillTest; onDone: () => void; onCancel?: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const id = test?.id ?? 'new';

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const body = {
      name: data.get('name'),
      prompt: data.get('prompt'),
      mustInclude: lines(data.get('mustInclude')),
      mustNotInclude: lines(data.get('mustNotInclude')),
      golden: data.get('golden'),
    };
    setBusy(true);
    setError('');
    try {
      if (test) await patchJson(`/api/tests/${test.id}`, body);
      else await postJson(`/api/skills/${skillId}/tests`, body);
      if (!test) form.reset();
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form settings wide-form" onSubmit={(e) => void submit(e)}>
      <div className="field">
        <label htmlFor={`t-name-${id}`}>Name</label>
        <input id={`t-name-${id}`} name="name" type="text" autoComplete="off" maxLength={80} defaultValue={test?.name} required />
      </div>
      <div className="field">
        <label htmlFor={`t-prompt-${id}`}>Request to test</label>
        <textarea id={`t-prompt-${id}`} name="prompt" rows={4} defaultValue={test?.prompt} required aria-describedby={`t-prompt-${id}-hint`} />
        <p id={`t-prompt-${id}-hint`} className="hint">
          Something a person would really ask that this skill should handle. Paste any data the request needs.
        </p>
      </div>
      <div className="field">
        <label htmlFor={`t-inc-${id}`}>The answer must include</label>
        <textarea id={`t-inc-${id}`} name="mustInclude" rows={2} defaultValue={test?.must_include.join('\n')} aria-describedby={`t-inc-${id}-hint`} />
        <p id={`t-inc-${id}-hint`} className="hint">
          One phrase per line. Capital letters do not matter. Leave empty if there is none.
        </p>
      </div>
      <div className="field">
        <label htmlFor={`t-exc-${id}`}>The answer must not include</label>
        <textarea id={`t-exc-${id}`} name="mustNotInclude" rows={2} defaultValue={test?.must_not_include.join('\n')} />
      </div>
      <div className="field">
        <label htmlFor={`t-gold-${id}`}>Golden answer</label>
        <textarea id={`t-gold-${id}`} name="golden" rows={5} defaultValue={test?.golden ?? ''} aria-describedby={`t-gold-${id}-hint`} />
        <p id={`t-gold-${id}-hint`} className="hint">
          The answer you want reproduced. Optional: leave it empty, run the test once, and accept that answer as the golden one.
        </p>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="actions">
        {onCancel ? (
          <button type="button" className="button secondary" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
        <button className="button" type="submit" disabled={busy}>
          {test ? 'Save test' : 'Add test'}
        </button>
      </p>
    </form>
  );
}

function RunDetail({ run, test, canAccept, canDismiss, act }: { run: TestRun; test: SkillTest; canAccept: boolean; canDismiss: boolean; act: (run: () => Promise<void>) => void }) {
  const state = RUN_LABEL[run.status];
  const needsEyes = (run.status === 'changed' || run.status === 'failed' || run.status === 'error') && !run.acknowledged;
  return (
    <div className="run-detail">
      <p className="run-head">
        <span className={state.tone}>{state.label}</span> on <span className="mono">{run.model}</span>, version {run.skill_version}
        {run.finished_at ? `, ${formatWhen(run.finished_at)}` : ''}
        {run.trigger === 'new_model' ? '. Started because this model was just released.' : ''}
      </p>
      {run.error ? <p className="fail">{run.error}</p> : null}
      {run.differences.length > 0 ? (
        <>
          <p className="list-head">{run.status === 'failed' ? 'Rules broken' : 'What changed from the golden answer'}</p>
          <ul className="plain-list">
            {run.differences.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </>
      ) : null}
      {run.output ? (
        <div className={test.golden && run.status !== 'pass' ? 'compare' : undefined}>
          <div>
            <p className="list-head">This answer</p>
            <pre className="code wrap">{run.output}</pre>
          </div>
          {test.golden && run.status !== 'pass' ? (
            <div>
              <p className="list-head">Golden answer</p>
              <pre className="code wrap">{test.golden}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
      {run.output && run.status !== 'running' && run.status !== 'failed' && run.status !== 'pass' && canAccept ? (
        <p className="actions">
          {needsEyes && canDismiss ? (
            <button type="button" className="button secondary" onClick={() => act(() => postJson(`/api/runs/${run.id}/acknowledge`, {}))}>
              Dismiss, keep the golden answer
            </button>
          ) : null}
          <button type="button" className="button" onClick={() => act(() => postJson(`/api/runs/${run.id}/accept`, {}))}>
            {test.golden ? 'This answer is right: make it the golden answer' : 'Accept as the golden answer'}
          </button>
        </p>
      ) : needsEyes && canDismiss ? (
        <p className="actions">
          <button type="button" className="button secondary" onClick={() => act(() => postJson(`/api/runs/${run.id}/acknowledge`, {}))}>
            Dismiss
          </button>
        </p>
      ) : null}
    </div>
  );
}

export function Tests({ detail }: { detail: SkillDetail }) {
  const skillId = detail.skill.id;
  const [refresh, setRefresh] = useState(0);
  const data = useJson<{ tests: SkillTest[]; runs: TestRun[] }>(`/api/skills/${skillId}/tests?r=${refresh}`);
  const vendors = useJson<VendorList>('/api/vendors');
  // Keep the last good list on screen while a refresh is in flight, so open rows do not collapse.
  const [shown, setShown] = useState<{ tests: SkillTest[]; runs: TestRun[] } | null>(null);
  useEffect(() => {
    if (data.state === 'ready') setShown(data.data);
  }, [data]);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [target, setTarget] = useState('');
  const [version, setVersion] = useState('');
  const [starting, setStarting] = useState(false);

  const running = shown?.runs.some((r) => r.status === 'running') ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setRefresh((n) => n + 1), 3000);
    return () => clearTimeout(timer);
  }, [running, refresh]);

  const reload = () => setRefresh((n) => n + 1);
  function act(run: () => Promise<void>) {
    setNote(null);
    run()
      .then(reload)
      .catch((err: Error) => setNote({ ok: false, text: err.message }));
  }

  if (!shown) {
    return data.state === 'error' ? (
      <p className="state error" role="alert">
        Could not load tests. {data.message}
      </p>
    ) : (
      <p className="state">Loading…</p>
    );
  }

  const accounts = vendors.state === 'ready' ? vendors.data.accounts : [];
  const targets = accounts.flatMap((a) => [...a.tracked_models].sort().map((m) => ({ key: `${a.vendor}|${m}`, vendor: a.vendor, model: m })));
  const chosen = targets.find((t) => t.key === target) ?? targets[0];
  const testable = detail.versions.filter((v) => v.status === 'approved' || v.status === 'pending');
  const defaultVersion = detail.skill.published_version ?? testable[0]?.number;

  async function runAll() {
    if (!chosen) return;
    setStarting(true);
    setNote(null);
    try {
      await postJson(`/api/skills/${skillId}/tests/run`, { vendor: chosen.vendor, model: chosen.model, version: Number(version) || defaultVersion });
      setNote({ ok: true, text: `Running ${shown!.tests.length === 1 ? '1 test' : `${shown!.tests.length} tests`} on ${chosen.model}. Results appear here as each one finishes.` });
      reload();
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setStarting(false);
    }
  }

  const models = [...new Map(shown.runs.map((r) => [`${r.vendor}|${r.model}`, { vendor: r.vendor as Vendor, model: r.model }])).values()].sort((a, b) =>
    a.model < b.model ? -1 : 1,
  );

  return (
    <>
      <p className="notice inline center" role="note">
        A test gives the model this skill's instructions and text files, then checks the answer. Scripts inside the skill are read by the model but not
        run, so a test cannot prove a script still works.
      </p>

      {shown.tests.length === 0 ? (
        <div className="empty compact">
          <h2>No tests yet</h2>
          <p>
            A test is a request this skill should handle, with the answer you expect. Saved tests run again whenever you ask, and on their own when a
            vendor releases a new model.
          </p>
        </div>
      ) : (
        <>
          {targets.length === 0 ? (
            <p className="hint center">
              To run tests, an admin connects a vendor and chooses models on the <Link to="/admin/vendors">Vendors page</Link>.
            </p>
          ) : detail.canPropose ? (
            <div className="toolbar run-bar">
              <label htmlFor="run-target">Run on</label>
              <select id="run-target" className="inline-select" value={chosen?.key ?? ''} onChange={(e) => setTarget(e.target.value)}>
                {targets.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.model} ({VENDOR_LABEL[t.vendor]})
                  </option>
                ))}
              </select>
              <label htmlFor="run-version">against</label>
              <select id="run-version" className="inline-select" value={version || String(defaultVersion ?? '')} onChange={(e) => setVersion(e.target.value)}>
                {testable.map((v) => (
                  <option key={v.number} value={v.number}>
                    Version {v.number}
                    {v.number === detail.skill.published_version ? ' (published)' : v.status === 'pending' ? ' (awaiting review)' : ''}
                  </option>
                ))}
              </select>
              <button type="button" className="button" disabled={starting || running} onClick={() => void runAll()}>
                {running ? 'Running…' : 'Run all tests'}
              </button>
            </div>
          ) : null}
          {note ? (
            <p className={`${note.ok ? 'form-ok' : 'form-error'} narrow`} role={note.ok ? 'status' : 'alert'}>
              {note.text}
            </p>
          ) : null}
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Test</th>
                <th scope="col">Golden answer</th>
                {models.length === 0 ? <th scope="col">Results</th> : null}
                {models.map((m) => (
                  <th key={`${m.vendor}|${m.model}`} scope="col" className="mono">
                    {m.model}
                  </th>
                ))}
                {detail.canPropose ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {shown.tests.map((t) => {
                const mine = shown.runs.filter((r) => r.test_id === t.id);
                const openRun = mine.find((r) => r.id === open);
                const span = 2 + Math.max(models.length, 1) + (detail.canPropose ? 1 : 0);
                return [
                  <tr key={t.id}>
                    <td>
                      {t.name}
                      <span className="sub clamp">{t.prompt}</span>
                    </td>
                    <td>{t.golden ? 'Set' : <span className="muted">Not set</span>}</td>
                    {models.length === 0 ? <td className="muted">Not run yet</td> : null}
                    {models.map((m) => {
                      const run = mine.find((r) => r.vendor === m.vendor && r.model === m.model);
                      if (!run) return <td key={m.model} className="muted">Not run</td>;
                      const state = RUN_LABEL[run.status];
                      return (
                        <td key={m.model}>
                          <button
                            type="button"
                            className={`link ${state.tone}`}
                            aria-expanded={open === run.id}
                            onClick={() => setOpen(open === run.id ? null : run.id)}
                          >
                            {state.label}
                          </button>
                          <span className="sub">Version {run.skill_version}</span>
                        </td>
                      );
                    })}
                    {detail.canPropose ? (
                      <td>
                        <span className="row-actions">
                          <button type="button" className="link" onClick={() => setEditing(editing === t.id ? null : t.id)}>
                            Edit
                          </button>
                          {detail.canReview ? (
                            <button type="button" className="link danger" onClick={() => act(() => deleteJson(`/api/tests/${t.id}`))}>
                              Delete
                            </button>
                          ) : null}
                        </span>
                      </td>
                    ) : null}
                  </tr>,
                  openRun ? (
                    <tr key={`${t.id}-run`} className="detail-row">
                      <td colSpan={span}>
                        <RunDetail run={openRun} test={t} canAccept={detail.canReview} canDismiss={detail.canPropose} act={act} />
                      </td>
                    </tr>
                  ) : null,
                  editing === t.id ? (
                    <tr key={`${t.id}-edit`} className="detail-row">
                      <td colSpan={span}>
                        <TestForm
                          skillId={skillId}
                          test={t}
                          onCancel={() => setEditing(null)}
                          onDone={() => {
                            setEditing(null);
                            reload();
                          }}
                        />
                      </td>
                    </tr>
                  ) : null,
                ];
              })}
            </tbody>
          </table>
        </>
      )}

      {detail.canPropose ? (
        <section className="section" aria-labelledby="add-test-h">
          <h2 id="add-test-h">Add a test</h2>
          <TestForm skillId={skillId} onDone={reload} />
        </section>
      ) : null}
    </>
  );
}
