import { KEY_RE } from './codec.ts';
import type { Condition, DimensionDef, LiveState, Policy } from './types.ts';

/** switchman.config.json — the source of truth a site checks into its repo. */
export interface Objective { events: string | string[]; window?: string; value?: boolean; cap?: number }

export interface VariantInfo {
  name?: string;
  description?: string;
  hypothesis?: string;
  tags?: string[];
  /** Variant this one was derived from (same slot): gives a partial head start. */
  parent?: string;
  /** Expected relative lift vs the slot's pooled rate (e.g. 0.1): routing starts from it, evidence corrects it. */
  expect?: number;
}

export interface AutopilotConfig {
  /** Promote a variant automatically once it has clearly won (default false). */
  promote?: boolean;
  rollback?: boolean;
  /** Retire clear losers automatically (default false). */
  retire?: boolean;
  /** Evidence bar: conversions each side needs (default 100). */
  min_conversions?: number;
  /** A leader must hold this many days before promotion (default 7). */
  min_days?: number;
  /** P(best) needed to promote (default 0.95). */
  confidence?: number;
}

export interface Config {
  $schema?: string;
  site: string;
  collector?: string;
  objective: Objective;
  /** Extra events reported per variant; they never steer routing. */
  outcomes?: string[];
  funnel?: string[];
  /** Outcome events that must not get worse: "up" = higher is better (e.g. purchase), "down" = lower is better (e.g. refund). */
  guardrails?: Record<string, 'up' | 'down'>;
  dimensions?: Record<string, DimensionDef>;
  wait_ms?: number;
  autopilot?: AutopilotConfig;
  /** Optional outcome source plug-in (default: this collector). */
  source?: Record<string, unknown>;
  /** Optional connectors (e.g. stripe). Secrets come from env, never from here. */
  connectors?: Record<string, unknown>;
  holdout?: number;
  control?: number;
  explore?: number;
  visit_days?: number;
  lookback_days?: number;
  audiences?: Record<string, Condition>;
  pages: Record<string, {
    routes: string[];
    /** Page-specific objective (defaults to the site objective). */
    objective?: Objective;
    slots: Record<string, {
      original?: string;
      variants: string[];
      fixed_share?: number;
      weights?: Record<string, number>;
      only?: Condition;
      variant_rules?: Record<string, { only?: Condition; never?: Condition }>;
      personalize_by?: string[];
      floor?: number;
      cap?: number;
      variant_info?: Record<string, VariantInfo>;
    }>;
  }>;
}

export const DIMENSIONS = ['device', 'source', 'ad_network', 'campaign', 'visit', 'time_of_day', 'day_type', 'country'];
const DIM_FROM = /^(query|cookie|global|header|meta):[A-Za-z0-9_.$-]{1,64}$/;

export function parseWindow(w = '24h'): number {
  const m = /^(\d+)\s*(m|h|d)$/.exec(w.trim());
  if (!m) throw new Error(`bad window "${w}" (use e.g. 30m, 24h, 7d)`);
  return Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2] as 'm' | 'h' | 'd'];
}

const evs = (o: Objective): string[] => (Array.isArray(o.events) ? o.events : [o.events]);
export const objectiveEvents = (c: Config): string[] => evs(c.objective);
/** The objective that steers a page (page override, else the site objective). */
export const pageObjective = (c: Config, page: string): Objective => c.pages[page]?.objective || c.objective;
export const pageEvents = (c: Config, page: string): string[] => evs(pageObjective(c, page));

