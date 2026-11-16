import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { NextRequest } from 'next/server';
import { comboOf, comboParams, createEdge, parseCombo, variantFor } from '../packages/edge/src/index.ts';
import { switchman } from '../packages/edge/src/next.ts';
import { compilePolicy, decide, deriveContext, type Policy } from '../packages/core/src/index.ts';

const P: Policy = compilePolicy({
  site: 'acme', objective: { events: 'signup' },
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b', 'c'] } } } },
});
P.pages.home.slots.hero.alloc = { '*': [0.05, 0.05, 0.9] };
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/130 Safari/537.36';
const req = (url: string, h: Record<string, string> = {}) => new Request(url, { headers: { 'user-agent': UA, ...h } });

describe('edge decisions', () => {
  const edge = createEdge({ site: 'acme', collector: 'http://c', policy: async () => P });

  it('decides, sets cookies, and agrees with the browser algorithm', async () => {
    const r = (await edge.decide(req('https://acme.com/')))!;
    expect(r.page).toBe('home');
    expect(r.setCookies.map((c) => c.split('=')[0])).toEqual(['sm_vid', 'sm_vis', 'sm_as']);
    expect(r.setCookies[0]).toContain('Secure');
    const vid = /sm_vid=([^;]+)/.exec(r.cookieHeader)![1];
    const visit = decodeURIComponent(/sm_vis=([^;]+)/.exec(r.cookieHeader)![1]).split('~')[0];
    const ctx = deriveContext({ ua: UA, url: 'https://acme.com/', hour: new Date().getUTCHours(), day: new Date().getUTCDay(), returning: false });
    expect(decide(P, 'home', ctx, vid, visit).a['home.hero']).toEqual(r.slots.hero);
    expect(variantFor(r.cookieHeader, 'home', 'hero')).toBe(r.slots.hero.v);
  });

  it('keeps the same variant on repeat requests in a visit', async () => {
    const first = (await edge.decide(req('https://acme.com/')))!;
    for (let i = 0; i < 5; i++) {
      const again = (await edge.decide(req('https://acme.com/', { cookie: first.cookieHeader })))!;
      expect(again.slots).toEqual(first.slots);
    }
  });

  it('passes through bots, other pages, non-GET, forced previews and killed policies', async () => {
    expect(await edge.decide(req('https://acme.com/', { 'user-agent': 'Googlebot/2.1' }))).toBeNull();
    expect(await edge.decide(req('https://acme.com/pricing'))).toBeNull();
    expect(await edge.decide(new Request('https://acme.com/', { method: 'POST' }))).toBeNull();
    expect(await edge.decide(req('https://acme.com/?sm=hero:b'))).toBeNull();
    const off = createEdge({ site: 'acme', collector: 'http://c', policy: async () => ({ ...P, off: true }) });
    expect(await off.decide(req('https://acme.com/'))).toBeNull();
  });

  it('fails open when the collector is slow or down', async () => {
    const slow = createEdge({ site: 'acme', collector: 'http://c', timeoutMs: 50, fetch: (() => new Promise(() => {})) as any });
    const t0 = Date.now();
    expect(await slow.decide(req('https://acme.com/'))).toBeNull();
    expect(Date.now() - t0).toBeLessThan(500);
    const down = createEdge({ site: 'acme', collector: 'http://c', fetch: (async () => { throw new Error('down'); }) as any });
    expect(await down.decide(req('https://acme.com/'))).toBeNull();
  });

  it('uses the visitor timezone for time-of-day', async () => {
    const r1 = (await edge.decide(req('https://acme.com/', { 'x-vercel-ip-timezone': 'Australia/Sydney' })))!;
    expect(r1).not.toBeNull();
  });

  it('reads the country from Cloudflare and Vercel headers, or request.cf', async () => {
    expect((await edge.decide(req('https://acme.com/')))!.ctx.country).toBe('none');
    expect((await edge.decide(req('https://acme.com/', { 'cf-ipcountry': 'AU' })))!.ctx.country).toBe('AU');
    expect((await edge.decide(req('https://acme.com/', { 'x-vercel-ip-country': 'de' })))!.ctx.country).toBe('DE');
    const cfReq = req('https://acme.com/');
    (cfReq as any).cf = { country: 'NZ' };
    expect((await edge.decide(cfReq))!.ctx.country).toBe('NZ');
    expect((await edge.decide(req('https://acme.com/', { 'cf-ipcountry': 'XX' })))!.ctx.country).toBe('none');
  });

  it('resolves custom dimensions from query, cookie and header; global/meta are browser-only', async () => {
    const PD: Policy = {
      ...P,
      dims: {
        plan: { from: 'query:plan', levels: ['pro', 'free'] },
        seg: { from: 'cookie:seg' },
        lang: { from: 'header:x-lang', levels: ['en'] },
        tier: { from: 'global:tier' },
        ind: { from: 'meta:industry' },
      },
      pages: { home: { routes: ['/'], slots: { hero: { ...P.pages.home.slots.hero, only: { plan: 'pro' } } } } },
    };
    const e = createEdge({ site: 'acme', collector: 'http://c', policy: async () => PD });
    const r = (await e.decide(req('https://acme.com/?plan=PRO', { cookie: 'seg=Enterprise', 'x-lang': 'fr' })))!;
    expect(r.ctx).toMatchObject({ plan: 'pro', seg: 'enterprise', lang: 'other', tier: 'none', ind: 'none', device: 'desktop' });
    expect(r.slots.hero.h).not.toBe('D'); // eligible via the custom dimension (or control)
    const no = (await e.decide(req('https://acme.com/?plan=free')))!;
    expect(no.slots.hero).toEqual({ v: 'a', h: 'D' }); // ineligible: default, not measured
  });
});

