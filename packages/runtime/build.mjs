import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readFileSync, mkdirSync } from 'node:fs';

const BUDGET = 5 * 1024; // gzipped bytes, enforced in CI
mkdirSync('dist', { recursive: true });
await build({
  entryPoints: ['src/browser.ts'], bundle: true, minify: true, format: 'iife',
  target: ['es2020'], outfile: 'dist/sm.min.js', legalComments: 'none',
});
const js = readFileSync('dist/sm.min.js');
const gz = gzipSync(js, { level: 9 }).length;
console.log(`sm.min.js: ${js.length} B raw, ${gz} B gzip (budget ${BUDGET})`);
if (gz > BUDGET) { console.error('size budget exceeded'); process.exit(1); }

await build({
  entryPoints: ['src/signals.ts'], bundle: true, minify: true, format: 'esm',
  target: ['es2020'], outfile: 'dist/signals.js', legalComments: 'none',
});
console.log('optional signals gzip:', gzipSync(readFileSync('dist/signals.js'), { level: 9 }).length);
