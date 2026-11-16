import { beforeEach, describe, expect, it } from 'vitest';
import { createApp, Store, trainAll } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { decide, rng, type Config, type Policy } from '../packages/core/src/index.ts';

const H = { authorization: 'Bearer admin' };
const HOUR = 3600e3, DAY = 864e5;
let t: number;
let store: Store;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  t = Date.UTC(2026, 9, 1);
  store = new Store(sqlite(':memory:'));
  await store.migrate();
  app = createApp({ store, adminKey: 'admin', runtimeJs: '', now: () => t });
});

const base = (over: Partial<Config> = {}): Config => ({
  site: 'acme',
  objective: { events: 'signup', window: '1h' },
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'c'] } } } },
  ...over,
});
const json = async (r: Response | Promise<Response>) => (await r).json() as Promise<any>;
const put = (c: Config) => app.request(`/v1/sites/${c.site}`, { method: 'PUT', headers: H, body: JSON.stringify(c) });
const act = (body: object) => app.request('/v1/sites/acme/act', { method: 'POST', headers: H, body: JSON.stringify(body) });
const get = (path: string) => json(app.request(`/v1/sites/acme/${path}`, { headers: H }));
const train = () => json(app.request('/v1/sites/acme/train', { method: 'POST', headers: H }));
const policy = (): Promise<Policy> => json(app.request('/v1/w/acme'));
const beacon = (b: object, headers: Record<string, string> = {}) => app.request('/v1/e', { method: 'POST', headers, body: JSON.stringify({ s: 'acme', ...b }) });

/**
 * Simulated traffic through the real ingest. rates[page][slot][variant] = P(convert);
 * a visit converts with the max over its slots' rates. Returns visitors by variant.
 */
async function traffic(n: number, rates: Record<string, Record<string, number>>, opts: { page?: string; event?: string; spread?: number; seed?: number; ctx?: object; extra?: (vid: string, a: any) => object[] } = {}) {
  const P = await policy();
  const r = rng(opts.seed ?? 1);
  const page = opts.page || 'home';
  for (let i = 0; i < n; i++) {
    const vid = `v${page}${opts.seed ?? 1}-${t}-${i}`, vis = `s${page}${opts.seed ?? 1}-${t}-${i}`;
    const ctx = { device: 'desktop', ...(opts.ctx || {}) };
    const d = decide(P, page, ctx, vid, vis);
    const ev: object[] = [];
    let p = 0;
    for (const [k, a] of Object.entries(d.a)) {
      const slot = k.split('.')[1];
      ev.push({ t: 'x', page, slot, v: a.v, h: a.h, ctx, ver: P.pages[page].slots[slot].ver?.[a.v] });
      p = Math.max(p, rates[slot]?.[a.v] ?? 0);
    }
    await beacon({ vid, vis, pv: P.version, ev });
    if (r() < p) await beacon({ vid, vis, ev: [{ t: 'c', event: opts.event || 'signup', id: `c-${vid}` }] });
    for (const x of opts.extra?.(vid, d.a) || []) await beacon({ vid, vis, ev: [x] });
    t += (opts.spread ?? 0);
  }
}

