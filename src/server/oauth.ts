// Storage and rules behind the assistant sign-in. The protocol itself (PKCE
// checks, client authentication, metadata, registration) is handled by the
// MCP SDK's own OAuth handlers; this file only tells them what is stored.
import { createHash, randomBytes } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidGrantError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Session } from './auth.js';
import { type Db, audit, withSystem, withTenant, withUser } from './db.js';

export const SCOPE = 'skills';
const ACCESS_SECONDS = 60 * 60;
const REFRESH_DAYS = 30;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const sameResource = (a: string, b: string) => a.replace(/\/$/, '') === b.replace(/\/$/, '');

class ClientsStore implements OAuthRegisteredClientsStore {
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    return withSystem(async (db) => {
      const r = await db.query<{ info: OAuthClientInformationFull }>('select info from oauth_clients where client_id = $1', [clientId]);
      return r.rows[0]?.info;
    });
  }

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    await withSystem(async (db) => {
      // Registration is open, as the protocol requires. Clear out clients nobody ever connected with.
      await db.query(
        `delete from oauth_clients c
          where c.created_at < now() - interval '7 days'
            and not exists (select 1 from oauth_grants g where g.client_id = c.client_id)`,
      );
      await db.query('insert into oauth_clients (client_id, info) values ($1, $2)', [client.client_id, JSON.stringify(client)]);
    });
    return client;
  }
}

async function issueTokens(db: Db, grantId: string, scopes: string[]): Promise<OAuthTokens> {
  const access = random();
  const refresh = random();
  await db.query(
    `insert into oauth_tokens (token_hash, kind, grant_id, expires_at) values
       ($1, 'access', $3, now() + make_interval(secs => $4)),
       ($2, 'refresh', $3, now() + make_interval(days => $5))`,
    [hash(access), hash(refresh), grantId, ACCESS_SECONDS, REFRESH_DAYS],
  );
  return { access_token: access, token_type: 'bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: scopes.join(' ') };
}

export class AssistantAuth implements OAuthServerProvider {
  readonly clientsStore = new ClientsStore();

  /** `mcpUrl` is the one address tokens from this server are good for. */
  constructor(private readonly mcpUrl: string) {}

  /** Step 1: remember what the assistant asked for, then send the person to the approval screen. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (params.resource && !sameResource(params.resource.href, this.mcpUrl)) {
      throw new InvalidTargetError('This server only issues tokens for its own connector address.');
    }
    const id = random();
    await withSystem(async (db) => {
      await db.query("delete from oauth_requests where expires_at < now()");
      await db.query(
        `insert into oauth_requests (id, client_id, redirect_uri, code_challenge, state, scopes, resource, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, now() + interval '10 minutes')`,
        [id, client.client_id, params.redirectUri, params.codeChallenge, params.state ?? null, [SCOPE], params.resource?.href ?? null],
      );
    });
    res.redirect(`/connect?request=${encodeURIComponent(id)}`);
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = await withSystem(async (db) => {
      const r = await db.query<{ code_challenge: string }>(
        'select code_challenge from oauth_codes where code_hash = $1 and client_id = $2 and expires_at > now()',
        [hash(code), client.client_id],
      );
      return r.rows[0];
    });
    if (!row) throw new InvalidGrantError('That authorization code is not valid.');
    return row.code_challenge;
  }

  /** Step 3: the code is used exactly once and becomes a connection with its first tokens. */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    return withSystem(async (db) => {
      const r = await db.query<{ user_id: string; org_id: string; redirect_uri: string; scopes: string[]; resource: string | null }>(
        `delete from oauth_codes where code_hash = $1 and client_id = $2 and expires_at > now()
         returning user_id, org_id, redirect_uri, scopes, resource`,
        [hash(code), client.client_id],
      );
      const row = r.rows[0];
      if (!row) throw new InvalidGrantError('That authorization code is not valid.');
      if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError('The redirect address does not match.');
      if (resource && row.resource && !sameResource(resource.href, row.resource)) throw new InvalidTargetError('The resource does not match.');
      const grant = await db.query<{ id: string }>(
        'insert into oauth_grants (client_id, user_id, org_id, scopes, resource) values ($1, $2, $3, $4, $5) returning id',
        [client.client_id, row.user_id, row.org_id, row.scopes, row.resource],
      );
      return issueTokens(db, grant.rows[0]!.id, row.scopes);
    });
  }

  /** Refresh tokens rotate: each one works once and is replaced. */
  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    return withSystem(async (db) => {
      const r = await db.query<{ grant_id: string; scopes: string[] }>(
        `select t.grant_id, g.scopes
           from oauth_tokens t join oauth_grants g on g.id = t.grant_id
          where t.token_hash = $1 and t.kind = 'refresh' and t.expires_at > now() and g.client_id = $2
            for update of t`,
        [hash(refreshToken), client.client_id],
      );
      const row = r.rows[0];
      if (!row) throw new InvalidGrantError('That refresh token is not valid.');
      await db.query('delete from oauth_tokens where grant_id = $1', [row.grant_id]);
      return issueTokens(db, row.grant_id, row.scopes);
    });
  }

  /** Every tool call: the token must be live and its owner must still belong to the org. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = await withSystem(async (db) => {
      const r = await db.query<{
        grant_id: string;
        client_id: string;
        user_id: string;
        org_id: string;
        scopes: string[];
        resource: string | null;
        expires: number;
        client_name: string | null;
        stale: boolean;
      }>(
        `select g.id as grant_id, g.client_id, g.user_id, g.org_id, g.scopes, g.resource,
                extract(epoch from t.expires_at)::int as expires,
                c.info->>'client_name' as client_name,
                (g.last_used_at is null or g.last_used_at < now() - interval '1 minute') as stale
           from oauth_tokens t
           join oauth_grants g on g.id = t.grant_id
           join oauth_clients c on c.client_id = g.client_id
           join memberships m on m.user_id = g.user_id and m.org_id = g.org_id
          where t.token_hash = $1 and t.kind = 'access' and t.expires_at > now()`,
        [hash(token)],
      );
      const found = r.rows[0];
      if (found?.stale) await db.query('update oauth_grants set last_used_at = now() where id = $1', [found.grant_id]);
      return found;
    });
    if (!row) throw new InvalidTokenError('The access token is not valid.');
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes,
      expiresAt: row.expires,
      resource: row.resource ? new URL(row.resource) : undefined,
      extra: { userId: row.user_id, orgId: row.org_id, clientName: row.client_name ?? 'An assistant' },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await withSystem(async (db) => {
      const r = await db.query<{ grant_id: string }>(
        `select t.grant_id from oauth_tokens t join oauth_grants g on g.id = t.grant_id
          where t.token_hash = $1 and g.client_id = $2`,
        [hash(request.token), client.client_id],
      );
      if (r.rows[0]) await db.query('delete from oauth_grants where id = $1', [r.rows[0].grant_id]);
    });
  }
}

// ------------------------------------------------- the approval screen

export interface PendingRequest {
  clientName: string;
  redirectHost: string;
}

export async function getPendingRequest(id: string): Promise<PendingRequest | null> {
  return withSystem(async (db) => {
    const r = await db.query<{ redirect_uri: string; client_name: string | null }>(
      `select q.redirect_uri, c.info->>'client_name' as client_name
         from oauth_requests q join oauth_clients c on c.client_id = q.client_id
        where q.id = $1 and q.expires_at > now()`,
      [id],
    );
    const row = r.rows[0];
    if (!row) return null;
    return { clientName: row.client_name?.slice(0, 80) || 'An assistant', redirectHost: new URL(row.redirect_uri).host };
  });
}

/**
 * Step 2: the signed-in person answers. Returns the address to send their
 * browser back to, carrying either a single-use code or a refusal.
 */
