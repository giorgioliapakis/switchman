import { shopifyPaid } from './sources/shopify.ts';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { decide, pageEvents, pageObjective, parseWindow, KEY_RE, compilePolicy, validateConfig, type Config, type LiveState, type Policy } from '@switchman/core';
import { Store, type Conversion, type Exposure } from './store.ts';
import { trainSite, type OutcomeSource } from './training.ts';
import { attribution } from './diagnostics.ts';
import { dashboard } from './dashboard.ts';
import { ActError, applyAct, drift, type Act, type Meta } from './ops.ts';
import { plan } from './plan.ts';
import { doctor } from './doctor.ts';
import { recordLearning } from './learn.ts';
import { envFor, sourceFromConfig, type Env } from './sources/wire.ts';
import { settle } from './settle.ts';
import { handleStripeWebhook, StripeSignatureError } from './sources/stripe.ts';

export interface AppOptions {
  store: Store;
  /** Bearer key for admin routes (config push, acts, training, reports). */
  adminKey: string;
  /** Minified browser runtime (packages/runtime/dist/sm.min.js). */
  runtimeJs: string;
  train?: (site: string, now: number) => ReturnType<typeof trainSite>;
  /** Public origin of this collector, used in the served script. Defaults to the request origin. */
  publicUrl?: string;
  now?: () => number;
  /**
   * Secrets for optional plug-ins: SWITCHMAN_POSTHOG_API_KEY (config.source = posthog) and
   * SWITCHMAN_STRIPE_WEBHOOK_SECRET (Stripe connector). Either may be suffixed __<SITE>.
   */
  env?: Env;
  /** Optional outcome source per site. Default: config.source via `env`, else this collector's own data. */
  sourceFor?: (site: string, config: Config) => OutcomeSource | undefined;
  /** Extra routes (connectors such as Stripe webhooks) mounted by the host. */
  extend?: (app: Hono, ctx: { store: Store; now: () => number; invalidate: (site: string) => void }) => void;
}

const MAX_EVENTS = 50;
const str = (v: unknown, max = 64) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
const rid = () => crypto.randomUUID().replace(/-/g, '');

