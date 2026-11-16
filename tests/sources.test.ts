import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Store } from '../packages/server/src/store.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import {
  buildPostHogQuery, collectorSource, fromMinorUnits, handleStripeWebhook, hogProp, hogString, mapPostHogRows,
  posthogSource, SourceError, StripeSignatureError, type OutcomeQuery,
} from '../packages/server/src/sources/index.ts';

// ---------------------------------------------------------------- Stripe

const SECRET = 'whsec_test_secret';
const NOW = Date.UTC(2026, 10, 16, 12);
const T = Math.floor(NOW / 1000);
const sign = (body: string, t = T, secret = SECRET) => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
const header = (body: string, t = T, sigs = [sign(body, t)]) => [`t=${t}`, ...sigs.map((s) => `v1=${s}`)].join(',');
const event = (type: string, object: unknown, id = 'evt_1') => JSON.stringify({ id, type, created: T - 5, data: { object } });
const hook = (body: string, h = header(body), opts = {}) => handleStripeWebhook(body, h, SECRET, { now: NOW, ...opts });

describe('stripe signature', () => {
  const body = event('payment_intent.succeeded', { amount_received: 1000, currency: 'usd', metadata: { sm_vid: 'v1' } });

  it('accepts a valid signature', async () => {
    expect((await hook(body)).conversions).toHaveLength(1);
  });

  it('rejects a tampered body, wrong secret and a missing/garbled header', async () => {
    await expect(hook(body.replace('1000', '9000'), header(body))).rejects.toMatchObject({ code: 'mismatch' });
    await expect(hook(body, header(body, T, [sign(body, T, 'whsec_other')]))).rejects.toBeInstanceOf(StripeSignatureError);
    await expect(hook(body, '')).rejects.toMatchObject({ code: 'missing_header' });
    await expect(hook(body, 'garbage')).rejects.toMatchObject({ code: 'bad_header' });
    await expect(hook(body, `t=${T}`)).rejects.toMatchObject({ code: 'bad_header' });
  });

  it('rejects expired (and far-future) timestamps, honouring the tolerance', async () => {
    const old = T - 301;
    await expect(hook(body, header(body, old))).rejects.toMatchObject({ code: 'expired' });
    await expect(hook(body, header(body, T + 301))).rejects.toMatchObject({ code: 'expired' });
    expect((await hook(body, header(body, old), { toleranceSec: 600 })).conversions).toHaveLength(1);
  });

  it('accepts any of several v1 signatures (secret rolling)', async () => {
    const h = header(body, T, ['0'.repeat(64), sign(body, T, 'whsec_old'), sign(body)]);
    expect((await hook(body, h)).conversions).toHaveLength(1);
    await expect(hook(body, header(body, T, ['0'.repeat(64), 'abc']))).rejects.toMatchObject({ code: 'mismatch' });
  });
});

