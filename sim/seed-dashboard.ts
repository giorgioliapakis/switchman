/** Seed a collector with simulated traffic and write the dashboard to .context/dashboard.html */
import { writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { createApp, Store } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { decide, rng, type Policy } from '../packages/core/src/index.ts';

let t = Date.UTC(2026, 10, 1);
const store = new Store(sqlite(':memory:'));
await store.migrate();
const app = createApp({ store, adminKey: 'k', runtimeJs: '', now: () => t });
const H = { authorization: 'Bearer k' };
const cfg = JSON.parse(readFileSync('examples/demo/switchman.config.json', 'utf8'));
await app.request('/v1/sites/demo', { method: 'PUT', headers: H, body: JSON.stringify(cfg) });
const truth: Record<string, Record<string, number>> = {
  hero: { default: 0.04, autopilot: 0.052, pain: 0.035 },
  cta: { default: 0, free: 0.006 },
  proof: { default: 0, numbers: 0.002 },
};
const r = rng(4);
for (let day = 0; day < 14; day++) {
  const P: Policy = await (await app.request('/v1/w/demo')).json();
  for (let i = 0; i < 1500; i++) {
    const device = r() < 0.55 ? 'mobile' : 'desktop';
    const ctx = { device, source: 'direct', ad_network: 'none', campaign: 'none', visit: 'new', time_of_day: 'morning', day_type: 'weekday' };
    const vid = `v${day}-${i}`, vis = `s${day}-${i}`;
    const d = decide(P, 'home', ctx, vid, vis);
    let p = 0;
    const ev = Object.entries(d.a).map(([k, a]) => { const s = k.split('.')[1]; p += truth[s][a.v]; return { t: 'x', page: 'home', slot: s, v: a.v, h: a.h, ctx }; });
    await app.request('/v1/e', { method: 'POST', body: JSON.stringify({ s: 'demo', vid, vis, pv: P.version, ev }) });
    if (r() < p) await app.request('/v1/e', { method: 'POST', body: JSON.stringify({ s: 'demo', vid, vis, ev: [{ t: 'c', event: 'signup' }] }) });
  }
  t += 864e5;
  await app.request('/v1/sites/demo/train', { method: 'POST', headers: H });
}
writeFileSync('.context/dashboard.html', await (await app.request('/dash/demo?key=k')).text());
console.log('wrote .context/dashboard.html');