/** Validate a config; returns human-readable problems (empty = valid). */
export function validateConfig(c: Config): string[] {
  const e: string[] = [];
  const num = (v: unknown, lo: number, hi: number, name: string) => {
    if (v != null && (typeof v !== 'number' || v < lo || v > hi)) e.push(`${name} must be a number from ${lo} to ${hi}`);
  };
  if (!c || typeof c !== 'object') return ['config must be an object'];
  if (!c.site || !KEY_RE.test(c.site)) e.push('site must be 1-40 chars of A-Z a-z 0-9 _ -');
  if (!c.objective?.events || objectiveEvents(c).length === 0) e.push('objective.events is required');
  else if (objectiveEvents(c).length > 32) e.push('objective.events: at most 32 events');
  try { parseWindow(c.objective?.window); } catch (x) { e.push((x as Error).message); }
  num(c.holdout, 0, 0.5, 'holdout');
  num(c.lookback_days, 1, 3650, 'lookback_days');
  if ((c.holdout ?? 0) + (c.control ?? 0.1) >= 1) e.push('control and holdout must leave routed traffic');
  num(c.control, 0, 0.5, 'control');
  num(c.explore, 0, 1, 'explore');
  num(c.visit_days, 0.02, 30, 'visit_days');
  num(c.wait_ms, 0, 10000, 'wait_ms');
  const allEvents = new Set([...(c.objective?.events ? objectiveEvents(c) : []), ...(c.outcomes || [])]);
  for (const [g, dir] of Object.entries(c.guardrails || {})) {
    if (dir !== 'up' && dir !== 'down') e.push(`guardrails.${g} must be "up" or "down"`);
    if (!(c.outcomes || []).includes(g)) e.push(`guardrail "${g}" must also be listed in outcomes`);
  }
  if (c.funnel && (!Array.isArray(c.funnel) || c.funnel.length < 2 || c.funnel.length > 8 ||
      c.funnel.some(x => typeof x !== 'string' || !x || x.length > 64) || new Set(c.funnel).size !== c.funnel.length))
    e.push('funnel needs 2 to 8 unique events');
  if (c.funnel && c.source?.type === 'posthog') e.push('ordered funnel requires collector events');
  if (allEvents.size > 32) e.push('at most 32 events across objective and outcomes');
  const dims = Object.keys(c.dimensions || {});
  if (dims.length > 16) e.push('dimensions: at most 16');
  for (const [k, d] of Object.entries(c.dimensions || {})) {
    if (!KEY_RE.test(k)) e.push(`dimension "${k}": key must match ${KEY_RE}`);
    if (DIMENSIONS.includes(k)) e.push(`dimension "${k}" shadows a built-in dimension`);
    if (!d || typeof d.from !== 'string' || !DIM_FROM.test(d.from)) e.push(`dimension "${k}": from must be query:|cookie:|global:|header:|meta:<name>`);
    if (d?.levels && (!Array.isArray(d.levels) || d.levels.length > 32)) e.push(`dimension "${k}": levels must be a list of at most 32 values`);
  }
  if (c.autopilot) {
    for (const name of ['promote','retire','rollback'] as const)
      if (c.autopilot[name] != null && typeof c.autopilot[name] !== 'boolean') e.push(`autopilot.${name} must be a boolean`);
    num(c.autopilot.confidence, 0.5, 0.9999, 'autopilot.confidence');
    num(c.autopilot.min_conversions, 1, 1e9, 'autopilot.min_conversions');
    num(c.autopilot.min_days, 0, 365, 'autopilot.min_days');
  }
  if (!c.pages || !Object.keys(c.pages).length) e.push('pages: declare at least one page');
  for (const [pk, p] of Object.entries(c.pages || {})) {
    if (!KEY_RE.test(pk)) e.push(`page "${pk}": key must match ${KEY_RE}`);
    if (!Array.isArray(p.routes) || !p.routes.length) e.push(`page "${pk}": routes is required`);
    if (p.objective) { try { parseWindow(p.objective.window); } catch (x) { e.push(`page "${pk}": ${(x as Error).message}`); } if (!p.objective.events || !evs(p.objective).length) e.push(`page "${pk}": objective.events is required`); }
    if (Array.isArray(p.routes)) for (const r of p.routes) if (typeof r !== 'string' || !r.startsWith('/')) e.push(`page "${pk}": route "${r}" must start with /`);
    for (const [sk, s] of Object.entries(p.slots || {})) {
      const at = `${pk}/${sk}`;
      if (!KEY_RE.test(sk)) e.push(`slot "${at}": key must match ${KEY_RE}`);
      if (!Array.isArray(s.variants) || s.variants.length < 2) e.push(`slot "${at}": needs at least 2 variants (first is the default)`);
      else {
        if (new Set(s.variants).size !== s.variants.length) e.push(`slot "${at}": duplicate variant keys`);
        for (const v of s.variants) if (!KEY_RE.test(v)) e.push(`slot "${at}": variant "${v}" must match ${KEY_RE}`);
        if (s.variants.length > 100) e.push(`slot "${at}": at most 100 variants`);
      }
      if (c.holdout && (!s.original || !s.variants?.includes(s.original) || s.variant_rules?.[s.original])) e.push(`slot "${at}" requires an unrestricted original variant when holdout is enabled`);
      num(s.fixed_share, 0, 1, `slot "${at}" fixed_share`);
      num(s.floor, 0, 0.5, `slot "${at}" floor`);
      num(s.cap, 0.05, 1, `slot "${at}" cap`);
      for (const w of Object.keys(s.weights || {})) if (!s.variants?.includes(w)) e.push(`slot "${at}": weights names unknown variant "${w}"`);
      for (const w of Object.keys(s.variant_rules || {})) if (!s.variants?.includes(w)) e.push(`slot "${at}": variant_rules names unknown variant "${w}"`);
      if ((s.personalize_by || []).length > 4) e.push(`slot "${at}": personalize_by takes at most 4 dimensions`);
      for (const d of s.personalize_by || []) if (!DIMENSIONS.includes(d) && !dims.includes(d)) e.push(`slot "${at}": unknown dimension "${d}" (known: ${[...DIMENSIONS, ...dims].join(', ')})`);
      for (const [v, info] of Object.entries(s.variant_info || {})) {
        if (!s.variants?.includes(v)) e.push(`slot "${at}": variant_info names unknown variant "${v}"`);
        if (info.parent && !s.variants?.includes(info.parent)) e.push(`slot "${at}": "${v}" parent "${info.parent}" is not a variant of this slot`);
        if (info.parent === v) e.push(`slot "${at}": "${v}" cannot be its own parent`);
        num(info.expect, -0.9, 5, `slot "${at}" variant_info.${v}.expect`);
      }
    }
  }
  if (c.source != null) {
    const src = c.source as Record<string, unknown>;
    if (typeof src !== 'object' || !['collector', 'posthog'].includes(String(src.type))) e.push('source.type must be "collector" or "posthog"');
    else if (src.type === 'posthog') {
      if (typeof src.host !== 'string' || !/^https?:\/\//.test(src.host)) e.push('source.host must be an http(s) URL (e.g. https://us.posthog.com)');
      if (src.project_id == null) e.push('source.project_id is required');
      if ('api_key' in src) e.push('source.api_key must not be in the config; set SWITCHMAN_POSTHOG_API_KEY on the collector');
    }
  }
  const stripe = (c.connectors as any)?.stripe;
  if (stripe && ('secret' in stripe || 'webhook_secret' in stripe)) e.push('connectors.stripe secrets must not be in the config; set SWITCHMAN_STRIPE_WEBHOOK_SECRET on the collector');
  for (const k of Object.keys(c as object)) {
    if (!['$schema', 'site', 'collector', 'objective', 'outcomes', 'funnel', 'guardrails', 'dimensions', 'wait_ms', 'autopilot', 'source', 'connectors', 'holdout', 'control', 'explore', 'visit_days', 'lookback_days', 'audiences', 'pages'].includes(k)) {
      e.push(`unknown field "${k}"`);
    }
  }
  return e;
}

/** Compile a config into the public policy (allocations are filled in by training). */
export function compilePolicy(c: Config, prev?: Policy, state: LiveState = {}, retraining = false): Policy {
  const pages: Policy['pages'] = {};
  for (const [pk, p] of Object.entries(c.pages)) {
    pages[pk] = { routes: p.routes, slots: {} };
    for (const [sk, s] of Object.entries(p.slots || {})) {
      const rules: Record<string, Condition> = {};
      for (const [v, r] of Object.entries(s.variant_rules || {})) {
        const parts: Condition[] = [];
        if (r.only) parts.push(r.only);
        if (r.never) parts.push({ not: r.never });
        if (parts.length) rules[v] = parts.length === 1 ? parts[0] : { all: parts };
      }
      const key = `${pk}.${sk}`;
      const off = [...(state.paused?.[key] || []), ...(state.retired?.[key] || [])].filter((v) => s.variants.includes(v));
      const promoted = state.promoted?.[key];
      const ver: Record<string, string> = {};
      for (const v of s.variants) { const h = state.versions?.[`${key}.${v}`]; if (h) ver[v] = h; }
      const old = prev?.pages[pk]?.slots[sk];
      const guarded = retraining ? [] : old?.guarded?.filter(v => s.variants.includes(v)) ?? [];
      off.push(...guarded);
      const sameArms = old && old.variants.join() === s.variants.join();
      pages[pk].slots[sk] = {
        variants: s.variants,
        ...(c.holdout ? { original: s.original } : {}),
        ...(s.fixed_share ? { fixed: s.fixed_share } : {}),
        ...(s.weights ? { weights: s.variants.map((v) => s.weights![v] ?? 0) } : {}),
        ...(s.only ? { only: s.only } : {}),
        ...(Object.keys(rules).length ? { rules } : {}),
        ...(s.personalize_by?.length ? { by: s.personalize_by } : {}),
        ...(sameArms && old.alloc ? { alloc: old.alloc } : {}),
        ...(promoted && promoted !== s.variants[0] && s.variants.includes(promoted) ? { d: promoted } : {}),
        ...(guarded.length ? { guarded } : {}),
        ...(off.length ? { off: [...new Set(off)] } : {}),
        ...(Object.keys(ver).length ? { ver } : {}),
      };
    }
  }
  return {
    site: c.site,
    version: (prev?.version ?? 0) + 1,
    generated: new Date().toISOString(),
    ...(c.holdout ? { holdout: c.holdout } : {}),
    control: c.control ?? 0.1,
    explore: c.explore ?? 0.05,
    visitDays: c.visit_days ?? 7,
    ...(prev?.off ? { off: true } : {}),
    ...(c.audiences ? { audiences: c.audiences } : {}),
    ...(c.dimensions ? { dims: c.dimensions } : {}),
    ...(c.wait_ms ? { wait: c.wait_ms } : {}),
    pages,
  };
}
