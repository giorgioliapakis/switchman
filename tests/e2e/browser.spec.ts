import { expect, test, type Browser, type BrowserContextOptions, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { inject, snippet } from '../../packages/cli/src/html.ts';

const ADMIN = { authorization: 'Bearer test-admin' };
const CHROME_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const config = JSON.parse(readFileSync('examples/demo/switchman.config.json', 'utf8'));

/**
 * Records, on every animation frame from document start, which variants are visible
 * (a held slot, visibility:hidden, counts as showing nothing). __early runs alongside:
 * [runtime has run, non-slot content (nav) visible].
 */
const RECORDER = `
  window.__smAllowWebdriver = true;
  window.__frames = [];
  window.__early = [];
  window.__cls = 0;
  (function rec() {
    var vis = {};
    document.querySelectorAll('[data-sm-slot]').forEach(function (s) {
      vis[s.getAttribute('data-sm-slot')] = Array.prototype.filter.call(s.children, function (c) {
        var cs = getComputedStyle(c);
        return c.hasAttribute('data-sm-variant') && cs.display !== 'none' && cs.visibility !== 'hidden';
      }).map(function (c) { return c.getAttribute('data-sm-variant'); });
    });
    if (Object.keys(vis).length) {
      window.__frames.push(vis);
      var nav = document.querySelector('nav');
      window.__early.push([!!window.switchman, !!nav && getComputedStyle(nav).visibility !== 'hidden' && nav.getBoundingClientRect().height > 0]);
    }
    if (window.__frames.length < 120) requestAnimationFrame(rec);
  })();
  try { new PerformanceObserver(function (l) { l.getEntries().forEach(function (e) { if (!e.hadRecentInput) window.__cls += e.value; }); })
    .observe({ type: 'layout-shift', buffered: true }); } catch (e) {}
`;

async function visitor(browser: Browser, opts: BrowserContextOptions = {}, init = '') {
  const ctx = await browser.newContext({ userAgent: CHROME_UA, ...opts });
  await ctx.addInitScript(RECORDER + init);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}

const frames = (p: Page) => p.evaluate(() => (window as any).__frames as Record<string, string[]>[]);
const chosen = (p: Page) => p.evaluate(() => {
  const o = (window as any).switchman;
  const out: Record<string, string> = {};
  for (const k in o?.a || {}) out[k.split('.')[1]] = o.a[k].v;
  return out;
});
const settle = (p: Page) => p.waitForFunction(() => (window as any).__frames.length >= 30);

/** Every recorded frame shows exactly the chosen variant in every slot. */
function assertNoFlicker(fr: Record<string, string[]>[], want: Record<string, string>) {
  expect(fr.length).toBeGreaterThan(5);
  for (const f of fr) for (const slot in f) expect(f[slot], `slot ${slot} on frame`).toEqual([want[slot]]);
}

/** The demo page with its snippet swapped for another install mode. */
const demoWith = (snip: string) => inject(readFileSync('examples/demo/index.html', 'utf8'), snip);

/** Serve the demo page with a custom snippet, and optionally delay the runtime script. */
async function serve(page: Page, html: string, delayMs = 0) {
  await page.route('http://localhost:8788/', (r) => r.fulfill({ body: html, contentType: 'text/html' }));
  if (delayMs) {
    await page.route('**/v1/s/demo.js', async (r) => {
      const res = await r.fetch();
      await new Promise((ok) => setTimeout(ok, delayMs));
      await r.fulfill({ response: res });
    });
  }
}

/** The runtime script with a modified policy (for policy fields the config can't express yet). */
async function scriptWith(request: any, edit: (p: any) => void): Promise<string> {
  const js: string = await (await request.get('/v1/s/demo.js')).text();
  const m = /\nSwitchman\.init\((.*),(\{"e":[^}]*\})\);?$/s.exec(js)!;
  const p = JSON.parse(m[1]);
  edit(p);
  return js.slice(0, m.index) + `\nSwitchman.init(${JSON.stringify(p)},${m[2]});`;
}

