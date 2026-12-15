import { type FormEvent, useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import { Link, useParams } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import {
  type FileView,
  type Member,
  type SkillDetail,
  type Team,
  STATUS_LABEL,
  formatBytes,
  formatWhen,
  patchJson,
  useJson,
} from './api';

type Tab = 'instructions' | 'files' | 'versions' | 'settings';

const FRONT_MATTER = /^﻿?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

/** SKILL.md as people should read it: front matter removed, no remote images, links open in a new tab. */
function Instructions({ source }: { source: string }) {
  return (
    <div className="prose">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
          // A skill's images are files in the skill, not web addresses; never fetch them from elsewhere.
          img: ({ alt }) => <span className="muted">[image: {alt || 'no description'}]</span>,
        }}
      >
        {source.replace(FRONT_MATTER, '')}
      </Markdown>
    </div>
  );
}

function FileBody({ skillId, version, path }: { skillId: string; version: number; path: string }) {
  const file = useJson<FileView>(`/api/skills/${skillId}/file?version=${version}&path=${encodeURIComponent(path)}`);
  if (file.state === 'loading') return <p className="state">Loading…</p>;
  if (file.state === 'error') {
    return (
      <p className="state error" role="alert">
        Could not open this file. {file.message}
      </p>
    );
  }
  const f = file.data;
  return (
    <>
      <p className="file-head">
        <span className="mono">{f.path}</span>
        <span className="muted">{formatBytes(f.size)}</span>
      </p>
      {f.binary ? (
        <p className="state">This is a binary file, so there is nothing to show as text. Export the skill to open it.</p>
      ) : (
        <>
          <pre className="code" tabIndex={0}>
            {f.text}
          </pre>
          {f.truncated ? <p className="hint">Only the first 400 KB is shown. Export the skill for the whole file.</p> : null}
        </>
      )}
    </>
  );
}

