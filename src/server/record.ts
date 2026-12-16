// The activity record as evidence. Every event carries the fingerprint of the
// one before it (migration 012), so this module can say whether the record is
// intact, hand an organization a seal to keep on its own side, check a seal
// taken earlier, and pack the whole record so an auditor can verify it without
// trusting end2end.
import { strToU8, zipSync } from 'fflate';
import { type Db, audit } from './db.js';
import { InputError, RefusedError } from './skills.js';

export interface RecordStatus {
  events: number;
  intact: boolean;
  broken_at: number | null;
  head_seq: number;
  head_hash: string;
}

export async function recordStatus(db: Db): Promise<RecordStatus> {
  const r = (await db.query<{ events: string; intact: boolean; broken_at: string | null; head_seq: string; head_hash: string }>('select * from app.audit_verify()')).rows[0]!;
  return { events: Number(r.events), intact: r.intact, broken_at: r.broken_at === null ? null : Number(r.broken_at), head_seq: Number(r.head_seq), head_hash: r.head_hash };
}

export interface Seal {
  end2end_seal: 1;
  organization: string;
  organization_id: string;
  events: number;
  head_seq: number;
  head_hash: string;
  sealed_at: string;
}

const orgName = async (db: Db, orgId: string) => (await db.query<{ name: string }>('select name from orgs where id = $1', [orgId])).rows[0]?.name ?? '';

/** A seal is the newest fingerprint and how many events stand behind it. Kept by the organization, outside end2end. */
export async function makeSeal(db: Db, ctx: { orgId: string; userId: string }, role: string): Promise<Seal> {
  if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only an admin or maintainer can take a seal of the record.');
  // Taking a seal is itself recorded, and the seal covers that event too.
  await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'record.sealed', targetType: 'org', targetId: ctx.orgId, source: 'web' });
  const s = await recordStatus(db);
  if (!s.intact) throw new RefusedError(`The record is broken at event ${s.broken_at}, so it cannot be sealed.`);
  return { end2end_seal: 1, organization: await orgName(db, ctx.orgId), organization_id: ctx.orgId, events: s.events, head_seq: s.head_seq, head_hash: s.head_hash, sealed_at: new Date().toISOString() };
}

/**
 * What a runner machine needs to be an independent witness: a fresh seal, and the fingerprint
 * end2end now holds for the event that machine sealed last time. The machine compares the two
 * itself, against a file end2end cannot reach.
 */
export async function witnessSeal(db: Db, ctx: { orgId: string; userId: string; computer: string }, body: unknown) {
  const prior = Number((body as { prior_seq?: unknown } | null)?.prior_seq);
  const asked = Number.isInteger(prior) && prior > 0;
  await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'record.sealed', targetType: 'org', targetId: ctx.orgId, source: 'runner', detail: { computer: ctx.computer || 'runner machine' } });
  const s = await recordStatus(db);
  const held = asked ? (await db.query<{ hash: string }>('select hash from audit_events where seq = $1', [prior])).rows[0]?.hash ?? null : null;
  const seal: Seal = { end2end_seal: 1, organization: await orgName(db, ctx.orgId), organization_id: ctx.orgId, events: s.events, head_seq: s.head_seq, head_hash: s.head_hash, sealed_at: new Date().toISOString() };
  return { seal, intact: s.intact, broken_at: s.broken_at, prior: asked ? { seq: prior, hash: held } : null };
}

/** The runner machines keeping seals for this organization, and what each found at its last check. */
export async function witnesses(db: Db) {
  return (
    await db.query<{ computer: string; record_check: string; record_checked_at: Date; record_seq: string | null; seconds_since_check: number }>(
      `select computer, record_check, record_checked_at, record_seq, extract(epoch from (now() - record_checked_at))::int as seconds_since_check
         from runners where record_check is not null and record_checked_at is not null order by record_checked_at desc limit 20`,
    )
  ).rows.map((r) => ({ ...r, record_seq: r.record_seq === null ? null : Number(r.record_seq) }));
}

export type SealVerdict = 'matches' | 'different' | 'missing' | 'broken';

