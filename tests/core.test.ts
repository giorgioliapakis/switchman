import { describe, expect, it } from 'vitest';
import {
  compilePolicy, decide, decodeAssign, deriveContext, encodeAssign, matchPage, matches,
  parseWindow, shape, trainSlot, unit, validateConfig, emptyArm, type Config, type Policy,
} from '../packages/core/src/index.ts';

const cfg: Config = {
  site: 'acme',
  objective: { events: 'signup' },
  pages: {
    home: { routes: ['/', '/index.html'], slots: { hero: { variants: ['a', 'b', 'c'] }, cta: { variants: ['x', 'y'], fixed_share: 1, weights: { x: 1, y: 3 } } } },
    blog: { routes: ['/blog/[slug]', '/docs/[...rest]'], slots: { promo: { variants: ['p0', 'p1'], only: { device: 'mobile' } } } },
  },
};
const P: Policy = compilePolicy(cfg);
const ctx = deriveContext({ ua: 'Mozilla/5.0 (Macintosh)', url: 'https://acme.com/', hour: 10, day: 2, returning: false });

describe('hash', () => {
  it('is deterministic and roughly uniform', () => {
    expect(unit('abc')).toBe(unit('abc'));
    const buckets = new Array(10).fill(0);
    for (let i = 0; i < 100000; i++) buckets[Math.floor(unit('k' + i) * 10)]++;
    for (const b of buckets) expect(Math.abs(b - 10000)).toBeLessThan(400);
  });
});

describe('conditions & routes', () => {
  it('evaluates nested conditions and audiences', () => {
    const aud = { meta_mobile: { ad_network: 'meta', device: 'mobile' } };
    const c = { device: 'mobile', ad_network: 'meta' };
    expect(matches('meta_mobile', c, aud)).toBe(true);
    expect(matches('nope', c, aud)).toBe(false);
    expect(matches({ any: [{ device: 'desktop' }, { ad_network: ['meta', 'tiktok'] }] }, c)).toBe(true);
    expect(matches({ not: { device: 'mobile' } }, c)).toBe(false);
    expect(matches({ campaign: 'none' }, c)).toBe(true); // missing dimension reads as "none"
  });
  it('matches route patterns', () => {
    expect(matchPage(P, '/')).toBe('home');
    expect(matchPage(P, '/index.html')).toBe('home');
    expect(matchPage(P, '/blog/hello')).toBe('blog');
    expect(matchPage(P, '/blog/hello/more')).toBe(null);
    expect(matchPage(P, '/docs/a/b/c')).toBe('blog');
    expect(matchPage(P, '/pricing')).toBe(null);
  });
});

