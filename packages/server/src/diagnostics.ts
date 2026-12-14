import type { PagePolicy } from '@switchman/core';
import type { OutcomeRow, Store } from './store.ts';

interface Counts { n: number; conv: number }
const zero = () => ({ n: 0, conv: 0 });
const rate = (x: Counts) => x.conv / x.n;
function count(map: Map<string, Counts>, key: string, converted: boolean) {
  const x = map.get(key) ?? zero();
  x.n++;
  if (converted) x.conv++;
  map.set(key, x);
}

/** Descriptive comparisons on randomised traffic only. Require overlap within each traffic source.
 * Test pairwise interactions only for unrestricted binary fixed splits, with a bounded number of pairs.
 */
export function diagnostics(rows: OutcomeRow[], page: PagePolicy) {
  const bySource = new Map<string, Map<string, Map<string, Counts>>>();
  const pairs = Object.keys(page.slots).filter(k => {
    const s = page.slots[k];
    return s.fixed === 1 && !s.rules && !s.only && !s.off?.length && s.variants.length === 2;
  }).slice(0, 6);
  const visits = new Map<string, Map<string, OutcomeRow>>();
  for (const r of rows) {
    if (!['E','F','U'].includes(r.how)) continue;
    const s = page.slots[r.slot];
    if (!s || !s.variants.includes(r.variant) || s.ver?.[r.variant] && s.ver[r.variant] !== r.ver) continue;
    const source = JSON.parse(r.ctx).source ?? 'unknown';
    if (!bySource.has(r.slot)) bySource.set(r.slot, new Map());
    const sources = bySource.get(r.slot)!;
    if (!sources.has(source)) sources.set(source, new Map());
    count(sources.get(source)!, r.variant, !!r.conv);
    if (pairs.length > 1 && pairs.includes(r.slot) && r.how === 'F') {
      const id = JSON.stringify([r.vid, r.visit]);
      if (!visits.has(id)) visits.set(id, new Map());
      visits.get(id)!.set(r.slot, r);
    }
  }
  const adjusted = Object.entries(page.slots).flatMap(([slot, s]) => {
    const def = s.d || s.variants[0];
    return s.variants.filter(v => v !== def).flatMap(variant => {
      let n = 0, points = 0, sources = 0;
      for (const bucket of bySource.get(slot)?.values() ?? []) {
        const a = bucket.get(def), b = bucket.get(variant);
        if (!a || !b || Math.min(a.n,b.n) < 30) continue;
        n += a.n + b.n;
        points += (a.n + b.n) * (rate(b) - rate(a));
        sources++;
      }
      return n ? [{ slot, variant, sources, n, points: points / n }] : [];
    });
  });
  const interactions = [];
  for (const [i, a] of pairs.entries()) for (const b of pairs.slice(i + 1)) {
    const cells = new Map<string, Counts>();
    for (const slots of visits.values()) {
      const x = slots.get(a), y = slots.get(b);
      if (!x || !y || x.ts !== y.ts) continue;
      count(cells, x.variant + '.' + y.variant, !!x.conv);
    }
    const arms = page.slots[a].variants.flatMap(x => page.slots[b].variants.map(y => cells.get(x + '.' + y) ?? zero()));
    if (arms.some(x => x.n < 100)) continue;
    const [aa, ab, ba, bb] = arms.map(rate);
    const points = bb - ba - ab + aa;
    const se = Math.sqrt(arms.reduce((acc,x) => acc + rate(x)*(1-rate(x))/x.n, 0));
    interactions.push({ slots:[a,b], arms, points, lo:points-1.96*se, hi:points+1.96*se });
  }
  return { adjusted, interactions };
}

/** Ordered funnel. Count a visit once, requiring each step after the previous step within the same window. */
export async function funnel(store: Store, site: string, page: string, events: string[], from: number, until: number, windowMs: number) {
  const stages = ['visits AS (SELECT vid,visit, MIN(ts) AS start, MIN(ts)-60000 AS at FROM exposures WHERE site=? AND page=? AND ts BETWEEN ? AND ? GROUP BY vid,visit)'];
  const params: (string|number)[] = [site,page,from,until];
  const counts = ['(SELECT COUNT(*) FROM visits) AS started'];
  for (const [i,event] of events.entries()) {
    const prev = i ? 's'+(i-1) : 'visits';
    stages.push(`s${i} AS (SELECT v.vid,v.visit,v.start,MIN(c.ts) AS at FROM ${prev} v
      JOIN conversions c INDEXED BY conversions_vid ON c.site=? AND c.vid=v.vid AND c.event=? AND c.ts BETWEEN v.at AND v.start+?
      GROUP BY v.vid,v.visit,v.start)`);
    params.push(site,event,windowMs);
    counts.push(`(SELECT COUNT(*) FROM s${i}) AS n${i}`);
  }
  const [row] = await store.sql.all<Record<string,number>>('WITH '+stages.join(',')+' SELECT '+counts.join(','), params);
  return { started:row.started, steps:events.map((event,i) => ({event, n:row['n'+i], lost:(i?row['n'+(i-1)]:row.started)-row['n'+i]})) };
}

/** Distinct trusted receipts for this page's objective, including orders with no linked exposure.
 * Run on report reads, outside the write path. Different pages can include the same receipt.
 */
export async function attribution(store: Store, site: string, page: string, events: string[], from: number, until: number, windowMs: number) {
  const [result] = await store.sql.all<{ receipts:number; unmatched:number; unmatchedValue:number }>(
    `WITH receipts AS (
       SELECT c.value, NOT EXISTS (
         SELECT 1 FROM exposures e WHERE e.site=c.site AND e.page=? AND e.vid=c.vid
           AND e.ts BETWEEN c.ts-? AND c.ts+60000
         UNION ALL
         SELECT 1 FROM identities i JOIN exposures e ON e.site=i.site AND e.vid=i.vid
           WHERE i.site=c.site AND i.account=c.account AND e.page=? AND e.ts BETWEEN c.ts-? AND c.ts+60000
       ) AS missing
       FROM conversions c WHERE site=? AND src='server' AND ts BETWEEN ? AND ?
       AND event IN (SELECT value FROM json_each(?))
     ) SELECT COUNT(*) receipts, COALESCE(SUM(missing),0) unmatched,
       COALESCE(SUM(CASE WHEN missing THEN value END),0) unmatchedValue FROM receipts`,
    [page,windowMs,page,windowMs,site,from,until,JSON.stringify(events)]);
  return result;
}
