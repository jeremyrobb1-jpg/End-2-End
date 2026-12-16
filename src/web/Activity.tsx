import { useState } from 'react';
import { type AuditEvent, type Me, formatWhen, useJson } from './api';
import { RecordPanel } from './Record';

export const ACTION_LABEL: Record<string, string> = {
  'org.created': 'Organization created',
  'org.review_rule_changed': 'Review rule changed',
  'member.added': 'Member added',
  'member.role_changed': 'Member role changed',
  'member.removed': 'Member removed',
  'team.created': 'Group created',
  'team.changed': 'Group changed',
  'team.deleted': 'Group deleted',
  'auth.setup_completed': 'Admin account created',
  'auth.signed_in': 'Signed in',
  'auth.password_changed': 'Password changed',
  'skill.imported': 'Skill imported',
  'skill.version_created': 'New version imported',
  'skill.exported': 'Skill exported',
  'skill.updated': 'Skill settings changed',
  'skill.connections_changed': 'Skill connections changed',
  'skill.access_changed': 'Who can run a skill changed',
  'skill.run_refused': 'Refused: not allowed to run this skill',
  'skill.ran_without_access': 'A run was reported by someone not allowed to run the skill',
  'skill.read': 'Skill read',
  'skill.file_read': 'File read',
  'version.proposed': 'Change proposed',
  'version.approved': 'Version approved and published',
  'version.rejected': 'Version rejected',
  'version.rollback_proposed': 'Rollback proposed',
  'assistant.connected': 'Assistant connected',
  'assistant.disconnected': 'Assistant disconnected',
  'job.settings_changed': 'A job was changed from the website',
  'job.check_flagged': 'Health check flagged a job',
  'job.check_cleared': 'Health check: the job is healthy again',
  'record.sealed': 'Seal of the record taken',
  'record.exported': 'Evidence pack downloaded',
  'record.mismatch_reported': 'A runner machine reported the record does not match its seal',
  'connection.created': 'Connection added',
  'connection.changed': 'Connection changed',
  'connection.deleted': 'Connection deleted',
  'audit.exported': 'Audit report exported',
  'skill.synced': 'Skill synced to a computer',
  'agent.created': 'Agent created',
  'agent.updated': 'Agent settings changed',
  'agent.deleted': 'Agent deleted',
  'agent.task_added': 'Task given to an agent',
  'agent.task_ran': 'Agent finished a task',
  'agent.task_failed': 'Agent task failed',
  'job.run_succeeded': 'Job run',
  'job.run_failed': 'Job run failed',
  'vendor.connected': 'Vendor connected',
  'vendor.disconnected': 'Vendor disconnected',
  'vendor.settings_changed': 'Vendor settings changed',
  'vendor.keyless_saved': 'Keyless sign-in set up',
  'vendor.keyless_removed': 'Keyless sign-in removed',
  'vendor.new_model': 'New model noticed',
  'skill.deployed': 'Skill deployed',
  'skill.deploy_failed': 'Deploy failed',
  'skill.drift_detected': 'Drift detected at a vendor',
  'test.created': 'Test added',
  'test.changed': 'Test changed',
  'test.deleted': 'Test deleted',
  'test.run_started': 'Tests started',
  'test.golden_accepted': 'Golden answer accepted',
};

const SOURCE_LABEL: Record<string, string> = {
  web: 'Web app',
  mcp: 'Assistant',
  api: 'API',
  system: 'System',
  runner: 'Local runner',
};

function describeDetail(e: AuditEvent): string {
  return Object.entries(e.detail)
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${String(v)}`)
    .join(', ');
}

export function Activity({ me }: { me: Me }) {
  const [q, setQ] = useState('');
  const [source, setSource] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  if (source) params.set('source', source);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  const query = params.toString();
  const events = useJson<{ events: AuditEvent[] }>(`/api/activity?limit=200${query ? `&${query}` : ''}`);
  const filtered = query !== '';

  return (
    <>
      <header className="page-head">
        <h1>Activity</h1>
        <p>The record of every change, and of everything assistants read. Entries cannot be edited or deleted, and each one is locked to the one before it.</p>
      </header>

      <RecordPanel me={me} />

      <div className="toolbar" role="search">
        <label htmlFor="a-q">Search</label>
        <input id="a-q" type="search" value={q} onChange={(e) => setQ(e.currentTarget.value)} placeholder="Person, skill or action" />
        <label htmlFor="a-source">Through</label>
        <select id="a-source" value={source} onChange={(e) => setSource(e.currentTarget.value)}>
          <option value="">All</option>
          <option value="web">Web app</option>
          <option value="mcp">Assistant</option>
          <option value="runner">Local runner</option>
          <option value="system">System</option>
        </select>
        <label htmlFor="a-from">From</label>
        <input id="a-from" className="date" type="date" value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
        <label htmlFor="a-to">To</label>
        <input id="a-to" className="date" type="date" value={to} onChange={(e) => setTo(e.currentTarget.value)} />
      </div>
      {me.role === 'admin' ? (
        <p className="center export-line">
          <a href={`/api/activity/export${query ? `?${query}` : ''}`} download>
            Export {filtered ? 'these results' : 'the full log'} as CSV
          </a>
        </p>
      ) : null}

      {events.state === 'loading' ? (
        <p className="state">Loading…</p>
      ) : events.state === 'error' ? (
        <p className="state error" role="alert">
          Could not load activity. {events.message}
        </p>
      ) : events.data.events.length === 0 ? (
        <div className="empty">
          <h2>{filtered ? 'Nothing matches' : 'No activity yet'}</h2>
          <p>{filtered ? 'No entries fit that search and those dates.' : 'Changes to skills, people and settings will appear here as they happen.'}</p>
        </div>
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">When</th>
                <th scope="col">What happened</th>
                <th scope="col">Detail</th>
                <th scope="col">Who</th>
                <th scope="col">Through</th>
              </tr>
            </thead>
            <tbody>
              {events.data.events.map((e) => (
                <tr key={e.id}>
                  <td className="muted mono">{e.seq}</td>
                  <td className="muted nowrap">{formatWhen(e.created_at)}</td>
                  <td>{ACTION_LABEL[e.action] ?? <span className="mono">{e.action}</span>}</td>
                  <td className="mono">{describeDetail(e)}</td>
                  <td>{e.actor ?? <span className="muted">System</span>}</td>
                  <td className="nowrap">{SOURCE_LABEL[e.source] ?? e.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {events.data.events.length === 200 ? <p className="hint center">Showing the newest 200 entries. Narrow the dates, or export for the full list.</p> : null}
        </>
      )}
    </>
  );
}
