import { build } from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../../', import.meta.url)));
const outdir = 'examples/hosted/dist';
await build({
  entryPoints: ['packages/server/src/node.ts', 'packages/server/src/training-worker.ts'],
  bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node24', outdir,
});
writeFileSync(outdir + '/package.json', JSON.stringify({ type: 'module' }));
const runtime = outdir + '/node_modules/@switchman/runtime/dist';
mkdirSync(runtime, { recursive: true });
copyFileSync('packages/runtime/dist/sm.min.js', runtime + '/sm.min.js');