export async function answerRequest(session: Session, id: string, approve: boolean): Promise<string | null> {
  const outcome = await withSystem(async (db) => {
    const r = await db.query<{
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      state: string | null;
      scopes: string[];
      resource: string | null;
      client_name: string | null;
    }>(
      `delete from oauth_requests q using oauth_clients c
        where q.id = $1 and q.expires_at > now() and c.client_id = q.client_id
        returning q.client_id, q.redirect_uri, q.code_challenge, q.state, q.scopes, q.resource, c.info->>'client_name' as client_name`,
      [id],
    );
    const req = r.rows[0];
    if (!req) return null;
    const back = new URL(req.redirect_uri);
    if (req.state) back.searchParams.set('state', req.state);
    if (!approve) {
      back.searchParams.set('error', 'access_denied');
      return { url: back.href, clientName: null };
    }
    const code = random();
    await db.query(
      `insert into oauth_codes (code_hash, client_id, user_id, org_id, redirect_uri, code_challenge, scopes, resource, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '5 minutes')`,
      [hash(code), req.client_id, session.userId, session.orgId, req.redirect_uri, req.code_challenge, req.scopes, req.resource],
    );
    back.searchParams.set('code', code);
    return { url: back.href, clientName: req.client_name ?? 'An assistant' };
  });
  if (!outcome) return null;
  if (outcome.clientName) {
    const name = outcome.clientName;
    await withTenant(session.userId, session.orgId, (db) =>
      audit(db, {
        orgId: session.orgId,
        actorUserId: session.userId,
        action: 'assistant.connected',
        targetType: 'user',
        targetId: session.userId,
        source: 'web',
        detail: { assistant: name },
      }),
    );
  }
  return outcome.url;
}

// ------------------------------------------------------ my connections

export async function listConnections(session: Session) {
  // Names come from the client registry, which only system mode can read.
  const names = await withSystem(async (db) => {
    const r = await db.query<{ client_id: string; name: string | null }>(
      `select c.client_id, c.info->>'client_name' as name
         from oauth_clients c join oauth_grants g on g.client_id = c.client_id
        where g.user_id = $1 and g.org_id = $2`,
      [session.userId, session.orgId],
    );
    return new Map(r.rows.map((x) => [x.client_id, x.name ?? 'An assistant']));
  });
  return withUser(session.userId, async (db) => {
    const r = await db.query<{ id: string; client_id: string; created_at: string; last_used_at: string | null }>(
      'select id, client_id, created_at, last_used_at from oauth_grants where org_id = $1 order by created_at desc',
      [session.orgId],
    );
    return r.rows.map((g) => ({ id: g.id, assistant: names.get(g.client_id) ?? 'An assistant', created_at: g.created_at, last_used_at: g.last_used_at }));
  });
}

export async function endConnection(session: Session, grantId: string): Promise<boolean> {
  const name = await withSystem(async (db) => {
    const r = await db.query<{ name: string | null }>(
      `delete from oauth_grants g using oauth_clients c
        where g.id = $1 and g.user_id = $2 and g.org_id = $3 and c.client_id = g.client_id
        returning c.info->>'client_name' as name`,
      [grantId, session.userId, session.orgId],
    );
    return r.rows[0] ? (r.rows[0].name ?? 'An assistant') : null;
  });
  if (name === null) return false;
  await withTenant(session.userId, session.orgId, (db) =>
    audit(db, {
      orgId: session.orgId,
      actorUserId: session.userId,
      action: 'assistant.disconnected',
      targetType: 'user',
      targetId: session.userId,
      source: 'web',
      detail: { assistant: name },
    }),
  );
  return true;
}
