#!/usr/bin/env node
/**
 * Pack every package exactly as it would be published, install the tarballs into a fresh project
 * outside the workspace, and use them: imports, types, CLI, create-switchman, and a real collector.
 * Run after `pnpm build:packages`. Nothing is published.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';

const port = await new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const base = `http://127.0.0.1:${port}`;

const root = join(dirname(new URL(import.meta.url).pathname), '..');
const PKGS = ['core', 'runtime', 'edge', 'server', 'cli', 'create-switchman'];
const tmp = mkdtempSync(join(tmpdir(), 'switchman-pack-'));
const tarballs = join(tmp, 'tarballs');
const app = join(tmp, 'app');
mkdirSync(tarballs); mkdirSync(app);
const run = (cmd, args, cwd, env = {}) => execFileSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
const step = (s) => console.log(`- ${s}`);

// 1. Pack (pnpm applies publishConfig and turns workspace:* into real versions).
for (const p of PKGS) run('pnpm', ['pack', '--pack-destination', tarballs], join(root, 'packages', p));
const files = Object.fromEntries(readdirSync(tarballs).map((f) => {
  const name = f.startsWith('create-switchman') ? 'create-switchman' : '@switchman/' + f.replace(/^switchman-/, '').replace(/-\d.*$/, '');
  return [name, 'file:' + join(tarballs, f)];
}));
step(`packed ${Object.keys(files).length} packages`);
for (const [name, f] of Object.entries(files)) {
  const list = run('tar', ['-tzf', f.slice(5)], tmp).split('\n').filter(Boolean);
  assert.ok(!list.some((x) => /\/src\/|\.test\.|tsconfig/.test(x)), `${name} ships only built files`);
  const pj = JSON.parse(run('tar', ['-xzOf', f.slice(5), 'package/package.json'], tmp));
  assert.ok(!JSON.stringify(pj).includes('workspace:'), `${name} has no workspace: ranges`);
  assert.ok(!JSON.stringify(pj.exports || {}).includes('/src/'), `${name} exports point at dist`);
}
step('tarballs contain dist only, no workspace: ranges, exports point at dist');

// 2. Fresh project; overrides make internal deps resolve to the local tarballs, not the registry.
writeFileSync(join(app, 'package.json'), JSON.stringify({
  name: 'switchman-pack-check', private: true, type: 'module',
  dependencies: files, overrides: files,
}, null, 2));
run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], app);
step('npm install from tarballs');

// 3. Imports and the CDN file.
writeFileSync(join(app, 'imports.mjs'), `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const core = await import('@switchman/core');
assert.equal(typeof core.decide, 'function'); assert.equal(typeof core.validateConfig, 'function');
const edge = await import('@switchman/edge');
assert.equal(typeof edge.createEdge, 'function');
const worker = await import('@switchman/edge/worker');
assert.equal(typeof worker.createWorker, 'function');
const server = await import('@switchman/server');
assert.equal(typeof server.createApp, 'function');
const sources = await import('@switchman/server/sources');
assert.equal(typeof sources.handleStripeWebhook, 'function');
const js = readFileSync(createRequire(import.meta.url).resolve('@switchman/runtime/sm.min.js'), 'utf8');
assert.ok(js.length > 5000 && js.length < 20000);
console.log('ok');`);
assert.equal(run('node', ['imports.mjs'], app).trim(), 'ok');
step('ESM imports: core, edge, edge/worker, server, server/sources, runtime sm.min.js');

// 4. Types resolve for a TypeScript consumer (NodeNext resolution, the strictest common setup).
writeFileSync(join(app, 'consumer.ts'), `
import { decide, validateConfig, type Config, type Policy } from '@switchman/core';
import { createEdge } from '@switchman/edge';
import { start } from '@switchman/runtime/signals';
const stop: () => void = start(['click']);
import { createApp, Store } from '@switchman/server';
import { posthogSource } from '@switchman/server/sources';
const c: Config = { site: 'acme', objective: { events: 'signup' }, pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } } } };
const errors: string[] = validateConfig(c);
export { decide, createEdge, createApp, Store, posthogSource, errors };
export type { Policy };`);
writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2022', strict: true, noEmit: true, skipLibCheck: true, types: ['node'], lib: ['ES2022', 'DOM'] }, files: ['consumer.ts'] }));
try {
  run(join(root, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json', '--typeRoots', join(root, 'node_modules', '@types')], app);
} catch (e) { throw new Error('type check failed:\n' + e.stdout + e.stderr); }
step('types resolve under NodeNext');

// 5. CLI + create-switchman.
const site = join(tmp, 'site'); mkdirSync(site);
// 6. A real collector from the published bin, driven by the published CLI.
const db = join(tmp, 'sm.db');
const srv = spawn(join(app, 'node_modules', '.bin', 'switchman-server'), [], {
  env: { ...process.env, PORT: String(port), SWITCHMAN_ADMIN_KEY: 'pack-check', SWITCHMAN_DB: db }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; srv.stdout.on('data', (d) => (log += d)); srv.stderr.on('data', (d) => (log += d));
try {
  for (let i = 0; i < 50 && !/collector on/.test(log); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(log, /collector on/, 'server started: ' + log);
  const out = run(join(app, 'node_modules', '.bin', 'create-switchman'), ['acme', '--collector', base], site, { SWITCHMAN_ADMIN_KEY: 'pack-check' });
  assert.ok(existsSync(join(site, 'switchman.config.json')), 'create-switchman wrote the config');
  assert.match(out, /acme.js/);
  const cfg = JSON.parse(readFileSync(join(site, 'switchman.config.json'), 'utf8'));
  assert.equal(cfg.site, 'acme');
  const sw = join(app, 'node_modules', '.bin', 'switchman');
  assert.match(run(sw, ['validate'], site), /ok|valid/i);
  step('npm create switchman -> config; switchman validate');
  run(sw, ['push'], site, { SWITCHMAN_ADMIN_KEY: 'pack-check' });
  const js = await (await fetch(`${base}/v1/s/acme.js`)).text();
  assert.ok(js.includes('acme') && js.length > 5000, 'serves the site script');
  const pol = await (await fetch(`${base}/v1/w/acme`)).json();
  assert.equal(pol.site, 'acme');
  assert.ok(pol.pages.home, 'policy has the configured page');
  const show = run(sw, ['show'], site, { SWITCHMAN_ADMIN_KEY: 'pack-check' });
  assert.match(show, /hero/);
  step('switchman-server starts; push, script, policy and show work end to end');
} finally {
  srv.kill();
}

rmSync(tmp, { recursive: true, force: true });
console.log('\npack check passed');
