import { type FormEvent, useEffect, useState } from 'react';
import {
  type Me,
  VENDOR_LABEL,
  type Vendor,
  type VendorAccount,
  type VendorList,
  deleteJson,
  formatWhen,
  patchJson,
  sendForJson,
  useJson,
} from './api';
import { KeylessSection } from './Keyless';

type Note = { ok: boolean; text: string } | null;

const KEY_HELP: Record<Vendor, string> = {
  anthropic: 'Create one in the Claude Console under API keys. It needs permission to manage skills and call models.',
  openai: 'Create one in the OpenAI platform under API keys. It needs permission to manage skills and call models.',
};

function KeyForm({ vendor, replacing, onDone }: { vendor: Vendor; replacing: boolean; onDone: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    setError('');
    try {
      const out = await sendForJson<{ models: string[] }>('PUT', `/api/vendors/${vendor}/key`, { apiKey: new FormData(form).get('apiKey') });
      form.reset();
      onDone(`Connected. The key works and can see ${out.models.length} models.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form settings" onSubmit={(e) => void submit(e)}>
      <div className="field">
        <label htmlFor={`key-${vendor}`}>{replacing ? 'New API key' : 'API key'}</label>
        <input id={`key-${vendor}`} name="apiKey" type="password" autoComplete="off" spellCheck={false} required aria-describedby={`key-${vendor}-hint`} />
        <p id={`key-${vendor}-hint`} className="hint">
          {KEY_HELP[vendor]} The key is checked, then stored encrypted. It is never shown again.
        </p>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <button className="button wide" type="submit" disabled={busy}>
        {busy ? 'Checking the key…' : replacing ? 'Replace key' : `Connect ${VENDOR_LABEL[vendor]}`}
      </button>
    </form>
  );
}

function Connected({ account, isAdmin, onChanged }: { account: VendorAccount; isAdmin: boolean; onChanged: (note: Note) => void }) {
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [toAdd, setToAdd] = useState('');
  // A switch shows its new position at once, then settles on what the server saved.
  const [flipped, setFlipped] = useState<{ autoDeploy?: boolean; autoTestNew?: boolean }>({});
  useEffect(() => setFlipped({}), [account]);
  const untracked = account.seen_models.filter((m) => !account.tracked_models.includes(m)).sort();

  async function change(body: Record<string, unknown>, done: string) {
    try {
      await patchJson(`/api/vendors/${account.vendor}`, body);
      onChanged({ ok: true, text: done });
    } catch (err) {
      setFlipped({});
      onChanged({ ok: false, text: (err as Error).message });
    }
  }

  async function disconnect() {
    try {
      await deleteJson(`/api/vendors/${account.vendor}`);
      onChanged({ ok: true, text: `${VENDOR_LABEL[account.vendor]} disconnected. The stored key was deleted.` });
    } catch (err) {
      onChanged({ ok: false, text: (err as Error).message });
    }
  }

  return (
    <>
      <dl className="facts">
        <div>
          <dt>API key</dt>
          <dd className="mono">ends in {account.key_hint}</dd>
        </div>
        <div>
          <dt>Last checked</dt>
          <dd>{account.last_checked_at ? formatWhen(account.last_checked_at) : 'Not yet'}</dd>
        </div>
        <div>
          <dt>Models offered</dt>
          <dd>{account.seen_models.length}</dd>
        </div>
      </dl>
      {account.last_error ? (
        <p className="form-error narrow" role="alert">
          The last check failed. {account.last_error}
        </p>
      ) : null}

      <div className="form settings spaced">
        <fieldset className="field checks" disabled={!isAdmin}>
          <legend className="sr-only">Automation</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={flipped.autoDeploy ?? account.auto_deploy}
              onChange={(e) => (setFlipped({ ...flipped, autoDeploy: e.target.checked }), void change({ autoDeploy: e.target.checked }, e.target.checked ? 'Approved versions will now deploy on their own.' : 'Automatic deploys are off.'))}
            />
            <span>
              Deploy when a version is approved
              <span className="hint">Every approval pushes the new published version here without anyone clicking Deploy.</span>
            </span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={flipped.autoTestNew ?? account.auto_test_new}
              onChange={(e) => (setFlipped({ ...flipped, autoTestNew: e.target.checked }), void change({ autoTestNew: e.target.checked }, e.target.checked ? 'New models will be tested as they appear.' : 'New models will not be tested automatically.'))}
            />
            <span>
              Test new models as they are released
              <span className="hint">
                When this vendor lists a new model in a family you test against, every saved test runs on it. Each test is one or two model calls, billed
                to this API account.
              </span>
            </span>
          </label>
        </fieldset>

        <div className="field">
          <span className="label" id={`tracked-${account.vendor}`}>
            Models to test against
          </span>
          {account.tracked_models.length === 0 ? (
            <p className="hint">None chosen. Add the models your people use, so tests can run against them.</p>
          ) : (
            <ul className="chip-list" aria-labelledby={`tracked-${account.vendor}`}>
              {[...account.tracked_models].sort().map((m) => (
                <li key={m}>
                  <span className="mono">{m}</span>
                  {isAdmin ? (
                    <button
                      type="button"
                      className="link"
                      aria-label={`Stop testing against ${m}`}
                      onClick={() => void change({ trackedModels: account.tracked_models.filter((x) => x !== m) }, `Stopped testing against ${m}.`)}
                    >
                      Remove
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {isAdmin && untracked.length > 0 ? (
            <div className="add-row">
              <label className="sr-only" htmlFor={`add-${account.vendor}`}>
                Model to add
              </label>
              <select id={`add-${account.vendor}`} value={toAdd} onChange={(e) => setToAdd(e.target.value)}>
                <option value="">Choose a model</option>
                {untracked.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="button secondary"
                disabled={!toAdd}
                onClick={() => {
                  void change({ trackedModels: [...account.tracked_models, toAdd] }, `Now testing against ${toAdd}.`);
                  setToAdd('');
                }}
              >
                Add
              </button>
            </div>
          ) : null}
        </div>

        <div className="field">
          <label htmlFor={`judge-${account.vendor}`}>Model that compares answers</label>
          <select
            id={`judge-${account.vendor}`}
            value={account.judge_model ?? ''}
            disabled={!isAdmin}
            aria-describedby={`judge-${account.vendor}-hint`}
            onChange={(e) => void change({ judgeModel: e.target.value }, e.target.value ? `${e.target.value} will compare answers.` : 'Each model will compare its own answers.')}
          >
            <option value="">The same model that is being tested</option>
            {[...account.seen_models].sort().map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          <p id={`judge-${account.vendor}-hint`} className="hint">
            After a test runs, this model reads the new answer beside the golden answer and says whether the substance changed.
          </p>
        </div>
      </div>

      {isAdmin ? (
        replacing ? (
          <div className="spaced">
            <KeyForm
              vendor={account.vendor}
              replacing
              onDone={(text) => {
                setReplacing(false);
                onChanged({ ok: true, text });
              }}
            />
            <p className="actions">
              <button type="button" className="link" onClick={() => setReplacing(false)}>
                Keep the current key
              </button>
            </p>
          </div>
        ) : confirming ? (
          <div className="confirm-box spaced" role="group" aria-label="Confirm disconnect">
            <p>
              Disconnecting deletes the stored key. Skills already deployed stay at {VENDOR_LABEL[account.vendor]}, but end2end stops deploying, testing and
              checking for drift there.
            </p>
            <p className="actions">
              <button type="button" className="button secondary" onClick={() => setConfirming(false)}>
                Keep connected
              </button>
              <button type="button" className="button danger" onClick={() => void disconnect()}>
                Disconnect
              </button>
            </p>
          </div>
        ) : (
          <p className="actions">
            <button type="button" className="button secondary" onClick={() => setReplacing(true)}>
              Replace key
            </button>
            <button type="button" className="button secondary" onClick={() => setConfirming(true)}>
              Disconnect
            </button>
          </p>
        )
      ) : null}
    </>
  );
}

export function Vendors({ me }: { me: Me }) {
  const [refresh, setRefresh] = useState(0);
  const list = useJson<VendorList>(`/api/vendors?r=${refresh}`);
  const [note, setNote] = useState<Note>(null);
  const [checking, setChecking] = useState(false);
  const isAdmin = me.role === 'admin';
  const canCheck = isAdmin || me.role === 'maintainer';

  function changed(next: Note) {
    setNote(next);
    setRefresh((n) => n + 1);
  }

  async function checkNow() {
    setChecking(true);
    setNote(null);
    try {
      const out = await sendForJson<{ drifted: number; newModelsTested: string[] }>('POST', '/api/vendors/check', {});
      const drift = out.drifted === 0 ? 'No new drift found.' : out.drifted === 1 ? '1 deployment has drifted. See Reviews.' : `${out.drifted} deployments have drifted. See Reviews.`;
      const models = out.newModelsTested.length > 0 ? ` Tests started on ${out.newModelsTested.join(', ')}.` : ' No new models to test.';
      changed({ ok: true, text: drift + models });
    } catch (err) {
      changed({ ok: false, text: (err as Error).message });
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Vendors</h1>
        <p>
          How end2end works with your organization's own Claude and ChatGPT accounts. Scheduled runs sign in with no key. Deploying skills, testing new
          models and agents use a stored API key.
        </p>
      </header>
      {list.state === 'loading' ? (
        <p className="state">Loading…</p>
      ) : list.state === 'error' ? (
        <p className="state error" role="alert">
          Could not load vendors. {list.message}
        </p>
      ) : !list.data.available ? (
        <>
          <KeylessSection isAdmin={isAdmin} />
          <KeylessSection isAdmin={isAdmin} vendor="openai" />
          <div className="empty">
            <h2>Stored API keys are switched off</h2>
            <p>This server has no encryption key, so it cannot store API keys safely. Set SECRETS_KEY on the server to switch this on.</p>
          </div>
        </>
      ) : (
        <>
          <KeylessSection isAdmin={isAdmin} />
          <KeylessSection isAdmin={isAdmin} vendor="openai" />
          <p className="notice inline center spaced" role="note">
            Deploying reaches each vendor's API skill library, which is what API calls and agents use. Neither vendor offers a way to push into the skills
            list inside the Claude or ChatGPT chat apps, so that last step is still an export and an admin upload.
          </p>
          {note ? (
            <p className={`${note.ok ? 'form-ok' : 'form-error'} narrow`} role={note.ok ? 'status' : 'alert'}>
              {note.text}
            </p>
          ) : null}
          {list.data.vendors.map((vendor) => {
            const account = list.data.accounts.find((a) => a.vendor === vendor);
            return (
              <section key={vendor} className="section" aria-labelledby={`v-${vendor}`}>
                <h2 id={`v-${vendor}`}>{VENDOR_LABEL[vendor]}</h2>
                {account ? (
                  <Connected account={account} isAdmin={isAdmin} onChanged={changed} />
                ) : isAdmin ? (
                  <KeyForm vendor={vendor} replacing={false} onDone={(text) => changed({ ok: true, text })} />
                ) : (
                  <p className="hint center">Not connected. An admin can connect it with an API key.</p>
                )}
              </section>
            );
          })}
          {canCheck && list.data.accounts.length > 0 ? (
            <section className="section" aria-labelledby="check-h">
              <h2 id="check-h">Background check</h2>
              <p className="hint center">
                Every six hours end2end compares each deployed skill with what the vendor holds, and looks for newly released models. You can run that
                check now.
              </p>
              <p className="actions">
                <button type="button" className="button secondary" disabled={checking} onClick={() => void checkNow()}>
                  {checking ? 'Checking…' : 'Check now'}
                </button>
              </p>
            </section>
          ) : null}
        </>
      )}
    </>
  );
}
