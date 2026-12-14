import { opportunities, type Assign } from '@switchman/core';
import type { Check } from './doctor.ts';

interface Details {
  health: Check[];
  input: Record<string, string>;
  choices: Record<string, Assign>;
  history: { at: number; version: number; actor: string; reason: string }[];
  learnings: { at: string; page: string; slot: string; variant: string; kind: string; hypothesis?: string }[];
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const signed = (x: number, d = 1) => `${x >= 0 ? '+' : ''}${pct(x, d)}`;

/** Cumulative measured gain as a tiny inline SVG line. */
function spark(series: { cumulativeGain: number }[]): string {
  if (!series?.length) return '';
  const ys = series.filter(s => s.cumulativeGain != null).map((s) => s.cumulativeGain);
  if (!ys.length) return '';
  const lo = Math.min(0, ...ys), hi = Math.max(1, ...ys), w = 220, h = 36;
  const pts = ys.map((y, i) => `${(i / Math.max(1, ys.length - 1)) * w},${h - ((y - lo) / (hi - lo)) * h}`).join(' ');
  const zero = h - ((0 - lo) / (hi - lo)) * h;
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-label="cumulative extra conversions"><line x1="0" x2="${w}" y1="${zero}" y2="${zero}" stroke="#ddd"/><polyline fill="none" stroke="#222" stroke-width="1.5" points="${pts}"/></svg>`;
}

/** A deliberately small, dependency-free HTML dashboard. */
export function dashboard(report: any, totals: { exposures: number; conversions: number }, site: string, recs: any[] = [], details?: Details): string {
  const ranked = opportunities(report || {});
  const insight = ranked.map(x => `<article><b>${esc(x.page)} / ${esc(x.slot)}</b>
    <p>${x.missed} of ${x.n} visits without a conversion</p>
    ${x.outcomes.map(o => `<small>${esc(o.event)} · ${o.conv}/${o.n}</small> `).join('')}
    <p>${esc(x.next)}</p><small>${x.traffic.daysForTwo ? x.traffic.daysForTwo + ' days at equal allocation for a 20% relative change' : ''}</small></article>`).join('');
  const reason = { H: 'Original holdout', C: 'Current control', B: 'Adaptive allocation', F: 'Fixed split', D: 'Ineligible', U: 'Uniform', E: 'Exploration' };
  const tools = details ? `<section id="visitors"><h2>Visitor simulator</h2>
    <form method="post" action="#visitors">${Object.entries(details.input).map(([k,v]) =>
      `<label>${esc(k)}<input name="${esc(k)}" maxlength="64" required value="${esc(v)}"></label>`).join('')}<button>Simulate</button></form>
    <p>${Object.entries(details.choices).map(([k,v]) => `<b>${esc(k)} / ${esc(v.v)}</b> · ${reason[v.h]}`).join('<br>') || 'No active decision'}</p></section>
    <section id="health"><h2>Health</h2>${details.health.map(c => `<p class="${c.level}"><b>${c.id}</b> · ${esc(c.message)} ${esc(c.fix)}</p>`).join('')}</section>
    <section id="learnings"><h2>Learnings</h2><input type="search" aria-label="Search learnings" placeholder="Search learnings" id="search">
    <div>${details.learnings.map(l => `<p>${esc(l.at.slice(0,10))} · <b>${esc(l.kind)} ${esc(l.page)}/${esc(l.slot)}:${esc(l.variant)}</b> ${esc(l.hypothesis)}</p>`).join('') || 'No decisions yet'}</div></section>
    <section id="activity"><h2>Activity</h2>${details.history.map(h => `<p><small>${new Date(h.at).toISOString().slice(0,16)} · v${h.version}</small> · ${esc(h.actor)} · ${esc(h.reason)}</p>`).join('')}</section>` : '';
  const next = recs.length
    ? `<h2>Next</h2><ol class="next">${recs.slice(0, 8).map((r) => `<li><b>${esc(r.title)}</b>${r.auto ? ' <small>(autopilot)</small>' : ''}<br><small>${esc(r.why)}</small><br><code>${esc(r.command)}</code></li>`).join('')}</ol>`
    : '';
  const issues = [
    ...(report?.gaps || []).map((g: any) => `<li>Tracking gap <b>${esc(g.event)}</b> ${esc(g.from)} → ${esc(g.to)} <small>${esc(g.reason)}</small></li>`),
    ...(report?.drift || []).map((d: any) => `<li>${esc(d.page)}/${esc(d.slot)}: ${esc(d.message)}</li>`),
  ];
  const body = !report?.pages
    ? '<p>No training run yet.</p>'
    : Object.entries<any>(report.pages).map(([pk, p]) => {
        const l = p.lift;
        const value = (g: any) => !g ? '' : g.extra == null ? '<p>Insufficient value data</p>' :
          `<p>Incremental value <strong>${g.extra.toFixed(2)}</strong> · 95% range ${g.lo} to ${g.hi}</p><small>Value per visit ${g.routedVpv.toFixed(2)} vs ${g.controlVpv.toFixed(2)}</small>`;
        const head = `<h2>${esc(pk)} <small>objective: ${esc(p.objective?.events?.join(', '))} within ${esc(p.objective?.window)}</small></h2>
        <div class="lift"><div>Measured gain vs control${p.era?.start ? ` since ${esc(p.era.start.slice(0, 10))}` : ''}: ${l.lift == null ? '<b>Insufficient data</b>' : `<b>${signed(l.lift)}</b>
        <small>(95% range ${signed(l.lo)} to ${signed(l.hi)}, P(better) ${pct(l.pBetter, 0)}) · routed ${l.routed.conv}/${l.routed.n} · control ${l.control.conv}/${l.control.n} · ~${l.extra} extra conversions</small>`}
        ${value(p.valueGain)}</div>${spark(p.series)}</div>
        ${p.permanent ? `<p>Original holdout · ${p.permanent.lift == null ? 'Insufficient data' : signed(p.permanent.lift) + ' since baseline'} · through ${esc(p.permanent.through.slice(0,10))}</p>${value(p.permanent.valueGain)}` : ''}`;
        const cards = p.scorecards?.length
          ? `<p class="cards">${p.scorecards.map((s: any) => `<span>new: <b>${esc(s.slot)}:${esc(s.variant)}</b> ${s.vsDefault ? `${signed(s.vsDefault.diff)} vs default (measured, P ${pct(s.vsDefault.pBetter, 0)})` : 'collecting'}</span>`).join('')}</p>` : '';
        const slots = Object.entries<any>(p.slots).map(([sk, s]) => `
          <h3>${esc(sk)} <small>${s.mode === 'ab' ? 'fixed A/B split' : s.mode === 'mixed' ? 'bandit + fixed share' : 'bandit'}${s.splits.length ? ' · own split for ' + s.splits.map(esc).join(', ') : ''}</small></h3>
          <div class="scroll"><table><tr><th>variant</th><th>label</th><th>visits</th><th>conv</th><th>rate (95% range)</th>${p.objective?.value ? '<th>value/visit</th>' : ''}<th>vs default (measured)</th><th>P(best)</th><th>Expected loss / visit</th><th>signal</th><th>share now</th></tr>
          ${s.arms.map((a: any, i: number) => `<tr class="${esc(a.label)}"><td>${esc(a.variant)}${a.default ? ' <small>default</small>' : ''}${a.info?.description ? `<br><small>${esc(a.info.description)}</small>` : ''}</td>
            <td><span class="tag">${esc(a.label)}</span></td><td>${a.n}</td><td>${a.conv}</td><td>${pct(a.rate)} <small>(${pct(a.lo)} to ${pct(a.hi)})</small></td>
            ${p.objective?.value ? `<td>${a.vpv.toFixed(2)}</td>` : ''}
            <td>${a.measured ? `${signed(a.measured.diff)} <small>(${signed(a.measured.lo)}…${signed(a.measured.hi)})</small>` : '<small>Pending</small>'}</td>
            <td>${pct(a.pbest, 0)}</td><td>${a.expectedLoss == null ? 'Pending' : a.expectedLoss.toFixed(4)}</td><td>${a.signal}</td><td><span class="bar" style="width:${Math.round(s.share[i] * 100)}px"></span> ${pct(s.share[i], 0)}</td></tr>`).join('')}
          </table></div>`).join('');
        const flow = p.funnel ? `<h3>Funnel</h3><p>${p.funnel.started} visits ${p.funnel.steps.map((x:any) =>
          `→ ${esc(x.event)} <b>${x.n}</b> (${x.lost} lost)`).join(' ')}</p>` : '';
        const comparisons = (p.adjusted ?? []).map((a:any) =>
          `<p>${esc(a.slot)} / ${esc(a.variant)} · source-adjusted difference ${(a.points*100).toFixed(2)} percentage points · ${a.n} randomised visits</p>`).join('');
        const interactions = (p.interactions ?? []).map((a:any) =>
          `<p>${esc(a.slots.join(' × '))} · interaction ${signed(a.points)} (95% range ${signed(a.lo)} to ${signed(a.hi)})</p>`).join('');
        const receipts = p.attribution ? `<p>${p.attribution.unmatched} of ${p.attribution.receipts} server receipts unmatched on this page · ${p.attribution.unmatchedValue.toFixed(2)} unmatched value</p>` : '';
        return head + receipts + flow + cards + slots + comparisons + interactions;
      }).join('');
  return `<!doctype html><meta charset="utf-8"><title>Switchman · ${esc(site)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:1080px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}td,th{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #eee;vertical-align:top}
small{color:#777}.bar{display:inline-block;height:8px;background:#222;border-radius:2px;vertical-align:middle}
.lift{background:#f6f6f2;padding:.6rem .8rem;border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:1rem}
.tag{font-size:12px;padding:1px 6px;border-radius:9px;background:#eee}.favored .tag{background:#d9f2d9}.losing .tag,.guarded .tag{background:#f6dcdc}
.retired,.paused{opacity:.5}.next li{margin-bottom:.6rem}.issues{background:#fff4e5;padding:.5rem 1rem;border-radius:6px}.cards span{margin-right:1rem}
code{background:#f3f3f3;padding:1px 5px;border-radius:4px}body{color:#172925;background:#f9faf7;overflow-wrap:anywhere}
h1{font-size:27px;letter-spacing:-.8px}h2{font-size:20px;margin-top:2rem}small{color:#52635f;font-weight:400}
nav,form{display:flex;gap:12px;flex-wrap:wrap;align-items:end}nav{border-block:1px solid #d6dfda;padding:12px 0}a{color:#13554a;text-underline-offset:4px}
.scroll{overflow:auto}table{background:white;font-variant-numeric:tabular-nums}td,th{padding:10px;min-width:62px}
.lift{background:#e4efe9;flex-wrap:wrap;padding:18px}strong{font-size:22px}.bar,button{background:#116759;color:white}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));gap:12px}
article{background:white;padding:18px;border:1px solid #d6dfda;border-radius:8px}
input,button{display:block;padding:9px;border:1px solid #bccdc7;border-radius:5px;font:inherit;max-width:100%;box-sizing:border-box}
button{cursor:pointer}label{text-transform:capitalize}svg{max-width:100%}.error{color:#942a16}
</style>
<h1>Switchman · ${esc(site)}</h1>
<p><small>policy v${esc(report?.version ?? '-')} · trained ${esc(report?.trainedAt ?? 'never')} · ${totals.exposures} exposures · ${totals.conversions} conversions</small></p>
<nav><a href="#experiments">Experiments</a><a href="#opportunities">Opportunities</a><a href="#visitors">Visitors</a><a href="#health">Health</a><a href="#learnings">Learnings</a><a href="#activity">Activity</a></nav>
${issues.length ? `<ul class="issues">${issues.join('')}</ul>` : ''}
<section id="experiments">${body}</section>
<section id="opportunities"><h2>Opportunities</h2><div class="grid">${insight}</div>${next}</section>
${tools}
<script src="/dash-search.js"></script>`;
}