/** Does the record still contain, unchanged, everything a seal covered? */
export async function checkSeal(db: Db, orgId: string, input: unknown): Promise<{ verdict: SealVerdict; message: string; sealed_events: number; events_now: number }> {
  const seal = (input ?? {}) as Partial<Seal>;
  const seq = Number(seal.head_seq);
  if (seal.end2end_seal !== 1 || !Number.isInteger(seq) || seq < 1 || typeof seal.head_hash !== 'string' || !/^[0-9a-f]{64}$/.test(seal.head_hash)) {
    throw new InputError('That file is not an end2end seal.');
  }
  if (seal.organization_id !== orgId) throw new RefusedError('That seal belongs to a different organization.');
  const now = await recordStatus(db);
  const at = (await db.query<{ hash: string }>('select hash from audit_events where seq = $1', [seq])).rows[0];
  const when = typeof seal.sealed_at === 'string' && !Number.isNaN(new Date(seal.sealed_at).getTime()) ? new Date(seal.sealed_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'the time it was taken';
  const out = (verdict: SealVerdict, message: string) => ({ verdict, message, sealed_events: seq, events_now: now.events });
  if (!at) return out('missing', `The seal covers ${seq} events, but the record now holds only ${now.events}. Events have been removed since ${when}.`);
  if (at.hash !== seal.head_hash) return out('different', `Event ${seq} no longer has the fingerprint in the seal. The record up to ${when} has been rewritten.`);
  if (!now.intact && now.broken_at !== null && now.broken_at <= seq) return out('broken', `The record is broken at event ${now.broken_at}, which this seal covers. Something before ${when} was changed.`);
  return out('matches', `Nothing in the first ${seq} events has been changed or removed since ${when}. ${now.events - seq} events have been added since.`);
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const VERIFY = `# Checks an end2end evidence pack without end2end. Needs Python 3 and nothing else.
# Run it in the unpacked folder:  python3 verify.py
import hashlib, json, sys

previous = "0" * 64
expected = 1
count = 0
for raw in open("chain.jsonl", encoding="utf-8"):
    if not raw.strip():
        continue
    event = json.loads(raw)
    count += 1
    problem = None
    if event["seq"] != expected:
        problem = "is out of order: an event is missing or was moved"
    elif event["prev_hash"] != previous:
        problem = "does not point at the event before it"
    elif not event["line"].startswith(previous + "|" + str(expected) + "|"):
        problem = "has text that does not belong at this place in the record"
    elif hashlib.sha256(event["line"].encode("utf-8")).hexdigest() != event["hash"]:
        problem = "has been changed: its text does not give its fingerprint"
    if problem:
        print("FAILED: event %d %s." % (expected, problem))
        sys.exit(1)
    previous = event["hash"]
    expected += 1

seal = json.load(open("seal.json", encoding="utf-8"))
if seal["head_seq"] != count or seal["head_hash"] != previous:
    print("FAILED: the record does not end where the seal in this pack says it does.")
    sys.exit(1)
print("OK: %d events, each one locked to the one before it. Newest fingerprint: %s" % (count, previous))
`;

const README = (seal: Seal) => `end2end evidence pack
Organization: ${seal.organization}
Taken: ${seal.sealed_at}
Events: ${seal.events}

What is in this pack
  events.csv   Every event in the activity record: who did what, to what, through what, and when.
  chain.jsonl  The same events as the exact text that was fingerprinted, with each fingerprint.
  seal.json    The newest fingerprint and the number of events at the moment this pack was made.
  verify.py    A short script that checks the pack. It does not contact end2end.

How the record is protected
  Each event's fingerprint is the SHA-256 of its text, and its text begins with the fingerprint
  of the event before it. Changing, removing or inserting any event changes every fingerprint
  after it. Keep seal.json. If the record is ever rebuilt, it cannot match a seal taken earlier.

How to check it
  1. Unpack this folder.
  2. Run:  python3 verify.py
  3. To check one event by hand, take its "line" from chain.jsonl, compute its SHA-256, and
     compare with its "hash". The line holds the event's own details, so it can be read
     against the same row in events.csv.
`;

/** The whole record, with what an auditor needs to verify it alone. */
export async function evidencePack(db: Db, ctx: { orgId: string; userId: string }, role: string): Promise<{ name: string; zip: Uint8Array }> {
  if (role !== 'admin') throw new RefusedError('Only an admin can download the evidence pack.');
  // The download is recorded first, so the pack contains the event of its own making.
  await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'record.exported', targetType: 'org', targetId: ctx.orgId, source: 'web', detail: { report: 'evidence pack' } });
  const status = await recordStatus(db);
  if (!status.intact) throw new RefusedError(`The record is broken at event ${status.broken_at}. An evidence pack cannot be made from a broken record.`);
  const rows = (
    await db.query<{ seq: string; prev_hash: string; hash: string; line: string; created_at: Date; actor: string | null; action: string; source: string; target_type: string | null; target_id: string | null; detail: unknown }>(
      `select a.seq, a.prev_hash, a.hash, app.audit_line(a.prev_hash, a.seq, a) as line, a.created_at, u.display_name as actor,
              a.action, a.source, a.target_type, a.target_id, a.detail
         from audit_events a left join users u on u.id = a.actor_user_id
        order by a.seq`,
    )
  ).rows;
  const seal: Seal = { end2end_seal: 1, organization: await orgName(db, ctx.orgId), organization_id: ctx.orgId, events: status.events, head_seq: status.head_seq, head_hash: status.head_hash, sealed_at: new Date().toISOString() };
  const events = [['Event', 'When (UTC)', 'Who', 'Action', 'Through', 'Target type', 'Target id', 'Detail', 'Fingerprint'], ...rows.map((r) => [r.seq, r.created_at.toISOString(), r.actor ?? '', r.action, r.source, r.target_type ?? '', r.target_id ?? '', JSON.stringify(r.detail), r.hash])]
    .map((line) => line.map(csvCell).join(','))
    .join('\r\n');
  const chain = rows.map((r) => JSON.stringify({ seq: Number(r.seq), prev_hash: r.prev_hash, hash: r.hash, line: r.line })).join('\n');
  const folder = `end2end-evidence-${seal.sealed_at.slice(0, 10)}`;
  return {
    name: `${folder}.zip`,
    zip: zipSync({ [`${folder}/README.txt`]: strToU8(README(seal)), [`${folder}/events.csv`]: strToU8(events + '\r\n'), [`${folder}/chain.jsonl`]: strToU8(chain + '\n'), [`${folder}/seal.json`]: strToU8(JSON.stringify(seal, null, 2) + '\n'), [`${folder}/verify.py`]: strToU8(VERIFY) }),
  };
}
