// Ten ways to show, at a glance, what end2end does. Each is one drawing that
// plays once, holds for five seconds and starts again. The homepage shows one
// of them; /hero-options shows all ten side by side for choosing.
import { type CSSProperties, type ReactNode, useEffect, useState } from 'react';

const REDUCED = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const W = 760;
const H = 340;

/** Step through a drawing: each entry is how long that step lasts. The last step holds, then it starts over. */
function usePhase(steps: number[], hold = 5000): number {
  const last = steps.length;
  const [p, setP] = useState(REDUCED ? last : 0);
  useEffect(() => {
    if (REDUCED) return;
    const t = window.setTimeout(() => setP(p >= last ? 0 : p + 1), p >= last ? hold : steps[p]);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p]);
  return p;
}

const cls = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' ');
const at = (x: number, y: number, extra = ''): CSSProperties => ({ transform: `translate(${x}px, ${y}px) ${extra}`.trim() });

function Stage({ label, phase, last, children }: { label: string; phase: number; last: number; children: ReactNode }) {
  return (
    <div className="hv" role="img" aria-label={label} data-done={phase >= last ? 'true' : 'false'}>
      <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
        {children}
      </svg>
    </div>
  );
}

function Box(props: { x: number; y: number; w: number; h: number; title: string; sub?: string; kind?: string | false; on?: boolean; badge?: boolean }) {
  const { x, y, w, h, title, sub, kind, on = true, badge } = props;
  const cx = x + w / 2;
  return (
    <g className={cls('hv-fade', on && 'on')}>
      <rect x={x} y={y} width={w} height={h} rx={6} className={cls('hv-box', kind)} />
      <text x={cx} y={sub ? y + h / 2 - 4 : y + h / 2 + 5} textAnchor="middle" className="hv-title">
        {title}
      </text>
      {sub ? (
        <text x={cx} y={y + h / 2 + 15} textAnchor="middle" className="hv-sub">
          {sub}
        </text>
      ) : null}
      <path d={`M${x + w - 24} ${y + 14} l5 5 l9 -10`} className={cls('hv-tick hv-fade', badge && 'on')} />
    </g>
  );
}

/** A small labelled pill that slides between places. */
function Token({ x, y, label, show, kind }: { x: number; y: number; label: string; show: boolean; kind?: string }) {
  return (
    <g className="hv-move" style={{ ...at(x, y), opacity: show ? 1 : 0 }}>
      <rect x={-88} y={-18} width={176} height={36} rx={18} className={cls('hv-box', kind ?? 'accent')} />
      <text x={0} y={5} textAnchor="middle" className="hv-sub hv-ink">
        {label}
      </text>
    </g>
  );
}

// 1 ------------------------------------------------------------------- the hub

function HubHero() {
  const p = usePhase([700, 1100, 1100, 1000]);
  const doors = [
    { y: 40, title: 'Claude', sub: 'in chat' },
    { y: 142, title: 'ChatGPT', sub: 'in chat' },
    { y: 244, title: 'Your machine', sub: 'on a schedule' },
  ];
  return (
    <Stage phase={p} last={4} label="One approved library in the middle. Your team feeds it. Claude, ChatGPT and your own machine all use the same version, and only names, counts and times come back.">
      <line x1={200} y1={170} x2={290} y2={170} className={cls('hv-line', p >= 1 && 'live')} />
      {doors.map((d) => (
        <line key={d.title} x1={470} y1={170} x2={560} y2={d.y + 28} className={cls('hv-line', p >= 2 && 'live')} />
      ))}
      <path d="M645 300 C 640 328, 400 312, 380 216" className={cls('hv-line dashed hv-fade', p >= 4 && 'on')} />
      <Box x={30} y={142} w={170} h={56} title="Your team" sub="writes and reviews" />
      <Box x={290} y={125} w={180} h={90} title="end2end" sub="one approved library" kind="accent" />
      {doors.map((d) => (
        <Box key={d.title} x={560} y={d.y} w={170} h={56} title={d.title} sub={d.sub} kind={p >= 3 && 'ok'} badge={p >= 3} />
      ))}
      <circle r={6} className="hv-dot hv-move" style={{ ...at(p >= 1 ? 290 : 200, 170), opacity: p === 1 ? 1 : 0 }} />
      {doors.map((d) => (
        <circle key={d.title} r={6} className="hv-dot hv-move" style={{ ...at(p >= 2 ? 560 : 470, p >= 2 ? d.y + 28 : 170), opacity: p >= 2 ? 1 : 0 }} />
      ))}
      <text x={30} y={300} className={cls('hv-sub hv-fade', p >= 4 && 'on')}>
        Back come names, counts and times.
      </text>
      <text x={30} y={320} className={cls('hv-sub hv-fade', p >= 4 && 'on')}>
        Never your data.
      </text>
    </Stage>
  );
}

