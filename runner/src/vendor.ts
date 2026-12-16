// Signing in to the AI vendor with no API key. The machine asks the company's
// own identity provider for a short-lived token that says which machine it is,
// hands that to the vendor, and gets back a vendor token that expires on its
// own. Nothing long-lived is stored here, in end2end, or anywhere else.
import { readFileSync } from 'node:fs';
import { api } from './auth.js';
import { Refused, needsAPerson } from './store.js';

export type Vendor = 'anthropic' | 'openai';
/** What people call each one. */
export const aiName = (vendor: Vendor | undefined) => (vendor === 'openai' ? 'ChatGPT' : 'Claude');

export interface Keyless {
  vendor: Vendor;
  /** OpenAI only: the Workload Identity Provider an admin created in the OpenAI Platform. */
  identity_provider_id?: string;
  identity_source: 'azure' | 'token_file';
  audience: string;
  identity_client_id: string;
  organization_id: string;
  federation_rule_id: string;
  service_account_id: string;
  workspace_id: string;
  model: string;
}

const env = (name: string) => (process.env[name] ?? '').trim();
const vendorBase = () => (env('ANTHROPIC_BASE_URL') || 'https://api.anthropic.com').replace(/\/+$/, '');
const openaiBase = () => (env('OPENAI_BASE_URL') || 'https://api.openai.com').replace(/\/+$/, '');
const openaiAuth = () => env('OPENAI_AUTH_URL') || 'https://auth.openai.com/oauth/token';

export class KeylessRefused extends Refused {}

/** The IDs an admin entered in end2end. They are identifiers; none of them opens anything by itself. */
export async function keylessSettings(vendor: Vendor = 'anthropic'): Promise<Keyless> {
  const res = await api(vendor === 'openai' ? '/runner/vendor?vendor=openai' : '/runner/vendor');
  if (res.status === 404) throw needsAPerson(new KeylessRefused(`Keyless sign-in${vendor === 'openai' ? ' to ChatGPT' : ''} is not set up yet. An admin fills it in on end2end under Admin settings, Vendors.`));
  if (!res.ok) throw new Refused(`end2end answered ${res.status} when asked for the keyless settings.`);
  return { vendor, ...((await res.json()) as Omit<Keyless, 'vendor'>) };
}

const looksLikeJwt = (t: string) => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t);

/** Ask the machine's own identity provider who this machine is. */
async function identityToken(k: Keyless): Promise<string> {
  if (k.identity_source === 'token_file') {
    const file = env('END2END_IDENTITY_TOKEN_FILE') || env('ANTHROPIC_IDENTITY_TOKEN_FILE');
    if (!file) throw new KeylessRefused('This machine has no identity token file. Set END2END_IDENTITY_TOKEN_FILE to the file your identity provider writes this machine\'s token to.');
    let token: string;
    try {
      token = readFileSync(file, 'utf8').trim();
    } catch {
      throw new KeylessRefused(`The identity token file ${file} could not be read.`);
    }
    if (!looksLikeJwt(token)) throw new KeylessRefused(`The identity token file ${file} does not hold a signed identity token.`);
    return token;
  }
  // Azure: the machine's managed identity. App Service and Functions publish an endpoint; virtual machines use the metadata service.
  const endpoint = env('IDENTITY_ENDPOINT');
  const url = new URL(endpoint || env('END2END_IMDS_URL') || 'http://169.254.169.254/metadata/identity/oauth2/token');
  url.searchParams.set('api-version', endpoint ? '2019-08-01' : '2018-02-01');
  url.searchParams.set('resource', k.audience);
  if (k.identity_client_id) url.searchParams.set('client_id', k.identity_client_id);
  let res: Response;
  try {
    res = await fetch(url, { headers: endpoint ? { 'X-IDENTITY-HEADER': env('IDENTITY_HEADER') } : { Metadata: 'true' }, signal: AbortSignal.timeout(8000) });
  } catch {
    throw new KeylessRefused('This machine could not reach Azure\'s identity service. It answers only on an Azure machine that has a managed identity switched on.');
  }
  const body = (await res.json().catch(() => null)) as { access_token?: string; error_description?: string } | null;
  if (!res.ok || !body?.access_token) {
    const said = typeof body?.error_description === 'string' ? ` Azure said: ${body.error_description.split('\n')[0]!.slice(0, 200)}` : '';
    throw new KeylessRefused(`Azure did not give this machine an identity token (${res.status}). Check that the machine has a managed identity and that the audience in end2end matches the app registration.${said}`);
  }
  return body.access_token;
}

