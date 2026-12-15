import { type ReactNode, useState } from 'react';
import { BrowserRouter, Link, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { Assistants, ConnectApproval } from './Assistants';
import { Setup, SignIn } from './Auth';
import { Library } from './Library';
import { People, Reviews } from './People';
import { SkillPage } from './SkillPage';
import { type AuditEvent, type AuthState, type Health, type Loaded, type Me, type Review, formatWhen, postJson, useJson } from './api';

const ROLE_LABEL: Record<string, string> = {
  admin: 'Admin',
  maintainer: 'Maintainer',
  contributor: 'Contributor',
  viewer: 'Viewer',
};

const ACTION_LABEL: Record<string, string> = {
  'org.created': 'Organization created',
  'member.added': 'Member added',
  'team.created': 'Team created',
  'auth.setup_completed': 'Admin account created',
  'auth.signed_in': 'Signed in',
  'skill.imported': 'Skill imported',
  'skill.version_created': 'New version imported',
  'skill.exported': 'Skill exported',
  'skill.updated': 'Skill settings changed',
  'version.approved': 'Version approved and published',
  'version.rejected': 'Version rejected',
  'version.rollback_proposed': 'Rollback proposed',
  'member.role_changed': 'Member role changed',
  'member.removed': 'Member removed',
  'org.review_rule_changed': 'Review rule changed',
  'version.proposed': 'Change proposed',
  'skill.read': 'Skill read',
  'skill.file_read': 'File read',
  'assistant.connected': 'Assistant connected',
  'assistant.disconnected': 'Assistant disconnected',
};

const SOURCE_LABEL: Record<string, string> = {
  web: 'Web app',
  mcp: 'Assistant (MCP)',
  api: 'API',
  system: 'System',
};

function Gate<T>({ result, children }: { result: Loaded<T>; children: (data: T) => ReactNode }) {
  if (result.state === 'loading') return <p className="state">Loading…</p>;
  if (result.state === 'error') {
    return (
      <p className="state error" role="alert">
        Could not load this page. {result.message}
      </p>
    );
  }
  return <>{children(result.data)}</>;
}

function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-head">
      <h1>{title}</h1>
      {children ? <p>{children}</p> : null}
    </header>
  );
}

