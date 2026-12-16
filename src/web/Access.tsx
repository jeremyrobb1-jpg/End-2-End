// Who can run each skill: the setting on one skill, and the view across all of them.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { type Member, type SkillAccess, type SkillDetail, type Team, sendForJson, useJson } from './api';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Everyone", or the groups and people in a few words, for tables. */
export function accessWords(runAccess: string, teams: string[], people: number): string {
  if (runAccess !== 'restricted') return 'Everyone';
  const parts = [...teams, ...(people ? [plural(people, 'person', 'people')] : [])];
  return parts.length ? parts.join(', ') : 'Nobody';
}

export function notAllowedText(access: SkillAccess | null): string {
  const names = access ? [...access.teams.map((t) => `${t.name} (group)`), ...access.people.map((p) => p.name)] : [];
  return `It is limited to: ${names.length ? names.join(', ') : 'nobody yet'}. An admin or maintainer can add you.`;
}

type Pick = { kind: 'team' | 'person'; id: string; name: string; sub: string };

/** The Access tab of one skill. */
export function AccessPanel({ detail, onSaved }: { detail: SkillDetail; onSaved: () => void }) {
  const a = detail.access;
  const members = useJson<{ members: Member[] }>('/api/members');
  const teams = useJson<{ teams: Team[] }>('/api/teams');
  const [mode, setMode] = useState(a.run_access);
  const [teamIds, setTeamIds] = useState(a.teams.map((t) => t.id));
  const [userIds, setUserIds] = useState(a.people.map((p) => p.id));
  const [find, setFind] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const everyone: Pick[] = useMemo(
    () => [
      ...(teams.state === 'ready' ? teams.data.teams.map((t) => ({ kind: 'team' as const, id: t.id, name: t.name, sub: `Group, ${plural(t.member_ids.length, 'person', 'people')}` })) : []),
      ...(members.state === 'ready' ? members.data.members.map((m) => ({ kind: 'person' as const, id: m.id, name: m.display_name, sub: m.email })) : []),
    ],
    [teams, members],
  );
  const chosen = everyone.filter((p) => (p.kind === 'team' ? teamIds : userIds).includes(p.id));
  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = words.length ? everyone.filter((p) => !chosen.includes(p) && words.every((w) => `${p.name} ${p.sub}`.toLowerCase().includes(w))).slice(0, 8) : [];
  const toggle = (p: Pick) => {
    const [list, set] = p.kind === 'team' ? [teamIds, setTeamIds] : [userIds, setUserIds];
    set(list.includes(p.id) ? list.filter((i) => i !== p.id) : [...list, p.id]);
    setFind('');
    setMessage(null);
  };

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      await sendForJson('PUT', `/api/skills/${detail.skill.id}/access`, { mode, teamIds, userIds });
      setMessage({ ok: true, text: 'Saved. It applies from the next time anyone asks for this skill.' });
      onSaved();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Could not save.' });
    } finally {
      setBusy(false);
    }
  }

  const deployed = detail.deployments.length > 0;
  return (
    <section className="access" aria-labelledby="access-h">
      <h2 id="access-h" className="section-title">
        Who can run this skill
      </h2>
      <p className={`access-now ${detail.canRun ? '' : 'fail'}`}>
        {a.run_access === 'everyone'
          ? `Everyone in the organization, ${plural(a.members, 'person', 'people')}.`
          : `${a.allowed} of ${plural(a.members, 'person', 'people')}.`}{' '}
        {detail.canRun ? 'You are one of them.' : 'You are not one of them.'}
      </p>
      <p className="section-lead">
        This is checked every time: when an assistant asks for the skill, when the live link is used, when a runner or an agent uses it, and when a
        test is run. Being an admin does not put you on the list. Every refusal is recorded in Activity.
      </p>

      {a.run_access === 'restricted' ? (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Allowed</th>
              <th scope="col">Kind</th>
              <th scope="col">Detail</th>
            </tr>
          </thead>
          <tbody>
            {a.teams.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td>
                <td>Group</td>
                <td>{plural(t.members, 'person', 'people')}</td>
              </tr>
            ))}
            {a.people.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>Person</td>
                <td className="mono">{p.email}</td>
              </tr>
            ))}
            {a.teams.length + a.people.length === 0 ? (
              <tr>
                <td colSpan={3} className="muted">
                  Nobody. Until a group or a person is added, this skill cannot be run by anyone.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      ) : null}

      {a.run_access === 'restricted' && deployed ? (
        <p className="notice inline center" role="note">
          A copy of this skill was deployed to a vendor earlier. end2end cannot limit who uses that copy. Delete it at the vendor to make this list complete.
        </p>
      ) : null}

      {detail.canEdit ? (
        <form
          className="form settings access-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <fieldset className="choice">
            <legend>Change who can run it</legend>
            <label>
              <input type="radio" name="mode" checked={mode === 'everyone'} onChange={() => setMode('everyone')} /> Everyone in the organization
            </label>
            <label>
              <input type="radio" name="mode" checked={mode === 'restricted'} onChange={() => setMode('restricted')} /> Only chosen groups and people
            </label>
          </fieldset>
          {mode === 'restricted' ? (
            <>
              <div className="field">
                <label htmlFor="access-find">Find a group or a person</label>
                <input id="access-find" type="search" value={find} onChange={(e) => setFind(e.currentTarget.value)} placeholder="Name or email" autoComplete="off" />
                {matches.length ? (
                  <ul className="found" aria-label="Matches">
                    {matches.map((p) => (
                      <li key={p.kind + p.id}>
                        <button type="button" onClick={() => toggle(p)}>
                          <span>{p.name}</span>
                          <span className="sub">{p.sub}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : words.length ? (
                  <p className="hint">No group or person matches. Groups are made on the People page.</p>
                ) : null}
              </div>
              <ul className="chosen" aria-label="Chosen groups and people">
                {chosen.length === 0 ? <li className="muted">Nobody chosen yet.</li> : null}
                {chosen.map((p) => (
                  <li key={p.kind + p.id}>
                    <span>
                      {p.name}
                      <span className="sub">{p.sub}</span>
                    </span>
                    <button type="button" className="button secondary small" onClick={() => toggle(p)} aria-label={`Remove ${p.name}`}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {message ? (
            <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
              {message.text}
            </p>
          ) : null}
          <button className="button wide" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save who can run it'}
          </button>
        </form>
      ) : null}
    </section>
  );
}

interface Overview {
  teams: { id: string; name: string; member_ids: string[] }[];
  people: { id: string; name: string; email: string; role: string }[];
  skills: { id: string; name: string; status: string; run_access: string; published_version: number | null; team_ids: string[]; user_ids: string[]; allowed_ids: string[] }[];
  canEdit: boolean;
}

/** Every skill against every group, and one person's skills on request. */
export function WhoCanRun() {
  const data = useJson<Overview>('/api/access');
  const [find, setFind] = useState('');
  const [personId, setPersonId] = useState('');
  if (data.state !== 'ready') return data.state === 'error' ? <p className="state error" role="alert">Could not load who can run what. {data.message}</p> : <p className="state">Loading…</p>;
  const { teams, people, skills } = data.data;
  if (skills.length === 0) {
    return (
      <div className="empty">
        <h2>No skills yet</h2>
        <p>Once the library holds skills, this shows which groups and people can run each one.</p>
      </div>
    );
  }
  const words = find.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length ? people.filter((p) => words.every((w) => `${p.name} ${p.email}`.toLowerCase().includes(w))).slice(0, 6) : [];
  const person = people.find((p) => p.id === personId);
  const why = (s: Overview['skills'][number], id: string) => {
    if (s.run_access !== 'restricted') return 'Open to everyone';
    const through = teams.filter((t) => s.team_ids.includes(t.id) && t.member_ids.includes(id)).map((t) => t.name);
    return [...(through.length ? [`Through ${through.join(', ')}`] : []), ...(s.user_ids.includes(id) ? ['By name'] : [])].join(', ');
  };
  return (
    <>
      <div className="matrix-wrap">
        <table className="table matrix">
          <thead>
            <tr>
              <th scope="col">Skill</th>
              <th scope="col">Everyone</th>
              {teams.map((t) => (
                <th scope="col" key={t.id}>
                  {t.name}
                  <span className="sub">{plural(t.member_ids.length, 'person', 'people')}</span>
                </th>
              ))}
              <th scope="col">Named people</th>
              <th scope="col">Can run it</th>
            </tr>
          </thead>
          <tbody>
            {skills.map((s) => (
              <tr key={s.id}>
                <th scope="row" className="mono">
                  <Link to={`/skills/${s.id}?tab=access`}>{s.name}</Link>
                </th>
                <td className={s.run_access === 'restricted' ? 'muted' : 'pass'}>{s.run_access === 'restricted' ? 'No' : 'Yes'}</td>
                {teams.map((t) => {
                  const yes = s.run_access !== 'restricted' || s.team_ids.includes(t.id);
                  return (
                    <td key={t.id} className={yes ? 'pass' : 'muted'}>
                      {yes ? 'Yes' : 'No'}
                    </td>
                  );
                })}
                <td>{s.run_access === 'restricted' && s.user_ids.length ? people.filter((p) => s.user_ids.includes(p.id)).map((p) => p.name).join(', ') : <span className="muted">None</span>}</td>
                <td className={s.allowed_ids.length === 0 ? 'fail' : ''}>
                  {s.allowed_ids.length} of {people.length}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="toolbar person-find" role="search">
        <label htmlFor="who-find">Check one person</label>
        <input id="who-find" type="search" value={find} onChange={(e) => setFind(e.currentTarget.value)} placeholder="Name or email" autoComplete="off" />
      </div>
      {found.length ? (
        <ul className="found center" aria-label="People found">
          {found.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                onClick={() => {
                  setPersonId(p.id);
                  setFind('');
                }}
              >
                <span>{p.name}</span>
                <span className="sub">{p.email}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : words.length ? (
        <p className="hint center">Nobody matches that.</p>
      ) : null}
      {person ? (
        <>
          <p className="access-now">
            {person.name} can run {skills.filter((s) => s.allowed_ids.includes(person.id)).length} of {plural(skills.length, 'skill')}.
          </p>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Skill</th>
                <th scope="col">Can {person.name.split(' ')[0]} run it</th>
                <th scope="col">Why</th>
              </tr>
            </thead>
            <tbody>
              {skills.map((s) => {
                const yes = s.allowed_ids.includes(person.id);
                return (
                  <tr key={s.id}>
                    <td className="mono">
                      <Link to={`/skills/${s.id}?tab=access`}>{s.name}</Link>
                    </td>
                    <td className={yes ? 'pass' : 'fail'}>{yes ? 'Yes' : 'No'}</td>
                    <td>{yes ? why(s, person.id) : 'Not in an allowed group, and not named'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      ) : null}
    </>
  );
}
