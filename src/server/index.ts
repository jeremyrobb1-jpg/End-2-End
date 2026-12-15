import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.js';
import { isolationStatus } from './db.js';
import { ensureDevSession, type Session } from './seed.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../web'); // dist/web next to dist/server

const authMode = process.env.AUTH_MODE ?? 'dev';
if (authMode !== 'dev') {
  throw new Error(`AUTH_MODE=${authMode} is not implemented yet; only "dev" exists before go-live`);
}

// Fail closed: refuse to serve if tenant isolation is not actually in force.
const iso = await isolationStatus();
if (!iso.roleIsSafe) {
  throw new Error('database role can bypass row-level security; refusing to start');
}
if (iso.unprotectedTables.length > 0) {
  throw new Error(`tables without forced row-level security: ${iso.unprotectedTables.join(', ')}`);
}

let devSession: Promise<Session> | undefined;
const getSession = () => (devSession ??= ensureDevSession());
await getSession();

const app = createApp(getSession, authMode);

app.use('/*', serveStatic({ root: webRoot }));
app.get('*', async (c) => {
  // Single-page app: any other path gets the shell and the client router takes over.
  const html = await readFile(path.join(webRoot, 'index.html'), 'utf8');
  return c.html(html);
});

const port = Number(process.env.PORT) || 3000;
serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => {
  console.log(`end2end listening on :${port} (auth: ${authMode})`);
});
