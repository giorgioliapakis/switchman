import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { h32 } from '@switchman/core';

/** What each variant contains in the markup: page-agnostic, keyed by "slot:variant". */
export interface VariantContent { slot: string; variant: string; html: string; text: string; file: string }

const OPEN = /<([a-zA-Z][\w-]*)\b[^>]*\bdata-sm-variant\s*=\s*["']([\w-]+)["'][^>]*>/g;

/** Inner HTML of the element starting at `start` (balanced on its tag name). */
function inner(html: string, tag: string, start: number): string {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, 'gi');
  re.lastIndex = start;
  let depth = 0;
  let from = -1;
  for (let m: RegExpExecArray | null; (m = re.exec(html));) {
    if (m[2] === '/') continue; // self-closing
    if (m[1] === '/') { depth--; if (depth === 0) return html.slice(from, m.index); }
    else { if (depth === 0) from = m.index + m[0].length; depth++; }
  }
  return from >= 0 ? html.slice(from) : '';
}

export function variantsIn(html: string, file = ''): VariantContent[] {
  const out: VariantContent[] = [];
  const slots = [...html.matchAll(/data-sm-slot\s*=\s*["']([\w-]+)["']/g)].map((m) => ({ at: m.index!, slot: m[1] }));
  for (const m of html.matchAll(OPEN)) {
    const slot = [...slots].reverse().find((s) => s.at < m.index!)?.slot;
    if (!slot) continue;
    const body = inner(html, m[1], m.index!);
    out.push({
      slot, variant: m[2], file,
      html: body.trim(),
      text: body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

export function scanDir(dir: string): VariantContent[] {
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? (n === 'node_modules' || n.startsWith('.') ? [] : walk(p)) : /\.(html?|liquid|njk|hbs|erb|php|astro|vue|svelte|jsx|tsx)$/.test(n) ? [p] : [];
  });
  return walk(dir).flatMap((p) => variantsIn(readFileSync(p, 'utf8'), p));
}

/** Content version per "page.slot.variant" (whitespace-insensitive hash of the variant's markup). */
export function versionsFor(config: { pages: Record<string, { slots: Record<string, { variants: string[] }> }> }, found: VariantContent[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [pk, p] of Object.entries(config.pages)) for (const [sk, s] of Object.entries(p.slots)) for (const v of s.variants) {
    const c = found.find((x) => x.slot === sk && x.variant === v);
    if (c) out[`${pk}.${sk}.${v}`] = h32(c.html.replace(/\s+/g, ' ')).toString(36);
  }
  return out;
}
