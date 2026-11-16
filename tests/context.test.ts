import { describe, expect, it } from 'vitest';
import { arrivalOf, deriveContext, resolveDims } from '../packages/core/src/index.ts';

const base = { ua: '', url: 'https://a.com/', hour: 0, day: 0, returning: false };

describe('context', () => {
  it('classifies devices', () => {
    const d = (ua: string) => deriveContext({ ...base, ua }).device;
    expect(d('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148')).toBe('mobile');
    expect(d('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari')).toBe('mobile');
    expect(d('Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)')).toBe('tablet');
    expect(d('Mozilla/5.0 (Linux; Android 13; SM-X700) Safari')).toBe('tablet');
    expect(d('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('desktop');
  });

  it('attributes arrivals', () => {
    const a = (u: string, ref = '') => arrivalOf(new URL(u), ref);
    expect(a('https://a.com/?fbclid=1')).toBe('social|none|');
    expect(a('https://a.com/?utm_medium=email')).toBe('email|none|');
    expect(a('https://a.com/', 'https://www.google.com/')).toBe('organic|none|');
    expect(a('https://a.com/', 'https://news.ycombinator.com/')).toBe('referral|none|');
    expect(a('https://a.com/', 'https://t.co/abc')).toBe('social|none|');
    expect(a('https://a.com/x', 'https://a.com/')).toBe(''); // internal: keep the visit's arrival
    expect(a('https://a.com/')).toBe('');
  });

  it('splits paid traffic into search, social and other', () => {
    const a = (u: string) => arrivalOf(new URL(u), '');
    // Click ids
    expect(a('https://a.com/?gclid=1&utm_campaign=Spring')).toBe('paid_search|google|spring');
    expect(a('https://a.com/?gbraid=1')).toBe('paid_search|google|');
    expect(a('https://a.com/?wbraid=1')).toBe('paid_search|google|');
    expect(a('https://a.com/?msclkid=1')).toBe('paid_search|microsoft|');
    expect(a('https://a.com/?ttclid=1')).toBe('paid_social|tiktok|');
    expect(a('https://a.com/?li_fat_id=1')).toBe('paid_social|linkedin|');
    // Paid utm_medium
    expect(a('https://a.com/?utm_source=google&utm_medium=cpc')).toBe('paid_search|google|');
    expect(a('https://a.com/?utm_source=bing&utm_medium=ppc')).toBe('paid_search|microsoft|');
    expect(a('https://a.com/?utm_source=microsoft&utm_medium=paid')).toBe('paid_search|microsoft|');
    expect(a('https://a.com/?utm_source=facebook&utm_medium=paid_social')).toBe('paid_social|meta|');
    expect(a('https://a.com/?utm_source=instagram&utm_medium=cpc')).toBe('paid_social|meta|');
    expect(a('https://a.com/?utm_source=tiktok&utm_medium=paid')).toBe('paid_social|tiktok|');
    expect(a('https://a.com/?utm_source=linkedin&utm_medium=cpc')).toBe('paid_social|linkedin|');
    expect(a('https://a.com/?utm_source=x&utm_medium=cpc')).toBe('paid_social|x|');
    expect(a('https://a.com/?utm_source=twitter&utm_medium=paid')).toBe('paid_social|x|');
    expect(a('https://a.com/?utm_source=reddit&utm_medium=cpc')).toBe('paid_social|reddit|');
    expect(a('https://a.com/?utm_source=pinterest&utm_medium=cpm')).toBe('paid_social|pinterest|');
    expect(a('https://a.com/?utm_source=snapchat&utm_medium=paid')).toBe('paid_social|snapchat|');
    expect(a('https://a.com/?utm_source=newsletter-partner&utm_medium=paid_social')).toBe('paid_social|other|');
    // Other paid: display on Google, unknown networks
    expect(a('https://a.com/?utm_source=google&utm_medium=display')).toBe('paid|google|');
    expect(a('https://a.com/?utm_source=taboola&utm_medium=cpc')).toBe('paid|other|');
  });

  it('recognises AI assistants by referrer and utm_source', () => {
    const a = (u: string, ref = '') => arrivalOf(new URL(u), ref);
    for (const host of ['chatgpt.com', 'chat.openai.com', 'www.perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com', 'you.com', 'www.phind.com']) {
      expect(a('https://a.com/', `https://${host}/`), host).toBe('ai|none|');
    }
    expect(a('https://a.com/?utm_source=chatgpt.com')).toBe('ai|none|');
    expect(a('https://a.com/?utm_source=perplexity')).toBe('ai|none|');
    // Not AI: ordinary Google search, youtube.com
    expect(a('https://a.com/', 'https://www.google.com/search')).toBe('organic|none|');
    expect(a('https://a.com/', 'https://youtube.com/')).toBe('social|none|');
    // Paid wins over an AI-looking source.
    expect(a('https://a.com/?utm_source=chatgpt.com&utm_medium=cpc')).toBe('paid|other|');
  });

  it('keeps the arrival source across internal pages', () => {
    const c = deriveContext({ ...base, url: 'https://a.com/pricing', referrer: 'https://a.com/', hour: 20, day: 6, returning: true, arrival: 'paid_search|google|spring' });
    expect(c).toMatchObject({ source: 'paid_search', ad_network: 'google', campaign: 'spring', visit: 'returning', time_of_day: 'evening', day_type: 'weekend' });
  });

  it('carries the country when known', () => {
    expect(deriveContext(base).country).toBe('none');
    expect(deriveContext({ ...base, country: 'au' }).country).toBe('AU');
    expect(deriveContext({ ...base, country: 'XX' }).country).toBe('none');
    expect(deriveContext({ ...base, country: 'T1' }).country).toBe('none');
    expect(deriveContext({ ...base, country: 'USA' }).country).toBe('none');
  });
});

describe('custom dimensions', () => {
  const defs = {
    plan: { from: 'query:plan', levels: ['Pro', 'free'] },
    seg: { from: 'cookie:seg' },
    tier: { from: 'global:app.tier', levels: ['gold'] },
    lang: { from: 'header:accept-language' },
    ind: { from: 'meta:industry', levels: ['saas'] },
  };

  it('maps values to levels case-insensitively, else other, missing → none', () => {
    const q: Record<string, string> = { plan: 'PRO' };
    const out = resolveDims(defs, {
      query: (n) => q[n], cookie: () => '  Enterprise ', global: () => 'silver', meta: () => 'SaaS',
    });
    expect(out).toEqual({ plan: 'Pro', seg: 'enterprise', tier: 'other', lang: 'none', ind: 'saas' });
    expect(resolveDims(defs, { query: () => 'gold' }).plan).toBe('other');
    expect(resolveDims(defs, { query: () => '' }).plan).toBe('none');
  });

  it('treats missing readers and failing readers as none', () => {
    const out = resolveDims(defs, { header: () => { throw new Error('boom'); } });
    expect(Object.values(out)).toEqual(['none', 'none', 'none', 'none', 'none']);
    expect(resolveDims(undefined, {})).toEqual({});
  });

  it('stringifies non-string values and caps length', () => {
    expect(resolveDims({ n: { from: 'global:x' } }, { global: () => 42 })).toEqual({ n: '42' });
    expect(resolveDims({ n: { from: 'global:x' } }, { global: () => 'a'.repeat(100) }).n).toHaveLength(64);
  });
});
