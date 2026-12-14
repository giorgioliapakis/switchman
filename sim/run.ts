import { SCENARIOS, simulate, type Strategy } from './sim.ts';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
for (const sc of SCENARIOS) {
  console.log(`\n## ${sc.name}  (${sc.days} days, starting at ${sc.visitsPerDay} visits/day)`);
  console.log('strategy     conversions  regret   routed-vs-control (true)   final share (*)');
  for (const s of ['ab', 'bandit', 'contextual'] as Strategy[]) {
    const rs = [1, 2, 3].map((seed) => simulate(sc, s, seed));
    const avg = (f: (r: (typeof rs)[0]) => number) => rs.reduce((a, r) => a + f(r), 0) / rs.length;
    const r = rs[0];
    if (sc.value) console.log(`  ${s} total value ${Math.round(avg(x => x.totalValue))}, expected value regret ${Math.round(avg(x => x.expectedValueRegret))}, pending routed visits ${Math.round(avg(x => x.pendingRouted))}`);
    console.log(
      `${s.padEnd(12)} ${String(Math.round(avg((x) => x.conversions))).padStart(11)}  ${String(Math.round(avg((x) => x.regret))).padStart(6)}   ` +
      `${pct(avg((x) => x.measuredLift)).padStart(7)} (${pct(avg((x) => x.trueLift))})`.padEnd(27) +
      `   ${JSON.stringify(Object.fromEntries(Object.entries(r.finalAlloc).map(([k, v]) => [k, v.map((x) => Math.round(x * 100) / 100)])))}`,
    );
  }
}
