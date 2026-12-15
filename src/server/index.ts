import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStatic } from '@hono/node-server/serve-static';
import { createApp } from './app.js';
import { isolationStatus } from './db.js';
import { startScheduler } from './scheduler.js';
import { createServer } from './server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '../web'); // dist/web next to dist/server

// Fail closed: refuse to serve if tenant isolation is not actually in force.
const iso = await isolationStatus();
if (!iso.roleIsSafe) {
  throw new Error('database role can bypass row-level security; refusing to start');
}
if (iso.unprotectedTables.length > 0) {
  throw new Error(`tables without forced row-level security: ${iso.unprotectedTables.join(', ')}`);
}

const app = createApp();

app.use('/*', serveStatic({ root: webRoot }));
app.get('*', async (c) => {
  // Single-page app: any other path gets the shell and the client router takes over.
  const html = await readFile(path.join(webRoot, 'index.html'), 'utf8');
  return c.html(html);
});

const port = Number(process.env.PORT) || 3000;
// The address assistants and browsers reach this service at. Render sets RENDER_EXTERNAL_URL.
const publicUrl = process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${port}`;

createServer(app, publicUrl).listen(port, '0.0.0.0', () => {
  console.log(`end2end listening on :${port}, public address ${publicUrl}`);
});

startScheduler();
