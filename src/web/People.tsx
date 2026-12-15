import { type FormEvent, useState } from 'react';
import { type Me, type Member, type Review, type Team, deleteJson, formatWhen, patchJson, postJson, useJson } from './api';
import { Link } from 'react-router-dom';

const ROLES = [
  { value: 'admin', label: 'Admin', can: 'Everything, including people and settings' },
  { value: 'maintainer', label: 'Maintainer', can: 'Import, review and publish, edit skill settings' },
  { value: 'contributor', label: 'Contributor', can: 'Import and propose changes' },
  { value: 'viewer', label: 'Viewer', can: 'Read and export' },
];
const roleLabel = (r: string) => ROLES.find((x) => x.value === r)?.label ?? r;

function AddMember({ onAdded }: { onAdded: () => void }) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = Object.fromEntries(new FormData(form).entries());
    setBusy(true);
    setMessage(null);
    try {
      await postJson('/api/members', data);
      setMessage({ ok: true, text: `${String(data.name)} was added. Give them their email and starting password directly.` });
      form.reset();
      onAdded();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form settings" onSubmit={submit}>
      <div className="field">
        <label htmlFor="m-name">Name</label>
        <input id="m-name" name="name" type="text" autoComplete="off" required />
      </div>
      <div className="field">
        <label htmlFor="m-email">Email</label>
        <input id="m-email" name="email" type="email" autoComplete="off" required />
      </div>
      <div className="field">
        <label htmlFor="m-role">Role</label>
        <select id="m-role" name="role" defaultValue="maintainer">
          {ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="m-password">Starting password</label>
        <input id="m-password" name="password" type="password" autoComplete="new-password" minLength={12} aria-describedby="m-password-hint" required />
        <p id="m-password-hint" className="hint">
          At least 12 characters. They sign in with this email and password.
        </p>
      </div>
      {message ? (
        <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
      <button className="button wide" type="submit" disabled={busy}>
        {busy ? 'Adding…' : 'Add member'}
      </button>
    </form>
  );
}

export function People({ me }: { me: Me }) {
  const [refresh, setRefresh] = useState(0);
  const reload = () => setRefresh((n) => n + 1);
  const members = useJson<{ members: Member[] }>(`/api/members?r=${refresh}`);
  const teams = useJson<{ teams: Team[] }>('/api/teams');
  const org = useJson<{ requireSecondApprover: boolean }>(`/api/org?r=${refresh}`);
  const [removing, setRemoving] = useState<string | null>(null);
  const [error, setError] = useState('');
  const isAdmin = me.role === 'admin';

  async function act(run: () => Promise<void>) {
    setError('');
    try {
      await run();
      setRemoving(null);
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>People</h1>
        <p>Who can see and change skills in this organization.</p>
      </header>

      <section className="section" aria-labelledby="members-h">
        <h2 id="members-h">Members</h2>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {members.state === 'loading' ? (
          <p className="state">Loading…</p>
        ) : members.state === 'error' ? (
          <p className="state error" role="alert">
            Could not load members. {members.message}
          </p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Added</th>
                {isAdmin ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {members.data.members.map((m) => (
                <tr key={m.id}>
                  <td>
                    {m.display_name}
                    {m.id === me.user.id ? <span className="muted"> (you)</span> : null}
                  </td>
                  <td className="mono">{m.email}</td>
                  <td>
                    {isAdmin ? (
                      <select
                        className="inline-select"
                        aria-label={`Role for ${m.display_name}`}
                        value={m.role}
                        onChange={(e) => {
                          const role = e.currentTarget.value;
                          void act(() => patchJson(`/api/members/${m.id}`, { role }));
                        }}
                      >
                        {ROLES.map((r) => (
                          <option key={r.value} value={r.value}>
                            {r.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      roleLabel(m.role)
                    )}
                  </td>
                  <td className="muted nowrap">{formatWhen(m.created_at)}</td>
                  {isAdmin ? (
                    <td>
                      {m.id === me.user.id ? null : removing === m.id ? (
                        <span className="row-actions">
                          <button type="button" className="link danger" onClick={() => void act(() => deleteJson(`/api/members/${m.id}`))}>
                            Yes, remove {m.display_name}
                          </button>
                          <button type="button" className="link" onClick={() => setRemoving(null)}>
                            Keep
                          </button>
                        </span>
                      ) : (
                        <button type="button" className="link" onClick={() => setRemoving(m.id)}>
                          Remove
                        </button>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="section" aria-labelledby="roles-h">
        <h2 id="roles-h">What each role can do</h2>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Role</th>
              <th scope="col">Can</th>
            </tr>
          </thead>
          <tbody>
            {ROLES.map((r) => (
              <tr key={r.value}>
                <td>{r.label}</td>
                <td>{r.can}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {isAdmin ? (
        <>
          <section className="section" aria-labelledby="add-h">
            <h2 id="add-h">Add a member</h2>
            <AddMember onAdded={reload} />
          </section>

          <section className="section" aria-labelledby="rule-h">
            <h2 id="rule-h">Review rule</h2>
            {org.state === 'ready' ? (
              <div className="form settings">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={org.data.requireSecondApprover}
                    onChange={(e) => {
                      const requireSecondApprover = e.currentTarget.checked;
                      void act(() => patchJson('/api/org', { requireSecondApprover }));
                    }}
                  />
                  <span>
                    Require a second person to approve
                    <span className="hint">
                      When on, the person who proposed a version cannot approve it. Turn it off only while you are the sole reviewer.
                    </span>
                  </span>
                </label>
              </div>
            ) : (
              <p className="state">Loading…</p>
            )}
          </section>
        </>
      ) : null}

      <section className="section" aria-labelledby="teams-h">
        <h2 id="teams-h">Teams</h2>
        {teams.state === 'ready' && teams.data.teams.length > 0 ? (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col">Created</th>
              </tr>
            </thead>
            <tbody>
              {teams.data.teams.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td className="muted">{formatWhen(t.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : teams.state === 'ready' ? (
          <p className="state">No teams yet.</p>
        ) : (
          <p className="state">Loading…</p>
        )}
      </section>
    </>
  );
}

export function Reviews() {
  const reviews = useJson<{ reviews: Review[] }>('/api/reviews');
  return (
    <>
      <header className="page-head">
        <h1>Reviews</h1>
        <p>Versions waiting for an admin or maintainer to approve or reject. Nothing here is published yet.</p>
      </header>
      {reviews.state === 'loading' ? (
        <p className="state">Loading…</p>
      ) : reviews.state === 'error' ? (
        <p className="state error" role="alert">
          Could not load reviews. {reviews.message}
        </p>
      ) : reviews.data.reviews.length === 0 ? (
        <div className="empty">
          <h2>Nothing to review</h2>
          <p>Every imported version has been approved or rejected.</p>
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Skill</th>
              <th scope="col">Proposed version</th>
              <th scope="col">Replaces</th>
              <th scope="col">Proposed by</th>
              <th scope="col">When</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {reviews.data.reviews.map((r) => (
              <tr key={`${r.skill_id}:${r.number}`}>
                <td className="mono">{r.name}</td>
                <td>
                  Version {r.number}
                  <span className="sub">{r.message}</span>
                </td>
                <td>{r.published_version ? `Version ${r.published_version}` : <span className="muted">Nothing published yet</span>}</td>
                <td>{r.author ?? <span className="muted">Unknown</span>}</td>
                <td className="muted nowrap">{formatWhen(r.created_at)}</td>
                <td>
                  <Link to={`/skills/${r.skill_id}?tab=changes&from=${r.published_version ?? 0}&to=${r.number}`}>Review</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
