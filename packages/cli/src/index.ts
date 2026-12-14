#!/usr/bin/env -S npx tsx
import { parseArgs } from 'node:util';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { opportunities, validateConfig, type Config } from '@switchman/core';
import { inject, scan, snippet, stamp } from './html.ts';
import { ApiError, client, parseAddress } from './client.ts';
import { scanDir, versionsFor } from './content.ts';
import { adminKey, localOrigin, setup, starter } from './setup.ts';
import { explain, simulate } from './analysis.ts';
import { brief } from './brief.ts';

const { values: f, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', short: 'c', default: 'switchman.config.json' },
    html: { type: 'string' },
    inline: { type: 'boolean', default: false },
    hold: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    port: { type: 'string' },
    vid: { type: 'string' },
    visit: { type: 'string' },
    cookie: { type: 'string' },
    context: { type: 'string' },
    effect: { type: 'string' },
    days: { type: 'string' },
    site: { type: 'string' },
    collector: { type: 'string' },
    on: { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    note: { type: 'string' },
    event: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    reason: { type: 'string' },
    'allow-act': { type: 'boolean', default: false },
  },
});
const [cmd, ...args] = positionals;
const arg = args[0];
const die = (m: string): never => { console.error(m); process.exit(1); };
const key = (c: Config) => adminKey(collector(c)) || die('set SWITCHMAN_ADMIN_KEY');
const load = (): Config => existsSync(f.config!) ? JSON.parse(readFileSync(f.config!, 'utf8')) : die(`no ${f.config}; run "switchman init"`);
const collector = (c?: Config) => (f.collector || process.env.SWITCHMAN_COLLECTOR || c?.collector || die('set "collector" in config or SWITCHMAN_COLLECTOR')).replace(/\/$/, '');
const api = () => { const c = load(); return client({ collector: collector(c), adminKey: key(c), site: c.site, actor: process.env.SWITCHMAN_ACTOR || 'cli' }); };
const out = (x: unknown, human: () => void) => (f.json ? console.log(JSON.stringify(x, null, 2)) : human());
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x >= 0 ? '+' : ''}${pct(x)}`;

const horizon = () => ({ effect: f.effect == null ? undefined : Number(f.effect), days: f.days == null ? undefined : Number(f.days) });
function gain(l: any, value: any) {
  const conversion = l?.lift == null ? 'conversion lift unavailable'
    : `${signed(l.lift)} vs control (95% ${signed(l.lo)} to ${signed(l.hi)}, P(better) ${pct(l.pBetter)})`;
  const revenue = value?.extra == null ? '' : ` · extra value ${value.extra}${value.lo == null ? '' : ` (95% ${value.lo} to ${value.hi})`}`;
  return conversion + (l?.extra == null ? '' : `, ~${l.extra} extra conversions`) + revenue;
}

function permanent(p: any) {
  if (p.permanent) console.log(`  original holdout through ${p.permanent.through.slice(0, 10)}: ${gain(p.permanent, p.permanent.valueGain)}`);
}

function htmlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === 'node_modules' || n.startsWith('.') ? [] : htmlFiles(p)) : /\.html?$/.test(n) ? [p] : [];
  });
}

const commands: Record<string, () => Promise<void> | void> = {
  async setup() {
    const existing = existsSync(f.config!) ? load() : undefined;
    const remote = f.collector || process.env.SWITCHMAN_COLLECTOR;
    if (remote && f.port) die('choose either --port or --collector');
    const origin = (remote || localOrigin(f.port || (existing?.collector && new URL(existing.collector).port || undefined))).replace(/\/$/, '');
    const site = f.site || arg || existing?.site || 'my-site';
    if (existing && (existing.site !== site || existing.collector && existing.collector.replace(/^http:\/\/localhost:/, 'http://127.0.0.1:') !== origin && existing.collector !== origin)) die('site or collector conflicts with the existing config');
    const result = await setup(f.config!, existing ? { ...existing, collector: origin } : starter(site, origin, f.event),
      !remote);
    out(result, () => console.log(`${site} at ${origin} (policy v${result.version})\n${result.snippet}\n${result.next}`));
  },

  async verify() {
    const { verify } = await import('./verify.ts');
    const c = load();
    const r = await verify(arg ? { ...c, collector: collector(c) } : c, arg);
    out(r, () => console.log(`ok (${r.source}, isolated) ${r.page} → ${r.attributed.map((x) => x.slot + ':' + x.variant).join(', ')} → account → ${r.event}`));
  },

  async explain() {
    if (!arg || !f.vid || !f.visit) return die('usage: switchman explain page --vid visitor --visit visit [--context JSON] [--cookie sm_as_value]');
    const r = explain(await api().policy(), arg, f.vid, f.visit, JSON.parse(f.context || '{}'), f.cookie);
    out(r, () => r.slots.forEach((x) => console.log(`${arg}/${x.slot} → ${x.variant} (${x.pinned ? 'pinned, ' : ''}${x.reason}${x.segment ? ', ' + x.segment : ''})`)));
  },

  async opportunities() {
    const rows = opportunities(await api().report(), horizon());
    out(rows, () => {
      if (!rows.length) console.log('No reported slots yet');
      for (const r of rows) {
        console.log(`${r.page}/${r.slot}  ${r.conv}/${r.n} converted · ${r.missed} did not convert. ${r.next}`);
        if (r.funnel) console.log(`  page funnel: ${r.funnel.started} visits → ` +
          r.funnel.steps.map((step) => `${step.event} ${step.n} (${step.lost} lost)`).join(' → '));
        for (const o of r.outcomes) console.log(`  ${o.event} ${o.conv}/${o.n} (${o.rate == null ? 'no data' : pct(o.rate)})`);
      }
    });
  },

  async simulate() {
    const t = parseAddress(arg || die('usage: switchman simulate page/slot [--days 28 --effect 0.2]'));
    const a = api();
    const [policy, report] = await Promise.all([a.policy(), a.report()]);
    const r = simulate(policy, report, t.page, t.slot, horizon(), JSON.parse(f.context || '{}'));
    const x = r.traffic;
    out(r, () => {
      console.log(r.assumptions);
      console.log(`${x.daily.toFixed(1)} routed visits/day · ${x.days} days · detectable relative lift ${x.detectable == null ? 'unavailable' : pct(x.detectable)}`);
      console.log(`For +${pct(x.effect)}: up to ${x.maxVariants} variants · two-arm duration ${x.daysForTwo ?? 'unknown'} days. ${x.reason}`);
      if (r.off) console.log('Kill switch on');
      for (const row of r.allocation) console.log(`  ${row.variant} (${row.how}) ${pct(row.share)}`);
    });
  },

  init() {
    if (existsSync(f.config!)) die(`${f.config} already exists`);
    const site = f.site || arg || 'my-site';
    const cfg = starter(site, f.collector || localOrigin());
    const errors = validateConfig(cfg);
    if (errors.length) die(errors.join('\n'));
    writeFileSync(f.config!, JSON.stringify(cfg, null, 2) + '\n');
    console.log(`wrote ${f.config}\n\nAdd this first in <head>:\n\n${snippet(cfg.collector!, site)}\n
