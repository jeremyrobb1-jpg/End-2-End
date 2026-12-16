import { type FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { type CatalogConnection, type Me, deleteJson, formatWhen, postJson, useJson } from './api';

interface Connection {
  id: string;
  assistant: string;
  created_at: string;
  last_used_at: string | null;
}

const CAN = [
  'List the skills you can see and read their files',
  'Propose a change or a new skill, which waits in Reviews for a person to approve',
  'Record that a skill was run on your computer: names, counts and times, never the data',
];
const CANNOT = ['Publish, approve or reject anything', 'Change people, roles or settings', 'See another organization\'s skills'];

/** Shown when an assistant sends the person here to approve a connection. No app frame: one decision, nothing else. */
export function ConnectApproval({ me }: { me: Me }) {
  const request = new URLSearchParams(window.location.search).get('request') ?? '';
  const pending = useJson<{ clientName: string; redirectHost: string }>(`/api/connect/${encodeURIComponent(request)}`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function answer(approve: boolean) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/connect/${encodeURIComponent(request)}/${approve ? 'approve' : 'deny'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const body = (await res.json()) as { redirect?: string; error?: string };
      if (!res.ok || !body.redirect) throw new Error(body.error ?? 'The request could not be completed.');
      window.location.assign(body.redirect);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  if (pending.state === 'loading') return <p className="state">Loading…</p>;
  if (pending.state === 'error') {
    return (
      <main className="auth">
        <p className="wordmark auth-mark">end2end</p>
        <h1>This request has expired</h1>
        <p className="auth-lead">Connection requests last ten minutes. Go back to your assistant and start the connection again.</p>
      </main>
    );
  }
  const { clientName, redirectHost } = pending.data;
  return (
    <main className="auth wide">
      <p className="wordmark auth-mark">end2end</p>
      <h1>Connect {clientName}?</h1>
      <p className="auth-lead">
        {clientName} is asking to use end2end as {me.user.display_name} in {me.org.name}. You will be sent back to {redirectHost}.
      </p>
      <div className="form">
        <h2 className="list-head">It will be able to</h2>
        <ul className="plain-list">
          {CAN.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <h2 className="list-head">It will not be able to</h2>
        <ul className="plain-list">
          {CANNOT.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        <p className="actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => void answer(false)}>
            Do not connect
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => void answer(true)}>
            Connect {clientName}
          </button>
        </p>
      </div>
      <p className="hint">You can end this connection at any time from the Assistants page.</p>
    </main>
  );
}

function Catalog({ canManage }: { canManage: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const catalog = useJson<{ connections: CatalogConnection[] }>(`/api/catalog/connections?r=${refresh}`);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setMessage(null);
    try {
      await postJson('/api/catalog/connections', Object.fromEntries(new FormData(form).entries()));
      form.reset();
      setMessage({ ok: true, text: 'Added. Attach it to a skill from that skill\'s Settings tab.' });
      setRefresh((n) => n + 1);
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    }
  }

  async function remove(id: string) {
    setMessage(null);
    try {
      await deleteJson(`/api/catalog/connections/${id}`);
      setRefresh((n) => n + 1);
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    }
  }

  return (
    <>
      {catalog.state !== 'ready' ? (
        <p className="state">Loading…</p>
      ) : catalog.data.connections.length === 0 ? (
        <div className="empty">
          <h2>No connections described</h2>
          <p>
            A connection is an outside system a skill expects the assistant to reach, such as an ERP or a data warehouse. Describe each one once, then
            attach it to the skills that need it.
          </p>
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Connection</th>
              <th scope="col">Address</th>
              <th scope="col">Notes</th>
              <th scope="col">Skills using it</th>
              {canManage ? <th scope="col">Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {catalog.data.connections.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td className="mono">{c.address || <span className="muted">Not given</span>}</td>
                <td>{c.notes}</td>
                <td>{c.skills ?? 0}</td>
                {canManage ? (
                  <td>
                    <button type="button" className="link danger" onClick={() => void remove(c.id)}>
                      Delete
                    </button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {canManage ? (
        <form className="form settings spaced" onSubmit={(e) => void add(e)}>
          <div className="field">
            <label htmlFor="c-name">Name</label>
            <input id="c-name" name="name" type="text" autoComplete="off" required />
          </div>
          <div className="field">
            <label htmlFor="c-address">Address</label>
            <input id="c-address" name="address" type="url" autoComplete="off" placeholder="https://" aria-describedby="c-address-hint" />
            <p id="c-address-hint" className="hint">
              The connector address to add in the assistant, if there is one.
            </p>
          </div>
          <div className="field">
            <label htmlFor="c-notes">Notes</label>
            <textarea id="c-notes" name="notes" rows={2} aria-describedby="c-notes-hint" />
            <p id="c-notes-hint" className="hint">
              How to get access, which role to use, who to ask.
            </p>
          </div>
          {message ? (
            <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
              {message.text}
            </p>
          ) : null}
          <button className="button wide" type="submit">
            Add connection
          </button>
        </form>
      ) : null}
    </>
  );
}

export function Assistants({ me }: { me: Me }) {
  const [refresh, setRefresh] = useState(0);
  const connections = useJson<{ connections: Connection[] }>(`/api/connections?r=${refresh}`);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const address = `${window.location.origin}/mcp`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Copying is blocked in this browser. Select the address and copy it by hand.');
    }
  }

  async function disconnect(id: string) {
    setError('');
    try {
      await deleteJson(`/api/connections/${id}`);
      setRefresh((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Assistants</h1>
        <p>Connect Claude or ChatGPT so they can read this library and propose changes as you.</p>
      </header>

      <section className="section" aria-labelledby="address-h">
        <h2 id="address-h">Connector address</h2>
        <div className="toolbar">
          <label htmlFor="mcp-address" className="sr-only">
            Connector address
          </label>
          <input id="mcp-address" className="mono address" type="text" readOnly value={address} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="button secondary" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Assistant</th>
              <th scope="col">How to connect</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Claude</td>
              <td>In Claude's settings, open Connectors, add a custom connector, and paste the address. Claude then opens this site for you to approve.</td>
            </tr>
            <tr>
              <td>ChatGPT</td>
              <td>
                In ChatGPT's settings, open Apps or Connectors and create a custom MCP connector with the address, choosing OAuth. Proposing changes
                needs a ChatGPT plan that allows write actions for custom connectors.
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="section" aria-labelledby="runner-h">
        <h2 id="runner-h">Run skills on this computer</h2>
        <p className="section-lead">
          The local runner is an extension for the Claude desktop app. It downloads the published skills, pulls data from SQL Server, PostgreSQL or
          files on your computer, runs the skill's scripts there, and saves the result to a folder you choose.
        </p>
        <p className="section-lead">
          Your data goes from your computer to Claude, the same as anything you attach to a chat. It is never sent to end2end, which only receives a
          record that a run happened.
        </p>
        <p className="center download-line">
          <a className="button" href="/downloads/end2end-runner.mcpb" download>
            Download the local runner
          </a>
        </p>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">What to do</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Install</td>
              <td>In the Claude desktop app, open Settings, then Extensions, and drag the downloaded file in. Keep the address it suggests.</td>
            </tr>
            <tr>
              <td>Connect</td>
              <td>Ask Claude to sign in to end2end. Your browser opens this site and you approve. No password is typed into Claude.</td>
            </tr>
            <tr>
              <td>Set up a job</td>
              <td>Tell Claude which skill to run, where the data comes from and where the result should go. It saves that as a job on your computer.</td>
            </tr>
            <tr>
              <td>Run it</td>
              <td>
                Each period, ask Claude to run the job. The run appears under <Link to="/runs">Runs</Link> with row counts and file names only.
              </td>
            </tr>
          </tbody>
        </table>
        <p className="hint center">Skills with scripts need Python 3.9 or newer on the computer. SQL Server sources need Windows.</p>
      </section>

      <section className="section" aria-labelledby="unattended-h">
        <h2 id="unattended-h">Run skills on a schedule, with nobody there</h2>
        <p className="section-lead">
          The unattended runner is a small background program for one always-on machine in your company, such as a server or a machine in your own Azure
          account. It follows each job's schedule, signs in to Claude or ChatGPT with no API key, and saves the result to a folder you choose. Staff computers can all
          be off.
        </p>
        <p className="section-lead">
          Your data stays on that machine. Claude or ChatGPT is sent column names, row counts and what your approved scripts print, and nothing else. end2end receives a record that a run happened, and a check-in once a minute so
          you can see the machine is alive.
        </p>
        <p className="section-lead">
          Between runs it checks what each job depends on: the shape of the data, the model, the skill, and the files carried forward. Anything
          that changed since the last good run is flagged on the Runs page, and the job still runs.
        </p>
        <p className="section-lead">
          The same machine keeps end2end honest. Once a day it saves a seal of the activity record in its own folder, and checks the record against
          the seal from the day before. If history here were ever rewritten, your machine would say so.
        </p>
        <p className="center download-line">
          <a className="button" href="/downloads/end2end-runner-service.mjs" download>
            Download the unattended runner
          </a>
        </p>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">What your IT does, once</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Prepare the machine</td>
              <td>
                Pick an always-on machine that can reach your data. Install Node.js 18 or later, and Python if your skills use scripts. On Azure, switch
                on a managed identity for it.
              </td>
            </tr>
            <tr>
              <td>Allow it in Claude or ChatGPT</td>
              <td>
                For Claude: in the Claude Console, under Workload identity, connect your identity provider and add a rule for this machine. For
                ChatGPT: in the OpenAI Platform, create a Workload Identity Provider and map this machine to a service account. Then enter the IDs on
                the <Link to="/admin/vendors">Vendors page</Link> under keyless sign-in.
              </td>
            </tr>
            <tr>
              <td>Connect it to end2end</td>
              <td>
                Run <code>node end2end-runner-service.mjs signin</code> on the machine and approve in the browser. Then{' '}
                <code>node end2end-runner-service.mjs check</code> confirms the AI accepts the machine.
              </td>
            </tr>
            <tr>
              <td>Add jobs</td>
              <td>
                Save each job with <code>add-job</code>: the skill, where the data comes from, the output folder and the schedule. A job set up with
                Claude on a PC can be copied across as it is. Add <code>"vendor": "chatgpt"</code> to have ChatGPT do the work. After that, the
                schedule can be changed on the Runs page with no visit to the machine.
              </td>
            </tr>
            <tr>
              <td>Tell people</td>
              <td>
                Add <code>"notify"</code> to a job to post to a Teams channel or email people when it finishes, fails or is flagged. The machine
                sends through your own Teams and your own mail server: save the mail server once with <code>set-mail</code>, and try it with{' '}
                <code>notify-test</code>. end2end is told only that a message went out, and to how many people. Members and groups can also be chosen on
                the Runs page; they get the message, not the files, unless the job file says <code>"website": {'{'} "recipients": "files" {'}'}</code>.
              </td>
            </tr>
            <tr>
              <td>When a run fails</td>
              <td>
                A scheduled run that fails is tried again by itself: two more times, 15 minutes apart. Change that per job with{' '}
                <code>"retry": {'{'} "times": 3, "wait_minutes": 30 {'}'}</code> in the job file, or on the Runs page. People are told when a try
                succeeds or when the tries run out, not after each one. A failure that waiting cannot fix, such as a skill the machine may no longer
                run, is not tried again.
              </td>
            </tr>
            <tr>
              <td>Leave it running</td>
              <td>
                Start <code>node end2end-runner-service.mjs serve</code> when the machine starts. Each run, and the machine itself, appears under{' '}
                <Link to="/runs">Runs</Link>.
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="section" aria-labelledby="scope-h">
        <h2 id="scope-h">What a connected assistant can do</h2>
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Can</th>
              <th scope="col">Cannot</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <ul className="plain-list">
                  {CAN.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </td>
              <td>
                <ul className="plain-list">
                  {CANNOT.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </td>
            </tr>
          </tbody>
        </table>
        <p className="hint center">An assistant acts with your role. Everything it reads or proposes is recorded in Activity.</p>
      </section>

      <section className="section" aria-labelledby="catalog-h">
        <h2 id="catalog-h">Connections skills depend on</h2>
        <Catalog canManage={me.role === 'admin' || me.role === 'maintainer'} />
      </section>

      <section className="section" aria-labelledby="mine-h">
        <h2 id="mine-h">Your connections</h2>
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
        {connections.state === 'loading' ? (
          <p className="state">Loading…</p>
        ) : connections.state === 'error' ? (
          <p className="state error" role="alert">
            Could not load connections. {connections.message}
          </p>
        ) : connections.data.connections.length === 0 ? (
          <div className="empty">
            <h2>No assistants connected</h2>
            <p>Add the connector address in Claude or ChatGPT and approve the connection when it brings you back here.</p>
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Assistant</th>
                <th scope="col">Connected</th>
                <th scope="col">Last used</th>
                <th scope="col">Action</th>
              </tr>
            </thead>
            <tbody>
              {connections.data.connections.map((c) => (
                <tr key={c.id}>
                  <td>{c.assistant}</td>
                  <td className="muted nowrap">{formatWhen(c.created_at)}</td>
                  <td className="muted nowrap">{c.last_used_at ? formatWhen(c.last_used_at) : 'Not yet'}</td>
                  <td>
                    <button type="button" className="link danger" onClick={() => void disconnect(c.id)}>
                      Disconnect
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
