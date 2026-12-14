import { expect, it, vi } from 'vitest';
import { compilePolicy } from '../packages/core/src/index.ts';
import { createEdge } from '../packages/edge/src/index.ts';
import { stamp } from '../packages/cli/src/html.ts';

const policy = compilePolicy({ site: 'demo', objective: { events: 'signup' }, pages: {
  home: { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } },
} });
const options = { site: policy.site, collector: 'https://example.test' };
const req = new Request('https://example.test/');

it('expires edge policies even during outages and honors kill on the first refresh', async () => {
  const load = vi.fn().mockResolvedValueOnce(policy).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...policy, off: true }).mockResolvedValueOnce({ ...policy, site: 'other' });
  const edge = createEdge({ ...options, ttl: 0, policy: load });
  expect(await edge.decide(req)).toBeTruthy();
  expect(await edge.decide(req)).toBeNull();
  expect(await edge.decide(req)).toBeNull();
  expect(await edge.decide(req)).toBeNull();
});

it('shares a cold request, aborts on timeout and recovers without a restart', async () => {
  let signal: AbortSignal | null | undefined;
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce((_, init) => {
    signal = init?.signal;
    return new Promise(() => {});
  }).mockImplementation(async () => Response.json(policy));
  const edge = createEdge({ ...options, timeoutMs: 10, fetch: fetcher });
  expect(await Promise.all([edge.decide(req), edge.decide(req)])).toEqual([null, null]);
  expect(signal?.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(await edge.decide(req)).toBeTruthy();
  expect(await edge.decide(req)).toBeTruthy();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('adds lazy loading only inside hidden variants, preserving explicit priorities and raw text', () => {
  const script = '<script>const x = \'<img src="no">\'</script>';
  const input = '<div data-sm-variant="b" hidden><div><img src="a" /></div>' + script +
    '<img loading="eager" src="b"></div><img src="outside">';
  const out = stamp(input);
  expect(out).toBe(input.replace('hidden>', 'hidden data-nosnippet>').replace('src="a"', 'src="a" loading="lazy"'));
  expect(stamp(out)).toBe(out);
  const list = '<ul><li data-sm-variant="b" hidden><img src="b.png"><li><img src="default.png"></ul>';
  expect(stamp(list)).toContain('<li><img src="default.png">');
});
