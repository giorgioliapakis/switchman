/**
 * Framework-neutral edge decisions. Runs in any runtime with fetch/Request (Vercel
 * middleware, Cloudflare Workers, Deno, Bun). It uses the same pure `decide` as the
 * browser and the same cookies, so the edge and the page always agree.
 */
import {
  decide, decodeAssign, deriveContext, encodeAssign, KEY_RE, matchPage, resolveDims, type Assign, type Ctx, type Policy,
} from '@switchman/core';

export interface EdgeOptions {
  site: string;
  /** Collector origin, e.g. https://switch.example.com */
  collector: string;
  /** Seconds to reuse a fetched policy before refreshing (default 60). */
  ttl?: number;
  /** Max wait for the policy on a cold start; past it the request passes through undecided. */
  timeoutMs?: number;
  /** Provide the policy yourself (tests, or bundling it at build time). */
  policy?: () => Promise<Policy | null>;
  fetch?: typeof fetch;
}

export interface EdgeResult {
  page: string;
  control: boolean;
  /** This page's choices, keyed by slot. */
  slots: Record<string, Assign>;
  /** Context the decision used (built-in dimensions, country, custom dimensions). */
  ctx: Ctx;
  /** Cookie header value to forward to the origin/renderer so it sees the decision. */
  cookieHeader: string;
  /** Set-Cookie values to add to the response. */
  setCookies: string[];
}

const BOT = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|pagespeed|headless|python|curl|wget/i;
const DAY = 864e5;

function cookies(h: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of (h || '').split(/;\s*/)) {
    const i = p.indexOf('=');
    if (i > 0) {
      const value = p.slice(i + 1);
      try { out[p.slice(0, i)] = decodeURIComponent(value); }
      catch { out[p.slice(0, i)] = value; }
    }
  }
  return out;
}

const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

export function createEdge(o: EdgeOptions) {
  const ttl = (o.ttl ?? 60) * 1000;
  const f = o.fetch || fetch;
  let cache: { at: number; p: Policy | null } | null = null;
  let inflight: Promise<Policy | null> | null = null;

  async function load(signal: AbortSignal): Promise<Policy | null> {
    if (o.policy) return o.policy();
    const r = await f(`${o.collector}/v1/w/${o.site}`, { signal, cache: 'no-store' });
    return r.ok ? ((await r.json()) as Policy) : null;
  }

  // A failed or timed out refresh must never extend an old policy's lifetime.
  // A custom loader can ignore abort, so race its result and only cache the winner.
  function policy(): Promise<Policy | null> {
    if (cache && Date.now() - cache.at < ttl) return Promise.resolve(cache.p);
    if (inflight) return inflight;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, o.timeoutMs ?? 300);
    });
    inflight = Promise.race([load(controller.signal), timeout])
      .then(p => {
        if (!p || p.site !== o.site || !p.pages) return null;
        cache = { at: Date.now(), p };
        return p;
      })
      .catch(() => null)
      .finally(() => { clearTimeout(timer); inflight = null; });
    return inflight;
  }

  /** Decide for a request. Returns null when the page isn't routed (pass through untouched). */
  async function decideRequest(req: Request, now = new Date()): Promise<EdgeResult | null> {
    if (req.method !== 'GET') return null;
    const ua = req.headers.get('user-agent') || '';
    if (BOT.test(ua)) return null;
    const url = new URL(req.url);
    if (url.searchParams.get('sm')) return null;
    const P = await policy();
    if (!P || P.off) return null;
    const page = matchPage(P, url.pathname);
    if (!page) return null;
    const c = cookies(req.headers.get('cookie'));
    const vid = c.sm_vid || rid();
    let [visit, start, arrival] = (c.sm_vis || '').split('~');
    const returning = !!c.sm_vid && !visit;
    let prevRaw = c.sm_as;
    if (!visit || now.getTime() - Number(start) > P.visitDays * DAY) {
      visit = rid(); start = String(now.getTime()); arrival = ''; prevRaw = '';
    }
    // Server clocks don't know the visitor's hour; Vercel and Cloudflare pass the timezone.
    const tz = req.headers.get('x-vercel-ip-timezone') || (req as any).cf?.timezone;
    let hour = now.getUTCHours(), day = now.getUTCDay();
    if (tz) {
      try {
        const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false, weekday: 'short' }).formatToParts(now);
        hour = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
        day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.find((p) => p.type === 'weekday')!.value);
      } catch { /* keep UTC */ }
    }
    // Country: Cloudflare (header or request.cf) and Vercel. The browser never knows it.
    const country = req.headers.get('cf-ipcountry') || req.headers.get('x-vercel-ip-country') || (req as any).cf?.country;
    const base = deriveContext({ ua, url: req.url, referrer: req.headers.get('referer') || '', hour, day, returning, arrival, country });
    // Custom dimensions: query, cookie and header sources. global:/meta: only exist in the browser → "none".
    const ctx: Ctx = {
      ...resolveDims(P.dims, { query: (n) => url.searchParams.get(n), cookie: (n) => c[n], header: (n) => req.headers.get(n) }),
      ...base,
    };
    arrival = `${ctx.source}|${ctx.ad_network}|${ctx.campaign === 'none' ? '' : ctx.campaign}`;
    const prev = decodeAssign(prevRaw);
    const D = decide(P, page, ctx, vid, visit, prev);
    const all = { ...prev, ...D.a };
    const secure = url.protocol === 'https:' ? '; Secure' : '';
    const ck = (n: string, v: string, days: number) => `${n}=${encodeURIComponent(v)}; Path=/; Max-Age=${Math.round(days * 86400)}; SameSite=Lax${secure}`;
    const vis = `${visit}~${start}~${arrival}`;
    const as = encodeAssign(all);
    const merged = { ...c, sm_vid: vid, sm_vis: vis, sm_as: as };
    const slots: Record<string, Assign> = {};
    for (const k in D.a) slots[k.slice(page.length + 1)] = D.a[k];
    return {
      page, control: D.control, slots, ctx,
      cookieHeader: Object.entries(merged).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '),
      setCookies: [ck('sm_vid', vid, 400), ck('sm_vis', vis, P.visitDays), ck('sm_as', as, P.visitDays)],
    };
  }

  return { decide: decideRequest, policy };
}

