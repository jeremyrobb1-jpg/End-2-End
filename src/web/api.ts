import { useEffect, useState } from 'react';

export interface Me {
  user: { id: string; email: string; display_name: string };
  org: { id: string; name: string; slug: string };
  role: string;
}

export interface AuthState {
  signedIn: boolean;
  setupNeeded: boolean;
  mustChangePassword: boolean;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  status: string;
  tags: string[];
  updated_at: string;
  owner: string | null;
  team_id: string | null;
  team: string | null;
  published_version: number | null;
  pending: number;
  warnings: number;
  run_access: 'everyone' | 'restricted';
  can_run: boolean;
  run_teams: string[];
  run_people: number;
}

export interface SkillAccess {
  run_access: 'everyone' | 'restricted';
  teams: { id: string; name: string; members: number }[];
  people: { id: string; name: string; email: string }[];
  allowed: number;
  members: number;
}

export interface Review {
  skill_id: string;
  name: string;
  published_version: number | null;
  number: number;
  message: string;
  created_at: string;
  file_count: number;
  author_user_id: string | null;
  author: string | null;
}

export interface FileDiff {
  path: string;
  change: 'added' | 'removed' | 'changed';
  note: string | null;
  hunks: { oldStart: number; newStart: number; lines: string[] }[];
}

export interface VersionDiff {
  from: number;
  to: number;
  files: FileDiff[];
  unchanged: number;
}

export type VersionStatus = 'pending' | 'approved' | 'rejected' | 'superseded';

export const STATUS_LABEL: Record<string, string> = { active: 'Active', draft: 'Draft', deprecated: 'Deprecated' };

export interface SkillDetail {
  skill: {
    id: string;
    name: string;
    description: string;
    status: string;
    tags: string[];
    created_at: string;
    updated_at: string;
    owner_user_id: string | null;
    owner: string | null;
    team_id: string | null;
    team: string | null;
    published_version: number | null;
  };
  versions: {
    number: number;
    message: string;
    created_at: string;
    file_count: number;
    total_bytes: string;
    status: VersionStatus;
    rollback_of: number | null;
    author_user_id: string | null;
    author: string | null;
    reviewer: string | null;
    reviewed_at: string | null;
    review_note: string;
    warnings: number;
  }[];
  shownVersion: number;
  files: { path: string; size: number; sha256: string }[];
  findings: Finding[];
  connections: CatalogConnection[];
  deployments: Deployment[];
  access: SkillAccess;
  canRun: boolean;
  canRead: boolean;
  canEdit: boolean;
  canPropose: boolean;
  canReview: boolean;
  requireSecondApprover: boolean;
  me: string;
}

export interface FileView {
  path: string;
  size: number;
  binary: boolean;
  text: string | null;
  truncated: boolean;
}

export interface Finding {
  path: string;
  line: number | null;
  rule: string;
  message: string;
}

export type ImportOutcome =
  | { kind: 'imported'; skillId: string; name: string; version: number; changed: boolean; fileCount: number; totalBytes: number }
  | { kind: 'secrets'; skill: string; findings: Finding[] };

export interface Member {
  id: string;
  display_name: string;
  email: string;
  role: string;
  created_at: string;
  team_ids: string[];
  owned_skills: number;
}

export interface Team {
  id: string;
  name: string;
  created_at: string;
  member_ids: string[];
  skills: number;
}

export interface CatalogConnection {
  id: string;
  name: string;
  address: string;
  notes: string;
  skills?: number;
}

export type Vendor = 'anthropic' | 'openai';
export const VENDOR_LABEL: Record<Vendor, string> = { anthropic: 'Claude (Anthropic API)', openai: 'ChatGPT (OpenAI API)' };