describe('live changes without a deploy', () => {
  it('pause / resume / retire / promote / reset / revert, with history and drift', async () => {
    await put(base());
    expect((await act({ action: 'pause', page: 'home', slot: 'hero', variant: 'a' })).status).toBe(400); // default
    expect((await json(act({ action: 'pause', page: 'home', slot: 'hero', variant: 'zzz' }))).error).toMatch(/unknown variant/);

    await act({ action: 'pause', page: 'home', slot: 'hero', variant: 'b' });
    let P = await policy();
    expect(P.pages.home.slots.hero.off).toEqual(['b']);
    for (let i = 0; i < 300; i++) expect(decide(P, 'home', {}, 'v' + i, 's' + i).a['home.hero'].v).not.toBe('b');

    await act({ action: 'resume', page: 'home', slot: 'hero', variant: 'b' });
    expect((await policy()).pages.home.slots.hero.off).toBeUndefined();

    await act({ action: 'retire', page: 'home', slot: 'hero', variant: 'c' });
    expect((await json(act({ action: 'resume', page: 'home', slot: 'hero', variant: 'c' }))).error).toMatch(/retired/);

    const before = (await policy()).version;
    await act({ action: 'promote', page: 'home', slot: 'hero', variant: 'b', note: 'clear winner' });
    P = await policy();
    expect(P.version).toBe(before + 1);
    expect(P.pages.home.slots.hero.d).toBe('b');
    // The control now sees the promoted variant.
    let control = 0;
    for (let i = 0; i < 2000; i++) {
      const d = decide(P, 'home', {}, 'v' + i, 's' + i);
      if (d.control) { control++; expect(d.a['home.hero']).toEqual({ v: 'b', h: 'C' }); }
    }
    expect(control).toBeGreaterThan(100);

    const show = await get('show');
    expect(show.drift.map((d: any) => d.kind).sort()).toEqual(['promoted', 'retired']);
    const hist = await get('history');
    expect(hist.map((h: any) => h.reason)).toEqual(['promote home.hero.b (clear winner)', 'retire home.hero.c', 'resume home.hero.b', 'pause home.hero.b', 'config push']);

    // Revert to right after the pause.
    await act({ action: 'revert', version: hist[3].version });
    P = await policy();
    expect(P.pages.home.slots.hero.off).toEqual(['b']);
    expect(P.pages.home.slots.hero.d).toBeUndefined();

    await act({ action: 'reset', page: 'home', slot: 'hero' });
    expect((await policy()).pages.home.slots.hero.off).toBeUndefined();
  });

  it('records learnings when variants are promoted or retired', async () => {
    await put(base({ pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'c'], variant_info: { b: { description: 'Outcome-led headline', hypothesis: 'Visitors care about results', tags: ['headline', 'outcome'] } } } } } } }));
    await traffic(1500, { hero: { a: 0.05, b: 0.12, c: 0.04 } });
    t += 2 * HOUR;
    await train();
    await act({ action: 'promote', page: 'home', slot: 'hero', variant: 'b' });
    await act({ action: 'retire', page: 'home', slot: 'hero', variant: 'c' });
    const ls = await get('learnings');
    expect(ls).toHaveLength(2);
    const won = ls.find((l: any) => l.kind === 'promote');
    expect(won).toMatchObject({ variant: 'b', result: 'won', against: 'a', description: 'Outcome-led headline', tags: ['headline', 'outcome'] });
    expect(won.rate).toBeGreaterThan(won.defaultRate);
    expect(ls.find((l: any) => l.kind === 'retire')).toMatchObject({ variant: 'c', result: 'lost' });
  });
});

