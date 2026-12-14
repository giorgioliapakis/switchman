import { parseWindow } from './config.ts';

type Counts = { n: number; conv: number };
type Arm = Counts & { outcomes?: Record<string, Counts> };
type Page = {
  objective?: { window?: string; events?: string[]; value?: boolean };
  slots: Record<string, { arms: Arm[] }>;
  funnel?: { started: number; steps: { event: string; n: number; lost: number }[] };
};

export interface Horizon { days?: number; effect?: number }

/** Fixed-horizon planning only. Equal arms, two-sided 5% family error, 80% power.
 * Bonferroni critical values for one, two or three comparisons against the default. */
export function trafficPlan(daily: number, rate: number | null, { days = 28, effect = 0.2 }: Horizon = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('days must be 1 to 3650');
  if (!Number.isFinite(effect) || effect <= 0 || effect > 100) throw new Error('effect must be a positive relative fraction up to 100');
  const base = { daily, days, effect, maxVariants: 0, daysForTwo: null, detectable: null };
  if (!(daily > 0) || rate == null) return { ...base, reason: 'No mature routed visits yet. Check tracking and the objective window.' };
  if (!(rate > 0 && rate < 1)) return { ...base, reason: 'Need both conversions and non-conversions to estimate a baseline.' };
  const p = rate;
  function perArm(delta: number, variants: number) {
    const z = [1.96, 2.242, 2.394][variants - 2];
    const q = p + delta, pooled = (p + q) / 2;
    return Math.ceil(((z * Math.sqrt(2 * pooled * (1 - pooled)) +
      0.842 * Math.sqrt(p * (1 - p) + q * (1 - q))) / delta) ** 2);
  }
  // Invert the same calculation so the MDE and duration agree.
  let low = 0, high = 1 - p;
  const possible = perArm(high, 2) * 2 <= daily * days;
  if (possible) for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2;
    if (perArm(mid, 2) * 2 <= daily * days) high = mid;
    else low = mid;
  }
  const detectable = possible ? high / p : null;
  if (p * (1 + effect) > 1) return { ...base, detectable, reason: 'Target exceeds a 100% conversion rate.' };
  const required = (k: number) => Math.ceil(k * perArm(p * effect, k) / daily);
  const maxVariants = [4, 3, 2].find((k) => required(k) <= days) ?? 0;
  return {
    ...base, maxVariants, daysForTwo: required(2), detectable,
    reason: maxVariants ? 'Equal random allocation including the default. Adaptive routing can take longer.'
      : 'Too little traffic for two variants. Allow more time or test a larger change.',
  };
}

function sum(xs: Counts[]) {
  const n = xs.reduce((t, x) => t + x.n, 0);
  const conv = xs.reduce((t, x) => t + x.conv, 0);
  return { n, conv, rate: n ? conv / n : null };
}

/** Rank by observed non-converting visits, never by assumed recoverable revenue.
 * The same visitor can see multiple slots. Secondary events are marginal counts. */
export function opportunities(report: { pages?: Record<string, Page>; lookbackDays?: number }, options: Horizon = {}) {
  return Object.entries(report.pages ?? {}).flatMap(([page, p]) => {
    const observedDays = (report.lookbackDays ?? 30) - parseWindow(p.objective?.window) / 864e5;
    const largestDrop = p.funnel?.steps.slice().sort((a, b) => b.lost - a.lost)[0];
    return Object.entries(p.slots).map(([slot, { arms }]) => {
      const { n, conv, rate } = sum(arms);
      const outcomes = [...new Set(arms.flatMap((a) => Object.keys(a.outcomes ?? {})))].map((event) => ({
        event, ...sum(arms.flatMap((a) => a.outcomes?.[event] ? [a.outcomes[event]] : [])),
      }));
      const traffic = trafficPlan(observedDays > 0 ? n / observedDays : 0, rate, options);
      const next = traffic.maxVariants
        ? (largestDrop?.lost ? `Investigate the page drop before ${largestDrop.event} (${largestDrop.lost} visits) before testing ${slot}.`
          : `Test one challenger against the default in ${page}/${slot}.`) : traffic.reason;
      return { page, slot, n, conv, rate, missed: n - conv, objective: p.objective, outcomes, funnel: p.funnel, largestDrop, traffic, next };
    });
  }).sort((a, b) => b.missed - a.missed || b.n - a.n);
}
