/** Lightweight markup checks (regex-based; good enough for templates and static HTML). */
export interface Found { slot: string; variants: { key: string; hidden: boolean; lazyIssues: number }[] }

const TAG = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
const attr = (a: string, n: string) => {
  const m = new RegExp(`\\b${n}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(a);
  return m ? (m[2] ?? m[3]) : null;
};
const has = (a: string, n: string) => new RegExp(`(^|\\s)${n}(\\s|=|$)`).test(a);

export function scan(html: string): Found[] {
  const out: Found[] = [];
  let cur: Found | null = null;
  let curVariantIdx = -1;
  for (const m of html.matchAll(TAG)) {
    const a = m[2];
    const slot = attr(a, 'data-sm-slot');
    const variant = attr(a, 'data-sm-variant');
    if (slot) { cur = { slot, variants: [] }; out.push(cur); curVariantIdx = -1; }
    if (variant && cur) { cur.variants.push({ key: variant, hidden: has(a, 'hidden'), lazyIssues: 0 }); curVariantIdx = cur.variants.length - 1; }
    else if (m[1].toLowerCase() === 'img' && cur && curVariantIdx >= 0 && cur.variants[curVariantIdx].hidden && attr(a, 'loading') !== 'lazy') {
      cur.variants[curVariantIdx].lazyIssues++;
    }
  }
  return out;
}

/** Add data-nosnippet to hidden variants so search snippets only quote the default. */
export function stamp(html: string): string {
  return html.replace(TAG, (t, _n, a) =>
    attr(a, 'data-sm-variant') != null && has(a, 'hidden') && !has(a, 'data-nosnippet') ? t.replace(/>$/, ' data-nosnippet>').replace(/\s\/ data-nosnippet>$/, ' data-nosnippet />') : t);
}

export const BASE_CSS = '<style>[data-sm-variant]:not([hidden]){display:contents}</style>';

export interface SnippetOptions {
  /**
   * block (default): blocking script tag; decided before first paint, nothing hidden.
   * hold: async script; only slots are hidden (space kept) until it decides or `waitMs` passes,
   *       after which defaults show and the view isn't recorded. The rest of the page paints at once.
   * inline: runtime + policy inlined (pass `inlineJs`); zero requests.
   */
  mode?: 'block' | 'hold' | 'inline';
  /** Hold mode: max ms slots stay hidden (default 1000). */
  waitMs?: number;
  /** Inline mode: the script body (runtime + Switchman.init(...)). */
  inlineJs?: string;
}

/** Hold-mode bootstrap (~250 B): hide slots, give up after `ms` and flag the view as late. */
export const holdBootstrap = (ms: number) =>
  `(function(d,w){var s=d.createElement('style');s.id='sm-hold';s.textContent='[data-sm-slot]{visibility:hidden}';` +
  `d.head.appendChild(s);setTimeout(function(){if(s.parentNode){s.remove();w.__smLate=true}},${ms})})(document,window)`;

/** The <head> snippet. A string third argument is the inline script (inline mode), for compatibility. */
export function snippet(collector: string, site: string, opts: SnippetOptions | string = {}): string {
  const o: SnippetOptions = typeof opts === 'string' ? (opts ? { mode: 'inline', inlineJs: opts } : {}) : opts;
  const mode = o.mode || (o.inlineJs ? 'inline' : 'block');
  const src = `${collector}/v1/s/${site}.js`;
  let s: string;
  if (mode === 'inline') {
    if (!o.inlineJs) throw new Error('snippet: inline mode needs inlineJs');
    s = `<script data-cfasync="false">${o.inlineJs.replace(/<\/script/gi, '<\\/script')}</script>`;
  } else if (mode === 'hold') {
    const ms = Math.max(0, Math.round(o.waitMs ?? 1000));
    s = `<script data-cfasync="false">${holdBootstrap(ms)}</script><script async src="${src}"></script>`;
  } else {
    s = `<script data-cfasync="false" src="${src}"></script>`;
  }
  return `<!-- switchman -->${BASE_CSS}${s}<!-- /switchman -->`;
}

/** Put the snippet first in <head> (or replace an existing one). */
export function inject(html: string, snip: string): string {
  if (/<!-- switchman -->[\s\S]*?<!-- \/switchman -->/.test(html)) return html.replace(/<!-- switchman -->[\s\S]*?<!-- \/switchman -->/, () => snip);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (h) => h + snip);
  return snip + html;
}
// Replacements use functions: minified JS contains "$&"/"$'" which string replacements expand.