// 2 --------------------------------------------------------- scattered to one

const COPIES = [
  { label: 'close checklist v2', x: 118, y: 62, r: -8 },
  { label: 'close checklist FINAL', x: 372, y: 44, r: 4 },
  { label: 'Copy of close checklist', x: 628, y: 70, r: -5 },
  { label: 'close checklist (Sam)', x: 108, y: 196, r: 6 },
  { label: 'close-checklist-new', x: 646, y: 206, r: 8 },
  { label: 'checklist v3 old', x: 236, y: 290, r: -6 },
  { label: 'close checklist v2 (1)', x: 520, y: 292, r: 5 },
];

function ScatterHero() {
  const p = usePhase([500, 1900, 1100, 900]);
  return (
    <Stage phase={p} last={4} label="Seven loose copies of the same skill, each with a different name, pull together into one approved version.">
      {COPIES.map((c) => (
        <g key={c.label} className="hv-move slow" style={{ ...(p >= 2 ? at(380, 170) : at(c.x, c.y, `rotate(${c.r}deg)`)), opacity: p >= 1 && p < 3 ? 1 : 0 }}>
          <rect x={-92} y={-18} width={184} height={36} rx={6} className="hv-box" />
          <text x={0} y={5} textAnchor="middle" className="hv-sub hv-ink">
            {c.label}
          </text>
        </g>
      ))}
      <Box x={250} y={120} w={260} h={100} title="close-checklist" sub="Version 4, approved" kind="accent" on={p >= 3} badge={p >= 3} />
      <text x={380} y={262} textAnchor="middle" className={cls('hv-big hv-fade', p >= 4 && 'on')}>
        Seven copies become one approved version.
      </text>
    </Stage>
  );
}

// 3 ------------------------------------------------------------------ the loop

const STOPS = [
  { title: 'Import', sub: 'a skill folder', x: 380, y: 55 },
  { title: 'Review', sub: 'see what changed', x: 618, y: 134 },
  { title: 'Publish', sub: 'one approved version', x: 527, y: 263 },
  { title: 'Run', sub: 'on a schedule', x: 233, y: 263 },
  { title: 'Record', sub: 'who, what, when', x: 142, y: 134 },
];

function LoopHero() {
  const p = usePhase([600, 950, 950, 950, 950, 950]);
  return (
    <Stage phase={p} last={6} label="A loop of five stops: import a skill, review it, publish one approved version, run it on a schedule, record who did what. Then it runs again.">
      <ellipse cx={380} cy={160} rx={250} ry={112} className={cls('hv-line', p >= 6 && 'live')} />
      {STOPS.map((s, i) => (
        <Box key={s.title} x={s.x - 78} y={s.y - 27} w={156} h={54} title={s.title} sub={s.sub} kind={p - 1 === i ? 'accent' : p - 1 > i && 'ok'} badge={p - 1 > i} />
      ))}
      <text x={380} y={158} textAnchor="middle" className="hv-big">
        One loop for every skill
      </text>
      <text x={380} y={182} textAnchor="middle" className={cls('hv-sub hv-fade', p >= 6 && 'on')}>
        Next month it runs again, by itself.
      </text>
    </Stage>
  );
}

// 4 ----------------------------------------------------------------- the lanes

