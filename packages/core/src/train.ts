import { beta, normal, quantile, rng } from './stats.ts';

/** Outcome totals for one variant (arm) in one segment. */
export interface Arm { n: number; conv: number; value: number; value2: number }
export const emptyArm = (): Arm => ({ n: 0, conv: 0, value: 0, value2: 0 });

export interface SlotData {
  variants: string[];
  all: Arm[];
  /** Same arms split by segment key (e.g. "device=mobile"). */
  segs: Record<string, Arm[]>;
}

export interface TrainOptions {
  valued?: boolean;
  draws?: number;
  /** Minimum share each variant keeps (floors keep every variant in play). */
  floor?: number;
  /** Maximum share any variant can take. */
  cap?: number;
  /** Visits a segment needs before it gets its own allocation. */
  minSegment?: number;
  /** Prior strength (pseudo-visits) pulling a segment toward its variant's overall rate. */
  segStrength?: number;
  /** Prior strength pulling each variant toward the slot's pooled rate. */
  poolStrength?: number;
  /** Confidence a segment's leader must beat the overall leader with, before the segment gets its own allocation. */
  segConfidence?: number;
  seed?: number;
  /** Per-arm prior overrides (expectations, parent warm starts). */
  priors?: (Prior | undefined)[];
  /** Arms held at the floor everywhere (guardrail breach). */
  capped?: boolean[];
  /** Arms switched off live: zero share. */
  off?: boolean[];
}

/** Prior belief about an arm's conversion rate, worth `strength` pseudo-visits. */
export interface Prior { mean: number; strength: number }

interface Post { a: number; b: number; vm: number; vs: number }

/** Posterior for each arm: Beta for conversion rate, Normal for value per conversion. */
function posteriors(arms: Arm[], priorMeans: number[], strength: number | number[], valued: boolean, pooledV: [number, number]): Post[] {
  return arms.map((x, i) => {
    const m = Math.min(0.999, Math.max(0.0001, priorMeans[i]));
    const st = Array.isArray(strength) ? strength[i] : strength;
    let vm = 1, vs = 0;
    if (valued) {
      const k = 3; // pseudo-conversions at the pooled mean value
      const mean = (x.value + k * pooledV[0]) / (x.conv + k);
      const varObs = x.conv > 1 ? Math.max(0, x.value2 / x.conv - (x.value / x.conv) ** 2) : pooledV[1] ** 2;
      vm = mean;
      vs = Math.sqrt(varObs / (x.conv + k));
    }
    return { a: m * st + x.conv, b: (1 - m) * st + Math.max(0, x.n - x.conv), vm, vs };
  });
}

function pBest(post: Post[], draws: number, r: () => number, valued: boolean, loss?: number[], off?: boolean[]): number[] {
  const wins = new Array(post.length).fill(0);
  for (let d = 0; d < draws; d++) {
    let best = -Infinity, bi = 0;
    for (let i = 0; i < post.length; i++) {
      let x = beta(post[i].a, post[i].b, r);
      if (valued) x *= Math.max(0, post[i].vm + post[i].vs * normal(r));
      if (off?.[i]) continue;
      if (loss) loss[i] -= x / draws;
      if (x > best) { best = x; bi = i; }
    }
    if (loss) for (let i = 0; i < loss.length; i++) if (!off?.[i]) loss[i] += best / draws;
    wins[bi]++;
  }
  return wins.map((w) => w / draws);
}

/**
 * Apply floors and caps while keeping the sum at 1: x_i = clamp(p_i * t, floor, cap),
 * with t found by bisection (the sum is monotone in t). Rounded for a compact policy.
 */
export function shape(p: number[], floor: number, cap = 1): number[] {
  const k = p.length;
  const f = Math.min(floor, 0.5 / k);
  const c = Math.max(cap, 1 / k);
  const q = p.map((v) => Math.max(v, 1e-9));
  const at = (t: number) => q.map((v) => Math.min(c, Math.max(f, v * t)));
  let lo = 0, hi = 1e12;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid).reduce((a, b) => a + b, 0) < 1) lo = mid; else hi = mid;
  }
  const x = at(hi);
  const s = x.reduce((a, b) => a + b, 0);
  return x.map((v) => Math.round((v / s) * 1e4) / 1e4);
}

