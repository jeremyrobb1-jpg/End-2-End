// Stand-ins for the two outside parties in a keyless run: Microsoft's identity
// service on an Azure machine, and Claude's API. Both are small local servers,
// so the real runner code makes real HTTP calls and nothing leaves the machine.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** Shaped like the token Azure issues to a managed identity. The signature is not a real one. */
export const identityJwt = (n: number) => `${b64({ alg: 'RS256', kid: 'test' })}.${b64({ iss: 'https://login.microsoftonline.com/tenant/v2.0', sub: 'machine-object-id', aud: 'app-id', n })}.c2lnbmF0dXJl`;

export interface Step {
  text?: string;
  /** The model declines. */
  refusal?: boolean;
  tools?: { name: string; input: Record<string, unknown> }[];
}

export const outside = {
  // Microsoft
  identityRequests: [] as { url: string; metadata: string | undefined }[],
  identityDown: false,
  // Claude sign-in
  exchanges: [] as Record<string, unknown>[],
  denyExchange: false,
  expiresIn: 600,
  validTokens: new Set<string>(),
  // Claude
  calls: [] as { authorization: string; body: any }[],
  /** What Claude does on each turn, given how many turns it has already taken. */
  script: ((_turn: number, _body: any) => ({ text: 'Hello.' })) as (turn: number, body: any) => Step,
  failNext: 0,
  /** The models Claude offers, and where each is in its life. A model not listed here does not exist. */
  models: { 'claude-sonnet-5-5': 'active', 'claude-haiku-5-5': 'active', 'gpt-5.2': 'active' } as Record<string, 'active' | 'deprecated' | 'retired'>,
  modelLookups: [] as string[],
  // ChatGPT (the OpenAI API): its sign-in service and its Responses API
  openai: {
    exchanges: [] as Record<string, unknown>[],
    denyExchange: false,
    expiresIn: 3600,
    validTokens: new Set<string>(),
    calls: [] as { authorization: string; body: any }[],
    failNext: 0,
  },
  reset() {
    this.identityRequests = [];
    this.exchanges = [];
    this.calls = [];
    this.openai.exchanges = [];
    this.openai.calls = [];
    this.openai.denyExchange = false;
    this.openai.failNext = 0;
    this.denyExchange = false;
    this.identityDown = false;
    this.expiresIn = 600;
    this.failNext = 0;
  },
};

let issued = 0;
const read = (req: http.IncomingMessage) =>
  new Promise<any>((resolve) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve(null);
      }
    });
  });