/** Read a slot's variant from a cookie header or cookie store (for server rendering). */
export function variantFor(cookie: string | { get(n: string): { value: string } | undefined }, page: string, slot: string): string | null {
  const raw = typeof cookie === 'string' ? cookies(cookie).sm_as : cookie.get('sm_as')?.value;
  return decodeAssign(raw)[`${page}.${slot}`]?.v ?? null;
}

/**
 * A page's slot choices as one URL-safe path segment, e.g. "cta.free~hero.autopilot"
 * (slots sorted; keys are [A-Za-z0-9_-], so "." and "~" never clash). Used by the Next.js
 * rewrite mode to route each combination to its own statically generated page.
 */
export function comboOf(slots: Record<string, { v: string } | string>): string {
  return Object.keys(slots).sort().map((s) => {
    const x = slots[s];
    return `${s}.${typeof x === 'string' ? x : x.v}`;
  }).join('~');
}

/** Inverse of comboOf: "cta.free~hero.autopilot" → { cta: 'free', hero: 'autopilot' }. Invalid parts are dropped. */
export function parseCombo(combo: string | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  let raw = combo || '';
  try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  for (const part of raw.split('~')) {
    const [s, v, extra] = part.split('.');
    if (extra === undefined && s && v && KEY_RE.test(s) && KEY_RE.test(v)) out[s] = v;
  }
  return out;
}

/**
 * Every combination of a page's variants, for Next.js `generateStaticParams`:
 *   export const generateStaticParams = () => comboParams(policy, 'landing');
 * Throws past `max` combinations (default 256) so a build can't explode silently.
 */
export function comboParams(policy: Policy, page: string, max = 256): { combo: string }[] {
  const slots = policy.pages[page]?.slots || {};
  let combos: Record<string, string>[] = [{}];
  for (const s of Object.keys(slots).sort()) {
    combos = combos.flatMap((c) => slots[s].variants.map((v) => ({ ...c, [s]: v })));
    if (combos.length > max) throw new Error(`switchman: page "${page}" has more than ${max} variant combinations`);
  }
  return combos.map((c) => ({ combo: comboOf(c) }));
}
