import { describe, expect, it } from 'vitest';
import { Client } from '../packages/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../packages/cli/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';
import { compilePolicy, opportunities, trafficPlan } from '../packages/core/src/index.ts';
import { client } from '../packages/cli/src/client.ts';
import { createMcpServer } from '../packages/cli/src/mcp.ts';
import { starter } from '../packages/cli/src/setup.ts';
import { explain, simulate } from '../packages/cli/src/analysis.ts';

const config = starter('example', 'http://localhost:8787');
const policy = compilePolicy(config);
const data = (n: number) => ({
  lookbackDays: 11, pages: { home: { slots: { hero: { arms: [
    { n, conv: n / 10, outcomes: { checkout: { n, conv: n / 4 } } },
    { n, conv: n / 10, outcomes: { checkout: { n, conv: n / 2 } } },
  ] } } } },
});

describe('agent planning', () => {
  it('pools mature routed traffic and secondary events without double counting control', () => {
    const [row] = opportunities(data(5000));
    expect(row).toMatchObject({ n: 10000, conv: 1000, rate: 0.1, missed: 9000,
      outcomes: [{ event: 'checkout', n: 10000, conv: 3750 }], traffic: { daily: 1000 } });
    expect(row.traffic.daysForTwo).toBe(8);
    expect(row.traffic.detectable).toBeCloseTo(0.103, 2);
    expect(row.traffic.maxVariants).toBe(4);
  });

  it('identifies the largest measured funnel loss while preserving event order', () => {
    const { home } = data(5000).pages;
    const steps = [{ event: 'start', n: 8000, lost: 2000 }, { event: 'finish', n: 1000, lost: 7000 }];
    const [row] = opportunities({ pages: { home: { ...home, funnel: { started: 10000, steps } } } });
    expect(row.largestDrop).toEqual(steps[1]);
    expect(row.funnel?.steps[0].event).toBe('start');
  });

  it('does not forecast an experiment at zero volume or a boundary rate', () => {
    for (const rate of [0, null, 1]) expect(trafficPlan(1000, rate)).toMatchObject({ maxVariants: 0, daysForTwo: null, detectable: null });
    expect(trafficPlan(20, 0.1)).toMatchObject({ maxVariants: 0 });
    expect(trafficPlan(1000, 0.1, { days: 8 })).toMatchObject({ maxVariants: 2 });
    expect(trafficPlan(1000, 0.1, { days: 7 })).toMatchObject({ maxVariants: 0 });
    expect(() => trafficPlan(1000, 0.1, { effect: -1 })).toThrow();
    expect(() => trafficPlan(1000, 0.1, { days: 0 })).toThrow();
  });

  it('respects pins, the kill switch and stopped variants', () => {
    const p = { ...policy, control: 0 };
    const pinned = () => explain(p, 'home', 'v', 'visit', {}, 'home.hero.challenger.F').slots[0];
    expect(pinned()).toMatchObject({ pinned: true, how: 'F', variant: 'challenger' });
    expect(explain({ ...p, off: true }, 'home', 'v', 'visit').slots[0].variant).toBe('default');
    const paused = compilePolicy(config, undefined, { paused: { 'home.hero': ['challenger'] } });
    const s = simulate(paused, data(0), 'home', 'hero', {}, {});
    expect(s.allocation.every((a) => a.variant === 'default')).toBe(true);
    expect(s.allocation.reduce((sum, a) => sum + a.n, 0)).toBe(10000);
  });

  it.each([0, 5000])('serves the same evidence over read-only MCP with %i visits per arm', async (n) => {
    const api = client({ site: config.site, collector: config.collector!, adminKey: 'test',
      fetch: async (path, init) => {
        expect(init?.method ?? 'GET').toBe('GET');
        if (String(path).endsWith('/report')) return Response.json(data(n));
        expect(init?.headers).toBeUndefined();
        return Response.json(policy);
      } });
    const server = createMcpServer({ api, config: () => config, content: () => [], allowAct: false });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(a), c.connect(b)]);
    try {
      const tool = async (name: string, args: Record<string, unknown>) => {
        const r = await c.callTool({ name: 'switchman_' + name, arguments: args });
        expect(r.isError).toBeFalsy();
        return JSON.parse((r.content as any)[0].text);
      };
      expect(await tool('opportunities', {})).toEqual(opportunities(data(n)));
      expect((await tool('simulate', { page: 'home', slot: 'hero' })).traffic.maxVariants).toBe(n ? 4 : 0);
      expect(await tool('explain', { page: 'home', vid: 'v', visit: 'x' })).toEqual(explain(policy, 'home', 'v', 'x'));
    } finally { await c.close(); }
  });
});

it('runs CLI setup, planning and explanatory output against a local collector', async () => {
  const { execFile } = await import('node:child_process');
  const { mkdtempSync, rmSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createServer } = await import('node:http');
  const { promisify } = await import('node:util');
  const cwd = mkdtempSync(join(tmpdir(), 'switchman-interfaces-'));
  let registered = false;
  let n = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/v1/w/')) return res.end(JSON.stringify(policy));
    if (req.headers.authorization !== 'Bearer test-secret') { res.writeHead(401); return res.end('{}'); }
    if (req.method === 'PUT') { registered = true; return res.end('{"version":1}'); }
    if (!registered) { res.writeHead(404); return res.end('{"error":"unknown site"}'); }
    res.end(JSON.stringify(data(n)));
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as import('node:net').AddressInfo;
    const run = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        '--import', import.meta.resolve('tsx'), join(process.cwd(), 'packages/cli/src/index.ts'), ...args, '--json',
      ], { cwd, env: { ...process.env, SWITCHMAN_ADMIN_KEY: 'test-secret', SWITCHMAN_COLLECTOR: '' } });
      return JSON.parse(stdout);
    };
    expect(await run('setup', 'example', '--collector', 'http://127.0.0.1:' + port)).toMatchObject({ local: false, version: 1 });
    expect(readFileSync(join(cwd, 'switchman.config.json'), 'utf8')).not.toContain('test-secret');
    expect((await run('opportunities'))[0].rate).toBeNull();
    n = 5000;
    expect((await run('simulate', 'home/hero')).traffic.daysForTwo).toBe(8);
    expect((await run('explain', 'home', '--vid', 'v', '--visit', 'x')).slots[0].slot).toBe('hero');
  } finally {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
