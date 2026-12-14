import { test, expect } from '@playwright/test';
import { createApp, Store } from '../../packages/server/src/index.ts';
import { sqlite } from '../../packages/server/src/sqlite.ts';

const origin = 'http://dashboard.localhost';
const site = 'dashboard';
const endpoint = '/v1/sites/' + site;
const headers = { authorization: 'Bearer test-admin' };

async function seed() {
  let now = Date.UTC(2026, 10, 1);
  const store = new Store(sqlite(':memory:'));
  await store.migrate();
  const app = createApp({ store, runtimeJs: '', adminKey: 'test-admin', now: () => now });
  const config = {
    site, objective: { events: 'purchase', window: '1h', value: true },
    pages: { home: { routes: ['/'], slots: { hero: {
      variants: ['base', 'first', 'second'], only: { device: 'mobile' },
      variant_info: { first: { hypothesis: 'Faster checkout' }, second: { hypothesis: 'Lower price' } },
    } } } },
  };
  expect((await app.request(endpoint, { method: 'PUT', headers, body: JSON.stringify(config) })).status).toBe(200);
  for (let i = 0; i < 120; i++) {
    const control = i < 40;
    const ev: object[] = [{ t: 'x', page: 'home', slot: 'hero', ctx: { device: 'mobile' }, h: control ? 'C' : 'E', v: control || i % 2 ? 'base' : 'first' }];
    if (i % (control ? 4 : 2) === 0) ev.push({ t: 'c', id: 'c' + i, event: 'purchase', value: 20 });
    const body = JSON.stringify({ s: site, vid: 'v' + i, vis: 'visit' + i, pv: 1, ev });
    expect((await app.request('/v1/e', { method: 'POST', body })).status).toBe(204);
  }
  now += 2 * 3600_000;
  expect((await app.request(endpoint + '/train', { method: 'POST', headers })).status).toBe(200);
  for (const [action, variant] of [['retire', 'second'], ['promote', 'first']]) {
    now++;
    const body = JSON.stringify({ action, variant, page: 'home', slot: 'hero' });
    expect((await app.request(endpoint + '/act', { method: 'POST', headers, body })).status).toBe(200);
  }
  return app;
}

for (const width of [390, 1440]) {
  test('dashboard metrics, navigation, simulator and learning search at ' + width, async ({ page }) => {
    const app = await seed();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    // Forward both form navigation and script requests to the same isolated collector.
    await page.route(origin + '/**', async route => {
      const req = route.request();
      const res = await app.request(req.url(), { method: req.method(), headers: req.headers(), body: req.postData() });
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    });
    const url = origin + '/dash/dashboard?key=test-admin';
    await page.goto(url);
    await expect(page.getByText(/120 exposures .* 50 conversions/)).toBeVisible();
    await expect(page.locator('#experiments')).toContainText('routed 40/80');
    await expect(page.locator('#experiments')).toContainText('control 10/40');
    await expect(page.locator('#experiments')).toContainText('Incremental value');
    await expect(page.getByRole('table')).toContainText('value/visit');
    await expect(page.locator('#opportunities article')).toContainText('40 of 80');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const links = page.getByRole('navigation').getByRole('link');
    await expect(links).toHaveCount(6);
    for (const link of await links.all()) {
      const hash = (await link.getAttribute('href'))!;
      await link.click();
      await expect(page).toHaveURL(url + hash);
      await expect(page.locator(hash)).toBeInViewport();
    }
    const search = page.getByRole('searchbox');
    await search.fill('CHECKOUT');
    await expect(page.locator('#learnings p:visible')).toHaveCount(1);
    await expect(page.locator('#learnings p:visible')).toContainText('Faster checkout');
    await search.clear();
    await expect(page.locator('#learnings p:visible')).toHaveCount(2);
    await page.getByLabel('device').fill('desktop');
    await page.getByRole('button', { name: 'Simulate' }).click();
    await expect(page.locator('#visitors')).toContainText('Ineligible');
    await expect(page.getByLabel('device')).toHaveValue('desktop');
    await expect(page.getByText(/120 exposures .* 50 conversions/)).toBeVisible();
    expect(errors).toEqual([]);
  });
}
