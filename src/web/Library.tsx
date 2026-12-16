import { brief } from './brief';
import { type DragEvent, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { accessWords } from './Access';
import { type Finding, type ImportOutcome, type Skill, STATUS_LABEL, formatBytes, formatWhen, importArchive, useJson } from './api';
import { type Package, packagesFromDrop, packagesFromPicker } from './upload';

type Result =
  | { kind: 'done'; label: string; outcome: Extract<ImportOutcome, { kind: 'imported' }> }
  | { kind: 'error'; label: string; message: string }
  | { kind: 'secrets'; label: string; skill: string; findings: Finding[]; pkg: Package }
  | { kind: 'note'; label: string; message: string };

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function ResultRow({ result, onDecide }: { result: Result; onDecide: (accept: boolean) => void }) {
  if (result.kind === 'done') {
    const o = result.outcome;
    return (
      <li className="result">
        <span className="pass">{o.changed ? 'Stored' : 'No change'}</span>
        <span>
          <span className="mono">{o.name}</span>{' '}
          {o.changed
            ? `version ${o.version} is stored and awaiting review: ${plural(o.fileCount, 'file')}, ${formatBytes(o.totalBytes)}. `
            : `already matches version ${o.version}. Nothing was stored. `}
          {o.changed ? <Link to={`/skills/${o.skillId}?tab=changes`}>Review the changes</Link> : null}
        </span>
      </li>
    );
  }
  if (result.kind === 'note') {
    return (
      <li className="result">
        <span className="muted">Left out</span>
        <span>{result.message}</span>
      </li>
    );
  }
  if (result.kind === 'error') {
    return (
      <li className="result" role="alert">
        <span className="fail">Not imported</span>
        <span>
          {result.label}: {result.message}
        </span>
      </li>
    );
  }
  return (
    <li className="result result-block" role="alert">
      <p className="result-lead">
        <span className="fail">Held back</span>
        <span>
          <span className="mono">{result.skill}</span>{' '}
          {result.findings.length === 1
            ? 'has 1 line that looks like a secret. Remove it and import again, or continue if it is not a real secret.'
            : `has ${result.findings.length} lines that look like secrets. Remove them and import again, or continue if they are not real secrets.`}
        </span>
      </p>
      <table className="table">
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col">Line</th>
            <th scope="col">Looks like</th>
          </tr>
        </thead>
        <tbody>
          {result.findings.map((f, i) => (
            <tr key={i}>
              <td className="mono">{f.path}</td>
              <td>{f.line ?? ''}</td>
              <td>{f.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="actions">
        <button type="button" className="button secondary" onClick={() => onDecide(false)}>
          Do not import
        </button>
        <button type="button" className="button" onClick={() => onDecide(true)}>
          Import anyway
        </button>
      </p>
    </li>
  );
}

export function Library() {
  const [refresh, setRefresh] = useState(0);
  const skills = useJson<{ skills: Skill[] }>(`/api/skills?r=${refresh}`);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[]>([]);
  const archiveInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [tag, setTag] = useState('');
  const [team, setTeam] = useState('');
  // Keep the last loaded list on screen while it reloads after an import.
  const [all, setAll] = useState<Skill[] | null>(null);
  if (skills.state === 'ready' && skills.data.skills !== all) setAll(skills.data.skills);
  const allTags = useMemo(() => [...new Set((all ?? []).flatMap((s) => s.tags))].sort(), [all]);
  const allTeams = useMemo(() => [...new Set((all ?? []).map((s) => s.team).filter((t): t is string => Boolean(t)))].sort(), [all]);
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (all ?? []).filter((s) => {
      if (status && s.status !== status) return false;
      if (tag && !s.tags.includes(tag)) return false;
      if (team && s.team !== team) return false;
      const hay = `${s.name} ${s.description} ${s.tags.join(' ')} ${s.owner ?? ''} ${s.team ?? ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [all, query, status, tag, team]);

  async function send(pkg: Package, acknowledge: boolean): Promise<Result> {
    try {
      const outcome = await importArchive(pkg.archive, acknowledge);
      if (outcome.kind === 'secrets') return { kind: 'secrets', label: pkg.label, skill: outcome.skill, findings: outcome.findings, pkg };
      return { kind: 'done', label: pkg.label, outcome };
    } catch (err) {
      return { kind: 'error', label: pkg.label, message: (err as Error).message };
    }
  }

  async function run(load: () => Promise<Package[]>) {
    setBusy(true);
    setResults([]);
    try {
      const packages = await load();
      if (packages.length === 0) {
        setResults([{ kind: 'error', label: 'Nothing to import', message: 'Drop a skill folder, a .zip, or a .skill file.' }]);
        return;
      }
      const next: Result[] = [];
      for (const pkg of packages) {
        next.push(await send(pkg, false));
        setResults([...next]);
      }
      const leftOut = packages.flatMap((p) => p.leftOut ?? []);
      if (leftOut.length > 0) {
        const folders = [...new Set(leftOut.map((p) => (p.includes('/') ? `${p.split('/')[0]}/` : p)))];
        next.push({ kind: 'note', label: 'Pack', message: `${plural(leftOut.length, 'file')} in ${folders.slice(0, 3).join(', ')} ${leftOut.length === 1 ? 'is' : 'are'} not part of any skill and ${leftOut.length === 1 ? 'was' : 'were'} not imported.` });
        setResults([...next]);
      }
    } catch (err) {
      setResults([{ kind: 'error', label: 'Import', message: (err as Error).message }]);
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }

  async function decide(index: number, accept: boolean) {
    const target = results[index];
    if (!target || target.kind !== 'secrets') return;
    if (!accept) {
      setResults(results.filter((_, i) => i !== index));
      return;
    }
    setBusy(true);
    const outcome = await send(target.pkg, true);
    setResults((rs) => rs.map((r, i) => (i === index ? outcome : r)));
    setBusy(false);
    setRefresh((n) => n + 1);
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setOver(false);
    if (busy) return;
    const items = e.dataTransfer.items;
    void run(() => packagesFromDrop(items));
  }

  return (
    <>
      <header className="page-head">
        <h1>Skill library</h1>
        <p>Every skill your organization keeps, stored as real files with full history.</p>
      </header>

      <section
        className={`dropzone${over ? ' over' : ''}`}
        aria-label="Import skills"
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <h2>{busy ? 'Importing…' : 'Drop skill folders here'}</h2>
        <p>
          A folder with a SKILL.md at its top, or a .zip or .skill file. Every import is held for review before it becomes the published
          version.
        </p>
        <p className="actions">
          <button type="button" className="button" disabled={busy} onClick={() => folderInput.current?.click()}>
            Choose a folder
          </button>
          <button type="button" className="button secondary" disabled={busy} onClick={() => archiveInput.current?.click()}>
            Choose a .zip or .skill
          </button>
        </p>
        <input
          ref={folderInput}
          type="file"
          hidden
          webkitdirectory=""
          onChange={(e) => {
            const list = e.currentTarget.files;
            if (list) void run(() => packagesFromPicker(list));
            e.currentTarget.value = '';
          }}
        />
        <input
          ref={archiveInput}
          type="file"
          hidden
          multiple
          accept=".zip,.skill"
          onChange={(e) => {
            const list = e.currentTarget.files;
            if (list) void run(() => packagesFromPicker(list));
            e.currentTarget.value = '';
          }}
        />
      </section>

      {results.length > 0 ? (
        <ul className="results" aria-live="polite">
          {results.map((r, i) => (
            <ResultRow key={i} result={r} onDecide={(accept) => void decide(i, accept)} />
          ))}
        </ul>
      ) : null}

      <section className="section" aria-labelledby="skills-h">
        <h2 id="skills-h">Skills</h2>
        {skills.state === 'error' ? (
          <p className="state error" role="alert">
            Could not load skills. {skills.message}
          </p>
        ) : !all ? (
          <p className="state">Loading…</p>
        ) : all.length === 0 ? (
          <div className="empty">
            <h2>No skills yet</h2>
            <p>Import your first skill above and it will be listed here with its version and files.</p>
          </div>
        ) : (
          <>
            <div className="toolbar" role="search">
              <label htmlFor="q">Search</label>
              <input id="q" type="search" value={query} onChange={(e) => setQuery(e.currentTarget.value)} placeholder="Name, description, tag or owner" />
              <label htmlFor="status-f">Status</label>
              <select id="status-f" value={status} onChange={(e) => setStatus(e.currentTarget.value)}>
                <option value="">All</option>
                <option value="active">Active</option>
                <option value="draft">Draft</option>
                <option value="deprecated">Deprecated</option>
              </select>
              <label htmlFor="tag-f">Tag</label>
              <select id="tag-f" value={tag} onChange={(e) => setTag(e.currentTarget.value)}>
                <option value="">All</option>
                {allTags.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              {allTeams.length > 0 ? (
                <>
                  <label htmlFor="team-f">Group</label>
                  <select id="team-f" value={team} onChange={(e) => setTeam(e.currentTarget.value)}>
                    <option value="">All</option>
                    {allTeams.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </>
              ) : null}
              <span className="muted count" aria-live="polite">
                {shown.length === all.length ? plural(all.length, 'skill') : `${shown.length} of ${plural(all.length, 'skill')}`}
              </span>
            </div>
            {shown.length === 0 ? (
              <div className="empty">
                <h2>No skills match</h2>
                <p>Nothing fits that search and those filters. Clear them to see every skill.</p>
                <p className="actions">
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => {
                      setQuery('');
                      setStatus('');
                      setTag('');
                      setTeam('');
                    }}
                  >
                    Clear search and filters
                  </button>
                </p>
              </div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Skill</th>
                    <th scope="col">What it does</th>
                    <th scope="col">Owner</th>
                    <th scope="col">Who can run it</th>
                    <th scope="col">Status</th>
                    <th scope="col">Published</th>
                    <th scope="col">Updated</th>
                    <th scope="col">Install</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((s) => (
                    <tr key={s.id}>
                      <td className="mono nowrap">
                        <Link to={`/skills/${s.id}`}>{s.name}</Link>
                      </td>
                      <td title={s.description}>
                        {brief(s.description)}
                        {s.tags.length > 0 ? (
                          <ul className="tags" aria-label="Tags">
                            {s.tags.map((t) => (
                              <li key={t}>{t}</li>
                            ))}
                          </ul>
                        ) : null}
                        {s.warnings > 0 ? <span className="warn-line">{plural(s.warnings, 'possible secret')} accepted in the published version.</span> : null}
                      </td>
                      <td className="nowrap">
                        {s.owner ?? <span className="muted">No owner</span>}
                        {s.team ? <span className="sub">{s.team}</span> : null}
                      </td>
                      <td>
                        <Link className="quiet-link" to={`/skills/${s.id}?tab=access`}>
                          {accessWords(s.run_access, s.run_teams, s.run_people)}
                        </Link>
                        {s.can_run ? null : <span className="sub fail">Not you</span>}
                      </td>
                      <td className={`nowrap status ${s.status}`}>{STATUS_LABEL[s.status] ?? s.status}</td>
                      <td className="nowrap">
                        {s.published_version ? `Version ${s.published_version}` : <span className="muted">Not yet</span>}
                        {s.pending > 0 ? (
                          <Link className="warn-line" to={`/skills/${s.id}?tab=changes`}>
                            {s.pending} awaiting review
                          </Link>
                        ) : null}
                      </td>
                      <td className="muted nowrap">{formatWhen(s.updated_at)}</td>
                      <td>
                        {s.published_version && s.can_run ? (
                          <a href={`/api/skills/${s.id}/export?format=live`} download aria-label={`Download the live link for ${s.name}`} title="Install once in Claude or ChatGPT. It always runs the current approved version.">
                            Live link
                          </a>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>
    </>
  );
}
