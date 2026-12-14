import { describe, expect, it } from 'vitest';
import { SCENARIOS, simulate } from '../sim/sim.ts';

const short = (i: number, days = 20) => ({ ...SCENARIOS[i], days });

describe('simulation: the bandit earns its keep', () => {
  it('beats a fixed A/B split when one variant is better', () => {
    const seeds = [1, 2, 3];
    const ab = seeds.reduce((a, s) => a + simulate(short(0), 'ab', s).regret, 0);
    const bandit = seeds.reduce((a, s) => a + simulate(short(0), 'bandit', s).regret, 0);
    expect(bandit).toBeLessThan(ab * 0.5);
    expect(simulate(short(0), 'bandit', 1).finalAlloc['*'][1]).toBeGreaterThan(0.85);
  });
  it('personalises when the winner differs by device', () => {
    const plain = [1, 2, 3].reduce((a, s) => a + simulate(short(1), 'bandit', s).regret, 0);
    const ctx = [1, 2, 3].reduce((a, s) => a + simulate(short(1), 'contextual', s).regret, 0);
    expect(ctx).toBeLessThan(plain * 0.6);
    const r = simulate(short(1), 'contextual', 1);
    expect(r.finalAlloc['device=mobile'][1]).toBeGreaterThan(0.85);
  });
  it('does not invent segments from noise (A/A)', () => {
    let splits = 0;
    for (let s = 0; s < 12; s++) if (Object.keys(simulate(short(2, 15), 'contextual', 300 + s).finalAlloc).length > 1) splits++;
    expect(splits).toBeLessThanOrEqual(1);
  });
  it('measures lift against the control without systematic bias', () => {
    const rs = Array.from({ length: 24 }, (_, k) => simulate(short(2, 8), 'bandit', 900 + k));
    const mean = rs.reduce((a, r) => a + r.measuredLift, 0) / rs.length;
    expect(Math.abs(mean)).toBeLessThan(0.06);
  });
});

describe('changes in traffic and delayed feedback', () => {
  it('counts both phases and replays the same visitors for a given seed', () => {
    const sc = SCENARIOS[3];
    const r = simulate(sc, 'contextual', 1);
    expect(r.visits).toBe(60000);
    expect(simulate(sc, 'contextual', 1)).toEqual(r);
    expect(r.finalAlloc['device=desktop'][1]).toBeGreaterThan(0.8);
  });
  it('keeps unobserved visits out of training even when they eventually convert', () => {
    const sc = { ...SCENARIOS[4], days: 4 };
    const r = simulate(sc, 'bandit', 1);
    expect(r.finalAlloc).toEqual({});
    expect(r.pendingRouted).toBeGreaterThan(6000);
    expect(r.conversions).toBeGreaterThan(0);
    const full = simulate(SCENARIOS[4], 'bandit', 1);
    expect(full.finalAlloc['*'][1]).toBeGreaterThan(0.8);
    expect(full.expectedValueRegret).toBeLessThan(simulate(SCENARIOS[4], 'ab', 1).expectedValueRegret);
  });
});
