/**
 * Traffic simulator: drives the real decide() + trainSlot() with synthetic visitors whose
 * true conversion rates we know, retraining once per simulated day like production.
 */
import { decide, emptyArm, normal, rng, segKey, trainSlot, type Arm, type Policy, type SlotData } from '../packages/core/src/index.ts';

export interface Scenario {
  name: string;
  variants: string[];
  /** True conversion rate by variant for each device. */
  truth: Record<'mobile' | 'desktop', number[]>;
  mobileShare: number;
  days: number;
  visitsPerDay: number;
  /** First day of a new regime (zero based). */
  shift?: { day: number; truth?: Scenario['truth']; mobileShare?: number; visitsPerDay?: number };
  delayDays?: number;
  /** Mean conversion value per arm, with log-normal dispersion. */
  value?: { means: number[]; sigma: number; cap?: number };
}

export type Strategy = 'ab' | 'bandit' | 'contextual';

export interface Result {
  strategy: Strategy;
  conversions: number;
  totalValue: number;
  pendingRouted: number;
  expectedValueRegret: number;
  visits: number;
  oracle: number;
  regret: number;
  finalAlloc: Record<string, number[]>;
  controlRate: number;
  routedRate: number;
  measuredLift: number;
  trueLift: number;
}

export function simulate(sc: Scenario, strategy: Strategy, seed = 1): Result {
  const r = rng(seed);
  const by = strategy === 'contextual' ? ['device'] : undefined;
  const P: Policy = {
    site: 'sim', version: 1, generated: '', control: 0.1, explore: 0.05, visitDays: 7,
    pages: { home: { routes: ['/'], slots: { hero: { variants: sc.variants, ...(by ? { by } : {}), ...(strategy === 'ab' ? { fixed: 1 } : {}) } } } },
  };
  const S = P.pages.home.slots.hero;
  const delay = sc.delayDays ?? 0;
  if (!Number.isInteger(delay) || delay < 0) throw new Error('delayDays must be a non-negative integer');
  const values = rng(seed ^ 0xa3494);
  const fresh = (): SlotData => ({ variants: sc.variants, all: sc.variants.map(emptyArm), segs: {} });
  const data = fresh();
  const pending = new Map<number, SlotData>();
  const merge = (to: Arm[], from: Arm[]) => from.forEach((x, i) => {
    to[i].n += x.n; to[i].conv += x.conv; to[i].value += x.value; to[i].value2 += x.value2;
  });
  let totalValue = 0, expectedValueRegret = 0;
  const routed = emptyArm(), control = emptyArm();
  let conv = 0, visits = 0, oracle = 0, expRouted = 0, expDefault = 0, nRouted = 0;
  for (let day = 0; day < sc.days; day++) {
    const phase = sc.shift && day >= sc.shift.day ? sc.shift : undefined;
    const today = fresh();
    pending.set(day + delay, today);
    for (let i = 0; i < (phase?.visitsPerDay ?? sc.visitsPerDay); i++) {
      const device = r() < (phase?.mobileShare ?? sc.mobileShare) ? 'mobile' : 'desktop';
      const ctx = { device, source: 'direct', ad_network: 'none', campaign: 'none', visit: 'new', time_of_day: 'morning', day_type: 'weekday' };
      const id = `${seed}-${day}-${i}`;
      const D = decide(P, 'home', ctx, 'v' + id, 's' + id);
      const a = D.a['home.hero'];
      const vi = sc.variants.indexOf(a.v);
      const truth = (phase?.truth ?? sc.truth)[device as 'mobile' | 'desktop'];
      const p = truth[vi];
      const y = r() < p ? 1 : 0;
      conv += y; visits++;
      oracle += Math.max(...truth);
      const v = sc.value;
      const reward = y && v ? v.means[vi] * Math.exp(v.sigma * normal(values) - v.sigma ** 2 / 2) : y;
      totalValue += reward;
      const expected = truth.map((q, j) => q * (v?.means[j] ?? 1));
      expectedValueRegret += Math.max(...expected) - expected[vi];
      const capped = Math.min(reward, v?.cap ?? Infinity);
      const bump = (x: Arm) => {
        x.n++; x.conv += y; x.value += capped; x.value2 += capped * capped;
      };
      if (a.h === 'C') { bump(control); continue; }
      bump(routed); expRouted += p; expDefault += truth[0]; nRouted++;
      bump(today.all[vi]);
      if (by) bump((today.segs[segKey(by, ctx)] ||= sc.variants.map(emptyArm))[vi]);
    }
    const mature = pending.get(day);
    if (!mature) continue;
    pending.delete(day);
    merge(data.all, mature.all);
    for (const [segment, arms] of Object.entries(mature.segs)) merge(data.segs[segment] ||= sc.variants.map(emptyArm), arms);
    if (strategy !== 'ab') S.alloc = trainSlot(data, { seed: seed + day, draws: 2000, valued: !!sc.value }).alloc;
  }
  const cr = control.conv / control.n, rr = routed.conv / routed.n;
  const pendingRouted = nRouted - data.all.reduce((sum, a) => sum + a.n, 0);
  return {
    strategy, conversions: conv, visits, totalValue, expectedValueRegret, pendingRouted, oracle: Math.round(oracle), regret: Math.round(oracle - conv),
    finalAlloc: S.alloc || {}, controlRate: cr, routedRate: rr, measuredLift: rr / cr - 1,
    trueLift: expRouted / expDefault - 1,
  };
}

export const SCENARIOS: Scenario[] = [
  {
    name: 'one clear winner (3 variants)',
    variants: ['default', 'b', 'c'],
    truth: { mobile: [0.04, 0.05, 0.035], desktop: [0.04, 0.05, 0.035] },
    mobileShare: 0.5, days: 30, visitsPerDay: 2000,
  },
  {
    name: 'device-dependent winner',
    variants: ['default', 'b'],
    truth: { mobile: [0.03, 0.045], desktop: [0.06, 0.045] },
    mobileShare: 0.5, days: 30, visitsPerDay: 2000,
  },
  {
    name: 'no real difference (A/A)',
    variants: ['default', 'b'],
    truth: { mobile: [0.04, 0.04], desktop: [0.04, 0.04] },
    mobileShare: 0.5, days: 30, visitsPerDay: 2000,
  },
  {
    name: 'traffic shift and winner reversal',
    variants: ['default', 'b'],
    truth: { mobile: [0.04, 0.06], desktop: [0.04, 0.06] },
    mobileShare: 0.2, days: 30, visitsPerDay: 1000,
    shift: { day: 15, mobileShare: 0.8, visitsPerDay: 3000,
      truth: { mobile: [0.07, 0.035], desktop: [0.04, 0.06] } },
  },
  {
    name: 'delayed purchases with large outliers',
    variants: ['default', 'b'],
    truth: { mobile: [0.05, 0.04], desktop: [0.05, 0.04] },
    mobileShare: 0.5, days: 30, visitsPerDay: 2000,
    delayDays: 4, value: { means: [60, 150], sigma: 1.5, cap: 1000 },
  },
];