describe('stripe events', () => {
  it('checkout.session.completed: client_reference_id, customer, amount', async () => {
    const r = await hook(event('checkout.session.completed', {
      amount_total: 4999, currency: 'usd', client_reference_id: 'vid_abc', customer: 'cus_1', payment_status: 'paid', metadata: {},
    }, 'evt_cs'));
    expect(r).toEqual({ ignored: '', conversions: [{ id: 'evt_cs', vid: 'vid_abc', account: 'cus_1', event: 'purchase', value: 49.99, currency: 'usd', ts: (T - 5) * 1000 }] });
  });

  it('checkout falls back to metadata.sm_vid / sm_account; unpaid waits for async success', async () => {
    const obj = { amount_total: 1000, currency: 'eur', metadata: { sm_vid: 'v9', sm_account: 'acct_9' }, payment_status: 'unpaid' };
    expect((await hook(event('checkout.session.completed', obj))).ignored).toMatch(/unpaid/);
    const r = await hook(event('checkout.session.async_payment_succeeded', { ...obj, payment_status: 'paid' }));
    expect(r.conversions[0]).toMatchObject({ vid: 'v9', account: 'acct_9', value: 10, currency: 'eur' });
  });

  it('payment_intent.succeeded uses metadata only (no double count with Checkout)', async () => {
    const r = await hook(event('payment_intent.succeeded', { amount_received: 2500, currency: 'gbp', metadata: { sm_account: 'u_7' } }),
      undefined, { eventName: { 'payment_intent.succeeded': 'paid' } });
    expect(r.conversions[0]).toMatchObject({ account: 'u_7', event: 'paid', value: 25 });
    expect(r.conversions[0].vid).toBeUndefined();
    const untagged = await hook(event('payment_intent.succeeded', { amount_received: 2500, currency: 'gbp', customer: 'cus_x', metadata: {} }));
    expect(untagged).toEqual({ conversions: [], ignored: expect.stringMatching(/attribute/) });
  });

  it('invoice.paid: subscription metadata (old and new API shapes), line metadata, customer fallback', async () => {
    const base = { amount_paid: 1900, currency: 'usd', customer: 'cus_2' };
    const a = await hook(event('invoice.paid', { ...base, subscription_details: { metadata: { sm_vid: 'va' } } }), undefined, { eventName: 'subscription' });
    expect(a.conversions[0]).toMatchObject({ vid: 'va', account: 'cus_2', event: 'subscription', value: 19 });
    const b = await hook(event('invoice.paid', { ...base, parent: { subscription_details: { metadata: { sm_vid: 'vb' } } } }));
    expect(b.conversions[0].vid).toBe('vb');
    const c = await hook(event('invoice.paid', { ...base, lines: { data: [{ metadata: {} }, { metadata: { sm_account: 'acct_l' } }] } }));
    expect(c.conversions[0]).toMatchObject({ account: 'acct_l' });
    const d = await hook(event('invoice.paid', base));
    expect(d.conversions[0]).toMatchObject({ account: 'cus_2' });
    expect((await hook(event('invoice.paid', { ...base, amount_paid: 0 }))).ignored).toMatch(/zero/);
  });

  it('zero- and three-decimal currencies', async () => {
    const r = await hook(event('checkout.session.completed', { amount_total: 5000, currency: 'jpy', client_reference_id: 'v', payment_status: 'paid' }));
    expect(r.conversions[0].value).toBe(5000);
    expect(fromMinorUnits(12000, 'KRW')).toBe(12000);
    expect(fromMinorUnits(1500, 'kwd')).toBe(1.5);
    expect(fromMinorUnits(500, 'isk')).toBe(5); // ISK/UGX are sent as two-decimal
    expect(fromMinorUnits(1099, 'usd')).toBe(10.99);
  });

  it('ignores unhandled types but still verifies them', async () => {
    expect((await hook(event('customer.created', { id: 'cus_1' }))).ignored).toMatch(/unhandled/);
    const b = event('customer.created', { id: 'cus_1' });
    await expect(hook(b, header(b, T, ['f'.repeat(64)]))).rejects.toThrow(StripeSignatureError);
  });
});

// ---------------------------------------------------------------- PostHog

const Q: OutcomeQuery = { site: 'acme', from: NOW - 2 * 864e5, until: NOW - 3600e3, events: ['signup', "it's \\ odd"], windowMs: 3600e3, serverValueOnly: true };
const COLUMNS = ['vid', 'visit', 'page', 'slot', 'variant', 'how', 'control', 'device', 'country', 'conv', 'value'];