describe('measurement', () => {
  it('per-page objectives', async () => {
    await put(base({
      pages: {
        home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } },
        pricing: { routes: ['/pricing'], objective: { events: 'checkout', window: '1h' }, slots: { plan: { variants: ['x', 'y'] } } },
      },
    }));
    await traffic(400, { hero: { a: 0.1, b: 0.1 } });
    await traffic(400, { plan: { x: 0.05, y: 0.3 } }, { page: 'pricing', event: 'checkout', seed: 2 });
    t += 2 * HOUR;
    const rep = await train();
    expect(rep.pages.pricing.objective.events).toEqual(['checkout']);
    const y = rep.pages.pricing.slots.plan.arms[1];
    expect(y.conv).toBeGreaterThan(50);
    expect(rep.pages.home.slots.hero.arms.reduce((a: number, x: any) => a + x.conv, 0)).toBeGreaterThan(20);
  });

  it('identify links server conversions sent by account', async () => {
    const { secret } = await json(put(base({ objective: { events: 'paid', window: '24h', value: true } })));
    await beacon({ vid: 'v1', vis: 's1', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'b', h: 'B', ctx: {} }, { t: 'i', account: 'user_42' }] });
    const r = await app.request('/v1/sites/acme/events', { method: 'POST', headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify({ id: 'inv_1', account: 'user_42', event: 'paid', value: 99 }) });
    expect(r.status).toBe(200);
    t += 25 * HOUR;
    const rep = await train();
    expect(rep.pages.home.slots.hero.arms[1]).toMatchObject({ n: 1, conv: 1, value: 99 });
  });

  it('records country from the edge header, never the IP', async () => {
    await put(base());
    await beacon({ vid: 'v1', vis: 's1', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'a', h: 'B', ctx: { device: 'mobile' } }] }, { 'cf-ipcountry': 'au' });
    const [row] = await store.sql.all<{ ctx: string }>('SELECT ctx FROM exposures');
    expect(JSON.parse(row.ctx)).toEqual({ device: 'mobile', country: 'AU' });
  });

  it('secondary outcomes are reported; guardrails hold a harmful variant at the floor', async () => {
    await put(base({
      outcomes: ['purchase'], guardrails: { purchase: 'up' },
      pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'c'] } } } },
    }));
    // b wins signups but kills purchases.
    await traffic(3000, { hero: { a: 0.05, b: 0.09, c: 0.05 } }, {
      extra: (vid, a) => (a['home.hero'].v === 'b' ? (Number(vid.slice(-1)) < 1 ? [{ t: 'c', event: 'purchase', id: 'p' + vid }] : []) : Number(vid.slice(-1)) < 5 ? [{ t: 'c', event: 'purchase', id: 'p' + vid }] : []),
    });
    t += 2 * HOUR;
    const rep = await train();
    const b = rep.pages.home.slots.hero.arms[1];
    expect(b.outcomes.purchase.rate).toBeLessThan(0.15);
    expect(b.guardrails.purchase.pBetter).toBeLessThan(0.05);
    expect(b.label).toBe('guarded');
    expect(rep.pages.home.slots.hero.share[1]).toBeLessThanOrEqual(0.02);
    const pl = await get('plan');
    expect(pl.recommendations.some((r: any) => r.type === 'retire' && r.variant === 'b')).toBe(true);
  });

  it('expectations and parent warm starts shape early routing', async () => {
    await put(base({ pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'c'], variant_info: { c: { expect: 0.5 } } } } } } }));
    await traffic(600, { hero: { a: 0.08, b: 0.08, c: 0.08 } });
    t += 2 * HOUR;
    let rep = await train();
    const arms = rep.pages.home.slots.hero.arms;
    // The expectation pulls c's prediction above what its own data alone says.
    expect(arms[2].predicted).toBeGreaterThan(arms[2].conv / arms[2].n + 0.01);
    expect(arms[1].predicted).toBeLessThan(arms[1].conv / arms[1].n + 0.01);

    await put(base({ pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'b2'], variant_info: { b2: { parent: 'b' } } } } } } }));
    rep = await train();
    expect(rep.pages.home.slots.hero.arms[2].predicted).toBeGreaterThan(0.04); // starts near its parent, not at zero
  });

  it('edits to a variant (new version) keep half the weight of older evidence', async () => {
    await put(base());
    await traffic(300, { hero: { a: 0.1, b: 0.1, c: 0.1 } });
    t += 2 * HOUR;
    const before = (await train()).pages.home.slots.hero.arms[1].n;
    await app.request('/v1/sites/acme/versions', { method: 'PUT', headers: H, body: JSON.stringify({ 'home.hero.b': 'h2' }) });
    expect((await policy()).pages.home.slots.hero.ver).toEqual({ b: 'h2' });
    // Old exposures carried no version, so they count fully; a new version mismatch halves them.
    await store.sql.run(`UPDATE exposures SET ver = 'h1' WHERE variant = 'b'`);
    const after = (await train()).pages.home.slots.hero.arms[1].n;
    expect(after).toBe(Math.round(before / 2));
  });

  it('detects tracking gaps, excludes them, and flags them', async () => {
    await put(base({ objective: { events: 'signup', window: '30m' } }));
    await traffic(600, { hero: { a: 0.2, b: 0.2, c: 0.2 } }, { spread: 30_000 }); // 5h of normal traffic
    await traffic(600, { hero: {} }, { spread: 30_000, seed: 3 }); // 5h: visits but tracking broke
    await traffic(300, { hero: { a: 0.2, b: 0.2, c: 0.2 } }, { spread: 30_000, seed: 4 });
    t += HOUR;
    const rep = await train();
    expect(rep.gaps.length).toBe(1);
    expect(rep.gaps[0].reason).toMatch(/expected/);
    const n = rep.pages.home.slots.hero.arms.reduce((a: number, x: any) => a + x.n, 0);
    expect(n).toBeLessThan(1500 * 0.9 * 0.8); // the gap's visits are not counted as failures
    const doc = await get('doctor');
    expect(doc.some((d: any) => d.id === 'D06')).toBe(true);
  });

  it('measures lift per era and builds a gain series', async () => {
    await put(base());
    for (let d = 0; d < 3; d++) { await traffic(500, { hero: { a: 0.05, b: 0.1, c: 0.05 } }, { seed: d }); t += DAY; await train(); }
    let rep = await train();
    expect(rep.pages.home.series.length).toBe(3);
    expect(rep.pages.home.era.start).toBeNull();
    await act({ action: 'promote', page: 'home', slot: 'hero', variant: 'b' });
    t += 2 * HOUR;
    rep = await train();
    expect(rep.pages.home.era.start).not.toBeNull();
    expect(rep.pages.home.lift.routed.n).toBe(0); // new era: nothing measured yet
    expect(rep.pages.home.liftAllTime.routed.n).toBeGreaterThan(1000);
  });
});

