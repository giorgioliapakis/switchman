/**
 * Switchman browser runtime. Loaded synchronously in <head>; decides every slot before
 * the body is parsed and reveals the chosen variants with one injected <style>, so the
 * first paint already shows the right content. Nothing is hidden while waiting.
 *
 * Hold mode (script loaded async): the snippet's bootstrap adds <style id="sm-hold"> that
 * hides slots only; this runtime removes it once the CSS is in. If the bootstrap timed out
 * first (window.__smLate), the view shows defaults and nothing is decided or recorded.
 */
import { decide } from '../../core/src/decide.ts';
import { deriveContext } from '../../core/src/context.ts';
import { resolveDims } from '../../core/src/dims.ts';
import { matchPage } from '../../core/src/routes.ts';
import { decodeAssign, encodeAssign } from '../../core/src/codec.ts';
import type { Assign, Policy } from '../../core/src/types.ts';

interface Opts { e: string; k?: string; expires?: number }
type Ev = Record<string, unknown>;

const BOT = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|pagespeed|headless|phantom|python|curl|wget|httpclient/i;
const DAY = 864e5;

export function init(P0: Policy, o: Opts): void {
  const w = window as any, d = document;
  try { run(P0, o, w, d); } finally { d.getElementById('sm-hold')?.remove(); }
}

