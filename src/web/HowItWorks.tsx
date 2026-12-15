// "See how it works": a public, animated replay of one month-end at a made-up company.
// Nothing here talks to the server. Each step plays by itself and loops; moving between steps
// is always the viewer's choice. The figures are copied from a real test run of the product.
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

const query = typeof window === 'undefined' ? new URLSearchParams() : new URLSearchParams(window.location.search);
const INSTANT = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const RATE = Math.min(8, Math.max(0.5, Number(query.get('speed')) || 1));
// A step that a viewer can do by hand (drop, approve, connect) does itself after this long.
const GATE_MS = 1900 / RATE;
// A finished scene starts over after this long, and holds off while someone is using it.
const LOOP_MS = 5000 / RATE;
const HOLD_MS = 12000 / RATE;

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

/** A scene is a list of beats: a number waits that many milliseconds; 'wait' is a moment the viewer can click, which otherwise clicks itself. */
function useScript(steps: Step[], onDone: () => void) {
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
    const ms = current === 'wait' ? GATE_MS : INSTANT ? 0 : (current as number) / RATE;
    const id = window.setTimeout(() => setBeat((b) => b + 1), ms);
    return () => window.clearTimeout(id);
  }, [beat, done, current]);
  const go = useCallback(() => setBeat((b) => (steps[b] === 'wait' ? b + 1 : b)), [steps]);
  return { beat, go, waiting: current === 'wait' };
}