Mark up a slot (first variant is the default; others get "hidden"):

  <div data-sm-slot="hero">
    <div data-sm-variant="default"><h1>Current headline</h1></div>
    <div data-sm-variant="challenger" hidden><h1>New headline</h1></div>
  </div>

Track conversions:  switchman.track('signup')   (browser)
              or:  POST ${cfg.collector}/v1/sites/${site}/events   (server, with the site secret)

Then: switchman validate --html ./public && switchman push --html ./public`);
  },

  validate() {
    const c = load();
    const errs = validateConfig(c);
    const warn: string[] = [];
    if (f.html) {
      const found = htmlFiles(f.html).flatMap((p) => scan(readFileSync(p, 'utf8')).map((s) => ({ ...s, file: relative(process.cwd(), p) })));
      const declared = new Map<string, string[]>();
      for (const p of Object.values(c.pages || {})) for (const [sk, s] of Object.entries(p.slots || {})) declared.set(sk, s.variants);
      for (const s of found) {
        const vs = declared.get(s.slot);
        if (!vs) { warn.push(`${s.file}: slot "${s.slot}" is in the markup but not in the config`); continue; }
        for (const v of s.variants) {
          if (!vs.includes(v.key)) errs.push(`${s.file}: slot "${s.slot}" has undeclared variant "${v.key}"`);
          if (v.key === vs[0] && v.hidden) errs.push(`${s.file}: "${s.slot}:${v.key}" is the default and must not be hidden`);
          if (v.key !== vs[0] && !v.hidden) errs.push(`${s.file}: "${s.slot}:${v.key}" must carry the hidden attribute`);
          if (v.lazyIssues) warn.push(`${s.file}: "${s.slot}:${v.key}" has ${v.lazyIssues} <img> without loading="lazy" (would download for everyone)`);
        }
        for (const v of vs) if (!s.variants.some((x) => x.key === v)) warn.push(`${s.file}: slot "${s.slot}" is missing variant "${v}" (visitors routed to it would see an empty slot)`);
      }
      for (const sk of declared.keys()) if (!found.some((s) => s.slot === sk)) warn.push(`slot "${sk}" is declared but not found in ${f.html}`);
    }
    // Dimensions the browser can't see: decisions still agree (the edge pins them) but browser-recorded context is partial.
    for (const [pk, p] of Object.entries(c.pages || {})) for (const [sk, s] of Object.entries(p.slots || {})) {
      for (const d of s.personalize_by || []) {
        const from = c.dimensions?.[d]?.from || '';
        if (d === 'country' || from.startsWith('header:')) warn.push(`${pk}/${sk}: personalize_by "${d}" is only known at the edge (Next proxy / Worker); with the script tag alone every visit reads "none"`);
      }
    }
    if (f.json) {
      if (errs.length) process.exitCode = 1;
      return console.log(JSON.stringify({ valid: !errs.length, warnings: warn, errors: errs }));
    }
    warn.forEach((w) => console.log('warn  ' + w));
    errs.forEach((e) => console.log('error ' + e));
    if (errs.length) process.exit(1);
    console.log(`ok    ${f.config} is valid`);
  },

  async push() {
    const c = load();
    const errs = validateConfig(c);
    if (errs.length) die(errs.join('\n'));
    const a = api();
    const r = await a.push(c);
    console.log(`pushed ${c.site}: policy v${r.version}\nserver events secret: ${r.secret}`);
    if (f.html) {
      const v = await a.versions(versionsFor(c, scanDir(f.html)));
      console.log(`registered content versions: ${v.changed} changed`);
    }
  },

  async train() {
    const r = await api().train();
    out(r, () => console.log(`trained: policy v${r.version}`));
  },

  async report() {
    const r = await api().report();
    out(r, () => {
      console.log(`policy v${r.version ?? '-'} · ${r.totals.exposures} exposures · ${r.totals.conversions} conversions`);
      for (const [pk, p] of Object.entries<any>(r.pages || {})) {
        const l = p.lift;
        console.log(`\n${pk}: measured gain ${gain(l, p.valueGain)}${p.era?.start ? ` since ${p.era.start.slice(0, 10)}` : ''}`);
        permanent(p);
        for (const [sk, s] of Object.entries<any>(p.slots)) {
          console.log(`  ${sk} (${s.mode}${s.splits.length ? ', own split: ' + s.splits.join(', ') : ''})`);
          s.arms.forEach((a: any, i: number) => console.log(
            `    ${(a.variant + (a.default ? '*' : '')).padEnd(16)} ${a.label.padEnd(9)} ${String(a.n).padStart(6)} visits  ${pct(a.rate).padStart(6)} (${pct(a.lo)}..${pct(a.hi)})  P(best) ${pct(a.pbest).padStart(6)}  signal ${String(a.signal).padStart(3)}  share ${pct(s.share[i])}`));
        }
      }
    });
  },

  async show() {
    const s = await api().show();
    out(s, () => {
      console.log(`${s.site} · policy v${s.version ?? '-'} · trained ${s.trainedAt ?? 'never'} · ${s.totals.exposures} exposures · ${s.totals.conversions} conversions`);
      for (const [pk, p] of Object.entries<any>(s.pages)) {
        console.log(`\n${pk}: ${gain(p.gain, p.valueGain)}`);
        permanent(p);
        for (const [sk, sl] of Object.entries<any>(p.slots)) {
          console.log(`  ${sk}: ` + sl.variants.map((v: any) => `${v.variant}${v.default ? '*' : ''} ${v.label} ${pct(v.share)}`).join(' · '));
        }
      }
      if (s.drift.length) { console.log('\ndrift:'); s.drift.forEach((d: any) => console.log(`  ${d.page}/${d.slot}: ${d.message}`)); }
      if (s.gaps.length) { console.log('\ntracking gaps:'); s.gaps.forEach((g: any) => console.log(`  ${g.event} ${g.from} → ${g.to}`)); }
      if (s.next.length) { console.log('\nnext:'); s.next.forEach((r: any) => console.log(`  - ${r.title}\n    ${r.why}\n    $ ${r.command}`)); }
    });
  },

  async plan() {
    const p = await api().plan();
    out(p, () => {
      for (const b of p.blocked || []) console.log(`blocked ${b.id} ${b.message}`);
      if (!p.recommendations.length) return console.log('nothing to do right now');
      for (const r of p.recommendations) console.log(`[${r.type}${r.auto ? ', auto' : ''}] ${r.title}\n  ${r.why}\n  $ ${r.command}`);
    });
  },

  async autopilot() {
    const a = api();
    if (!f.apply) {
      const p = await a.plan();
      if (p.blocked?.length) return out({ blocked: p.blocked, actions: [] }, () =>
        p.blocked.forEach((x: any) => console.log(`blocked ${x.id} ${x.message}`)));
      const seen = new Set<string>();
      const auto = p.recommendations.filter((r: any) => {
        const slot = r.page + '.' + r.slot;
        if (seen.has(slot) || !['promote', 'retire'].includes(r.type)) return false;
        seen.add(slot);
        return true;
      });
      out({ blocked: [], actions: auto }, () => console.log(auto.length ? `would apply:\n${auto.map((r: any) => `  - ${r.title}`).join('\n')}\n\nrun with --apply to apply` : 'nothing to promote or retire'));
      return;
    }
    const r = await a.autopilot();
    if (r.blocked?.length) {
      process.exitCode = 1;
      return out(r, () => r.blocked.forEach((x: any) => console.log(`blocked ${x.id} ${x.message}`)));
    }
    out(r, () => console.log(r.applied.length ? r.applied.map((x: any) => `applied: ${x.title}`).join('\n') : 'nothing applied'));
  },

  async act() {
    const [action, target] = args;
    const a = api();
    if (action === 'revert') {
      const version = Number(target);
      if (!version) die('usage: switchman act revert <version>   (see switchman history)');
      const r = await a.act({ action, version, note: f.note });
      return console.log(`${r.reason} → policy v${r.version}`);
    }
    if (!['pause', 'resume', 'promote', 'retire', 'reset'].includes(action)) die('usage: switchman act <pause|resume|promote|retire> page/slot:variant | reset page/slot | revert <version>');
    const t = parseAddress(target);
    if (action !== 'reset' && !t.variant) die(`${action} needs page/slot:variant`);
    const r = await a.act({ action, ...t, note: f.note });
    console.log(`${r.reason} → policy v${r.version} (live within ~2 minutes)`);
  },

  async history() {
    const h = await api().history();
    out(h, () => h.forEach((x: any) => console.log(`v${String(x.version).padEnd(5)} ${x.at}  ${x.actor.padEnd(9)} ${x.reason}`)));
  },

  async doctor() {
    const checks = await api().doctor();
    out(checks, () => {
      for (const c of checks) console.log(`${c.level === 'ok' ? 'ok   ' : c.level === 'warn' ? 'warn ' : 'error'} ${c.id} ${c.message}${c.fix ? `\n            fix: ${c.fix}` : ''}`);
    });
    if (checks.some((c: any) => c.level === 'error')) process.exitCode = 1;
  },

  async pulse() {
    const p = await api().pulse();
    out(p, () => {
      console.log(`last hour · last exposure ${p.lastExposure ?? 'never'} · last conversion ${p.lastConversion ?? 'never'}`);
      p.exposures.forEach((x: any) => console.log(`  ${x.page}/${x.slot}: ${x.n} exposures`));
      p.conversions.forEach((x: any) => console.log(`  ${x.event} (${x.src}): ${x.n}`));
    });
  },

  async learnings() {
    const ls = await api().learnings();
    out(ls, () => {
      if (!ls.length) return console.log('no learnings yet (they are recorded when variants are promoted or retired)');
      for (const l of ls) console.log(`${l.at.slice(0, 10)} ${l.result === 'won' ? 'WON ' : 'LOST'} ${l.page}/${l.slot}:${l.variant}${l.description ? ` / ${l.description}` : ''}${l.rate != null ? ` (${pct(l.rate)} vs ${pct(l.defaultRate ?? 0)})` : ''}`);
    });
  },

  async brief() {
    const c = load();
    const t = parseAddress(arg || die('usage: switchman brief page/slot [--html dir]'));
    const a = api();
    const [report, learnings, p] = await Promise.all([a.report(), a.learnings(), a.plan()]);
    const markdown = brief({ config: c, page: t.page, slot: t.slot, report, learnings, content: f.html ? scanDir(f.html) : [], recommendations: p.recommendations });
    out({ markdown }, () => console.log(markdown));
  },

  async gap() {
    if (arg !== 'add' || !f.event || !f.from || !f.to) die('usage: switchman gap add --event signup --from 2026-11-01T10:00Z --to 2026-11-01T14:00Z [--reason "..."]');
    await api().gap({ event: f.event!, from: f.from!, to: f.to!, reason: f.reason });
    console.log('recorded: visits in that window count as unknown, not as non-conversions');
  },

  async kill() {
    const r = await api().kill(!f.on);
    console.log(r.off ? 'Switchman is OFF: everyone sees defaults' : 'Switchman is back ON');
  },

  async mcp() {
    const c = load();
    const { runMcp } = await import('./mcp.ts');
    await runMcp({ collector: collector(c), adminKey: key(c), site: c.site, config: load, content: () => (f.html ? scanDir(f.html) : []), allowAct: !!f['allow-act'] });
  },

  snippet() {
    const c = load();
    console.log(snippet(collector(c), c.site, f.hold ? { mode: 'hold', waitMs: c.wait_ms } : {}));
  },

  async build() {
    const c = load();
    const dir = arg || die('usage: switchman build <dir> [--inline | --hold]');
    let js: string | undefined;
    if (f.inline) {
      const r = await fetch(`${collector(c)}/v1/s/${c.site}.js`);
      if (!r.ok) die(`could not fetch the script: ${r.status}`);
      js = await r.text();
    }
    const snip = snippet(collector(c), c.site, js ? { mode: 'inline', inlineJs: js } : f.hold ? { mode: 'hold', waitMs: c.wait_ms } : {});
    let n = 0;
    for (const p of htmlFiles(dir)) {
      const html = readFileSync(p, 'utf8');
      if (!/data-sm-slot/.test(html)) continue;
      writeFileSync(p, inject(stamp(html), snip));
      n++;
    }
    console.log(`stamped ${n} page(s) in ${dir}${f.inline ? ' with the runtime and policy inlined (no blocking request)' : f.hold ? ' in hold mode' : ''}`);
  },
};

const help = `switchman <command>

start      setup [site] [--port 8787 | --collector URL] [--event signup] · verify [page URL]
explore    opportunities · simulate page/slot [--days 28 --effect 0.2] · explain page --vid ID --visit ID [--context JSON]
setup      init [site] · validate [--html dir] · push [--html dir] · snippet [--hold] · build <dir> [--inline|--hold]
results    show · report · pulse · doctor · learnings · history      (all take --json)
decide     plan · autopilot [--apply] · brief page/slot [--html dir]
act        act pause|resume|promote|retire page/slot:variant · act reset page/slot · act revert <version> · kill [--on]
           gap add --event e --from ISO --to ISO
agents     mcp [--allow-act] [--html dir]     (MCP server on stdio)

env: SWITCHMAN_ADMIN_KEY, SWITCHMAN_COLLECTOR`;

const run = commands[cmd];
if (!run) { console.log(help); if (cmd) process.exit(1); }
else Promise.resolve().then(run).catch((e) => die(e instanceof ApiError ? `collector said ${e.status}: ${JSON.stringify(e.body, null, 2)}` : String(e?.message || e)));
