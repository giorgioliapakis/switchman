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

interface Opts { e: string; k?: string }
type Ev = Record<string, unknown>;

const BOT = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|pagespeed|headless|phantom|python|curl|wget|httpclient/i;
const DAY = 864e5;

export function init(P0: Policy, o: Opts): void {
  const w = window as any, d = document;
  try { run(P0, o, w, d); } finally { d.getElementById('sm-hold')?.remove(); }
}

function run(P0: Policy, o: Opts, w: any, d: Document): void {
  const L = location, nav = navigator;
  let ls: Storage | null = null;
  try { ls = localStorage; ls.getItem('x'); } catch { ls = null; }
  const lg = (k: string) => { try { return ls && JSON.parse(ls.getItem(k) || 'null'); } catch { return null; } };
  const lsSet = (k: string, v: unknown) => { try { ls && ls.setItem(k, JSON.stringify(v)); } catch { /* full */ } };
  const ck = (n: string) => { const m = d.cookie.match('(?:^|; )' + n + '=([^;]*)'); return m ? decodeURIComponent(m[1]) : ''; };
  const sc = (n: string, v: string, days: number) => {
    d.cookie = `${n}=${encodeURIComponent(v)};path=/;max-age=${Math.round(days * 86400)};samesite=lax${L.protocol === 'https:' ? ';secure' : ''}`;
  };
  const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  // Newest policy wins: the one shipped with this script or one refreshed in the background.
  const cached: Policy | null = lg('sm.p.' + P0.site);
  const P: Policy = cached && cached.version > P0.version ? cached : P0;

  let vid = '', visit = '';
  const url = o.e + '/v1/e';
  // Delivery to the collector: fire-and-forget, with an outbox for failures. No id, no sending.
  function send(ev: Ev[]) {
    if (!vid) return;
    const all: Ev[] = (lg('sm.ob') || []).concat(ev);
    const body = JSON.stringify({ s: P.site, vid, vis: visit, pv: P.version, ev: all });
    const keep = () => lsSet('sm.ob', all.slice(-50));
    let ok = false;
    try { ok = nav.sendBeacon(url, body); } catch { /* ignore */ }
    if (!ok) {
      try {
        fetch(url, { method: 'POST', body, keepalive: true, mode: 'no-cors' }).catch(keep);
        ok = true;
      } catch { /* ignore */ }
    }
    ok ? lsSet('sm.ob', []) : keep();
  }

  const listeners: ((e: Ev) => void)[] = [];
  const api: any = (w.switchman = {
    policy: P, a: {}, page: null, control: false, vid: '',
    on: (f: (e: Ev) => void) => listeners.push(f),
    track: (event: string, p: Ev = {}) => send([{ t: 'c', event, value: p.value, id: p.id || rid() }]),
    /** Link this visitor to your account/user id (sent to your collector only). */
    identify: (account: unknown) => send([{ t: 'i', account: String(account) }]),
    optOut: () => { lsSet('sm.off', 1); },
  });

  const qs = new URLSearchParams(L.search);
  const force = qs.get('sm') || (() => { try { return sessionStorage.getItem('sm.f'); } catch { return null; } })();
  if (force) try { sessionStorage.setItem('sm.f', force); } catch { /* ignore */ }
  const page = matchPage(P, L.pathname);
  const off = P.off || force === 'off' || lg('sm.off') || w.__smConsent === false;
  const bot = BOT.test(nav.userAgent) || (nav as any).webdriver === true && !w.__smAllowWebdriver;
  if (off || bot) return;

  // Identity: first-party, random, no PII. Cookies so edge middleware sees the same ids.
  // Set on every page (routed or not) so track()/identify() and arrival attribution work site-wide.
  const had = ck('sm_vid') || lg('sm.vid');
  vid = had || rid();
  sc('sm_vid', vid, 400);
  lsSet('sm.vid', vid);
  const now = Date.now();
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
  // Hold mode timed out: defaults stay, nothing decided or recorded for this view.
  if (!page || w.__smLate) return;

  const prev = decodeAssign(ck('sm_as'));
  const D = decide(P, page, ctx, vid, visit, prev);
  if (force) for (const f of force.split(',')) {
    const [s, v] = f.split(':');
    const k = page + '.' + s;
    if (D.a[k] && P.pages[page].slots[s].variants.includes(v)) D.a[k] = { v, h: 'D' };
  }
  const all: Record<string, Assign> = { ...prev, ...D.a };
  sc('sm_as', encodeAssign(all), P.visitDays);
  Object.assign(api, { a: D.a, page, control: D.control, ctx });

  // Reveal the chosen variants before first paint. Non-defaults ship with `hidden`.
  // Anything other than the markup default (including a promoted logical default `d`) is revealed.
  let css = '';
  for (const k in D.a) {
    const s = k.slice(page.length + 1), v = D.a[k].v;
    if (v === P.pages[page].slots[s].variants[0]) continue;
    const sel = `[data-sm-slot="${s}"]>[data-sm-variant`;
    css += `${sel}]{display:none!important}${sel}="${v}"]{display:contents!important}`;
  }
  const st = d.createElement('style');
  st.id = 'sm-css';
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
      if (fired[name + tag]) return;
      try { if (f() !== false) fired[name + tag] = 1; } catch { /* adapter errors never break pages */ }
    };
    const N = 'switchman_exposure';
    t('ga', () => w.gtag ? w.gtag('event', N, props) : w.dataLayer ? w.dataLayer.push({ event: N, ...props }) : false);
    t('ph', () => w.posthog?.capture ? (w.posthog.capture(N, props), w.posthog.register({ ['sm_' + tag]: e.variant })) : false);
    t('seg', () => w.analytics?.track ? w.analytics.track('Switchman Exposure', props) : false);
    t('amp', () => w.amplitude?.track ? w.amplitude.track(N, props) : w.amplitude?.getInstance ? w.amplitude.getInstance().logEvent(N, props) : false);
    t('mp', () => w.mixpanel?.track ? (w.mixpanel.track(N, props), w.mixpanel.register({ ['sm_' + tag]: e.variant })) : false);
    t('pl', () => w.plausible ? w.plausible(N, { props }) : false);
    t('um', () => w.umami?.track ? w.umami.track(N, props) : false);
    t('cb', () => { listeners.forEach((f) => f(e)); d.dispatchEvent(new CustomEvent('switchman:exposure', { detail: e })); });
  }

  let exps: Ev[] = [];
  function onReady() {
    exps = [];
    const seen = lg('sm.x') || {};
    const out: Ev[] = [];
    for (const k in D.a) {
      const s = k.slice(page!.length + 1);
      if (!d.querySelector(`[data-sm-slot="${s}"]`)) continue;
      const a = D.a[k];
      const e = { type: 'exposure', page, slot: s, variant: a.v, how: a.h, control: D.control };
      exps.push(e);
      if (a.h !== 'D' && !force && seen[k] !== visit) {
        out.push({ t: 'x', page, slot: s, v: a.v, h: a.h, ctx, ver: P.pages[page!].slots[s].ver?.[a.v] });
        seen[k] = visit;
      }
    }
    lsSet('sm.x', seen);
    if (out.length || (lg('sm.ob') || []).length) send(out);
    flush();
  }
  const flush = () => exps.forEach(emit);
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', onReady); else onReady();
  w.addEventListener('load', () => { flush(); setTimeout(flush, 3000); });

  // Refresh the policy in the background for the next page view.
  if (!w.fetch) return;
  setTimeout(() => {
    fetch(`${o.e}/v1/w/${P.site}`).then((r) => r.ok && r.json()).then((p) => p && p.version >= P.version && lsSet('sm.p.' + P.site, p)).catch(() => 0);
  }, 2000);
}
