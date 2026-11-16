import type { Assign, How } from './types.ts';

/** Assignments <-> compact cookie value: "page.slot.variant.H|..." (keys are [A-Za-z0-9_-]). */
export function encodeAssign(a: Record<string, Assign>): string {
  return Object.keys(a).map((k) => `${k}.${a[k].v}.${a[k].h}`).join('|');
}

export function decodeAssign(s: string | null | undefined): Record<string, Assign> {
  const out: Record<string, Assign> = {};
  if (!s) return out;
  for (const part of s.split('|')) {
    const b = part.split('.');
    if (b.length === 4) out[b[0] + '.' + b[1]] = { v: b[2], h: b[3] as How };
  }
  return out;
}

export const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;
