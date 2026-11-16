import type { Policy } from './types.ts';

const cache: Record<string, RegExp> = {};

/** Route patterns: "/pricing", "/blog/[slug]", "/docs/[...rest]", "/lp/*". */
export function routeRe(p: string): RegExp {
  return (cache[p] ||= new RegExp(
    '^' +
      p
        .replace(/\/+$/, '')
        .split(/(\[\.\.\.[^\]]+\]|\[[^\]]+\]|\*)/)
        .map((s) => (s === '*' || s.startsWith('[...') ? '.*' : s.startsWith('[') ? '[^/]+' : s.replace(/[.+?^${}()|\\]/g, '\\$&')))
        .join('') +
      '/?$',
  ));
}

export function matchPage(P: Policy, path: string): string | null {
  for (const k in P.pages) for (const r of P.pages[k].routes) if (routeRe(r).test(path)) return k;
  return null;
}
