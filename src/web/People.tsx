import { type FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { type Attention, type Me, type Member, RUN_LABEL, type Review, type Team, VENDOR_LABEL, deleteJson, formatWhen, patchJson, postJson, useJson } from './api';
import { WhoCanRun } from './Access';

const ROLES = [
  { value: 'admin', label: 'Admin', can: 'Everything, including people and settings' },
  { value: 'maintainer', label: 'Maintainer', can: 'Import, review and publish, edit skill settings, set who can run a skill' },
  { value: 'contributor', label: 'Contributor', can: 'Import and propose changes' },
  { value: 'viewer', label: 'Viewer', can: 'Read, and use the skills they are allowed to run' },
];
const roleLabel = (r: string) => ROLES.find((x) => x.value === r)?.label ?? r;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function AddMember({ teams, onAdded }: { teams: Team[]; onAdded: () => void }) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: data.get('name'),
          email: data.get('email'),
          role: data.get('role'),
          password: data.get('password'),
          teamIds: data.getAll('team'),
        }),
      });
      const body = (await res.json()) as { existingAccount?: boolean; error?: string };
      if (!res.ok) throw new Error(body.error ?? `The server answered ${res.status}.`);
      setMessage({
        ok: true,
        text: body.existingAccount
          ? `${String(data.get('email'))} already has an end2end account and was added to this organization. They keep their own password.`
          : `${String(data.get('name'))} was added. Give them their email and starting password directly; they choose their own at first sign-in.`,
      });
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
      {teams.length > 0 ? (
        <fieldset className="field checks">
          <legend>Groups</legend>
          {teams.map((t) => (
            <label key={t.id} className="check small">
              <input type="checkbox" name="team" value={t.id} />
              <span>{t.name}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="field">
        <label htmlFor="m-password">Starting password</label>
        <input id="m-password" name="password" type="password" autoComplete="new-password" minLength={12} aria-describedby="m-password-hint" />
        <p id="m-password-hint" className="hint">
          At least 12 characters. They must replace it at first sign-in. Leave blank only for someone who already has an end2end account.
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

function TeamRow({ team, members, isAdmin, act }: { team: Team; members: Member[]; isAdmin: boolean; act: (run: () => Promise<void>) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<string[]>(team.member_ids);
  const names = members.filter((m) => team.member_ids.includes(m.id)).map((m) => m.display_name);

  return (
    <tr>
      <td>{team.name}</td>
      <td>
        {editing ? (
          <div className="checks">
            {members.map((m) => (
              <label key={m.id} className="check small">
                <input
                  type="checkbox"
                  checked={picked.includes(m.id)}
                  onChange={(e) => setPicked(e.currentTarget.checked ? [...picked, m.id] : picked.filter((id) => id !== m.id))}
                />
                <span>{m.display_name}</span>
              </label>
            ))}
          </div>
        ) : names.length > 0 ? (
          names.join(', ')
        ) : (
          <span className="muted">Nobody yet</span>
        )}
      </td>
      <td>{team.skills}</td>
      {isAdmin ? (
        <td>
          <span className="row-actions">
            {editing ? (
              <>
                <button
                  type="button"
                  className="link"
                  onClick={() => void act(() => patchJson(`/api/teams/${team.id}`, { memberIds: picked })).then(() => setEditing(false))}
                >
                  Save members
                </button>
                <button
                  type="button"
                  className="link"
                  onClick={() => {
                    setPicked(team.member_ids);
                    setEditing(false);
                  }}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button type="button" className="link" onClick={() => setEditing(true)}>
                  Change members
                </button>
                <button type="button" className="link danger" onClick={() => void act(() => deleteJson(`/api/teams/${team.id}`))}>
                  Delete group
                </button>
              </>
            )}
          </span>
        </td>
      ) : null}
    </tr>
  );
}

export function People({ me }: { me: Me }) {
  const [refresh, setRefresh] = useState(0);
  const reload = () => setRefresh((n) => n + 1);
  const members = useJson<{ members: Member[] }>(`/api/members?r=${refresh}`);
  const teams = useJson<{ teams: Team[] }>(`/api/teams?r=${refresh}`);
  const org = useJson<{ requireSecondApprover: boolean }>(`/api/org?r=${refresh}`);
  const [removing, setRemoving] = useState<string | null>(null);
  const [transferTo, setTransferTo] = useState('');
  const [error, setError] = useState('');
  const [find, setFind] = useState('');
  const isAdmin = me.role === 'admin';
  const memberList = members.state === 'ready' ? members.data.members : [];
  const teamList = teams.state === 'ready' ? teams.data.teams : [];
  const findWords = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shownMembers = memberList.filter((m) => {
    const hay = `${m.display_name} ${m.email} ${roleLabel(m.role)} ${teamList.filter((t) => m.team_ids.includes(t.id)).map((t) => t.name).join(' ')}`.toLowerCase();
    return findWords.every((w) => hay.includes(w));
  });

  async function act(run: () => Promise<void>) {
    setError('');
    try {
      await run();
      setRemoving(null);
      setTransferTo('');
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function createTeam(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    await act(() => postJson('/api/teams', { name: new FormData(form).get('name') }));
    form.reset();
  }

  return (
    <>
      <header className="page-head">
        <h1>People</h1>
        <p>Who can see and change skills in {me.org.name}.</p>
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
          <>
          <div className="toolbar" role="search">
            <label htmlFor="people-find">Find a person</label>
            <input id="people-find" type="search" value={find} onChange={(e) => setFind(e.currentTarget.value)} placeholder="Name, email, role or group" autoComplete="off" />
            <span className="count" aria-live="polite">
              {findWords.length ? `${shownMembers.length} of ${memberList.length}` : memberList.length === 1 ? '1 person' : `${memberList.length} people`}
            </span>
          </div>
          {shownMembers.length === 0 ? <p className="hint center">Nobody matches that.</p> : null}
          <table className="table" hidden={shownMembers.length === 0}>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Groups</th>
                <th scope="col">Owns</th>
                {isAdmin ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {shownMembers.map((m) => (
                <tr key={m.id}>
                  <td>
                    {m.display_name}
                    {m.id === me.user.id ? <span className="muted"> (you)</span> : null}
                    <span className="sub">Added {formatWhen(m.created_at)}</span>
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
                  <td>
                    {teamList
                      .filter((t) => m.team_ids.includes(t.id))
                      .map((t) => t.name)
                      .join(', ') || <span className="muted">None</span>}
                  </td>
                  <td className="nowrap">{plural(m.owned_skills, 'skill')}</td>
                  {isAdmin ? (
                    <td>
                      {m.id === me.user.id ? null : removing === m.id ? (
                        <div className="remove-box">
                          <p>
                            Removing {m.display_name} signs them out and disconnects their assistants at once.
                            {m.owned_skills > 0 ? ` They own ${plural(m.owned_skills, 'skill')}.` : ''}
                          </p>
                          {m.owned_skills > 0 ? (
                            <p>
                              <label htmlFor={`transfer-${m.id}`}>New owner</label>{' '}
                              <select id={`transfer-${m.id}`} className="inline-select" value={transferTo} onChange={(e) => setTransferTo(e.currentTarget.value)}>
                                <option value="">Leave without an owner</option>
                                {memberList
                                  .filter((o) => o.id !== m.id)
                                  .map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {o.display_name}
                                    </option>
                                  ))}
                              </select>
                            </p>
                          ) : null}
                          <span className="row-actions">
                            <button
                              type="button"
                              className="link danger"
                              onClick={() =>
                                void act(async () => {
                                  const res = await fetch(`/api/members/${m.id}`, {
                                    method: 'DELETE',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ transferTo: transferTo || null }),
                                  });
                                  if (!res.ok) throw new Error(((await res.json()) as { error?: string }).error ?? 'Could not remove this person.');
                                })
                              }
                            >
                              Yes, remove {m.display_name}
                            </button>
                            <button type="button" className="link" onClick={() => setRemoving(null)}>
                              Keep
                            </button>
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="link"
                          onClick={() => {
                            setTransferTo('');
                            setRemoving(m.id);
                          }}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
          </>
        )}
      </section>

      <section className="section" aria-labelledby="teams-h">
        <h2 id="teams-h">Groups</h2>
        <p className="section-lead">A group is a set of people. Give a group permission to run a skill, and everyone in it has it; take someone out, and they lose it.</p>
        {isAdmin ? (
          <form className="toolbar" onSubmit={(e) => void createTeam(e)}>
            <label htmlFor="team-name">New group</label>
            <input id="team-name" name="name" type="text" autoComplete="off" required />
            <button type="submit" className="button secondary">
              Create group
            </button>
          </form>
        ) : null}
        {teams.state !== 'ready' ? (
          <p className="state">Loading…</p>
        ) : teamList.length === 0 ? (
          <div className="empty">
            <h2>No groups yet</h2>
            <p>Make a group, such as Finance, then choose on each skill which groups can run it. A new member put in the group gets the right skills on their first day.</p>
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Group</th>
                <th scope="col">Members</th>
                <th scope="col">Skills</th>
                {isAdmin ? <th scope="col">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {teamList.map((t) => (
                <TeamRow key={`${t.id}:${t.member_ids.join()}`} team={t} members={memberList} isAdmin={isAdmin} act={act} />
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="section" aria-labelledby="who-h">
        <h2 id="who-h">Who can run what</h2>
        <p className="section-lead">Every skill against every group. Open a skill to change who can run it.</p>
        <WhoCanRun />
      </section>

      {isAdmin ? (
        <>
          <section className="section" aria-labelledby="add-h">
            <h2 id="add-h">Add a member</h2>
            <AddMember teams={teamList} onAdded={reload} />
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

      <section className="section" aria-labelledby="roles-h">
        <h2 id="roles-h">What each role can do</h2>
        <p className="section-lead">A role decides who can change things. It does not decide who can run a skill: that is set on each skill, under Access, and applies to every role.</p>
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
    </>
  );
}

const ATTENTION_DEPLOY: Record<string, string> = {
  drifted: 'Changed at the vendor',
  missing: 'Deleted at the vendor',
  error: 'Last deploy failed',
  in_sync: 'Behind the published version',
};

export function Reviews() {
  const [refresh, setRefresh] = useState(0);
  const reviews = useJson<{ reviews: Review[] }>('/api/reviews');
  const attention = useJson<Attention>(`/api/attention?r=${refresh}`);
  const [error, setError] = useState('');
  const deployments = attention.state === 'ready' ? attention.data.deployments : [];
  const runs = attention.state === 'ready' ? attention.data.runs : [];

  async function dismiss(id: string) {
    setError('');
    try {
      await postJson(`/api/runs/${id}/acknowledge`, {});
      setRefresh((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Reviews</h1>
        <p>Everything waiting on a person: versions to approve, skills changed at a vendor, and tests whose answers moved.</p>
      </header>
      <section aria-labelledby="rv-versions">
        <h2 id="rv-versions" className="section-title">
          Versions to review
        </h2>
        {reviews.state === 'loading' ? (
          <p className="state">Loading…</p>
        ) : reviews.state === 'error' ? (
          <p className="state error" role="alert">
            Could not load reviews. {reviews.message}
          </p>
        ) : reviews.data.reviews.length === 0 ? (
          <div className="empty compact">
            <h3>Nothing to review</h3>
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
      </section>

      {deployments.length > 0 ? (
        <section className="section" aria-labelledby="rv-deploy">
          <h2 id="rv-deploy">Deployments out of step</h2>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Skill</th>
                <th scope="col">Vendor</th>
                <th scope="col">Problem</th>
                <th scope="col">Deployed</th>
                <th scope="col">Published</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {deployments.map((d) => (
                <tr key={`${d.skill_id}:${d.vendor}`}>
                  <td className="mono nowrap">{d.name}</td>
                  <td>{VENDOR_LABEL[d.vendor]}</td>
                  <td className={d.state === 'in_sync' ? 'waiting' : 'fail'}>
                    {ATTENTION_DEPLOY[d.state]}
                    {d.detail ? <span className="sub">{d.detail}</span> : null}
                  </td>
                  <td className="nowrap">Version {d.deployed_version}</td>
                  <td className="nowrap">{d.published_version ? `Version ${d.published_version}` : <span className="muted">Nothing</span>}</td>
                  <td>
                    <Link to={`/skills/${d.skill_id}?tab=versions`}>Open</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {runs.length > 0 ? (
        <section className="section" aria-labelledby="rv-tests">
          <h2 id="rv-tests">Test results to look at</h2>
          {error ? (
            <p className="form-error narrow" role="alert">
              {error}
            </p>
          ) : null}
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Skill</th>
                <th scope="col">Test</th>
                <th scope="col">Model</th>
                <th scope="col">Result</th>
                <th scope="col">When</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="mono">{r.skill}</td>
                  <td>{r.test}</td>
                  <td>
                    <span className="mono">{r.model}</span>
                    {r.trigger === 'new_model' ? <span className="sub">Newly released</span> : null}
                  </td>
                  <td className={RUN_LABEL[r.status].tone}>
                    {RUN_LABEL[r.status].label}
                    <span className="sub">{r.error ?? r.differences[0] ?? ''}</span>
                  </td>
                  <td className="muted nowrap">{r.finished_at ? formatWhen(r.finished_at) : ''}</td>
                  <td>
                    <span className="row-actions">
                      <Link to={`/skills/${r.skill_id}?tab=tests`}>Open</Link>
                      <button type="button" className="link" onClick={() => void dismiss(r.id)}>
                        Dismiss
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </>
  );
}
