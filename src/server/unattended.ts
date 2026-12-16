// Runs with nobody present. Two things live here: the keyless sign-in settings
// an admin enters once, and the check-ins from each machine that runs the
// unattended runner.
//
// The keyless settings are identifiers, not secrets. end2end stores no API key
// for the unattended runner and never calls the vendor on its behalf: the
// company's machine proves who it is to the vendor with a token from the
// company's own identity provider, and end2end is not part of that exchange.
import type { Session } from './auth.js';
import { type Db, audit, withTenant } from './db.js';
import { InputError, RefusedError } from './skills.js';

export interface Federation {
  vendor: 'anthropic' | 'openai';
  /** OpenAI only: the Workload Identity Provider created in the OpenAI Platform. */
  identity_provider_id?: string;
  identity_source: 'azure' | 'token_file';
  audience: string;
  identity_client_id: string;
  organization_id: string;
  federation_rule_id: string;
  service_account_id: string;
  workspace_id: string;
  model: string;
  updated_at?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Check what the admin typed, with a reason a person can act on for each field. */
export function validateFederation(input: Record<string, unknown>): Federation {
  const source = text(input.identity_source);
  if (source !== 'azure' && source !== 'token_file') throw new InputError('Choose how the runner machine proves who it is.');
  const audience = text(input.audience);
  const clientId = text(input.identity_client_id);
  if (source === 'azure') {
    if (!audience || audience.length > 200 || /\s/.test(audience)) throw new InputError('Give the audience: the app registration the machine asks Microsoft for a token for, such as api://1b2c3d4e-….');
    if (clientId && !UUID.test(clientId)) throw new InputError('The identity client ID should look like 1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901, or be left empty.');
  }
  // Anything that looks like a key is refused outright: this form must never become a place keys are kept.
  for (const v of Object.values(input)) {
    if (typeof v === 'string' && /sk-ant-|sk-proj-|sk-svcacct-|^sk-[A-Za-z0-9_-]{20,}/.test(v)) throw new RefusedError('That looks like an API key. Keyless sign-in stores no key: enter the IDs only.');
  }
  if (input.vendor === 'openai') {
    // OpenAI does not publish the shape of these IDs, so they are checked only for being one plain token.
    const id = (v: unknown) => /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,119}$/.test(text(v));
    const provider = text(input.identity_provider_id);
    if (!id(provider)) throw new InputError('Give the Workload Identity Provider ID from the OpenAI Platform.');
    const svc = text(input.service_account_id);
    if (!id(svc)) throw new InputError('Give the service account ID from the OpenAI Platform. The runner acts as this service account.');
    const openaiModel = text(input.model);
    if (!/^[a-z0-9][a-z0-9.-]{2,80}$/.test(openaiModel)) throw new InputError('Give the model the runner should use, such as gpt-5.2.');
    return {
      vendor: 'openai', identity_source: source, audience: source === 'azure' ? audience : '', identity_client_id: source === 'azure' ? clientId : '',
      organization_id: '', federation_rule_id: '', identity_provider_id: provider, service_account_id: svc, workspace_id: '', model: openaiModel,
    };
  }
  const organization = text(input.organization_id);
  if (!UUID.test(organization)) throw new InputError('The Anthropic organization ID should look like 1b2c3d4e-5f60-7182-93a4-b5c6d7e8f901.');
  const rule = text(input.federation_rule_id);
  if (!/^fdrl_[A-Za-z0-9_-]{4,80}$/.test(rule)) throw new InputError('The federation rule ID starts with fdrl_.');
  const account = text(input.service_account_id);
  if (account && !/^svac_[A-Za-z0-9_-]{4,80}$/.test(account)) throw new InputError('The service account ID starts with svac_, or can be left empty.');
  const workspace = text(input.workspace_id);
  if (workspace && !/^wrkspc_[A-Za-z0-9_-]{4,80}$/.test(workspace)) throw new InputError('The workspace ID starts with wrkspc_, or can be left empty when the rule covers one workspace.');
  const model = text(input.model);
  if (!/^[a-z0-9][a-z0-9.-]{2,80}$/.test(model)) throw new InputError('Give the model the runner should use, such as claude-sonnet-5-5.');
  return {
    vendor: 'anthropic', identity_source: source, audience: source === 'azure' ? audience : '', identity_client_id: source === 'azure' ? clientId : '',
    organization_id: organization.toLowerCase(), federation_rule_id: rule, service_account_id: account, workspace_id: workspace, model,
  };
}

