import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { snippet } from '../../packages/cli/src/html.ts';
import { compilePolicy } from '../../packages/core/src/index.ts';

const runtime = readFileSync('packages/runtime/dist/sm.min.js', 'utf8');
const signals = readFileSync('packages/runtime/dist/signals.js', 'utf8');
const origin = 'http://fixture.localhost';
const policy = compilePolicy({ site: 'delivery', objective: { events: 'signup' }, control: 1, pages: {
  home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } },
} });
policy.pages.home.slots.hero.d = 'b';
const markup = '<section data-sm-slot="hero"><div data-sm-variant="a">Default</div><div data-sm-variant="b" hidden><button>Buy</button></div></section>';

test.use({ userAgent: 'Mozilla/5.0 Chrome/130.0 Safari/537.36' });
async function fixture(page: Page, html = markup, expires = Date.now() + 60000) {
  const out: any[] = [];
  let status = 204;
  await page.addInitScript(() => {
    const w = window as any;
    w.__smAllowWebdriver = true;
    w.__smAdapters = ['ph'];
    w.dataLayer = [];
    w.captures = [];
    w.posthog = { capture: (name: string) => w.captures.push(name) };
  });
  await page.route(origin + '/**', async r => {
    const path = new URL(r.request().url()).pathname;
    if (path === '/signals.js') return r.fulfill({ contentType: 'text/javascript', body: signals });
    if (path === '/v1/e') {
      out.push(JSON.parse(r.request().postData()!));
      return r.fulfill({ status });
    }
    if (path === '/v1/w/delivery') return r.fulfill({ json: policy });
    await r.fulfill({ contentType: 'text/html', body: `<!doctype html><head><script>${runtime}
      Switchman.init(${JSON.stringify(policy)}, { e: '', expires: ${expires} });</script></head><body>${html}</body>` });
  });
  return { out, respond: (code: number) => { status = code; } };
}

async function frames(page: Page) {
  await page.evaluate(() => new Promise<void>(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok()))));
}

test('a missing choice preserves the default and a hidden slot produces no exposure', async ({ page }) => {
  for (const html of [markup.replace('variant="b"', 'variant="old"'), '<div hidden>' + markup + '</div>']) {
    const { out } = await fixture(page, html);
    await page.goto(origin);
    await frames(page);
    if (html.startsWith('<section')) await expect(page.getByText('Default')).toBeVisible();
    expect(out).toEqual([]);
    expect(await page.evaluate(() => (window as any).captures)).toEqual([]);
    await page.unrouteAll();
  }
});

test('replays on another page with original ids and clears only acknowledged requests', async ({ page }) => {
  const { out, respond } = await fixture(page);
  respond(503);
  await page.goto(origin);
  await expect.poll(() => out.length).toBe(1);
  expect(await page.evaluate(() => [(window as any).captures, (window as any).dataLayer])).toEqual([['switchman_exposure'], []]);
  await page.evaluate(() => (window as any).switchman.track('signup', { id: 'ord1', value: 7 }));
  const queued = () => page.evaluate(() => JSON.parse(localStorage.getItem('sm.q.delivery')!).map((s: string) => JSON.parse(s)));
  const pending = await queued();
  expect(pending).toHaveLength(2);
  expect(pending[1].ev[0]).toEqual({ t: 'c', event: 'signup', id: 'ord1', value: 7 });
  await page.context().clearCookies();
  respond(204);
  await page.goto(origin + '/other');
  await expect.poll(queued).toEqual([]);
  expect(out.slice(-2)).toEqual(pending);
  await page.evaluate(() => {
    const api = (window as any).switchman;
    api.optOut();
    api.track('ignored');
  });
  await frames(page);
  expect(out.at(-1)).toEqual(pending[1]);
});

test('expired inline policy and expired browser copy leave defaults and no tracking', async ({ page }) => {
  const { out } = await fixture(page, markup, 1);
  await page.addInitScript(p => localStorage.setItem('sm.p.delivery', JSON.stringify({ p, until: 1 })), { ...policy, version: 2 });
  await page.goto(origin);
  await frames(page);
  await expect(page.getByText('Default')).toBeVisible();
  expect(await page.evaluate(() => (window as any).switchman.page)).toBeNull();
  expect(out).toEqual([]);
});

test('optional signals send named numeric events only, and stop removes listeners', async ({ page }) => {
  const { out } = await fixture(page, markup + '<form><input required></form><div style="height:3000px"></div>');
  await page.goto(origin);
  await page.evaluate(async () => {
    const url = '/signals.js';
    (window as any).stopSignals = (await import(url)).start(['visibility', 'click', 'form', 'errors', 'scroll', 'dwell', 'vitals']);
  });
  await page.getByRole('button').click();
  await page.getByRole('button').click();
  await page.locator('input').fill('private');
  await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); window.dispatchEvent(new ErrorEvent('error', { message: 'private' })); });
  const names = () => out.flatMap(b => b.ev).map(e => e.event);
  await expect.poll(names).toEqual(expect.arrayContaining(['sm_visible_hero', 'sm_click_hero', 'sm_error', 'sm_form_input', 'sm_scroll_100']));
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(names).toContain('sm_dwell_ms');
  await page.evaluate(() => { (window as any).stopSignals(); document.querySelector('form')!.dispatchEvent(new Event('submit')); });
  expect(names().filter(n => n === 'sm_click_hero')).toHaveLength(1);
  expect(names()).not.toContain('sm_form_submit');
  expect(JSON.stringify(out)).not.toContain('private');
});

