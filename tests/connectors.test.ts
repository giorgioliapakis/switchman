import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp, Store } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { sourceFromConfig, toTrainingSource, envFor } from '../packages/server/src/sources/index.ts';
import { validateConfig, type Config } from '../packages/core/src/index.ts';

const H = { authorization: 'Bearer admin' };
const SECRET = 'whsec_acme';
let t: number;
let store: Store;

const base = (over: Partial<Config> = {}): Config => ({
  site: 'acme',
  objective: { events: 'purchase', window: '24h', value: true } as any,
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } } },
  ...over,
});

beforeEach(async () => {
  t = Date.UTC(2026, 10, 10);
  store = new Store(sqlite(':memory:'));
  await store.migrate();
});

const signed = (body: string, secret = SECRET) => {
  const ts = Math.floor(t / 1000);
  return `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
};

describe('stripe connector route', () => {
  const mk = (env: Record<string, string> = { SWITCHMAN_STRIPE_WEBHOOK_SECRET: SECRET }) =>
    createApp({ store, adminKey: 'admin', runtimeJs: '', now: () => t, env });

  it('stores verified, idempotent server conversions and maps accounts to visitors', async () => {
    const app = mk();
    await app.request('/v1/sites/acme', { method: 'PUT', headers: H, body: JSON.stringify(base({ connectors: { stripe: { event: 'purchase' } } })) });
    const site = (await store.site('acme'))!;
    // An identify call links account cus_9 to visitor v9.
    await app.request('/v1/e', { method: 'POST', body: JSON.stringify({ s: 'acme', vid: 'v9', vis: 's9', ev: [{ t: 'i', account: 'cus_9' }] }) });
    const body = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', created: t / 1000, data: { object: { amount_total: 4999, currency: 'usd', customer: 'cus_9', payment_status: 'paid' } } });
    const post = (b: string, sig = signed(b)) => app.request('/v1/sites/acme/connectors/stripe', { method: 'POST', headers: { 'stripe-signature': sig }, body: b });
    expect(await (await post(body)).json()).toEqual({ accepted: 1, ignored: '' });
    await post(body); // Stripe retry
    const rows = await store.sql.all<any>('SELECT * FROM conversions WHERE site = ?', ['acme']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'stripe:evt_1', vid: 'v9', account: 'cus_9', event: 'purchase', value: 49.99, src: 'server' });
    expect(site.secret).toBeTruthy();

    expect((await post(body, signed(body, 'whsec_wrong'))).status).toBe(400);
    const ignored = JSON.stringify({ id: 'evt_2', type: 'customer.created', created: t / 1000, data: { object: { id: 'cus_1' } } });
    expect(await (await post(ignored)).json()).toMatchObject({ accepted: 0, ignored: expect.stringContaining('unhandled') });
  });

  it('is off unless a secret is configured, and per-site secrets win', async () => {
    const off = mk({});
    expect((await off.request('/v1/sites/acme/connectors/stripe', { method: 'POST', body: '{}' })).status).toBe(404);
    expect(envFor({ X: 'a', X__MY_SITE: 'b' }, 'X', 'my-site')).toBe('b');
    expect(envFor({ X: 'a' }, 'X', 'other')).toBe('a');
  });
});

describe('pluggable outcome sources', () => {
  it('config validation keeps secrets out of the repo', () => {
    expect(validateConfig(base({ source: { type: 'posthog', host: 'https://us.posthog.com', project_id: 1 } }))).toEqual([]);
    expect(validateConfig(base({ source: { type: 'posthog', host: 'x', project_id: 1, api_key: 'phx' } })).join()).toMatch(/host.*api_key/s);
    expect(validateConfig(base({ source: { type: 'bigquery' } })).join()).toMatch(/source.type/);
    expect(validateConfig(base({ connectors: { stripe: { secret: 'whsec' } } })).join()).toMatch(/stripe secrets/);
  });

  it('no source configured means the collector trains from its own data', () => {
    expect(sourceFromConfig('acme', base(), {})).toBeUndefined();
    expect(() => sourceFromConfig('acme', base({ source: { type: 'posthog', host: 'https://us.posthog.com', project_id: 1 } }), {})).toThrow(/SWITCHMAN_POSTHOG_API_KEY/);
  });

  it('trains end to end from PostHog rows (timestamps, page filter, value)', async () => {
    const cols = ['vid', 'visit', 'page', 'slot', 'variant', 'how', 'control', 'device', 'country', 'ts', 'conv', 'value'];
    const T0 = t - 3 * 864e5;
    const results: unknown[][] = [];
    for (let i = 0; i < 2000; i++) {
      const v = i % 2 ? 'b' : 'a';
      const j = Math.floor(i / 2) % 10;
      const conv = (v === 'b' ? j < 3 : j < 1) ? 1 : 0; // 30% vs 10%
      results.push([`v${i}`, `s${i}`, 'home', 'hero', v, 'U', 'false', 'Desktop', 'US', T0 + i * 60e3, conv, conv * 20]);
    }
    results.push(['vx', 'sx', 'pricing', 'plan', 'a', 'U', 'false', 'Desktop', 'US', T0, 1, 0]);
    let queries = 0;
    const f = (async (_u: string, init: RequestInit) => {
      const q = JSON.parse(String(init.body)).query.query as string;
      expect(q).toContain('toUnixTimestamp(x.ts) * 1000 AS ts');
      // Serve the rows only for the time chunk that contains them, like PostHog would.
      const [lo, hi] = [...q.matchAll(/timestamp [<>]=? fromUnixTimestamp\((\d+)\)/g)].slice(0, 2).map((m) => Number(m[1]) * 1000);
      queries++;
      return new Response(JSON.stringify({ columns: cols, results: T0 >= lo && T0 < hi ? results : [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const cfg = base({ source: { type: 'posthog', host: 'https://us.posthog.com', project_id: 7 } });
    const src = sourceFromConfig('acme', cfg, { SWITCHMAN_POSTHOG_API_KEY: 'phx_k' }, f)!;
    const rows = await src.outcomes('acme', T0 - 864e5, t, ['purchase'], 864e5, true, ['home']);
    expect(rows).toHaveLength(2000);
    expect(rows[5]).toMatchObject({ ts: T0 + 5 * 60e3, ver: null, ctx: '{"device":"desktop","country":"US"}' });

    const app = createApp({ store, adminKey: 'admin', runtimeJs: '', now: () => t, sourceFor: () => sourceFromConfig('acme', cfg, { SWITCHMAN_POSTHOG_API_KEY: 'phx_k' }, f) });
    await app.request('/v1/sites/acme', { method: 'PUT', headers: H, body: JSON.stringify(cfg) });
    const r: any = await (await app.request('/v1/sites/acme/train', { method: 'POST', headers: H })).json();
    const arms = r.report?.pages?.home?.slots?.hero?.arms ?? r.pages?.home?.slots?.hero?.arms;
    const b = arms.find((a: any) => a.variant === 'b');
    expect(b.pbest).toBeGreaterThan(0.95);
  });

  it('rows without timestamps are placed at the window end', async () => {
    const s = toTrainingSource({ name: 'x', outcomes: async () => [{ vid: 'v', visit: 's', page: 'p', slot: 'q', variant: 'a', how: 'B', ctx: '{}', conv: 0, value: 0 }] });
    expect((await s.outcomes('acme', 0, 99, ['e'], 1, true))[0]).toMatchObject({ ts: 99, ver: null });
  });
});

it('accepts only verified Shopify paid orders from this site and counts retries once', async () => {
  const env = { SWITCHMAN_SHOPIFY_SECRET__acme: 'test', SWITCHMAN_SHOPIFY_SHOP__acme: 'example.myshopify.com', SWITCHMAN_SHOPIFY_CURRENCY__acme: 'AUD' };
  const app = createApp({ store, env, runtimeJs:'', adminKey:'admin' });
  await app.request('/v1/sites/acme', { method:'PUT', headers:H, body:JSON.stringify(base()) });
  const order = { admin_graphql_api_id:'gid://shopify/Order/123', processed_at:new Date(t).toISOString(), total_price:'42.95',
    financial_status:'paid', currency:'AUD', note_attributes:[{name:'sm_vid',value:'buyer'}] };
  function post(data:object, shop = env.SWITCHMAN_SHOPIFY_SHOP__acme, key = 'test') {
    const body = JSON.stringify(data);
    return app.request('/v1/sites/acme/connectors/shopify',{method:'POST',body,headers:{
      'x-shopify-topic':'orders/paid','x-shopify-shop-domain':shop,
      'x-shopify-hmac-sha256':createHmac('sha256',key).update(body).digest('base64'),
    }});
  }
  expect((await post(order,undefined,'bad')).status).toBe(401);
  expect((await post(order,'other.myshopify.com')).status).toBe(403);
  expect(await (await post({...order,currency:'USD'})).json()).toMatchObject({accepted:0});
  expect((await store.counts('acme')).conversions).toBe(0);
  for (let i=0;i<2;i++) expect(await (await post(order)).json()).toMatchObject({accepted:1,linked:true});
  expect(await store.sql.all('SELECT vid,event,src,value FROM conversions')).toEqual([{vid:'buyer',event:'purchase',src:'server',value:42.95}]);
});