const NAME = { anthropic: 'Claude (Anthropic API)', openai: 'ChatGPT (OpenAI API)' } as const;
export const isKeylessVendor = (v: unknown): v is Federation['vendor'] => v === 'anthropic' || v === 'openai';

export async function getFederation(db: Db, vendor: Federation['vendor'] = 'anthropic'): Promise<Federation | null> {
  const r = await db.query<Federation>(
    `select vendor, identity_source, audience, identity_client_id, organization_id, federation_rule_id, identity_provider_id, service_account_id, workspace_id, model, updated_at
       from vendor_federation where vendor = $1`,
    [vendor],
  );
  return r.rows[0] ?? null;
}

export async function saveFederation(session: Session, input: Record<string, unknown>): Promise<Federation> {
  const f = validateFederation(input);
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin') throw new RefusedError('Only an admin can set up keyless sign-in.');
    await db.query(
      `insert into vendor_federation (org_id, vendor, identity_source, audience, identity_client_id, organization_id, federation_rule_id,
                                      service_account_id, workspace_id, model, updated_by, identity_provider_id)
       values ($1, $11, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12)
       on conflict (org_id, vendor) do update set identity_source = excluded.identity_source, audience = excluded.audience,
         identity_client_id = excluded.identity_client_id, organization_id = excluded.organization_id, federation_rule_id = excluded.federation_rule_id,
         service_account_id = excluded.service_account_id, workspace_id = excluded.workspace_id, model = excluded.model,
         identity_provider_id = excluded.identity_provider_id, updated_by = excluded.updated_by, updated_at = now()`,
      [session.orgId, f.identity_source, f.audience, f.identity_client_id, f.organization_id, f.federation_rule_id, f.service_account_id, f.workspace_id, f.model, session.userId, f.vendor, f.identity_provider_id ?? ''],
    );
    await audit(db, {
      orgId: session.orgId, actorUserId: session.userId, action: 'vendor.keyless_saved', targetType: 'vendor', targetId: f.vendor, source: 'web',
      detail: { vendor: NAME[f.vendor], ...(f.vendor === 'openai' ? { provider: f.identity_provider_id } : { rule: f.federation_rule_id }), model: f.model, identity: f.identity_source === 'azure' ? 'Azure managed identity' : 'Identity token file' },
    });
    return f;
  });
}

export async function removeFederation(session: Session, vendor: Federation['vendor'] = 'anthropic'): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin') throw new RefusedError('Only an admin can remove keyless sign-in.');
    const gone = await db.query('delete from vendor_federation where vendor = $1', [vendor]);
    if (!gone.rowCount) return false;
    await audit(db, { orgId: session.orgId, actorUserId: session.userId, action: 'vendor.keyless_removed', targetType: 'vendor', targetId: vendor, source: 'web', detail: { vendor: NAME[vendor] } });
    return true;
  });
}

// ------------------------------------------------------------- check-ins

const short = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const when = (v: unknown) => {
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
};

const small = (v: unknown, min: number, max: number, otherwise: number) => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : otherwise);
const retryReported = (r: Record<string, unknown>) => ({ times: small(r.times, 0, 5, 0), wait_minutes: small(r.wait_minutes, 1, 720, 15) });

/** What a machine says about one job, so the website can show and change it. Kept to known fields, names and counts. */
function jobSettingsReported(s: Record<string, unknown>) {
  const may = (s.may ?? {}) as Record<string, unknown>;
  const sched = s.schedule && typeof s.schedule === 'object' ? (s.schedule as Record<string, unknown>) : null;
  return {
    schedule: sched
      ? { cadence: short(sched.cadence, 10), time: short(sched.time, 5), timezone: short(sched.timezone, 60), period: short(sched.period, 20), ...(Number.isInteger(sched.weekday) ? { weekday: sched.weekday } : {}), ...(Number.isInteger(sched.day) ? { day: sched.day } : {}) }
      : null,
    paused: s.paused === true,
    check: s.check === 'daily' || s.check === 'monthly' ? s.check : 'weekly',
    // What the job does after a failed run. A runner too old to say tries nothing again.
    ...(s.retry && typeof s.retry === 'object' ? { retry: retryReported(s.retry as Record<string, unknown>) } : {}),
    vendor: s.vendor === 'openai' ? 'openai' : 'anthropic',
    may: { schedule: may.schedule !== false, recipients: may.recipients === 'files' ? 'files' : may.recipients === false ? false : 'message' },
    web_rev: Number.isInteger(s.web_rev) ? (s.web_rev as number) : 0,
    web_refused: (Array.isArray(s.web_refused) ? s.web_refused : []).slice(0, 5).map((r) => short(r, 300)).filter(Boolean),
    tell: (Array.isArray(s.tell) ? s.tell : []).slice(0, 30).map((t) => {
      const o = (t ?? {}) as Record<string, unknown>;
      return {
        via: o.via === 'website' ? 'website' : 'machine', kind: o.kind === 'teams' ? 'teams' : 'email',
        on: (Array.isArray(o.on) ? o.on : []).filter((e) => e === 'success' || e === 'failure' || e === 'flag'),
        ...(Number.isInteger(o.people) ? { people: o.people } : {}), attach: o.attach === true,
      };
    }),
  };
}

