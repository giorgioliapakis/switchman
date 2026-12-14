// Local, deterministic storage comparison. No network or external account.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';
import { compilePolicy } from '../packages/core/src/index.ts';
import { d1 } from '../packages/server/src/d1.ts';
import { nodeTrainer } from '../packages/server/src/node-trainer.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { Store, type OutcomeRow } from '../packages/server/src/store.ts';
import { trainSite } from '../packages/server/src/training.ts';
import { trainingRows } from '../packages/server/src/training-rows.ts';
import { sourceFromConfig } from '../packages/server/src/sources/wire.ts';

const win = 3600000, now = Date.UTC(2026, 9, 1);
const from = now - 2 * 86400000;
const page = { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } };
const cfg = { site: 'test', objective: { events: 'signup', window: '1h' }, pages: { home: page, cart: page }, outcomes: ['paid', 'cancel'] };
const pages = Object.keys(cfg.pages), events = ['signup', ...cfg.outcomes];

async function seed(store: Store, n: number) {
  await store.migrate();
  await store.putSite({ site: 'test', config: JSON.stringify(cfg), policy: JSON.stringify(compilePolicy(cfg)), secret: 'test' });
  for (let start = 0; start < n; start += 100) {
    const xs = Array.from({ length: 100 }, (_, j) => {
      const i = start + j;
      return { vid: 'v' + i, visit: '1', page: pages[i % 2], slot: 'hero', variant: i % 4 < 2 ? 'a' : 'b',
        how: 'F', ctx: '{}', ts: from + i * 100, pv: 1 };
    });
    await store.addExposures('test', xs);
    await store.addConversions('test', xs.filter((_, i) => i % 5 === 0).map(({ vid, ts }, i) =>
      ({ id: vid, vid, event: events[i % 3], ts: ts + 1000, src: 'server', value: 10 })));
  }
}

// Original attribution query with one objective per page.
async function original(store: Store, page: string, event: string) {
  return store.sql.all<OutcomeRow>(
    `SELECT e.vid,e.visit,e.page,e.slot,e.variant,e.how,e.ctx,e.ts,e.ver,COUNT(c.id) AS conv,
       COALESCE(SUM(CASE WHEN c.src = 'server' THEN c.value ELSE NULL END),0) AS value
     FROM exposures e LEFT JOIN conversions c
       ON c.site=e.site AND c.ts >= e.ts - 60000 AND c.ts <= e.ts + ? AND c.event IN (?)
       AND (c.vid=e.vid OR (c.account IS NOT NULL AND c.account IN
         (SELECT i.account FROM identities i WHERE i.site=e.site AND i.vid=e.vid)))
     WHERE e.site=? AND e.ts>=? AND e.ts<=? AND e.page IN (?)
     GROUP BY e.site,e.vid,e.visit,e.page,e.slot`, [win,event,'test',from,now-win,page]);
}

async function measure(task: () => Promise<unknown>, runs = 3) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await task();
    samples.push(performance.now() - start);
  }
  return +samples.sort((a, b) => a - b)[Math.floor(runs / 2)].toFixed(2);
}

async function benchmark(store: Store, n: number) {
  await seed(store, n);
  const read = async (kind: 'old' | 'indexed' | 'cold' | 'warm') => {
    const batch = trainingRows(kind === 'cold' ? new Store(store.sql) : store, cfg, 'test', from, now, cfg.outcomes);
    const values: string[] = [];
    for (const page of pages) for (const event of events) {
      const rows = kind === 'old' ? await original(store, page, event) :
        kind === 'indexed' ? await store.outcomes('test', from, now-win, [event], win, true, [page]) : await batch(page, [event]);
      values.push(...rows.map((r) => [page, event, r.vid, r.conv, r.value].join(',')));
    }
    return values;
  };
  const expected = (await read('old')).sort();
  for (const kind of ['indexed','cold','warm'] as const) assert.deepEqual((await read(kind)).sort(), expected);
  return { exposures: n, originalMs: await measure(() => read('old')), indexedMs: await measure(() => read('indexed')),
    batchedMs: await measure(() => read('cold')), warmMs: await measure(() => read('warm')) };
}

async function responsiveness(fn: () => Promise<unknown>) {
  const start = performance.now();
  let last = start, worst = 0;
  const tick = () => {
    const at = performance.now();
    worst = Math.max(worst, at - last);
    last = at;
  };
  const timer = setInterval(tick, 1);
  try { await fn(); tick(); } finally { clearInterval(timer); }
  return { totalMs: +(last - start).toFixed(2), maxTickGapMs: +worst.toFixed(2) };
}

const dir = mkdtempSync(join(tmpdir(), 'switchman-bench-'));
const path = join(dir, 'db');
const store = new Store(sqlite(path));
const trainer = nodeTrainer(path);
const mf = new Miniflare({ modules: true, compatibilityDate: '2026-08-01', script: 'export default {}', d1Databases: ['DB'] });
try {
  console.log('SQLite', await benchmark(store, 5000));
  console.log('Local D1', await benchmark(new Store(d1(await mf.getD1Database('DB'))), 2000));
  await seed(store, 30000);
  await trainer.train('test', now);
  console.log('Inline', await responsiveness(() => trainSite(new Store(store.sql), 'test', now)));
  const fresh = nodeTrainer(path);
  try {
    console.log('Worker cold', await responsiveness(() => fresh.train('test', now)));
    console.log('Worker warm', await responsiveness(() => fresh.train('test', now)));
  } finally { await fresh.close(); }
  let count = 0;
  const src = sourceFromConfig('test', { ...cfg, source: { type: 'posthog', host: 'https://example.invalid', project_id: 1 } },
    { SWITCHMAN_POSTHOG_API_KEY: 'mock' }, async () => {
      count++;
      return Response.json({ columns: ['vid','visit','page','slot','variant','how','control','device','country','conv','value'], results: [] });
    })!;
  for (const page of pages) for (const event of events) await src.outcomes('test', from, now-win, [event], win, true, [page]);
  const before = count;
  count = 0;
  const read = trainingRows(src, cfg, 'test', from, now, cfg.outcomes);
  for (const page of pages) for (const event of events) await read(page, [event]);
  assert.equal(count * 2, before);
  console.log('Mock PostHog requests', { before, after: count });
} finally {
  await trainer.close();
  await mf.dispose();
  rmSync(dir, { recursive: true });
}
