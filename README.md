# Switchman

**Open-source conversion optimisation on autopilot, built for sites that coding agents work on.**
Write variants of any part of a page. Switchman sends each visitor to the one most likely to convert
for *them*, learns all the time, and measures the gain against an always-on control group. There's no
flicker, the runtime fits in 5 KiB gzip, and every exposure lands in the analytics tool you already use.

It's a toolbox, not a platform. The core is a pure decision function and a trainer. Everything else
is optional: the collector, edge integrations, dashboard, autopilot, MCP server, PostHog source and
Stripe connector. Use the parts you want.

| | Classic A/B tool | Switchman |
|---|---|---|
| Allocation | Fixed 50/50 until significance | Moves traffic to what converts (Thompson sampling) every retrain |
| Audience | One winner for everyone | Per-segment winners (device, source, campaign, country, your own dimensions) when the evidence supports it |
| Proof | Test vs test | Always-on 10% control: routed vs defaults, with intervals |
| Flicker | Hides the page until the script loads | Decided before first paint, or at the edge |
| Weight | Varies | **5,111 bytes** gzip including 7 analytics adapters |
| Who runs it | People clicking in a visual editor | You and your coding agent: config in the repo, CLI, MCP, scheduled PRs |
| Data | Their cloud | Your collector (Node + SQLite, or Cloudflare Workers + D1), or train from PostHog |

## How it works

```
 browser / edge                        collector (self-hosted)
 ─────────────────                     ───────────────────────
 policy (JSON, cached) ──decide()──▶   /v1/e  exposures, conversions, identify
   pure, deterministic                  │      + Stripe webhook, server events API
   same code at edge & browser          ▼  hourly (configurable)
 exposure ─▶ GA4 / PostHog / Segment   train: Beta posteriors (+ value), segment shrinkage,
           Amplitude / Mixpanel /        priors from hypotheses and lineage, guardrails,
           Plausible / Umami / DOM       tracking-gap exclusion, SRM checks
                                       ──▶ new policy  ──▶ plan / autopilot / dashboard / MCP
```

* **Slots and variants live in your markup.** The default is visible. Challengers carry `hidden`.
* **Decision:** a pure `decide(policy, page, context, visitor, visit)` runs in the browser *and* at the edge, so the two always agree. It keeps a **10% control** (defaults only, sticky per visitor) and a **5% uniform exploration** slice. Slots can be **fixed-share A/B** instead of bandit. The bandit's shares cover everyone else. Choices stick for the visit.
* **Learning:**
  * An exposure counts once per visitor, visit and slot. A conversion counts if it lands inside the objective window, and only closed windows are learned from.
  * Traffic share is the posterior probability of being best (probability matching). Floors keep every variant in play.
  * A segment gets its own split only when its leader beats the overall leader inside that segment with 95% confidence. In simulated A/A traffic this produced 0 spurious splits out of 30.
* **Value objective:** optimise value per visit using trusted server-side amounts, such as Stripe. Amounts sent from the browser never steer learning.

## Start with your own agent

Use the [Switchman skill](skills/switchman/SKILL.md) with your existing coding agent. The CLI and MCP server expose the same evidence. No model account is required.

From a checkout, run `pnpm install --frozen-lockfile && pnpm size`. In your site directory, use the workspace CLI with `pnpm exec switchman setup demo` if installed or run the CLI source with tsx. Local setup starts a loopback collector and a sample page. Keep that terminal open.

```sh
switchman verify
switchman opportunities --json
switchman simulate home/hero --effect 0.2 --days 28
switchman explain home --vid test --visit first --context '{"device":"mobile"}'
```

[Setup and agent tools](docs/AGENTS.md) · [Measurement](docs/MEASUREMENT.md) · [Hosting](docs/HOSTING.md) · [Simulation](docs/SIMULATION.md) · [Browser performance](docs/DELIVERY.md) · [Storage performance](docs/STORAGE.md)

## Quickstart

> Packages aren't on npm yet. Until then, run from this repo: `pnpm install && pnpm dev` starts a collector,
> and `pnpm exec switchman` runs the CLI.

```bash
npx @switchman/server                         # collector on :8787 (Node + SQLite); set SWITCHMAN_ADMIN_KEY
npm create switchman acme -- --collector https://switch.example.com  # registers a site with the configured admin key
npm install --save-dev @switchman/cli         # then `npx switchman …` works in the project
SWITCHMAN_ADMIN_KEY=… npx switchman push
```

```html
<!-- 1. first in <head> -->
<style>[data-sm-variant]:not([hidden]){display:contents}</style>
<script src="https://switch.example.com/v1/s/acme.js"></script>

<!-- 2. a slot -->
<section data-sm-slot="hero">
  <div data-sm-variant="default"><h1>Current headline</h1></div>
  <div data-sm-variant="outcome" hidden><h1>Ship pages that convert</h1></div>
</section>
```

