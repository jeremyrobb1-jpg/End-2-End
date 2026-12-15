// The homepage's story, told as one scene that changes as the page scrolls:
// skills scattered and unowned, then gathered into one library, then running by
// themselves on a machine the company manages. The scene is drawn from a single
// number, how far through the story the reader is, so it can also be shown as
// three still pictures for people who have asked for less motion.
import { type CSSProperties, useEffect, useRef, useState } from 'react';

const REDUCED = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const clamp = (x: number) => Math.max(0, Math.min(1, x));
/** 0 before a, 1 after b, a smooth ease between. */
const ease = (x: number, a: number, b: number) => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

// The library's columns. Each one answers a question nobody could answer before.
const COLS = [
  { label: 'Skill', x: 0, w: 250 },
  { label: 'Owner', x: 250, w: 140 },
  { label: 'Version', x: 390, w: 110 },
  { label: 'Approved by', x: 500, w: 150 },
  { label: 'Who can run it', x: 650, w: 130 },
  { label: 'Last run', x: 780, w: 120 },
];
const HEAD = 44;
const ROW = 56;

const SKILLS = [
  { messy: 'close checklist FINAL (2).zip', where: "On Sam's laptop", clean: 'close-checklist', cells: ['Sam Rivera', 'Version 4', 'Dana Okafor', 'Finance team', '3 Dec, 06:00'], from: [-76, -40, -7] },
  { messy: 'variance prompt - copy.docx', where: 'Pasted in a chat thread', clean: 'variance-commentary', cells: ['Lee Chen', 'Version 2', 'Dana Okafor', 'Controllers', '3 Dec, 06:02'], from: [306, -86, 5] },
  { messy: 'bank rec skill v3 OLD', where: 'On the shared drive, twice', clean: 'bank-reconciliation', cells: ['Priya Nair', 'Version 7', 'Sam Rivera', 'Accounting', '1 Dec, 07:30'], from: [650, -34, -4] },
  { messy: 'month end deck (Sam).skill', where: 'An email attachment', clean: 'month-end-deck', cells: ['Sam Rivera', 'Version 3', 'Dana Okafor', 'Finance team', '3 Dec, 06:03'], from: [70, 318, 6] },
  { messy: 'accruals_new_new.md', where: "On somebody's desktop", clean: 'accruals-review', cells: ['Lee Chen', 'Version 1', '', 'Nobody yet', 'Has not run'], from: [540, 344, -6] },
] as const;

// The same skill again under another name. Each copy folds into its original's row and is gone.
const COPIES = [
  { messy: 'close checklist FINAL.zip', where: 'In the Downloads folder', row: 0, from: [196, 176, 9] },
  { messy: 'bank rec skill v2', where: 'Also on the shared drive', row: 2, from: [708, 372, -5] },
  { messy: 'month end deck NEW.skill', where: 'Forwarded by email', row: 3, from: [-78, 366, 4] },
] as const;

const QUESTIONS = [
  { text: 'Who owns this one?', kind: 'chat', who: 'Lee', col: 1, from: [760, 110, 3] },
  { text: 'Which version did we use in March?', kind: 'chat', who: 'Priya', col: 2, from: [-74, 120, -3] },
  { text: 'Who approved this??', kind: 'note', who: '', col: 3, from: [400, 128, -8] },
  { text: 'Can the interns run it?', kind: 'chat', who: 'Sam', col: 4, from: [318, 370, 4] },
  { text: 'Did it even run last month?', kind: 'note', who: '', col: 5, from: [716, 250, 7] },
] as const;

const MISSING = [
  { text: 'No owner', at: [176, 30, -4] },
  { text: 'No version history', at: [548, 52, 3] },
  { text: 'Never reviewed', at: [-30, 236, 5] },
  { text: 'No record of what ran', at: [470, 262, -3] },
] as const;

const place = (x: number, y: number, rotate = 0, scale = 1): CSSProperties => ({ transform: `translate(${x}px, ${y}px) rotate(${rotate}deg) scale(${scale})` });