function LanesHero() {
  const p = usePhase([700, 1300, 1300, 1300, 1300]);
  const lane = [136, 380, 624];
  return (
    <Stage phase={p} last={5} label="Three places side by side: end2end, your machine and your AI account. The approved skill goes to your machine. Your data stays there. Only a summary of names, counts and times goes back to end2end.">
      <line x1={258} y1={20} x2={258} y2={320} className="hv-line dashed" />
      <line x1={502} y1={20} x2={502} y2={320} className="hv-line dashed" />
      {[
        ['end2end', 'holds the skills'],
        ['Your machine', 'holds your data'],
        ['Your AI account', 'does the thinking'],
      ].map(([title, sub], i) => (
        <g key={title}>
          <text x={lane[i]} y={44} textAnchor="middle" className="hv-big">
            {title}
          </text>
          <text x={lane[i]} y={66} textAnchor="middle" className="hv-sub">
            {sub}
          </text>
        </g>
      ))}
      {/* end2end keeps the skill; what travels is a copy of the approved version. */}
      <g style={at(lane[0]!, 118)}>
        <rect x={-88} y={-18} width={176} height={36} rx={18} className="hv-box" />
        <text x={0} y={5} textAnchor="middle" className="hv-sub">
          The approved skill
        </text>
      </g>
      <Token x={p >= 2 ? lane[1]! : lane[0]!} y={118} label="The approved skill" show={p >= 1} />
      <Token x={lane[1]!} y={174} label="Your data stays here" show={p >= 3} kind="ok" />
      <Token x={p >= 4 ? lane[2]! : lane[1]!} y={230} label="The task" show={p >= 4} />
      <Token x={p >= 5 ? lane[0]! : lane[1]!} y={286} label="Names, counts, times" show={p >= 5} />
    </Stage>
  );
}

// 5 ---------------------------------------------- the same version everywhere

function EverywhereHero() {
  const p = usePhase([900, 1100, 500, 500, 500, 500, 700]);
  const places = ['Claude', 'ChatGPT', "Sam's PC", 'Company server'];
  return (
    <Stage phase={p} last={7} label="A reviewer approves version 4 of a skill. Claude, ChatGPT, a staff PC and the company server each move from version 3 to version 4, one after another.">
      {places.map((name, i) => (
        <line key={name} x1={380} y1={94} x2={110 + i * 180} y2={190} className={cls('hv-line', p >= 3 + i && 'live')} />
      ))}
      <Box x={230} y={30} w={300} h={64} title="close-checklist" sub={p >= 1 ? 'Version 4, approved by Dana' : 'Version 3'} kind="accent" badge={p >= 1} />
      {places.map((name, i) => (
        <Box key={name} x={30 + i * 180} y={190} w={160} h={84} title={name} sub={p >= 3 + i ? 'Version 4' : 'Version 3'} kind={p >= 3 + i && 'ok'} badge={p >= 3 + i} />
      ))}
      <text x={380} y={318} textAnchor="middle" className={cls('hv-big hv-fade', p >= 7 && 'on')}>
        Approve once. Everyone runs the new version.
      </text>
    </Stage>
  );
}

// 6 ---------------------------------------------------- a year of month-ends

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function YearHero() {
  const p = usePhase([700, ...MONTHS.map(() => 260), 800]);
  const ran = Math.max(0, Math.min(12, p - 1));
  return (
    <Stage phase={p} last={14} label="Twelve months in a row. The month-end job runs on day 3 of each one, at 6 in the morning, with nobody at the desk. Twelve of twelve ran.">
      <text x={380} y={62} textAnchor="middle" className="hv-big">
        Day 3 of every month, 06:00
      </text>
      <text x={380} y={86} textAnchor="middle" className="hv-sub">
        Nobody at the desk. Every staff computer off.
      </text>
      {MONTHS.map((m, i) => (
        <g key={m}>
          <rect x={24 + i * 60} y={120} width={52} height={70} rx={6} className={cls('hv-box', ran > i && 'ok')} />
          <text x={50 + i * 60} y={144} textAnchor="middle" className="hv-sub">
            {m}
          </text>
          <path d={`M${40 + i * 60} 166 l7 7 l13 -15`} className={cls('hv-tick hv-fade', ran > i && 'on')} />
        </g>
      ))}
      <text x={380} y={248} textAnchor="middle" className="hv-number">
        {ran} of 12 ran
      </text>
      <text x={380} y={290} textAnchor="middle" className={cls('hv-sub hv-fade', p >= 14 && 'on')}>
        The work happens. Nobody has to remember it.
      </text>
    </Stage>
  );
}

