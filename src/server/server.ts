// One HTTP server, two halves. The assistant-facing half (OAuth endpoints and
// /mcp) uses the MCP SDK's Express handlers; everything else goes to the web
// app's own router.
import { getRequestListener } from '@hono/node-server';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import type { Hono } from 'hono';
import { buildMcpServer } from './mcp.js';
import { AssistantAuth, SCOPE } from './oauth.js';
import { runnerRoutes } from './runner.js';

export function createServer(web: Hono<any>, publicUrl: string) {
  const base = new URL(publicUrl);
  const mcpUrl = new URL('/mcp', base);
  const auth = new AssistantAuth(mcpUrl.href);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // one proxy (Render) sits in front; needed for per-client rate limits

  app.use(
    mcpAuthRouter({
      provider: auth,
      issuerUrl: base,
      resourceServerUrl: mcpUrl,
      scopesSupported: [SCOPE],
      resourceName: 'end2end skill library',
    }),
  );

  const bearer = requireBearerAuth({ verifier: auth, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  // Stateless: each request gets a fresh server bound to the person behind the token.
  app.post('/mcp', bearer, express.json({ limit: '8mb' }), async (req, res) => {
    const server = buildMcpServer(req.auth!, base.origin);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });
  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  // The local runner: skills down, run summaries up.
  app.use('/runner', runnerRoutes(bearer));

  const webListener = getRequestListener(web.fetch);
  app.use((req, res) => {
    void webListener(req, res);
  });

  return app;
}
