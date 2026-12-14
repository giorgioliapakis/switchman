import { expect, it } from 'vitest';
import { replay } from '../packages/core/src/replay.ts';

const a = { logged: [0.75, 0.25], target: [0.5, 0.5], action: 0, reward: 1 };
const b = { ...a, action: 1, reward: 5 };
it('recovers a balanced target from unequal logging probabilities', () => {
  const r = replay([a, a, a, b]);
  expect(r).toMatchObject({ n: 4, observed: 2, ips: 3, snips: 3, maxWeight: 2 });
  expect(r.effectiveN).toBeCloseTo(3);
  expect(replay([a, b]).ips).not.toBe(replay([a, b]).snips);
});
it('refuses unknown support and reports missing evidence', () => {
  expect(() => replay([{ ...a, logged: [1, 0] }])).toThrow(/support/);
  expect(() => replay([{ ...a, logged: [0, 1] }])).toThrow(/Invalid/);
  expect(() => replay([{ ...a, target: [1, 1] }])).toThrow(/Invalid/);
  expect(replay([]).observed).toBeNull();
  expect(replay([{ ...a, target: [0, 1] }])).toMatchObject({ ips: null, snips: null, effectiveN: 0 });
});
