const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const signed = (x: number, d = 1) => `${x >= 0 ? '+' : ''}${pct(x, d)}`;

/** Cumulative measured gain as a tiny inline SVG line. */
function spark(series: { cumulativeGain: number }[]): string {
  if (!series?.length) return '';
  const ys = series.map((s) => s.cumulativeGain);
  const lo = Math.min(0, ...ys), hi = Math.max(1, ...ys), w = 220, h = 36;
  const pts = ys.map((y, i) => `${(i / Math.max(1, ys.length - 1)) * w},${h - ((y - lo) / (hi - lo)) * h}`).join(' ');
  const zero = h - ((0 - lo) / (hi - lo)) * h;
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-label="cumulative extra conversions"><line x1="0" x2="${w}" y1="${zero}" y2="${zero}" stroke="#ddd"/><polyline fill="none" stroke="#222" stroke-width="1.5" points="${pts}"/></svg>`;
}

/** A deliberately small, dependency-free HTML dashboard. */
export function dashboard(report: any, totals: { exposures: number; conversions: number }, site: string, recs: any[] = []): string {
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
        const head = `<h2>${esc(pk)} <small>objective: ${esc(p.objective?.events?.join(', '))} within ${esc(p.objective?.window)}</small></h2>
        <div class="lift"><div>Measured gain vs control${p.era?.start ? ` since ${esc(p.era.start.slice(0, 10))}` : ''}: <b>${signed(l.lift)}</b>
        <small>(95% range ${signed(l.lo)} to ${signed(l.hi)}, P(better) ${pct(l.pBetter, 0)}) · routed ${l.routed.conv}/${l.routed.n} · control ${l.control.conv}/${l.control.n} · ~${l.extra} extra conversions</small>
        ${p.valueGain ? `<br><small>value per visit ${p.valueGain.routedVpv.toFixed(2)} vs ${p.valueGain.controlVpv.toFixed(2)} · ~${p.valueGain.extra} extra value</small>` : ''}</div>${spark(p.series)}</div>`;
        const cards = p.scorecards?.length
          ? `<p class="cards">${p.scorecards.map((s: any) => `<span>new: <b>${esc(s.slot)}:${esc(s.variant)}</b> ${s.vsDefault ? `${signed(s.vsDefault.diff)} vs default (measured, P ${pct(s.vsDefault.pBetter, 0)})` : 'collecting'}</span>`).join('')}</p>` : '';
        const slots = Object.entries<any>(p.slots).map(([sk, s]) => `
          <h3>${esc(sk)} <small>${s.mode === 'ab' ? 'fixed A/B split' : s.mode === 'mixed' ? 'bandit + fixed share' : 'bandit'}${s.splits.length ? ' · own split for ' + s.splits.map(esc).join(', ') : ''}</small></h3>
          <table><tr><th>variant</th><th>label</th><th>visits</th><th>conv</th><th>rate (95% range)</th>${p.objective?.value ? '<th>value/visit</th>' : ''}<th>vs default (measured)</th><th>P(best)</th><th>signal</th><th>share now</th></tr>
          ${s.arms.map((a: any, i: number) => `<tr class="${esc(a.label)}"><td>${esc(a.variant)}${a.default ? ' <small>default</small>' : ''}${a.info?.description ? `<br><small>${esc(a.info.description)}</small>` : ''}</td>
            <td><span class="tag">${esc(a.label)}</span></td><td>${a.n}</td><td>${a.conv}</td><td>${pct(a.rate)} <small>(${pct(a.lo)}–${pct(a.hi)})</small></td>
            ${p.objective?.value ? `<td>${a.vpv.toFixed(2)}</td>` : ''}
            <td>${a.measured ? `${signed(a.measured.diff)} <small>(${signed(a.measured.lo)}…${signed(a.measured.hi)})</small>` : '<small>–</small>'}</td>
            <td>${pct(a.pbest, 0)}</td><td>${a.signal}</td><td><span class="bar" style="width:${Math.round(s.share[i] * 100)}px"></span> ${pct(s.share[i], 0)}</td></tr>`).join('')}
          </table>`).join('');
        return head + cards + slots;
      }).join('');
  return `<!doctype html><meta charset="utf-8"><title>Switchman · ${esc(site)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:1080px;margin:2rem auto;padding:0 1rem;color:#1a1a1a}
table{border-collapse:collapse;width:100%;margin-bottom:1.5rem}td,th{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #eee;vertical-align:top}
small{color:#777}.bar{display:inline-block;height:8px;background:#222;border-radius:2px;vertical-align:middle}
.lift{background:#f6f6f2;padding:.6rem .8rem;border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:1rem}
.tag{font-size:12px;padding:1px 6px;border-radius:9px;background:#eee}.favored .tag{background:#d9f2d9}.losing .tag,.guarded .tag{background:#f6dcdc}
.retired,.paused{opacity:.5}.next li{margin-bottom:.6rem}.issues{background:#fff4e5;padding:.5rem 1rem;border-radius:6px}.cards span{margin-right:1rem}
code{background:#f3f3f3;padding:1px 5px;border-radius:4px}</style>
<h1>Switchman · ${esc(site)}</h1>
<p><small>policy v${esc(report?.version ?? '-')} · trained ${esc(report?.trainedAt ?? 'never')} · ${totals.exposures} exposures · ${totals.conversions} conversions</small></p>
${issues.length ? `<ul class="issues">${issues.join('')}</ul>` : ''}
${body}
${next}`;
}
