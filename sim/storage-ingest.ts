// Compare original SQLite inserts against the complete schema, including revision triggers.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SCHEMA, Store } from '../packages/server/src/store.ts';
import { sqlite } from '../packages/server/src/sqlite.ts';

const rows = Array.from({ length: 5000 }, (_, i) => ({
  vid: 'v' + i, visit: '1', page: 'home', slot: 'hero', variant: 'a', how: 'B', ctx: '{}', ts: i, pv: 1,
}));
async function sample(original: boolean, batch: number) {
  const db = new DatabaseSync(':memory:');
  const store = new Store(original ? {
    async all(q, params = []) { return db.prepare(q).all(...(params as never[])) as never; },
    async run(q, params = []) { db.prepare(q).run(...(params as never[])); },
    async batch(items) {
      db.exec('BEGIN');
      try { for (const i of items) db.prepare(i.q).run(...(i.params as never[])); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  } : sqlite());
  if (original) {
    for (const q of SCHEMA) if (!q.includes('outcome_revisions')) db.exec(q);
  } else await store.migrate();
  const start = performance.now();
  for (let i = 0; i < rows.length; i += batch) {
    const chunk = rows.slice(i, i + batch);
    await store.addExposures('s', chunk);
  }
  const elapsed = performance.now() - start;
  assert.equal((await store.counts('s')).exposures, rows.length);
  db.close();
  return elapsed;
}

for (const batch of [1, 50]) {
  const median = async (original: boolean) => {
    const values = [];
    for (let i = 0; i < 5; i++) values.push(await sample(original, batch));
    return +values.sort((a,b) => a-b)[2].toFixed(2);
  };
  console.log({ batch, originalMs: await median(true), currentMs: await median(false) });
}
