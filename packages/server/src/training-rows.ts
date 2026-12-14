import { pageEvents, pageObjective, parseWindow, type Config } from '@switchman/core';
import { Store, type OutcomeRow } from './store.ts';
import type { OutcomeSource } from './training.ts';

const DAY = 864e5;
const MAX_ROWS = 50_000;
type Match = OutcomeRow & { event?: string | null };
type Slice = { from: number; until: number; revisions: Map<number, number>; rows: Match[] };
const caches = new WeakMap<Store, Map<string, Slice>>();

/** Reuse the unchanged prefix across runs, rereading the suffix from the earliest affected window. */
async function closedRows(store: Store, site: string, from: number, until: number, windowMs: number, pages: string[], events: string[]) {
  if (from > until) return [];
  const cache = caches.get(store) ?? new Map<string, Slice>();
  caches.set(store, cache);
  const key = JSON.stringify([site, windowMs, pages, events]);
  const prev = cache.get(key);
  // Read before attribution. Writes racing this read are caught on the next pass.
  const changes = await store.sql.all<{ day: number; revision: number }>(
    'SELECT day, revision FROM outcome_revisions WHERE site = ? AND (day = -1 OR day BETWEEN ? AND ?)',
    [site, Math.floor((from - 60000) / DAY), Math.floor((until + windowMs) / DAY)]);
  const revisions = new Map(changes.map(({ day, revision }) => [day, revision]));
  let start = from;
  if (prev && prev.from <= from && prev.until <= until && prev.revisions.get(-1) === revisions.get(-1)) {
    start = Math.max(from, prev.until + 1);
    for (const [day, revision] of revisions) {
      if (day !== -1 && prev.revisions.get(day) !== revision) start = Math.max(from, Math.min(start, day * DAY - windowMs));
    }
  }
  const prefix = prev && start > from ? prev.rows.filter((r) => r.ts >= from && r.ts < start) : [];
  const tail = start <= until ? await store.attribute(site, start, until, events, windowMs, true, pages, true) : [];
  const rows = prefix.length ? prefix.concat(tail) : tail;
  cache.delete(key);
  if (rows.length <= MAX_ROWS) {
    let size = rows.length;
    for (const entry of cache.values()) size += entry.rows.length;
    while (size > MAX_ROWS || cache.size >= 64) {
      const oldest = cache.entries().next().value!;
      size -= oldest[1].rows.length;
      cache.delete(oldest[0]);
    }
    cache.set(key, { from, until, revisions, rows });
  }
  return rows;
}

const canonical = (events: string[]) => [...new Set(events)].sort();

/** A collector scan per window. Other sources get one call per distinct objective and window per run. */
export function trainingRows(source: OutcomeSource, config: Config, site: string, from: number, now: number, secondary: string[]) {
  const groups = new Map<number, string[]>();
  for (const page of Object.keys(config.pages)) {
    const win = parseWindow(pageObjective(config, page).window);
    if (!groups.has(win)) groups.set(win, []);
    groups.get(win)!.push(page);
  }
  const batches = new Map<string, Promise<Map<string, Match[]>>>();
  return async (page: string, events: string[]): Promise<OutcomeRow[]> => {
    const win = parseWindow(pageObjective(config, page).window);
    const pages = groups.get(win)!;
    const collector = source instanceof Store;
    const key = JSON.stringify([win, collector ? null : canonical(events)]);
    if (!batches.has(key)) {
      const load = collector
        ? closedRows(source, site, from, now - win, win, pages, canonical([...pages.flatMap((p) => pageEvents(config, p)), ...secondary]))
        : source.outcomes(site, from, now - win, canonical(events), win, true, pages);
      batches.set(key, load.then((rows) => {
        const grouped = new Map<string, Match[]>();
        for (const row of rows) {
          if (!grouped.has(row.page)) grouped.set(row.page, []);
          grouped.get(row.page)!.push(row);
        }
        return grouped;
      }));
    }
    const rows = (await batches.get(key)!).get(page) ?? [];
    if (!collector) return rows;
    // Each exposure produces adjacent matches by event (or one null for no conversions).
    const wanted = new Set(events);
    const out: OutcomeRow[] = [];
    let last: OutcomeRow | undefined;
    for (const r of rows) {
      if (!last || r.vid !== last.vid || r.visit !== last.visit || r.slot !== last.slot) {
        const { vid, visit, page, slot, variant, how, ctx, ts, ver } = r;
        last = { vid, visit, page, slot, variant, how, ctx, ts, ver, conv: 0, value: 0 };
        out.push(last);
      }
      if (r.event != null && wanted.has(r.event)) {
        last.conv += r.conv;
        last.value += r.value;
      }
    }
    return out;
  };
}