let held: { token: string; expiresAt: number; for: string } | null = null;

/** A vendor token that is still good for at least two minutes, fetching a new one when it is not. */
export async function vendorToken(k: Keyless, fresh = false): Promise<{ token: string; expires_in_seconds: number }> {
  const who = [k.vendor, k.organization_id, k.federation_rule_id, k.identity_provider_id ?? '', k.service_account_id, k.workspace_id].join('|');
  if (!fresh && held && held.for === who && held.expiresAt - Date.now() > 120_000) return { token: held.token, expires_in_seconds: Math.round((held.expiresAt - Date.now()) / 1000) };
  const assertion = await identityToken(k);
  if (k.vendor === 'openai') {
    // OpenAI: a standard token exchange. The machine's identity token goes in, a token good for at most an hour comes out.
    let ex: Response;
    try {
      ex = await fetch(openaiAuth(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', subject_token: assertion,
          identity_provider_id: k.identity_provider_id, service_account_id: k.service_account_id,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new KeylessRefused('ChatGPT\'s sign-in service could not be reached. Check that this machine can reach auth.openai.com.');
    }
    const out = (await ex.json().catch(() => null)) as { access_token?: string; expires_in?: number; error_description?: string; error?: string | { message?: string } } | null;
    if (!ex.ok || !out?.access_token) {
      const said = typeof out?.error_description === 'string' ? out.error_description : typeof out?.error === 'object' ? out.error?.message : typeof out?.error === 'string' ? out.error : '';
      throw new KeylessRefused(
        `ChatGPT did not accept this machine's identity (${ex.status})${said ? `: ${String(said).slice(0, 200)}` : ''}. The usual causes: the provider's issuer or audience does not match this machine's token, the service account mapping does not match this machine, or the IDs in end2end are not the ones in the OpenAI Platform.`,
      );
    }
    const life = Number(out.expires_in) > 0 ? Number(out.expires_in) : 600;
    held = { token: out.access_token, expiresAt: Date.now() + life * 1000, for: who };
    return { token: held.token, expires_in_seconds: life };
  }
  let res: Response;
  try {
    res = await fetch(`${vendorBase()}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion, federation_rule_id: k.federation_rule_id, organization_id: k.organization_id,
        ...(k.service_account_id ? { service_account_id: k.service_account_id } : {}), ...(k.workspace_id ? { workspace_id: k.workspace_id } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new KeylessRefused('Claude\'s sign-in service could not be reached. Check that this machine can reach api.anthropic.com.');
  }
  const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number; error?: { message?: string } } | null;
  if (res.status === 401) {
    throw new KeylessRefused(
      'Claude did not accept this machine\'s identity. The exact reason is shown only to your admin, in the Claude Console under Workload identity. The usual causes: the rule does not match this machine, the audience is different, or the issuer\'s longest allowed token life is too short.',
    );
  }
  if (!res.ok || !body?.access_token) {
    throw new KeylessRefused(`Claude's sign-in service answered ${res.status}${body?.error?.message ? `: ${String(body.error.message).slice(0, 200)}` : ''}. Check the IDs entered in end2end.`);
  }
  const seconds = Number(body.expires_in) > 0 ? Number(body.expires_in) : 600;
  held = { token: body.access_token, expiresAt: Date.now() + seconds * 1000, for: who };
  return { token: held.token, expires_in_seconds: seconds };
}

export const forgetVendorToken = () => void (held = null);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One call to Claude. A token that has just expired is replaced once; a busy service is retried a few times. */
export async function askClaude(k: Keyless, body: Record<string, unknown>): Promise<any> {
  let renewed = false;
  for (let attempt = 0; ; attempt++) {
    const { token } = await vendorToken(k, renewed && attempt === 1);
    let res: Response;
    try {
      res = await fetch(`${vendorBase()}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(600_000),
      });
    } catch {
      if (attempt < 3) {
        await pause(Number(env('END2END_RETRY_MS') || 5000) * (attempt + 1));
        continue;
      }
      throw new Refused('Claude could not be reached.');
    }
    if (res.status === 401 && !renewed) {
      renewed = true;
      attempt = 0;
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await pause(Number(env('END2END_RETRY_MS') || 5000) * (attempt + 1));
      continue;
    }
    const out = (await res.json().catch(() => null)) as any;
    if (!res.ok) throw new Refused(`Claude answered ${res.status}${out?.error?.message ? `: ${String(out.error.message).slice(0, 300)}` : ''}.`);
    return out;
  }
}

/** One call to ChatGPT through the Responses API. The same patience as with Claude: one fresh sign-in, a few retries when busy. */
export async function askOpenAI(k: Keyless, body: Record<string, unknown>): Promise<any> {
  let renewed = false;
  for (let attempt = 0; ; attempt++) {
    const { token } = await vendorToken(k, renewed && attempt === 1);
    let res: Response;
    try {
      res = await fetch(`${openaiBase()}/v1/responses`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(600_000),
      });
    } catch {
      if (attempt < 3) {
        await pause(Number(env('END2END_RETRY_MS') || 5000) * (attempt + 1));
        continue;
      }
      throw new Refused('ChatGPT could not be reached.');
    }
    if (res.status === 401 && !renewed) {
      renewed = true;
      attempt = 0;
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await pause(Number(env('END2END_RETRY_MS') || 5000) * (attempt + 1));
      continue;
    }
    const out = (await res.json().catch(() => null)) as any;
    if (!res.ok) throw new Refused(`ChatGPT answered ${res.status}${out?.error?.message ? `: ${String(out.error.message).slice(0, 300)}` : ''}.`);
    return out;
  }
}

export interface ModelState {
  state: 'active' | 'deprecated' | 'retired' | 'missing' | 'unknown';
  /** When Claude says the model goes away, if it says. */
  retires?: string;
  reason?: string;
}

/** Ask the vendor whether the model a job depends on is still offered. Costs nothing: no question is sent to a model. */
export async function modelState(k: Keyless): Promise<ModelState> {
  const { token } = await vendorToken(k);
  const ai = aiName(k.vendor);
  let res: Response;
  try {
    res = await fetch(`${k.vendor === 'openai' ? openaiBase() : vendorBase()}/v1/models/${encodeURIComponent(k.model)}`, {
      headers: k.vendor === 'openai' ? { authorization: `Bearer ${token}` } : { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', ...(k.workspace_id ? { 'anthropic-workspace-id': k.workspace_id } : {}) },
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return { state: 'unknown', reason: `${ai} could not be reached` };
  }
  if (res.status === 404) return { state: 'missing' };
  if (!res.ok) return { state: 'unknown', reason: `${ai} answered ${res.status}` };
  const info = (await res.json().catch(() => ({}))) as Record<string, any>;
  // Claude reports where a model is in its life. The exact shape is read loosely on purpose.
  const life = [info.lifecycle, info.lifecycle?.state, info.lifecycle?.status, info.status].find((v) => typeof v === 'string') as string | undefined;
  const when = [info.retirement_date, info.retires_at, info.lifecycle?.retirement_date, info.lifecycle?.retires_at, info.deprecated_at, info.lifecycle?.deprecated_at].find((v) => typeof v === 'string' && !Number.isNaN(new Date(v).getTime())) as string | undefined;
  if (life === 'retired') return { state: 'retired', ...(when ? { retires: when.slice(0, 10) } : {}) };
  if (life === 'deprecated') return { state: 'deprecated', ...(when ? { retires: when.slice(0, 10) } : {}) };
  return { state: 'active' };
}