/** The whole scene at one moment. p runs from 0 (messy) through 1 (organized) to 2 (mature). */
export function Scene({ p }: { p: number }) {
  const gather = ease(p, 0.05, 0.95);
  const settle = ease(p, 1.05, 1.9);
  const table = ease(p, 0.5, 0.9);
  const mature = ease(p, 1.4, 1.85);
  return (
    <div className="story-stage">
      {/* The library: first a mess, then a table, then the small "end2end" half of the last picture. */}
      <div className="story-lib" style={{ transform: `translate(${mix(0, -66, settle)}px, ${mix(0, 44, settle)}px) scale(${mix(1, 0.5, settle)})` }}>
        <div className="story-frame" style={{ opacity: table }}>
          {COLS.map((c) => (
            <span key={c.label} className="story-th" style={{ left: c.x, width: c.w, opacity: ease(p, 0.7, 1) }}>
              {c.label}
            </span>
          ))}
          {SKILLS.map((s, i) => (
            <div key={s.clean} className="story-tr" style={{ top: HEAD + i * ROW }}>
              {s.cells.map((cell, k) => (
                <span key={k} className={`story-td${k === 2 && !cell ? ' waiting' : ''}`} style={{ left: COLS[k + 1]!.x, width: COLS[k + 1]!.w, opacity: ease(p, 0.66 + i * 0.03, 0.96) }}>
                  {k === 2 && !cell ? 'Waiting for review' : cell}
                </span>
              ))}
            </div>
          ))}
        </div>
        {MISSING.map((m) => (
          <span key={m.text} className="story-missing" style={{ ...place(m.at[0], m.at[1], m.at[2]), opacity: 1 - ease(p, 0.08, 0.4) }}>
            {m.text}
          </span>
        ))}
        {QUESTIONS.map((q) => (
          <div
            key={q.text}
            className={`story-q ${q.kind}`}
            style={{ ...place(mix(q.from[0], COLS[q.col]!.x + 4, gather), mix(q.from[1], 2, gather), mix(q.from[2], 0, gather), mix(1, 0.72, gather)), opacity: 1 - ease(p, 0.5, 0.82) }}
          >
            {q.who ? <span className="story-q-who">{q.who}</span> : null}
            {q.text}
          </div>
        ))}
        {COPIES.map((c) => (
          <div key={c.messy} className="story-file" style={{ ...place(mix(c.from[0], 8, gather), mix(c.from[1], HEAD + c.row * ROW + 3, gather), mix(c.from[2], 0, gather)), opacity: 1 - ease(p, 0.42, 0.74) }}>
            <span className="story-file-bg" />
            <span className="story-file-messy">
              <span className="story-file-name">{c.messy}</span>
              <span className="story-file-where">{c.where}</span>
            </span>
          </div>
        ))}
        {SKILLS.map((s, i) => (
          <div key={s.clean} className="story-file" style={place(mix(s.from[0], 8, gather), mix(s.from[1], HEAD + i * ROW + 3, gather), mix(s.from[2], 0, gather))}>
            <span className="story-file-bg" style={{ opacity: 1 - ease(p, 0.6, 0.92) }} />
            <span className="story-file-messy" style={{ opacity: 1 - ease(p, 0.36, 0.58) }}>
              <span className="story-file-name">{s.messy}</span>
              <span className="story-file-where">{s.where}</span>
            </span>
            <span className="story-file-clean" style={{ opacity: ease(p, 0.52, 0.78) }}>
              {s.clean}
            </span>
          </div>
        ))}
      </div>

      {/* The last picture: what is allowed across the line, and what stays where it is. */}
      <div className="story-mature" style={{ opacity: mature, visibility: mature === 0 ? 'hidden' : 'visible' }}>
        <p className="story-side-label" style={{ left: 20, top: 110 }}>
          <strong>end2end</strong>
          <span>keeps the skills and the record</span>
        </p>
        <div className="story-gate">
          <span>Approved skills only</span>
        </div>
        <div className="story-machine">
          <p className="story-side-label">
            <strong>A machine your company manages</strong>
            <span>Your data stays on this side</span>
          </p>
          <div className="story-sources">
            <div>
              <strong>General ledger</strong>
              <span>Read where it lives</span>
            </div>
            <div>
              <strong>Finance shared drive</strong>
              <span>Read where it lives</span>
            </div>
          </div>
          <p className="story-clock">
            <strong>Day 3 of every month, 06:00</strong>
            <span>Runs by itself. Nobody has to be at a desk.</span>
          </p>
          <div className="story-result" style={{ opacity: ease(p, 1.82, 1.98) }}>
            <strong>2026-11 month-end review.pptx</strong>
            <span>Saved to your folder</span>
          </div>
        </div>
        <div className="story-pill ok" style={place(mix(40, 602, ease(p, 1.5, 1.9)), 318)}>
          month-end-deck, version 3
        </div>
        <div className="story-pill stopped" style={place(mix(40, 250, ease(p, 1.5, 1.82)), 384)}>
          accruals-review, not approved
        </div>
        <p className="story-stopped" style={{ opacity: ease(p, 1.8, 1.97) }}>
          Not approved, so it does not run.
        </p>
        <p className="story-back" style={{ opacity: ease(p, 1.75, 1.98) }}>
          Back to end2end go names, counts and times. It never reads your data.
        </p>
      </div>
    </div>
  );
}