interface SceneProps {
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

// ------------------------------------------------------------------ 1. import

const IMPORT_STEPS: Step[] = ['wait', 900, 550, 550, 550, 700];

function ImportScene({ onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(IMPORT_STEPS, onDone);
  const [over, setOver] = useState(false);
  return (
    <div className="hiw-two">
      <Win title="Sam's laptop" who="Sam, analyst">
        <div
          className={beat >= 1 ? 'hiw-folder flown' : 'hiw-folder'}
          draggable={waiting}
          onDragStart={(e) => e.dataTransfer.setData('text/plain', 'month-end-presentation')}
        >
          <span className="hiw-folder-icon" aria-hidden="true" />
          <strong>month-end-presentation</strong>
          <ul className="hiw-tree">
            <li>SKILL.md</li>
          </ul>
        </div>
        <p className="hiw-hint">A skill is a folder of instructions an AI assistant follows.</p>
      </Win>
      <Win title="end2end" who="Skill library">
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
              <h3>Drop a skill here</h3>
              <Gate waiting={waiting} onClick={go}>
                Drop the folder in
              </Gate>
            </>
          ) : (
            <>
              <h3>month-end-presentation</h3>
              <ul className="hiw-checks">
                <Check on={beat >= 2}>Files checked</Check>
                <Check on={beat >= 3}>No passwords or keys inside</Check>
                <Check on={beat >= 4}>Saved as version 1</Check>
              </ul>
              {beat >= 5 ? <p className="hiw-status waiting">Waiting for review</p> : null}
            </>
          )}
        </div>
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ 2. review

const NOTE = 'Read the instructions and the scripts. Good to publish.';
const REVIEW_STEPS: Step[] = [800, typeMs(NOTE), 'wait', 700, 900];

function ReviewScene({ onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(REVIEW_STEPS, onDone);
  return (
    <Win title="end2end" who="Reviews" className="hiw-narrow">
      <div className="hiw-review-head">
        <strong>month-end-presentation</strong>
        <span className={beat >= 3 ? 'hiw-status ok' : 'hiw-status waiting'}>{beat >= 3 ? 'Published · version 1' : 'Waiting for review'}</span>
      </div>
      <div className="hiw-people">
        <div className="hiw-person">
          <strong>Sam</strong>
          <span>Wrote it</span>
        </div>
        <span className={beat >= 3 ? 'hiw-arrow done' : 'hiw-arrow'} aria-hidden="true" />
        <div className={beat >= 1 ? 'hiw-person active' : 'hiw-person'}>
          <strong>Dana</strong>
          <span>Reviews it</span>
        </div>
      </div>
      <div className="hiw-note">
        <span className="hiw-label">Dana's note</span>
        <p className="hiw-input">
          <Typed text={NOTE} on={beat >= 1} />
        </p>
      </div>
      <div className="hiw-row spread">
        <Gate waiting={waiting} onClick={go}>
          Approve and publish
        </Gate>
      </div>
      {beat >= 4 ? <p className="hiw-hint centered">Everyone at Copperline now uses version 1.</p> : null}
    </Win>
  );
}

// ------------------------------------------------------------------ 3. connect

const ASK_SIGN_IN = 'Sign in to end2end.';
const CONNECT_STEPS: Step[] = [typeMs(ASK_SIGN_IN), 800, 700, 'wait', 800, 1200];

function ConnectScene({ onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(CONNECT_STEPS, onDone);
  return (
    <div className="hiw-two">
      <Win title="Claude desktop app" who="Sam">
        <div className="hiw-chat">
          <Bubble from="sam">
            <Typed text={ASK_SIGN_IN} />
          </Bubble>
          {beat >= 1 ? <Bubble from="claude">Opening your browser to approve.</Bubble> : null}
          {beat >= 5 ? <Bubble from="claude">Connected. The approved skill is now on this computer.</Bubble> : null}
        </div>
      </Win>
      <Win title="Browser" who="end2end" className={beat >= 2 ? 'hiw-in' : 'hiw-hidden'}>
        {beat < 4 ? (
          <div className="hiw-consent">
            <h3>Connect this computer?</h3>
            <p className="hiw-sub">It gets Copperline's approved skills. It can never publish or approve anything.</p>
            <Gate waiting={waiting} onClick={go}>
              Connect
            </Gate>
          </div>
        ) : (
          <div className="hiw-consent">
            <h3>Connected</h3>
            <p className="hiw-status ok">No password typed into the chat</p>
          </div>
        )}
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ 4. job

const ASK_JOB = 'Set up a monthly deck. Actuals and budget come from our ERP database, statements from the finance share.';
const JOB_STEPS: Step[] = [typeMs(ASK_JOB), 600, 500, 500, 500, 500, 900];

const JOB_ROWS = [
  ['Actuals', 'ERP database'],
  ['Budget', 'ERP database'],
  ['Statements', 'Finance share'],
  ['Deck goes to', 'Documents / Month-end'],
];

const BREAKS = [
  { label: 'Save a password in it', answer: 'Passwords are never stored in a job.' },
  { label: 'Let it change the data', answer: 'A job can only read data, never change it.' },
  { label: 'Connect Power BI', answer: 'Power BI is not supported yet. Databases and files are.' },
];

function JobScene({ onDone }: SceneProps) {
  const { beat } = useScript(JOB_STEPS, onDone);
  const [tried, setTried] = useState<number | null>(null);
  const attempt = tried === null ? null : BREAKS[tried];
  return (
    <>
      <div className="hiw-two">
        <Win title="Claude desktop app" who="Sam">
          <div className="hiw-chat short">
            <Bubble from="sam">
              <Typed text={ASK_JOB} />
            </Bubble>
            {beat >= 6 ? <Bubble from="claude">Saved. Ask me to run it each month.</Bubble> : null}
          </div>
        </Win>
        <Win title="Sam's computer" who="Saved job" className={beat >= 1 ? 'hiw-in' : 'hiw-hidden'}>
          <ul className="hiw-jobrows">
            {JOB_ROWS.map(([what, where], i) => (
              <li key={what} className={beat >= 2 + i ? 'on' : ''}>
                <span>{what}</span>
                <strong>{where}</strong>
              </li>
            ))}
          </ul>
          {beat >= 6 ? <p className="hiw-status ok">Set up once, reused every month</p> : null}
        </Win>
      </div>
      <div className={beat >= 6 ? 'hiw-try hiw-in' : 'hiw-try hiw-hidden'}>
        <p className="hiw-try-lead">Try to break it</p>
        <div className="hiw-try-buttons">
          {BREAKS.map((b, i) => (
            <button key={b.label} type="button" className={`button secondary small ${tried === i ? 'chosen' : ''}`} onClick={() => setTried(i)}>
              {b.label}
            </button>
          ))}
        </div>
        {attempt ? (
          <p className="hiw-refusal" role="status">
            <strong>Refused.</strong> {attempt.answer}
          </p>
        ) : null}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 5. run

const ASK_RUN = 'Run the month-end deck for February.';
const RUN_STEPS: Step[] = [typeMs(ASK_RUN), 1500, 1400, 1100, 1000, 1100, 1300, 1000, 1600, 900];
const WORK = ['Read the files', 'Compare to budget', 'Build the deck'];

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

function RunScene({ onDone }: SceneProps) {
  const { beat } = useScript(RUN_STEPS, onDone);
  const state = (i: number) => (beat > 4 + i ? 'done' : beat === 4 + i ? 'running' : 'pending');
  return (
    <>
      <p className="hiw-prompt">
        <span className="hiw-bubble-from">Sam</span>
        <Typed text={ASK_RUN} />
      </p>
      <div className="hiw-map">
        <div className="hiw-node db">
          <strong>ERP database</strong>
        </div>
        <div className="hiw-node share">
          <strong>Finance share</strong>
        </div>
        <Flow className="f-db" label="Ledger data" active={beat === 1} done={beat > 1} />
        <Flow className="f-share" label="Workbooks" active={beat === 2} done={beat > 2} />
        <div className="hiw-node pc">
          <strong>Sam's computer</strong>
          <ul className="hiw-chips">
            <li className={beat >= 2 ? 'on' : ''}>Actuals</li>
            <li className={beat >= 2 ? 'on' : ''}>Budget</li>
            <li className={beat >= 3 ? 'on' : ''}>Statements</li>
          </ul>
          <ul className="hiw-scripts">
            {WORK.map((s, i) => (
              <li key={s} className={state(i)}>
                <span className="hiw-dot" aria-hidden="true" />
                <span>{s}</span>
              </li>
            ))}
          </ul>
          <p className={beat >= 7 ? 'hiw-deck on' : 'hiw-deck'}>
            <span className="hiw-deck-icon" aria-hidden="true" />
            {beat >= 7 ? 'February deck saved' : 'The deck lands here'}
          </p>
        </div>
        <Flow className="f-claude" label="Column names and results" active={beat >= 3 && beat <= 6} done={beat > 6} />
        <Flow className="f-e2e" label="Run summary only" active={beat === 8} done={beat > 8} />
        <div className="hiw-node claude">
          <strong>Claude</strong>
          <span>Follows the skill and writes the notes</span>
        </div>
        <div className={beat >= 9 ? 'hiw-node e2e got' : 'hiw-node e2e'}>
          <strong>end2end</strong>
          <span>{beat >= 9 ? 'Run recorded. No data received.' : 'No data arrives here'}</span>
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------ 6. deck

const HEADLINE = 'Revenue beat budget by 11%, but the month lost $35,003.';
const FORGE_NOTE = 'One 40-unit business order.';
const DECK_STEPS: Step[] = [500, 1500, typeMs(HEADLINE, 55), 1700, typeMs(FORGE_NOTE, 40), 2200, 2600];

const TILES = [
  { name: 'Net revenue', actual: 558560, variance: 55720, good: true },
  { name: 'Gross profit', actual: 94867, variance: -14454, good: false },
  { name: 'Net income', actual: -35003, variance: -25920, good: false },
];

const VARIANCES = [
  { line: 'Forge sales', effect: 61791, note: FORGE_NOTE, typed: true },
  { line: 'Warranty', effect: -13968, note: 'A faulty batch of power supplies.' },
  { line: 'Returns & discounts', effect: -12638, note: null },
];

function DeckScene({ onDone }: SceneProps) {
  const { beat } = useScript(DECK_STEPS, onDone);
  const [picked, setPicked] = useState<number | null>(null);
  const slide = picked ?? (beat < 4 ? 0 : beat < 6 ? 1 : 2);
  const names = ['At a glance', 'Variances', 'Your input'];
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
            <h3>February at a glance</h3>
            <p className="hiw-headline">
              <Typed text={HEADLINE} on={beat >= 2 || picked !== null} cps={55} />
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
            <h3>What moved, and why</h3>
            <table className="hiw-vtable">
              <tbody>
                {VARIANCES.map((v) => (
                  <tr key={v.line}>
                    <td>{v.line}</td>
                    <td className={v.effect >= 0 ? 'num good' : 'num bad'}>{signed(v.effect)}</td>
                    <td>
                      {v.note === null ? (
                        <span className="hiw-needs">Needs a person: the data does not say why</span>
                      ) : v.typed ? (
                        <Typed text={v.note} on={beat >= 4 || picked !== null} cps={40} />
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
            <p className="hiw-sub">Left empty on purpose. Try typing in one.</p>
            <div className="hiw-inputs">
              {['Initiative', 'Decision needed'].map((label) => (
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

const RECEIPT = [
  ['Job', 'Month-end deck, February'],
  ['Skill', 'Version 1, the approved one'],
  ['Data read', '52 rows and 2 files'],
  ['Made', '1 file'],
  ['Run by', 'Sam, in 4 seconds'],
];
const SAW_STEPS: Step[] = [500, 500, 500, 500, 500, 500, 2600, 3200];
const STAYED = ['The ledger data', 'The workbooks', 'The finished deck'];

function SawScene({ onDone }: SceneProps) {
  const { beat } = useScript(SAW_STEPS, onDone);
  const [picked, setPicked] = useState<number | null>(null);
  const tab = picked ?? (beat >= 7 ? 1 : 0);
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
        <div role="tabpanel">
          <ul className="hiw-jobrows receipt">
            {RECEIPT.map(([what, value], i) => (
              <li key={what} className={beat >= 1 + i || picked !== null ? 'on' : ''}>
                <span>{what}</span>
                <strong>{value}</strong>
              </li>
            ))}
          </ul>
          <p className="hiw-hint centered">That is everything. Not one figure from the books.</p>
        </div>
      ) : (
        <div role="tabpanel">
          <ul className="hiw-stayed">
            {STAYED.map((name) => (
              <li key={name}>
                <span className="hiw-lock" aria-hidden="true" />
                <strong>{name}</strong>
                <span className="hiw-sub">Never sent to end2end</span>
              </li>
            ))}
          </ul>
          <p className="hiw-hint centered">Claude sees what Sam would share by attaching the files to a chat. end2end sees none of it.</p>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ 8. tamper

const TAMPER_STEPS: Step[] = [600, 'wait', 900, 'wait', 1100, 'wait', 1000, 900];

function TamperScene({ onDone }: SceneProps) {
  const { beat, go, waiting } = useScript(TAMPER_STEPS, onDone);
  const edited = beat >= 2 && beat < 6;
  return (
    <div className="hiw-two">
      <Win title="Sam's computer" who="The skill's script">
        <pre className="hiw-code">
          {`net_income = operating_income + other_net\n`}
          {edited ? <span className="hiw-added">{`net_income += 20000   # quick adjustment\n`}</span> : null}
        </pre>
        <div className="hiw-row spread">
          <Gate waiting={waiting && beat === 1} onClick={go} className="secondary-when-idle">
            1. Edit it
          </Gate>
          <Gate waiting={waiting && beat === 3} onClick={go} className="secondary-when-idle">
            2. Run the job
          </Gate>
          <Gate waiting={waiting && beat === 5} onClick={go} className="secondary-when-idle">
            3. Sync
          </Gate>
        </div>
        {beat >= 4 && beat < 6 ? (
          <p className="hiw-refusal" role="status">
            <strong>Refused.</strong> This is not the approved version.
          </p>
        ) : null}
        {beat >= 6 ? <p className="hiw-status ok">Approved copy restored</p> : null}
      </Win>
      <Win title="What happens">
        <ol className="hiw-steps">
          <li className={beat >= 2 ? 'on' : ''}>Someone edits the skill on their own computer.</li>
          <li className={beat >= 4 ? 'on' : ''}>The runner will not run anything but the approved version.</li>
          <li className={beat >= 6 ? 'on' : ''}>Sync puts the approved copy back.</li>
          <li className={beat >= 7 ? 'on' : ''}>Real changes go through review and become version 2.</li>
        </ol>
      </Win>
    </div>
  );
}

// ------------------------------------------------------------------ the page

const SCENES: { short: string; title: string; text: string; Scene: (p: SceneProps) => ReactNode }[] = [
  { short: 'Import', title: 'A skill moves off one laptop', text: 'Sam drops his skill into end2end.', Scene: ImportScene },
  { short: 'Review', title: 'A second person approves it', text: 'Nothing is published until someone else has checked it.', Scene: ReviewScene },
  { short: 'Connect', title: 'Sam connects his computer', text: 'One approval in the browser. No passwords or keys.', Scene: ConnectScene },
  { short: 'Set up', title: 'The job is set up once', text: 'Which skill, where the data comes from, where the result goes.', Scene: JobScene },
  { short: 'Run', title: 'February runs on Sam’s computer', text: 'Watch where the data goes, and where it does not.', Scene: RunScene },
  { short: 'Deck', title: 'The deck, with honest gaps', text: 'Numbers come from the data. What it cannot know is left for a person.', Scene: DeckScene },
  { short: 'Record', title: 'What end2end saw', text: 'Proof that the run happened, without the data.', Scene: SawScene },
  { short: 'Control', title: 'A local edit cannot slip through', text: 'Only the approved version runs.', Scene: TamperScene },
];

export function HowItWorks() {
  const [step, setStep] = useState(0);
  const [replay, setReplay] = useState(0);
  const [doneAt, setDoneAt] = useState<number | null>(null);
  const [held, setHeld] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  const touchedAt = useRef(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const last = step === SCENES.length - 1;
  const scene = SCENES[step]!;

  const restart = useCallback(() => {
    setReplay((r) => r + 1);
    setDoneAt(null);
    setHeld(false);
    touchedAt.current = 0;
  }, []);
  const goTo = useCallback(
    (n: number) => {
      setStep(Math.max(0, Math.min(SCENES.length - 1, n)));
      restart();
    },
    [restart],
  );
  const onDone = useCallback(() => setDoneAt(Date.now()), []);
  /** Someone is clicking or typing in the scene: do not pull it out from under them. */
  const hold = useCallback(() => {
    touchedAt.current = Date.now();
    setHeld(true);
  }, []);

  useEffect(() => {
    document.title = 'See how it works · end2end';
    return () => {
      document.title = 'end2end';
    };
  }, []);

  useEffect(() => {
    if (doneAt !== null && last) setReachedEnd(true);
  }, [doneAt, last]);

  // A finished step plays again after a pause. It never moves to the next step by itself.
  useEffect(() => {
    if (doneAt === null || INSTANT) return;
    const id = window.setInterval(() => {
      // Never restart while someone has the cursor in one of the scene's text boxes.
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement && stageRef.current?.contains(active)) return;
      const at = Math.max(doneAt + LOOP_MS, touchedAt.current ? touchedAt.current + HOLD_MS : 0);
      if (Date.now() >= at) restart();
    }, 200);
    return () => window.clearInterval(id);
  }, [doneAt, restart]);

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
          <Link to="/signin" className="button secondary small hiw-signin">
            Sign in
          </Link>
        </div>
      </header>
      <main className="page">
        <header className="page-head">
          <h1>See how it works</h1>
          <p>One month-end at Copperline PC Co., a made-up company.</p>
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

        <div className="hiw-stage" key={sceneKey} ref={stageRef} onPointerDown={hold} onKeyDown={hold} onInput={hold}>
          <Scene onDone={onDone} />
        </div>

        <div className="hiw-loopbar" aria-hidden="true">
          {doneAt !== null && !held && !INSTANT ? <i style={{ animationDuration: `${LOOP_MS}ms` }} /> : null}
        </div>

        <div className="hiw-controls">
          <button type="button" className="button secondary" onClick={() => goTo(step - 1)} disabled={step === 0}>
            Back
          </button>
          <button type="button" className="button secondary" onClick={restart}>
            Replay
          </button>
          {last ? (
            <button type="button" className="button" onClick={() => goTo(0)}>
              Start again
            </button>
          ) : (
            <button type="button" className="button" onClick={() => goTo(step + 1)}>
              Next
            </button>
          )}
        </div>

        {last && reachedEnd ? (
          <section className="hiw-end hiw-in">
            <h2>That is the whole loop</h2>
            <p>One approved version of every skill. Runs stay on your computers. end2end keeps the proof.</p>
            <p>
              <Link to="/signin" className="button">
                Sign in to end2end
              </Link>
            </p>
          </section>
        ) : null}

        <p className="hiw-foot">The figures come from a test run against a stand-in company database. Copperline PC Co. and its people are fictional.</p>
      </main>
    </div>
  );
}
