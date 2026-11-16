import {
  compare, compilePolicy, emptyArm, lift, pageEvents, pageObjective, parseWindow, segKey, summarize, trainSlot,
  type Arm, type Config, type LiveState, type Policy, type Prior, type SlotData,
} from '@switchman/core';
import type { OutcomeRow, Store } from './store.ts';
import { detectGaps, inGap } from './gaps.ts';
import { drift, type Meta } from './ops.ts';

const DAY = 864e5;

/** Anything that can supply exposure→outcome rows (the collector by default; PostHog etc. via plug-ins). */
export interface OutcomeSource {
  outcomes(site: string, from: number, until: number, events: string[], windowMs: number, serverValueOnly: boolean, pages?: string[]): Promise<OutcomeRow[]>;
}

const add = (a: Arm, conv: number, value: number, cap: number, w = 1) => {
  const v = Math.min(value, cap);
  a.n += w;
  if (conv > 0) { a.conv += w; a.value += w * v; a.value2 += w * v * v; }
};

/** Data from an older content version of a variant counts half: edits build on what it showed. */
const OLD_VERSION_WEIGHT = 0.5;
const ROUTED = new Set(['B', 'E', 'F', 'U']);
const RANDOMISED = new Set(['E', 'F', 'U']);

export interface TrainOptions { source?: OutcomeSource; autoGaps?: boolean }

