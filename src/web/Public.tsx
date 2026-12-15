// The pages anyone can read without an account: the homepage, the privacy policy and the terms.
// None of them asks the server for anything.
import { type ReactNode, useEffect, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { SITE } from './site';

const REDUCED = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

export function PublicShell({ title, children }: { title: string; children: ReactNode }) {
  useEffect(() => {
    document.title = title;
    window.scrollTo(0, 0);
    return () => {
      document.title = 'end2end';
    };
  }, [title]);
  return (
    <div className="public">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="wordmark">
            end2end
          </Link>
          <nav className="nav" aria-label="Site">
            <Link to="/how-it-works">How it works</Link>
            <NavLink to="/privacy">Privacy</NavLink>
            <NavLink to="/terms">Terms</NavLink>
          </nav>
          <Link to="/signin" className="button secondary small hiw-signin">
            Sign in
          </Link>
        </div>
      </header>
      <main className="page">{children}</main>
      <footer className="footer">
        <Link to="/how-it-works">See how it works</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/privacy">Privacy</Link>
        <span aria-hidden="true"> · </span>
        <Link to="/terms">Terms</Link>
      </footer>
    </div>
  );
}

// ------------------------------------------------------------------ homepage

// One scheduled run, start to finish, in the order it happens.
const RUN = [
  { at: '06:00', text: 'Schedule fires on your always-on machine' },
  { at: '06:00', text: 'Pulls the current approved version of the skill' },
  { at: '06:00', text: 'Reads 26 rows from your database, on your machine' },
  { at: '06:01', text: 'Signs in to Claude with no stored API key' },
  { at: '06:03', text: 'Saves 2026-11 month-end review.pptx to your folder' },
  { at: '06:03', text: 'Tells end2end: names, counts and times only' },
];
const TYPE_MS = 16;
const LINE_PAUSE_MS = 380;
const LOOP_MS = 5000;

/** A scheduled run typed out line by line. It starts again five seconds after it finishes. */
function RunTicker() {
  const total = RUN.reduce((n, l) => n + l.text.length, 0);
  // Progress is one number: how many characters have been typed across all lines.
  const [typed, setTyped] = useState(REDUCED ? total : 0);
  useEffect(() => {
    if (REDUCED) return;
    let timer: number;
    if (typed >= total) {
      timer = window.setTimeout(() => setTyped(0), LOOP_MS);
    } else {
      let before = 0;
      let endOfLine = false;
      for (const l of RUN) {
        before += l.text.length;
        if (typed === before) endOfLine = true;
      }
      timer = window.setTimeout(() => setTyped((n) => n + 1), endOfLine && typed > 0 ? LINE_PAUSE_MS : TYPE_MS);
    }
    return () => window.clearTimeout(timer);
  }, [typed, total]);

  let offset = 0;
  return (
    <div className="home-run">
      <div className="home-run-bar">
        <span className="home-run-title">month-end-deck</span>
        <span className="home-run-meta">Day 3 of each month, nobody at the desk</span>
      </div>
      {/* The typing is decoration. People using a screen reader get the same steps as a plain list. */}
      <ol className="sr-only">
        {RUN.map((l) => (
          <li key={l.text}>
            {l.at}: {l.text}
          </li>
        ))}
      </ol>
      <ol className="home-run-lines" aria-hidden="true">
        {RUN.map((l) => {
          const start = offset;
          offset += l.text.length;
          const shown = Math.max(0, Math.min(l.text.length, typed - start));
          const done = typed >= start + l.text.length;
          const current = !done && typed >= start;
          return (
            <li key={l.text} className={done ? 'done' : current ? 'typing' : 'waiting'}>
              <span className="home-run-at">{l.at}</span>
              <span className="home-run-text">
                {l.text.slice(0, shown)}
                {current ? <span className="home-caret" /> : null}
              </span>
              <span className="home-run-tick">{done ? 'Done' : ''}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const DOES = [
  { title: 'One library, both assistants', text: 'Import a skill once. People use the current approved version from Claude or ChatGPT.' },
  { title: 'Nothing changes without review', text: 'Every new version waits for a reviewer, who sees exactly what changed before it is published.' },
  { title: 'Runs by itself', text: 'Jobs run on a schedule on a machine you own, even when every laptop is off.' },
  { title: 'Your data stays with you', text: 'The runner reads your data on your machine. end2end is told names, counts and times.' },
  { title: 'A record for audit', text: 'Every change, approval, deployment and run is recorded with who did it and when.' },
  { title: 'Notices what moved', text: 'A skill edited behind your back or a newly released model is flagged, and saved tests run again.' },
];

export function Home() {
  return (
    <PublicShell title="end2end: one approved library of AI skills for your company">
      <section className="home-hero">
        <h1>One approved library of AI skills for your whole company</h1>
        <p className="home-lead">
          end2end keeps the skills your teams use with Claude and ChatGPT in one place: reviewed, versioned, and run on a schedule on your own machines.
        </p>
        <p className="home-actions">
          <Link to="/how-it-works" className="button">
            See how it works
          </Link>
          {SITE.contactEmail ? (
            <a className="button secondary" href={`mailto:${SITE.contactEmail}?subject=${encodeURIComponent('end2end access')}`}>
              Ask for access
            </a>
          ) : (
            <Link to="/signin" className="button secondary">
              Sign in
            </Link>
          )}
        </p>
        <RunTicker />
      </section>

      <section className="section" aria-labelledby="does-h">
        <h2 id="does-h">What it does</h2>
        <ul className="home-grid">
          {DOES.map((d) => (
            <li key={d.title}>
              <h3>{d.title}</h3>
              <p>{d.text}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="section" aria-labelledby="where-h">
        <h2 id="where-h">Where everything lives</h2>
        <p className="section-lead">Three places, and a firm line between them. The data your jobs read never passes through end2end.</p>
        <table className="table home-where">
          <thead>
            <tr>
              <th scope="col">end2end</th>
              <th scope="col">Your always-on machine</th>
              <th scope="col">Your AI account</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>The skills, their versions and reviews</td>
              <td>Your databases and files</td>
              <td>The skill's instructions</td>
            </tr>
            <tr>
              <td>Who may do what</td>
              <td>The runner and each job's schedule</td>
              <td>What the skill's own scripts print</td>
            </tr>
            <tr>
              <td>A summary of each run: names, counts, times</td>
              <td>The finished files</td>
              <td>Billing for the model, under your own agreement</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="section" aria-labelledby="safe-h">
        <h2 id="safe-h">Security, in plain words</h2>
        <ul className="home-list">
          <li>Scheduled runs sign in to Claude with no API key. Your machine proves who it is through your own identity provider.</li>
          <li>Each organization's records are kept apart inside the database itself, and the server will not start if any table lacks that protection.</li>
          <li>Passwords are stored only as salted hashes. Every upload is scanned for keys and tokens before it is saved.</li>
          <li>
            end2end is hosted on Render in the United States. Render's platform is audited to SOC 2 Type 2 and certified to ISO 27001. That covers
            Render's platform, not end2end itself.
          </li>
        </ul>
      </section>

      <section className="section home-close" aria-labelledby="start-h">
        <h2 id="start-h">See the whole flow</h2>
        <p className="section-lead">A two-minute walkthrough, from importing a skill to a finished month-end deck. No account needed.</p>
        <p className="home-actions">
          <Link to="/how-it-works" className="button">
            See how it works
          </Link>
          <Link to="/signin" className="button secondary">
            Sign in
          </Link>
        </p>
        <p className="hint center">end2end is in early access. Sign-in with Microsoft and scheduled runs with ChatGPT are not available yet.</p>
      </section>
    </PublicShell>
  );
}
