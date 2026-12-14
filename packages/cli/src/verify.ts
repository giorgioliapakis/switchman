import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { pageEvents, pageObjective, parseWindow, validateConfig, type Config } from '@switchman/core';
import { createApp, Store } from '@switchman/server';
import { sqlite } from '@switchman/server/sqlite';
import { runtimeJs, sample } from './setup.ts';

// Local setup binds IPv4 even when an existing config spells the same port as localhost.
const collectorOrigin = (u: URL) => u.origin.replace(/^http:\/\/localhost(?=:|$)/, 'http://127.0.0.1');

/** Only the CLI can supply a URL. MCP uses a generated fixture with all network access intercepted. */
export async function verify(config: Config, url?: string) {
  const errors = validateConfig(config);
  if (errors.length) throw new Error(errors.join('\n'));
  const first = Object.keys(config.pages)[0];
  const origin = url ? new URL(config.collector!).origin : 'https://verify.invalid';
  const target = url || origin + config.pages[first].routes[0].replace(/\[[^\]]+\]|\*/g, 'sample');
  if (!/^https?:/.test(target)) throw new Error('verify needs an HTTP(S) URL');
  const store = new Store(sqlite());
  await store.migrate();
  const adminKey = randomUUID();
  const now = Date.now();
  const app = createApp({ store, adminKey, runtimeJs: runtimeJs(), publicUrl: origin, now: () => now });
  const path = '/v1/sites/' + config.site;
  const init = await app.request(path, { method: 'PUT', headers: { authorization: 'Bearer ' + adminKey }, body: JSON.stringify(config) });
  if (!init.ok) throw new Error('cannot initialise isolated collector');
  const { secret } = await init.json();
  const browser = await chromium.launch(existsSync(chromium.executablePath()) ? { channel: 'chromium' } : { channel: 'chrome' })
    .catch(() => { throw new Error('Install Chrome or run npx playwright-core install chromium to verify'); });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36' });
    await context.addInitScript('window.__smAllowWebdriver = true');
    await context.routeWebSocket('**/*', (socket) => socket.close());
    await context.route('**/*', async (route) => {
      const req = route.request(), u = new URL(req.url());
      if (collectorOrigin(u) === collectorOrigin(new URL(origin)) && u.pathname === '/v1/e' && req.method() === 'POST') {
        const response = await app.request('/v1/e', { method: 'POST', body: req.postData() });
        return route.fulfill({ status: response.status });
      }
      if (req.method() !== 'GET') return route.abort();
      if (url) {
        if (u.pathname === '/v1/e') return route.abort();
        return route.continue();
      }
      if (req.isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: sample(config, first, origin) });
      if (u.pathname === '/v1/s/' + config.site + '.js') {
        const script = await app.request(u.pathname);
        return route.fulfill({ contentType: 'application/javascript', body: await script.text() });
      }
      return route.abort();
    });
    const tab = await context.newPage();
    tab.setDefaultTimeout(5000);
    await tab.goto(target, { waitUntil: 'load', timeout: 15000 });
    const seen = await tab.evaluate(() => {
      const sm = (window as any).switchman;
      if (!sm?.page) return null;
      const shown: Record<string, string[]> = {};
      for (const el of document.querySelectorAll<HTMLElement>('[data-sm-slot]')) {
        shown[el.dataset.smSlot!] = Array.from(el.querySelectorAll<HTMLElement>(':scope > [data-sm-variant]'))
          .filter((v) => getComputedStyle(v).display !== 'none').map((v) => v.dataset.smVariant!);
      }
      const eligible = Object.keys(sm.a).filter((key) => sm.a[key].h !== 'D')
        .map((key) => key.slice(sm.page.length + 1));
      return { page: sm.page as string, site: sm.policy.site, shown, eligible };
    });
    if (!seen || seen.site !== config.site || !Object.hasOwn(config.pages, seen.page)) throw new Error('No matching decision. Check snippet, site, route, consent and kill switch.');
    if (!seen.eligible.length) throw new Error('No eligible exposures. Check slot audience conditions or preview overrides.');
    for (const slot of seen.eligible) {
      if (!seen.shown[slot]) throw new Error(`Missing slot markup for ${seen.page}/${slot}`);
    }
    const account = randomUUID(), event = pageEvents(config, seen.page)[0];
    await tab.evaluate((id) => (window as any).switchman.identify(id), account);
    for (let i = 0; i < 100; i++) {
      if (await store.vidFor(config.site, account) && (await store.counts(config.site)).exposures >= seen.eligible.length) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!(await store.vidFor(config.site, account))) throw new Error('No identity received. Check collector origin and connect-src.');
    const result = await app.request(path + '/events', {
      method: 'POST', headers: { authorization: 'Bearer ' + secret },
      body: JSON.stringify({ events: [{ id: randomUUID(), account, event, value: 1 }] }),
    });
    if (!result.ok) throw new Error('Isolated server event failed');
    const rows = await store.outcomes(config.site, now - 1, now + 1, [event], parseWindow(pageObjective(config, seen.page).window), true, [seen.page]);
    for (const slot of seen.eligible) {
      if (!rows.some((row) => row.slot === slot)) throw new Error(`Missing exposure for ${seen.page}/${slot}. Check the collector origin and policy version.`);
    }
    for (const row of rows) {
      const shown = seen.shown[row.slot];
      if (shown?.length !== 1 || shown[0] !== row.variant || row.value !== 1) throw new Error(`Exposure or attribution mismatch for ${row.slot}`);
    }
    return { ok: true, isolated: true, source: url ? 'installed page' : 'generated fixture', page: seen.page, event,
      attributed: rows.map(({ slot, variant }) => ({ slot, variant })) };
  } finally {
    await browser.close();
  }
}
