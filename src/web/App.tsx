import { type ReactNode, useState } from 'react';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Account, FirstPassword, OrgSwitcher } from './Account';
import { Activity } from './Activity';
import { AgentPage, Agents } from './Agents';
import { Assistants, ConnectApproval } from './Assistants';
import { Setup, SignIn } from './Auth';
import { HowItWorks } from './HowItWorks';
import { Privacy, Terms } from './Legal';
import { Library } from './Library';
import { People, Reviews } from './People';
import { HeroOptions, Home } from './Public';
import { Runs } from './Runs';
import { SkillPage } from './SkillPage';
import { Vendors } from './Vendors';
import { type Attention, type AuthState, type Health, type Loaded, type Me, type Review, postJson, useJson } from './api';

const ROLE_LABEL: Record<string, string> = {
  admin: 'Admin',
  maintainer: 'Maintainer',
  contributor: 'Contributor',
  viewer: 'Viewer',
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

/** Assistants, Vendors and Activity live together here, so the main menu stays about the work. */
function Admin({ children }: { children: ReactNode }) {
  return (
    <>
      <nav className="subnav" aria-label="Admin settings">
        <span className="subnav-label">Admin settings</span>
        <NavLink to="/admin/assistants">Assistants</NavLink>
        <NavLink to="/admin/vendors">Vendors</NavLink>
        <NavLink to="/admin/activity">Activity</NavLink>
      </nav>
      {children}
    </>
  );
}

function Frame({ me, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const { pathname, search } = useLocation();
  const inLibrary = pathname === '/' || pathname.startsWith('/skills/');
  // Re-count on every navigation so the number drops as soon as a review is done.
  const reviews = useJson<{ reviews: Review[] }>(`/api/reviews?at=${encodeURIComponent(pathname + search)}`);
  const attention = useJson<Attention>(`/api/attention?at=${encodeURIComponent(pathname + search)}`);
  const waiting =
    (reviews.state === 'ready' ? reviews.data.reviews.length : 0) +
    (attention.state === 'ready' ? attention.data.deployments.length + attention.data.runs.length : 0);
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
            <NavLink to="/agents">Agents</NavLink>
            <NavLink to="/runs">Runs</NavLink>
            <NavLink to="/people">People</NavLink>
            <NavLink to="/admin">Admin settings</NavLink>
          </nav>
          <div className="whoami">
            <div>
              <OrgSwitcher me={me} />
              <Link to="/account" className="who">
                {me.user.display_name}, {ROLE_LABEL[me.role] ?? me.role}
              </Link>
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
          <Route path="/agents" element={<Agents />} />
          <Route path="/agents/:id" element={<AgentPage />} />
          <Route path="/runs" element={<Runs />} />
          <Route path="/admin" element={<Navigate to="/admin/assistants" replace />} />
          <Route path="/admin/assistants" element={<Admin><Assistants me={me} /></Admin>} />
          <Route path="/admin/vendors" element={<Admin><Vendors me={me} /></Admin>} />
          <Route path="/admin/activity" element={<Admin><Activity me={me} /></Admin>} />
          {/* The old addresses still work, for bookmarks and links in older messages. */}
          <Route path="/assistants" element={<Navigate to="/admin/assistants" replace />} />
          <Route path="/vendors" element={<Navigate to="/admin/vendors" replace />} />
          <Route path="/activity" element={<Navigate to={`/admin/activity${search}`} replace />} />
          <Route path="/account" element={<Account me={me} />} />
          <Route path="/people" element={<People me={me} />} />
          <Route path="/status" element={<Status />} />
          {/* Someone who signs in from the homepage lands on the sign-in address; send them to their library. */}
          <Route path="/signin" element={<Navigate to="/" replace />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <footer className="footer">
        <Link to="/how-it-works">See how it works</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/status">System status</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/privacy">Privacy</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/terms">Terms</Link>
      </footer>
    </>
  );
}

function SignedIn({ onSignedOut }: { onSignedOut: () => void }) {
  const me = useJson<Me>('/api/me');
  const approving = useLocation().pathname === '/connect';
  return <Gate result={me}>{(data) => (approving ? <ConnectApproval me={data} /> : <Frame me={data} onSignedOut={onSignedOut} />)}</Gate>;
}

function Main() {
  const [attempt, setAttempt] = useState(0);
  const auth = useJson<AuthState>(`/api/auth/state?r=${attempt}`);
  const recheck = () => setAttempt((n) => n + 1);
  const atFront = useLocation().pathname === '/';
  // The front door shows nothing for the instant it takes to learn whether this visitor is signed in,
  // so a signed-in person never sees the public homepage flash by.
  if (atFront && auth.state === 'loading') return null;
  return (
    <Gate result={auth}>
      {(state) =>
        state.signedIn && state.mustChangePassword ? (
          <FirstPassword onDone={recheck} />
        ) : state.signedIn ? (
          <SignedIn onSignedOut={recheck} />
        ) : state.setupNeeded ? (
          <Setup onDone={recheck} />
        ) : atFront ? (
          <Home />
        ) : (
          <SignIn onDone={recheck} />
        )
      }
    </Gate>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        {/* These pages are public: they need no account and ask the server for nothing. */}
        <Route path="/how-it-works" element={<HowItWorks />} />
        <Route path="/privacy" element={<Privacy />} />
        <Route path="/terms" element={<Terms />} />
        <Route path="/hero-options" element={<HeroOptions />} />
        <Route path="*" element={<Main />} />
      </Routes>
    </BrowserRouter>
  );
}
