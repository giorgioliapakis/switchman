import type { Gap, Store } from './store.ts';

const HOUR = 3600e3;

/**
 * Detect tracking gaps: runs of hours where pages kept recording visits but an objective
 * stopped arriving, long enough that silence is implausible (expected ≥ `minExpected`
 * conversions at the usual rate; P(0 | Poisson(15)) ≈ 3e-7). Visits inside a gap count as
 * unknown (excluded), not as "didn't convert".
 */
export async function detectGaps(store: Store, site: string, events: string[], from: number, until: number, minExpected = 15): Promise<Gap[]> {
  const { exposures, conversions } = await store.hourly(site, from, until, events);
  let ex = 0, cv = 0;
  for (const n of exposures.values()) ex += n;
  for (const n of conversions.values()) cv += n;
  if (cv < 30 || ex === 0) return [];
  const rate = cv / ex;
  const out: Gap[] = [];
  const h0 = Math.floor(from / HOUR), h1 = Math.floor(until / HOUR);
  let start = -1, expected = 0;
  const close = (endHour: number) => {
    if (start >= 0 && expected >= minExpected) {
      out.push({ event: events.join(','), from_ts: start * HOUR, to_ts: endHour * HOUR, reason: `auto: 0 conversions where ~${Math.round(expected)} were expected` });
    }
    start = -1; expected = 0;
  };
  for (let h = h0; h <= h1; h++) {
    const x = exposures.get(h) || 0, c = conversions.get(h) || 0;
    if (c > 0) { close(h); continue; }
    if (x > 0) { if (start < 0) start = h; expected += rate * x; }
  }
  close(h1 + 1);
  return out;
}

export const inGap = (gaps: Gap[], events: string[], ts: number) =>
  gaps.some((g) => ts >= g.from_ts && ts < g.to_ts && g.event.split(',').some((e) => events.includes(e)));
