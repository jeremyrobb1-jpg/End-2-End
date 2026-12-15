import { type FormEvent, type ReactNode, useState } from 'react';
import { Link } from 'react-router-dom';
import { postJson } from './api';

function Shell({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <main className="auth">
      <p className="auth-mark">
        <Link to="/" className="wordmark">
          end2end
        </Link>
      </p>
      <h1>{title}</h1>
      <p className="auth-lead">{lead}</p>
      {children}
      <p className="auth-more">
        New here? <Link to="/how-it-works">See how it works</Link>
      </p>
      <p className="auth-more">
        <Link to="/privacy">Privacy</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/terms">Terms</Link>
      </p>
    </main>
  );
}

function Field(props: {
  label: string;
  name: string;
  type?: string;
  autoComplete: string;
  hint?: string;
  minLength?: number;
}) {
  const id = `f-${props.name}`;
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      <input
        id={id}
        name={props.name}
        type={props.type ?? 'text'}
        autoComplete={props.autoComplete}
        minLength={props.minLength}
        aria-describedby={props.hint ? `${id}-hint` : undefined}
        required
      />
      {props.hint ? (
        <p id={`${id}-hint`} className="hint">
          {props.hint}
        </p>
      ) : null}
    </div>
  );
}

function useSubmit(url: string, onDone: () => void) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget).entries());
    if ('confirm' in data && data.confirm !== data.password) {
      setError('The two passwords do not match.');
      return;
    }
    delete data.confirm;
    setBusy(true);
    setError('');
    try {
      await postJson(url, data);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }
  return { submit, error, busy };
}

export function Setup({ onDone }: { onDone: () => void }) {
  const { submit, error, busy } = useSubmit('/api/auth/setup', onDone);
  return (
    <Shell title="Create the admin account" lead="This is the first visit. The account you create here owns the organization and is the only way in for now.">
      <form className="form" onSubmit={submit}>
        <Field label="Organization name" name="orgName" autoComplete="organization" />
        <Field label="Your name" name="name" autoComplete="name" />
        <Field label="Email" name="email" type="email" autoComplete="username" />
        <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={12} hint="At least 12 characters." />
        <Field label="Password again" name="confirm" type="password" autoComplete="new-password" minLength={12} />
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <button className="button wide" type="submit" disabled={busy}>
          {busy ? 'Creating…' : 'Create account'}
        </button>
      </form>
    </Shell>
  );
}

export function SignIn({ onDone }: { onDone: () => void }) {
  const { submit, error, busy } = useSubmit('/api/auth/login', onDone);
  return (
    <Shell title="Sign in" lead="Use the admin email and password for your organization.">
      <form className="form" onSubmit={submit}>
        <Field label="Email" name="email" type="email" autoComplete="username" />
        <Field label="Password" name="password" type="password" autoComplete="current-password" />
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <button className="button wide" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </Shell>
  );
}
