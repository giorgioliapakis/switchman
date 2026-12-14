import type { Config } from '@switchman/core';
import type { Meta } from './ops.ts';

export type RecType = 'promote' | 'retire' | 'challenge' | 'codify' | 'personalize' | 'fix';

export interface Recommendation {
  id: string;
  type: RecType;
  priority: 1 | 2 | 3;
  page: string;
  slot?: string;
  variant?: string;
  title: string;
  why: string;
  /** Safe to apply automatically when the site opted in (config.autopilot). */
  auto: boolean;
  /** What to run (CLI) or do (code) to act on it. */
  command: string;
}

const DAY = 864e5;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/**
 * The autopilot's brain: turn the latest report into concrete, explainable next steps.
 * Deterministic and conservative; the coding agent (or a human) does the creative part.
 */
export function plan(report: any, config: Config, meta: Meta, now = Date.now()): Recommendation[] {
  const ap = config.autopilot || {};
  const conf = ap.confidence ?? 0.95, minConv = ap.min_conversions ?? 100, minDays = ap.min_days ?? 7;
  const out: Recommendation[] = [];
  const push = (r: Omit<Recommendation, 'id'>) => out.push({ id: `${r.type}:${r.page}/${r.slot ?? ''}${r.variant ? ':' + r.variant : ''}`, ...r });

  const blocked = report?.blocked?.length || report?.gaps?.some((g: any) => g.to_ts >= now - 3 * 3600e3);
  for (const g of report?.gaps || []) {
    if (g.to_ts >= now - 3 * 3600e3) {
      push({ type: 'fix', priority: 1, page: '*', title: `Conversions "${g.event}" stopped arriving`, why: `${g.reason} since ${g.from}. Visits in the gap are excluded from learning.`, auto: false, command: 'switchman doctor' });
    }
  }

  for (const [pk, p] of Object.entries<any>(report?.pages || {})) {
    for (const [sk, s] of Object.entries<any>(p.slots)) {
      const arms: any[] = s.arms;
      const def = arms.find((a) => a.default);
      const key = `${pk}.${sk}`;
      // Live state may have changed since the report was trained.
      const offNow = new Set([...(report?.state?.paused?.[key] || []), ...(report?.state?.retired?.[key] || [])]);
      const live = arms.filter((a) => !a.default && a.label !== 'retired' && a.label !== 'paused' && !offNow.has(a.variant));
      const leader = meta.leaders?.[key];
      let promoted = false;

      const original = config.pages[pk]?.slots[sk]?.original;
      const fallback = live.find(a => a.markupDefault && a.label !== 'guarded');
      const reversal = !blocked && !p.objective?.value && !def?.markupDefault && fallback?.recent &&
        Math.min(...fallback.recent.n) >= 300 && fallback.recent.pBetter >= 0.995;
      if (reversal) {
        promoted = true;
        push({ type: 'promote', priority: 1, page: pk, slot: sk, variant: fallback.variant,
          title: `Restore "${fallback.variant}" in ${pk}/${sk}`, auto: !!ap.rollback,
          why: 'The promoted default has fallen behind the markup default on recent randomised traffic.',
          command: `switchman act promote ${pk}/${sk}:${fallback.variant}` });
      }
      for (const a of live) {
        if (blocked || promoted || a.label === 'guarded' || !leader || leader.v !== a.variant) continue;
        const held = leader && leader.v === a.variant ? (now - leader.since) / DAY : 0;
        // The randomised slice is small; it can veto (points the other way on enough data) but not demand.
        const measuredOk = p.objective?.value ? a.vpv > def?.vpv && a.value > 0 : !a.measured || Math.min(...a.measured.n) < 300 || a.measured.pBetter >= 0.5;
        // The bandit starves a losing default of traffic, so bound it by visits rather than conversions.
        if (!p.objective?.value && a.recent && Math.min(...a.recent.n) >= 300 && a.recent.pBetter < 0.05) continue;
        if (a.pbest >= conf && a.conv >= minConv && def && def.n >= 200 && held >= minDays && measuredOk) {
          promoted = true;
          push({
            type: 'promote', priority: 1, page: pk, slot: sk, variant: a.variant, auto: !!ap.promote,
            title: `Promote "${a.variant}" to default in ${pk}/${sk}`,
            why: `P(best) ${pct(a.pbest)}, ${a.conv} conversions, ${pct(a.rate)} vs default ${pct(def.rate)}; leader for ${Math.floor(held)} days` +
              (a.measured ? `; measured on randomised traffic: ${a.measured.diff >= 0 ? '+' : ''}${pct(a.measured.diff)} (P(better) ${pct(a.measured.pBetter)})` : ''),
            command: `switchman act promote ${pk}/${sk}:${a.variant}`,
          });
        }
      }
      for (const a of live) {
        if (config.holdout && original === a.variant) continue;
        if ((a.pbest < 0.01 && a.n >= 500 && a.signal >= 50) || a.label === 'guarded') {
          push({
            type: 'retire', priority: 2, page: pk, slot: sk, variant: a.variant, auto: !blocked && !!ap.retire && !promoted,
            title: `Retire "${a.variant}" in ${pk}/${sk}`,
            why: a.label === 'guarded' ? `It hurts a guardrail: ${Object.keys(a.guardrails).join(', ')}` : `P(best) ${pct(a.pbest)} after ${a.n} visits (${pct(a.rate)} vs default ${pct(def?.rate ?? 0)})`,
            command: `switchman act retire ${pk}/${sk}:${a.variant}`,
          });
        }
      }
      const losingAll = live.length > 0 && live.every((a) => a.pbest < 0.05 && a.signal >= 50);
      if (live.length === 0 || promoted || losingAll || (s.leader?.pbest >= 0.95 && live.length < 3)) {
        push({
          type: 'challenge', priority: live.length === 0 ? 1 : 2, page: pk, slot: sk, auto: false,
          title: `Write new challengers for ${pk}/${sk}`,
          why: live.length === 0 ? 'No live challengers: the slot is not learning anything.' : promoted ? 'A winner is about to become the default; line up the next round.'
            : losingAll ? 'Every challenger is losing to the default.' : 'The leader is clear; more variants keep learning going.',
          command: `switchman brief ${pk}/${sk}`,
        });
      }
      const routedN = arms.reduce((a: number, x: any) => a + x.n, 0);
      const slotCfg = config.pages[pk]?.slots[sk];
      if (slotCfg && !slotCfg.personalize_by?.length && s.mode !== 'ab' && routedN >= 5000) {
        push({
          type: 'personalize', priority: 3, page: pk, slot: sk, auto: false,
          title: `Let ${pk}/${sk} learn per device`,
          why: `${routedN} routed visits is enough to learn separate winners; segments only split on strong evidence.`,
          command: `add "personalize_by": ["device"] to pages.${pk}.slots.${sk} and switchman push`,
        });
      }
    }
  }
  for (const d of report?.drift || []) {
    if (d.kind === 'paused') continue;
    push({ type: 'codify', priority: 2, page: d.page, slot: d.slot, auto: false, title: `Bring code in line with live: ${d.page}/${d.slot}`, why: d.message, command: 'edit markup + switchman.config.json, deploy, then switchman act reset' });
  }
  return out.sort((a, b) => a.priority - b.priority);
}
