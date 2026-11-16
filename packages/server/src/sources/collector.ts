import type { Store } from '../store.ts';
import type { OutcomeQuery, OutcomeRow, OutcomeSource } from './types.ts';

/** The default source: Switchman's own collector tables (SQLite or D1). */
export function collectorSource(store: Store): OutcomeSource {
  return {
    name: 'collector',
    async outcomes(q: OutcomeQuery): Promise<OutcomeRow[]> {
      const rows = await store.outcomes(q.site, q.from, q.until, q.events, q.windowMs, q.serverValueOnly);
      // D1 / SQLite can hand back numbers as strings or bigints in some drivers; normalise.
      return rows.map((r) => ({ ...r, conv: Number(r.conv) || 0, value: Number(r.value) || 0 }));
    },
  };
}
