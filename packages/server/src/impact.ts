import { emptyArm, lift, type Arm } from '@switchman/core';
import type { Store } from './store.ts';

const DAY = 864e5;
type Cohort = 'original' | 'control' | 'routed';
export type Visit = { cohort: Cohort; conv: number; value: number; ts: number };
const groups = () => ({ original: emptyArm(), control: emptyArm(), routed: emptyArm() });
type Groups = ReturnType<typeof groups>;

function merge(into: Groups, part: Groups) {
  for (const k of Object.keys(into) as Cohort[]) for (const field of ['n', 'conv', 'value', 'value2'] as const)
    into[k][field] += part[k][field];
}

/** Independent-visit normal approximation using the raw second moment, including zero-value visits. */
export function valueGain(a: Arm, b: Arm) {
  const mean = (x: Arm) => x.n ? x.value / x.n : 0;
  const variance = (x: Arm) => Math.max(0, x.value2 / x.n - mean(x) ** 2) / (x.n - 1);
  const ready = [a, b].every(x => x.n >= 30 && x.conv >= 5);
  const gain = (mean(a) - mean(b)) * a.n;
  const error = ready ? 1.96 * Math.sqrt(variance(a) + variance(b)) * a.n : 0;
  const money = (n: number) => Math.round(n * 100) / 100;
  return { routedVpv: mean(a), controlVpv: mean(b), extra: ready ? money(gain) : null,
    lo: ready ? money(gain - error) : null, hi: ready ? money(gain + error) : null };
}

/** Replace complete UTC buckets inside the lookback so late events correct history without adding overlapping snapshots. */
export async function impact(store: Store, site: string, page: string, visits: Iterable<Visit>, from: number,
  until: number, eraStart: number, valued: boolean, cap: number, cohort?: { key: string; since: number }) {
  const baseline = cohort && JSON.stringify(cohort);
  const era = groups(), all = groups(), days = new Map<number, Groups>(), archive = new Map<number, Groups>();
  for (const u of visits) {
    const day = Math.floor(u.ts / DAY);
    const value = u.conv ? Math.min(u.value, cap) : 0;
    const add = (g: Groups) => {
      const a = g[u.cohort];
      a.n++;
      a.conv += Number(u.conv > 0);
      a.value += value;
      a.value2 += value * value;
    };
    const daily = (map: Map<number, Groups>) => {
      if (!map.has(day)) map.set(day, groups());
      add(map.get(day)!);
    };
    add(all);
    if (cohort && u.ts >= cohort.since) daily(archive);
    if (u.ts >= eraStart) { add(era); daily(days); }
  }
  const cumulative = groups();
  const series = [...days].sort(([a], [b]) => a - b).map(([day, entry]) => {
    merge(cumulative, entry);
    const { control: c, routed: r } = cumulative;
    return { day: new Date(day * DAY).toISOString().slice(0, 10), routed: entry.routed, control: entry.control,
      cumulativeGain: c.n >= 30 && r.n >= 30 && c.conv ? Math.round((r.conv - c.conv / c.n * r.n) * 10) / 10 : null };
  });
  let permanent;
  if (baseline) {
    const history = groups();
    const start = Math.ceil(from / DAY), end = Math.floor(until / DAY);
    const past = await store.sql.all<{day:number; data:string}>('SELECT day,data FROM impact WHERE site=? AND page=? AND day<?', [site, page, end]);
    const writes = [];
    for (const row of past) {
      const prev = JSON.parse(row.data);
      if (prev.baseline !== baseline) continue;
      if (row.day < start) merge(history, prev.groups);
      else if (!archive.has(row.day)) archive.set(row.day, groups());
    }
    for (const [day, g] of archive) if (day >= start && day < end) {
      merge(history, g);
      writes.push({ q:'INSERT OR REPLACE INTO impact(site,page,day,data) VALUES(?,?,?,?)',
        params:[site, page, day, JSON.stringify({ baseline, groups:g })] });
    }
    if (writes.length) await store.sql.batch(writes);
    permanent = { through: new Date(end * DAY).toISOString(), ...lift(history.routed, history.original),
      ...(valued && { valueGain: valueGain(history.routed, history.original) }) };
  }
  return { lift: lift(era.routed, era.control), liftAllTime: lift(all.routed, all.control),
    era: { start: eraStart ? new Date(eraStart).toISOString() : null }, series, permanent,
    ...(valued && { valueGain: valueGain(era.routed, era.control) }) };
}
