// The pages anyone can read without an account: the homepage, the privacy policy and the terms.
// None of them asks the server for anything.
import { type ReactNode, useEffect } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Story } from './Story';
import { SITE } from './site';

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

const CHANGE = [
  ['Where skills live', 'Laptops, chats and shared drives', 'One library'],
  ['Versions', 'Files called FINAL (2), and nobody sure which is right', 'Every version kept, one of them published'],
  ['Sign-off', 'None', 'A reviewer approves every change before it is used'],
  ['The procedure', "In one person's head", 'Written down with the skill'],
  ['Who can run it', 'Anyone who has the file', 'The people and groups you choose'],
  ['Running it', 'By hand, when someone remembers', 'On a schedule, on your own machine'],
  ['Proof for audit', 'None', 'Who changed it, who approved it, when it ran'],
];

export function Home() {
  return (
    <PublicShell title="end2end: from messy AI skills to a library you can audit and automate">
      <section className="home-hero">
        <h1>From messy AI skills to a library you can audit and automate</h1>
        <p className="home-lead">
          Your teams already depend on skills that nobody owns, versions or signs off. end2end turns them into one organized library, like GitHub
          for your skills, and runs only the approved ones on a machine your company manages. We never read your data.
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
      </section>

      <Story />

      <section className="section" aria-labelledby="change-h">
        <h2 id="change-h">Before and after</h2>
        <table className="table home-change">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">What</span>
              </th>
              <th scope="col">Messy, today</th>
              <th scope="col">With end2end</th>
            </tr>
          </thead>
          <tbody>
            {CHANGE.map(([what, before, after]) => (
              <tr key={what}>
                <td>{what}</td>
                <td>{before}</td>
                <td>{after}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="section" aria-labelledby="help-h">
        <h2 id="help-h">We help you get there</h2>
        <p className="section-lead">You do not have to tidy up first. Start with the skills you have, however rough.</p>
        <ol className="home-steps">
          <li>
            <h3>Bring what you have</h3>
            <p>Drop in the skills your teams already use. A folder, a zip or a whole pack at once.</p>
          </li>
          <li>
            <h3>We organize them with you</h3>
            <p>Each one gets an owner, a reviewer, a version history and a written procedure.</p>
          </li>
          <li>
            <h3>We help write what is missing</h3>
            <p>Tell us the task and the answer you expect, and we help turn it into a skill in the same library.</p>
          </li>
        </ol>
      </section>

      <section className="section" aria-labelledby="where-h">
        <h2 id="where-h">We never read your data</h2>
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
          <li>Only an approved, published version of a skill can run. A copy edited on the machine is refused until the approved one is restored.</li>
          <li>Scheduled runs sign in to Claude with no API key. Your machine proves who it is through your own identity provider.</li>
          <li>Each organization's records are kept apart inside the database itself, and the server will not start if any table lacks that protection.</li>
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
        <p className="hint center">
          end2end is in early access. Not available yet: choosing who can run each skill, sign-in with Microsoft, and scheduled runs with ChatGPT.
        </p>
      </section>
    </PublicShell>
  );
}
