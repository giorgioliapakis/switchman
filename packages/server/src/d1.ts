import type { Sql } from './store.ts';

/** Cloudflare D1 binding -> Sql. */
export function d1(db: any): Sql {
  return {
    async all(q, p = []) { return (await db.prepare(q).bind(...p).all()).results; },
    async run(q, p = []) { await db.prepare(q).bind(...p).run(); },
    async batch(items) { if (items.length) await db.batch(items.map((i) => db.prepare(i.q).bind(...i.params))); },
  };
}