/** Floors/caps, then guardrail-capped arms pinned to the floor and live-off arms zeroed. */
function finish(p: number[], floor: number, o: TrainOptions): number[] {
  let x = shape(p, floor, o.cap);
  const f = Math.min(floor, 0.5 / p.length);
  if (o.capped?.some(Boolean)) {
    const free = x.reduce((a, v, i) => a + (o.capped![i] ? 0 : v), 0);
    const pinned = o.capped.filter(Boolean).length * f;
    x = x.map((v, i) => (o.capped![i] ? f : free > 0 ? (v / free) * (1 - pinned) : (1 - pinned) / (p.length - o.capped!.filter(Boolean).length)));
  }
  if (o.off?.some(Boolean)) {
    const keep = x.reduce((a, v, i) => a + (o.off![i] ? 0 : v), 0);
    x = x.map((v, i) => (o.off![i] || !(keep > 0) ? 0 : v / keep));
  }
  return x.map((v) => Math.round(v * 1e4) / 1e4);
}

const total = (arms: Arm[]) => arms.reduce((a, x) => a + x.n, 0);

function pooled(arms: Arm[]): { rate: number; v: [number, number] } {
  const n = total(arms), c = arms.reduce((a, x) => a + x.conv, 0);
  const v = arms.reduce((a, x) => a + x.value, 0), v2 = arms.reduce((a, x) => a + x.value2, 0);
  const mv = c ? v / c : 1;
  return { rate: (c + 1) / (n + 2), v: [mv, Math.sqrt(Math.max(1e-9, c ? v2 / c - mv * mv : mv * mv))] };
}

export interface SlotModel {
  alloc: Record<string, number[]>;
  /** Probability each variant is best, overall. */
  pbest: number[];
  post: Post[];
  expectedLoss: (number | null)[];
}

/**
 * Thompson-sampling allocation for one slot. The share each variant gets equals its
 * posterior probability of being best (probability matching), so sampling an arm from
 * the allocation in the browser is exactly Thompson sampling, without shipping a model.
 * Segments use hierarchical shrinkage toward each variant's overall rate and only get
 * their own allocation once they have enough data and actually differ.
 */
export function trainSlot(d: SlotData, o: TrainOptions = {}): SlotModel {
  const valued = !!o.valued;
  const draws = o.draws ?? 4000;
  const floor = o.floor ?? 0.02;
  const r = rng(o.seed ?? 7);
  const P = pooled(d.all);
  const ps = o.poolStrength ?? 10;
  const post = posteriors(
    d.all,
    d.variants.map((_, i) => o.priors?.[i]?.mean ?? P.rate),
    d.variants.map((_, i) => o.priors?.[i]?.strength ?? ps),
    valued, P.v,
  );
  // No evidence yet: an exact even split (Monte Carlo would add noise).
  const loss = d.variants.map(() => 0);
  const live = d.variants.filter((_, i) => !o.off?.[i]).length;
  const pbest = total(d.all) === 0 ? d.variants.map((_, i) => o.off?.[i] ? 0 : 1 / live) : pBest(post, draws, r, valued, loss, o.off);
  const expectedLoss = loss.map((v, i) => o.off?.[i] || !total(d.all) ? null : Math.max(0, v));
  const fin = (x: number[]) => finish(x, floor, o);
  const glob = fin(pbest);
  const alloc: Record<string, number[]> = { '*': glob };
  const means = post.map((p) => p.a / (p.a + p.b));
  for (const k in d.segs) {
    const arms = d.segs[k];
    if (total(arms) < (o.minSegment ?? 200)) continue;
    const sp = posteriors(arms, means, o.segStrength ?? 100, valued, P.v);
    const sb = pBest(sp, draws, r, valued, undefined, o.off);
    const top = sb.indexOf(Math.max(...sb));
    const gtop = pbest.indexOf(Math.max(...pbest));
    if (top === gtop) continue;
    // Higher evidence bar for splitting traffic: inside this segment, its leader must beat
    // the overall leader with high confidence. Noise alone rarely clears it.
    let w = 0;
    for (let i = 0; i < draws; i++) {
      let a = beta(sp[top].a, sp[top].b, r), b = beta(sp[gtop].a, sp[gtop].b, r);
      if (valued) { a *= Math.max(0, sp[top].vm + sp[top].vs * normal(r)); b *= Math.max(0, sp[gtop].vm + sp[gtop].vs * normal(r)); }
      if (a > b) w++;
    }
    if (w / draws >= (o.segConfidence ?? 0.95)) alloc[k] = fin(sb);
  }
  return { alloc, pbest, post, expectedLoss };
}

