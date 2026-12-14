import { pageEvents, type Config, type Policy } from '@switchman/core';
import type { Store } from './store.ts';

export interface Check { id: string; level: 'ok' | 'warn' | 'error'; message: string; fix?: string }

// χ² critical values at p = 0.001 for 1..10 degrees of freedom.
const CHI = [10.83, 13.82, 16.27, 18.47, 20.52, 22.46, 24.32, 26.12, 27.88, 29.59];

export function chiSquare(observed: number[], expectedShare: number[]): { chi2: number; df: number; mismatch: boolean } {
  const n = observed.reduce((a, b) => a + b, 0);
  const s = expectedShare.reduce((a, b) => a + b, 0);
  let chi2 = 0;
  observed.forEach((o, i) => { const e = (n * expectedShare[i]) / s; if (e > 0) chi2 += (o - e) ** 2 / e; });
  const df = observed.length - 1;
  return { chi2, df, mismatch: df >= 1 && chi2 > (CHI[Math.min(df, 10) - 1]) };
}

/** Is everything installed and recording correctly? Plain-language findings with fixes. */
export async function doctor(store: Store, site: string, now = Date.now()): Promise<Check[]> {
  const row = await store.site(site);
  if (!row) return [{ id: 'D01', level: 'error', message: `site "${site}" is not on this collector`, fix: 'switchman push' }];
  const config: Config = JSON.parse(row.config);
  const policy: Policy = JSON.parse(row.policy);
  const out: Check[] = [{ id: 'D01', level: 'ok', message: `site "${site}" registered, policy v${policy.version}` }];
  if (policy.off) out.push({ id: 'D02', level: 'warn', message: 'kill switch is ON: everyone sees defaults and nothing is recorded', fix: 'switchman kill --on' });

  const day = await store.pulse(site, now - 864e5);
  const week = await store.pulse(site, now - 7 * 864e5);
  const exDay = day.exposures.reduce((a, r) => a + r.n, 0);
  if (!exDay) out.push({ id: 'D03', level: 'error', message: 'no visits recorded in the last 24h', fix: 'put the snippet first in <head> on routed pages; check `switchman pulse` while loading a page; bots/webdriver are ignored' });
  else out.push({ id: 'D03', level: 'ok', message: `${exDay} slot exposures in the last 24h` });

  for (const [pk, p] of Object.entries(config.pages)) for (const sk of Object.keys(p.slots)) {
    if (!week.exposures.some((r) => r.page === pk && r.slot === sk)) {
      out.push({ id: 'D04', level: 'warn', message: `${pk}/${sk} recorded no visits in 7 days`, fix: `check the markup has data-sm-slot="${sk}" on a route of page "${pk}" (${p.routes.join(', ')})` });
    }
  }
  const events = new Set(Object.keys(config.pages).flatMap((pk) => pageEvents(config, pk)));
  for (const ev of events) {
    if (!week.conversions.some((c) => c.event === ev)) {
      out.push({ id: 'D05', level: exDay ? 'error' : 'warn', message: `objective "${ev}" not received in 7 days`, fix: `call switchman.track('${ev}') where it happens, or send it from your server` });
    }
  }
  for (const g of await store.gaps(site)) {
    if (g.to_ts >= now - 7 * 864e5) out.push({ id: 'D06', level: g.to_ts >= now - 3 * 3600e3 ? 'error' : 'warn', message: `tracking gap for "${g.event}" ${new Date(g.from_ts).toISOString()} → ${new Date(g.to_ts).toISOString()}: ${g.reason}`, fix: 'check the tracking call still fires (deploy, consent, ad-blocker, renamed event)' });
  }

  // Sample-ratio mismatch: the control should be ~P.control of visitors; fixed shares should match their weights.
  const cs = await store.controlShare(site, now - 7 * 864e5);
  if (cs && cs.visitors >= 500) {
    const r = chiSquare([cs.control, cs.visitors - cs.control], [policy.control, 1 - policy.control]);
    out.push(r.mismatch
      ? { id: 'D07', level: 'error', message: `control is ${(cs.control / cs.visitors * 100).toFixed(1)}% of visitors (expected ${(policy.control * 100).toFixed(0)}%): sample ratio mismatch`, fix: 'something drops or duplicates visits for one group (caching personalised HTML? a redirect? a consent tool?)' }
      : { id: 'D07', level: 'ok', message: `control share ${(cs.control / cs.visitors * 100).toFixed(1)}% (expected ${(policy.control * 100).toFixed(0)}%)` });
  }
  if (policy.holdout && cs.visitors >= 500) {
    const [row] = await store.sql.all<{ n:number }>("SELECT COUNT(DISTINCT vid) AS n FROM exposures WHERE site=? AND ts>=? AND how='H'", [site, now - 7*864e5]);
    const result = chiSquare([row.n, cs.visitors-row.n], [policy.holdout, 1-policy.holdout]);
    if (result.mismatch) out.push({ id:'D10', level:'error', message:'Original holdout sample ratio mismatch', fix:'Verify eligibility and deployment of the original on each route.' });
  }
  const splits = await store.splits(site, now - 7 * 864e5);
  for (const [pk, p] of Object.entries(policy.pages)) for (const [sk, S] of Object.entries(p.slots)) {
    if (!S.fixed || S.rules) continue;
    const live = S.variants.map((v, i) => ({ v, w: S.weights?.[i] ?? 1 })).filter((x) => !S.off?.includes(x.v) && x.w > 0);
    const obs = live.map((x) => splits.filter((r) => r.page === pk && r.slot === sk && r.how === 'F' && r.variant === x.v).reduce((a, r) => a + r.n, 0));
    if (obs.reduce((a, b) => a + b, 0) < 300) continue;
    const r = chiSquare(obs, live.map((x) => x.w));
    if (r.mismatch) out.push({ id: 'D08', level: 'error', message: `${pk}/${sk} fixed split is off (${live.map((x, i) => `${x.v}: ${obs[i]}`).join(', ')})`, fix: 'a variant may be missing from the markup on some routes, or failing to render' });
  }
  if (row.trained_at && now - row.trained_at > 3 * 3600e3) out.push({ id: 'D09', level: 'warn', message: `last trained ${Math.round((now - row.trained_at) / 3600e3)}h ago`, fix: 'is the collector cron running? (SWITCHMAN_TRAIN_MINUTES / wrangler cron)' });
  return out;
}