```js
// 3. the goal (browser), or POST /v1/sites/acme/events from your server with the site secret
switchman.track('signup');
switchman.identify(user.id);   // optional: joins later server-side conversions (renewals) to this visitor
```

4. See what it learned with `npx switchman show`, or open `/dash/acme?key=…`.

## Install modes

| Mode | First-view cost | Flicker | Use when |
|---|---|---|---|
| **Script tag** | One small blocking request (CDN-cacheable) | None | Any site |
| **Hold mode** `switchman snippet --hold` | Async script. Only routed slots wait, for at most `wait_ms` (default 1,000 ms), then defaults show | None | You can't have a blocking script |
| **Inline** `switchman build ./dist --inline` | Zero requests while fresh: inline for 120 seconds, then one async request with bounded hold | None | Static sites (Astro, Hugo, Eleventy…) |
| **Next.js** `@switchman/edge/next` | Zero: the proxy decides before render | None | Next 16 `proxy.ts` (tested); 13–15 `middleware.ts` |
| **Cloudflare Worker** `@switchman/edge/worker` | Zero: losing variants are stripped from the HTML at the edge | None | Anything behind Cloudflare |

Next.js has two modes:

```ts
// proxy.ts
export default switchman({ site: 'acme', collector: 'https://switch.example.com', rewrite: ['pricing'] });

// dynamic: any server component
const hero = variantFor(await cookies(), 'home', 'hero');

// static (rewrite): /pricing → /sm-v/<combo>/pricing, one SSG page per variant combination
export const generateStaticParams = () => comboParams(policy, 'pricing');
```

## Your analytics, unchanged

Each page view emits `switchman_exposure` with `{ sm_page, sm_slot, sm_variant, sm_how, sm_control, sm_vid, sm_visit }`
to whatever tools are present:

* GA4 / GTM
* PostHog (plus a super property)
* Segment
* Amplitude
* Mixpanel
* Plausible
* Umami

It also fires a DOM event and calls `switchman.on(fn)`. Build funnels by variant in the tool you already trust.

## Built for agents

Switchman assumes a coding agent writes the variants and a human approves them.

| Piece | What it does |
|---|---|
| `skills/switchman/SKILL.md` | Teaches Claude Code, Codex or Cursor the propose → ship → read → act loop and its safety rules |
| `switchman brief page/slot` | A markdown brief for the next challenger: current results, what's been tried, past learnings, the live markup |
| `switchman plan` | Ranked recommendations: `promote`, `retire`, `challenge`, `personalize`, `codify` (bring the code in line with live), `fix` (tracking) |
| `switchman mcp` | MCP server: status, results, doctor, plan, learnings, brief, history. `switchman_act` exists only with `--allow-act` |
| `variant_info` | Per-variant hypothesis, tags, `parent` (lineage gives a warm start) and `expect` (a prior the evidence corrects) |
| Learnings library | Each promote or retire records what won, by how much, and the hypothesis, so the next brief builds on it |
| `examples/github/switchman-autopilot.yml` | A weekly Action: an agent reads the plan, codifies winners, retires losers, writes a new challenger, and opens a PR |

```json
// .mcp.json (Claude Code)
{ "mcpServers": { "switchman": { "command": "npx", "args": ["switchman", "mcp", "--html", "dist"],
  "env": { "SWITCHMAN_ADMIN_KEY": "…", "SWITCHMAN_COLLECTOR": "https://switch.example.com" } } } }
```

## Operating it live (no deploy)

```bash
switchman act pause   home/hero:outcome      # stop sending traffic to it
switchman act promote home/hero:outcome      # updates the current default, allocation continues
switchman act retire  home/hero:outcome
switchman act reset   home/hero              # back to what the code says
switchman act revert  12                     # restore any earlier published policy (switchman history)
switchman kill                               # everyone sees defaults now; kill --on resumes
```

Every act is recorded with its actor (cli, mcp, autopilot, or whatever `SWITCHMAN_ACTOR` says).

* **Drift:** when live state differs from the code, Switchman flags it and the planner suggests a `codify` PR.
* **Autopilot** (off by default): set `"autopilot": { "promote": true, "retire": true }` and the collector applies clear wins and losses after training. The bar is `confidence` 0.95, `min_conversions` 100 and `min_days` 7. A randomised-traffic check can veto a promotion.

## Trust the numbers

* **Control holdout:** routed vs defaults lift with an interval. A daily cumulative-gain series runs since the last promote.
* **Measured comparisons** on the randomised slices (explore and fixed share), free of the bandit's own selection bias.
* **`switchman doctor`:** checks sample-ratio mismatch (χ², p = 0.001) on the control share and fixed splits, pages that never report, slots missing from the markup, and stale configs.
* **Tracking gaps:** an hourly check flags when conversions stop arriving (≥15 expected, 0 seen). Visits in a gap are excluded from learning. Add known outages with `switchman gap add`.
* **Guardrails:** `"guardrails": { "refund": "down" }`. A challenger that makes a guardrail clearly worse is excluded from routed traffic while guarded.
* **Secondary outcomes:** `"outcomes": ["add_to_cart"]` are reported per variant but never steer.
* **Content versions:** editing a variant's markup starts fresh evidence. Old evidence is down-weighted, not discarded.

