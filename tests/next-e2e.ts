/**
 * Real Next.js 16 app + real collector. Run: pnpm test:next (builds examples/next first).
 * Verifies the proxy decides server-side and that the HTML contains only the chosen variant,
 * both for the dynamic page (cookies()) and the static rewrite-mode page (/sm-v/<combo>/landing).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { compilePolicy } from '../packages/core/src/index.ts';
import { comboParams } from '../packages/edge/src/index.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';

// Free ports, so other local dev servers can't collide with the test.
const freePort = () => new Promise<number>((res, rej) => { const s = createServer(); s.on('error', rej); s.listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const CPORT = await freePort(), APORT = await freePort();

const COLLECTOR = `http://localhost:${CPORT}`, APP = `http://localhost:${APORT}`;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/130 Safari/537.36';
const procs: ChildProcess[] = [];
const up = async (url: string) => { for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).status < 500) return; } catch {} await new Promise((r) => setTimeout(r, 200)); } throw new Error('timeout ' + url); };

// Build output: every combination of the rewrite-mode page is prerendered (SSG), and the
// dynamic page is not.
const cfg = JSON.parse(readFileSync('examples/next/switchman.config.json', 'utf8'));
const manifest = JSON.parse(readFileSync('examples/next/.next/prerender-manifest.json', 'utf8'));
const combos = comboParams(compilePolicy(cfg), 'landing').map((p) => p.combo);
assert.equal(combos.length, 4);
for (const c of combos) assert.ok(manifest.routes[`/sm-v/${c}/landing`], `prerendered /sm-v/${c}/landing`);
assert.ok(manifest.dynamicRoutes['/sm-v/[combo]/landing'], 'static route uses generateStaticParams');
assert.ok(manifest.routes['/landing'], 'defaults fallback is static');
assert.ok(!manifest.routes['/'], 'home stays dynamic (cookies)');

try {
  procs.push(spawn('npx', ['tsx', 'packages/server/src/node.ts'], { env: { ...process.env, PORT: String(CPORT), SWITCHMAN_DB: ':memory:', SWITCHMAN_ADMIN_KEY: 'k' }, stdio: 'ignore' }));
  await up(COLLECTOR + '/health');
  const put = await fetch(`${COLLECTOR}/v1/sites/next-demo`, { method: 'PUT', headers: { authorization: 'Bearer k' }, body: JSON.stringify(cfg) });
  assert.equal(put.status, 200);
  procs.push(spawn('npx', ['next', 'start', '-p', String(APORT)], { cwd: 'examples/next', env: { ...process.env, SWITCHMAN_COLLECTOR: COLLECTOR }, stdio: 'ignore' }));
  await up(APP + '/');

  const seen = new Map<string, number>();
  for (let i = 0; i < 30; i++) {
    const res = await fetch(APP + '/', { headers: { 'user-agent': UA } });
    const html = await res.text();
    const set = res.headers.getSetCookie();
    const as = set.find((c) => c.startsWith('sm_as='));
    assert.ok(as, 'proxy sets sm_as');
    const v = /home\.hero\.(\w+)\./.exec(decodeURIComponent(as!))![1];
    const variants = [...html.matchAll(/data-sm-variant="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(variants, [v], 'HTML contains only the chosen variant');
    seen.set(v, (seen.get(v) || 0) + 1);
    // Same visitor again: same variant.
    const cookie = set.map((c) => c.split(';')[0]).join('; ');
    const again = await (await fetch(APP + '/', { headers: { 'user-agent': UA, cookie } })).text();
    assert.deepEqual([...again.matchAll(/data-sm-variant="(\w+)"/g)].map((m) => m[1]), [v], 'sticky');
  }
  assert.ok(seen.size === 2, `both variants served: ${JSON.stringify([...seen])}`);
  const bot = await fetch(APP + '/', { headers: { 'user-agent': 'Googlebot/2.1' } });
  assert.equal(bot.headers.getSetCookie().filter((c) => c.startsWith('sm_')).length, 0, 'bots untouched');
  assert.match(await bot.text(), /data-sm-variant="default"/);

  // Static rewrite mode: /landing serves the prerendered page for this visitor's combination.
  const combosSeen = new Map<string, number>();
  for (let i = 0; i < 30; i++) {
    const res = await fetch(APP + '/landing', { headers: { 'user-agent': UA } });
    const html = await res.text();
    const set = res.headers.getSetCookie();
    const as = decodeURIComponent(set.find((c) => c.startsWith('sm_as='))!.split(';')[0]);
    const want = {
      cta: /landing\.cta\.(\w+)\./.exec(as)![1],
      hero: /landing\.hero\.(\w+)\./.exec(as)![1],
    };
    const shown = [...html.matchAll(/data-sm-slot="(\w+)"><[a-z0-9]+ data-sm-variant="(\w+)"/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(Object.fromEntries(shown), want, 'static HTML contains only the chosen variants');
    assert.equal([...html.matchAll(/data-sm-variant=/g)].length, 2, 'one variant per slot');
    assert.match(res.headers.get('x-nextjs-cache') || res.headers.get('x-nextjs-prerender') || '', /HIT|1/, 'served from the prerendered output');
    const combo = `cta.${want.cta}~hero.${want.hero}`;
    combosSeen.set(combo, (combosSeen.get(combo) || 0) + 1);
    const cookie = set.map((c) => c.split(';')[0]).join('; ');
    const again = await (await fetch(APP + '/landing', { headers: { 'user-agent': UA, cookie } })).text();
    assert.equal(again, html, 'sticky');
  }
  assert.ok(combosSeen.size >= 3, `several combinations served: ${JSON.stringify([...combosSeen])}`);
  const botLanding = await fetch(APP + '/landing', { headers: { 'user-agent': 'Googlebot/2.1' } });
  const botHtml = await botLanding.text();
  assert.equal(botLanding.headers.getSetCookie().filter((c) => c.startsWith('sm_')).length, 0, 'bots untouched');
  assert.deepEqual([...botHtml.matchAll(/data-sm-variant="(\w+)"/g)].map((m) => m[1]), ['default', 'default'], 'bots get static defaults');
  console.log('next e2e ok:', JSON.stringify(Object.fromEntries(seen)), JSON.stringify(Object.fromEntries(combosSeen)));
} finally {
  for (const p of procs) p.kill();
}
