// Agents: named workers with an avatar, a role and tasks on a cadence. People talk to them
// and read their standups. They write text on the organization's vendor key and nothing more.
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { deleteJson, formatWhen, patchJson, postJson, sendForJson, useJson } from './api';
import { brief } from './brief';

interface Agent {
  id: string;
  name: string;
  avatar: string;
  role: string;
  vendor: string;
  model: string;
  skill_ids: string[];
  timezone: string;
  standup_hour: number;
  standup_daily: boolean;
  standup_weekly: boolean;
  standup_monthly: boolean;
  paused: boolean;
}
interface AgentCard extends Agent {
  active_tasks: number;
  last_work_at: string | null;
  last_standup: string | null;
}
interface Options {
  vendors: { vendor: string; label: string; models: string[] }[];
  skills: { id: string; name: string }[];
  avatars: string[];
  canManage: boolean;
  canTalk: boolean;
}
interface AgentList extends Options {
  agents: AgentCard[];
}
interface Task {
  id: string;
  title: string;
  instructions: string;
  cadence: 'once' | 'daily' | 'weekly' | 'monthly';
  status: 'active' | 'paused' | 'done';
  next_run_at: string | null;
  last_run_at: string | null;
  running: boolean;
  last_result: string | null;
}
interface Entry {
  id: string;
  kind: 'said' | 'reply' | 'work' | 'standup' | 'problem';
  period: 'daily' | 'weekly' | 'monthly' | null;
  task_title: string | null;
  body: string;
  created_at: string;
  person: string | null;
}
interface AgentDetail {
  agent: Agent;
  tasks: Task[];
  chat: Entry[];
  work: Entry[];
  standups: Entry[];
  canManage: boolean;
  canTalk: boolean;
}

const LIMIT = 'Agents write text. They cannot open files, reach your data or act in other systems.';
const CADENCE: Record<Task['cadence'], string> = { once: 'Once', daily: 'Every day', weekly: 'Every week', monthly: 'Every month' };
const hourLabel = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;

// ------------------------------------------------------------------ avatars

const LOOKS: Record<string, { color: string; top: 'antenna' | 'ears' | 'tuft' | 'flat'; eyes: 'dots' | 'wide' | 'happy'; mouth: 'smile' | 'line' | 'open' }> = {
  a1: { color: '#2f5bea', top: 'antenna', eyes: 'dots', mouth: 'smile' },
  a2: { color: '#1f7a4d', top: 'ears', eyes: 'wide', mouth: 'line' },
  a3: { color: '#b3541e', top: 'tuft', eyes: 'happy', mouth: 'smile' },
  a4: { color: '#7a3fbf', top: 'flat', eyes: 'dots', mouth: 'open' },
  a5: { color: '#0e7c86', top: 'ears', eyes: 'happy', mouth: 'smile' },
  a6: { color: '#b3261e', top: 'antenna', eyes: 'wide', mouth: 'open' },
  a7: { color: '#8a6d12', top: 'flat', eyes: 'happy', mouth: 'line' },
  a8: { color: '#3b4252', top: 'tuft', eyes: 'dots', mouth: 'smile' },
};

/** A small drawn face. The eight looks are built in; nothing is uploaded or fetched. */
export function Avatar({ id, size = 48 }: { id: string; size?: number }) {
  const look = LOOKS[id] ?? LOOKS.a1!;
  return (
    <svg className="avatar" width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      {look.top === 'antenna' ? (
        <>
          <line x1="24" y1="4" x2="24" y2="11" stroke={look.color} strokeWidth="2.5" strokeLinecap="round" />
          <circle cx="24" cy="4" r="2.6" fill={look.color} />
        </>
      ) : look.top === 'ears' ? (
        <>
          <circle cx="10" cy="12" r="5" fill={look.color} />
          <circle cx="38" cy="12" r="5" fill={look.color} />
        </>
      ) : look.top === 'tuft' ? (
        <path d="M19 11 Q21 2 24 9 Q27 2 29 11 Z" fill={look.color} />
      ) : null}
      <rect x="6" y="10" width="36" height="32" rx="12" fill={look.color} />
      {look.eyes === 'dots' ? (
        <>
          <circle cx="17.5" cy="24" r="2.6" fill="#fff" />
          <circle cx="30.5" cy="24" r="2.6" fill="#fff" />
        </>
      ) : look.eyes === 'wide' ? (
        <>
          <circle cx="17.5" cy="24" r="4.4" fill="#fff" />
          <circle cx="30.5" cy="24" r="4.4" fill="#fff" />
          <circle cx="18.3" cy="24.5" r="1.8" fill={look.color} />
          <circle cx="31.3" cy="24.5" r="1.8" fill={look.color} />
        </>
      ) : (
        <>
          <path d="M14 25 Q17.5 20 21 25" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" />
          <path d="M27 25 Q30.5 20 34 25" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" />
        </>
      )}
      {look.mouth === 'smile' ? (
        <path d="M18 32 Q24 37 30 32" stroke="#fff" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      ) : look.mouth === 'line' ? (
        <line x1="19" y1="33" x2="29" y2="33" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      ) : (
        <ellipse cx="24" cy="33" rx="3.4" ry="2.6" fill="#fff" />
      )}
    </svg>
  );
}

