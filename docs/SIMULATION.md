# Simulation and policy replay

Run `pnpm sim` locally. The simulator calls the same routing and training functions as the collector. Each strategy sees the same seeded visitors. Totals and lift average seeds 1 through 3. The printed final allocation comes from seed 1.

`Scenario.shift` changes the volume, device mix or conversion rates starting on a zero-based day. The reversal case starts with 1,000 visits per day and triples traffic on day 15. The preferred mobile variant switches at the same time. True lift compares the expected conversions of the chosen variants with the default on the same routed visitors.

`delayDays` keeps visits out of training until their full observation window closes. Totals include eventual outcomes. `pendingRouted` counts routed visits still outside training at the end. The purchase scenario samples log-normal values with arithmetic means of 60 and 150 and a log standard deviation of 1.5. Training caps each value at 1,000. Total realised value and expected value regret use uncapped amounts. Conversion regret subtracts realised conversions from the expected conversions of an oracle, so noise can make it negative. Expected value regret compares expected rewards for each visitor, including control.

## Evaluate a fixed alternative policy

Use `replay` from `@switchman/core` with independently randomised, mature logged assignments. Array indexes must represent the same arms in both distributions. Supply the actual assignment probabilities conditional on the context at exposure time. A current policy snapshot or an observed traffic share cannot reconstruct those probabilities. Standard collector reports alone are insufficient.

```ts
import { replay } from '@switchman/core'

const a = { logged: [0.75, 0.25], target: [0.5, 0.5], action: 0, reward: 1 }
const b = { ...a, action: 1, reward: 5 }
console.log(replay([a, a, a, b]))
```

The observed mean in this arithmetic example is 2. Both reweighted estimates equal 3. Each reward gets weight `target[action] / logged[action]`. IPS divides the weighted total by row count. Self-normalised IPS (`snips`) divides by total weight. Both return null if no observed action has positive target weight. Unsupported target actions throw. Inspect `effectiveN` and `maxWeight` for unstable estimates. Keep training and evaluation data separate. This estimates a fixed policy's mean reward on the logged population. It cannot establish future lift under traffic changes or simulate how an adaptive policy would have learned.