function run(P0: Policy, o: Opts, w: any, d: Document): void {
  const L = location, nav = navigator;
  const lg = (k: string) => { try { return JSON.parse(localStorage.getItem(k)!); } catch { return null; } };
  const lsSet = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full */ } };
  const ck = (n: string) => { try { const m = d.cookie.match('(?:^|; )' + n + '=([^;]*)'); return m ? decodeURIComponent(m[1]) : ''; } catch { return ''; } };
  const sc = (n: string, v: string, days: number) => {
    try { d.cookie = `${n}=${encodeURIComponent(v)};path=/;max-age=${Math.round(days * 86400)};samesite=lax${L.protocol === 'https:' ? ';secure' : ''}`; } catch {}
  };
  const rid = () => crypto.getRandomValues(new Uint32Array(3)).join('');

  const now = Date.now(), key = 'sm.p.' + P0.site;
  const cached = lg(key);
  // Never fall back to a version predating a known kill, even after its TTL.
  const stored = cached?.p?.version;
  const P: Policy = stored > P0.version || stored === P0.version && cached.until > now ? cached.p : P0;
  const expired = now > (P === P0 ? o.expires ?? Infinity : cached.until);

  let vid = '', visit = '';

  // Persist before dispatch. Replays keep the original visitor, visit, policy and event ids.
  const box = 'sm.q.' + P.site;
  const pending = (): string[] => lg(box) || [];
  const queue = pending();
  const active = () => vid && w.__smConsent !== false;
  let busy = false;
  async function send(ev: Ev[] = []) {
    if (!active()) return;
    while (ev.length) {
      const body = JSON.stringify({ s: P.site, vid, vis: visit, pv: P.version, ev: ev.splice(0, 50) });
      if (queue.length >= 50) queue.splice(busy ? 1 : 0, 1);
      queue.push(body);
      lsSet(box, pending().concat(body).slice(-50));
    }
    if (busy) return;
    busy = true;
    try {
      while (queue.length && active()) {
        const body = queue[0];
        const r = await fetch(o.e + '/v1/e', { method: 'POST', body, signal: AbortSignal.timeout?.(10000), keepalive: new Blob([body]).size < 65536 });
        if (!r.ok) break;
        queue.shift();
        // Other tabs may have enqueued more while awaiting this response.
        lsSet(box, pending().filter(b => b !== body));
      }
    } catch { /* retry on reconnect or next page */ }
    busy = false;
  }

  const listeners: ((e: Ev) => void)[] = [];
  const api: any = (w.switchman = {
    policy: P, a: {}, page: null, control: false, vid: '',
    on: (f: (e: Ev) => void) => listeners.push(f),
    track: (event: string, p: Ev = {}) => send([{ t: 'c', event, value: p.value, id: p.id || rid() }]),
    /** Link this visitor to your account/user id (sent to your collector only). */
    identify: (account: unknown) => send([{ t: 'i', account: String(account) }]),
    optOut: () => { vid = ''; lsSet(box, []); lsSet('sm.off', 1); },
  });

  const qs = new URLSearchParams(L.search);
  let force = qs.get('sm');
  try {
    if (force) sessionStorage.setItem('sm.f', force);
    else force = sessionStorage.getItem('sm.f');
  } catch {}
  const bot = BOT.test(nav.userAgent) || nav.webdriver && !w.__smAllowWebdriver;
  if (bot || w.__smConsent === false || lg('sm.off') || force === 'off') return;
  // Even killed or expired inline installs can recover on the next page.
  setTimeout(() => {
    fetch(`${o.e}/v1/w/${P.site}`, { cache: 'no-store' }).then(r => r.ok && r.json()).then(p => {
      if (p && p.version >= P.version && !(lg(key)?.p?.version > p.version)) lsSet(key, { p, until: Date.now() + 60000 });
    }).catch(() => 0);
  }, expired ? 0 : 2000);
  if (P.off || expired || w.__smLate) return;

  // Identity: first-party, random, no PII. Cookies so edge middleware sees the same ids.
  // Set on every page (routed or not) so track()/identify() and arrival attribution work site-wide.
  const had = ck('sm_vid') || lg('sm.vid');
  vid = had || rid();
  sc('sm_vid', vid, 400);
  lsSet('sm.vid', vid);

  let [vis, start, arrival] = (ck('sm_vis') || '').split('~');
  const returning = !!had && !vis;
  if (!vis || now - Number(start) > P.visitDays * DAY) {
    vis = rid(); start = String(now); arrival = '';
    sc('sm_as', '', 0);
  }
  visit = vis;
  // Built-in dimensions win over custom ones of the same name. Country is edge-only ("none" here).
  const ctx = {
    ...resolveDims(P.dims, {
      query: (n) => qs.get(n), cookie: ck,
      global: (n) => n.split('.').reduce((x: any, k) => x?.[k], w),
      meta: (n) => (d.querySelector(`meta[name="${n}"]`) as HTMLMetaElement | null)?.content,
    }),
    ...deriveContext({
      ua: nav.userAgent, url: L.href, referrer: d.referrer, hour: new Date().getHours(),
      day: new Date().getDay(), returning, arrival,
    }),
  };
  arrival = `${ctx.source}|${ctx.ad_network}|${ctx.campaign === 'none' ? '' : ctx.campaign}`;
  sc('sm_vis', `${visit}~${start}~${arrival}`, P.visitDays);
  Object.assign(api, { vid, visit });
  if (force) vid = '';
  send();
  w.addEventListener('online', () => send());
  const page = matchPage(P, L.pathname);
  if (!page) return;

  const prev = decodeAssign(ck('sm_as'));
  const D = decide(P, page, ctx, vid, visit, prev);
  if (force) for (const f of force.split(',')) {
    const [s, v] = f.split(':');
    const k = page + '.' + s;
    if (D.a[k] && P.pages[page].slots[s].variants.includes(v)) D.a[k] = { v, h: 'D' };
  }
  const all: Record<string, Assign> = { ...prev, ...D.a };
  if (!force) sc('sm_as', encodeAssign(all), P.visitDays);
  Object.assign(api, { a: D.a, page, control: D.control, ctx });

  // Reveal the chosen variants before first paint. Non-defaults ship with `hidden`.
  // Anything other than the markup default (including a promoted logical default `d`) is revealed.
  let css = '';
  for (const k in D.a) {
    const s = k.slice(page.length + 1), v = D.a[k].v;
    if (v === P.pages[page].slots[s].variants[0]) continue;
    // Leave the default visible if a rollout gets ahead of the markup.
    const sel = `[data-sm-slot="${s}"]:has(>[data-sm-variant="${v}"])>[data-sm-variant`;
    css += `${sel}]{display:none!important}${sel}="${v}"]{display:contents!important}`;
  }
  const st = d.createElement('style');
  st.textContent = '[data-sm-variant]:not([hidden]){display:contents}' + css;
  d.head.appendChild(st);
  d.documentElement.setAttribute('data-sm', page);

  // --- Analytics adapters: tell whatever tool the site already uses ---
  const fired: Record<string, 1> = {};
  function emit(e: Ev) {
    // sm_vid / sm_visit let warehouse and PostHog sources join exposures to Switchman's ids.
    const props = { sm_page: e.page, sm_slot: e.slot, sm_variant: e.variant, sm_how: e.how, sm_control: e.control, sm_vid: vid, sm_visit: visit };
    const tag = `${e.page}_${e.slot}`;
    const t = (name: string, f: () => unknown) => {
      if (fired[name + tag] || (name !== 'cb' && w.__smAdapters && !w.__smAdapters.includes(name))) return;
      try { if (f() !== false) fired[name + tag] = 1; } catch { /* adapter errors never break pages */ }
    };
    const N = 'switchman_exposure';
    t('ga', () => w.gtag ? w.gtag('event', N, props) : w.dataLayer ? w.dataLayer.push({ event: N, ...props }) : false);
    t('ph', () => w.posthog?.capture ? (w.posthog.capture(N, props), w.posthog.register?.({ ['sm_' + tag]: e.variant })) : false);
    t('seg', () => w.analytics?.track ? w.analytics.track('Switchman Exposure', props) : false);
    t('amp', () => w.amplitude?.track ? w.amplitude.track(N, props) : w.amplitude?.getInstance ? w.amplitude.getInstance().logEvent(N, props) : false);
    t('mp', () => w.mixpanel?.track ? (w.mixpanel.track(N, props), w.mixpanel.register?.({ ['sm_' + tag]: e.variant })) : false);
    t('pl', () => w.plausible ? w.plausible(N, { props }) : false);
    t('um', () => w.umami?.track ? w.umami.track(N, props) : false);
    t('cb', () => { listeners.forEach((f) => f(e)); d.dispatchEvent(new CustomEvent('switchman:exposure', { detail: e })); });
  }

  const exps: Ev[] = [];
  function onReady() {
    if (!active()) return;
    const seen = lg('sm.x.' + P.site) || {};
    const out: Ev[] = [];
    for (const k in D.a) {
      const s = k.slice(page!.length + 1);
      const a = D.a[k];
      const el = d.querySelector(`[data-sm-slot="${s}"]>[data-sm-variant="${a.v}"]`);
      if (!el || a.h === 'D' || getComputedStyle(el).visibility !== 'visible') continue;
      // A display:contents wrapper has no layout box. Measure the content instead.
      const range = d.createRange();
      range.selectNodeContents(el);
      if (!range.getClientRects().length) continue;
      const e = { type: 'exposure', page, slot: s, variant: a.v, how: a.h, control: D.control };
      exps.push(e);
      if (seen[k] !== visit) {
        out.push({ t: 'x', page, slot: s, v: a.v, h: a.h, ctx, ver: P.pages[page!].slots[s].ver?.[a.v] });
        seen[k] = visit;
      }
    }
    send(out);
    lsSet('sm.x.' + P.site, seen);
    flush();
  }
  const flush = () => active() && exps.forEach(emit);
  const ready = () => requestAnimationFrame(onReady);
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', ready); else ready();
  w.addEventListener('load', () => { flush(); setTimeout(flush, 3000); });
}
