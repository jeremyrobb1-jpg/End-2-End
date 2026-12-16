import { type FormEvent, useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import { AccessPanel, notAllowedText } from './Access';
import { Tests } from './Tests';
import {
  type CatalogConnection,
  type DeployState,
  type FileView,
  type Member,
  type SkillDetail,
  type Team,
  type VendorList,
  type VersionDiff,
  type VersionStatus,
  STATUS_LABEL,
  VENDOR_LABEL,
  formatBytes,
  formatWhen,
  patchJson,
  postJson,
  putJson,
  useJson,
} from './api';

type Tab = 'instructions' | 'files' | 'changes' | 'versions' | 'tests' | 'access' | 'settings';
type Version = SkillDetail['versions'][number];

const FRONT_MATTER = /^﻿?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

function versionState(v: Version, published: number | null): { label: string; tone: string } {
  if (v.number === published) return { label: 'Published', tone: 'pass' };
  const map: Record<VersionStatus, { label: string; tone: string }> = {
    pending: { label: 'Awaiting review', tone: 'waiting' },
    approved: { label: 'Approved earlier', tone: 'muted' },
    rejected: { label: 'Rejected', tone: 'fail' },
    superseded: { label: 'Superseded', tone: 'muted' },
  };
  return map[v.status];
}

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

function VersionPicker({ id, label, detail, value, onChange, allowNothing }: {
  id: string;
  label: string;
  detail: SkillDetail;
  value: number;
  onChange: (n: number) => void;
  allowNothing?: boolean;
}) {
  const published = detail.skill.published_version;
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(Number(e.currentTarget.value))}>
        {allowNothing ? <option value={0}>Nothing (show every file)</option> : null}
        {detail.versions.map((v) => (
          <option key={v.number} value={v.number}>
            Version {v.number} ({versionState(v, published).label.toLowerCase()})
          </option>
        ))}
      </select>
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

  return (
    <>
      <p className="toolbar">
        <VersionPicker id="version-pick" label="Showing" detail={detail} value={detail.shownVersion} onChange={onVersion} />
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

// -------------------------------------------------------------- changes

const CHANGE_LABEL = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

function DiffView({ diff }: { diff: VersionDiff }) {
  if (diff.files.length === 0) {
    return (
      <div className="empty">
        <h2>No differences</h2>
        <p>These two versions hold exactly the same files.</p>
      </div>
    );
  }
  const count = (c: string) => diff.files.filter((f) => f.change === c).length;
  return (
    <>
      <p className="diff-summary">
        {count('changed')} changed, {count('added')} added, {count('removed')} removed, {diff.unchanged} unchanged
      </p>
      {diff.files.map((f) => (
        <section key={f.path} className="diff-file" aria-label={`${CHANGE_LABEL[f.change]}: ${f.path}`}>
          <h3>
            <span className={`change ${f.change}`}>{CHANGE_LABEL[f.change]}</span>
            <span className="mono">{f.path}</span>
          </h3>
          {f.note ? (
            <p className="diff-note">{f.note}</p>
          ) : f.hunks.length === 0 ? (
            <p className="diff-note">The file is empty.</p>
          ) : (
            <div className="diff-body" tabIndex={0}>
              {f.hunks.map((h, i) => (
                <div key={i} className="hunk">
                  {f.change === 'changed' ? <div className="hunk-head">Around line {h.newStart}</div> : null}
                  {h.lines
                    .filter((l) => !l.startsWith('\\'))
                    .map((l, j) => (
                      <div key={j} className={`line ${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}`}>
                        <span className="sign" aria-hidden="true">
                          {l[0] === ' ' ? '' : l[0]}
                        </span>
                        <span className="sr-only">{l[0] === '+' ? 'Added: ' : l[0] === '-' ? 'Removed: ' : ''}</span>
                        {l.slice(1) || ' '}
                      </div>
                    ))}
                </div>
              ))}
            </div>
          )}
        </section>
      ))}
    </>
  );
}

function ReviewPanel({ detail, version, onDone }: { detail: SkillDetail; version: Version; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const own = version.author_user_id === detail.me;
  const blockedOwn = own && detail.requireSecondApprover;

  async function decide(action: 'approve' | 'reject') {
    if (action === 'reject' && !note.trim()) {
      setError('Say why you are rejecting this version.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await postJson(`/api/skills/${detail.skill.id}/versions/${version.number}/${action}`, { note });
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  if (!detail.canReview) {
    return (
      <p className="notice inline" role="note">
        Version {version.number} is awaiting review by an admin or maintainer.
      </p>
    );
  }
  return (
    <div className="review">
      <h2>Review version {version.number}</h2>
      <p className="muted">
        Proposed by {version.author ?? 'someone no longer here'} on {formatWhen(version.created_at)}. Approving makes it the published version.
      </p>
      {blockedOwn ? (
        <p className="notice inline" role="note">
          You proposed this version, so someone else with the admin or maintainer role must approve it. You can still reject it.
        </p>
      ) : null}
      <div className="field">
        <label htmlFor="review-note">Note</label>
        <textarea id="review-note" rows={3} value={note} onChange={(e) => setNote(e.currentTarget.value)} aria-describedby="review-note-hint" />
        <p id="review-note-hint" className="hint">
          Optional when approving. Required when rejecting.
        </p>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="actions">
        <button type="button" className="button secondary" disabled={busy} onClick={() => void decide('reject')}>
          Reject
        </button>
        <button type="button" className="button" disabled={busy || blockedOwn} onClick={() => void decide('approve')}>
          Approve and publish
        </button>
      </p>
    </div>
  );
}

function Changes({ detail, from, to, onPick, onDone }: {
  detail: SkillDetail;
  from: number;
  to: number;
  onPick: (from: number, to: number) => void;
  onDone: () => void;
}) {
  const diff = useJson<VersionDiff>(`/api/skills/${detail.skill.id}/diff?from=${from}&to=${to}`);
  const target = detail.versions.find((v) => v.number === to);
  return (
    <>
      <p className="toolbar">
        <VersionPicker id="diff-from" label="From" detail={detail} value={from} onChange={(n) => onPick(n, to)} allowNothing />
        <VersionPicker id="diff-to" label="To" detail={detail} value={to} onChange={(n) => onPick(from, n)} />
      </p>
      {target?.status === 'pending' ? <ReviewPanel key={to} detail={detail} version={target} onDone={onDone} /> : null}
      {target && target.status === 'rejected' ? (
        <p className="notice inline" role="note">
          Version {to} was rejected by {target.reviewer ?? 'a reviewer'}: {target.review_note}
        </p>
      ) : null}
      {diff.state === 'loading' ? (
        <p className="state">Comparing…</p>
      ) : diff.state === 'error' ? (
        <p className="state error" role="alert">
          Could not compare these versions. {diff.message}
        </p>
      ) : (
        <DiffView diff={diff.data} />
      )}
    </>
  );
}

// ------------------------------------------------------------- versions

function Versions({ detail, onCompare, onDone }: { detail: SkillDetail; onCompare: (from: number, to: number) => void; onDone: () => void }) {
  const published = detail.skill.published_version;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function rollBack(n: number) {
    setBusy(true);
    setError('');
    try {
      await postJson(`/api/skills/${detail.skill.id}/versions/${n}/rollback`, {});
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Version</th>
            <th scope="col">State</th>
            <th scope="col">Proposed</th>
            <th scope="col">Review</th>
            <th scope="col">Files</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {detail.versions.map((v) => {
            const state = versionState(v, published);
            const previous = detail.versions.find((o) => o.number < v.number && o.status === 'approved')?.number ?? 0;
            return (
              <tr key={v.number}>
                <td>{v.number}</td>
                <td className={`nowrap ${state.tone}`}>{state.label}</td>
                <td>
                  {v.message}
                  <span className="sub">
                    {v.author ?? 'Unknown'}, {formatWhen(v.created_at)}
                  </span>
                  {v.warnings > 0 ? (
                    <span className="warn-line">{v.warnings === 1 ? '1 possible secret' : `${v.warnings} possible secrets`} accepted at import.</span>
                  ) : null}
                </td>
                <td>
                  {v.reviewer ? (
                    <>
                      {v.status === 'rejected' ? 'Rejected' : 'Approved'} by {v.reviewer}
                      <span className="sub">{v.reviewed_at ? formatWhen(v.reviewed_at) : ''}</span>
                      {v.review_note ? <span className="sub">“{v.review_note}”</span> : null}
                    </>
                  ) : v.status === 'pending' ? (
                    <span className="muted">Not reviewed yet</span>
                  ) : v.status === 'superseded' ? (
                    <span className="muted">Overtaken by a newer version</span>
                  ) : (
                    <span className="muted">Imported before review existed</span>
                  )}
                </td>
                <td className="nowrap">
                  {v.file_count}, {formatBytes(Number(v.total_bytes))}
                </td>
                <td>
                  <span className="row-actions">
                    <button type="button" className="link" onClick={() => onCompare(v.status === 'pending' ? (published ?? 0) : previous, v.number)}>
                      {v.status === 'pending' ? 'Review' : 'See changes'}
                    </button>
                    {v.status === 'approved' && v.number !== published && detail.canPropose ? (
                      <button type="button" className="link" disabled={busy} onClick={() => void rollBack(v.number)}>
                        Roll back to this
                      </button>
                    ) : null}
                    {detail.canReview ? (
                      <a href={`/api/skills/${detail.skill.id}/export?version=${v.number}`} download aria-label={`Export a copy of version ${v.number} as .zip`}>
                        Copy (.zip)
                      </a>
                    ) : null}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="hint center">Rolling back creates a new version with the old files. It goes through review like any other change.</p>
      {detail.skill.published_version ? (
        <p className="section-lead live-link">
          <a href={`/api/skills/${detail.skill.id}/export?format=live`} download>
            Download the live link (.skill)
          </a>
          . Install it once in Claude or ChatGPT in place of the skill itself. It holds no instructions: each time, the assistant fetches the current
          published version from end2end through the connector, so an update here reaches everyone without a new upload.
        </p>
      ) : null}
      {detail.canReview ? (
        <p className="hint center">
          A copy does not update when the skill changes, so only admins and maintainers can take one, for backups and audits.
        </p>
      ) : null}
      <p className="center export-line">
        <a href={`/api/skills/${detail.skill.id}/trail`} download>
          Download the review trail as CSV
        </a>
      </p>
    </>
  );
}

// ----------------------------------------------------------- deployments

const DEPLOY_STATE: Record<DeployState, { label: string; tone: string }> = {
  in_sync: { label: 'In sync', tone: 'pass' },
  drifted: { label: 'Changed at the vendor', tone: 'fail' },
  missing: { label: 'Deleted at the vendor', tone: 'fail' },
  error: { label: 'Last deploy failed', tone: 'fail' },
};

function Deployments({ detail, onDone }: { detail: SkillDetail; onDone: () => void }) {
  const vendors = useJson<VendorList>('/api/vendors');
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const published = detail.skill.published_version;
  if (vendors.state !== 'ready' || !vendors.data.available) return null;
  const accounts = vendors.data.accounts;

  async function deploy(vendor: string, label: string) {
    setBusy(vendor);
    setNote(null);
    try {
      await postJson(`/api/skills/${detail.skill.id}/deploy`, { vendor });
      setNote({ ok: true, text: `Version ${published} is now deployed to ${label}.` });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy('');
      onDone();
    }
  }

  return (
    <section className="section" aria-labelledby="deploy-h">
      <h2 id="deploy-h">Deployed to vendors</h2>
      {accounts.length === 0 ? (
        <p className="hint center">
          No vendor account is connected. An admin can connect one on the <Link to="/admin/vendors">Vendors page</Link>.
        </p>
      ) : (
        <>
          {note ? (
            <p className={`${note.ok ? 'form-ok' : 'form-error'} narrow`} role={note.ok ? 'status' : 'alert'}>
              {note.text}
            </p>
          ) : null}
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Vendor</th>
                <th scope="col">State</th>
                <th scope="col">Deployed</th>
                <th scope="col">Last checked</th>
                {detail.canReview ? <th scope="col">Action</th> : null}
              </tr>
            </thead>
            <tbody>
              {accounts.map((a) => {
                const d = detail.deployments.find((x) => x.vendor === a.vendor);
                const behind = d && d.state === 'in_sync' && d.deployed_version !== published;
                const state = !d ? { label: 'Not deployed', tone: 'muted' } : behind ? { label: 'Behind the published version', tone: 'waiting' } : DEPLOY_STATE[d.state];
                return (
                  <tr key={a.vendor}>
                    <td>{VENDOR_LABEL[a.vendor]}</td>
                    <td className={state.tone}>
                      {state.label}
                      {d?.detail ? <span className="sub">{d.detail}</span> : null}
                    </td>
                    <td>
                      {d ? (
                        <>
                          Version {d.deployed_version}
                          <span className="sub">{formatWhen(d.deployed_at)}</span>
                        </>
                      ) : (
                        <span className="muted">Nothing</span>
                      )}
                    </td>
                    <td className="muted nowrap">{d ? formatWhen(d.checked_at) : ''}</td>
                    {detail.canReview ? (
                      <td>
                        {published ? (
                          <button type="button" className="link" disabled={busy !== ''} onClick={() => void deploy(a.vendor, VENDOR_LABEL[a.vendor])}>
                            {busy === a.vendor
                              ? 'Deploying…'
                              : !d
                                ? `Deploy version ${published}`
                                : d.state === 'in_sync' && !behind
                                  ? 'Deploy again'
                                  : d.state === 'drifted' || d.state === 'missing'
                                    ? `Restore version ${published}`
                                    : `Deploy version ${published}`}
                          </button>
                        ) : (
                          <span className="muted">Approve a version first</span>
                        )}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="hint center">Only the published version is ever deployed. This reaches the vendor's API skill library, not the chat apps.</p>
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------- settings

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
        <label htmlFor="s-team">Group</label>
        <select id="s-team" name="team" defaultValue={detail.skill.team_id ?? ''} key={teams.state}>
          <option value="">No group</option>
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

function NeededConnections({ detail, onSaved }: { detail: SkillDetail; onSaved: () => void }) {
  const catalog = useJson<{ connections: CatalogConnection[] }>('/api/catalog/connections');
  const [picked, setPicked] = useState<string[]>(detail.connections.map((c) => c.id));
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function save() {
    setMessage(null);
    try {
      await putJson(`/api/skills/${detail.skill.id}/connections`, { connectionIds: picked });
      setMessage({ ok: true, text: 'Saved.' });
      onSaved();
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    }
  }

  if (catalog.state !== 'ready') return <p className="state">Loading…</p>;
  if (catalog.data.connections.length === 0) {
    return (
      <p className="hint center">
        No connections are described yet. Add them on the <Link to="/admin/assistants">Assistants page</Link>, then choose which ones this skill needs.
      </p>
    );
  }
  return (
    <div className="form settings">
      <fieldset className="field checks">
        <legend>This skill needs</legend>
        {catalog.data.connections.map((c) => (
          <label key={c.id} className="check small">
            <input
              type="checkbox"
              checked={picked.includes(c.id)}
              onChange={(e) => setPicked(e.currentTarget.checked ? [...picked, c.id] : picked.filter((id) => id !== c.id))}
            />
            <span>{c.name}</span>
          </label>
        ))}
      </fieldset>
      {message ? (
        <p className={message.ok ? 'form-ok' : 'form-error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
      <button type="button" className="button wide" onClick={() => void save()}>
        Save connections
      </button>
    </div>
  );
}

// ----------------------------------------------------------------- page

export function SkillPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const [version, setVersion] = useState<number | null>(null);
  const [refresh, setRefresh] = useState(0);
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
  const published = s.published_version;
  const publishedRow = detail.versions.find((v) => v.number === published);
  const pending = detail.versions.filter((v) => v.status === 'pending');
  const newestPending = pending[0];

  const tabs: { key: Tab; label: string }[] = [
    { key: 'instructions', label: 'Instructions' },
    { key: 'files', label: `Files (${detail.files.length})` },
    { key: 'changes', label: pending.length > 0 ? `Changes (${pending.length} to review)` : 'Changes' },
    { key: 'versions', label: `Versions (${detail.versions.length})` },
    { key: 'tests', label: 'Tests' },
    { key: 'access', label: 'Access' },
    ...(detail.canEdit ? [{ key: 'settings' as Tab, label: 'Settings' }] : []),
  ];
  const wantedTab = params.get('tab') as Tab | null;
  const tab: Tab = tabs.some((t) => t.key === wantedTab) ? wantedTab! : 'instructions';

  // What the Changes tab compares: the address if it names versions, else the newest proposal
  // against what is published, else the published version against the approved one before it.
  const numbers = new Set(detail.versions.map((v) => v.number));
  const defaultTo = newestPending?.number ?? published ?? detail.versions[0]!.number;
  const to = numbers.has(Number(params.get('to'))) ? Number(params.get('to')) : defaultTo;
  const beforeTo = detail.versions.find((v) => v.number < to && v.status === 'approved')?.number ?? 0;
  const defaultFrom = newestPending && to === newestPending.number ? (published ?? 0) : beforeTo;
  const fromParam = params.get('from');
  const from = fromParam !== null && (fromParam === '0' || numbers.has(Number(fromParam))) ? Number(fromParam) : defaultFrom;

  const go = (next: Tab, extra: Record<string, string> = {}) => setParams({ tab: next, ...extra });
  const reload = () => setRefresh((n) => n + 1);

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
            <dt>Group</dt>
            <dd>{s.team ?? 'No group'}</dd>
          </div>
          <div>
            <dt>Who can run it</dt>
            <dd className={detail.access.run_access === 'restricted' && detail.access.allowed === 0 ? 'fail' : ''}>
              {detail.access.run_access === 'restricted' ? `${detail.access.allowed} of ${detail.access.members} people` : 'Everyone'}
            </dd>
          </div>
          <div>
            <dt>Published</dt>
            <dd>{publishedRow ? `Version ${publishedRow.number}` : 'Nothing yet'}</dd>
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

      {newestPending && tab !== 'changes' ? (
        <p className="notice inline center" role="note">
          Version {newestPending.number} is awaiting review.{' '}
          <button type="button" className="link" onClick={() => go('changes')}>
            {detail.canReview ? 'Review the changes' : 'See the changes'}
          </button>
        </p>
      ) : null}

      <div className="tabs" role="tablist" aria-label="Skill sections">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" id={`tab-${t.key}`} aria-selected={tab === t.key} aria-controls="tabpanel" onClick={() => go(t.key)}>
            {t.label}
          </button>
        ))}
      </div>

      <section id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="tabpanel">
        {!detail.canRead && (tab === 'instructions' || tab === 'files' || tab === 'changes') ? (
          <div className="empty" role="note">
            <h2>You are not allowed to run this skill</h2>
            <p>{notAllowedText(detail.access)}</p>
            <p>You can still see who owns it, its versions, and who can run it.</p>
          </div>
        ) : null}
        {detail.canRead && !detail.canRun && tab === 'instructions' ? (
          <p className="notice inline center" role="note">
            You can read this skill to review it. You are not on the list of people who can run it.
          </p>
        ) : null}
        {tab === 'instructions' && detail.canRead ? (
          <>
            {detail.shownVersion !== published ? (
              <p className="notice inline" role="note">
                Showing version {detail.shownVersion}, which is not the published version.
              </p>
            ) : null}
            {detail.connections.length > 0 ? (
              <section className="needs" aria-labelledby="needs-h">
                <h2 id="needs-h">Connect these before using this skill</h2>
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Connection</th>
                      <th scope="col">Address</th>
                      <th scope="col">Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.connections.map((c) => (
                      <tr key={c.id}>
                        <td>{c.name}</td>
                        <td className="mono">{c.address || <span className="muted">Not given</span>}</td>
                        <td>{c.notes}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            ) : null}
            <SkillMdBody key={detail.shownVersion} detail={detail} />
          </>
        ) : null}
        {tab === 'files' && detail.canRead ? <Files detail={detail} onVersion={setVersion} /> : null}
        {tab === 'access' ? <AccessPanel detail={detail} onSaved={reload} /> : null}
        {tab === 'changes' && detail.canRead ? (
          <Changes
            detail={detail}
            from={from}
            to={to}
            onPick={(f, t) => go('changes', { from: String(f), to: String(t) })}
            onDone={() => {
              setVersion(null);
              reload();
              go('versions');
            }}
          />
        ) : null}
        {tab === 'versions' ? (
          <>
            <Versions detail={detail} onCompare={(f, t) => go('changes', { from: String(f), to: String(t) })} onDone={reload} />
            <Deployments detail={detail} onDone={reload} />
          </>
        ) : null}
        {tab === 'tests' ? <Tests detail={detail} /> : null}
        {tab === 'settings' && detail.canEdit ? (
          <>
            <Settings detail={detail} onSaved={reload} />
            <section className="section" aria-labelledby="conn-h">
              <h2 id="conn-h">Connections</h2>
              <NeededConnections detail={detail} onSaved={reload} />
            </section>
          </>
        ) : null}
      </section>
    </>
  );
}
