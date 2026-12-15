import { type FormEvent, useState } from 'react';
import { type Me, postJson, useJson } from './api';

interface Org {
  id: string;
  name: string;
  role: string;
}

const ROLE_LABEL: Record<string, string> = { admin: 'Admin', maintainer: 'Maintainer', contributor: 'Contributor', viewer: 'Viewer' };

function PasswordForm({ onDone, submitLabel }: { onDone: () => void; submitLabel: string }) {
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    if (data.get('next') !== data.get('confirm')) {
      setMessage({ ok: false, text: 'The two new passwords do not match.' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await postJson('/api/auth/password', { current: data.get('current'), next: data.get('next') });
      form.reset();
      setMessage({ ok: true, text: 'Password changed. Other devices have been signed out.' });
      onDone();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <div className="field">
        <label htmlFor="pw-current">Current password</label>
        <input id="pw-current" name="current" type="password" autoComplete="current-password" required />
      </div>
      <div className="field">
        <label htmlFor="pw-next">New password</label>
        <input id="pw-next" name="next" type="password" autoComplete="new-password" minLength={12} aria-describedby="pw-next-hint" required />
        <p id="pw-next-hint" className="hint">
          At least 12 characters.
        </p>
      </div>
      <div className="field">
        <label htmlFor="pw-confirm">New password again</label>
        <input id="pw-confirm" name="confirm" type="password" autoComplete="new-password" minLength={12} required />
      </div>
      {message ? (
        <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
      <button className="button wide" type="submit" disabled={busy}>
        {busy ? 'Saving…' : submitLabel}
      </button>
    </form>
  );
}

/** Shown instead of the app while someone is still on the starting password an admin gave them. */
export function FirstPassword({ onDone }: { onDone: () => void }) {
  return (
    <main className="auth">
      <p className="wordmark auth-mark">end2end</p>
      <h1>Choose your own password</h1>
      <p className="auth-lead">You signed in with a starting password. Replace it now; nothing else is available until you do.</p>
      <PasswordForm onDone={onDone} submitLabel="Save and continue" />
    </main>
  );
}

/** The organization name in the top bar; a picker when the person belongs to more than one. */
export function OrgSwitcher({ me }: { me: Me }) {
  const orgs = useJson<{ orgs: Org[]; current: string }>('/api/orgs');
  if (orgs.state !== 'ready' || orgs.data.orgs.length < 2) return <strong>{me.org.name}</strong>;
  return (
    <select
      className="inline-select org-pick"
      aria-label="Organization"
      value={me.org.id}
      onChange={(e) => {
        const orgId = e.currentTarget.value;
        void postJson('/api/orgs/switch', { orgId }).then(() => window.location.assign('/'));
      }}
    >
      {orgs.data.orgs.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </select>
  );
}

export function Account({ me }: { me: Me }) {
  const orgs = useJson<{ orgs: Org[]; current: string }>('/api/orgs');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function createOrg(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await postJson('/api/orgs', { name: new FormData(e.currentTarget).get('name') });
      window.location.assign('/');
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Your account</h1>
        <p>
          {me.user.display_name}, signed in as <span className="mono">{me.user.email}</span>.
        </p>
      </header>

      <section className="section" aria-labelledby="orgs-h">
        <h2 id="orgs-h">Organizations</h2>
        {orgs.state === 'ready' ? (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Organization</th>
                <th scope="col">Your role</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {orgs.data.orgs.map((o) => (
                <tr key={o.id}>
                  <td>{o.name}</td>
                  <td>{ROLE_LABEL[o.role] ?? o.role}</td>
                  <td>
                    {o.id === orgs.data.current ? (
                      <span className="muted">Working here now</span>
                    ) : (
                      <button
                        type="button"
                        className="link"
                        onClick={() => void postJson('/api/orgs/switch', { orgId: o.id }).then(() => window.location.assign('/'))}
                      >
                        Switch to {o.name}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="state">Loading…</p>
        )}
        <p className="hint center">Organizations share nothing: each has its own skills, people, connections and activity log.</p>
      </section>

      <section className="section" aria-labelledby="new-org-h">
        <h2 id="new-org-h">Start another organization</h2>
        <form className="form settings" onSubmit={createOrg}>
          <div className="field">
            <label htmlFor="org-name">Organization name</label>
            <input id="org-name" name="name" type="text" autoComplete="off" aria-describedby="org-name-hint" required />
            <p id="org-name-hint" className="hint">
              For example one per client. You become its admin and are switched into it.
            </p>
          </div>
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <button className="button wide" type="submit" disabled={busy}>
            {busy ? 'Creating…' : 'Create organization'}
          </button>
        </form>
      </section>

      <section className="section" aria-labelledby="pw-h">
        <h2 id="pw-h">Change password</h2>
        <div className="settings">
          <PasswordForm onDone={() => {}} submitLabel="Change password" />
        </div>
      </section>
    </>
  );
}
