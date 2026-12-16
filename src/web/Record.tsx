import { useRef, useState } from 'react';
import { type Me, sendForJson, useJson } from './api';

interface RecordStatus {
  events: number;
  intact: boolean;
  broken_at: number | null;
  head_seq: number;
  head_hash: string;
  witnesses: { computer: string; record_check: string; record_checked_at: string; record_seq: number | null; seconds_since_check: number }[];
}

interface Seal {
  end2end_seal: 1;
  organization: string;
  events: number;
  head_seq: number;
  head_hash: string;
  sealed_at: string;
}

interface Verdict {
  verdict: 'matches' | 'different' | 'missing' | 'broken';
  message: string;
}

const since = (seconds: number) =>
  seconds < 90 ? 'just now' : seconds < 5400 ? `${Math.round(seconds / 60)} minutes ago` : seconds < 172_800 ? `${Math.round(seconds / 3600)} hours ago` : `${Math.round(seconds / 86_400)} days ago`;

const short = (hash: string) => `${hash.slice(0, 8)}…${hash.slice(-8)}`;

/** Is the record whole, and the tools that let the organization prove it without end2end. */
export function RecordPanel({ me }: { me: Me }) {
  const [tick, setTick] = useState(0);
  const status = useJson<RecordStatus>(`/api/record?n=${tick}`);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const canSeal = me.role === 'admin' || me.role === 'maintainer';

  async function takeSeal() {
    setBusy(true);
    setNote(null);
    try {
      const seal = await sendForJson<Seal>('POST', '/api/record/seal', {});
      const url = URL.createObjectURL(new Blob([JSON.stringify(seal, null, 2) + '\n'], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `end2end-seal-${seal.sealed_at.slice(0, 10)}-event-${seal.head_seq}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNote({ ok: true, text: `Seal saved for the first ${seal.head_seq} events. Keep the file somewhere end2end cannot reach.` });
      setTick((n) => n + 1);
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : 'The seal could not be taken.' });
    } finally {
      setBusy(false);
    }
  }

  async function checkSeal(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setNote(null);
    try {
      let seal: unknown;
      try {
        seal = JSON.parse(await file.text());
      } catch {
        throw new Error('That file is not an end2end seal.');
      }
      const v = await sendForJson<Verdict>('POST', '/api/record/check', seal);
      setNote({ ok: v.verdict === 'matches', text: v.message });
    } catch (err) {
      setNote({ ok: false, text: err instanceof Error ? err.message : 'The seal could not be checked.' });
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = '';
    }
  }

  if (status.state !== 'ready') return null;
  const s = status.data;
  // A record that was rewritten and re-fingerprinted agrees with itself. Only a seal kept outside can show it.
  const disputed = s.intact && s.witnesses.some((w) => w.record_check !== 'ok');
  return (
    <section className="record" aria-labelledby="record-h">
      <h2 id="record-h" className="visually-hidden">
        State of the record
      </h2>
      <dl className="facts">
        <div>
          <dt>Record</dt>
          <dd className={s.intact && !disputed ? 'pass' : 'fail'} role={s.intact && !disputed ? undefined : 'alert'}>
            {!s.intact ? `Broken at event ${s.broken_at}` : disputed ? 'Does not match a seal' : 'Intact'}
          </dd>
        </div>
        <div>
          <dt>Events</dt>
          <dd>{s.events.toLocaleString('en-US')}</dd>
        </div>
        <div>
          <dt>Newest fingerprint</dt>
          <dd className="mono" title={s.head_hash}>
            {s.events ? short(s.head_hash) : 'None yet'}
          </dd>
        </div>
      </dl>
      <p className="section-lead record-lead">
        {disputed
          ? 'The fingerprints here agree with each other, but a machine on your side holds a seal this record no longer matches. A record that is rewritten and then given new fingerprints looks whole from the inside. The seal kept outside is what shows it. Compare with your last evidence pack.'
          : s.intact
          ? 'Every event carries the fingerprint of the one before it, so changing or removing any event breaks every fingerprint after it. A seal is a small file holding the newest fingerprint. Kept on your side, it proves the record has not been rewritten, by anyone, end2end included.'
          : `Event ${s.broken_at} no longer matches its fingerprint. It, or an event before it, was changed after it was written. Compare with your last seal and your last evidence pack.`}
      </p>
      {s.witnesses.length ? (
        <ul className="witnesses" aria-label="Machines that keep seals for you">
          {s.witnesses.map((w) => (
            <li key={w.computer} className={w.record_check === 'ok' ? '' : 'fail'} role={w.record_check === 'ok' ? undefined : 'alert'}>
              {w.record_check === 'ok' ? (
                <>
                  <span className="mono">{w.computer}</span> keeps a seal every day on your side. Last check {since(w.seconds_since_check)}: the record matches
                  {w.record_seq ? `, through event ${w.record_seq.toLocaleString('en-US')}` : ''}.
                </>
              ) : (
                <>
                  <span className="mono">{w.computer}</span> reported {since(w.seconds_since_check)}: {w.record_check}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        {canSeal ? (
          <button type="button" className="button" disabled={busy || !s.intact} onClick={() => void takeSeal()}>
            Take a seal
          </button>
        ) : null}
        <button type="button" className="button secondary" disabled={busy} onClick={() => picker.current?.click()}>
          Check a seal
        </button>
        <input ref={picker} type="file" accept="application/json,.json" className="visually-hidden" aria-label="Seal file to check" tabIndex={-1} onChange={(e) => void checkSeal(e.currentTarget.files?.[0])} />
        {me.role === 'admin' && s.intact ? (
          <a className="button secondary" href="/api/record/evidence" download onClick={() => setTimeout(() => setTick((n) => n + 1), 1500)}>
            Download evidence pack
          </a>
        ) : null}
      </div>
      {note ? (
        <p className={`record-note ${note.ok ? 'pass' : 'fail'}`} role={note.ok ? 'status' : 'alert'}>
          {note.text}
        </p>
      ) : null}
    </section>
  );
}
