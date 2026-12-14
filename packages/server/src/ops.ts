import { compilePolicy, type Config, type LiveState, type Policy } from '@switchman/core';
import type { Store } from './store.ts';

export type ActName = 'pause' | 'resume' | 'promote' | 'retire' | 'revert' | 'reset';
export interface Act { action: ActName; page?: string; slot?: string; variant?: string; version?: number; note?: string }

export interface Meta {
  leaders?: Record<string, { v: string; since: number; pbest: number }>;
  /** Start of the current era per page (last time its defaults changed). */
  eras?: Record<string, number>;
  baseline?: Record<string, { key: string; since: number }>;
  lastReport?: unknown;
}

export class ActError extends Error {}

const uniq = (xs: string[]) => [...new Set(xs)];

/**
 * Apply a live change without a deploy. Returns the new policy; takes effect as caches
 * refresh (script max-age 60s, edge policy TTL 60s).
 */
export async function applyAct(store: Store, site: string, act: Act, now: number, actor = 'api') {
  const row = await store.site(site);
  if (!row) throw new ActError(`unknown site ${site}`);
  const config: Config = JSON.parse(row.config);
  const prev: Policy = JSON.parse(row.policy);
  let state: LiveState = JSON.parse(row.state || '{}');
  const meta: Meta = JSON.parse(row.meta || '{}');
  const key = `${act.page}.${act.slot}`;
  const slotCfg = act.page && act.slot ? config.pages[act.page]?.slots[act.slot] : undefined;
  const needSlot = () => {
    if (!slotCfg) throw new ActError(`unknown slot ${act.page}/${act.slot}`);
    if (act.action !== 'reset' && (!act.variant || !slotCfg.variants.includes(act.variant))) throw new ActError(`unknown variant "${act.variant}" in ${act.page}/${act.slot}`);
  };
  const logicalDefault = () => state.promoted?.[key] || slotCfg!.variants[0];
  const list = (m: Record<string, string[]> | undefined) => m?.[key] || [];
  const set = (name: 'paused' | 'retired', xs: string[]) => {
    state[name] = { ...(state[name] || {}) };
    if (xs.length) state[name]![key] = uniq(xs); else delete state[name]![key];
  };

  if (config.holdout && (act.action === 'pause' || act.action === 'retire') && slotCfg?.original === act.variant)
    throw new ActError('cannot disable the holdout original');
  let reason = '';
  switch (act.action) {
    case 'pause':
      needSlot();
      if (act.variant === logicalDefault()) throw new ActError('the default cannot be paused; promote another variant first');
      set('paused', [...list(state.paused), act.variant!]);
      reason = `pause ${key}.${act.variant}`;
      break;
    case 'resume':
      needSlot();
      if (list(state.retired).includes(act.variant!)) throw new ActError(`"${act.variant}" is retired; retired variants stay off (re-add it under a new key)`);
      set('paused', list(state.paused).filter((v) => v !== act.variant));
      reason = `resume ${key}.${act.variant}`;
      break;
    case 'retire':
      needSlot();
      if (act.variant === logicalDefault()) throw new ActError('the default cannot be retired; promote another variant first');
      set('retired', [...list(state.retired), act.variant!]);
      set('paused', list(state.paused).filter((v) => v !== act.variant));
      reason = `retire ${key}.${act.variant}`;
      break;
    case 'promote':
      needSlot();
      if (prev.pages[act.page!]?.slots[act.slot!]?.guarded?.includes(act.variant!)) throw new ActError('variant is guarded');
      if (list(state.retired).includes(act.variant!)) throw new ActError(`"${act.variant}" is retired`);
      state.promoted = { ...(state.promoted || {}), [key]: act.variant! };
      if (act.variant === slotCfg!.variants[0]) delete state.promoted[key];
      set('paused', list(state.paused).filter((v) => v !== act.variant));
      meta.eras = { ...(meta.eras || {}), [act.page!]: now };
      reason = `promote ${key}.${act.variant}`;
      break;
    case 'reset':
      if (!slotCfg) throw new ActError(`unknown slot ${act.page}/${act.slot}`);
      for (const k of ['paused', 'retired'] as const) if (state[k]) delete state[k]![key];
      if (state.promoted) delete state.promoted[key];
      reason = `reset ${key} to code`;
      break;
    case 'revert': {
      if (!act.version) throw new ActError('revert needs a version (see history)');
      const pub = await store.publication(site, act.version);
      if (!pub) throw new ActError(`no publication v${act.version}`);
      const versions = state.versions;
      state = { ...JSON.parse(pub.state), versions };
      reason = `revert to v${act.version}`;
      break;
    }
    default:
      throw new ActError(`unknown action "${(act as Act).action}"`);
  }
  if (act.note) reason += ` (${act.note})`;
  const policy = compilePolicy(config, prev, state);
  for (const [page, p] of Object.entries(policy.pages)) for (const [slot, s] of Object.entries(p.slots)) {
    const before = prev.pages[page]?.slots[slot];
    if ((before?.d || before?.variants[0]) !== (s.d || s.variants[0])) meta.eras = { ...meta.eras, [page]: now };
    const key = page + '.' + slot;
    if (s.original && (state.paused?.[key]?.includes(s.original) || state.retired?.[key]?.includes(s.original))) throw new ActError('cannot disable the holdout original');
  }
  await store.putState(site, JSON.stringify(state));
  await store.putMeta(site, JSON.stringify(meta));
  await store.putPolicy(site, JSON.stringify(policy));
  await store.publish(site, policy.version, now, actor, reason, JSON.stringify(state));
  return { policy, state, reason };
}

/** Drift: places where what's live differs from the code (and how to reconcile). */
export function drift(config: Config, state: LiveState) {
  const out: { page: string; slot: string; kind: string; message: string }[] = [];
  for (const [pk, p] of Object.entries(config.pages)) for (const [sk, s] of Object.entries(p.slots)) {
    const key = `${pk}.${sk}`;
    const pr = state.promoted?.[key];
    if (pr && pr !== s.variants[0] && s.variants.includes(pr)) {
      out.push({ page: pk, slot: sk, kind: 'promoted', message: `"${pr}" is the live default; in code, make it the first variant (and the visible one in markup), then \`switchman act reset ${pk}/${sk}\`` });
    }
    for (const v of state.retired?.[key] || []) if (s.variants.includes(v)) {
      out.push({ page: pk, slot: sk, kind: 'retired', message: `"${v}" is retired; remove it from the markup and config` });
    }
    for (const v of state.paused?.[key] || []) if (s.variants.includes(v)) {
      out.push({ page: pk, slot: sk, kind: 'paused', message: `"${v}" is paused live` });
    }
  }
  return out;
}
