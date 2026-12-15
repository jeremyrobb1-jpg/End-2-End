import { type FormEvent, useState } from 'react';
import { type Keyless, type RunnerMachine, deleteJson, formatWhen, sendForJson, useJson } from './api';

const SOURCE_LABEL = { azure: 'Azure managed identity', token_file: 'Identity token file on the machine' } as const;

/**
 * Signing the unattended runner in to Claude with no API key. An admin copies
 * a handful of IDs here once. None of them is a secret, and end2end never
 * holds a key or calls Claude for the runner.
 */
export function KeylessSection({ isAdmin }: { isAdmin: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const loaded = useJson<{ keyless: Keyless | null }>(`/api/keyless?r=${refresh}`);
  const machines = useJson<{ runners: RunnerMachine[] }>(`/api/runners?r=${refresh}`);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [source, setSource] = useState<'azure' | 'token_file' | null>(null);

  if (loaded.state !== 'ready') return null;
  const saved = loaded.data.keyless;
  const chosen = source ?? saved?.identity_source ?? 'azure';
  const checks = machines.state === 'ready' ? machines.data.runners.filter((r) => r.keyless) : [];

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError('');
    try {
      await sendForJson('PUT', '/api/keyless', { ...data, identity_source: chosen });
      setEditing(false);
      setNote('Saved. The runner machine picks these up the next time it checks in.');
      setRefresh((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    try {
      await deleteJson('/api/keyless');
      setConfirming(false);
      setNote('Removed. Scheduled runs will fail until it is set up again.');
      setRefresh((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const field = (name: keyof Keyless, label: string, hint: string, opts: { required?: boolean; placeholder?: string } = {}) => (
    <div className="field">
      <label htmlFor={`kl-${name}`}>{label}</label>
      <input id={`kl-${name}`} name={name} type="text" autoComplete="off" spellCheck={false} defaultValue={saved?.[name] ?? ''} required={opts.required} placeholder={opts.placeholder} aria-describedby={`kl-${name}-hint`} />
      <p id={`kl-${name}-hint`} className="hint">
        {hint}
      </p>
    </div>
  );

  return (
    <section className="section" aria-labelledby="keyless-h">
      <h2 id="keyless-h">Keyless sign-in for scheduled runs</h2>
      <p className="section-lead">
        The unattended runner signs in to Claude with no API key. Your always-on machine proves who it is through your own identity provider, and Claude
        gives it a token that expires by itself. end2end stores only the IDs below. None of them is a secret, and end2end never holds a key.
      </p>
      {note ? (
        <p className="form-ok narrow" role="status">
          {note}
        </p>
      ) : null}
      {saved && !editing ? (
        <>
          <dl className="facts">
            <div>
              <dt>The machine proves who it is by</dt>
              <dd>{SOURCE_LABEL[saved.identity_source]}</dd>
            </div>
            <div>
              <dt>Federation rule</dt>
              <dd className="mono">{saved.federation_rule_id}</dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd className="mono">{saved.model}</dd>
            </div>
            <div>
              <dt>Last changed</dt>
              <dd>{saved.updated_at ? formatWhen(saved.updated_at) : 'Just now'}</dd>
            </div>
          </dl>
          {checks.length > 0 ? (
            <ul className="plain-list center keyless-checks">
              {checks.map((r) => (
                <li key={r.id} className={r.keyless === 'ok' ? 'pass' : 'fail'}>
                  {r.computer}: {r.keyless === 'ok' ? 'Claude accepted this machine at its last check' : r.keyless}
                </li>
              ))}
            </ul>
          ) : (
            <p className="hint center">No runner machine has tried these yet. Install the unattended runner from the Assistants page.</p>
          )}
          {isAdmin ? (
            <p className="actions">
              <button type="button" className="button secondary" onClick={() => (setEditing(true), setNote(''))}>
                Change
              </button>
              {confirming ? (
                <>
                  <button type="button" className="button danger" onClick={() => void remove()}>
                    Yes, remove it
                  </button>
                  <button type="button" className="button secondary" onClick={() => setConfirming(false)}>
                    Keep it
                  </button>
                </>
              ) : (
                <button type="button" className="button secondary" onClick={() => setConfirming(true)}>
                  Remove
                </button>
              )}
            </p>
          ) : null}
        </>
      ) : !isAdmin ? (
        <p className="hint center">Not set up. An admin can set it up.</p>
      ) : (
        <form className="form settings" onSubmit={(e) => void submit(e)}>
          <div className="field">
            <label htmlFor="kl-source">How the runner machine proves who it is</label>
            <select id="kl-source" value={chosen} onChange={(e) => setSource(e.target.value as 'azure' | 'token_file')}>
              <option value="azure">{SOURCE_LABEL.azure}</option>
              <option value="token_file">{SOURCE_LABEL.token_file}</option>
            </select>
            <p className="hint">
              {chosen === 'azure'
                ? 'For a machine in your Azure account with a managed identity switched on. This is the route Anthropic documents.'
                : 'For any other machine whose identity provider writes a signed token to a file, such as Kubernetes. The file path is set on the machine.'}
            </p>
          </div>
          {chosen === 'azure' ? (
            <>
              {field('audience', 'Audience', 'The Application ID URI of the app registration your IT created for Claude in Microsoft Entra.', { required: true, placeholder: 'api://1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901' })}
              {field('identity_client_id', 'Identity client ID (optional)', 'Only when the machine has more than one managed identity: the client ID of the one to use.')}
            </>
          ) : null}
          {field('organization_id', 'Anthropic organization ID', 'In the Claude Console, under Settings, Organization.', { required: true, placeholder: '9a8b7c6d-5e4f-4321-8765-0123456789ab' })}
          {field('federation_rule_id', 'Federation rule ID', 'In the Claude Console, under Settings, Workload identity. It names which machine may sign in.', { required: true, placeholder: 'fdrl_…' })}
          {field('service_account_id', 'Service account ID (optional)', 'The service account the rule signs in as.', { placeholder: 'svac_…' })}
          {field('workspace_id', 'Workspace ID (optional)', 'Needed only when the rule covers more than one workspace.', { placeholder: 'wrkspc_…' })}
          {field('model', 'Model', 'The Claude model scheduled runs use. Each run is billed to your Anthropic account.', { required: true, placeholder: 'claude-sonnet-5-5' })}
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="actions">
            <button className="button" type="submit" disabled={busy}>
              {busy ? 'Saving…' : 'Save keyless sign-in'}
            </button>
            {saved ? (
              <button type="button" className="button secondary" onClick={() => (setEditing(false), setError(''))}>
                Cancel
              </button>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}
