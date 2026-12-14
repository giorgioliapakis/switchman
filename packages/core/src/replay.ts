/** One random assignment and the two distributions conditional on that visit.
 * Probabilities include all eligibility, allocation and exploration effects. */
export interface ReplayRow {
  action: number;
  reward: number;
  logged: number[];
  target: number[];
}

/** Offline evaluation of a fixed policy by inverse propensity weighting. */
export function replay(rows: Iterable<ReplayRow>) {
  let n = 0, sum = 0, weighted = 0, weights = 0, squares = 0, maxWeight = 0;
  const distribution = (p: number[]) => p.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
    && Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-8;
  for (const { action, reward, logged, target } of rows) {
    if (!Number.isInteger(action) || !Number.isFinite(reward) || logged.length !== target.length ||
        !distribution(logged) || !distribution(target) || !(logged[action] > 0)) {
      throw new Error(`Invalid reward, action or probability vector at row ${n}`);
    }
    if (target.some((p, i) => p > 0 && !logged[i])) throw new Error(`No logged support for target at row ${n}`);
    const w = target[action] / logged[action];
    n++;
    sum += reward;
    weighted += w * reward;
    weights += w;
    squares += w * w;
    maxWeight = Math.max(maxWeight, w);
    if (![sum, weighted, weights, squares].every(Number.isFinite)) throw new Error('Unstable replay weights or rewards');
  }
  return {
    n, observed: n ? sum / n : null, ips: n && weights ? weighted / n : null,
    snips: weights ? weighted / weights : null, effectiveN: squares ? weights * weights / squares : 0, maxWeight,
  };
}