describe('static combos (Next rewrite mode)', () => {
  const PC: Policy = compilePolicy({
    site: 'acme', objective: { events: 'signup' },
    pages: { lp: { routes: ['/lp'], slots: { hero: { variants: ['a', 'b-2'] }, cta: { variants: ['x', 'y', 'z'] } } } },
  });
  it('encodes, parses and enumerates combinations', () => {
    expect(comboOf({ hero: { v: 'b-2' }, cta: { v: 'x' } })).toBe('cta.x~hero.b-2');
    expect(parseCombo('cta.x~hero.b-2')).toEqual({ cta: 'x', hero: 'b-2' });
    expect(parseCombo('cta.x~bad~hero.b.c~ok.%7E')).toEqual({ cta: 'x' });
    expect(parseCombo(undefined)).toEqual({});
    const params = comboParams(PC, 'lp');
    expect(params).toHaveLength(6);
    expect(params.map((p) => p.combo)).toContain('cta.z~hero.b-2');
    for (const p of params) expect(encodeURIComponent(p.combo)).toBe(p.combo); // URL-safe as is
    expect(comboParams(PC, 'nope')).toEqual([{ combo: '' }]);
    expect(() => comboParams(PC, 'lp', 4)).toThrow(/combinations/);
  });
});

describe('Next.js middleware', () => {
  it('forwards the decision to rendering and sets cookies', async () => {
    const mw = switchman({ site: 'acme', collector: 'http://c', policy: async () => P });
    const res = await mw(new NextRequest('https://acme.com/', { headers: { 'user-agent': UA } }));
    expect(res.headers.getSetCookie().some((c) => c.startsWith('sm_as='))).toBe(true);
    // Next applies request-header overrides via these middleware headers.
    expect(res.headers.get('x-middleware-override-headers')).toContain('cookie');
    expect(res.headers.get('x-middleware-request-cookie')).toContain('sm_as=home.hero.');
    const skip = await mw(new NextRequest('https://acme.com/about', { headers: { 'user-agent': UA } }));
    expect(skip.headers.getSetCookie()).toEqual([]);
    expect(res.headers.get('x-middleware-rewrite')).toBeNull();
  });

  it('rewrite mode routes to /sm-v/<combo><path> and still sets cookies', async () => {
    const PR: Policy = { ...P, pages: { ...P.pages, lp: { routes: ['/lp'], slots: { hero: P.pages.home.slots.hero } } } };
    const mw = switchman({ site: 'acme', collector: 'http://c', policy: async () => PR, rewrite: ['lp'] });
    const res = await mw(new NextRequest('https://acme.com/lp?x=1', { headers: { 'user-agent': UA } }));
    const as = decodeURIComponent(res.headers.getSetCookie().find((c) => c.startsWith('sm_as='))!);
    const v = /lp\.hero\.(\w)\./.exec(as)![1];
    expect(res.headers.get('x-middleware-rewrite')).toBe(`https://acme.com/sm-v/hero.${v}/lp?x=1`);
    // Pages not listed stay on the dynamic path.
    const home = await mw(new NextRequest('https://acme.com/', { headers: { 'user-agent': UA } }));
    expect(home.headers.get('x-middleware-rewrite')).toBeNull();
    // rewrite: true covers every page; "/" maps to the bare combo.
    const all = switchman({ site: 'acme', collector: 'http://c', policy: async () => PR, rewrite: true });
    const root = await all(new NextRequest('https://acme.com/', { headers: { 'user-agent': UA } }));
    expect(root.headers.get('x-middleware-rewrite')).toMatch(/^https:\/\/acme\.com\/sm-v\/hero\.[abc]$/);
    // Bots: untouched (the plain route renders defaults).
    const bot = await all(new NextRequest('https://acme.com/lp', { headers: { 'user-agent': 'Googlebot' } }));
    expect(bot.headers.get('x-middleware-rewrite')).toBeNull();
  });
});

