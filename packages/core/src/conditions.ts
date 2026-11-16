import type { Condition, Ctx } from './types.ts';

/** Evaluate a condition against visit context. Unknown audiences never match. */
export function matches(c: Condition | undefined, ctx: Ctx, aud?: Record<string, Condition>, depth = 0): boolean {
  if (c == null) return true;
  if (depth > 8) return false;
  if (typeof c === 'string') return aud && aud[c] != null ? matches(aud[c], ctx, aud, depth + 1) : false;
  for (const k in c) {
    const v = (c as Record<string, unknown>)[k];
    if (k === 'any') { if (!(v as Condition[]).some((x) => matches(x, ctx, aud, depth + 1))) return false; }
    else if (k === 'all') { if (!(v as Condition[]).every((x) => matches(x, ctx, aud, depth + 1))) return false; }
    else if (k === 'not') { if (matches(v as Condition, ctx, aud, depth + 1)) return false; }
    else {
      const have = ctx[k] ?? 'none';
      if (Array.isArray(v) ? !v.includes(have) : v !== have) return false;
    }
  }
  return true;
}
