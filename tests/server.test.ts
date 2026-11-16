import { beforeEach, describe, expect, it } from 'vitest';
import { createApp, Store } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { decide, type Config, type Policy } from '../packages/core/src/index.ts';

const ADMIN = { authorization: 'Bearer admin' };
const config: Config = {
  site: 'acme',
  objective: { events: ['signup'], window: '1h' },
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'], personalize_by: ['device'] } } } },
};

let t = Date.UTC(2026, 10, 1);
let app: ReturnType<typeof createApp>;
let store: Store;

beforeEach(async () => {
  t = Date.UTC(2026, 10, 1);
  store = new Store(sqlite(':memory:'));
  await store.migrate();
  app = createApp({ store, adminKey: 'admin', runtimeJs: 'var Switchman={init:function(){}};', now: () => t });
});

const push = (c = config) => app.request(`/v1/sites/${c.site}`, { method: 'PUT', headers: ADMIN, body: JSON.stringify(c) });
const beacon = (body: unknown) => app.request('/v1/e', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) });

describe('collector', () => {
  it('requires the admin key and validates configs', async () => {
    expect((await app.request('/v1/sites/acme', { method: 'PUT', body: '{}' })).status).toBe(401);
    const r = await app.request('/v1/sites/acme', { method: 'PUT', headers: ADMIN, body: JSON.stringify({ ...config, control: 2 }) });
    expect(r.status).toBe(400);
    expect((await r.json()).errors[0]).toMatch(/control/);
  });

  it('serves the script and policy; unknown sites get a harmless no-op', async () => {
    const pushed = await (await push()).json();
    expect(pushed.secret).toMatch(/^ocs_/);
    const js = await app.request('/v1/s/acme.js');
    expect(js.headers.get('cache-control')).toContain('stale-while-revalidate');
    const text = await js.text();
    expect(text).toContain('Switchman.init({"site":"acme"');
    expect(text).toContain('"e":"http://localhost"');
    expect(await (await app.request('/v1/s/nope.js')).text()).toMatch(/^\/\*/);
    const p: Policy = await (await app.request('/v1/w/acme')).json();
    expect(p.pages.home.slots.hero.alloc!['*']).toEqual([0.5, 0.5]);
  });

  it('runs the full learning loop: exposures + conversions -> training -> report', async () => {
    await push();
    // Simulate 2,000 visits on desktop where b converts 3x as often as a.
    const P: Policy = await (await app.request('/v1/w/acme')).json();
    const ctx = { device: 'desktop' };
    for (let i = 0; i < 2000; i++) {
      const vid = 'v' + i, vis = 's' + i;
      const d = decide(P, 'home', ctx, vid, vis);
      const a = d.a['home.hero'];
      await beacon({ s: 'acme', vid, vis, pv: P.version, ev: [{ t: 'x', page: 'home', slot: 'hero', v: a.v, h: a.h, ctx }] });
      const p = a.v === 'b' ? 0.15 : 0.05;
      if ((i * 7919) % 1000 < p * 1000) await beacon({ s: 'acme', vid, vis, ev: [{ t: 'c', event: 'signup', id: 'c' + i }] });
    }
    // Duplicate exposure in the same visit is ignored; malformed events are dropped.
    await beacon({ s: 'acme', vid: 'v1', vis: 's1', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'a', h: 'B' }, { t: 'x', page: 'home', slot: 'hero', v: 'zzz', h: 'B' }] });
    expect((await store.counts('acme')).exposures).toBe(2000);

    // Windows haven't closed yet: nothing is learned.
    let rep = await (await app.request('/v1/sites/acme/train', { method: 'POST', headers: ADMIN })).json();
    expect(rep.pages.home.slots.hero.arms[0].n).toBe(0);

    t += 2 * 3600e3;
    rep = await (await app.request('/v1/sites/acme/train', { method: 'POST', headers: ADMIN })).json();
    const arms = rep.pages.home.slots.hero.arms;
    expect(arms[0].n + arms[1].n).toBeGreaterThan(1700); // control excluded
    expect(arms[1].rate).toBeGreaterThan(arms[0].rate);
    expect(rep.pages.home.slots.hero.alloc['*'][1]).toBeGreaterThan(0.9);
    expect(rep.pages.home.lift.control.n).toBeGreaterThan(150);

    const P2: Policy = await (await app.request('/v1/w/acme')).json();
    expect(P2.version).toBeGreaterThan(P.version);
    const report = await (await app.request('/v1/sites/acme/report', { headers: ADMIN })).json();
    expect(report.totals).toEqual({ exposures: 2000, conversions: expect.any(Number) });
    const dash = await app.request('/dash/acme?key=admin');
    expect(await dash.text()).toContain('Measured gain vs control');
  });

  it('accepts trusted server conversions with values (and idempotent ids)', async () => {
    const { secret } = await (await push({ ...config, objective: { events: 'purchase', window: '1h', value: true } })).json();
    await beacon({ s: 'acme', vid: 'v1', vis: 's1', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'b', h: 'B', ctx: {} }] });
    const send = () => app.request('/v1/sites/acme/events', {
      method: 'POST', headers: { authorization: `Bearer ${secret}` },
      body: JSON.stringify({ events: [{ id: 'pi_123', vid: 'v1', event: 'purchase', value: 49 }] }),
    });
    expect((await send()).status).toBe(200);
    await send();
    expect((await app.request('/v1/sites/acme/events', { method: 'POST', body: '{}' })).status).toBe(401);
    t += 2 * 3600e3;
    const rep = await (await app.request('/v1/sites/acme/train', { method: 'POST', headers: ADMIN })).json();
    const b = rep.pages.home.slots.hero.arms[1];
    expect(b).toMatchObject({ n: 1, conv: 1, value: 49 });
  });

  it('ignores browser-sent values for value objectives (they can be forged)', async () => {
    await push({ ...config, objective: { events: 'purchase', window: '1h', value: true } });
    await beacon({ s: 'acme', vid: 'v1', vis: 's1', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'b', h: 'B', ctx: {} }, { t: 'c', event: 'purchase', value: 1e9 }] });
    t += 2 * 3600e3;
    const rep = await (await app.request('/v1/sites/acme/train', { method: 'POST', headers: ADMIN })).json();
    expect(rep.pages.home.slots.hero.arms[1]).toMatchObject({ conv: 1, value: 0 });
  });

  it('kill switch turns everything off and survives retraining', async () => {
    await push();
    await app.request('/v1/sites/acme/kill', { method: 'POST', headers: ADMIN, body: '{}' });
    await app.request('/v1/sites/acme/train', { method: 'POST', headers: ADMIN });
    expect((await (await app.request('/v1/w/acme')).json()).off).toBe(true);
    await app.request('/v1/sites/acme/kill', { method: 'POST', headers: ADMIN, body: '{"off":false}' });
    expect((await (await app.request('/v1/w/acme')).json()).off).toBe(false);
  });

  it('rejects junk beacons', async () => {
    await push();
    expect((await app.request('/v1/e', { method: 'POST', body: 'not json' })).status).toBe(400);
    expect((await beacon({ s: 'nope', vid: 'a', vis: 'b', ev: [] })).status).toBe(404);
    expect((await beacon({ s: 'acme', vid: 'x'.repeat(500), vis: 'b', ev: [] })).status).toBe(400);
  });
});
