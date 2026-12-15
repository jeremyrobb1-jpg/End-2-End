// Thin clients for the two vendors' public APIs: upload a skill, add a
// version, look one up, list models, and ask a model a question. Shapes
// follow the vendors' API references; where a response field has had two
// names across API versions, both are accepted.
import { zipSync, type Zippable } from 'fflate';

export type Vendor = 'anthropic' | 'openai';
export const VENDORS: Vendor[] = ['anthropic', 'openai'];
export const VENDOR_NAME: Record<Vendor, string> = { anthropic: 'Claude (Anthropic API)', openai: 'ChatGPT (OpenAI API)' };

export interface VendorFile {
  path: string;
  content: Uint8Array;
}

export class VendorError extends Error {
  constructor(
    message: string,
    public status: number | null,
  ) {
    super(message);
  }
}

// Tests swap this for a fake so nothing leaves the machine.
let doFetch: typeof fetch = (...args) => fetch(...args);
export function setVendorFetch(f: typeof fetch | null): void {
  doFetch = f ?? ((...args) => fetch(...args));
}

async function call(vendor: Vendor, url: string, init: RequestInit, timeoutMs = 120_000): Promise<{ status: number; body: any }> {
  let res: Response;
  try {
    res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const why = (err as Error).name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached';
    throw new VendorError(`${VENDOR_NAME[vendor]} ${why}.`, null);
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok && res.status !== 404) {
    const said = typeof body?.error?.message === 'string' ? body.error.message : typeof body?.error === 'string' ? body.error : '';
    const reason =
      res.status === 401 || res.status === 403
        ? 'rejected the API key'
        : res.status === 429
          ? 'is rate-limiting this key'
          : `answered ${res.status}`;
    throw new VendorError(`${VENDOR_NAME[vendor]} ${reason}${said ? `: ${String(said).slice(0, 300)}` : '.'}`, res.status);
  }
  return { status: res.status, body };
}

export interface VendorClient {
  listModels(): Promise<string[]>;
  /** Upload a brand-new skill. Returns the vendor's ids for the skill and for this first version. */
  createSkill(name: string, files: VendorFile[]): Promise<{ skillId: string; version: string }>;
  /** Add a version to an existing skill and make it the one in use. */
  createVersion(skillId: string, name: string, files: VendorFile[]): Promise<{ version: string }>;
  /** The newest version the vendor holds for a skill, or null if the skill is gone. */
  latestVersion(skillId: string): Promise<string | null>;
  complete(input: { model: string; system: string; prompt: string }): Promise<string>;
}

function anthropic(apiKey: string): VendorClient {
  const base = 'https://api.anthropic.com/v1';
  const headers = { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  // Anthropic takes each file as its own part, with the skill folder as the first path segment.
  const form = (name: string, files: VendorFile[]) => {
    const f = new FormData();
    for (const file of files) f.append('files[]', new Blob([file.content as Uint8Array<ArrayBuffer>]), `${name}/${file.path}`);
    return f;
  };
  return {
    async listModels() {
      const { body } = await call('anthropic', `${base}/models?limit=1000`, { headers });
      return ((body?.data ?? []) as { id: string }[]).map((m) => m.id);
    },
    async createSkill(name, files) {
      const { body } = await call('anthropic', `${base}/skills`, { method: 'POST', headers, body: form(name, files) });
      const version = body?.latest_version_id ?? body?.latest_version;
      if (!body?.id || !version) throw new VendorError('Claude accepted the upload but did not return a skill id.', null);
      return { skillId: String(body.id), version: String(version) };
    },
    async createVersion(skillId, name, files) {
      const { status, body } = await call('anthropic', `${base}/skills/${encodeURIComponent(skillId)}/versions`, {
        method: 'POST',
        headers,
        body: form(name, files),
      });
      if (status === 404) throw new VendorError('That skill no longer exists at Claude.', 404);
      // Current API: the version's `id` is what the skill's `latest_version_id` points at.
      // The older beta shape carried a separate `version` number that `latest_version` matched.
      const version = body?.version ?? body?.id;
      if (!version) throw new VendorError('Claude accepted the upload but did not return a version id.', null);
      return { version: String(version) };
    },
    async latestVersion(skillId) {
      const { status, body } = await call('anthropic', `${base}/skills/${encodeURIComponent(skillId)}`, { headers });
      if (status === 404) return null;
      const version = body?.latest_version_id ?? body?.latest_version;
      return version ? String(version) : null;
    },
    async complete({ model, system, prompt }) {
      const { status, body } = await call('anthropic', `${base}/messages`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 4096, system, messages: [{ role: 'user', content: prompt }] }),
      });
      if (status === 404) throw new VendorError(`Claude has no model named ${model}.`, 404);
      return ((body?.content ?? []) as { type: string; text?: string }[])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
    },
  };
}

function openai(apiKey: string): VendorClient {
  const base = 'https://api.openai.com/v1';
  const headers = { authorization: `Bearer ${apiKey}` };
  // OpenAI takes one zip holding the skill folder.
  const form = (name: string, files: VendorFile[]) => {
    const tree: Zippable = {};
    for (const file of files) tree[`${name}/${file.path}`] = [file.content, { level: 6 }];
    const f = new FormData();
    f.append('files', new Blob([zipSync(tree) as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), `${name}.zip`);
    return f;
  };
  return {
    async listModels() {
      const { body } = await call('openai', `${base}/models`, { headers });
      return ((body?.data ?? []) as { id: string }[]).map((m) => m.id);
    },
    async createSkill(name, files) {
      const { body } = await call('openai', `${base}/skills`, { method: 'POST', headers, body: form(name, files) });
      if (!body?.id || !body?.latest_version) throw new VendorError('OpenAI accepted the upload but did not return a skill id.', null);
      return { skillId: String(body.id), version: String(body.latest_version) };
    },
    async createVersion(skillId, name, files) {
      const made = await call('openai', `${base}/skills/${encodeURIComponent(skillId)}/versions`, { method: 'POST', headers, body: form(name, files) });
      if (made.status === 404) throw new VendorError('That skill no longer exists at OpenAI.', 404);
      const version = made.body?.version;
      if (!version) throw new VendorError('OpenAI accepted the upload but did not return a version.', null);
      // A new version is not used until the default pointer moves to it.
      await call('openai', `${base}/skills/${encodeURIComponent(skillId)}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ default_version: String(version) }),
      });
      return { version: String(version) };
    },
    async latestVersion(skillId) {
      const { status, body } = await call('openai', `${base}/skills/${encodeURIComponent(skillId)}`, { headers });
      if (status === 404) return null;
      return body?.latest_version ? String(body.latest_version) : null;
    },
    async complete({ model, system, prompt }) {
      const { status, body } = await call('openai', `${base}/responses`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model, instructions: system, input: prompt }),
      });
      if (status === 404) throw new VendorError(`OpenAI has no model named ${model}.`, 404);
      if (typeof body?.output_text === 'string') return body.output_text;
      return ((body?.output ?? []) as { type: string; content?: { type: string; text?: string }[] }[])
        .filter((o) => o.type === 'message')
        .flatMap((o) => o.content ?? [])
        .filter((c) => c.type === 'output_text')
        .map((c) => c.text ?? '')
        .join('');
    },
  };
}

export function vendorClient(vendor: Vendor, apiKey: string): VendorClient {
  return vendor === 'anthropic' ? anthropic(apiKey) : openai(apiKey);
}

export function isVendor(value: unknown): value is Vendor {
  return value === 'anthropic' || value === 'openai';
}