/** Retrain one site: outcomes -> per-slot Thompson allocations + a full report. */
export async function trainSite(store: Store, site: string, now = Date.now(), o: TrainOptions = {}) {
  const row = await store.site(site);
  if (!row) throw new Error(`unknown site ${site}`);
  const source: OutcomeSource = o.source || store;
  const config: Config = JSON.parse(row.config);
  const prev: Policy = JSON.parse(row.policy);
  const state: LiveState = JSON.parse(row.state || '{}');
  const meta: Meta = JSON.parse(row.meta || '{}');
  const from = now - (config.lookback_days ?? 30) * DAY;

  const policy = compilePolicy(config, prev, state);
  policy.version = prev.version + 1;

  // Tracking gaps: detected per distinct objective, plus any recorded manually.
  if (o.autoGaps !== false) {
    const seen = new Set<string>();
    for (const pk of Object.keys(config.pages)) {
      const ev = pageEvents(config, pk);
      if (seen.has(ev.join(','))) continue;
      seen.add(ev.join(','));
      for (const g of await detectGaps(store, site, ev, from, now - parseWindow(pageObjective(config, pk).window))) await store.addGap(site, g);
    }
  }
  const gaps = await store.gaps(site);

  const report: any = {
    site, version: policy.version, trainedAt: new Date(now).toISOString(), pages: {},
    gaps: gaps.map((g) => ({ ...g, from: new Date(g.from_ts).toISOString(), to: new Date(g.to_ts).toISOString() })),
    state, drift: drift(config, state),
  };
  // Back-compat summary fields for the first page's objective.
  const firstObj = pageObjective(config, Object.keys(config.pages)[0]);
  report.windowMs = parseWindow(firstObj.window);
  report.valued = !!firstObj.value;
  meta.leaders ||= {};

  for (const [pk, page] of Object.entries(policy.pages)) {
    const obj = pageObjective(config, pk);
    const events = pageEvents(config, pk);
    const windowMs = parseWindow(obj.window);
    const valued = !!obj.value;
    const cap = obj.cap ?? Infinity;
    const eraStart = meta.eras?.[pk] ?? 0;
    const rows = (await source.outcomes(site, from, now - windowMs, events, windowMs, true, [pk]))
      .filter((r) => r.page === pk && !inGap(gaps, events, r.ts));

    const slots: Record<string, SlotData> = {};
    const measured: Record<string, Arm[]> = {};
    const firstSeen: Record<string, number> = {};
    const units: Record<string, { control: boolean; conv: number; value: number; ts: number }> = {};
    for (const r of rows) {
      const u = (units[`${r.vid}|${r.visit}`] ||= { control: r.how === 'C', conv: 0, value: 0, ts: r.ts });
      u.conv = Math.max(u.conv, r.conv);
      u.value = Math.max(u.value, r.value);
      u.ts = Math.min(u.ts, r.ts);
      const S = page.slots[r.slot];
      if (!S || !ROUTED.has(r.how)) continue;
      const i = S.variants.indexOf(r.variant);
      if (i < 0) continue;
      const key = `${pk}.${r.slot}`;
      firstSeen[`${key}.${r.variant}`] = Math.min(firstSeen[`${key}.${r.variant}`] ?? Infinity, r.ts);
      const cur = S.ver?.[r.variant];
      const w = cur && r.ver && r.ver !== cur ? OLD_VERSION_WEIGHT : 1;
      const d = (slots[key] ||= { variants: S.variants, all: S.variants.map(emptyArm), segs: {} });
      add(d.all[i], r.conv, r.value, cap, w);
      if (RANDOMISED.has(r.how)) add(((measured[key] ||= S.variants.map(emptyArm)))[i], r.conv, r.value, cap);
      if (S.by?.length) add(((d.segs[segKey(S.by, JSON.parse(r.ctx))] ||= S.variants.map(emptyArm)))[i], r.conv, r.value, cap, w);
    }

    // Secondary outcomes (reported; guardrails can hold a variant at its floor).
    const outcome: Record<string, Record<string, Arm[]>> = {};
    for (const ev of config.outcomes || []) {
      const orows = await source.outcomes(site, from, now - windowMs, [ev], windowMs, true, [pk]);
      for (const r of orows) {
        const S = page.slots[r.slot];
        if (r.page !== pk || !S || !ROUTED.has(r.how) || inGap(gaps, [ev], r.ts)) continue;
        const i = S.variants.indexOf(r.variant);
        if (i < 0) continue;
        add((((outcome[ev] ||= {})[`${pk}.${r.slot}`] ||= S.variants.map(emptyArm)))[i], r.conv, r.value, Infinity);
      }
    }

    const pr: any = (report.pages[pk] = { objective: { events, window: obj.window || '24h', value: valued }, slots: {}, scorecards: [] });
    for (const [sk, S] of Object.entries(page.slots)) {
      const key = `${pk}.${sk}`;
      const cfg = config.pages[pk].slots[sk];
      const d = slots[key] || { variants: S.variants, all: S.variants.map(emptyArm), segs: {} };
      const def = S.d || S.variants[0];
      const di = S.variants.indexOf(def);
      const nAll = d.all.reduce((a, x) => a + x.n, 0), cAll = d.all.reduce((a, x) => a + x.conv, 0);
      const pooledRate = (cAll + 1) / (nAll + 2);

      // Priors: expectations and parent warm starts.
      const priors: (Prior | undefined)[] = S.variants.map((v) => {
        const info = cfg.variant_info?.[v];
        if (info?.parent) {
          const pi = S.variants.indexOf(info.parent);
          const pa = d.all[pi];
          if (pa && pa.n >= 50) return { mean: (pa.conv + 1) / (pa.n + 2), strength: Math.min(100, 0.2 * pa.n) };
        }
        if (info?.expect) return { mean: pooledRate * (1 + info.expect), strength: 50 };
        return undefined;
      });

      // Guardrails: a variant that clearly makes a protected outcome worse is held at the floor.
      const guard: Record<string, Record<string, ReturnType<typeof compare>>> = {};
      const capped = S.variants.map(() => false);
      for (const [ev, dir] of Object.entries(config.guardrails || {})) {
        const arms = outcome[ev]?.[key];
        if (!arms) continue;
        S.variants.forEach((v, i) => {
          if (i === di) return;
          const c = compare(arms[di], arms[i]);
          (guard[v] ||= {})[ev] = c;
          const harmed = dir === 'up' ? c.pBetter <= 0.05 : c.pBetter >= 0.95;
          if (harmed && arms[i].n >= 200 && arms[di].n >= 200) capped[i] = true;
        });
      }

      const off = S.variants.map((v) => !!S.off?.includes(v));
      const m = trainSlot(d, { valued, floor: cfg.floor, cap: cfg.cap, priors, capped, off });
      S.alloc = m.alloc;

      const f = S.fixed || 0;
      const w = S.weights && S.weights.some((x) => x > 0) ? S.weights : S.variants.map(() => 1);
      const wl = w.map((x, i) => (off[i] ? 0 : x));
      const ws = wl.reduce((a, b) => a + b, 0) || 1;
      const share = m.alloc['*'].map((x, i) => Math.round((f * (wl[i] / ws) + (1 - f) * x) * 1e4) / 1e4);

      const retired = state.retired?.[key] || [], paused = state.paused?.[key] || [];
      const ma = measured[key];
      const arms = summarize(d, m).map((a, i) => {
        const v = S.variants[i];
        const label = retired.includes(v) ? 'retired' : paused.includes(v) ? 'paused' : capped[i] ? 'guarded'
          : priors[i] && a.n < 50 ? 'prior' : a.n < 100 ? 'new' : a.pbest >= 0.8 && a.signal >= 50 ? 'favored'
          : a.pbest < 0.05 && a.signal >= 50 ? 'losing' : 'learning';
        const outs: Record<string, { n: number; conv: number; rate: number }> = {};
        for (const ev of config.outcomes || []) {
          const x = outcome[ev]?.[key]?.[i];
          if (x) outs[ev] = { n: Math.round(x.n), conv: Math.round(x.conv), rate: x.n ? x.conv / x.n : 0 };
        }
        return {
          ...a, label, default: v === def, markupDefault: i === 0,
          info: cfg.variant_info?.[v],
          measured: ma && i !== di && ma[i].n > 0 && ma[di].n > 0 ? compare(ma[di], ma[i]) : null,
          outcomes: outs, guardrails: guard[v] || {},
        };
      });

      // Leader tracking (for "has held the lead for N days").
      const top = m.pbest.indexOf(Math.max(...m.pbest));
      const L = meta.leaders[key];
      meta.leaders[key] = L && L.v === S.variants[top] ? { ...L, pbest: m.pbest[top] } : { v: S.variants[top], since: now, pbest: m.pbest[top] };

      pr.slots[sk] = {
        mode: f >= 1 ? 'ab' : f > 0 ? 'mixed' : 'bandit',
        splits: Object.keys(m.alloc).filter((k) => k !== '*'),
        share, alloc: m.alloc, arms, default: def,
        leader: { variant: meta.leaders[key].v, since: new Date(meta.leaders[key].since).toISOString(), pbest: meta.leaders[key].pbest },
      };

      // Scorecards: variants new (or newly edited) in the last 14 days, measured on randomised traffic.
      for (const a of arms) {
        const fs = firstSeen[`${key}.${a.variant}`];
        if (!a.default && fs && now - fs < 14 * DAY) {
          pr.scorecards.push({ slot: sk, variant: a.variant, since: new Date(fs).toISOString(), vsDefault: a.measured, rate: a.rate, n: a.n, label: a.label });
        }
      }
    }

    // Routed vs control: the proof routing pays. Current era (since defaults last changed) and all-time.
    const routed = emptyArm(), control = emptyArm(), routedAll = emptyArm(), controlAll = emptyArm();
    const days: Record<number, { routed: Arm; control: Arm }> = {};
    for (const u of Object.values(units)) {
      add(u.control ? controlAll : routedAll, u.conv, u.value, cap);
      if (u.ts < eraStart) continue;
      add(u.control ? control : routed, u.conv, u.value, cap);
      const day = Math.floor(u.ts / DAY);
      const b = (days[day] ||= { routed: emptyArm(), control: emptyArm() });
      add(u.control ? b.control : b.routed, u.conv, u.value, cap);
    }
    pr.lift = lift(routed, control);
    pr.liftAllTime = lift(routedAll, controlAll);
    pr.era = { start: eraStart ? new Date(eraStart).toISOString() : null };
    if (valued) {
      const vpv = (a: Arm) => (a.n ? a.value / a.n : 0);
      pr.valueGain = { routedVpv: vpv(routed), controlVpv: vpv(control), extra: Math.round((vpv(routed) - vpv(control)) * routed.n * 100) / 100 };
    }
    let cum = 0;
    pr.series = Object.keys(days).map(Number).sort().map((day) => {
      const b = days[day];
      const cr = b.control.n ? b.control.conv / b.control.n : 0;
      cum += b.routed.conv - cr * b.routed.n;
      return { day: new Date(day * DAY).toISOString().slice(0, 10), routed: { n: b.routed.n, conv: b.routed.conv }, control: { n: b.control.n, conv: b.control.conv }, cumulativeGain: Math.round(cum * 10) / 10 };
    });
  }

  await store.putTrained(site, JSON.stringify(policy), JSON.stringify(report), now);
  await store.putMeta(site, JSON.stringify(meta));
  return { policy, report, config, meta };
}
