/**
 * Cloudflare Worker in front of any site (static host, WordPress, Rails…). It decides at
 * the edge, strips the losing variants out of the HTML, and sets the same cookies the
 * browser runtime uses. Visitors receive only their variant: no flicker, no hidden copies.
 *
 *   import { createWorker } from '@switchman/edge/worker';
 *   export default createWorker({ site: 'acme', collector: 'https://switch.acme.com' });
 */
import { createEdge, type EdgeOptions } from './index.ts';

declare const HTMLRewriter: any;

export function rewrite(res: Response, slots: Record<string, { v: string }>): Response {
  let slot: string | null = null;
  return new HTMLRewriter()
    .on('[data-sm-slot]', {
      element(el: any) {
        slot = el.getAttribute('data-sm-slot');
        el.onEndTag?.(() => { slot = null; });
      },
    })
    .on('[data-sm-slot] > [data-sm-variant]', {
      element(el: any) {
        const chosen = slot && slots[slot]?.v;
        if (!chosen) return;
        if (el.getAttribute('data-sm-variant') !== chosen) el.remove();
        else { el.removeAttribute('hidden'); el.removeAttribute('data-nosnippet'); }
      },
    })
    .transform(res);
}

export function createWorker(o: EdgeOptions & { origin?: string }) {
  const edge = createEdge(o);
  return {
    async fetch(req: Request): Promise<Response> {
      let r = null;
      try { r = await edge.decide(req); } catch { /* fail open */ }
      const fwd = new Request(o.origin ? new URL(new URL(req.url).pathname + new URL(req.url).search, o.origin) : req.url, req);
      if (r) fwd.headers.set('cookie', r.cookieHeader);
      const res = await fetch(fwd);
      if (!r || !(res.headers.get('content-type') || '').includes('text/html')) return res;
      const out = new Response(res.body, res);
      for (const c of r.setCookies) out.headers.append('set-cookie', c);
      // Personalised HTML must not be shared by caches.
      out.headers.set('cache-control', 'private, no-store');
      return rewrite(out, r.slots);
    },
  };
}