/** A runner machine saying it is alive and what it has scheduled. Names and times only. */
export async function heartbeat(db: Db, ctx: { orgId: string; userId: string; computer: string }, body: Record<string, unknown>) {
  const computer = short(body.computer, 80) || ctx.computer;
  if (!computer) throw new InputError('A check-in needs the name of the machine.');
  const jobs = (Array.isArray(body.jobs) ? body.jobs : []).slice(0, 50).map((j) => {
    const o = (j ?? {}) as Record<string, unknown>;
    return {
      name: short(o.name, 80), skill: short(o.skill, 64), schedule: short(o.schedule, 120),
      next_run_at: when(o.next_run_at), last_run_at: when(o.last_run_at),
      last_status: o.last_status === 'succeeded' || o.last_status === 'failed' ? o.last_status : null,
      running: o.running === true,
      // A failed run waiting for another try: which try, out of how many, and when.
      ...(o.retry && typeof o.retry === 'object' && when((o.retry as Record<string, unknown>).at)
        ? { retry: { attempt: small((o.retry as Record<string, unknown>).attempt, 2, 20, 2), of: small((o.retry as Record<string, unknown>).of, 2, 20, 2), at: when((o.retry as Record<string, unknown>).at) } }
        : {}),
      ...(o.settings && typeof o.settings === 'object' ? { settings: jobSettingsReported(o.settings as Record<string, unknown>) } : {}),
    };
  }).filter((j) => j.name);
  // What the machine found when it compared the record here with the seal it keeps. Older runners send nothing.
  const rec = (body.record ?? {}) as Record<string, unknown>;
  const check = short(rec.check, 300) || null;
  const checkedAt = check ? when(rec.checked_at) : null;
  const seq = Number.isInteger(rec.seq) && Number(rec.seq) > 0 ? Number(rec.seq) : null;
  const before = (await db.query<{ record_check: string | null }>('select record_check from runners where computer = $1', [computer])).rows[0]?.record_check ?? null;
  await db.query(
    `insert into runners (org_id, user_id, computer, version, keyless, jobs, started_at, last_seen_at, record_check, record_checked_at, record_seq)
     values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, $10)
     on conflict (org_id, computer) do update set user_id = excluded.user_id, version = excluded.version, keyless = excluded.keyless,
       jobs = excluded.jobs, started_at = excluded.started_at, last_seen_at = now(),
       record_check = coalesce(excluded.record_check, runners.record_check),
       record_checked_at = coalesce(excluded.record_checked_at, runners.record_checked_at),
       record_seq = coalesce(excluded.record_seq, runners.record_seq)`,
    [ctx.orgId, ctx.userId, computer, short(body.version, 20), short(body.keyless, 300), JSON.stringify(jobs), when(body.started_at), check, checkedAt, seq],
  );
  // A machine saying the record no longer matches its seal goes on the record itself, once per finding.
  if (check && check !== 'ok' && check !== before) {
    await audit(db, { orgId: ctx.orgId, actorUserId: ctx.userId, action: 'record.mismatch_reported', targetType: 'org', targetId: ctx.orgId, source: 'runner', detail: { computer, finding: check } });
  }
  return { ok: true };
}

export async function listRunners(db: Db) {
  const r = await db.query(
    `select r.id, r.computer, r.version, r.keyless, r.jobs, r.started_at, r.last_seen_at, u.display_name as signed_in_by,
            r.record_check, r.record_checked_at, r.record_seq,
            extract(epoch from (now() - r.last_seen_at))::int as seconds_since_seen
       from runners r left join users u on u.id = r.user_id
      order by r.last_seen_at desc limit 50`,
  );
  return r.rows;
}

export async function forgetRunner(session: Session, id: string): Promise<boolean> {
  return withTenant(session.userId, session.orgId, async (db, role) => {
    if (role !== 'admin' && role !== 'maintainer') throw new RefusedError('Only an admin or maintainer can remove a runner machine from this list.');
    return Boolean((await db.query('delete from runners where id = $1', [id])).rowCount);
  });
}
