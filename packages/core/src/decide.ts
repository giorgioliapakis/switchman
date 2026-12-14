import { unit } from './hash.ts';
import { matches } from './conditions.ts';
import type { Assign, Ctx, Decision, Policy, SlotPolicy } from './types.ts';

export const segKey = (by: string[] | undefined, ctx: Ctx): string =>
  by && by.length ? by.map((d) => `${d}=${ctx[d] ?? 'none'}`).join('&') : '*';

/** Inverse-CDF pick over eligible variants. Falls back to uniform when weights are empty. */
function pick(vs: string[], w: number[] | undefined, ok: boolean[], u: number): string {
  let sum = 0;
  for (let i = 0; i < vs.length; i++) if (ok[i]) sum += w ? Math.max(0, w[i] || 0) : 1;
  if (!(sum > 0)) return w ? pick(vs, undefined, ok, u) : vs[ok.indexOf(true)] ?? vs[0];
  let x = u * sum;
  let last = vs[0];
  for (let i = 0; i < vs.length; i++) {
    if (!ok[i]) continue;
    last = vs[i];
    x -= w ? Math.max(0, w[i] || 0) : 1;
    if (x < 0) return vs[i];
  }
  return last;
}

export const inControl = (P: Policy, vid: string): boolean => unit(`${vid}|ctl|${P.site}`) < P.control;

/**
 * Choose a variant for every slot of a page. Pure and deterministic given the ids,
 * so the browser and the edge always agree. `prev` pins earlier choices in the visit.
 */
export function decide(
  P: Policy, page: string, ctx: Ctx, vid: string, visit: string, prev: Record<string, Assign> = {},
): Decision {
  const bucket = unit(`${vid}|ctl|${P.site}`);
  const control = bucket < P.control;
  const original = !control && bucket < P.control + (P.holdout || 0);
  const a: Record<string, Assign> = {};
  const slots = P.pages[page]?.slots || {};
  for (const s in slots) {
    const S: SlotPolicy = slots[s];
    const key = `${page}.${s}`;
    const vs = S.variants;
    const p = prev[key];
    if (!original && p && p.h !== 'H' && vs.includes(p.v) && !S.off?.includes(p.v) && (p.h === 'C') === control && (p.h !== 'C' || p.v === (S.d || vs[0]))) { a[key] = p; continue; }
    const def = S.d && vs.includes(S.d) ? S.d : vs[0];
    if (!matches(S.only, ctx, P.audiences)) { a[key] = { v: def, h: 'D' }; continue; }
    if (original && S.original) { a[key] = { v: S.original, h: 'H' }; continue; }
    if (control) { a[key] = { v: def, h: 'C' }; continue; }
    const ok = vs.map((v) => (v === def || matches(S.rules?.[v], ctx, P.audiences)) && !S.off?.includes(v));
    if (!ok.some(Boolean)) { a[key] = { v: def, h: 'D' }; continue; }
    let r: Assign;
    if (S.fixed && unit(`${vid}|${key}|f`) < S.fixed) {
      r = { v: pick(vs, S.weights, ok, unit(`${vid}|${key}|fw`)), h: 'F' };
    } else if (unit(`${visit}|${key}|e`) < P.explore) {
      r = { v: pick(vs, undefined, ok, unit(`${visit}|${key}|eu`)), h: 'E' };
    } else {
      const al = S.alloc && (S.alloc[segKey(S.by, ctx)] || S.alloc['*']);
      r = { v: pick(vs, al, ok, unit(`${visit}|${key}|b`)), h: al ? 'B' : 'U' };
    }
    a[key] = r;
  }
  return { page, control: control || original, a };
}
