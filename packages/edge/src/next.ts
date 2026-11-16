/**
 * Next.js proxy / middleware:
 *
 *   // proxy.ts (Next 16+)   or   middleware.ts (Next 13-15)
 *   import { switchman } from '@switchman/edge/next';
 *   export default switchman({ site: 'acme', collector: 'https://switch.acme.com' });
 *   export const config = { matcher: ['/((?!_next|api|.*\\..*).*)'] };
 *
 * Dynamic mode (default): server components read the decision from cookies, which makes the
 * page dynamic:
 *   import { cookies } from 'next/headers';
 *   import { variantFor } from '@switchman/edge';
 *   const hero = variantFor(await cookies(), 'home', 'hero');
 *
 * Static mode (`rewrite: true`, or a list of page keys): the proxy rewrites `/pricing` to
 * `/sm-v/<combo>/pricing`, where combo encodes this visitor's choices ("cta.free~hero.b").
 * Pages under `app/sm-v/[combo]/…` stay static (SSG/ISR): no cookies() needed.
 *   // app/sm-v/[combo]/pricing/page.tsx
 *   export const generateStaticParams = () => comboParams(policy, 'pricing');
 *   export default async function Page({ params }) { const v = parseCombo((await params).combo); … }
 * Keep a plain `app/pricing/page.tsx` rendering the defaults: it serves bots, previews and
 * any request the proxy can't decide (collector down, kill switch).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { comboOf, createEdge, type EdgeOptions } from './index.ts';

export interface NextOptions extends EdgeOptions {
  /** Rewrite to `/<prefix>/<combo><path>` for every routed page (true) or only these page keys. */
  rewrite?: boolean | string[];
  /** Path prefix for rewrites (default "sm-v"). */
  prefix?: string;
}

export function switchman(o: NextOptions) {
  const edge = createEdge(o);
  return async function middleware(req: NextRequest) {
    let r = null;
    try { r = await edge.decide(req); } catch { /* fail open: the page renders defaults */ }
    if (!r) return NextResponse.next();
    const headers = new Headers(req.headers);
    headers.set('cookie', r.cookieHeader);
    let res: NextResponse;
    const combo = comboOf(r.slots);
    if (combo && (o.rewrite === true || (Array.isArray(o.rewrite) && o.rewrite.includes(r.page)))) {
      const url = req.nextUrl.clone();
      url.pathname = `/${o.prefix || 'sm-v'}/${combo}${url.pathname === '/' ? '' : url.pathname}`;
      res = NextResponse.rewrite(url, { request: { headers } });
    } else {
      res = NextResponse.next({ request: { headers } });
    }
    for (const c of r.setCookies) res.headers.append('set-cookie', c);
    return res;
  };
}
