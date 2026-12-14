/** Local fixture only. Build runtime first. CHROME_CHANNEL=chrome uses installed Chrome. */
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { once } from 'node:events';
import { createEdge } from '../packages/edge/src/index.ts';
import { stamp } from '../packages/cli/src/html.ts';
import { compilePolicy } from '../packages/core/src/index.ts';

const runtime = readFileSync('packages/runtime/dist/sm.min.js', 'utf8');
const policy = compilePolicy(JSON.parse(readFileSync('examples/demo/switchman.config.json', 'utf8')));
policy.control = 1; // Same visible content on every trial.
for (let i = 1; i < 12; i++) {
  const page = structuredClone(policy.pages.home);
  page.routes = ['/landing/' + i];
  policy.pages['page' + i] = page;
}
for (const page of Object.values(policy.pages)) {
  page.slots.hero.by = ['device', 'source'];
  const alloc: Record<string, number[]> = page.slots.hero.alloc = {};
  for (const d of ['desktop', 'mobile', 'tablet']) for (const s of ['direct', 'organic', 'paid_search', 'referral']) {
    const p = 0.2 + Object.keys(alloc).length / 100 + Number(page.routes[0].split('/')[2] || 0) / 1000;
    alloc['device=' + d + '&source=' + s] = [p, 0.2, +(0.8 - p).toFixed(3)];
  }
}
const raw = JSON.stringify(policy);
const zip = (s: string) => gzipSync(s, { level: 9 });
const payload = zip(runtime + '\nSwitchman.init(' + raw + ',{"e":""' + (runtime.includes('.expires') ? ',"expires":' + (Date.now() + 120000) : '') + '});');
const fixture = stamp(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<script src="/bundle.js"></script></head><body>
${Object.entries(policy.pages.home.slots).map(([slot, s]) => `<section data-sm-slot="${slot}">
${s.variants.map((v, i) => `<div data-sm-variant="${v}" ${i ? 'hidden' : ''}><h1>Choose your next adventure</h1>
<img width="260" height="100" src="/${slot}/${v}.svg"></div>`).join('')}</section>`).join('')}</body></html>`);
const server = createServer((req, res) => {
  const url = req.url!;
  if (url === '/bundle.js') res.writeHead(200, { 'Content-Type': 'application/javascript', 'Content-Encoding': 'gzip' }).end(payload);
  else if (url.endsWith('.svg')) res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="260" height="100"><rect width="260" height="100" fill="teal"/></svg>');
  else if (url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(fixture);
  else res.writeHead(204).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
const median = (xs: number[]) => +xs.sort((a,b) => a-b)[Math.floor(xs.length/2)].toFixed(3);
const cold: number[] = [], warm: number[] = [];
const request = new Request(origin);
for (let i = 0; i < 110; i++) {
  const edge = createEdge({ site: 'demo', collector: origin, fetch: async () => new Response(raw) });
  for (const out of [cold, warm]) {
    const t = performance.now();
    if (!(await edge.decide(request))) throw new Error('edge failed');
    if (i >= 10) out.push(performance.now() - t);
  }
}
console.log({ runtime: zip(runtime).length, policy: [raw.length, zip(raw).length], payload: payload.length, coldMs: median(cold), warmMs: median(warm) });
try {
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL });
  console.log(browser.version());
  const trials: Record<string, number>[] = [];
  for (let i = 0; i < 10; i++) {
    const page = await browser.newPage({ isMobile: true, viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131 Mobile Safari/537.36' });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 50, downloadThroughput: 500000, uploadThroughput: 250000 });
    await page.addInitScript(() => {
      const w = window as any;
      w.__smAllowWebdriver = true;
      w.cls = 0;
      new PerformanceObserver(l => { for (const e of l.getEntries() as any[]) if (!e.hadRecentInput) w.cls += e.value; }).observe({type:'layout-shift', buffered:true});
      new PerformanceObserver(l => { w.lcp = l.getEntries().at(-1)?.startTime; }).observe({type:'largest-contentful-paint', buffered:true});
    });
    await page.goto(origin);
    await page.waitForTimeout(500);
    const result = await page.evaluate(() => {
      const w = window as any;
      if (!w.switchman?.control || !w.lcp) throw new Error('missing decision or LCP');
      return { fcp: performance.getEntriesByName('first-contentful-paint')[0].startTime, lcp: Number(w.lcp), cls: Number(w.cls),
        hidden: performance.getEntriesByType('resource').filter(r => r.name.endsWith('.svg') && !r.name.endsWith('default.svg')).length };
    });
    const { metrics } = await cdp.send('Performance.getMetrics');
    const taskMs = metrics.find(m => m.name === 'TaskDuration')!.value * 1000;
    trials.push({ ...result, taskMs });
    await page.close();
  }
  const measured = Object.fromEntries(Object.keys(trials[0]).map(k => [k, median(trials.map(t => t[k]))]));
  console.log(measured);
  await browser.close();
  // Generous absolute ceilings catch major regressions on shared CI hardware.
  if (process.argv.includes('--check') && (payload.length > 7 * 1024 || measured.hidden || measured.cls > 0.01 ||
      measured.fcp > 2000 || measured.lcp > 2500 || measured.taskMs > 1000 || median(cold) > 20 || median(warm) > 5))
    throw new Error('Delivery fixture exceeded its performance budget');
} finally { server.close(); }
