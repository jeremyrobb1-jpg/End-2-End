// Signing this computer in to end2end. The same OAuth flow an assistant uses:
// the person approves in their browser, and the runner then acts as them.
// Tokens stay in a file only this user can read. No password ever reaches the runner.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { COMPUTER, HOME, Refused, SERVER, readJson, writeJson } from './store.js';

interface Saved {
  server: string;
  client_id: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

const FILE = path.join(HOME, 'auth.json');
const load = () => {
  const s = readJson<Saved>(FILE);
  return s && s.server === SERVER ? s : null;
};

export class NotSignedIn extends Refused {
  constructor() {
    super('This computer is not signed in to end2end. Call sign_in, then ask the person to approve in their browser.');
    this.final = true;
  }
}

let pending: { url: string; server: http.Server; error?: string } | null = null;

function openBrowser(url: string) {
  if (process.env.END2END_NO_BROWSER) return;
  const [cmd, args] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch {
    /* the link is also returned to the person */
  }
}

const form = (params: Record<string, string>) =>
  fetch(`${SERVER}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });

/** Start a sign-in and return the link to approve it. The listener waits up to ten minutes. */
export async function beginSignIn(): Promise<string> {
  if (pending) return pending.url;
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(12).toString('hex');
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}/callback`;
  let clientId: string;
  try {
    const reg = await fetch(`${SERVER}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'end2end local runner', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    });
    if (!reg.ok) throw new Error(`end2end answered ${reg.status}`);
    clientId = ((await reg.json()) as { client_id: string }).client_id;
  } catch (err) {
    server.close();
    throw new Refused(`Could not reach end2end at ${SERVER}: ${(err as Error).message}.`);
  }
  const authorize = new URL(`${SERVER}/authorize`);
  authorize.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, state, scope: 'skills', resource: `${SERVER}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }).toString();

  const page = (title: string, text: string) =>
    `<!doctype html><meta charset="utf-8"><title>end2end</title><body style="font:16px system-ui;text-align:center;padding:80px 24px"><h1>${title}</h1><p>${text}</p>`;
  const current = { url: authorize.href, server } as NonNullable<typeof pending>;
  pending = current;
  const stop = () => {
    server.close();
    if (pending === current) pending = null;
  };
  const timer = setTimeout(stop, 10 * 60 * 1000);
  timer.unref();
  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', redirect);
    if (url.pathname !== '/callback') return void res.writeHead(404).end();
    const finish = (ok: boolean, title: string, text: string) => {
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }).end(page(title, text));
      clearTimeout(timer);
      stop();
    };
    if (url.searchParams.get('state') !== state) return finish(false, 'Sign-in failed', 'This link does not belong to the sign-in that was started. Start the sign-in again.');
    const code = url.searchParams.get('code');
    if (!code) return finish(false, 'Not connected', 'You chose not to connect this computer. Nothing was changed.');
    form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect, resource: `${SERVER}/mcp` })
      .then(async (r) => {
        if (!r.ok) throw new Error(`end2end answered ${r.status}`);
        const t = (await r.json()) as { access_token: string; refresh_token: string; expires_in: number };
        writeJson(FILE, { server: SERVER, client_id: clientId, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Date.now() + t.expires_in * 1000 } satisfies Saved, 0o600);
        finish(true, 'This computer is connected', 'You can close this tab.');
      })
      .catch((err: Error) => finish(false, 'Sign-in failed', `${err.message}. Start the sign-in again.`));
  });
  openBrowser(authorize.href);
  return authorize.href;
}

export const signInPending = () => pending?.url ?? null;

async function accessToken(): Promise<string> {
  const s = load();
  if (!s) throw new NotSignedIn();
  if (s.expires_at - Date.now() > 60_000) return s.access_token;
  const r = await form({ grant_type: 'refresh_token', refresh_token: s.refresh_token, client_id: s.client_id, resource: `${SERVER}/mcp` });
  if (!r.ok) {
    if (r.status === 400 || r.status === 401) throw new NotSignedIn();
    throw new Refused(`Could not reach end2end to renew the sign-in (${r.status}).`);
  }
  const t = (await r.json()) as { access_token: string; refresh_token?: string; expires_in: number };
  writeJson(FILE, { ...s, access_token: t.access_token, refresh_token: t.refresh_token ?? s.refresh_token, expires_at: Date.now() + t.expires_in * 1000 } satisfies Saved, 0o600);
  return t.access_token;
}

/** Call end2end as the signed-in person. */
export async function api(pathname: string, init: RequestInit = {}): Promise<Response> {
  const token = await accessToken();
  let res: Response;
  try {
    res = await fetch(`${SERVER}${pathname}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}`, 'x-runner-computer': COMPUTER } });
  } catch {
    throw new Refused(`Could not reach end2end at ${SERVER}. Check the network and try again.`);
  }
  if (res.status === 401) throw new NotSignedIn();
  return res;
}

export const isSignedIn = () => load() !== null;

export function signOut() {
  writeJson(FILE, {}, 0o600);
}