## Optional plug-ins

**Train from PostHog instead of the collector.** Switchman reuses the `switchman_exposure` events it already sends and joins
them to your existing conversion events with HogQL:

```json
"source": { "type": "posthog", "host": "https://us.posthog.com", "project_id": 12345 }
```

Set `SWITCHMAN_POSTHOG_API_KEY` (a personal key with Query Read) on the collector. Never put it in the config; validation rejects that.

**Stripe.** Point a webhook at `/v1/sites/<site>/connectors/stripe` and set `SWITCHMAN_STRIPE_WEBHOOK_SECRET`.

* Paid checkouts, payment intents and invoices become trusted, idempotent value conversions.
* Pass `client_reference_id` (or `metadata.sm_vid`) from the `sm_vid` cookie. For renewals, `switchman.identify` and the Stripe customer id do the join.

Per-site secrets use a `__<SITE>` suffix. See [docs/SOURCES.md](docs/SOURCES.md).

**Your own dimensions.** `"dimensions": { "plan": { "from": "cookie:plan" } }` makes them available to `personalize_by` and conditions.
`from` can be `query:`, `cookie:`, `global:`, `meta:` or `header:` (edge only).

## Failure modes (all tested)

* **Collector down:** defaults show, no errors. Events go to an outbox and are retried.
* **No JavaScript or a blocked script:** defaults show (the `hidden` attribute does the work).
* **Bots and webdriver:** defaults, nothing recorded. Hidden variants carry `data-nosnippet`.
* **Kill switch:** applies to new decisions as cached policies expire. See [delivery](docs/DELIVERY.md).
* **Consent:** `window.__smConsent = false` or `switchman.optOut()` gives defaults with no cookies and no tracking.
* **Preview:** `?sm=hero:outcome` forces a variant and isn't recorded. This works in script, Worker and dynamic Next modes, not in Next rewrite mode.

## Privacy

* First-party cookies only: `sm_vid` (a random id), `sm_vis` (visit and arrival source) and `sm_as` (choices).
* No IPs, no PII and no cross-site tracking. `identify` takes your own account id, so hash it if it's an email.
* Context is coarse: device class, traffic source (paid search/social, AI assistants, organic, email…), ad network, campaign, new or returning visitor, time of day, weekday or weekend, and country from edge headers.

## Validation

```bash
pnpm test        # unit/integration tests: core, simulator, collector, live acts, planner/autopilot, MCP,
                 # PostHog + Stripe, Next proxy, Worker + collector on real workerd/D1, CLI
pnpm test:e2e    # Playwright tests: frame-by-frame flicker detection (with a negative control), hold mode,
                 # inline mode, failure modes, adapters, consent, kill switch
pnpm test:next   # real Next.js 16 build + real collector, dynamic and SSG rewrite modes
pnpm sim         # bandit vs fixed A/B on synthetic traffic
pnpm bench       # attribution, ingestion, worker, edge and mobile performance tests
pnpm size        # runtime budget (fails above 5 KB gzip)
```

Simulator results (30 days × 2,000 visits a day, averaged over 3 seeds). Regret is conversions lost against an oracle that always picks the best variant:

| Scenario | Fixed A/B | Bandit | Contextual bandit |
|---|---|---|---|
| One clear winner (3 variants) | 511 | **126** | **126** |
| Winner differs by device | 444 | 443 | **142** |
| No real difference (A/A) | −8 | −8 | −8 (0/30 spurious segment splits) |

## Repo layout

```
packages/core      decide(), context, conditions, config validation, Thompson trainer (shared everywhere)
packages/runtime   browser runtime → dist/sm.min.js (size-budgeted)
packages/server    collector (Hono): Node + SQLite / Workers + D1, training, planner, autopilot, doctor, dashboard,
                   sources/ (collector, PostHog, Stripe)
packages/edge      edge decisions, Next.js proxy (dynamic + SSG rewrite), Cloudflare Worker
packages/cli       switchman CLI + MCP server
skills/switchman    agent skill
examples/          demo site, Next.js 16 app, GitHub autopilot workflow
site/              landing page (static HTML, live routing simulation)
docs/              SPEC (research + decisions), SOURCES (plug-ins), SHOPIFY (app design)
```

## Not built yet

* Signed preview links, and `?sm` preview in Next rewrite mode.
* A BigQuery/GA4 warehouse source.
* Models beyond segment shrinkage (such as LinUCB).
* Dashboard team accounts.
* The first npm release (the packages build and pass a pack-and-install check; see RELEASING.md).
* A hosted Shopify marketplace app. The [private store example](examples/shopify/README.md) handles cart attribution and paid orders.
* The PostHog source is tested against a mocked query API, not yet against a live project.

MIT licensed.
