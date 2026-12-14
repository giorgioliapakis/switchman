import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

describe('collector on Cloudflare Workers + D1 (real workerd)', () => {
  it('push → beacon → train → report works on D1', async () => {
    const out = await build({
      entryPoints: ['packages/server/src/worker.ts'], bundle: true, format: 'esm', write: false,
      platform: 'neutral', mainFields: ['module', 'main'], conditions: ['workerd', 'worker', 'import'], loader: { '.js': 'js', '.min.js': 'text' },
    });
    const mf = new Miniflare({
      modules: true, script: out.outputFiles[0].text, compatibilityDate: '2026-08-01',
      d1Databases: ['DB'], bindings: { SWITCHMAN_ADMIN_KEY: 'k' },
    });
    try {
      const H = { authorization: 'Bearer k' };
      const config = { site: 'cf', objective: { events: 'signup', window: '30m' }, pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } } } };
      const put = await mf.dispatchFetch('http://x/v1/sites/cf', { method: 'PUT', headers: H, body: JSON.stringify(config) });
      expect(put.status).toBe(200);
      const js = await (await mf.dispatchFetch('http://x/v1/s/cf.js')).text();
      expect(js).toContain('Switchman.init({"site":"cf"');
      expect(js.startsWith(readFileSync('packages/runtime/dist/sm.min.js', 'utf8'))).toBe(true);
      const b = await mf.dispatchFetch('http://x/v1/e', {
        method: 'POST', body: JSON.stringify({ s: 'cf', vid: 'v', vis: 's', ev: [{ t: 'x', page: 'home', slot: 'hero', v: 'b', h: 'B', ctx: { device: 'mobile' } }, { t: 'c', event: 'signup' }] }),
      });
      expect(b.status).toBe(204);
      const rep = await (await mf.dispatchFetch('http://x/v1/sites/cf/report', { headers: H })).json() as any;
      expect(rep.totals).toEqual({ exposures: 1, conversions: 1 });
      expect((await mf.dispatchFetch('http://x/v1/sites/cf/train', { method: 'POST', headers: H })).status).toBe(200);
    } finally {
      await mf.dispose();
    }
  });
});