// 7 ---------------------------------------------------------- three numbers

function CountDown({ from, active }: { from: number; active: boolean }) {
  const [n, setN] = useState(REDUCED ? 0 : from);
  useEffect(() => {
    if (REDUCED) return;
    if (!active) return void setN(from);
    const started = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - started) / 1500);
      setN(Math.round(from * (1 - t) ** 3));
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [active, from]);
  return <>{n.toLocaleString('en-US')}</>;
}

function NumbersHero() {
  const p = usePhase([500, 900, 900, 2300]);
  const col = [130, 380, 630];
  return (
    <Stage phase={p} last={4} label="One approved library. Two assistants, Claude and ChatGPT. Zero rows of your data on our servers.">
      <line x1={255} y1={70} x2={255} y2={270} className="hv-line" />
      <line x1={505} y1={70} x2={505} y2={270} className="hv-line" />
      <g className={cls('hv-fade', p >= 1 && 'on')}>
        <text x={col[0]} y={178} textAnchor="middle" className="hv-huge">
          1
        </text>
        <text x={col[0]} y={222} textAnchor="middle" className="hv-title">
          approved library
        </text>
        <text x={col[0]} y={244} textAnchor="middle" className="hv-sub">
          for the whole company
        </text>
      </g>
      <g className={cls('hv-fade', p >= 2 && 'on')}>
        <text x={col[1]} y={178} textAnchor="middle" className="hv-huge">
          2
        </text>
        <text x={col[1]} y={222} textAnchor="middle" className="hv-title">
          assistants
        </text>
        <text x={col[1]} y={244} textAnchor="middle" className="hv-sub">
          Claude and ChatGPT
        </text>
      </g>
      <g className={cls('hv-fade', p >= 3 && 'on')}>
        <text x={col[2]} y={178} textAnchor="middle" className="hv-huge hv-accent">
          <CountDown from={48210} active={p >= 3} />
        </text>
        <text x={col[2]} y={222} textAnchor="middle" className="hv-title">
          rows of your data
        </text>
        <text x={col[2]} y={244} textAnchor="middle" className="hv-sub">
          on our servers
        </text>
      </g>
    </Stage>
  );
}

// 8 ------------------------------------------------------------ one sentence

const SAME_FOR = ['Claude', 'ChatGPT', 'the month-end run', 'the audit file'];

function SentenceHero() {
  const p = usePhase([1700, 1700, 1700]);
  return (
    <Stage phase={p} last={3} label="One approved skill, the same for Claude, for ChatGPT, for the month-end run and for the audit file.">
      <text x={380} y={132} textAnchor="middle" className="hv-statement">
        One approved skill, the same for
      </text>
      {SAME_FOR.map((word, i) => (
        <text key={word} x={380} y={196} textAnchor="middle" className="hv-statement hv-accent hv-move" style={{ ...at(0, i === p ? 0 : i < p ? -22 : 22), opacity: i === p ? 1 : 0 }}>
          {word}
        </text>
      ))}
      <text x={380} y={262} textAnchor="middle" className="hv-sub">
        Reviewed once. Used everywhere. Recorded every time.
      </text>
    </Stage>
  );
}

// 9 ------------------------------------------------------------------ the gate