const xEvents = (beacons: any[]) => beacons.flatMap((b) => b.ev).filter((e: any) => e.t === 'x');

test.beforeAll(async ({ request }) => {
  const r = await request.put(`/v1/sites/demo`, { headers: ADMIN, data: config });
  expect(r.ok()).toBeTruthy();
});

test('no flicker: the chosen variant is the only one ever painted, from the first frame', async ({ browser }) => {
  const seen = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const { ctx, page, errors } = await visitor(browser);
    await page.goto('/');
    await settle(page);
    const want = await chosen(page);
    expect(Object.keys(want).sort()).toEqual(['cta', 'hero', 'proof']);
    assertNoFlicker(await frames(page), want);
    expect(await page.evaluate(() => (window as any).__cls)).toBeLessThan(0.01);
    expect(errors).toEqual([]);
    seen.add(want.hero);
    await ctx.close();
  }
  expect(seen.size).toBeGreaterThan(1);
});

test('negative control: a naive async install DOES flicker, so the detector has teeth', async ({ browser }) => {
  let caught = 0;
  for (let i = 0; i < 8 && !caught; i++) {
    const { ctx, page } = await visitor(browser);
    await page.route('**/v1/s/demo.js', async (r) => {
      const res = await r.fetch();
      await new Promise((ok) => setTimeout(ok, 400));
      await r.fulfill({ response: res });
    });
    await page.route('**/', async (r) => {
      if (r.request().resourceType() !== 'document') return r.continue();
      const html = await (await r.fetch()).text();
      await r.fulfill({ body: html.replace('<script data-cfasync="false" src=', '<script async src='), contentType: 'text/html' });
    });
    await page.goto('/');
    await page.waitForFunction(() => (window as any).switchman?.page);
    await page.waitForTimeout(300);
    const want = await chosen(page);
    const fr = await frames(page);
    const nonDefault = Object.keys(want).filter((s) => want[s] !== 'default');
    if (nonDefault.length && fr.some((f) => nonDefault.some((s) => f[s]?.[0] === 'default'))) caught++;
    await ctx.close();
  }
  expect(caught).toBeGreaterThan(0);
});

test('slow collector: page waits (script is blocking) but never flickers; repeat views hit the browser cache', async ({ browser }) => {
  const { ctx, page } = await visitor(browser);
  let hits = 0;
  await page.route('**/v1/s/demo.js', async (r) => {
    hits++;
    const res = await r.fetch();
    await new Promise((ok) => setTimeout(ok, 800));
    await r.fulfill({ response: res });
  });
  await page.goto('/');
  await settle(page);
  assertNoFlicker(await frames(page), await chosen(page));
  expect(hits).toBe(1);
  await ctx.close();

  // Without interception the browser cache (max-age=60) serves the second view.
  const v = await visitor(browser);
  const requests: string[] = [];
  v.page.on('request', (r) => r.url().includes('/v1/s/') && requests.push(r.url()));
  await v.page.goto('/');
  await v.page.goto('/');
  const second = await v.page.evaluate(() => performance.getEntriesByType('resource').find((e) => e.name.includes('/v1/s/')) as PerformanceResourceTiming);
  expect(second.transferSize).toBe(0); // served from cache
  await v.ctx.close();
});

test('collector down: defaults show, nothing breaks', async ({ browser }) => {
  const { ctx, page, errors } = await visitor(browser);
  await page.route('**/v1/**', (r) => r.abort());
  await page.goto('/');
  await settle(page);
  for (const f of await frames(page)) for (const s in f) expect(f[s]).toEqual(['default']);
  await expect(page.getByRole('button', { name: 'Get started' })).toBeVisible();
  expect(errors).toEqual([]);
  await ctx.close();
});