export interface VendorAccount {
  vendor: Vendor;
  key_hint: string;
  auto_deploy: boolean;
  auto_test_new: boolean;
  tracked_models: string[];
  judge_model: string | null;
  seen_models: string[];
  last_checked_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface VendorList {
  available: boolean;
  vendors: Vendor[];
  accounts: VendorAccount[];
}

export type DeployState = 'in_sync' | 'drifted' | 'missing' | 'error';

export interface Deployment {
  vendor: Vendor;
  deployed_version: number;
  published_version: number | null;
  state: DeployState;
  detail: string;
  deployed_at: string;
  checked_at: string;
}

export interface SkillTest {
  id: string;
  name: string;
  prompt: string;
  must_include: string[];
  must_not_include: string[];
  golden: string | null;
  created_at: string;
  created_by: string | null;
}

export type RunStatus = 'running' | 'pass' | 'changed' | 'failed' | 'no_golden' | 'error';

export interface TestRun {
  id: string;
  test_id: string;
  vendor: Vendor;
  model: string;
  skill_version: number;
  trigger: 'manual' | 'new_model' | 'new_version';
  status: RunStatus;
  output: string | null;
  differences: string[];
  error: string | null;
  acknowledged: boolean;
  started_at: string;
  finished_at: string | null;
}

export interface Attention {
  deployments: {
    skill_id: string;
    name: string;
    vendor: Vendor;
    state: DeployState;
    detail: string;
    deployed_version: number;
    published_version: number | null;
    checked_at: string;
  }[];
  runs: {
    id: string;
    vendor: Vendor;
    model: string;
    status: RunStatus;
    trigger: string;
    differences: string[];
    error: string | null;
    skill_version: number;
    finished_at: string | null;
    test: string;
    skill_id: string;
    skill: string;
  }[];
}

export const RUN_LABEL: Record<RunStatus, { label: string; tone: string }> = {
  running: { label: 'Running', tone: 'muted' },
  pass: { label: 'Pass', tone: 'pass' },
  changed: { label: 'Changed', tone: 'waiting' },
  failed: { label: 'Failed', tone: 'fail' },
  no_golden: { label: 'No golden answer yet', tone: 'muted' },
  error: { label: 'Could not run', tone: 'fail' },
};

export interface JobRun {
  id: string;
  skill_id: string | null;
  skill_name: string;
  skill_version: number;
  published_version: number | null;
  matches_published: boolean;
  job_name: string;
  period: string | null;
  status: 'succeeded' | 'failed';
  started_at: string;
  duration_ms: number;
  computer: string;
  sources: { name: string; kind: string; rows: number | null }[];
  outputs: string[];
  error: string | null;
  person: string | null;
  trigger: 'person' | 'schedule';
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  flags: Finding[];
  notified: Notice[];
  /** Which try of a scheduled run this was, out of how many. 1 of 1 for a run a person started. */
  attempt: number;
  tries: number;
  /** When the machine said it would try again after this failure, and whether that try has been reported since. */
  retry_at: string | null;
  retried: boolean;
}

/** That the runner machine told people, by which road and to how many. end2end holds no addresses. */
export interface Notice {
  kind: 'teams' | 'email';
  ok: boolean;
  to?: number;
  attached?: number;
}

/** One thing a health check or a run found: a flag is for someone to look at, a note is a change that may be fine. */
export interface Finding {
  kind: 'data' | 'model' | 'skill' | 'reference' | 'delivery';
  level: 'flag' | 'note';
  text: string;
}

export interface JobCheck {
  id: string;
  job_name: string;
  skill_name: string;
  computer: string;
  status: 'ok' | 'flagged';
  trigger: 'schedule' | 'person';
  compared_with: string | null;
  findings: Finding[];
  checked_at: string;
  seconds_since_check: number;
  checks_kept: number;
  flagged_since: string | null;
  notified: Notice[];
}

/** The IDs for signing in to Claude with no API key. Identifiers only. */
export interface Keyless {
  vendor: 'anthropic' | 'openai';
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

/** A machine running the unattended runner, as it last checked in. */
export interface RunnerMachine {
  id: string;
  computer: string;
  version: string;
  keyless: string;
  started_at: string | null;
  last_seen_at: string;
  seconds_since_seen: number;
  signed_in_by: string | null;
  record_check: string | null;
  record_checked_at: string | null;
  record_seq: string | null;
  jobs: {
    name: string; skill: string; schedule: string; next_run_at: string | null; last_run_at: string | null; last_status: 'succeeded' | 'failed' | null; running: boolean;
    /** A failed run that is waiting for another try. */
    retry?: { attempt: number; of: number; at: string };
    /** What the machine says the job is set to, and what it lets the website change. Older runners send none. */
    settings?: {
      schedule: { cadence: string; time: string; timezone: string; period: string; weekday?: number; day?: number } | null;
      paused: boolean;
      check: 'daily' | 'weekly' | 'monthly';
      /** What the job does after a failed scheduled run. Runners before 0.8.0 do not say, and try nothing again. */
      retry?: { times: number; wait_minutes: number };
      vendor: 'anthropic' | 'openai';
      may: { schedule: boolean; recipients: 'message' | 'files' | false };
      web_rev: number;
      web_refused: string[];
      tell: { via: 'machine' | 'website'; kind: 'teams' | 'email'; on: string[]; people?: number; attach: boolean }[];
    };
  }[];
}

export interface AuditEvent {
  id: string;
  seq: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  source: string;
  detail: Record<string, unknown>;
  created_at: string;
  actor: string | null;
}

export interface Health {
  ok: boolean;
  database: string;
  isolation?: { roleIsSafe: boolean; unprotectedTables: string[] };
}

export type Loaded<T> = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; data: T };

/** Fetch JSON once on mount. `acceptStatus` lets a page read a non-2xx body (the health check returns 503 with details). */
export function useJson<T>(url: string, acceptStatus: number[] = []): Loaded<T> {
  const [result, setResult] = useState<Loaded<T>>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    fetch(url)
      .then(async (res) => {
        if (!res.ok && !acceptStatus.includes(res.status)) throw new Error(`The server answered ${res.status}.`);
        return (await res.json()) as T;
      })
      .then((data) => !cancelled && setResult({ state: 'ready', data }))
      .catch((err: Error) => !cancelled && setResult({ state: 'error', message: err.message }));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);
  return result;
}

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export const formatWhen = (iso: string) => dateTime.format(new Date(iso));

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

async function errorFrom(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error ?? `The server answered ${res.status}.`);
}

async function sendJson(method: string, url: string, body: unknown): Promise<void> {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw await errorFrom(res);
}

/** Like postJson, for the few calls whose answer the page needs. */
export async function sendForJson<T>(method: string, url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

export const postJson = (url: string, body: unknown) => sendJson('POST', url, body);
export const patchJson = (url: string, body: unknown) => sendJson('PATCH', url, body);
export const deleteJson = (url: string) => sendJson('DELETE', url, {});
export const putJson = (url: string, body: unknown) => sendJson('PUT', url, body);

export async function importArchive(archive: Uint8Array, acknowledge: boolean): Promise<ImportOutcome> {
  const res = await fetch(`/api/skills/import${acknowledge ? '?acknowledge=1' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: archive as Uint8Array<ArrayBuffer>,
  });
  if (res.status === 422) {
    const body = (await res.json()) as { skill: string; findings: Finding[] };
    return { kind: 'secrets', skill: body.skill, findings: body.findings };
  }
  if (!res.ok) throw await errorFrom(res);
  return { kind: 'imported', ...((await res.json()) as Omit<Extract<ImportOutcome, { kind: 'imported' }>, 'kind'>) };
}