describe('health', () => {
  it('doctor explains a site with no traffic, then a healthy one', async () => {
    await put(base());
    let doc = await get('doctor');
    expect(doc.find((d: any) => d.id === 'D03').level).toBe('error');
    await traffic(800, { hero: { a: 0.1, b: 0.1, c: 0.1 } });
    doc = await get('doctor');
    expect(doc.find((d: any) => d.id === 'D03').level).toBe('ok');
    expect(doc.find((d: any) => d.id === 'D07').level).toBe('ok');
    expect(doc.filter((d: any) => d.level === 'error')).toEqual([]);
  });

  it('flags a sample ratio mismatch', async () => {
    await put(base());
    await traffic(1000, { hero: {} });
    await store.sql.run(`DELETE FROM exposures WHERE how = 'C' AND rowid % 2 = 0`); // lose half the control
    const doc = await get('doctor');
    expect(doc.find((d: any) => d.id === 'D07').level).toBe('error');
  });

  it('pulse shows the last hour', async () => {
    await put(base());
    await traffic(20, { hero: { a: 1, b: 1, c: 1 } });
    const p = await get('pulse');
    expect(p.exposures[0]).toMatchObject({ page: 'home', slot: 'hero', n: 20 });
    expect(p.conversions[0]).toMatchObject({ event: 'signup', n: 20 });
  });
});

describe('autopilot', () => {
  const win = { hero: { a: 0.04, b: 0.09, c: 0.035 } };

  it('plans promotion only after the leader holds for min_days, and lines up challengers', async () => {
    await put(base({ autopilot: { min_days: 3, min_conversions: 50 } }));
    for (let d = 0; d < 2; d++) { await traffic(1500, win, { seed: d }); t += DAY; await train(); }
    let recs = (await get('plan')).recommendations;
    expect(recs.some((r: any) => r.type === 'promote')).toBe(false);
    for (let d = 2; d < 5; d++) { await traffic(1500, win, { seed: d }); t += DAY; await train(); }
    recs = (await get('plan')).recommendations;
    const p = recs.find((r: any) => r.type === 'promote');
    expect(p).toMatchObject({ variant: 'b', auto: false, command: 'switchman act promote home/hero:b' });
    expect(recs.some((r: any) => r.type === 'challenge')).toBe(true);
    expect(recs.some((r: any) => r.type === 'retire' && r.variant === 'c')).toBe(true);
  });

  it('acts on its own only when the site opted in', async () => {
    await put(base({ autopilot: { min_days: 1, min_conversions: 50 } }));
    for (let d = 0; d < 3; d++) { await traffic(1500, win, { seed: d }); t += DAY; await trainAll(store, t); }
    expect((await policy()).pages.home.slots.hero.d).toBeUndefined();

    await put(base({ autopilot: { promote: true, min_days: 1, min_conversions: 50 } }));
    await trainAll(store, t);
    expect((await policy()).pages.home.slots.hero.d).toBe('b');
    const hist = await get('history');
    expect(hist[0]).toMatchObject({ actor: 'autopilot', reason: 'promote home.hero.b (autopilot)' });
    expect((await get('learnings'))[0]).toMatchObject({ variant: 'b', result: 'won', actor: 'autopilot' });
  });

  it('show gives agents one compact status', async () => {
    await put(base());
    await traffic(500, win);
    t += 2 * HOUR;
    await train();
    const s = await get('show');
    expect(Object.keys(s)).toEqual(['site', 'version', 'trainedAt', 'totals', 'pages', 'drift', 'gaps', 'next']);
    expect(s.pages.home.slots.hero.variants[0]).toMatchObject({ variant: 'a', default: true });
    expect(s.pages.home.scorecards.length).toBe(2);
    const dash = await app.request('/dash/acme?key=admin');
    expect(await dash.text()).toContain('Measured gain vs control');
  });
});