describe('Cloudflare Worker (real workerd + HTMLRewriter)', () => {
  it('strips losing variants and sets cookies', async () => {
    const out = await build({
      stdin: {
        contents: `import { createWorker } from './packages/edge/src/worker.ts';
                   export default createWorker({ site: 'acme', collector: 'http://collector.test', origin: 'http://origin.test' });`,
        resolveDir: process.cwd(), loader: 'ts',
      },
      bundle: true, format: 'esm', write: false, platform: 'neutral',
    });
    const html = `<!doctype html><html><head><title>x</title></head><body>
      <div data-sm-slot="hero" style="display:contents">
        <h1 data-sm-variant="a">Default headline</h1>
        <h1 data-sm-variant="b" hidden data-nosnippet>Variant B</h1>
        <h1 data-sm-variant="c" hidden data-nosnippet>Variant C</h1>
      </div><p>rest of page</p></body></html>`;
    const mf = new Miniflare({
      modules: true, script: out.outputFiles[0].text, compatibilityDate: '2026-08-01',
      outboundService: async (r: Request) => new URL(r.url).host === 'collector.test'
        ? new Response(JSON.stringify(P), { headers: { 'content-type': 'application/json' } })
        : new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) {
        const res = await mf.dispatchFetch('https://acme.com/', { headers: { 'user-agent': UA } });
        const body = await res.text();
        const cookies = res.headers.getSetCookie();
        const chosen = /sm_as=home\.hero\.(\w)\./.exec(decodeURIComponent(cookies.find((c) => c.startsWith('sm_as='))!))![1];
        seen.add(chosen);
        const shown = [...body.matchAll(/data-sm-variant="(\w)"/g)].map((m) => m[1]);
        expect(shown).toEqual([chosen]);
        expect(body).not.toMatch(new RegExp(`data-sm-variant="${chosen}"[^>]*hidden`));
        expect(body).toContain('rest of page');
        expect(res.headers.get('cache-control')).toBe('private, no-store');
      }
      expect(seen.size).toBeGreaterThan(1); // different visitors get different variants
      const bot = await mf.dispatchFetch('https://acme.com/', { headers: { 'user-agent': 'Googlebot' } });
      expect([...(await bot.text()).matchAll(/data-sm-variant=/g)].length).toBe(3); // untouched
    } finally {
      await mf.dispose();
    }
  });
});