const ACTS = [
  {
    name: 'Messy',
    title: 'Today, skills are everywhere and nobody is in charge',
    text: 'Files on laptops, prompts in chats, three copies of the same thing. No owner, no versions, no sign-off, no record.',
  },
  {
    name: 'Organized',
    title: 'One library, like GitHub for your skills',
    text: 'Every skill gets an owner, a version history, a reviewer and a written procedure. The questions nobody could answer become columns.',
  },
  {
    name: 'Mature',
    title: 'Only approved skills run, by themselves, inside your walls',
    text: 'They run on a schedule on a machine your company manages, right next to your data. end2end keeps the record and never reads the data.',
  },
];

function Caption({ act, p }: { act: number; p?: number }) {
  return (
    <div className="story-caption">
      <ol className="story-rail" aria-hidden={p === undefined ? undefined : 'true'}>
        {ACTS.map((a, i) => (
          <li key={a.name} className={i === act ? 'now' : i < act ? 'past' : ''}>
            {i + 1}. {a.name}
          </li>
        ))}
      </ol>
      {p !== undefined ? (
        <div className="story-progress" aria-hidden="true">
          <span style={{ width: `${(p / 2) * 100}%` }} />
        </div>
      ) : null}
      <div className="story-words">
        {ACTS.map((a, i) => (
          <div key={a.name} className={i === act ? 'now' : ''} aria-hidden={i === act ? undefined : 'true'}>
            <h2>{a.title}</h2>
            <p>{a.text}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

/** How far through the story a scroll position is. Each act rests for a while before the next one starts. */
const storyAt = (done: number) => (done < 0.08 ? 0 : done < 0.42 ? (done - 0.08) / 0.34 : done < 0.56 ? 1 : done < 0.9 ? 1 + (done - 0.56) / 0.34 : 2);

// On a window much taller than the scene (a phone held upright shows this site about 2,200 units tall),
// pinning one scene would leave it adrift in empty space. There the three acts are laid one under
// another, and each assembles itself as it comes into view.
const isTall = () => window.innerHeight > 1150 || window.innerHeight > window.innerWidth;
type Mode = 'pinned' | 'stacked' | 'still';
// What each stacked picture shows before it plays: the second starts as the mess, the third as the tidy library.
const STACK_FROM = [0, 0, 1];
const PLAY_MS = 2200;

export function Story() {
  const outer = useRef<HTMLDivElement>(null);
  const pin = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<Mode>(() => (REDUCED ? 'still' : isTall() ? 'stacked' : 'pinned'));
  const [p, setP] = useState(0);
  const [stack, setStack] = useState(STACK_FROM);
  useEffect(() => {
    if (REDUCED) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const next: Mode = isTall() ? 'stacked' : 'pinned';
      setMode(next);
      if (!outer.current) return;
      if (next === 'pinned') {
        if (!pin.current) return;
        const box = outer.current.getBoundingClientRect();
        const top = parseFloat(getComputedStyle(pin.current).top) || 0;
        const travel = box.height - pin.current.offsetHeight;
        setP(storyAt(clamp((top - box.top) / travel)));
        return;
      }
    };
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    return () => {
      window.removeEventListener('scroll', queue);
      window.removeEventListener('resize', queue);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // Stacked: each picture plays once, by itself, when most of it has come into view.
  useEffect(() => {
    if (mode !== 'stacked' || !outer.current) return;
    const stages = [...outer.current.querySelectorAll<HTMLElement>('.story-stage')];
    const played = new Set<number>();
    const frames: number[] = [];
    const watcher = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const i = stages.indexOf(entry.target as HTMLElement);
          if (i < 1 || !entry.isIntersecting || played.has(i)) continue;
          played.add(i);
          const started = performance.now() + 500;
          const step = (now: number) => {
            const t = clamp((now - started) / PLAY_MS);
            setStack((at) => at.map((x, k) => (k === i ? mix(STACK_FROM[i]!, i, t) : x)));
            if (t < 1) frames[i] = requestAnimationFrame(step);
          };
          frames[i] = requestAnimationFrame(step);
        }
      },
      { threshold: 0.6 },
    );
    stages.forEach((el) => watcher.observe(el));
    return () => {
      watcher.disconnect();
      frames.forEach((f) => cancelAnimationFrame(f));
    };
  }, [mode]);

  // Stacked, or less motion asked for: three pictures, one under another.
  if (mode !== 'pinned') {
    return (
      <div className={`story ${mode}`} ref={outer} data-p={mode === 'stacked' ? stack.map((x) => x.toFixed(2)).join(' ') : undefined}>
        {ACTS.map((a, i) => (
          <section key={a.name} className="story-pin" aria-label={a.name}>
            <Caption act={i} />
            <Scene p={mode === 'still' ? i : stack[i]!} />
          </section>
        ))}
      </div>
    );
  }
  const act = p < 0.5 ? 0 : p < 1.5 ? 1 : 2;
  return (
    <div className="story" ref={outer} data-p={p.toFixed(3)}>
      <div className="story-pin" ref={pin}>
        <Caption act={act} p={p} />
        <Scene p={p} />
      </div>
    </div>
  );
}
