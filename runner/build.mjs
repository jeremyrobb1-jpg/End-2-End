// Bundle the runner into one file and zip it as a Claude Desktop extension.
import { build } from 'esbuild';
import { zipSync } from 'fflate';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(here, 'manifest.json'), 'utf8'));
const outDir = path.resolve(here, process.argv[2] ?? '../dist/web/downloads');

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  write: false,
  minify: false,
  legalComments: 'none',
  external: ['pg-native', 'pg-cloudflare'],
  define: { __VERSION__: JSON.stringify(manifest.version) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: 'warning',
};
const result = await build({ ...shared, entryPoints: [path.join(here, 'src/index.ts')] });
const code = result.outputFiles[0].contents;
mkdirSync(outDir, { recursive: true });
// The unattended runner: the same code with no Claude Desktop around it, as one file Node can run.
const service = (await build({ ...shared, entryPoints: [path.join(here, 'src/service.ts')] })).outputFiles[0].contents;
writeFileSync(path.join(outDir, 'end2end-runner-service.mjs'), service);
const zip = zipSync({
  'manifest.json': new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
  'server/index.js': code,
  'server/package.json': new TextEncoder().encode('{"type":"module"}'),
});
writeFileSync(path.join(outDir, 'end2end-runner.mcpb'), zip);
writeFileSync(path.join(outDir, 'end2end-runner.json'), JSON.stringify({ version: manifest.version, bytes: zip.length, service_bytes: service.length }));
console.log(`end2end-runner.mcpb ${manifest.version}: ${(zip.length / 1024).toFixed(0)} KB, bundle ${(code.length / 1024).toFixed(0)} KB -> ${outDir}; service ${(service.length / 1024).toFixed(0)} KB`);