export interface ArmSummary {
  variant: string; n: number; conv: number; rate: number; lo: number; hi: number; pbest: number; value: number; vpv: number;
  /** 0-100: how much evidence backs the predicted rate. */
  signal: number;
  /** Posterior mean conversion rate (the model's predicted rate). */
  predicted: number;
}

/** Evidence strength from the width of the 95% interval relative to the rate. */
export function signalOf(lo: number, hi: number, mean: number, n: number): number {
  if (n < 30) return 0;
  const rel = (hi - lo) / Math.max(mean, 1e-4);
  return Math.max(0, Math.min(100, Math.round(100 * (1 - rel / 2))));
}

export const signalLabel = (s: number) => (s < 25 ? 'new' : s < 50 ? 'early' : s < 75 ? 'building' : 'strong');

/** Credible intervals for a dashboard / report. */
export function summarize(d: SlotData, m: SlotModel, seed = 11): ArmSummary[] {
  const r = rng(seed);
  return d.variants.map((v, i) => {
    const p = m.post[i];
    const xs = Array.from({ length: 1500 }, () => beta(p.a, p.b, r)).sort((a, b) => a - b);
    const x = d.all[i];
    const lo = quantile(xs, 0.025), hi = quantile(xs, 0.975), mean = p.a / (p.a + p.b);
    return {
      variant: v, n: Math.round(x.n), conv: Math.round(x.conv), rate: x.n ? x.conv / x.n : 0,
      lo, hi, expectedLoss: m.expectedLoss[i], pbest: m.pbest[i], value: x.value, vpv: x.n ? x.value / x.n : 0,
      signal: signalOf(lo, hi, mean, x.n), predicted: mean,
    };
  });
}

/** Routed-vs-control lift with uncertainty (the proof the routing pays). */
export function lift(routed: Arm, control: Arm, seed = 13) {
  if (routed.n < 30 || control.n < 30 || !control.conv) return {
    routed: { ...routed, rate: routed.n ? routed.conv / routed.n : null },
    control: { ...control, rate: control.n ? control.conv / control.n : null },
    lift: null, lo: null, hi: null, pBetter: null, extra: null,
  };
  const r = rng(seed);
  const xs: number[] = [];
  let wins = 0;
  for (let i = 0; i < 4000; i++) {
    const a = beta(1 + routed.conv, 1 + routed.n - routed.conv, r);
    const b = beta(1 + control.conv, 1 + control.n - control.conv, r);
    xs.push(a / b - 1);
    if (a > b) wins++;
  }
  xs.sort((a, b) => a - b);
  const rr = routed.n ? routed.conv / routed.n : 0;
  const cr = control.n ? control.conv / control.n : 0;
  return {
    routed: { ...routed, rate: rr }, control: { ...control, rate: cr },
    lift: cr ? rr / cr - 1 : 0, lo: quantile(xs, 0.025), hi: quantile(xs, 0.975),
    pBetter: wins / 4000, extra: Math.round((rr - cr) * routed.n),
  };
}

/**
 * Relative difference of b over a with a 95% interval and P(b > a), from Beta posteriors.
 * Used for "measured" comparisons on randomised traffic and for guardrails.
 */
export function compare(a: Arm, b: Arm, seed = 17) {
  const r = rng(seed);
  const xs: number[] = [];
  let wins = 0;
  for (let i = 0; i < 3000; i++) {
    const pa = beta(1 + a.conv, 1 + Math.max(0, a.n - a.conv), r);
    const pb = beta(1 + b.conv, 1 + Math.max(0, b.n - b.conv), r);
    xs.push(pb / pa - 1);
    if (pb > pa) wins++;
  }
  xs.sort((x, y) => x - y);
  const ra = a.n ? a.conv / a.n : 0, rb = b.n ? b.conv / b.n : 0;
  return { diff: ra ? rb / ra - 1 : 0, points: rb - ra, lo: quantile(xs, 0.025), hi: quantile(xs, 0.975), pBetter: wins / 3000, n: [a.n, b.n] };
}
