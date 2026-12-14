import { beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '../packages/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../packages/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { createApp, Store } from '../packages/server/src/index.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { decide, type Config, type Policy } from '../packages/core/src/index.ts';
import { variantsIn, versionsFor } from '../packages/cli/src/content.ts';
import { brief } from '../packages/cli/src/brief.ts';
import { client } from '../packages/cli/src/client.ts';
import { createMcpServer } from '../packages/cli/src/mcp.ts';

const HTML = `<html><body>
  <section data-sm-slot="hero" style="display:contents">
    <div data-sm-variant="a"><h1>Ship faster</h1><div class="sub"><p>Nested <b>markup</b></p></div></div>
    <div data-sm-variant="b" hidden data-nosnippet><h1>Never wait for an A/B test again</h1><img src="x.png" loading="lazy"></div>
  </section></body></html>`;

const config: Config = {
  site: 'acme', objective: { events: 'signup', window: '1h' },
  pages: { home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'], variant_info: { b: { description: 'Pain-led headline', hypothesis: 'A/B fatigue is real', tags: ['headline'] } } } } } },
};

describe('markup content', () => {
  it('extracts nested variant content and text', () => {
    const v = variantsIn(HTML);
    expect(v.map((x) => [x.slot, x.variant, x.text])).toEqual([['hero', 'a', 'Ship faster Nested markup'], ['hero', 'b', 'Never wait for an A/B test again']]);
    expect(v[0].html).toContain('<div class="sub"><p>Nested <b>markup</b></p></div>');
  });
  it('versions are stable, whitespace-insensitive, and change with content', () => {
    const v1 = versionsFor(config, variantsIn(HTML));
    expect(Object.keys(v1)).toEqual(['home.hero.a', 'home.hero.b']);
    expect(versionsFor(config, variantsIn(HTML.replace(/\n\s+/g, ' ')))).toEqual(v1);
    const v2 = versionsFor(config, variantsIn(HTML.replace('Ship faster', 'Ship much faster')));
    expect(v2['home.hero.a']).not.toBe(v1['home.hero.a']);
    expect(v2['home.hero.b']).toBe(v1['home.hero.b']);
  });
});

let t: number;
let app: ReturnType<typeof createApp>;
const H = { authorization: 'Bearer admin' };
beforeEach(async () => {
  t = Date.UTC(2026, 9, 1);
  const store = new Store(sqlite(':memory:'));
  await store.migrate();
  app = createApp({ store, adminKey: 'admin', runtimeJs: '', now: () => t });
  await app.request('/v1/sites/acme', { method: 'PUT', headers: H, body: JSON.stringify(config) });
  const P: Policy = await (await app.request('/v1/w/acme')).json();
  for (let i = 0; i < 400; i++) {
    const vid = 'v' + i, vis = 's' + i;
    const a = decide(P, 'home', {}, vid, vis).a['home.hero'];
    const ev: object[] = [{ t: 'x', page: 'home', slot: 'hero', v: a.v, h: a.h, ctx: {} }];
    if (a.v === 'b' ? i % 5 === 0 : i % 20 === 0) ev.push({ t: 'c', event: 'signup', id: 'c' + i });
    await app.request('/v1/e', { method: 'POST', body: JSON.stringify({ s: 'acme', vid, vis, ev }) });
  }
  t += 2 * 3600e3;
  await app.request('/v1/sites/acme/train', { method: 'POST', headers: H });
});

const api = (actor = 'cli') => client({ collector: 'http://x', adminKey: 'admin', site: 'acme', actor, fetch: ((u: string, i: RequestInit) => app.request(new URL(u).pathname, i)) as any });

describe('brief', () => {
  it('packs copy, results, learnings and rules for the agent', async () => {
    const a = api();
    await a.act({ action: 'retire', page: 'home', slot: 'hero', variant: 'b', note: 'test' });
    const md = brief({ config, page: 'home', slot: 'hero', report: await a.report(), learnings: await a.learnings(), content: variantsIn(HTML), recommendations: (await a.plan()).recommendations });
    expect(md).toContain('# Brief: home/hero');
    expect(md).toContain('Copy: "Never wait for an A/B test again"');
    expect(md).toMatch(/### b · (favored|learning|new)/);
    expect(md).toContain('LOST: home/hero:b / Pain-led headline (hypothesis: A/B fatigue is real)');
    expect(md).toContain('## Your task');
  });
});

describe('MCP server', () => {
  async function connect(allowAct: boolean) {
    const server = createMcpServer({ api: api('mcp'), config: () => config, content: () => variantsIn(HTML), allowAct });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  }
  it('exposes read tools; acting only when allowed', async () => {
    const ro = await connect(false);
    const names = (await ro.listTools()).tools.map((x) => x.name).sort();
    expect(names).toEqual(['switchman_brief', 'switchman_doctor', 'switchman_explain', 'switchman_history', 'switchman_learnings', 'switchman_opportunities', 'switchman_plan', 'switchman_results', 'switchman_simulate', 'switchman_status', 'switchman_verify']);
    const status = JSON.parse(((await ro.callTool({ name: 'switchman_status', arguments: {} })).content as any)[0].text);
    expect(status.pages.home.slots.hero.variants.map((v: any) => v.variant)).toEqual(['a', 'b']);
    const br = ((await ro.callTool({ name: 'switchman_brief', arguments: { page: 'home', slot: 'hero' } })).content as any)[0].text;
    expect(br).toContain('Ship faster');

    const rw = await connect(true);
    expect((await rw.listTools()).tools.some((x) => x.name === 'switchman_act')).toBe(true);
    const r = JSON.parse(((await rw.callTool({ name: 'switchman_act', arguments: { action: 'pause', page: 'home', slot: 'hero', variant: 'b' } })).content as any)[0].text);
    expect(r.reason).toBe('pause home.hero.b');
    const hist = JSON.parse(((await rw.callTool({ name: 'switchman_history', arguments: {} })).content as any)[0].text);
    expect(hist[0]).toMatchObject({ actor: 'mcp', reason: 'pause home.hero.b' });
  });
});

describe('CLI against a real collector process', () => {
  it('push --html, act, show, history, doctor', async () => {
    const port = 8800 + Math.floor(Math.random() * 100);
    const srv = spawn('npx', ['tsx', 'packages/server/src/node.ts'], { env: { ...process.env, PORT: String(port), SWITCHMAN_DB: ':memory:', SWITCHMAN_ADMIN_KEY: 'k' }, stdio: 'ignore' });
    try {
      for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://localhost:${port}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }
      const dir = mkdtempSync(join(tmpdir(), 'sm-cli-'));
      writeFileSync(join(dir, 'switchman.config.json'), JSON.stringify({ ...config, collector: `http://localhost:${port}` }));
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'public/index.html'), HTML);
      const run = (...a: string[]) => promisify(execFile)('npx', ['tsx', join(process.cwd(), 'packages/cli/src/index.ts'), ...a], { cwd: dir, env: { ...process.env, SWITCHMAN_ADMIN_KEY: 'k' } }).then((r) => r.stdout, (e) => e.stdout + e.stderr);
      expect(await run('push', '--html', 'public')).toMatch(/registered content versions: 2 changed/);
      const pol = await (await fetch(`http://localhost:${port}/v1/w/acme`)).json();
      expect(Object.keys(pol.pages.home.slots.hero.ver)).toEqual(['a', 'b']);
      expect(await run('act', 'pause', 'home/hero:b', '--note', 'copy review')).toMatch(/pause home.hero.b \(copy review\) → policy v\d+/);
      expect(await run('act', 'pause', 'home/hero:a')).toMatch(/default cannot be paused/);
      expect(await run('history')).toMatch(/cli\s+pause home.hero.b/);
      expect(await run('show')).toMatch(/drift:\n  home\/hero: "b" is paused live/);
      expect(await run('doctor')).toMatch(/error D03 no visits recorded/);
      const plan = JSON.parse(await run('plan', '--json'));
      expect(plan.recommendations.some((r: any) => r.type === 'challenge')).toBe(true);
    } finally {
      srv.kill();
    }
  }, 60_000);
});
