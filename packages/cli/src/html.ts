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

/** Stamp hidden variants and defer their image downloads. Keep explicit loading
 * choices (including eager LCP candidates) and skip inline JS, CSS and comments. */
export function stamp(html: string): string {
  const tokens = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b[^>]*>[\s\S]*?<\/\1\s*>|<(\/?)([a-z][\w-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const stack: string[] = [];
  return html.replace(tokens, (tag, _raw, closing, name, attrs) => {
    if (!name) return tag;
    name = name.toLowerCase();
    if (closing) {
      const i = stack.lastIndexOf(name);
      if (i >= 0) stack.length = i;
      return tag;
    }
    // An omitted end tag can end a hidden variant before the next sibling.
    if (/^(li|p|tr|td|th|option|dt|dd)$/.test(name)) {
      const index = stack.lastIndexOf(name);
      if (index >= 0 && !stack.slice(index + 1).some(tag => /^(ul|ol|table|dl)$/.test(tag))) stack.length = index;
    }
    const hidden = attr(attrs, 'data-sm-variant') != null && has(attrs, 'hidden');
    const lazy = stack.length && name === 'img' && !has(attrs, 'loading');
    if ((hidden || stack.length) && !/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name) && !/\/\s*$/.test(attrs)) {
      stack.push(name);
    }
    const add = lazy ? 'loading="lazy"' : hidden && !has(attrs, 'data-nosnippet') ? 'data-nosnippet' : '';
    return add ? tag.replace(/(\s*\/?>)$/, ' ' + add + '$1') : tag;
  });
}

export const BASE_CSS = '<style>[data-sm-variant]:not([hidden]){display:contents}</style>';

export interface SnippetOptions {
  /**
   * block (default): blocking script tag; decided before first paint, nothing hidden.
   * hold: async script; only slots are hidden (space kept) until it decides or `waitMs` passes,
   *       after which defaults show and the view isn't recorded. The rest of the page paints at once.
   * inline: runtime + policy inlined (pass `inlineJs`); expired scripts fall back to hold mode.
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
    // Collector scripts end in Switchman.init(policy,{e,expires}). A stale static
    // build needs a live decision even on a first visit. Hold only its slots.
    let js = o.inlineJs;
    const expires = /,"expires":(\d+)\}\);?\s*$/.exec(js)?.[1];
    if (expires) {
      const wait = Math.max(0, Math.round(o.waitMs ?? 1000));
      js = `if(Date.now()<=${expires}){\n${js}\n}else{${holdBootstrap(wait)};` +
        `document.head.appendChild(document.createElement('script')).src=${JSON.stringify(src)}}`;
    }
    s = `<script data-cfasync="false">${js.replace(/<\/script/gi, '<\\/script')}</script>`;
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
