// This machine as an independent witness of end2end's activity record.
//
// Once a day it takes a seal (the newest fingerprint of the record) and keeps
// it in a file here, where end2end cannot reach. Before taking a new one it
// asks end2end what fingerprint it now holds for the event sealed last time,
// and compares the two itself. A record that was rewritten or cut short cannot
// match a seal taken earlier.
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { api } from './auth.js';
import { dir, exists } from './store.js';

export interface KeptSeal {
  end2end_seal: 1;
  organization: string;
  organization_id: string;
  events: number;
  head_seq: number;
  head_hash: string;
  sealed_at: string;
}

export interface Witnessed {
  /** "ok", or what was found, in plain words. */
  check: string;
  checked_at: string;
  /** The newest event this machine holds a seal for. */
  seq: number | null;
}

export const sealsFile = () => path.join(dir('record'), 'seals.jsonl');

export function keptSeals(): KeptSeal[] {
  if (!exists(sealsFile())) return [];
  return readFileSync(sealsFile(), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        const s = JSON.parse(l) as KeptSeal;
        return s.end2end_seal === 1 && Number.isInteger(s.head_seq) && typeof s.head_hash === 'string' ? [s] : [];
      } catch {
        return [];
      }
    });
}

let last: Witnessed | null = null;
export const lastWitnessed = () => last;

/** Compare the record at end2end with the last seal kept here, then keep a new seal. Once a day unless forced. */
export async function witness(force = false, now = new Date()): Promise<Witnessed | null> {
  const seals = keptSeals();
  const prior = seals.at(-1) ?? null;
  const every = Number(process.env.END2END_WITNESS_MS) || 86_400_000;
  if (!force && last && now.getTime() - new Date(last.checked_at).getTime() < every) return last;
  const res = await api('/runner/record/seal', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prior_seq: prior?.head_seq ?? null }) });
  if (!res.ok) return last;
  const out = (await res.json()) as { seal: KeptSeal; intact: boolean; broken_at: number | null; prior: { seq: number; hash: string | null } | null };
  const day = prior?.sealed_at.slice(0, 10);
  let check = 'ok';
  if (prior && out.seal.organization_id !== prior.organization_id) {
    check = `This machine's seals are for a different organization (${prior.organization}). They were left untouched.`;
  } else if (prior && (!out.prior || out.prior.hash === null)) {
    check = `end2end's record no longer holds event ${prior.head_seq}, which this machine sealed on ${day}. Events have been removed.`;
  } else if (prior && out.prior!.hash !== prior.head_hash) {
    check = `Event ${prior.head_seq} at end2end no longer has the fingerprint this machine sealed on ${day}. The record has been rewritten.`;
  } else if (!out.intact) {
    check = `end2end's own check says its record is broken at event ${out.broken_at}.`;
  }
  // A new seal is kept only when the record still agrees with the last one, so the file never vouches for a rewritten record.
  if (check === 'ok') appendFileSync(sealsFile(), JSON.stringify(out.seal) + '\n', { mode: 0o600 });
  last = { check, checked_at: now.toISOString(), seq: check === 'ok' ? out.seal.head_seq : prior?.head_seq ?? null };
  return last;
}
