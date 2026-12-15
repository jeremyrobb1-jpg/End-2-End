// "See how it works": a public, animated replay of one month-end at a made-up company.
// Nothing here talks to the server. Every refusal message and every figure is copied from a
// real test run of the product, so the page cannot promise something the product does not do.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

const query = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);
const INSTANT = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const RATE = Math.min(8, Math.max(0.5, Number(query.get('speed')) || 1));
const AUTO_WAIT = 3200 / RATE;

const typeMs = (text: string, cps = 48) => (INSTANT ? 0 : (text.length / cps) * 1000 + 400);

/** Text that types itself. Screen readers get the whole sentence at once. */
function Typed({ text, on = true, cps = 48, className }: { text: string; on?: boolean; cps?: number; className?: string }) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    if (INSTANT) {
      setN(text.length);
      return;
    }
    setN(0);
    const id = window.setInterval(() => setN((v) => (v >= text.length ? v : v + 1)), 1000 / (cps * RATE));
    return () => window.clearInterval(id);
  }, [on, text, cps]);
  if (!on) return null;
  return (
    <span className={className} aria-label={text}>
      <span aria-hidden="true">{text.slice(0, n)}</span>
      {n < text.length ? <span className="hiw-caret" aria-hidden="true" /> : null}
    </span>
  );
}

type Step = number | 'wait';

/** A scene is a list of beats: a number waits that many milliseconds, 'wait' waits for the viewer. */
function useScript(steps: Step[], auto: boolean, onDone: () => void) {
  const [beat, setBeat] = useState(0);
  const done = beat >= steps.length;
  const current = steps[beat];
  const finished = useRef(onDone);
  finished.current = onDone;
  useEffect(() => {
    if (done) {
      finished.current();
      return;
    }
    if (current === 'wait' && !auto) return;
    const ms = current === 'wait' ? AUTO_WAIT : INSTANT ? 0 : (current as number) / RATE;
    const id = window.setTimeout(() => setBeat((b) => b + 1), ms);
    return () => window.clearTimeout(id);
  }, [beat, auto, done, current]);
  const go = useCallback(() => setBeat((b) => (steps[b] === 'wait' ? b + 1 : b)), [steps]);
  return { beat, go, waiting: current === 'wait' };
}

interface SceneProps {
  auto: boolean;
  onDone: () => void;
}

// ------------------------------------------------------------------ pieces

function Win({ title, who, children, className = '' }: { title: string; who?: string; children: ReactNode; className?: string }) {
  return (
    <section className={`hiw-win ${className}`} aria-label={title}>
      <header className="hiw-win-bar">
        <span className="hiw-win-title">{title}</span>
        {who ? <span className="hiw-who">{who}</span> : null}
      </header>
      <div className="hiw-win-body">{children}</div>
    </section>
  );
}

function Bubble({ from, children }: { from: 'sam' | 'claude'; children: ReactNode }) {
  return (
    <div className={`hiw-bubble ${from}`}>
      <span className="hiw-bubble-from">{from === 'sam' ? 'Sam' : 'Claude'}</span>
      <p>{children}</p>
    </div>
  );
}

function Check({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <li className={on ? 'hiw-check on' : 'hiw-check'}>
      <span className="hiw-tick" aria-hidden="true">
        {on ? '✓' : ''}
      </span>
      {children}
    </li>
  );
}

function Gate({ waiting, onClick, children, className = '' }: { waiting: boolean; onClick: () => void; children: ReactNode; className?: string }) {
  return (
    <button type="button" className={`button ${waiting ? 'hiw-pulse' : ''} ${className}`} disabled={!waiting} onClick={onClick}>
      {children}
    </button>
  );
}

const money = (n: number) => `${n < 0 ? '−' : ''}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
const signed = (n: number) => `${n < 0 ? '−' : '+'}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;

function CountUp({ to, on }: { to: number; on: boolean }) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (!on) return;
    if (INSTANT) {
      setV(to);
      return;
    }
    const start = performance.now();
    const length = 1300 / RATE;
    let frame = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / length);
      setV(to * (1 - Math.pow(1 - p, 3)));
      if (p < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [to, on]);
  return <>{money(on ? v : 0)}</>;
}

const FILES = ['SKILL.md', 'requirements.txt', 'references/mapping.md', 'references/commentary.md', 'scripts/read_workbook.py', 'scripts/analyze.py', 'scripts/build_deck.py'];

