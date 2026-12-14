import { opportunities, type Config } from '@switchman/core';
import type { VariantContent } from './content.ts';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

/**
 * A context pack for a coding agent (or a person) about to write new variants for a slot:
 * what's there, how each variant performs, what was learned before, and the rules.
 */
export function brief(o: { config: Config; page: string; slot: string; report: any; learnings: any[]; content: VariantContent[]; recommendations: any[] }): string {
  const { config, page, slot } = o;
  const cfg = config.pages[page]?.slots[slot];
  if (!cfg) throw new Error(`unknown slot ${page}/${slot}`);
  const s = o.report?.pages?.[page]?.slots?.[slot];
  const obj = config.pages[page].objective || config.objective;
  const lines: string[] = [];
  lines.push(`# Brief: ${page}/${slot}`, '');
  lines.push(`Objective: ${[obj.events].flat().join(', ')} within ${obj.window || '24h'}${obj.value ? ' (value per visit)' : ''}. Routes: ${config.pages[page].routes.join(', ')}.`);
  if (s) lines.push(`Mode: ${s.mode}. Leader: "${s.leader?.variant}" (P(best) ${pct(s.leader?.pbest ?? 0)}) since ${s.leader?.since?.slice(0, 10)}.${s.splits?.length ? ` Separate winners for: ${s.splits.join(', ')}.` : ''}`);
  const gain = o.report?.pages?.[page]?.lift;
  if (gain?.lift != null) lines.push(`Page gain vs control: ${gain.lift >= 0 ? '+' : ''}${pct(gain.lift)} (95% range ${pct(gain.lo)} to ${pct(gain.hi)}).`);
  const value = o.report?.pages?.[page]?.valueGain;
  if (value?.extra != null) lines.push(`Extra value vs control ${value.extra}${value.lo == null ? '' : ` (95% range ${value.lo} to ${value.hi})`}.`);
  const plan = opportunities(o.report ?? {}).find((x) => x.page === page && x.slot === slot)?.traffic;
  if (plan) lines.push(`Traffic for +${pct(plan.effect)} relative conversion lift in ${plan.days} days, including the default: ${plan.maxVariants} feasible variants. ${plan.reason}`);
  lines.push('', '## Current variants', '');
  for (const v of cfg.variants) {
    const a = s?.arms?.find((x: any) => x.variant === v);
    const info = cfg.variant_info?.[v] || {};
    const c = o.content.find((x) => x.slot === slot && x.variant === v);
    lines.push(`### ${v}${v === (s?.default ?? cfg.variants[0]) ? ' (default)' : ''}${a ? ` · ${a.label}` : ''}`);
    if (a) lines.push(`${a.n} visits, ${a.conv} conversions, ${pct(a.rate)} (95% ${pct(a.lo)} to ${pct(a.hi)}), P(best) ${pct(a.pbest)}, signal ${a.signal}, share ${pct(s.share[cfg.variants.indexOf(v)])}${a.measured ? `, measured vs default ${a.measured.diff >= 0 ? '+' : ''}${pct(a.measured.diff)}` : ''}.`);
    if (info.hypothesis || info.description) lines.push(`Idea: ${info.description || ''}${info.hypothesis ? ` Hypothesis: ${info.hypothesis}` : ''}`.trim());
    lines.push(c ? `Copy: "${c.text.slice(0, 400)}"` : '_(markup not found; pass --html <dir>)_', '');
  }
  const ls = o.learnings.filter((l) => l.slot === slot || (l.tags || []).some((t: string) => (cfg.variant_info ? Object.values(cfg.variant_info).flatMap((i) => i.tags || []) : []).includes(t)));
  if (ls.length) {
    lines.push('## What earlier rounds taught us', '');
    for (const l of ls.slice(0, 15)) lines.push(`- ${l.result === 'won' ? 'WON' : 'LOST'}: ${l.page}/${l.slot}:${l.variant}${l.description ? ` / ${l.description}` : ''}${l.hypothesis ? ` (hypothesis: ${l.hypothesis})` : ''}; ${l.rate != null ? pct(l.rate) : '?'} vs ${l.defaultRate != null ? pct(l.defaultRate) : '?'}${l.segments?.length ? `; segments: ${l.segments.map((x: any) => x.segment).join(', ')}` : ''}`);
    lines.push('');
  }
  const recs = o.recommendations.filter((r) => r.page === page && (!r.slot || r.slot === slot));
  if (recs.length) { lines.push('## Recommended now', ''); for (const r of recs) lines.push(`- ${r.title}: ${r.why} → \`${r.command}\``); lines.push(''); }
  lines.push('## Your task', '');
  if (plan && !plan.maxVariants) {
    lines.push('Check tracking and traffic before adding another variant. Revisit the test duration or effect size with `switchman simulate`.');
    return lines.join('\n');
  }
  lines.push('1. Propose one new challenger with a one-line hypothesis. Check current and previous variants first.',
    `2. Add each as a direct child of \`data-sm-slot="${slot}"\` with \`data-sm-variant="<key>" hidden\`, keeping roughly the default's size (no layout shift). Images inside: \`loading="lazy"\`.`,
    `3. Add the keys to \`pages.${page}.slots.${slot}.variants\` and describe them in \`variant_info\` (description, hypothesis, tags; \`parent\` if derived from an existing variant).`,
    '4. Don\'t change prices, legal terms or claims you can\'t back up without a human\'s sign-off. Match the site\'s voice.',
    '5. `switchman validate --html <dir>`, preview with `?sm=' + slot + ':<key>`, deploy, then `switchman push --html <dir>`.');
  return lines.join('\n');
}