function GateHero() {
  const p = usePhase([600, 1200, 1300, 1200, 900]);
  return (
    <Stage phase={p} last={5} label="A change from anyone stops at review. Once a reviewer approves it, it becomes the published version. Nothing is published until someone has reviewed it.">
      <line x1={190} y1={150} x2={300} y2={150} className={cls('hv-line', p >= 1 && 'live')} />
      <line x1={460} y1={150} x2={570} y2={150} className={cls('hv-line', p >= 4 && 'live')} />
      <Box x={40} y={120} w={150} h={60} title="A change" sub="from anyone" />
      <Box x={300} y={105} w={160} h={90} title="Review" sub={p >= 3 ? 'Approved by Dana' : p >= 2 ? 'Waiting for a reviewer' : 'Every change stops here'} kind={p >= 3 ? 'ok' : p >= 2 && 'accent'} badge={p >= 3} />
      <Box x={570} y={120} w={150} h={60} title="Published" sub={p >= 4 ? 'Version 4' : 'Version 3'} kind={p >= 4 && 'ok'} badge={p >= 4} />
      <line x1={470} y1={126} x2={470} y2={174} className={cls('hv-bar hv-fade', p < 3 && 'on')} />
      <circle r={8} className="hv-dot hv-move" style={{ ...at(p >= 4 ? 570 : p >= 1 ? 300 : 190, 150), opacity: p >= 1 && p < 5 ? 1 : 0 }} />
      <text x={380} y={262} textAnchor="middle" className={cls('hv-big hv-fade', p >= 5 && 'on')}>
        Nothing is published until someone has reviewed it.
      </text>
    </Stage>
  );
}

// 10 ----------------------------------------------------------- what changed

const WATCH = [
  ['A new model is released', 'Saved tests run again'],
  ['A skill is edited behind your back', 'Flagged for review'],
  ['A runner machine goes quiet', 'Shown as not responding'],
];

function WatchHero() {
  const p = usePhase([600, 900, 800, 900, 800, 900, 800]);
  return (
    <Stage phase={p} last={7} label="Things change, and you hear about it. A new model is released: saved tests run again. A skill is edited behind your back: it is flagged for review. A runner machine goes quiet: it is shown as not responding.">
      <text x={380} y={46} textAnchor="middle" className="hv-big">
        Things change. You hear about it.
      </text>
      {WATCH.map(([event, answer], i) => {
        const y = 76 + i * 84;
        return (
          <g key={event}>
            <line x1={320} y1={y + 30} x2={440} y2={y + 30} className={cls('hv-line', p >= 3 + i * 2 - 1 && 'live')} />
            <Box x={40} y={y} w={280} h={60} title={event!} on={p >= 1 + i * 2} />
            <Box x={440} y={y} w={280} h={60} title={answer!} kind="ok" on={p >= 2 + i * 2} badge={p >= 2 + i * 2} />
          </g>
        );
      })}
    </Stage>
  );
}

export const HEROES: { name: string; says: string; Hero: () => ReactNode }[] = [
  { name: 'The hub', says: 'One library in the middle. Everything else plugs into it.', Hero: HubHero },
  { name: 'Scattered to one', says: 'The problem and the fix: many loose copies become one approved version.', Hero: ScatterHero },
  { name: 'The loop', says: 'The life of a skill, from import to record, round and round.', Hero: LoopHero },
  { name: 'Three places', says: 'What crosses the line between end2end, your machine and your AI account, and what never does.', Hero: LanesHero },
  { name: 'The same version everywhere', says: 'Approve once, and every place people run the skill moves to the new version.', Hero: EverywhereHero },
  { name: 'A year of month-ends', says: 'The job runs every month by itself, with nobody there.', Hero: YearHero },
  { name: 'Three numbers', says: 'The whole pitch as three figures.', Hero: NumbersHero },
  { name: 'One sentence', says: 'No drawing at all: one line of type that changes its last words.', Hero: SentenceHero },
  { name: 'The gate', says: 'Every change stops at review before it is published.', Hero: GateHero },
  { name: 'What changed', says: 'end2end notices when something moves, and tells you.', Hero: WatchHero },
];

/** Which drawing the homepage shows when nobody has asked for a particular one. */
export const DEFAULT_HERO = 1;