// ------------------------------------------------------------------ 1. import

const IMPORT_STEPS: Step[] = ['wait', 900, 450, 450, 450, 450, 700];

function ImportScene({ auto, onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(IMPORT_STEPS, auto, onDone);
  const [over, setOver] = useState(false);
  return (
    <div className="hiw-two">
      <Win title="Sam's laptop" who="Sam Rivera, analyst">
        <div
          className={beat >= 1 ? 'hiw-folder flown' : 'hiw-folder'}
          draggable={waiting}
          onDragStart={(e) => e.dataTransfer.setData('text/plain', 'month-end-presentation')}
        >
          <span className="hiw-folder-icon" aria-hidden="true" />
          <strong>month-end-presentation</strong>
          <ul className="hiw-tree">
            {FILES.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </div>
        <p className="hiw-hint">A skill is a folder: instructions for the assistant plus the scripts it runs. Today this one lives on one person's laptop.</p>
      </Win>
      <Win title="end2end · Library" who="Sam Rivera, contributor">
        <div
          className={`hiw-drop ${over ? 'over' : ''} ${beat >= 1 ? 'filled' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            go();
          }}
        >
          {beat < 1 ? (
            <>
              <h3>Drop a skill folder here</h3>
              <p>Drag the folder across, or use the button.</p>
              <Gate waiting={waiting} onClick={go}>
                Drop the folder in
              </Gate>
            </>
          ) : (
            <>
              <h3>month-end-presentation</h3>
              <ul className="hiw-checks">
                <Check on={beat >= 2}>7 files received, paths checked</Check>
                <Check on={beat >= 3}>Scanned for passwords and keys: none found</Check>
                <Check on={beat >= 4}>Name and description read from SKILL.md</Check>
                <Check on={beat >= 5}>Stored as version 1, byte for byte</Check>
              </ul>
              {beat >= 6 ? <p className="hiw-status waiting">Version 1 is stored and awaiting review</p> : null}
            </>
          )}
        </div>
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ 2. review

const NOTE = 'Scripts read the mapped files and write a deck. requirements.txt lists openpyxl and python-pptx only.';
const REVIEW_STEPS: Step[] = [700, typeMs(NOTE), 'wait', 700, 1100];

function ReviewScene({ auto, onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(REVIEW_STEPS, auto, onDone);
  return (
    <Win title="end2end · Reviews" who="Dana Okafor, controller">
      <div className="hiw-review-head">
        <div>
          <strong>month-end-presentation</strong>
          <span className="hiw-sub">Version 1, proposed by Sam Rivera</span>
        </div>
        <span className={beat >= 3 ? 'hiw-status ok' : 'hiw-status waiting'}>{beat >= 3 ? 'Published · version 1' : 'Awaiting review'}</span>
      </div>
      <div className="hiw-review">
        <ul className="hiw-filelist">
          {FILES.map((f, i) => (
            <li key={f} className={i === 5 ? 'current' : ''}>
              <span>{f}</span>
              <span className="hiw-tag">New</span>
            </li>
          ))}
        </ul>
        <pre className="hiw-code" aria-label="scripts/analyze.py">
          {`"""Compare a month's actuals with budget.

Every figure in the deck is computed here from the
mapped source files. Nothing is typed by hand.
"""
material = abs(impact) >= floor and abs(pct) >= 0.10`}
        </pre>
      </div>
      <div className="hiw-note">
        <span className="hiw-label">Review note</span>
        <p className="hiw-input">
          <Typed text={NOTE} on={beat >= 1} />
        </p>
      </div>
      <div className="hiw-row">
        <Gate waiting={waiting} onClick={go}>
          Approve and publish
        </Gate>
        <span className="hiw-hint inline">Sam proposed this version, so Sam is not offered this button.</span>
      </div>
      {beat >= 4 ? (
        <ul className="hiw-log">
          <li>
            <span>Version approved and published</span>
            <span>Dana Okafor</span>
          </li>
          <li>
            <span>Skill imported, version 1</span>
            <span>Sam Rivera</span>
          </li>
        </ul>
      ) : null}
    </Win>
  );
}

// ------------------------------------------------------------------ 3. connect

const ASK_SIGN_IN = 'Sign in to end2end.';
const CONNECT_STEPS: Step[] = [typeMs(ASK_SIGN_IN), 900, 700, 'wait', 900, 1400];

function ConnectScene({ auto, onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(CONNECT_STEPS, auto, onDone);
  return (
    <div className="hiw-two">
      <Win title="Claude desktop app" who="Sam Rivera">
        <div className="hiw-chat">
          <Bubble from="sam">
            <Typed text={ASK_SIGN_IN} />
          </Bubble>
          {beat >= 1 ? <Bubble from="claude">Opening your browser. Approve the connection there; nothing is typed here.</Bubble> : null}
          {beat >= 5 ? (
            <Bubble from="claude">
              Signed in as Sam Rivera, contributor at Copperline PC Co. Synced 1 skill to this computer: month-end-presentation, version 1, 7 files.
            </Bubble>
          ) : null}
        </div>
      </Win>
      <Win title="Browser · end2end" who="Sam Rivera" className={beat >= 2 ? 'hiw-in' : 'hiw-hidden'}>
        {beat < 4 ? (
          <div className="hiw-consent">
            <h3>Connect end2end local runner?</h3>
            <p className="hiw-sub">It will act as you, Sam Rivera, in Copperline PC Co.</p>
            <ul className="hiw-plain">
              <li>List the skills you can see and read their files</li>
              <li>Propose a change, which waits in Reviews for a person to approve</li>
              <li>Record that a skill was run on your computer: names, counts and times, never the data</li>
            </ul>
            <p className="hiw-sub">It cannot publish, approve, or change people and settings.</p>
            <Gate waiting={waiting} onClick={go}>
              Connect
            </Gate>
          </div>
        ) : (
          <div className="hiw-consent">
            <h3>This computer is connected</h3>
            <p className="hiw-sub">You can close this tab and go back to Claude.</p>
            <p className="hiw-status ok">No password or API key left the browser</p>
          </div>
        )}
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ 4. job

const ASK_JOB = 'Set up a monthly deck job. Actuals and budget come from the ERP database, statements from the finance share. Save decks to Documents/Month-end.';
const SQL = `select account, account_name,
       sum(case when period = {{period_start}}
                then amount else 0 end) as month_amount,
       sum(amount) as ytd_amount
  from gl_actuals
 where period between {{year_start}} and {{period_start}}
 group by account, account_name`;
const JOB_STEPS: Step[] = [typeMs(ASK_JOB), 700, 500, typeMs(SQL, 110), 450, 450, 450, 900];

const BREAKS = [
  {
    label: 'Put a password in the job',
    tried: 'password: "Winter2026!"',
    answer: 'Do not put a password in a job. Give password_env, the name of an environment variable on this computer that holds it.',
  },
  {
    label: 'Use a query that changes data',
    tried: 'update gl_actuals set amount = 0',
    answer: 'A source query must start with SELECT or WITH. It can only read data.',
  },
  {
    label: 'Sneak in a second statement',
    tried: 'select 1; delete from gl_actuals',
    answer: 'A source query must be a single statement.',
  },
  {
    label: 'Add a Power BI model',
    tried: 'kind: "powerbi"',
    answer: 'Power BI semantic models are not supported by this version of the runner yet. Use a SQL Server source or a file export for now.',
  },
];

function JobScene({ auto, onDone }: SceneProps) {
  const { beat } = useScript(JOB_STEPS, auto, onDone);
  const [tried, setTried] = useState<number | null>(null);
  const attempt = tried === null ? null : BREAKS[tried];
  return (
    <>
      <div className="hiw-two wide-right">
        <Win title="Claude desktop app" who="Sam Rivera">
          <div className="hiw-chat">
            <Bubble from="sam">
              <Typed text={ASK_JOB} />
            </Bubble>
            {beat >= 7 ? <Bubble from="claude">Saved as month-end-deck. Each month, ask me to run it for the period you want.</Bubble> : null}
          </div>
        </Win>
        <Win title="Sam's computer · saved job" className={beat >= 1 ? 'hiw-in' : 'hiw-hidden'}>
          <div className="hiw-job-head">
            <strong>month-end-deck</strong>
            <span className="hiw-sub">runs month-end-presentation</span>
          </div>
          <ul className="hiw-sources">
            {beat >= 2 ? (
              <li>
                <div className="hiw-source-line">
                  <span>
                    <b>actuals</b> · ERP database, read-only login
                  </span>
                  <span className="hiw-tag">query</span>
                </div>
                <pre className="hiw-code small">
                  <Typed text={SQL} on={beat >= 3} cps={110} />
                </pre>
              </li>
            ) : null}
            {beat >= 4 ? (
              <li>
                <div className="hiw-source-line">
                  <span>
                    <b>budget</b> · ERP database, same query on the budget table
                  </span>
                  <span className="hiw-tag">query</span>
                </div>
              </li>
            ) : null}
            {beat >= 5 ? (
              <li>
                <div className="hiw-source-line">
                  <span>
                    <b>statements</b> · finance share / <span className="mono">{'{{month}} {{year}} financials.xlsx'}</span>
                  </span>
                  <span className="hiw-tag">file</span>
                </div>
              </li>
            ) : null}
            {beat >= 6 ? (
              <li>
                <div className="hiw-source-line">
                  <span>
                    <b>plan</b> · finance share / <span className="mono">{'{{year}} budget.xlsx'}</span>
                  </span>
                  <span className="hiw-tag">file</span>
                </div>
              </li>
            ) : null}
          </ul>
          {beat >= 7 ? <p className="hiw-status ok">Saved on this computer. Output folder: Documents/Month-end</p> : null}
        </Win>
      </div>
      <div className={beat >= 7 ? 'hiw-try hiw-in' : 'hiw-try hiw-hidden'}>
        <p className="hiw-try-lead">Try to break it. These are the runner's real answers.</p>
        <div className="hiw-try-buttons">
          {BREAKS.map((b, i) => (
            <button key={b.label} type="button" className={`button secondary small ${tried === i ? 'chosen' : ''}`} onClick={() => setTried(i)}>
              {b.label}
            </button>
          ))}
        </div>
        {attempt ? (
          <div className="hiw-refusal" role="status">
            <span className="mono">{attempt.tried}</span>
            <p>
              <strong>Refused.</strong> {attempt.answer}
            </p>
          </div>
        ) : null}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 5. run

const ASK_RUN = 'Run the month-end deck for February.';
const RUN_STEPS: Step[] = [typeMs(ASK_RUN), 1500, 1400, 1300, 1000, 1200, 1400, 1100, 1600, 900];
const SCRIPTS = ['read_workbook.py', 'analyze.py', 'build_deck.py'];

function Flow({ active, done, className, label }: { active: boolean; done: boolean; className: string; label: string }) {
  return (
    <div className={`hiw-flow ${className} ${active ? 'active' : ''} ${done ? 'done' : ''}`}>
      <span className="hiw-flow-label">{label}</span>
      <span className="hiw-flow-line" aria-hidden="true">
        {active ? [0, 1, 2].map((i) => <i key={i} style={{ animationDelay: `${(i * 0.32) / RATE}s`, animationDuration: `${1 / RATE}s` }} />) : null}
      </span>
    </div>
  );
}

function RunScene({ auto, onDone }: SceneProps) {
  const { beat } = useScript(RUN_STEPS, auto, onDone);
  const scriptState = (i: number) => (beat > 4 + i ? 'done' : beat === 4 + i ? 'running' : 'pending');
  return (
    <>
      <p className="hiw-prompt">
        <span className="hiw-bubble-from">Sam</span>
        <Typed text={ASK_RUN} />
      </p>
      <div className="hiw-map">
        <div className="hiw-node db">
          <strong>ERP database</strong>
          <span>Company network</span>
        </div>
        <div className="hiw-node share">
          <strong>Finance share</strong>
          <span>Company network</span>
        </div>
        <Flow className="f-db" label="26 + 26 rows" active={beat === 1} done={beat > 1} />
        <Flow className="f-share" label="2 workbooks" active={beat === 2} done={beat > 2} />
        <div className="hiw-node pc">
          <strong>Sam's computer</strong>
          <span>Run folder for 2026-02</span>
          <ul className="hiw-chips">
            <li className={beat >= 2 ? 'on' : ''}>actuals.csv · 26 rows</li>
            <li className={beat >= 2 ? 'on' : ''}>budget.csv · 26 rows</li>
            <li className={beat >= 3 ? 'on' : ''}>statements.xlsx</li>
            <li className={beat >= 3 ? 'on' : ''}>plan.xlsx</li>
          </ul>
          <ul className="hiw-scripts">
            {SCRIPTS.map((s, i) => (
              <li key={s} className={scriptState(i)}>
                <span className="hiw-dot" aria-hidden="true" />
                <span className="mono">{s}</span>
                <span className="hiw-script-state">{scriptState(i) === 'done' ? 'Approved copy verified, ran' : scriptState(i) === 'running' ? 'Running…' : ''}</span>
              </li>
            ))}
          </ul>
          <p className={beat >= 7 ? 'hiw-deck on' : 'hiw-deck'}>
            <span className="hiw-deck-icon" aria-hidden="true" />
            {beat >= 7 ? 'Documents/Month-end/2026-02 month-end review.pptx' : 'The deck will be saved here'}
          </p>
        </div>
        <Flow className="f-claude" label="Column names, script output" active={beat >= 3 && beat <= 6} done={beat > 6} />
        <Flow className="f-e2e" label="Run summary only" active={beat === 8} done={beat > 8} />
        <div className="hiw-node claude">
          <strong>Claude</strong>
          <span>Reads the skill, decides the steps, writes the notes. Sees what Sam would see by attaching the files to a chat.</span>
        </div>
        <div className={beat >= 9 ? 'hiw-node e2e got' : 'hiw-node e2e'}>
          <strong>end2end</strong>
          {beat >= 9 ? (
            <ul className="hiw-received">
              <li>Job and skill version</li>
              <li>26 rows, 26 rows, 2 files</li>
              <li>1 output file name</li>
              <li>4 seconds, Sam's computer</li>
            </ul>
          ) : (
            <span>Holds the approved skill. No data arrives here.</span>
          )}
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 6. deck

const HEADLINE = 'Revenue beat budget by 11%, but the February loss was $35,003 against a budgeted $9,083.';
const FORGE_NOTE = 'Volume: 182 units against 142 budgeted, including a 40-unit order for one business customer sold at 8% below list.';
const DECK_STEPS: Step[] = [500, 1500, typeMs(HEADLINE, 60), 1600, typeMs(FORGE_NOTE, 70), 1800, 2000, 1500];

const TILES = [
  { name: 'Net revenue', actual: 558560, variance: 55720, good: true },
  { name: 'Gross profit', actual: 94867, variance: -14454, good: false },
  { name: 'Operating expenses', actual: 127720, variance: 11216, good: false },
  { name: 'Net income', actual: -35003, variance: -25920, good: false },
];

const VARIANCES = [
  { line: 'System sales: Forge', actual: 300209, budget: 238418, effect: 61791, note: FORGE_NOTE, typed: true },
  { line: 'Components', actual: 349881, budget: 301110, effect: -48771, note: 'Mostly volume: 346 units sold against 306 budgeted.' },
  { line: 'Warranty & RMA', actual: 22940, budget: 8972, effect: -13968, note: 'A faulty batch of power supplies caused 31 of the month’s 47 claims.' },
  { line: 'Returns & discounts', actual: -28190, budget: -15552, effect: -12638, note: null },
];

function DeckScene({ auto, onDone }: SceneProps) {
  const { beat } = useScript(DECK_STEPS, auto, onDone);
  const [picked, setPicked] = useState<number | null>(null);
  const slide = picked ?? (beat < 4 ? 0 : beat < 7 ? 1 : 2);
  const names = ['At a glance', 'Variances', 'Strategic initiatives'];
  return (
    <div className="hiw-deckview">
      <div className="hiw-thumbs" role="tablist" aria-label="Slides">
        {names.map((n, i) => (
          <button key={n} type="button" role="tab" aria-selected={slide === i} className={slide === i ? 'hiw-thumb current' : 'hiw-thumb'} onClick={() => setPicked(i)}>
            <span>{i + 1}</span>
            {n}
          </button>
        ))}
      </div>
      <div className="hiw-slide" role="tabpanel">
        {slide === 0 ? (
          <>
            <h3>February 2026 at a glance</h3>
            <p className="hiw-headline">
              <Typed text={HEADLINE} on={beat >= 2 || picked !== null} cps={60} />
            </p>
            <div className="hiw-tiles">
              {TILES.map((t) => (
                <div key={t.name} className="hiw-tile">
                  <span className="hiw-tile-name">{t.name}</span>
                  <span className="hiw-tile-value">
                    <CountUp to={t.actual} on={beat >= 1 || picked !== null} />
                  </span>
                  <span className={t.good ? 'hiw-tile-var good' : 'hiw-tile-var bad'}>{signed(t.variance)} against budget</span>
                </div>
              ))}
            </div>
          </>
        ) : slide === 1 ? (
          <>
            <h3>Variances over the materiality line</h3>
            <table className="hiw-vtable">
              <thead>
                <tr>
                  <th scope="col">Line</th>
                  <th scope="col">Actual</th>
                  <th scope="col">Budget</th>
                  <th scope="col">Effect on profit</th>
                  <th scope="col">Note</th>
                </tr>
              </thead>
              <tbody>
                {VARIANCES.map((v) => (
                  <tr key={v.line}>
                    <td>{v.line}</td>
                    <td className="num">{money(v.actual)}</td>
                    <td className="num">{money(v.budget)}</td>
                    <td className={v.effect >= 0 ? 'num good' : 'num bad'}>{signed(v.effect)}</td>
                    <td>
                      {v.note === null ? (
                        <span className="hiw-needs">Management input needed: the data does not say why</span>
                      ) : v.typed ? (
                        <Typed text={v.note} on={beat >= 4 || picked !== null} cps={70} />
                      ) : (
                        v.note
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <>
            <h3>Strategic initiatives</h3>
            <p className="hiw-sub">Left empty on purpose. Type in a box: this part belongs to a person.</p>
            <div className="hiw-inputs">
              {['Initiative and owner', 'Progress this month', 'Decision needed'].map((label) => (
                <label key={label} className="hiw-amber">
                  <span>{label}</span>
                  <textarea rows={3} placeholder="Management input needed" />
                </label>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ 7. what end2end saw

const REPORT = `{
  "job": "month-end-deck",
  "skill": "month-end-presentation",
  "skill_version": 1,
  "period": "2026-02",
  "status": "succeeded",
  "duration_ms": 4497,
  "computer": "SAM-LAPTOP",
  "sources": [
    { "name": "actuals", "kind": "postgres", "rows": 26 },
    { "name": "budget", "kind": "postgres", "rows": 26 },
    { "name": "statements", "kind": "file", "rows": null },
    { "name": "plan", "kind": "file", "rows": null }
  ],
  "outputs": ["2026-02 month-end review.pptx"]
}`;
const SAW_STEPS: Step[] = [600, typeMs(REPORT, 170), 2600, 3000];
const STAYED = [
  ['actuals.csv', '26 ledger lines with February and year-to-date amounts'],
  ['budget.csv', '26 budget lines'],
  ['statements.xlsx', 'Balance sheet, cash flow, operating metrics, notes'],
  ['plan.xlsx', 'Volume and staffing plan, assumptions'],
  ['analysis.json', 'Every variance the scripts computed'],
  ['commentary.json', 'The notes written for the deck'],
  ['2026-02 month-end review.pptx', 'The finished deck'],
];

function SawScene({ auto, onDone }: SceneProps) {
  const { beat } = useScript(SAW_STEPS, auto, onDone);
  const [picked, setPicked] = useState<number | null>(null);
  const tab = picked ?? (beat >= 3 ? 1 : 0);
  return (
    <div className="hiw-saw">
      <div className="hiw-switch" role="tablist" aria-label="Where things went">
        <button type="button" role="tab" aria-selected={tab === 0} className={tab === 0 ? 'current' : ''} onClick={() => setPicked(0)}>
          What end2end received
        </button>
        <button type="button" role="tab" aria-selected={tab === 1} className={tab === 1 ? 'current' : ''} onClick={() => setPicked(1)}>
          What stayed on Sam's computer
        </button>
      </div>
      {tab === 0 ? (
        <div className="hiw-two" role="tabpanel">
          <Win title="The whole report, as sent">
            <pre className="hiw-code small tall">
              <Typed text={REPORT} on={beat >= 1 || picked !== null} cps={170} />
            </pre>
          </Win>
          <Win title="end2end · Runs" who="Dana Okafor, controller">
            <table className="hiw-vtable">
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Version run</th>
                  <th scope="col">Result</th>
                  <th scope="col">Who</th>
                </tr>
              </thead>
              <tbody>
                <tr className={beat >= 2 || picked !== null ? 'hiw-in' : 'hiw-hidden'}>
                  <td>
                    month-end-deck
                    <span className="hiw-sub">Period 2026-02</span>
                  </td>
                  <td>
                    Version 1<span className="hiw-sub">Matched the approved files</span>
                  </td>
                  <td>
                    <span className="good">Succeeded</span>
                    <span className="hiw-sub">Made 2026-02 month-end review.pptx</span>
                  </td>
                  <td>Sam Rivera</td>
                </tr>
              </tbody>
            </table>
            <p className="hiw-hint">Dana can see that the job ran, when, by whom, and that the approved version ran. She cannot see a single figure from it here.</p>
          </Win>
        </div>
      ) : (
        <div role="tabpanel">
          <ul className="hiw-stayed">
            {STAYED.map(([name, what]) => (
              <li key={name}>
                <span className="hiw-lock" aria-hidden="true" />
                <span className="mono">{name}</span>
                <span className="hiw-sub">{what}</span>
              </li>
            ))}
          </ul>
          <p className="hiw-hint centered">
            Claude saw column names and what the scripts printed, the same as if Sam had attached the files to a chat. end2end saw none of it: its server has no field
            that could hold it.
          </p>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ 8. tamper

const TAMPER_STEPS: Step[] = [500, 'wait', 900, 'wait', 900, 'wait', 1000, 1200];
const REFUSAL =
  'scripts/analyze.py in the local copy of month-end-presentation has been changed or removed since it was synced, so it is no longer the approved version. Call sync_skills to restore it.';

function TamperScene({ auto, onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(TAMPER_STEPS, auto, onDone);
  const edited = beat >= 2 && beat < 6;
  return (
    <div className="hiw-two">
      <Win title="Sam's computer · scripts/analyze.py" who="Local copy of the skill">
        <pre className="hiw-code">
          {`net_income = operating_income + other_net\n`}
          {edited ? <span className="hiw-added">{`net_income += 20000   # "temporary" adjustment\n`}</span> : null}
          {`write_analysis(net_income, variances)`}
        </pre>
        <div className="hiw-row spread">
          <Gate waiting={waiting && beat === 1} onClick={go} className="secondary-when-idle">
            1. Edit the script
          </Gate>
          <Gate waiting={waiting && beat === 3} onClick={go} className="secondary-when-idle">
            2. Run the job
          </Gate>
          <Gate waiting={waiting && beat === 5} onClick={go} className="secondary-when-idle">
            3. Sync from end2end
          </Gate>
        </div>
        {beat >= 6 ? <p className="hiw-status ok">Restored: the local copy had been changed</p> : null}
      </Win>
      <Win title="What happens">
        <ol className="hiw-steps">
          <li className={beat >= 2 ? 'on' : ''}>Someone changes a line on their own computer. Nothing stops an edit to a local file.</li>
          <li className={beat >= 4 ? 'on' : ''}>
            The runner checks every file against the approved version before each script runs.
            {beat >= 4 ? (
              <span className="hiw-refusal block" role="status">
                <strong>Refused.</strong> {REFUSAL}
              </span>
            ) : null}
          </li>
          <li className={beat >= 6 ? 'on' : ''}>Sync puts the approved copy back. The stopped run shows on the Runs screen as failed, with the reason.</li>
          <li className={beat >= 7 ? 'on' : ''}>
            To really change the skill, propose it in end2end. It becomes version 2 after review, and every computer picks it up at its next sync.
          </li>
        </ol>
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ the page

const SCENES: { short: string; title: string; text: string; Scene: (p: SceneProps) => ReactNode }[] = [
  {
    short: 'Import',
    title: 'A skill moves off one laptop',
    text: 'Sam, an analyst, built a month-end deck skill. He drops the folder into end2end, which checks it and stores it as version 1.',
    Scene: ImportScene,
  },
  {
    short: 'Review',
    title: 'A second person approves it',
    text: 'Nothing is published until someone other than the author has looked at it. Dana, the controller, reads the files, writes a note and approves.',
    Scene: ReviewScene,
  },
  {
    short: 'Connect',
    title: 'Sam connects his computer',
    text: 'The local runner is an extension for the Claude desktop app. It signs in through the browser, then downloads the published skills.',
    Scene: ConnectScene,
  },
  {
    short: 'Set up',
    title: 'The job is set up once',
    text: 'A job is a skill, where its data comes from, and where the result goes. Sam describes it in plain words and it is saved on his computer.',
    Scene: JobScene,
  },
  {
    short: 'Run',
    title: 'February runs on Sam’s computer',
    text: 'The data is pulled to Sam’s computer and the approved scripts run there. Watch where each thing travels.',
    Scene: RunScene,
  },
  {
    short: 'Deck',
    title: 'The deck comes out with honest gaps',
    text: 'Every figure comes from the scripts. Notes are written only where the data supports them, and the rest is left for a person.',
    Scene: DeckScene,
  },
  {
    short: 'Record',
    title: 'What end2end saw',
    text: 'The runner tells end2end that the run happened. Switch between the two views to compare.',
    Scene: SawScene,
  },
  {
    short: 'Control',
    title: 'A local edit cannot slip through',
    text: 'Do it yourself: change the script on Sam’s computer and try to run the job.',
    Scene: TamperScene,
  },
];

export function HowItWorks() {
  const [step, setStep] = useState(0);
  const [replay, setReplay] = useState(0);
  const [auto, setAuto] = useState(true);
  const [sceneDone, setSceneDone] = useState(false);
  const last = step === SCENES.length - 1;
  const scene = SCENES[step]!;

  const goTo = useCallback((n: number) => {
    setStep(Math.max(0, Math.min(SCENES.length - 1, n)));
    setReplay((r) => r + 1);
    setSceneDone(false);
  }, []);
  const onDone = useCallback(() => setSceneDone(true), []);

  useEffect(() => {
    document.title = 'See how it works · end2end';
    return () => {
      document.title = 'end2end';
    };
  }, []);

  // With "play through" on, a finished scene hands over to the next one after a pause to read.
  useEffect(() => {
    if (!sceneDone || !auto || last) return;
    const id = window.setTimeout(() => goTo(step + 1), 2800 / RATE);
    return () => window.clearTimeout(id);
  }, [sceneDone, auto, last, step, goTo]);

  const Scene = scene.Scene;
  const sceneKey = useMemo(() => `${step}-${replay}`, [step, replay]);

  return (
    <div className="hiw">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="wordmark">
            end2end
          </Link>
          <span />
          <Link to="/" className="button secondary small hiw-signin">
            Sign in
          </Link>
        </div>
      </header>
      <main className="page">
        <header className="page-head">
          <h1>See how it works</h1>
          <p>One month-end at Copperline PC Co., a made-up company that builds and sells PCs. Every step is something end2end does today.</p>
        </header>

        <ol className="hiw-stepper" aria-label="Steps">
          {SCENES.map((s, i) => (
            <li key={s.short}>
              <button type="button" className={i === step ? 'current' : i < step ? 'past' : ''} aria-current={i === step ? 'step' : undefined} onClick={() => goTo(i)}>
                <span className="hiw-num">{i + 1}</span>
                {s.short}
              </button>
            </li>
          ))}
        </ol>

        <div className="hiw-caption" aria-live="polite">
          <h2>{scene.title}</h2>
          <p>{scene.text}</p>
        </div>

        <div className="hiw-stage" key={sceneKey}>
          <Scene auto={auto} onDone={onDone} />
        </div>

        <div className="hiw-controls">
          <button type="button" className="button secondary" onClick={() => goTo(step - 1)} disabled={step === 0}>
            Back
          </button>
          <button type="button" className="button secondary" onClick={() => goTo(step)}>
            Replay this step
          </button>
          {last ? (
            <button type="button" className={`button ${sceneDone ? 'hiw-pulse' : ''}`} onClick={() => goTo(0)}>
              Start again
            </button>
          ) : (
            <button type="button" className={`button ${sceneDone && !auto ? 'hiw-pulse' : ''}`} onClick={() => goTo(step + 1)}>
              Next
            </button>
          )}
          <label className="hiw-auto">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            Play through automatically
          </label>
        </div>

        {last && sceneDone ? (
          <section className="hiw-end hiw-in">
            <h2>That is the whole loop</h2>
            <p>
              One approved version of each skill, kept in one place. Runs happen on your people's computers, against your data, and end2end keeps the proof of which
              version ran.
            </p>
            <p>
              <Link to="/" className="button">
                Sign in to end2end
              </Link>
            </p>
          </section>
        ) : null}

        <p className="hiw-foot">
          Replayed from a test run against a stand-in company database. Figures, file names and refusal messages are the ones that run produced. Copperline PC Co. and
          its people are fictional.
        </p>
      </main>
    </div>
  );
}