function Files({ detail, onVersion }: { detail: SkillDetail; onVersion: (n: number) => void }) {
  const paths = detail.files.map((f) => f.path);
  const first = paths.includes('SKILL.md') ? 'SKILL.md' : paths[0];
  const [open, setOpen] = useState(first);
  useEffect(() => {
    if (!open || !paths.includes(open)) setOpen(first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.shownVersion]);
  const latest = detail.versions[0]?.number;

  return (
    <>
      <p className="toolbar">
        <label htmlFor="version-pick">Showing</label>
        <select id="version-pick" value={detail.shownVersion} onChange={(e) => onVersion(Number(e.currentTarget.value))}>
          {detail.versions.map((v) => (
            <option key={v.number} value={v.number}>
              Version {v.number}
              {v.number === latest ? ' (latest)' : ''}
            </option>
          ))}
        </select>
      </p>
      {detail.findings.length > 0 ? (
        <p className="notice inline" role="note">
          This version was imported with {detail.findings.length === 1 ? '1 possible secret' : `${detail.findings.length} possible secrets`}{' '}
          accepted: {detail.findings.map((f) => `${f.path}${f.line ? ` line ${f.line}` : ''}`).join(', ')}.
        </p>
      ) : null}
      <div className="browser">
        <nav className="file-list" aria-label="Files in this version">
          {detail.files.map((f) => {
            const cut = f.path.lastIndexOf('/') + 1;
            return (
              <button key={f.path} type="button" className="file-item" aria-current={f.path === open ? 'true' : undefined} onClick={() => setOpen(f.path)}>
                <span className="mono">
                  <span className="muted">{f.path.slice(0, cut)}</span>
                  {f.path.slice(cut)}
                </span>
              </button>
            );
          })}
        </nav>
        <div className="file-view">
          {open ? <FileBody key={`${detail.shownVersion}:${open}`} skillId={detail.skill.id} version={detail.shownVersion} path={open} /> : null}
        </div>
      </div>
    </>
  );
}

function Versions({ detail }: { detail: SkillDetail }) {
  return (
    <table className="table">
      <thead>
        <tr>
          <th scope="col">Version</th>
          <th scope="col">Imported</th>
          <th scope="col">By</th>
          <th scope="col">Note</th>
          <th scope="col">Files</th>
          <th scope="col">Export</th>
        </tr>
      </thead>
      <tbody>
        {detail.versions.map((v) => (
          <tr key={v.number}>
            <td>{v.number}</td>
            <td className="muted nowrap">{formatWhen(v.created_at)}</td>
            <td>{v.author ?? <span className="muted">Unknown</span>}</td>
            <td>
              {v.message}
              {v.warnings > 0 ? (
                <span className="warn-line">{v.warnings === 1 ? '1 possible secret' : `${v.warnings} possible secrets`} accepted at import.</span>
              ) : null}
            </td>
            <td className="nowrap">
              {v.file_count}, {formatBytes(Number(v.total_bytes))}
            </td>
            <td>
              <span className="export-links">
                <a href={`/api/skills/${detail.skill.id}/export?version=${v.number}`} download aria-label={`Export version ${v.number} as .zip`}>
                  .zip
                </a>
                <a
                  href={`/api/skills/${detail.skill.id}/export?version=${v.number}&format=skill`}
                  download
                  aria-label={`Export version ${v.number} as .skill`}
                >
                  .skill
                </a>
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Settings({ detail, onSaved }: { detail: SkillDetail; onSaved: () => void }) {
  const members = useJson<{ members: Member[] }>('/api/members');
  const teams = useJson<{ teams: Team[] }>('/api/teams');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setMessage(null);
    try {
      await patchJson(`/api/skills/${detail.skill.id}`, {
        status: data.get('status'),
        ownerUserId: data.get('owner') || null,
        teamId: data.get('team') || null,
        tags: String(data.get('tags') ?? '')
          .split(/[\s,]+/)
          .filter(Boolean),
      });
      setMessage({ ok: true, text: 'Saved.' });
      onSaved();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form settings" onSubmit={save}>
      <div className="field">
        <label htmlFor="s-status">Status</label>
        <select id="s-status" name="status" defaultValue={detail.skill.status}>
          <option value="active">Active</option>
          <option value="draft">Draft</option>
          <option value="deprecated">Deprecated</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor="s-owner">Owner</label>
        <select id="s-owner" name="owner" defaultValue={detail.skill.owner_user_id ?? ''} key={members.state}>
          <option value="">No owner</option>
          {members.state === 'ready' ? members.data.members.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>) : null}
        </select>
      </div>
      <div className="field">
        <label htmlFor="s-team">Team</label>
        <select id="s-team" name="team" defaultValue={detail.skill.team_id ?? ''} key={teams.state}>
          <option value="">No team</option>
          {teams.state === 'ready' ? teams.data.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>) : null}
        </select>
      </div>
      <div className="field">
        <label htmlFor="s-tags">Tags</label>
        <input id="s-tags" name="tags" type="text" defaultValue={detail.skill.tags.join(' ')} aria-describedby="s-tags-hint" autoComplete="off" />
        <p id="s-tags-hint" className="hint">
          Separate with spaces. Lowercase letters, numbers and hyphens, up to 12 tags.
        </p>
      </div>
      {message ? (
        <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
      <button className="button wide" type="submit" disabled={busy}>
        {busy ? 'Saving…' : 'Save changes'}
      </button>
    </form>
  );
}

function SkillMdBody({ detail }: { detail: SkillDetail }) {
  const file = useJson<FileView>(`/api/skills/${detail.skill.id}/file?version=${detail.shownVersion}&path=SKILL.md`);
  if (file.state === 'loading') return <p className="state">Loading…</p>;
  if (file.state === 'error' || file.data.text === null) {
    return (
      <p className="state error" role="alert">
        Could not read SKILL.md for this version.
      </p>
    );
  }
  return <Instructions source={file.data.text} />;
}

export function SkillPage() {
  const { id = '' } = useParams();
  const [version, setVersion] = useState<number | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [tab, setTab] = useState<Tab>('instructions');
  const result = useJson<SkillDetail>(`/api/skills/${id}?r=${refresh}${version ? `&version=${version}` : ''}`);
  // Keep the last good page on screen while a new version or a save is loading.
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  useEffect(() => {
    if (result.state === 'ready') setDetail(result.data);
  }, [result]);

  if (!detail) {
    if (result.state === 'error') {
      return (
        <div className="empty">
          <h2>Skill not found</h2>
          <p>
            It may have been removed, or the address is wrong. <Link to="/">Go to the skill library</Link>.
          </p>
        </div>
      );
    }
    return <p className="state">Loading…</p>;
  }

  const s = detail.skill;
  const latest = detail.versions[0];
  const tabs: { key: Tab; label: string }[] = [
    { key: 'instructions', label: 'Instructions' },
    { key: 'files', label: `Files (${detail.files.length})` },
    { key: 'versions', label: `Versions (${detail.versions.length})` },
    ...(detail.canEdit ? [{ key: 'settings' as Tab, label: 'Settings' }] : []),
  ];

  return (
    <>
      <header className="page-head">
        <p className="crumb">
          <Link to="/">Skill library</Link>
        </p>
        <h1 className="mono-title">{s.name}</h1>
        <p>{s.description}</p>
        <dl className="facts">
          <div>
            <dt>Status</dt>
            <dd className={`status ${s.status}`}>{STATUS_LABEL[s.status] ?? s.status}</dd>
          </div>
          <div>
            <dt>Owner</dt>
            <dd>{s.owner ?? 'No owner'}</dd>
          </div>
          <div>
            <dt>Team</dt>
            <dd>{s.team ?? 'No team'}</dd>
          </div>
          <div>
            <dt>Latest</dt>
            <dd>{latest ? `Version ${latest.number}, ${formatWhen(latest.created_at)}` : 'None'}</dd>
          </div>
        </dl>
        {s.tags.length > 0 ? (
          <ul className="tags center" aria-label="Tags">
            {s.tags.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        ) : null}
      </header>

      <div className="tabs" role="tablist" aria-label="Skill sections">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" id={`tab-${t.key}`} aria-selected={tab === t.key} aria-controls="tabpanel" onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      <section id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="tabpanel">
        {tab === 'instructions' ? (
          <>
            {detail.shownVersion !== latest?.number ? (
              <p className="notice inline" role="note">
                Showing version {detail.shownVersion}, not the latest.
              </p>
            ) : null}
            <SkillMdBody key={detail.shownVersion} detail={detail} />
          </>
        ) : null}
        {tab === 'files' ? <Files detail={detail} onVersion={setVersion} /> : null}
        {tab === 'versions' ? <Versions detail={detail} /> : null}
        {tab === 'settings' && detail.canEdit ? <Settings detail={detail} onSaved={() => setRefresh((n) => n + 1)} /> : null}
      </section>
    </>
  );
}
