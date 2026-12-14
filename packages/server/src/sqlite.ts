import { DatabaseSync } from 'node:sqlite';
import type { Sql } from './store.ts';

export function sqlite(path = ':memory:'): Sql {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  // Keep hot beacon statements across transactions, including single-event requests.
  const statements = new Map<string, ReturnType<typeof db.prepare>>();
  function prepare(q: string) {
    const hit = statements.get(q);
    if (hit) return hit;
    const statement = db.prepare(q);
    if (statements.size >= 64) statements.delete(statements.keys().next().value!);
    statements.set(q, statement);
    return statement;
  }
  return {
    async all(q, p = []) { return prepare(q).all(...(p as never[])) as never; },
    async run(q, p = []) { prepare(q).run(...(p as never[])); },
    async batch(items) {
      db.exec('BEGIN');
      try { for (const i of items) prepare(i.q).run(...(i.params as never[])); db.exec('COMMIT'); }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
