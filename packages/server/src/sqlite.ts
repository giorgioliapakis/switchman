import { DatabaseSync } from 'node:sqlite';
import type { Sql } from './store.ts';

export function sqlite(path = ':memory:'): Sql {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  return {
    async all(q, p = []) { return db.prepare(q).all(...(p as never[])) as never; },
    async run(q, p = []) { db.prepare(q).run(...(p as never[])); },
    async batch(items) {
      db.exec('BEGIN');
      try { for (const i of items) db.prepare(i.q).run(...(i.params as never[])); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
