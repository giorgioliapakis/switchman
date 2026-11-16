import type { Ctx, DimensionDef } from './types.ts';

/**
 * Value readers for custom dimensions, keyed by the `from` prefix ("query:utm_term" → query("utm_term")).
 * Browser runtime: query, cookie, global, meta. Edge: query, cookie, header. A reader that is
 * missing (global/meta at the edge, header in the browser) reads as "none".
 */
export interface DimGetters {
  query?(n: string): unknown;
  cookie?(n: string): unknown;
  global?(n: string): unknown;
  header?(n: string): unknown;
  meta?(n: string): unknown;
}

/**
 * Resolve custom dimensions to context entries. Values match `levels` case-insensitively
 * (and read back as the declared level); anything else is "other"; missing or empty is "none".
 * Without `levels` the lowercased value is used as is (max 64 chars).
 */
export function resolveDims(defs: Record<string, DimensionDef> | undefined, get: DimGetters): Ctx {
  const out: Ctx = {};
  for (const k in defs) {
    const { from, levels } = defs[k];
    const i = from.indexOf(':');
    let v: unknown;
    try { v = (get as Record<string, (n: string) => unknown>)[from.slice(0, i)]?.(from.slice(i + 1)); } catch { /* reader failed: none */ }
    const s = v == null ? '' : String(v).trim().toLowerCase().slice(0, 64);
    out[k] = !s ? 'none' : levels ? levels.find((l) => l.toLowerCase() === s) ?? 'other' : s;
  }
  return out;
}