function mockFetch(respond: (query: string, i: number) => unknown[][]) {
  const calls: { url: string; init: RequestInit; query: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, init, query: body.query.query });
    return new Response(JSON.stringify({ columns: COLUMNS, results: respond(body.query.query, calls.length - 1), hasMore: false }), { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('posthog source', () => {
  it('escapes literals and whitelists property names', () => {
    expect(hogString("a'b\\c")).toBe("'a\\'b\\\\c'");
    expect(() => hogString('x\n')).toThrow(SourceError);
    expect(() => hogString('')).toThrow(SourceError);
    expect(hogProp('$revenue')).toBe('properties.$revenue');
    expect(() => hogProp('value) OR 1=1 --')).toThrow(SourceError);
    expect(() => hogProp("x['y']")).toThrow(SourceError);
  });

  it('builds the HogQL: events, exposure dedupe, window, slack, values', () => {
    const q = buildPostHogQuery({ fromSec: 1000, untilSec: 2000, events: ['purchase', "o'k"], windowSec: 86400, serverValueOnly: true, limit: 500, valueProperties: ['amount'] });
    expect(q).toContain("event = 'switchman_exposure'");
    expect(q).toContain("event IN ('purchase', 'o\\'k')");
    expect(q).toContain('timestamp >= fromUnixTimestamp(1000) AND timestamp < fromUnixTimestamp(2000)');
    expect(q).toContain('timestamp >= fromUnixTimestamp(940) AND timestamp <= fromUnixTimestamp(88400)');
    expect(q).toContain('c.ts <= x.ts + toIntervalSecond(86400)');
    expect(q).toContain('c.ts >= x.ts - toIntervalSecond(60)');
    expect(q).toContain('GROUP BY vid, visit, page, slot');
    expect(q).toContain('argMin(person_id, timestamp) AS pid');
    expect(q).toContain('toFloat(properties.amount)');
    expect(q).not.toContain('properties.revenue');
    expect(q).toMatch(/properties\.\$lib\), ''\) = 'web', 0/);
    expect(q).toMatch(/LIMIT 500$/);
    const loose = buildPostHogQuery({ fromSec: 0, untilSec: 1, events: ['x'], windowSec: 1, serverValueOnly: true, trustClientValues: true, joinOn: 'distinct_id', limit: 1 });
    expect(loose).toContain('coalesce(toFloat(properties.value), toFloat(properties.revenue), 0)');
    expect(loose).not.toContain('$lib');
    expect(loose).toContain('argMin(distinct_id, timestamp)');
    expect(() => buildPostHogQuery({ fromSec: 0, untilSec: 1, events: ["a\u0000"], windowSec: 1, serverValueOnly: false, limit: 1 })).toThrow(SourceError);
  });

  it('maps rows: how fallback for control, device/country ctx, drops junk', () => {
    const rows = mapPostHogRows(COLUMNS, [
      ['v1', 's1', 'home', 'hero', 'b', 'B', 'false', 'Mobile', 'au', 2, 99.5],
      ['v2', 's2', 'home', 'hero', 'default', '', 'true', 'Desktop', null, 0, 0],
      ['v3', 's3', 'home', 'hero', 'b', 'zz', 'false', 'TV', 'XYZ', '1', '3'],
      ['v4', 's4', 'home', 'hero', 'a', 'E', null, null, 'US', '1', '12.5'],
    ]);
    expect(rows).toEqual([
      { vid: 'v1', visit: 's1', page: 'home', slot: 'hero', variant: 'b', how: 'B', ctx: '{"device":"mobile","country":"AU"}', conv: 2, value: 99.5 },
      { vid: 'v2', visit: 's2', page: 'home', slot: 'hero', variant: 'default', how: 'C', ctx: '{"device":"desktop"}', conv: 0, value: 0 },
      { vid: 'v4', visit: 's4', page: 'home', slot: 'hero', variant: 'a', how: 'E', ctx: '{"country":"US"}', conv: 1, value: 12.5 },
    ]);
    expect(() => mapPostHogRows(['vid'], [])).toThrow(/missing column/);
  });

  it('posts to the query API with the bearer key, chunks by day and dedupes across chunks', async () => {
    const { f, calls } = mockFetch((_, i) => (i < 2 ? [['v1', 's1', 'home', 'hero', i === 0 ? 'a' : 'b', 'B', 'false', 'Desktop', 'GB', i, 0]] : []));
    const src = posthogSource({ host: 'https://eu.posthog.com/', projectId: 42, apiKey: 'phx_secret', fetch: f });
    const rows = await src.outcomes(Q);
    expect(calls[0].url).toBe('https://eu.posthog.com/api/projects/42/query/');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer phx_secret');
    expect(JSON.parse(String(calls[0].init.body)).query.kind).toBe('HogQLQuery');
    expect(calls[0].query).toContain("event IN ('signup', 'it\\'s \\\\ odd')");
    expect(calls[0].query).toContain('toIntervalSecond(3600)');
    // 47 h lookback in 1-day chunks.
    expect(calls).toHaveLength(2);
    expect(calls[0].query).toContain(`fromUnixTimestamp(${Math.floor(Q.from / 1000)})`);
    expect(calls[1].query).toContain(`timestamp < fromUnixTimestamp(${Math.floor(Q.until / 1000) + 1})`);
    // The same visit+slot seen again in chunk 2 keeps its first (chunk 1) exposure.
    expect(rows).toHaveLength(1);
    expect(rows[0].variant).toBe('a');
  });

  it('halves a chunk that fills the LIMIT, and fails loudly when it cannot', async () => {
    const full = (n: number) => Array.from({ length: n }, (_, i) => ['v' + i, 's', 'home', 'hero', 'a', 'B', 'false', '', '', 0, 0]);
    const { f, calls } = mockFetch((_, i) => (i === 0 ? full(3) : full(1)));
    const src = posthogSource({ host: 'https://us.posthog.com', projectId: 1, apiKey: 'k', fetch: f, pageSize: 3, chunkMs: 4 * 3600e3 });
    await src.outcomes({ ...Q, from: NOW - 4 * 3600e3, until: NOW - 1000 });
    const ranges = calls.map((c) => /timestamp >= fromUnixTimestamp\((\d+)\) AND timestamp < fromUnixTimestamp\((\d+)\)/.exec(c.query)!.slice(1).map(Number));
    expect(ranges[1][1] - ranges[1][0]).toBe((ranges[0][1] - ranges[0][0]) / 2);

    const dense = mockFetch(() => full(3));
    const s2 = posthogSource({ host: 'https://us.posthog.com', projectId: 1, apiKey: 'k', fetch: dense.f, pageSize: 3 });
    await expect(s2.outcomes(Q)).rejects.toThrow(/more than 3 exposures/);
  });

  it('retries 429 then surfaces errors without leaking the key', async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return n === 1 ? new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }) : new Response('{"detail":"bad"}', { status: 400 });
    }) as unknown as typeof fetch;
    const waits: number[] = [];
    const src = posthogSource({ host: 'https://us.posthog.com', projectId: 1, apiKey: 'phx_secret', fetch: f, sleep: async (ms) => { waits.push(ms); } });
    const err = await src.outcomes(Q).catch((e) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect(err.status).toBe(400);
    expect(String(err.message)).not.toContain('phx_secret');
    expect(waits).toEqual([1000]);
  });
});