export async function startOutside(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

    if (url.pathname === '/metadata/identity/oauth2/token') {
      outside.identityRequests.push({ url: req.url!, metadata: req.headers.metadata as string | undefined });
      if (outside.identityDown) return send(400, { error: 'invalid_request', error_description: 'Identity not found' });
      if (req.headers.metadata !== 'true') return send(400, { error: 'missing Metadata header' });
      return send(200, { access_token: identityJwt(++issued), expires_in: '86400', resource: url.searchParams.get('resource') });
    }
    if (url.pathname === '/v1/oauth/token' && req.method === 'POST') {
      const body = await read(req);
      outside.exchanges.push(body);
      if (outside.denyExchange) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Authentication failed' } });
      if (body?.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !/^fdrl_/.test(body?.federation_rule_id ?? '') || !body?.organization_id) {
        return send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'federation_rule_id: malformed' } });
      }
      if (typeof body.assertion !== 'string' || body.assertion.split('.').length !== 3) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'Authentication failed' } });
      const token = `sk-ant-oat01-test-${outside.exchanges.length}`;
      outside.validTokens.add(token);
      return send(200, { access_token: token, token_type: 'Bearer', expires_in: outside.expiresIn, scope: 'workspace:developer' });
    }
    // OpenAI's sign-in service: a standard token exchange.
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const body = await read(req);
      outside.openai.exchanges.push(body);
      if (outside.openai.denyExchange) return send(401, { error: 'invalid_grant', error_description: 'JWT subject token verification failed' });
      if (body?.grant_type !== 'urn:ietf:params:oauth:grant-type:token-exchange' || body?.subject_token_type !== 'urn:ietf:params:oauth:token-type:jwt' || !body?.identity_provider_id || !body?.service_account_id) {
        return send(400, { error: 'invalid_request', error_description: 'Missing JWT request parameter' });
      }
      if (typeof body.subject_token !== 'string' || body.subject_token.split('.').length !== 3) return send(401, { error: 'invalid_grant', error_description: 'JWT subject token verification failed' });
      const token = `eyJ0ZXN0.openai-test.${outside.openai.exchanges.length}`;
      outside.openai.validTokens.add(token);
      return send(200, { access_token: token, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'Bearer', expires_in: outside.openai.expiresIn });
    }
    // OpenAI's Responses API, with function tools.
    if (url.pathname === '/v1/responses' && req.method === 'POST') {
      const body = await read(req);
      const authorization = String(req.headers.authorization ?? '');
      outside.openai.calls.push({ authorization, body });
      if (!outside.openai.validTokens.has(authorization.replace(/^Bearer /, ''))) return send(401, { error: { message: 'Incorrect credentials provided.', type: 'invalid_request_error' } });
      if (outside.openai.failNext > 0) {
        outside.openai.failNext--;
        return send(503, { error: { message: 'The server is overloaded.', type: 'server_error' } });
      }
      // Each earlier turn's items come back in the input, marked with the turn that made them.
      const turn = new Set((body.input as any[]).filter((i) => typeof i?.id === 'string' && i.id.startsWith('fake_')).map((i) => i.id.split('_')[1])).size;
      const step = outside.script(turn, body);
      const output = [
        ...(step.refusal ? [{ id: `fake_${turn}_m`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }] : []),
        ...(step.text ? [{ id: `fake_${turn}_m`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: step.text }] }] : []),
        ...(step.tools ?? []).map((t, i) => ({ id: `fake_${turn}_${i}`, type: 'function_call', status: 'completed', call_id: `call_${turn}_${i}`, name: t.name, arguments: JSON.stringify(t.input) })),
      ];
      return send(200, { id: `resp_${outside.openai.calls.length}`, object: 'response', status: 'completed', model: body.model, output, usage: { input_tokens: 900 + turn, output_tokens: 40, total_tokens: 940 + turn } });
    }
    if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/v1/models/'.length));
      outside.modelLookups.push(id);
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (outside.openai.validTokens.has(bearer)) {
        // OpenAI answers in its own shape, and says nothing about a model's life.
        return outside.models[id] ? send(200, { id, object: 'model', created: 1760000000, owned_by: 'openai' }) : send(404, { error: { message: `The model '${id}' does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
      }
      if (!outside.validTokens.has(bearer)) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid bearer token' } });
      const life = outside.models[id];
      if (!life) return send(404, { type: 'error', error: { type: 'not_found_error', message: `model: ${id}` } });
      return send(200, { type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z', lifecycle: life, ...(life === 'active' ? {} : { retirement_date: '2027-03-01T00:00:00Z' }) });
    }
    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      const body = await read(req);
      const authorization = String(req.headers.authorization ?? '');
      outside.calls.push({ authorization, body });
      if (!outside.validTokens.has(authorization.replace(/^Bearer /, ''))) return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid bearer token' } });
      if (req.headers['x-api-key']) return send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'an API key was sent' } });
      if (outside.failNext > 0) {
        outside.failNext--;
        return send(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      }
      const turn = (body.messages as { role: string }[]).filter((m) => m.role === 'assistant').length;
      const step = outside.script(turn, body);
      const content = [
        ...(step.text ? [{ type: 'text', text: step.text }] : []),
        ...(step.tools ?? []).map((t, i) => ({ type: 'tool_use', id: `toolu_${turn}_${i}`, name: t.name, input: t.input })),
      ];
      return send(200, { id: `msg_${outside.calls.length}`, type: 'message', role: 'assistant', model: body.model, content, stop_reason: step.tools?.length ? 'tool_use' : 'end_turn', usage: { input_tokens: 1000 + turn, output_tokens: 50 } });
    }
    send(404, { error: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) };
}
