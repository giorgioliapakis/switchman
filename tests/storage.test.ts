import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare } from 'miniflare';
import { expect, it, vi } from 'vitest';
import { compilePolicy } from '../packages/core/src/index.ts';
import { Store } from '../packages/server/src/store.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';
import { d1 } from '../packages/server/src/d1.ts';
import { trainingRows } from '../packages/server/src/training-rows.ts';
import { nodeTrainer } from '../packages/server/src/node-trainer.ts';
import { sourceFromConfig } from '../packages/server/src/sources/wire.ts';

const day = 86400000;
const win = 3600000;
const now = 100 * day;
const ts = now - 4 * day;
const x = { vid: 'v', visit: '1', page: 'home', slot: 'hero', variant: 'b', how: 'B', ts, ctx: '{}', pv: 1 };
const c = { id: '1', vid: 'v', event: 'signup', ts, src: 'server' as const, account: 'a', value: 5 };
const page = { routes: ['/'], slots: { hero: { variants: ['a', 'b'] } } };
const cfg = { site: 's', objective: { events: 'signup', window: '1h' }, pages: { home: page, about: page } };
const row = { site: 's', config: JSON.stringify(cfg), policy: JSON.stringify(compilePolicy(cfg)), secret: 'k' };

for (const driver of ['SQLite', 'D1']) {
  it(`${driver} attributes unique matches and invalidates across writes`, async () => {
    const mf = driver === 'D1' ? new Miniflare({ modules: true, compatibilityDate: '2026-08-01', script: 'export default {}', d1Databases: ['DB'] }) : null;
    try {
      const store = new Store(mf ? d1(await mf.getD1Database('DB')) : sqlite());
      await store.migrate();
      await store.migrate();
      await store.putSite(row);
      await store.addExposures('s', [x, { ...x, page: 'about' }, { ...x, ts: ts + 1, visit: '2' }]);
      await store.addConversions('s', [
        { ...c, ts: ts - 60000 }, { ...c, id: '2', vid: 'other', ts: ts + win },
        { ...c, id: '3', event: 'second', ts: ts - 60001 }, { ...c, id: '4', ts: ts + win + 1 },
        { ...c, id: '5', src: 'browser' }, { ...c, id: '6', event: 'second', value: 1 },
      ]);
      await store.addConversions('other', [{ ...c, id: '7' }]);
      await store.identify('other', 'v', 'a', ts);
      const scan = vi.spyOn(store, 'attribute');
      const run = (from = ts, at = now) => trainingRows(store, cfg, 's', from, at, ['second']);
      const first = run();
      expect((await first('home', ['signup']))[0]).toMatchObject({ conv: 2, value: 5 });
      expect((await first('about', ['second']))[0]).toMatchObject({ conv: 1, value: 1 });
      expect((await run()('home', ['signup']))[0].conv).toBe(2);
      expect(scan).toHaveBeenCalledTimes(1);
      const other = new Store(store.sql);
      await other.identify('s', 'v', 'a', now);
      expect((await run()('home', ['signup', 'second']))[0]).toMatchObject({ conv: 4, value: 11 });
      await other.addConversions('s', [{ ...c, id: '8' }]);
      expect((await run()('home', ['signup']))[0]).toMatchObject({ conv: 4, value: 15 });
      expect(await run(ts + 1, now + 1)('home', ['signup'])).toHaveLength(1);
      expect(await store.outcomes('s', ts, ts, ['signup'], win, false, ['home'])).toMatchObject([{ conv: 4, value: 20 }]);
      await store.commitTrained((await store.site('s'))!, 'changed', '{}', '{}', now);
      const prev = (await store.site('s'))!;
      await store.putState('s', '{"paused":{}}');
      await expect(store.commitTrained(prev, 'stale', '{}', '{}', now)).rejects.toThrow(/changed/);
    } finally { await mf?.dispose(); }
  });
}

it('keeps data for lookback plus slack and isolates retention by site', async () => {
  const store = new Store(sqlite());
  await store.migrate();
  await store.putSite(row);
  const cutoff = now - 30 * day;
  await store.addExposures('s', [{ ...x, ts: cutoff }, { ...x, visit: 'old', ts: cutoff - 1 }]);
  await store.addConversions('s', [{ ...c, ts: cutoff - 60000 }, { ...c, id: 'old', ts: cutoff - 60001 }]);
  await store.addConversions('other', [{ ...c, ts: 0 }]);
  await store.prune('s', 1, now);
  expect(await store.counts('s')).toEqual({ exposures: 1, conversions: 1 });
  expect((await store.counts('other')).conversions).toBe(1);
  await expect(store.prune('s', 0)).rejects.toThrow();
});

it('reuses PostHog chunks within one run and reloads on the next', async () => {
  const fetch = vi.fn(async () => Response.json({
    columns: ['vid', 'visit', 'page', 'slot', 'variant', 'how', 'control', 'device', 'country', 'conv', 'value'],
    results: [['v','1','about','hero','a','H',false,'','',1,3]],
  }));
  const src = sourceFromConfig('s', { ...cfg, source: { type: 'posthog', host: 'https://test.invalid', project_id: 1 } },
    { SWITCHMAN_POSTHOG_API_KEY: 'mock' }, fetch)!;
  for (let i = 1; i <= 2; i++) {
    const read = trainingRows(src, cfg, 's', now - 2 * day, now, []);
    expect(await read('home', ['signup'])).toHaveLength(0);
    expect((await read('about', ['signup']))[0].how).toBe('H');
    expect(fetch).toHaveBeenCalledTimes(i * 2);
  }
});

it('serializes manual and periodic jobs on a second SQLite connection and recovers from bad jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'switchman-'));
  const path = join(dir, 'db');
  const trainer = nodeTrainer(path);
  try {
    const db = new Store(sqlite(path));
    await db.migrate();
    await db.putSite(row);
    await db.addExposures('s', [x]);
    await expect(trainer.train('missing', now)).rejects.toThrow(/unknown site/);
    const [result] = await Promise.all([trainer.train('s', now), trainer.scheduled(now + 1)]);
    expect(result.report.pages.home.slots.hero.arms[1].n).toBe(1);
    expect((await db.site('s'))?.trained_at).toBe(now + 1);
  } finally { await trainer.close(); rmSync(dir, { recursive: true }); }
});

it('invalidates corrections and separates windows, including newly closed exposures', async () => {
  const db = new Store(sqlite());
  await db.migrate();
  const config = { ...cfg, pages: { ...cfg.pages, about: { ...page, objective: { events: 'signup', window: '2h' } } } };
  await db.addExposures('s', [x, { ...x, page: 'about' }, { ...x, visit: 'new', ts: now - win + 1 }]);
  await db.addConversions('s', [{ ...c, ts: ts + win + 1 }]);
  const read = (at = now) => trainingRows(db, config, 's', ts, at, []);
  expect(await read()('home', ['signup'])).toMatchObject([{ conv: 0 }]);
  expect(await read()('about', ['signup'])).toMatchObject([{ value: 5 }]);
  await db.sql.run("UPDATE conversions SET value = 1 WHERE site = 's'");
  expect(await read()('about', ['signup'])).toMatchObject([{ value: 1 }]);
  expect(await read(now + 1)('home', ['signup'])).toHaveLength(2);
  await db.sql.run("DELETE FROM conversions WHERE site = 's'");
  expect(await read()('about', ['signup'])).toMatchObject([{ conv: 0 }]);
});
