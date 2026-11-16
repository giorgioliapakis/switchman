import type { Ctx } from './types.ts';

export interface ContextInput {
  ua: string;
  url: string;
  referrer?: string;
  /** Local hour 0-23 and weekday 0 (Sun) - 6. */
  hour: number;
  day: number;
  returning: boolean;
  /** Arrival attribution remembered from earlier in the visit, "source|ad_network|campaign". */
  arrival?: string;
  /** ISO 3166-1 alpha-2 country (edge only; the browser can't know it). */
  country?: string | null;
}

/**
 * Traffic sources: paid_search, paid_social, paid (other paid: display, affiliates…), ai,
 * social, email, organic, referral, direct.
 */
const CLICK_IDS: [string, string, string][] = [
  ['gclid', 'google', 'paid_search'], ['gbraid', 'google', 'paid_search'], ['wbraid', 'google', 'paid_search'],
  ['msclkid', 'microsoft', 'paid_search'], ['ttclid', 'tiktok', 'paid_social'], ['li_fat_id', 'linkedin', 'paid_social'],
];
const NETWORKS: [RegExp, string][] = [
  [/google|adwords|youtube/, 'google'], [/facebook|instagram|meta|\bfb\b|\big\b/, 'meta'],
  [/tiktok/, 'tiktok'], [/bing|microsoft/, 'microsoft'], [/linkedin/, 'linkedin'],
  [/twitter|^x(\.com)?$/, 'x'], [/reddit/, 'reddit'], [/pinterest/, 'pinterest'], [/snapchat/, 'snapchat'],
];
const SEARCH = /(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|brave|startpage|kagi)\./;
const SOCIAL = /(^|\.)(facebook|instagram|t\.co|twitter|x\.com|linkedin|lnkd|tiktok|reddit|youtube|pinterest|threads|bsky)/;
const PAID_MEDIUM = /^(cpc|ppc|paid|paidsocial|paid_social|paid-social|display|cpm|cpv|ads?)$/;
const SOCIAL_NETS = /^(meta|tiktok|linkedin|x|reddit|pinterest|snapchat)$/;
/** AI assistants, as referrer hosts (chatgpt.com, perplexity.ai…) or utm_source values (chatgpt.com, perplexity). */
const AI = /(^|\.)(chatgpt|openai|perplexity|claude|gemini|copilot|phind)(\.|$)|(^|\.)you\.com$/;

const net = (s: string) => {
  for (const [re, n] of NETWORKS) if (re.test(s)) return n;
  return 'other';
};

/**
 * Derive where a visit came from. Returns "source|ad_network|campaign", or "" when the
 * page view carries no arrival signal (internal navigation, reload).
 */
export function arrivalOf(url: URL, referrer: string): string {
  const q = url.searchParams;
  const med = (q.get('utm_medium') || '').toLowerCase();
  const src = (q.get('utm_source') || '').toLowerCase();
  const camp = (q.get('utm_campaign') || '').toLowerCase().slice(0, 64);
  let adn = 'none';
  let source = '';
  for (const [p, n, s] of CLICK_IDS) if (q.has(p)) { adn = n; source = s; }
  if (!source && PAID_MEDIUM.test(med)) {
    adn = net(src);
    source = SOCIAL_NETS.test(adn) || /social/.test(med) ? 'paid_social'
      : /google|bing|microsoft/.test(src) && !/display|cpm|cpv/.test(med) ? 'paid_search' : 'paid';
  }
  if (!source && q.has('fbclid')) source = 'social';
  if (!source && /e-?mail|newsletter/.test(med + src)) source = 'email';
  if (!source && AI.test(src)) source = 'ai';
  if (!source && (src || med)) source = med === 'social' ? 'social' : 'referral';
  let refHost = '';
  try { refHost = referrer ? new URL(referrer).hostname : ''; } catch { /* ignore */ }
  const internal = refHost && refHost === url.hostname;
  if (!source && refHost && !internal) {
    source = AI.test(refHost) ? 'ai' : SEARCH.test(refHost) ? 'organic' : SOCIAL.test(refHost) ? 'social' : 'referral';
  }
  if (!source) return '';
  return `${source}|${adn}|${camp}`;
}

export function deriveContext(i: ContextInput): Ctx {
  const ua = i.ua || '';
  const device = /iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)
    ? 'tablet'
    : /Mobi|iPhone|iPod|Android/i.test(ua) ? 'mobile' : 'desktop';
  let url: URL;
  try { url = new URL(i.url); } catch { url = new URL('http://x/'); }
  const fresh = arrivalOf(url, i.referrer || '');
  const [source, ad_network, campaign] = (fresh || i.arrival || 'direct|none|').split('|');
  const h = i.hour;
  const cc = (i.country || '').toUpperCase();
  return {
    device,
    source,
    ad_network,
    campaign: campaign || 'none',
    visit: i.returning ? 'returning' : 'new',
    time_of_day: h < 6 ? 'night' : h < 12 ? 'morning' : h < 18 ? 'afternoon' : 'evening',
    day_type: i.day === 0 || i.day === 6 ? 'weekend' : 'weekday',
    // "XX" is Cloudflare's unknown, "T1" Tor.
    country: /^[A-Z]{2}$/.test(cc) && cc !== 'XX' ? cc : 'none',
  };
}
