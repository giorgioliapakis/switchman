import type { Config } from '@switchman/core';
import type { Store } from './store.ts';
import type { Act } from './ops.ts';

/**
 * Record what was learned when a variant is promoted or retired, so future variants
 * (written by agents or people) build on evidence instead of starting cold.
 */
export async function recordLearning(store: Store, site: string, report: any, config: Config, act: Act, now: number, actor: string) {
  if (act.action !== 'promote' && act.action !== 'retire') return null;
  const s = report?.pages?.[act.page!]?.slots?.[act.slot!];
  const arm = s?.arms?.find((a: any) => a.variant === act.variant);
  const def = s?.arms?.find((a: any) => a.default);
  const info = config.pages[act.page!]?.slots[act.slot!]?.variant_info?.[act.variant!] || {};
  const data = {
    result: act.action === 'promote' ? 'won' : 'lost',
    against: def?.variant ?? null,
    name: info.name, description: info.description, hypothesis: info.hypothesis, tags: info.tags || [], parent: info.parent,
    rate: arm?.rate ?? null, defaultRate: def?.rate ?? null, pbest: arm?.pbest ?? null, n: arm?.n ?? 0, conv: arm?.conv ?? 0,
    measured: arm?.measured ?? null,
    segments: Object.entries<number[]>(s?.alloc || {}).filter(([k]) => k !== '*').map(([k, v]) => ({ segment: k, share: v[s.arms.findIndex((a: any) => a.variant === act.variant)] })),
    note: act.note, actor,
  };
  const id = `${act.page}.${act.slot}.${act.variant}.${act.action}.${now}`;
  await store.addLearning(site, { id, at: now, page: act.page!, slot: act.slot!, variant: act.variant!, kind: act.action, data });
  return { id, ...data };
}
