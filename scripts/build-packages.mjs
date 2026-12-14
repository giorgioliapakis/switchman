#!/usr/bin/env node
/**
 * Build every publishable package into packages/<name>/dist:
 *   - JS: esbuild, ESM, one file per public entry (dependencies stay external)
 *   - types: tsc declarations, with `.ts` import paths rewritten to `.js`
 * In the workspace, packages still run from src/ (package.json "exports"); `publishConfig`
 * swaps in the dist/ paths when pnpm publishes or packs.
 */
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(dirname(new URL(import.meta.url).pathname), '..');
const P = (...p) => join(root, 'packages', ...p);

// Public entries per package (paths relative to src/). `bin` entries get a node shebang.
const PACKAGES = {
  core: { entries: ['index.ts'], platform: 'neutral' },
  edge: { entries: ['index.ts', 'next.ts', 'worker.ts'], platform: 'neutral' },
  server: { entries: ['index.ts', 'sources/index.ts', 'sqlite.ts', 'training-worker.ts', 'node.ts'], bin: ['node.ts'], platform: 'node' },
  cli: { entries: ['index.ts'], bin: ['index.ts'], platform: 'node' },
  'create-switchman': { entries: ['index.ts'], bin: ['index.ts'], platform: 'node' },
};

// 1. Runtime (browser bundle) has its own size-budgeted build.
execFileSync('node', ['build.mjs', '--size'], { cwd: P('runtime'), stdio: 'inherit' });

// 2. Declarations for everything in one tsc pass.
const dts = join(root, '.build', 'dts');
rmSync(dts, { recursive: true, force: true });
execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });

cpSync(join(dts, 'packages/runtime/src/signals.d.ts'), P('runtime', 'dist', 'signals.d.ts'));

const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));

for (const [name, o] of Object.entries(PACKAGES)) {
  const out = P(name, 'dist');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  await build({
    entryPoints: o.entries.map((e) => P(name, 'src', e)),
    outbase: P(name, 'src'),
    outdir: out,
    bundle: true,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    format: 'esm',
    platform: o.platform,
    target: 'node22',
    packages: 'external',
    legalComments: 'none',
    logLevel: 'warning',
  });

  for (const b of o.bin || []) {
    const f = join(out, b.replace(/\.ts$/, '.js'));
    const js = readFileSync(f, 'utf8').replace(/^#!.*\n/, '');
    writeFileSync(f, '#!/usr/bin/env node\n' + js, { mode: 0o755 });
  }

  const types = join(dts, 'packages', name, 'src');
  if (existsSync(types)) {
    cpSync(types, out, { recursive: true });
    for (const f of walk(out).filter((f) => f.endsWith('.d.ts'))) {
      writeFileSync(f, readFileSync(f, 'utf8').replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2'));
    }
  }
  console.log(`built ${name} -> ${out.replace(root + '/', '')}`);
}