// ------------------------------------------------------------------ the settings form (new agent and existing)

function AgentForm({ options, agent, onSaved }: { options: Options; agent?: Agent; onSaved: (id: string) => void }) {
  const [avatar, setAvatar] = useState(agent?.avatar ?? 'a1');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const models = options.vendors.flatMap((v) => v.models.map((m) => ({ value: `${v.vendor}|${m}`, vendor: v.label, model: m })));

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const [vendor, model] = String(f.get('model') ?? '').split('|');
    const body: Record<string, unknown> = {
      name: f.get('name'), role: f.get('role'), avatar, vendor, model, skillIds: f.getAll('skill'),
      ...(agent
        ? { standupDaily: f.get('daily') === 'on', standupWeekly: f.get('weekly') === 'on', standupMonthly: f.get('monthly') === 'on', standupHour: Number(f.get('hour')), timezone: f.get('timezone'), paused: f.get('paused') === 'on' }
        : { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    };
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      if (agent) {
        await patchJson(`/api/agents/${agent.id}`, body);
        setSaved(true);
        onSaved(agent.id);
      } else {
        onSaved((await sendForJson<{ id: string }>('POST', '/api/agents', body)).id);
      }
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <form className="form narrow" onSubmit={submit} aria-label={agent ? 'Agent settings' : 'New agent'}>
      <div className="field">
        <label htmlFor="ag-name">Name</label>
        <input id="ag-name" name="name" type="text" maxLength={40} defaultValue={agent?.name} autoComplete="off" required />
      </div>
      <div className="field">
        <label htmlFor="ag-role">What this agent is for</label>
        <textarea id="ag-role" name="role" rows={3} maxLength={2000} defaultValue={agent?.role} required />
      </div>
      <fieldset className="field avatar-pick">
        <legend>Avatar</legend>
        {options.avatars.map((a, i) => (
          <label key={a} className={avatar === a ? 'chosen' : ''}>
            <input type="radio" name="avatar" value={a} checked={avatar === a} onChange={() => setAvatar(a)} className="sr-only" />
            <Avatar id={a} size={44} />
            <span className="sr-only">Avatar {i + 1}</span>
          </label>
        ))}
      </fieldset>
      <div className="field">
        <label htmlFor="ag-model">Model</label>
        <select id="ag-model" name="model" defaultValue={agent ? `${agent.vendor}|${agent.model}` : models[0]?.value} required>
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.model} · {m.vendor}
            </option>
          ))}
        </select>
      </div>
      {options.skills.length > 0 ? (
        <fieldset className="field">
          <legend>Skills it follows</legend>
          {options.skills.map((s) => (
            <label key={s.id} className="check">
              <input type="checkbox" name="skill" value={s.id} defaultChecked={agent?.skill_ids.includes(s.id)} />
              <span className="mono">{s.name}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {agent ? (
        <>
          <fieldset className="field">
            <legend>Standups</legend>
            <label className="check">
              <input type="checkbox" name="daily" defaultChecked={agent.standup_daily} /> Every morning
            </label>
            <label className="check">
              <input type="checkbox" name="weekly" defaultChecked={agent.standup_weekly} /> Every Monday, for the week
            </label>
            <label className="check">
              <input type="checkbox" name="monthly" defaultChecked={agent.standup_monthly} /> On the 1st, for the month
            </label>
          </fieldset>
          <div className="field two">
            <div>
              <label htmlFor="ag-hour">Standup time</label>
              <select id="ag-hour" name="hour" defaultValue={agent.standup_hour}>
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {hourLabel(h)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="ag-tz">Time zone</label>
              <input id="ag-tz" name="timezone" type="text" defaultValue={agent.timezone} required />
            </div>
          </div>
          <label className="check field">
            <input type="checkbox" name="paused" defaultChecked={agent.paused} /> Paused: no scheduled tasks or standups
          </label>
        </>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {saved ? (
        <p className="form-ok" role="status">
          Saved.
        </p>
      ) : null}
      <button className="button wide" type="submit" disabled={busy}>
        {agent ? 'Save settings' : 'Create agent'}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------ the list

export function Agents() {
  const [adding, setAdding] = useState(false);
  const list = useJson<AgentList>('/api/agents');
  const navigate = useNavigate();
  return (
    <>
      <header className="page-head">
        <h1>Agents</h1>
        <p>Give an agent a role and recurring tasks, talk to it, and read its standups.</p>
      </header>
      {list.state === 'loading' ? <p className="state">Loading…</p> : null}
      {list.state === 'error' ? (
        <p className="state error" role="alert">
          Could not load agents. {list.message}
        </p>
      ) : null}
      {list.state === 'ready' ? (
        <>
          {list.data.vendors.length === 0 ? (
            <p className="notice inline">
              Agents run on your organization's own model key. An admin connects one under <Link to="/admin/vendors">Admin settings, Vendors</Link>.
            </p>
          ) : null}
          {list.data.agents.length === 0 && !adding ? (
            <div className="empty">
              <h2>No agents yet</h2>
              <p>{LIMIT}</p>
            </div>
          ) : (
            <ul className="agent-grid">
              {list.data.agents.map((a) => (
                <li key={a.id}>
                  <Link to={`/agents/${a.id}`} className="agent-card">
                    <Avatar id={a.avatar} size={64} />
                    <strong>{a.name}</strong>
                    <span className="agent-role">{brief(a.role, 90)}</span>
                    <span className="sub">
                      {a.paused ? 'Paused' : `${a.active_tasks} active ${a.active_tasks === 1 ? 'task' : 'tasks'}`}
                      {a.last_work_at ? ` · last worked ${formatWhen(a.last_work_at)}` : ''}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {list.data.canManage && list.data.vendors.length > 0 ? (
            <section className="section" aria-label="New agent">
              {adding ? (
                <AgentForm options={list.data} onSaved={(id) => navigate(`/agents/${id}`)} />
              ) : (
                <p className="center">
                  <button type="button" className="button" onClick={() => setAdding(true)}>
                    New agent
                  </button>
                </p>
              )}
            </section>
          ) : null}
          {list.data.agents.length > 0 ? <p className="hint center agent-limit">{LIMIT}</p> : null}
        </>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------------ one agent

function Chat({ detail, reload }: { detail: AgentDetail; reload: () => void }) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  // Braces on purpose: newer browsers return a promise from scrollIntoView, and an effect must return nothing or a cleanup.
  useEffect(() => {
    void end.current?.scrollIntoView({ block: 'nearest' });
  }, [detail.chat.length, pending]);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const text = String(new FormData(form).get('text') ?? '').trim();
    if (!text) return;
    setPending(text);
    setError('');
    form.reset();
    try {
      const res = await sendForJson<{ ok: boolean; reply: string }>('POST', `/api/agents/${detail.agent.id}/chat`, { text });
      if (!res.ok) setError(res.reply);
    } catch (err) {
      setError((err as Error).message);
    }
    setPending(null);
    reload();
  }

  return (
    <div className="chat narrow">
      <div className="chat-log" aria-live="polite">
        {detail.chat.length === 0 && !pending ? <p className="hint center">Ask {detail.agent.name} what it is working on, or what it found.</p> : null}
        {detail.chat.map((m) => (
          <div key={m.id} className={m.kind === 'said' ? 'chat-line mine' : 'chat-line'}>
            {m.kind === 'said' ? null : <Avatar id={detail.agent.avatar} size={32} />}
            <div>
              <span className="sub">
                {m.kind === 'said' ? (m.person ?? 'Someone') : detail.agent.name} · {formatWhen(m.created_at)}
              </span>
              <p>{m.body}</p>
            </div>
          </div>
        ))}
        {pending ? (
          <>
            <div className="chat-line mine">
              <div>
                <p>{pending}</p>
              </div>
            </div>
            <div className="chat-line">
              <Avatar id={detail.agent.avatar} size={32} />
              <div>
                <p className="typing" aria-label={`${detail.agent.name} is writing`}>
                  <i />
                  <i />
                  <i />
                </p>
              </div>
            </div>
          </>
        ) : null}
        <div ref={end} />
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {detail.canTalk ? (
        <form className="chat-form" onSubmit={submit}>
          <label htmlFor="chat-text" className="sr-only">
            Message
          </label>
          <input id="chat-text" name="text" type="text" maxLength={4000} placeholder={`Message ${detail.agent.name}`} autoComplete="off" disabled={pending !== null} />
          <button className="button" type="submit" disabled={pending !== null}>
            Send
          </button>
        </form>
      ) : (
        <p className="hint center">Your role can read this conversation but not add to it.</p>
      )}
    </div>
  );
}

function Tasks({ detail, reload }: { detail: AgentDetail; reload: () => void }) {
  const [error, setError] = useState('');
  const act = async (work: () => Promise<unknown>) => {
    setError('');
    try {
      await work();
    } catch (err) {
      setError((err as Error).message);
    }
    reload();
  };
  // While something is running, look again every few seconds so the result appears by itself.
  const running = detail.tasks.some((t) => t.running);
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(reload, 3000);
    return () => window.clearInterval(id);
  }, [running, reload]);

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    await act(async () => {
      await postJson(`/api/agents/${detail.agent.id}/tasks`, { title: f.get('title'), instructions: f.get('instructions'), cadence: f.get('cadence') });
      form.reset();
    });
  }

  return (
    <>
      {detail.tasks.length === 0 ? (
        <div className="empty">
          <h2>No tasks yet</h2>
          <p>A task starts within a minute of being added, then repeats on its cadence.</p>
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Task</th>
              <th scope="col">Repeats</th>
              <th scope="col">Next run</th>
              <th scope="col">Latest result</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {detail.tasks.map((t) => (
              <tr key={t.id}>
                <td>
                  <strong>{t.title}</strong>
                  {t.instructions ? <span className="sub">{brief(t.instructions, 120)}</span> : null}
                </td>
                <td className="nowrap">{CADENCE[t.cadence]}</td>
                <td className="nowrap">{t.running ? 'Working now…' : t.status === 'paused' ? 'Paused' : t.status === 'done' ? 'Done' : t.next_run_at ? formatWhen(t.next_run_at) : ''}</td>
                <td>
                  {t.last_result && brief(t.last_result, 90) === t.last_result.trim() ? (
                    <span className="latest">{t.last_result}</span>
                  ) : t.last_result ? (
                    <details>
                      <summary>{brief(t.last_result, 90)}</summary>
                      <p className="result-body">{t.last_result}</p>
                    </details>
                  ) : (
                    <span className="muted">Not run yet</span>
                  )}
                </td>
                <td>
                  <div className="row-actions">
                    {detail.canTalk && t.status !== 'done' ? (
                      <button type="button" className="button secondary small" disabled={t.running} onClick={() => void act(() => postJson(`/api/agent-tasks/${t.id}/run`, {}))}>
                        Run now
                      </button>
                    ) : null}
                    {detail.canManage && t.status !== 'done' ? (
                      <button type="button" className="button secondary small" onClick={() => void act(() => patchJson(`/api/agent-tasks/${t.id}`, { status: t.status === 'paused' ? 'active' : 'paused' }))}>
                        {t.status === 'paused' ? 'Resume' : 'Pause'}
                      </button>
                    ) : null}
                    {detail.canManage ? (
                      <button type="button" className="button secondary small" onClick={() => void act(() => deleteJson(`/api/agent-tasks/${t.id}`))}>
                        Remove
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {error ? (
        <p className="form-error narrow" role="alert">
          {error}
        </p>
      ) : null}
      {detail.canManage ? (
        <section className="section" aria-labelledby="task-h">
          <h2 id="task-h">Give {detail.agent.name} a task</h2>
          <form className="form narrow" onSubmit={add}>
            <div className="field">
              <label htmlFor="task-title">Task</label>
              <input id="task-title" name="title" type="text" maxLength={120} autoComplete="off" required />
            </div>
            <div className="field">
              <label htmlFor="task-inst">Instructions</label>
              <textarea id="task-inst" name="instructions" rows={3} maxLength={8000} aria-describedby="task-inst-hint" />
              <p id="task-inst-hint" className="hint">
                Paste anything the agent needs to know. It cannot look things up or open files.
              </p>
            </div>
            <div className="field">
              <label htmlFor="task-cadence">Repeats</label>
              <select id="task-cadence" name="cadence" defaultValue="daily">
                {(Object.keys(CADENCE) as Task['cadence'][]).map((c) => (
                  <option key={c} value={c}>
                    {CADENCE[c]}
                  </option>
                ))}
              </select>
            </div>
            <button className="button wide" type="submit">
              Add task
            </button>
          </form>
        </section>
      ) : null}
    </>
  );
}

function Standups({ detail, reload }: { detail: AgentDetail; reload: () => void }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const ask = async (period: string) => {
    setBusy(period);
    setError('');
    try {
      await postJson(`/api/agents/${detail.agent.id}/standup`, { period });
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy('');
    reload();
  };
  const a = detail.agent;
  const schedule = [a.standup_daily ? 'every morning' : '', a.standup_weekly ? 'Mondays' : '', a.standup_monthly ? 'the 1st of the month' : ''].filter(Boolean);
  return (
    <div className="narrow">
      <p className="section-lead">
        {schedule.length ? `Written at ${hourLabel(a.standup_hour)} ${schedule.join(', ')}, when there is work to report.` : 'Scheduled standups are off.'} Change this in Settings.
      </p>
      {detail.canTalk ? (
        <p className="center standup-now">
          {(['daily', 'weekly', 'monthly'] as const).map((p) => (
            <button key={p} type="button" className="button secondary small" disabled={busy !== ''} onClick={() => void ask(p)}>
              {busy === p ? 'Writing…' : `${p[0]!.toUpperCase()}${p.slice(1)} standup now`}
            </button>
          ))}
        </p>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {detail.standups.length === 0 ? (
        <p className="hint center">No standups yet.</p>
      ) : (
        <ul className="standups">
          {[...detail.standups].reverse().map((s) => (
            <li key={s.id}>
              <header>
                <Avatar id={a.avatar} size={28} />
                <strong>{s.period ? `${s.period[0]!.toUpperCase()}${s.period.slice(1)} standup` : 'Standup'}</strong>
                <span className="sub">{formatWhen(s.created_at)}</span>
              </header>
              <p>{s.body}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const TABS = ['Chat', 'Tasks', 'Standups', 'Settings'] as const;

export function AgentPage() {
  const { id } = useParams();
  const [n, setN] = useState(0);
  const [tab, setTab] = useState<(typeof TABS)[number]>('Tasks');
  const reload = useRef(() => setN((v) => v + 1)).current;
  const detail = useJson<AgentDetail>(`/api/agents/${id}?r=${n}`, [404]);
  const options = useJson<AgentList>('/api/agents');
  const navigate = useNavigate();
  // Keep showing the last good answer while a refresh is on its way, so the page does not blink.
  const last = useRef<AgentDetail | null>(null);
  if (detail.state === 'ready' && 'agent' in detail.data) last.current = detail.data;
  const d = last.current;

  if (detail.state === 'error') {
    return (
      <p className="state error" role="alert">
        Could not load this agent. {detail.message}
      </p>
    );
  }
  if (detail.state === 'ready' && !('agent' in detail.data)) {
    return (
      <div className="empty">
        <h2>Agent not found</h2>
        <p>
          <Link to="/agents">Back to agents</Link>
        </p>
      </div>
    );
  }
  if (!d) return <p className="state">Loading…</p>;
  const a = d.agent;

  async function remove() {
    if (!window.confirm(`Delete ${a.name}? Its tasks, conversation and standups are deleted too.`)) return;
    await deleteJson(`/api/agents/${a.id}`);
    navigate('/agents');
  }

  return (
    <>
      <header className="page-head agent-head">
        <Avatar id={a.avatar} size={88} />
        <h1>{a.name}</h1>
        <p>{brief(a.role, 160)}</p>
        <p className="sub">
          {a.paused ? 'Paused · ' : ''}
          {a.model} · <Link to="/agents">All agents</Link>
        </p>
      </header>
      <div className="tabs" role="tablist" aria-label="Agent sections">
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" id={`atab-${t}`} aria-selected={tab === t} aria-controls="agent-panel" onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      <section id="agent-panel" role="tabpanel" aria-labelledby={`atab-${tab}`} className="tabpanel">
        {tab === 'Chat' ? <Chat detail={d} reload={reload} /> : null}
        {tab === 'Tasks' ? <Tasks detail={d} reload={reload} /> : null}
        {tab === 'Standups' ? <Standups detail={d} reload={reload} /> : null}
        {tab === 'Settings' ? (
          d.canManage && options.state === 'ready' ? (
            <>
              <AgentForm key={a.id} options={options.data} agent={a} onSaved={reload} />
              <p className="center agent-delete">
                <button type="button" className="button secondary small" onClick={() => void remove()}>
                  Delete this agent
                </button>
              </p>
            </>
          ) : (
            <p className="hint center">{d.canManage ? 'Loading…' : 'Only an admin or maintainer can change an agent.'}</p>
          )
        ) : null}
      </section>
      <p className="hint center agent-limit">{LIMIT}</p>
    </>
  );
}
