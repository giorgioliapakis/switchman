/**
 * Traffic simulator: drives the real decide() + trainSlot() with synthetic visitors whose
 * true conversion rates we know, retraining once per simulated day like production.
 */
import { decide, emptyArm, rng, segKey, trainSlot, type Arm, type Policy, type SlotData } from '../packages/core/src/index.ts';

export interface Scenario {
  name: string;
  variants: string[];
  /** True conversion rate by variant for each device. */
  truth: Record<'mobile' | 'desktop', number[]>;
  mobileShare: number;
  days: number;
  visitsPerDay: number;
}

export type Strategy = 'ab' | 'bandit' | 'contextual';

export interface Result {
  strategy: Strategy;
  conversions: number;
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
  const data: SlotData = { variants: sc.variants, all: sc.variants.map(emptyArm), segs: {} };
  const routed = emptyArm(), control = emptyArm();
  let conv = 0, visits = 0, oracle = 0, expRouted = 0, expControl = 0, nRouted = 0;
  for (let day = 0; day < sc.days; day++) {
    for (let i = 0; i < sc.visitsPerDay; i++) {
      const device = r() < sc.mobileShare ? 'mobile' : 'desktop';
      const ctx = { device, source: 'direct', ad_network: 'none', campaign: 'none', visit: 'new', time_of_day: 'morning', day_type: 'weekday' };
      const id = `${seed}-${day}-${i}`;
      const D = decide(P, 'home', ctx, 'v' + id, 's' + id);
      const a = D.a['home.hero'];
      const vi = sc.variants.indexOf(a.v);
      const truth = sc.truth[device as 'mobile' | 'desktop'];
      const p = truth[vi];
      const y = r() < p ? 1 : 0;
      conv += y; visits++;
      oracle += Math.max(...truth);
      const bump = (x: Arm) => { x.n++; x.conv += y; };
      if (a.h === 'C') { bump(control); expControl += p; continue; }
      bump(routed); expRouted += p; nRouted++;
      bump(data.all[vi]);
      if (by) bump((data.segs[segKey(by, ctx)] ||= sc.variants.map(emptyArm))[vi]);
    }
    if (strategy !== 'ab') S.alloc = trainSlot(data, { seed: seed + day, draws: 2000 }).alloc;
  }
  const cr = control.conv / control.n, rr = routed.conv / routed.n;
  const defRate = sc.mobileShare * sc.truth.mobile[0] + (1 - sc.mobileShare) * sc.truth.desktop[0];
  return {
    strategy, conversions: conv, visits, oracle: Math.round(oracle), regret: Math.round(oracle - conv),
    finalAlloc: S.alloc || {}, controlRate: cr, routedRate: rr, measuredLift: rr / cr - 1,
    trueLift: expRouted / nRouted / defRate - 1,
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
];