describe('decide', () => {
  it('is deterministic and keeps choices for the visit', () => {
    const a = decide(P, 'home', ctx, 'v1', 's1');
    expect(decide(P, 'home', ctx, 'v1', 's1')).toEqual(a);
    const pinned = decide(P, 'home', ctx, 'v1', 's-other', { 'home.hero': { v: 'c', h: 'B' } });
    if (!a.control) expect(pinned.a['home.hero'].v).toBe('c');
  });
  it('holds out ~10% control (sticky per visitor) and explores ~5%', () => {
    let control = 0, explore = 0, n = 40000;
    for (let i = 0; i < n; i++) {
      const d = decide(P, 'home', ctx, 'v' + i, 's' + i);
      if (d.control) { control++; expect(d.a['home.hero']).toEqual({ v: 'a', h: 'C' }); }
      if (d.a['home.hero'].h === 'E') explore++;
    }
    expect(control / n).toBeGreaterThan(0.09); expect(control / n).toBeLessThan(0.11);
    expect(explore / (n - control)).toBeGreaterThan(0.04); expect(explore / (n - control)).toBeLessThan(0.06);
  });
  it('follows the allocation', () => {
    const Q = structuredClone(P);
    Q.pages.home.slots.hero.alloc = { '*': [0.1, 0.8, 0.1] };
    const counts: Record<string, number> = { a: 0, b: 0, c: 0 };
    let routed = 0;
    for (let i = 0; i < 30000; i++) {
      const r = decide(Q, 'home', ctx, 'v' + i, 's' + i).a['home.hero'];
      if (r.h === 'B') { counts[r.v]++; routed++; }
    }
    expect(counts.b / routed).toBeGreaterThan(0.78); expect(counts.b / routed).toBeLessThan(0.82);
  });
  it('fixed share splits by weights, sticky across visits', () => {
    let y = 0, n = 0;
    for (let i = 0; i < 20000; i++) {
      const r = decide(P, 'home', ctx, 'v' + i, 's' + i).a['home.cta'];
      if (r.h !== 'F') continue;
      n++; if (r.v === 'y') y++;
      expect(decide(P, 'home', ctx, 'v' + i, 'another-visit').a['home.cta'].v).toBe(r.v);
    }
    expect(y / n).toBeGreaterThan(0.73); expect(y / n).toBeLessThan(0.77);
  });
  it('respects slot and variant conditions', () => {
    for (let i = 0; i < 200; i++) expect(decide(P, 'blog', ctx, 'v' + i, 's' + i).a['blog.promo']).toEqual({ v: 'p0', h: 'D' });
    const Q = compilePolicy({ ...cfg, pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'], variant_rules: { b: { only: { device: 'mobile' } } } } } } } });
    for (let i = 0; i < 500; i++) expect(decide(Q, 'home', ctx, 'v' + i, 's' + i).a['home.hero'].v).toBe('a');
  });
  it('round-trips the assignment cookie', () => {
    const a = decide(P, 'home', ctx, 'v1', 's1').a;
    expect(decodeAssign(encodeAssign(a))).toEqual(a);
    expect(decodeAssign('garbage|x.y')).toEqual({});
  });
});

describe('training', () => {
  const arms = (xs: [number, number][]) => xs.map(([n, conv]) => ({ ...emptyArm(), n, conv }));
  it('allocates to the clear winner, keeps floors', () => {
    const m = trainSlot({ variants: ['a', 'b', 'c'], all: arms([[5000, 200], [5000, 300], [5000, 190]]), segs: {} });
    expect(m.alloc['*'][1]).toBeGreaterThan(0.9);
    expect(Math.min(...m.alloc['*'])).toBeGreaterThanOrEqual(0.02);
    expect(m.alloc['*'].reduce((a, b) => a + b, 0)).toBeCloseTo(1, 3);
  });
  it('stays uncertain with little data', () => {
    const m = trainSlot({ variants: ['a', 'b'], all: arms([[20, 1], [20, 2]]), segs: {} });
    expect(m.alloc['*'][1]).toBeLessThan(0.85);
    expect(m.alloc['*'][0]).toBeGreaterThan(0.15);
  });
  it('optimises value per visit, not just conversions', () => {
    // b converts less but each conversion is worth 3x.
    const all = [{ n: 5000, conv: 300, value: 300 * 10, value2: 300 * 100 }, { n: 5000, conv: 200, value: 200 * 30, value2: 200 * 900 }];
    expect(trainSlot({ variants: ['a', 'b'], all, segs: {} }).alloc['*'][0]).toBeGreaterThan(0.9);
    expect(trainSlot({ variants: ['a', 'b'], all, segs: {} }, { valued: true }).alloc['*'][1]).toBeGreaterThan(0.9);
  });
  it('splits a segment only on strong evidence', () => {
    const all = arms([[10000, 450], [10000, 450]]);
    const real = trainSlot({ variants: ['a', 'b'], all, segs: { 'device=mobile': arms([[5000, 150], [5000, 225]]), 'device=desktop': arms([[5000, 300], [5000, 225]]) } });
    expect(real.alloc['device=mobile']?.[1]).toBeGreaterThan(0.9);
    const noise = trainSlot({ variants: ['a', 'b'], all, segs: { 'device=mobile': arms([[300, 12], [300, 16]]) } });
    expect(noise.alloc['device=mobile']).toBeUndefined();
  });
  it('shape() caps and floors', () => {
    expect(shape([1, 0, 0], 0.05, 0.8)).toEqual([0.8, 0.1, 0.1]);
  });
});

describe('config', () => {
  it('accepts a good config and explains bad ones', () => {
    expect(validateConfig(cfg)).toEqual([]);
    const bad = validateConfig({
      site: 'bad site', objective: { events: [], window: '2 weeks' }, control: 0.9,
      pages: { home: { routes: ['nope'], slots: { hero: { variants: ['a'], personalize_by: ['zodiac'] } } } }, fixedShare: 1,
    } as any);
    expect(bad.join('\n')).toMatch(/site must be/);
    expect(bad.join('\n')).toMatch(/objective.events/);
    expect(bad.join('\n')).toMatch(/bad window/);
    expect(bad.join('\n')).toMatch(/control must be/);
    expect(bad.join('\n')).toMatch(/must start with/);
    expect(bad.join('\n')).toMatch(/at least 2 variants/);
    expect(bad.join('\n')).toMatch(/unknown dimension "zodiac"/);
    expect(bad.join('\n')).toMatch(/unknown field "fixedShare"/);
  });
  it('parses windows', () => {
    expect(parseWindow('30m')).toBe(1.8e6);
    expect(parseWindow('2d')).toBe(1.728e8);
  });
  it('keeps learned allocations when variants are unchanged, drops them when they change', () => {
    const p1 = compilePolicy(cfg);
    p1.pages.home.slots.hero.alloc = { '*': [0.2, 0.6, 0.2] };
    expect(compilePolicy(cfg, p1).pages.home.slots.hero.alloc).toEqual({ '*': [0.2, 0.6, 0.2] });
    const changed = structuredClone(cfg);
    changed.pages.home.slots.hero.variants = ['a', 'b', 'd'];
    expect(compilePolicy(changed, p1).pages.home.slots.hero.alloc).toBeUndefined();
    expect(compilePolicy(cfg, p1).version).toBe(p1.version + 1);
  });
});