test('JavaScript disabled: defaults only', async ({ browser }) => {
  const ctx = await browser.newContext({ javaScriptEnabled: false, userAgent: CHROME_UA });
  const page = await ctx.newPage();
  await page.goto('/');
  await expect(page.getByText('Optimise your conversion rate automatically')).toBeVisible();
  await expect(page.getByText('Put your landing page on autopilot')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Start free, self-host it' })).toBeHidden();
  await ctx.close();
});

test('sticky within a visit across reloads', async ({ browser }) => {
  const { ctx, page } = await visitor(browser);
  await page.goto('/');
  const first = await chosen(page);
  for (let i = 0; i < 4; i++) {
    await page.reload();
    expect(await chosen(page)).toEqual(first);
  }
  await ctx.close();
});

test('records exposures and conversions; dedupes per visit', async ({ browser, request }) => {
  const before = (await (await request.get('/v1/sites/demo/report', { headers: ADMIN })).json()).totals;
  const { ctx, page } = await visitor(browser);
  const beacons: any[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
  await page.goto('/');
  await page.waitForTimeout(300);
  await page.reload(); // same visit: no new exposures
  await page.waitForTimeout(300);
  await page.locator('button:visible').first().click();
  await expect(page.locator('#thanks')).toBeVisible();
  await page.waitForTimeout(300);
  const after = (await (await request.get('/v1/sites/demo/report', { headers: ADMIN })).json()).totals;
  const isControl = await page.evaluate(() => (window as any).switchman.control);
  expect(after.exposures - before.exposures).toBe(3); // hero, cta, proof (control visits are recorded too)
  expect(after.conversions - before.conversions).toBe(1);
  expect(beacons[0].ev.every((e: any) => e.t === 'x' && e.ctx.device === 'desktop')).toBe(true);
  expect(beacons[0].ev.some((e: any) => e.h === 'C')).toBe(isControl);
  await ctx.close();
});

test('analytics adapters: every common tool receives the exposure', async ({ browser }) => {
  const stubs = `
    window.__got = [];
    window.dataLayer = []; window.gtag = function () { __got.push(['ga', arguments[1], arguments[2]]); };
    window.posthog = { capture: function (n, p) { __got.push(['ph', n, p]); }, register: function (p) { __got.push(['ph-reg', p]); } };
    window.analytics = { track: function (n, p) { __got.push(['seg', n, p]); } };
    window.mixpanel = { track: function (n, p) { __got.push(['mp', n, p]); }, register: function (p) { __got.push(['mp-reg', p]); } };
    window.amplitude = { track: function (n, p) { __got.push(['amp', n, p]); } };
    window.plausible = function (n, o) { __got.push(['pl', n, o.props]); };
    window.umami = { track: function (n, p) { __got.push(['um', n, p]); } };
    document.addEventListener('switchman:exposure', function (e) { __got.push(['dom', e.detail.slot]); });
  `;
  const { ctx, page } = await visitor(browser, {}, stubs);
  await page.goto('/');
  await page.waitForFunction(() => (window as any).__got.length >= 3 * 8);
  const got: any[] = await page.evaluate(() => (window as any).__got);
  const want = await chosen(page);
  for (const tool of ['ga', 'ph', 'seg', 'mp', 'amp', 'pl', 'um']) {
    const evs = got.filter((g) => g[0] === tool);
    expect(evs.length, tool).toBe(3);
    for (const e of evs) {
      expect(e[1]).toMatch(/^(switchman_exposure|Switchman Exposure)$/);
      expect(e[2].sm_variant).toBe(want[e[2].sm_slot]);
    }
  }
  expect(got.filter((g) => g[0] === 'ph-reg').map((g) => Object.keys(g[1])[0]).sort()).toEqual(['sm_home_cta', 'sm_home_hero', 'sm_home_proof']);
  expect(got.filter((g) => g[0] === 'dom').length).toBe(3);
  // Ids for joining warehouse / PostHog data back to Switchman.
  const ids = await page.evaluate(() => [(window as any).switchman.vid, (window as any).switchman.visit]);
  for (const e of got.filter((g) => g[0] === 'ph')) expect([e[2].sm_vid, e[2].sm_visit]).toEqual(ids);
  expect(ids[0]).toBeTruthy();
  await ctx.close();
});

test('identify() and track() work on routed and unrouted pages', async ({ browser }) => {
  const { ctx, page, errors } = await visitor(browser);
  const beacons: any[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
  await page.goto('/');
  await page.evaluate(() => (window as any).switchman.identify('acct_42'));
  const vid = await page.evaluate(() => (window as any).switchman.vid);
  await page.goto('/other.html');
  await page.evaluate(() => (window as any).switchman.track('signup', { id: 'ord_1' }));
  await page.waitForTimeout(200);
  const evs = beacons.flatMap((b) => b.ev.map((e: any) => ({ ...e, vid: b.vid })));
  expect(evs).toContainEqual({ t: 'i', account: 'acct_42', vid });
  expect(evs).toContainEqual(expect.objectContaining({ t: 'c', event: 'signup', id: 'ord_1', vid }));
  expect(errors).toEqual([]);
  await ctx.close();
});

test('promoted default (SlotPolicy.d): control visitors see it from the first frame; exposures carry ver', async ({ browser, request }) => {
  const js = await scriptWith(request, (p) => {
    p.control = 1; // everyone is control
    Object.assign(p.pages.home.slots.hero, { d: 'autopilot', ver: { autopilot: 'v7f3a' } });
  });
  const { ctx, page } = await visitor(browser);
  const beacons: any[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
  await serve(page, demoWith(snippet('', 'demo', { mode: 'inline', inlineJs: js })));
  await page.goto('/');
  await settle(page);
  expect(await page.evaluate(() => (window as any).switchman.control)).toBe(true);
  assertNoFlicker(await frames(page), { hero: 'autopilot', cta: 'default', proof: 'default' });
  await page.waitForTimeout(200);
  const x = xEvents(beacons);
  expect(x.find((e: any) => e.slot === 'hero')).toMatchObject({ v: 'autopilot', h: 'C', ver: 'v7f3a' });
  expect(x.find((e: any) => e.slot === 'cta')).not.toHaveProperty('ver');
  await ctx.close();
});

test('hold mode: never flickers, and the rest of the page paints before the script arrives', async ({ browser }) => {
  for (let i = 0; i < 4; i++) {
    const { ctx, page, errors } = await visitor(browser);
    const beacons: any[] = [];
    page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
    await serve(page, demoWith(snippet('', 'demo', { mode: 'hold' })), 600);
    await page.goto('/');
    await page.waitForFunction(() => (window as any).switchman?.page);
    await settle(page);
    await page.waitForTimeout(100);
    const want = await chosen(page);
    const fr = await frames(page);
    const early: [boolean, boolean][] = await page.evaluate(() => (window as any).__early);
    // Each slot shows nothing (held) or exactly the chosen variant: never a default that then swaps.
    for (const f of fr) for (const slot in f) expect([[], [want[slot]]], `slot ${slot}`).toContainEqual(f[slot]);
    expect(fr[fr.length - 1]).toEqual({ hero: [want.hero], cta: [want.cta], proof: [want.proof] });
    // Slots were held while the script was in flight, but the nav was already painted.
    const before = early.filter((e) => !e[0]);
    expect(before.length).toBeGreaterThan(5);
    expect(before.every((e) => e[1])).toBe(true);
    expect(fr.slice(0, before.length).every((f) => Object.values(f).every((v) => v.length === 0))).toBe(true);
    expect(await page.locator('#sm-hold').count()).toBe(0);
    await page.waitForTimeout(200);
    expect(xEvents(beacons).length).toBe(3);
    expect(errors).toEqual([]);
    await ctx.close();
  }
});

test('hold mode timeout: defaults show, nothing is decided or recorded', async ({ browser }) => {
  const { ctx, page, errors } = await visitor(browser);
  const beacons: any[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
  await serve(page, demoWith(snippet('', 'demo', { mode: 'hold', waitMs: 250 })), 1200);
  await page.goto('/');
  await page.waitForFunction(() => (window as any).switchman !== undefined, null, { timeout: 5000 });
  await page.waitForTimeout(300);
  const fr = await frames(page);
  for (const f of fr) for (const slot in f) expect([[], ['default']]).toContainEqual(f[slot]);
  expect(fr[fr.length - 1]).toEqual({ hero: ['default'], cta: ['default'], proof: ['default'] });
  expect(await page.evaluate(() => [(window as any).__smLate, (window as any).switchman.page, document.getElementById('sm-css')])).toEqual([true, null, null]);
  expect(await page.locator('#sm-hold').count()).toBe(0);
  expect(xEvents(beacons)).toEqual([]);
  expect(errors).toEqual([]);
  await ctx.close();
});

test('bots and webdriver-driven browsers get defaults and are not recorded', async ({ browser }) => {
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
  const page = await ctx.newPage();
  const beacons: string[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(r.url()));
  await page.goto('/');
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => (window as any).switchman.page)).toBeNull();
  await expect(page.getByText('Optimise your conversion rate automatically')).toBeVisible();
  expect(beacons).toEqual([]);
  await ctx.close();
});

test('preview links force a variant and are not recorded; unrouted pages are untouched', async ({ browser }) => {
  const { ctx, page } = await visitor(browser);
  const beacons: any[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(JSON.parse(r.postData() || '{}')));
  await page.goto('/?sm=hero:pain,cta:free');
  await settle(page);
  assertNoFlicker(await frames(page), { ...(await chosen(page)), hero: 'pain', cta: 'free' });
  await page.waitForTimeout(300);
  expect(beacons.flatMap((b) => b.ev).filter((e: any) => e.t === 'x')).toEqual([]);
  await ctx.close();

  const v = await visitor(browser);
  await v.page.goto('/other.html');
  await expect(v.page.getByText('Optimise your conversion rate automatically')).toBeVisible();
  expect(await v.page.evaluate(() => (window as any).switchman.page)).toBeNull();
  await v.ctx.close();
});

test('consent off: defaults, no tracking', async ({ browser }) => {
  const { ctx, page } = await visitor(browser, {}, 'window.__smConsent = false;');
  const beacons: string[] = [];
  page.on('request', (r) => r.url().endsWith('/v1/e') && beacons.push(r.url()));
  await page.goto('/');
  await settle(page);
  for (const f of await frames(page)) for (const s in f) expect(f[s]).toEqual(['default']);
  expect(beacons).toEqual([]);
  expect(await page.evaluate(() => document.cookie)).not.toContain('sm_vid');
  await ctx.close();
});

test('inline build: zero blocking requests, still no flicker', async ({ browser, request }) => {
  const js = await (await request.get('/v1/s/demo.js')).text();
  const html = readFileSync('examples/demo/index.html', 'utf8').replace(
    '<script data-cfasync="false" src="/v1/s/demo.js"></script>',
    () => `<script data-cfasync="false">${js}</script>`,
  );
  const { ctx, page } = await visitor(browser);
  const scriptReqs: string[] = [];
  page.on('request', (r) => r.url().includes('/v1/s/') && scriptReqs.push(r.url()));
  await page.route('http://localhost:8788/', (r) => r.fulfill({ body: html, contentType: 'text/html' }));
  await page.goto('/');
  await settle(page);
  assertNoFlicker(await frames(page), await chosen(page));
  expect(scriptReqs).toEqual([]);
  await ctx.close();
});

test('kill switch: everyone gets defaults immediately', async ({ browser, request }) => {
  await request.post('/v1/sites/demo/kill', { headers: ADMIN, data: {} });
  try {
    for (let i = 0; i < 4; i++) {
      const { ctx, page } = await visitor(browser);
      await page.goto('/');
      await settle(page);
      for (const f of await frames(page)) for (const s in f) expect(f[s]).toEqual(['default']);
      await ctx.close();
    }
  } finally {
    await request.post('/v1/sites/demo/kill', { headers: ADMIN, data: { off: false } });
  }
});