test('an expired newer kill cannot roll back to an older live script', async ({ page }) => {
  const { out } = await fixture(page);
  await page.addInitScript(p => localStorage.setItem('sm.p.delivery', JSON.stringify({ p, until: 1 })), { ...policy, version: 2, off: true });
  await page.goto(origin);
  await frames(page);
  expect(await page.evaluate(() => (window as any).switchman.page)).toBeNull();
  await expect(page.getByText('Default')).toBeVisible();
  expect(out).toEqual([]);
});

test('blocked cookies and local storage still permit in-memory confirmation and retry', async ({ page }) => {
  const { out, respond } = await fixture(page);
  await page.addInitScript(() => {
    const blocked = () => { throw new Error('unavailable'); };
    Object.defineProperty(window, 'localStorage', { get: blocked });
    Object.defineProperty(document, 'cookie', { get: blocked, set: blocked });
  });
  respond(503);
  await page.goto(origin);
  await expect.poll(() => out.length).toBe(1);
  await expect(page.getByRole('button')).toBeVisible();
  respond(204);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => out.length).toBe(2);
  expect(out[0]).toEqual(out[1]);
});

for (const mode of ['fresh', 'expired', 'late']) {
  test('inline build uses live hold only after expiry and never swaps after timeout: ' + mode, async ({ page }) => {
    const out: any[] = [];
    let requests = 0;
    const script = (expires: number) => runtime + '\nSwitchman.init(' + JSON.stringify(policy) + ',' + JSON.stringify({ e: '', expires }) + ');';
    const inline = snippet('', 'delivery', {
      mode: 'inline', waitMs: mode === 'late' ? 20 : 1000, inlineJs: script(mode === 'fresh' ? Date.now() + 60000 : 1),
    });
    await page.addInitScript(() => {
      const w = window as any;
      w.__smAllowWebdriver = true;
      w.shown = [];
      function frame() {
        for (const el of document.querySelectorAll<HTMLElement>('[data-sm-variant]')) {
          const style = getComputedStyle(el);
          if (style.visibility === 'visible' && style.display !== 'none') w.shown.push(el.dataset.smVariant);
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    await page.route(origin + '/**', async r => {
      const path = new URL(r.request().url()).pathname;
      if (path === '/') return r.fulfill({ contentType: 'text/html', body: '<!doctype html><head>' + inline + '</head><body>' + markup });
      if (path === '/v1/s/delivery.js') {
        requests++;
        await new Promise(resolve => setTimeout(resolve, 150));
        return r.fulfill({ contentType: 'application/javascript', body: script(Date.now() + 60000) });
      }
      if (path === '/v1/e') out.push(JSON.parse(r.request().postData()!));
      return r.fulfill({ status: 204 });
    });
    await page.goto(origin);
    await page.waitForFunction(() => !!(window as any).switchman);
    await frames(page);
    expect(requests).toBe(mode === 'fresh' ? 0 : 1);
    expect(await page.evaluate(() => Array.from(new Set((window as any).shown)))).toEqual([mode === 'late' ? 'a' : 'b']);
    await expect.poll(() => out.length).toBe(mode === 'late' ? 0 : 1);
    await expect(page.locator('#sm-hold')).toHaveCount(0);
  });
}

test('oversize queued body cannot strand the next conversion behind the keepalive limit', async ({ page }) => {
  const { out } = await fixture(page);
  await page.addInitScript(() => localStorage.setItem('sm.q.delivery', JSON.stringify([
    JSON.stringify({ s:'delivery', vid:'v', vis:'s', ev:[{event:'big', ctx:'x'.repeat(66000)}] }),
  ])));
  await page.goto(origin);
  await page.evaluate(() => (window as any).switchman.track('after'));
  await expect.poll(() => out.flatMap(b => b.ev.map((v:any) => v.event))).toContain('after');
});

test('a delayed refresh never overwrites a newer kill from a second tab', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  await page.goto(origin);
  await page.evaluate(p => localStorage.setItem('sm.p.delivery', JSON.stringify({ p, until: 1 })), { ...policy, version: 3, off: true });
  const refreshed = page.waitForResponse(r => r.url().includes('/v1/w/'));
  await page.clock.fastForward(2200);
  await (await refreshed).finished();
  await page.reload();
  await expect(page.getByText('Default')).toBeVisible();
});