// ---------------------------------------------------------------- collector

describe('collectorSource', () => {
  it('passes through Store.outcomes', async () => {
    const store = new Store(sqlite(':memory:'));
    await store.migrate();
    const t = NOW - 864e5;
    await store.addExposures('acme', [
      { vid: 'v1', visit: 's1', page: 'home', slot: 'hero', variant: 'b', how: 'B', ctx: '{"device":"mobile"}', pv: 1, ts: t },
      { vid: 'v2', visit: 's2', page: 'home', slot: 'hero', variant: 'a', how: 'C', ctx: '{}', pv: 1, ts: t },
    ]);
    await store.addConversions('acme', [
      { id: 'c1', vid: 'v1', event: 'signup', value: 30, src: 'server', ts: t + 1000 },
      { id: 'c2', vid: 'v1', event: 'signup', value: 99, src: 'browser', ts: t + 2000 },
      { id: 'c3', vid: 'v2', event: 'signup', value: 5, src: 'server', ts: t + 2 * 3600e3 }, // outside window
    ]);
    const q: OutcomeQuery = { site: 'acme', from: t - 1, until: t + 1, events: ['signup'], windowMs: 3600e3, serverValueOnly: true };
    const src = collectorSource(store);
    expect(src.name).toBe('collector');
    const rows = await src.outcomes(q);
    expect(rows).toEqual(await store.outcomes('acme', q.from, q.until, q.events, q.windowMs, true));
    const byVid = Object.fromEntries(rows.map((r) => [r.vid, r]));
    expect(byVid.v1).toMatchObject({ conv: 2, value: 30, how: 'B', ctx: '{"device":"mobile"}' });
    expect(byVid.v2).toMatchObject({ conv: 0, value: 0 });
  });
});