function Activity() {
  const events = useJson<{ events: AuditEvent[] }>('/api/activity');
  return (
    <>
      <PageHead title="Activity">An append-only record of every change. Entries cannot be edited or deleted.</PageHead>
      <Gate result={events}>
        {({ events }) =>
          events.length === 0 ? (
            <div className="empty">
              <h2>No activity yet</h2>
              <p>Changes to skills, people and settings will appear here as they happen.</p>
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">What happened</th>
                  <th scope="col">Detail</th>
                  <th scope="col">Who</th>
                  <th scope="col">Through</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr key={e.id}>
                    <td className="muted">{formatWhen(e.created_at)}</td>
                    <td>{ACTION_LABEL[e.action] ?? <span className="mono">{e.action}</span>}</td>
                    <td className="mono">{describeDetail(e)}</td>
                    <td>{e.actor ?? <span className="muted">System</span>}</td>
                    <td>{SOURCE_LABEL[e.source] ?? e.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      </Gate>
    </>
  );
}

function describeDetail(e: AuditEvent): string {
  const parts = Object.entries(e.detail).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${String(v)}`);
  return parts.length ? parts.join(', ') : '';
}

function Status() {
  const health = useJson<Health>('/healthz', [503]);
  return (
    <>
      <PageHead title="System status">Live checks on the database and on the rules that keep organizations apart.</PageHead>
      <Gate result={health}>
        {(h) => {
          const iso = h.isolation;
          const checks: { name: string; pass: boolean; explain: string }[] = [
            { name: 'Database', pass: h.database === 'up', explain: 'The app can reach its Postgres database.' },
            {
              name: 'Database role',
              pass: iso?.roleIsSafe === true,
              explain: 'The role the app connects as cannot bypass row-level security.',
            },
            {
              name: 'Table protection',
              pass: iso !== undefined && iso.unprotectedTables.length === 0,
              explain:
                iso && iso.unprotectedTables.length > 0
                  ? `Tables missing forced row-level security: ${iso.unprotectedTables.join(', ')}.`
                  : 'Every table has row-level security enabled and forced.',
            },
          ];
          return (
            <>
              <p className="status-line" role="status">
                <span className={h.ok ? 'pass' : 'fail'}>{h.ok ? 'All checks pass' : 'A check is failing'}</span>
              </p>
              <section className="section" aria-label="Checks">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Check</th>
                      <th scope="col">Result</th>
                      <th scope="col">What it means</th>
                    </tr>
                  </thead>
                  <tbody>
                    {checks.map((c) => (
                      <tr key={c.name}>
                        <td>{c.name}</td>
                        <td className={c.pass ? 'pass' : 'fail'}>{c.pass ? 'Pass' : 'Fail'}</td>
                        <td className="muted">{c.explain}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </>
          );
        }}
      </Gate>
    </>
  );
}

function NotFound() {
  return (
    <div className="empty">
      <h2>Page not found</h2>
      <p>
        That address does not match a screen. <Link to="/">Go to the skill library</Link>.
      </p>
    </div>
  );
}

function Frame({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const { pathname, search } = useLocation();
  const inLibrary = pathname === '/' || pathname.startsWith('/skills/');
  // Re-count on every navigation so the number drops as soon as a review is done.
  const reviews = useJson<{ reviews: Review[] }>(`/api/reviews?at=${encodeURIComponent(pathname + search)}`);
  const waiting = reviews.state === 'ready' ? reviews.data.reviews.length : 0;
  async function signOut() {
    await postJson('/api/auth/logout', {}).catch(() => {});
    onSignedOut();
  }
  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="wordmark">
            end2end
          </Link>
          <nav className="nav" aria-label="Main">
            <Link to="/" aria-current={inLibrary ? 'page' : undefined}>
              Library
            </Link>
            <NavLink to="/reviews">
              Reviews
              {waiting > 0 ? <span className="count-badge">{waiting}</span> : null}
            </NavLink>
            <NavLink to="/assistants">Assistants</NavLink>
            <NavLink to="/people">People</NavLink>
            <NavLink to="/activity">Activity</NavLink>
            <NavLink to="/status">Status</NavLink>
          </nav>
          <div className="whoami">
            <div>
              <strong>{me.org.name}</strong>
              {me.user.display_name}, {ROLE_LABEL[me.role] ?? me.role}
            </div>
            <button type="button" className="button secondary small" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="page">
        <Routes>
          <Route path="/" element={<Library />} />
          <Route path="/skills/:id" element={<SkillPage />} />
          <Route path="/reviews" element={<Reviews />} />
          <Route path="/assistants" element={<Assistants />} />
          <Route path="/people" element={<People me={me} />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/status" element={<Status />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}

function SignedIn({ onSignedOut }: { onSignedOut: () => void }) {
  const me = useJson<Me>('/api/me');
  const approving = useLocation().pathname === '/connect';
  return <Gate result={me}>{(data) => (approving ? <ConnectApproval me={data} /> : <Frame me={data} onSignedOut={onSignedOut} />)}</Gate>;
}

export function App() {
  const [attempt, setAttempt] = useState(0);
  const auth = useJson<AuthState>(`/api/auth/state?r=${attempt}`);
  const recheck = () => setAttempt((n) => n + 1);
  return (
    <BrowserRouter>
      <Gate result={auth}>
        {(state) =>
          state.signedIn ? (
            <SignedIn onSignedOut={recheck} />
          ) : state.setupNeeded ? (
            <Setup onDone={recheck} />
          ) : (
            <SignIn onDone={recheck} />
          )
        }
      </Gate>
    </BrowserRouter>
  );
}