export function createApp(o: AppOptions) {
  const { store } = o;
  const now = o.now || Date.now;
  const app = new Hono();
  const policies = new Map<string, { at: number; p: Policy | null }>();
  const invalidate = (site: string) => policies.delete(site);
  const sourceFor = o.sourceFor || (o.env ? (site: string, cfg: Config) => sourceFromConfig(site, cfg, o.env!) : undefined);

  async function policy(site: string): Promise<Policy | null> {
    const hit = policies.get(site);
    if (hit && now() - hit.at < 10_000) return hit.p;
    const row = await store.site(site);
    const p = row ? (JSON.parse(row.policy) as Policy) : null;
    policies.set(site, { at: now(), p });
    return p;
  }

  const train = async (site: string) => {
    const row = await store.site(site);
    const cfg: Config = JSON.parse(row!.config);
    const r = o.train ? await o.train(site, now()) : await trainSite(store, site, now(), { source: sourceFor?.(site, cfg) });
    invalidate(site);
    return r;
  };

  // Site keys use the exact site ID. Normalising names here could merge unrelated tenants.
  const authorised = (site: string, key?: string) => !!key && (key === o.adminKey ||
    (KEY_RE.test(site) && key === o.env?.['SWITCHMAN_SITE_KEY__' + site]));
  const isAdmin = (site: string, h?: string) => h?.startsWith('Bearer ') && authorised(site, h.slice(7));
  const admin = new Hono<{ Variables: { row: NonNullable<Awaited<ReturnType<Store['site']>>> } }>();
  admin.use('/:site/*', async (c, next) => {
    if (!isAdmin(c.req.param('site')!, c.req.header('authorization'))) return c.json({ error: 'unauthorized' }, 401);
    await next();
  });

  app.get('/health', (c) => c.json({ ok: true }));

  // ---- Public, cacheable delivery ----
  app.get('/v1/s/:file', async (c) => {
    const site = c.req.param('file').replace(/\.js$/, '');
    const p = KEY_RE.test(site) ? await policy(site) : null;
    c.header('content-type', 'application/javascript; charset=utf-8');
    c.header('cache-control', 'public, max-age=60, must-revalidate');
    c.header('access-control-allow-origin', '*');
    // Unknown site: a harmless no-op so a misconfigured page still renders its defaults.
    if (!p) return c.body('/* switchman: unknown site */');
    const origin = o.publicUrl || new URL(c.req.url).origin;
    return c.body(`${o.runtimeJs}\nSwitchman.init(${JSON.stringify(p)},${JSON.stringify({ e: origin, expires: Date.now() + 120000 })});`);
  });

  app.get('/v1/w/:site', async (c) => {
    const p = await policy(c.req.param('site'));
    c.header('cache-control', 'public, max-age=60, must-revalidate');
    c.header('access-control-allow-origin', '*');
    return p ? c.json(p) : c.json({ error: 'unknown site' }, 404);
  });

  // ---- Browser ingest: sendBeacon posts text/plain (no CORS preflight) ----
  app.post('/v1/e', cors(), async (c) => {
    let b: any;
    try { b = JSON.parse(await c.req.text()); } catch { return c.body(null, 400); }
    const site = str(b?.s, 40), vid = str(b?.vid), visit = str(b?.vis);
    if (!site || !vid || !visit || !Array.isArray(b.ev)) return c.body(null, 400);
    const p = await policy(site);
    if (!p) return c.body(null, 404);
    if (p.off) return c.body(null, 204);
    const t = now();
    // Country from the edge in front of the collector (Cloudflare / Vercel); never the IP itself.
    const country = (c.req.header('cf-ipcountry') || c.req.header('x-vercel-ip-country') || '').toUpperCase();
    const xs: Exposure[] = [], cs: Conversion[] = [];
    for (const e of b.ev.slice(0, MAX_EVENTS)) {
      if (e?.t === 'x') {
        const S = p.pages[e.page]?.slots[e.slot];
        if (!S || !S.variants.includes(e.v) || !/^[HCFEBU]$/.test(e.h)) continue;
        if (e.h === 'H' && (!p.holdout || S.original !== e.v)) continue;
        const ctx: Record<string, string> = {};
        for (const [k, v] of Object.entries(e.ctx || {})) if (str(k, 32) && str(v, 64)) ctx[k] = v as string;
        if ((!ctx.country || ctx.country === 'none') && /^[A-Z]{2}$/.test(country) && country !== 'XX' && country !== 'T1') ctx.country = country;
        xs.push({ vid, visit, page: e.page, slot: e.slot, variant: e.v, how: e.h, ctx: JSON.stringify(ctx), pv: Number(b.pv) || 0, ts: t, ver: str(e.ver, 40) });
      } else if (e?.t === 'c' && str(e.event)) {
        if (typeof e.id === 'string' && /^(stripe|shopify):/.test(e.id)) continue;
        cs.push({ id: str(e.id) || rid(), vid, event: e.event, value: Number.isFinite(e.value) ? e.value : null, src: 'browser', ts: t });
      } else if (e?.t === 'i' && str(e.account, 128)) {
        await store.identify(site, vid, e.account, t);
      }
    }
    await store.addExposures(site, xs);
    await store.addConversions(site, cs);
    return c.body(null, 204);
  });

  // ---- Server-side conversions (trusted values), e.g. from a webhook ----
  app.post('/v1/sites/:site/events', async (c) => {
    const site = c.req.param('site');
    const row = await store.site(site);
    if (!row || c.req.header('authorization') !== `Bearer ${row.secret}`) return c.json({ error: 'unauthorized' }, 401);
    const b = await c.req.json().catch(() => null);
    const list = Array.isArray(b?.events) ? b.events : b ? [b] : [];
    const cs: Conversion[] = [];
    for (const e of list.slice(0, 500)) {
      const account = str(e?.account, 128);
      if ((!str(e?.vid) && !account) || !str(e?.event)) return c.json({ error: 'each event needs event and vid (or account)' }, 400);
      const vid = str(e.vid) || (await store.vidFor(site, account!)) || `acct:${account}`;
      cs.push({
        id: str(e.id, 128) || rid(), vid, account, event: e.event,
        value: Number.isFinite(e.value) ? e.value - (Number.isFinite(e.cost) ? e.cost : 0) : null, src: 'server',
        ts: Number.isFinite(e.ts) ? e.ts : now(),
      });
    }
    await store.addConversions(site, cs);
    return c.json({ accepted: cs.length });
  });

  app.post('/v1/sites/:site/connectors/shopify', c => shopifyPaid(c.req.raw, store, c.req.param('site'), o.env || {}));

  // Optional Stripe connector: paid events become trusted server-side conversions.
  app.post('/v1/sites/:site/connectors/stripe', async (c) => {
    const site = c.req.param('site');
    const row = await store.site(site);
    const secret = o.env && envFor(o.env, 'SWITCHMAN_STRIPE_WEBHOOK_SECRET', site);
    if (!row || !secret) return c.json({ error: 'stripe connector not configured' }, 404);
    const cfg: Config = JSON.parse(row.config);
    const opts = (cfg.connectors as any)?.stripe || {};
    const raw = await c.req.text();
    let r;
    try {
      r = await handleStripeWebhook(raw, c.req.header('stripe-signature') || '', secret, {
        now: now(), eventName: opts.event, includeZeroInvoices: opts.include_zero_invoices,
      });
    } catch (e) {
      if (e instanceof StripeSignatureError) return c.json({ error: `signature: ${e.code}` }, 400);
      throw e;
    }
    const cs: Conversion[] = [];
    const currency = r.refund?.currency ?? r.conversions[0]?.currency ?? '';
    if (opts.currency && currency && currency !== opts.currency) return c.json({ accepted: 0, ignored: 'different currency' });
    if (r.refund) await settle(store, site, r.refund.payment, currency, r.refund.amount);
    for (const x of r.conversions) {
      const vid = x.vid || (x.account && (await store.vidFor(site, x.account))) || `acct:${x.account}`;
      const sale: Conversion = { id: `stripe:${r.payment ?? x.id}`, vid, account: x.account, event: x.event, value: x.value, src: 'server', ts: x.ts };
      if (r.payment) await settle(store, site, r.payment, currency, 0, sale, x.id);
      else cs.push(sale);
    }
    if (cs.length) await store.addConversions(site, cs);
    return c.json({ accepted: r.refund ? 1 : r.conversions.length, ignored: r.ignored });
  });

  // ---- Admin ----
  app.put('/v1/sites/:site', async (c) => {
    if (!isAdmin(c.req.param('site')!, c.req.header('authorization'))) return c.json({ error: 'unauthorized' }, 401);
    const config = (await c.req.json().catch(() => null)) as Config | null;
    const errors = config ? validateConfig(config) : ['body must be JSON'];
    if (config && config.site !== c.req.param('site')) errors.push('config.site must match the URL');
    if (errors.length) return c.json({ errors }, 400);
    const prev = await store.site(config!.site);
    if (c.req.header('authorization') !== 'Bearer ' + o.adminKey &&
        JSON.stringify(config!.source) !== JSON.stringify(prev ? JSON.parse(prev.config).source : undefined))
      return c.json({ errors: ['Only the collector owner can configure a data source'] }, 403);
    const state: LiveState = prev ? JSON.parse(prev.state || '{}') : {};
    if (config!.holdout) {
      const old: Config | undefined = prev && JSON.parse(prev.config);
      for (const [page, p] of Object.entries(config!.pages)) for (const [slot, s] of Object.entries(p.slots)) {
        const k = page + '.' + slot;
        const original = old?.holdout && old.pages[page]?.slots[slot]?.original;
        if ((original && original !== s.original) || state.paused?.[k]?.includes(s.original!) || state.retired?.[k]?.includes(s.original!))
          return c.json({ errors: ['Holdout original must remain unchanged and active'] }, 400);
      }
    }
    const pol = compilePolicy(config!, prev ? JSON.parse(prev.policy) : undefined, state);
    const secret = prev?.secret || 'ocs_' + rid();
    await store.putSite({ site: config!.site, config: JSON.stringify(config), policy: JSON.stringify(pol), secret });
    const { policy: trained } = await train(config!.site);
    await store.publish(config!.site, trained.version, now(), c.req.header('x-switchman-actor') || 'push', 'config push', JSON.stringify(state));
    return c.json({ site: config!.site, version: trained.version, secret });
  });

  const site = (c: any) => c.req.param('site') as string;
  const load = async (c: any) => {
    const row = await store.site(site(c));
    if (!row) return null;
    const config = JSON.parse(row.config) as Config;
    const report = row.report ? JSON.parse(row.report) : null;
    // Live state changes after the last training run: drift is always computed fresh.
    if (report) { report.state = JSON.parse(row.state || '{}'); report.drift = drift(config, report.state); }
    return { row, config, report, meta: JSON.parse(row.meta || '{}') as Meta };
  };

  admin.post('/:site/train', async (c) => {
    if (!(await store.site(site(c)))) return c.json({ error: 'unknown site' }, 404);
    return c.json((await train(site(c))).report);
  });

  admin.post('/:site/kill', async (c) => {
    const row = await store.site(site(c));
    if (!row) return c.json({ error: 'unknown site' }, 404);
    const p: Policy = JSON.parse(row.policy);
    const b = await c.req.json().catch(() => ({}));
    p.off = b.off !== false;
    p.version++;
    await store.putPolicy(p.site, JSON.stringify(p));
    await store.publish(p.site, p.version, now(), c.req.header('x-switchman-actor') || 'api', p.off ? 'kill switch on' : 'kill switch off', row.state || '{}');
    invalidate(p.site);
    return c.json({ off: p.off, version: p.version });
  });

  /** Register content versions of variants: { "page.slot.variant": "<hash>" } (from `switchman push --html`). */
  admin.put('/:site/versions', async (c) => {
    const row = await store.site(site(c));
    if (!row) return c.json({ error: 'unknown site' }, 404);
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== 'object') return c.json({ error: 'body must be an object' }, 400);
    const state: LiveState = JSON.parse(row.state || '{}');
    state.versions = { ...(state.versions || {}) };
    const current: Config = JSON.parse(row.config);
    if (current.holdout) for (const [page, p] of Object.entries(current.pages)) for (const [slot, s] of Object.entries(p.slots)) {
      const k = [page, slot, s.original].join('.');
      if (state.versions[k] && b[k] && state.versions[k] !== b[k])
        return c.json({ error: 'The original holdout content must stay unchanged' }, 400);
    }
    let changed = 0;
    for (const [k, v] of Object.entries(b)) if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(k) && str(v, 40) && state.versions[k] !== v) { state.versions[k] = v as string; changed++; }
    if (changed) {
      const config: Config = JSON.parse(row.config);
      const pol = compilePolicy(config, JSON.parse(row.policy), state);
      await store.putState(row.site, JSON.stringify(state));
      await store.putPolicy(row.site, JSON.stringify(pol));
      invalidate(row.site);
    }
    return c.json({ changed });
  });

  /** Live changes without a deploy: pause | resume | promote | retire | reset | revert. */
  admin.post('/:site/act', async (c) => {
    const ctx = await load(c);
    if (!ctx) return c.json({ error: 'unknown site' }, 404);
    const act = (await c.req.json().catch(() => null)) as Act | null;
    if (!act?.action) return c.json({ error: 'body needs action' }, 400);
    const actor = c.req.header('x-switchman-actor') || 'api';
    try {
      const r = await applyAct(store, ctx.row.site, act, now(), actor);
      const learning = await recordLearning(store, ctx.row.site, ctx.report, ctx.config, act, now(), actor);
      invalidate(ctx.row.site);
      return c.json({ version: r.policy.version, reason: r.reason, state: r.state, learning });
    } catch (e) {
      if (e instanceof ActError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  admin.get('/:site/history', async (c) => {
    const rows = await store.publications(site(c));
    return c.json(rows.map((r) => ({ version: r.version, at: new Date(r.at).toISOString(), actor: r.actor, reason: r.reason })));
  });

  async function addAttribution(ctx: NonNullable<Awaited<ReturnType<typeof load>>>) {
    const { report, config, row } = ctx;
    if (config.source?.type === 'posthog') return;
    const until = now();
    for (const [page, p] of Object.entries<any>(report?.pages ?? {})) {
      if (p.objective.value && config.pages[page]) p.attribution = await attribution(store, row.site, page, pageEvents(config, page),
        until - (config.lookback_days ?? 30) * 864e5, until, parseWindow(pageObjective(config, page).window));
    }
  }

  admin.get('/:site/report', async (c) => {
    const ctx = await load(c);
    if (!ctx) return c.json({ error: 'unknown site' }, 404);
    await addAttribution(ctx);
    return c.json({ ...(ctx.report || {}), totals: await store.counts(ctx.row.site) });
  });

  admin.get('/:site/plan', async (c) => {
    const ctx = await load(c);
    if (!ctx) return c.json({ error: 'unknown site' }, 404);
    const blocked = await blockers(store, ctx.row.site, ctx.report, now());
    if (ctx.report) ctx.report.blocked = blocked;
    return c.json({ blocked, generatedAt: new Date(now()).toISOString(), autopilot: ctx.config.autopilot || {}, recommendations: plan(ctx.report, ctx.config, ctx.meta, now()) });
  });

  admin.post('/:site/autopilot', async (c) => {
    if (!(await store.site(site(c)))) return c.json({ error: 'unknown site' }, 404);
    const result = await runAutopilot(store, site(c), now(), true);
    invalidate(site(c));
    return c.json(result);
  });

  admin.get('/:site/doctor', async (c) => c.json(await doctor(store, site(c), now())));

  admin.get('/:site/pulse', async (c) => {
    if (!(await store.site(site(c)))) return c.json({ error: 'unknown site' }, 404);
    const p = await store.pulse(site(c), now() - 3600e3);
    return c.json({ window: 'last hour', ...p, lastExposure: p.lastExposure && new Date(p.lastExposure).toISOString(), lastConversion: p.lastConversion && new Date(p.lastConversion).toISOString() });
  });

  admin.get('/:site/learnings', async (c) => c.json(await store.learnings(site(c))));

  admin.post('/:site/gaps', async (c) => {
    const b = await c.req.json().catch(() => null);
    const from = Date.parse(b?.from), to = Date.parse(b?.to);
    if (!str(b?.event, 300) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return c.json({ error: 'need event, from, to (ISO)' }, 400);
    await store.addGap(site(c), { event: b.event, from_ts: from, to_ts: to, reason: `manual: ${b.reason || 'recorded by hand'}` });
    return c.json({ ok: true });
  });

  /** One compact status for people and agents: results, labels, what to do next. */
  admin.get('/:site/show', async (c) => {
    const ctx = await load(c);
    if (!ctx) return c.json({ error: 'unknown site' }, 404);
    const r = ctx.report || { pages: {} };
    r.blocked = await blockers(store, ctx.row.site, r, now());
    const pages = Object.fromEntries(Object.entries<any>(r.pages).map(([pk, p]) => [pk, {
      valueGain: p.valueGain, permanent: p.permanent,
      gain: { lift: p.lift.lift, lo: p.lift.lo, hi: p.lift.hi, pBetter: p.lift.pBetter, extra: p.lift.extra, since: p.era?.start },
      slots: Object.fromEntries(Object.entries<any>(p.slots).map(([sk, s]) => [sk, {
        mode: s.mode, leader: s.leader, splits: s.splits,
        variants: s.arms.map((a: any, i: number) => ({ variant: a.variant, label: a.label, default: a.default, share: s.share[i], rate: a.rate, pbest: a.pbest, signal: a.signal, n: a.n })),
      }])),
      scorecards: p.scorecards,
    }]));
    return c.json({
      site: ctx.row.site, version: r.version, trainedAt: r.trainedAt, totals: await store.counts(ctx.row.site),
      pages, drift: r.drift || [], gaps: r.gaps || [], next: plan(r, ctx.config, ctx.meta, now()).slice(0, 8),
    });
  });

  app.route('/v1/sites', admin);

  app.get('/dash-search.js', c => c.body(`document.querySelector('#search')?.addEventListener('input', e => {
    for (const row of document.querySelectorAll('#learnings p')) row.hidden = !row.textContent.toLowerCase().includes(e.target.value.toLowerCase());
  });`, 200, { 'content-type': 'application/javascript' }));

  app.on(['GET', 'POST'], '/dash/:site', async (c) => {
    const site = c.req.param('site')!;
    c.header('cache-control', 'private, no-store');
    c.header('referrer-policy', 'no-referrer');
    c.header('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    if (!authorised(site, c.req.query('key')) && !isAdmin(site, c.req.header('authorization'))) return c.text('Dashboard key required', 401);
    const ctx = await load(c);
    if (!ctx) return c.text('unknown site', 404);
    await addAttribution(ctx);
    const { row, config, report, meta } = ctx;
    const policy: Policy = JSON.parse(row.policy);
    const health = await doctor(store, site, now());
    if (report) report.blocked = await blockers(store, site, report, now());
    const recs = plan(report, config, meta, now());
    const form = c.req.method === 'POST' ? await c.req.parseBody() : {};
    const field = (k: string, fallback = '') => str(form[k]) || fallback;
    const page = field('page', Object.keys(policy.pages)[0]);
    const input = { page, visitor: field('visitor','demo'), device: field('device','mobile'), country: field('country','AU'), source: field('source','direct') };
    const choices = policy.off || !Object.hasOwn(policy.pages, page) ? {} :
      decide(policy, page, input, input.visitor, input.visitor + '-visit').a;
    return c.html(dashboard(report, await store.counts(site), site, recs, {
      input, choices, health, history: await store.publications(site), learnings: await store.learnings(site),
    }));
  });

  o.extend?.(app, { store, now, invalidate });
  return app;
}

async function blockers(store: Store, site: string, report: any, now: number) {
  const row = await store.site(site);
  const blocked = (await doctor(store, site, now)).filter(d => d.level === 'error' || d.id === 'D02' || d.id === 'D09');
  if (!report || !row || report.version !== JSON.parse(row.policy).version)
    blocked.push({ id: 'stale', level: 'error', message: 'Train the current policy before applying a plan.' });
  return blocked;
}

/**
 * Apply the plan's auto-safe steps for sites that opted in (config.autopilot.promote / retire).
 * `force` applies them even when not opted in (explicit `switchman autopilot --apply`).
 */
export async function runAutopilot(store: Store, site: string, now = Date.now(), force = false) {
  const row = await store.site(site);
  if (!row) throw new Error(`unknown site ${site}`);
  const config: Config = JSON.parse(row.config);
  const report = row.report ? JSON.parse(row.report) : null;
  if (report) { report.state = JSON.parse(row.state || '{}'); report.drift = drift(config, report.state); }
  const blocked = await blockers(store, site, report, now);
  if (report) report.blocked = blocked;
  const recs = plan(report, config, JSON.parse(row.meta || '{}'), now);
  const applied: unknown[] = [];
  if (blocked.length) return { applied, recommendations: recs, blocked };
  const touched = new Set<string>();
  for (const r of recs) {
    if (r.type !== 'promote' && r.type !== 'retire') continue;
    if (!r.auto && !force) continue;
    const k = `${r.page}.${r.slot}`;
    if (touched.has(k)) continue; // one structural change per slot per pass
    touched.add(k);
    const act: Act = { action: r.type, page: r.page, slot: r.slot, variant: r.variant, note: 'autopilot' };
    await applyAct(store, site, act, now, 'autopilot');
    const learning = await recordLearning(store, site, report, config, act, now, 'autopilot');
    applied.push({ ...r, learning });
  }
  return { applied, recommendations: recs };
}

/** Retrain every site (cron / interval), then let opted-in sites' autopilot act. */
export async function trainAll(store: Store, now = Date.now(), sourceFor?: AppOptions['sourceFor'] | Env) {
  const pick = typeof sourceFor === 'function' ? sourceFor
    : sourceFor ? (site: string, cfg: Config) => sourceFromConfig(site, cfg, sourceFor) : undefined;
  for (const s of await store.sites()) {
    // One site's failure (e.g. an unreachable PostHog) must not stop the others.
    try {
      const row = await store.site(s);
      const cfg: Config = JSON.parse(row!.config);
      await trainSite(store, s, now, { source: pick?.(s, cfg) });
      if (cfg.autopilot?.promote || cfg.autopilot?.retire || cfg.autopilot?.rollback) await runAutopilot(store, s, now);
    } catch (e) {
      console.error(`switchman: training ${s} failed:`, e);
    }
  }
}
