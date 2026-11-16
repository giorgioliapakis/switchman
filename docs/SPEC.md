# Switchman: requirements spec (draft v0)

An open-source, self-hostable take on RoutingCat (routingcat.com): adaptive, bandit-driven routing of page
variants. It has to be light, cause no flicker, and report into whatever analytics tool the site already runs.

## 1. What RoutingCat actually is (from its site and docs, Nov 2026)

| Area | RoutingCat behaviour |
|---|---|
| Unit | **Page → slots → variants.** Every variant is in the HTML; non-defaults carry `hidden`. Markup: `data-rc-page`, `data-rc-slot`, `data-rc-variant`, `display:contents` wrapper. |
| Decision | Contextual multi-armed bandit, one per page+objective. Bayesian hierarchical model (variants in a slot share strength), **Thompson sampling**. Floors/caps per variant. |
| Holdouts | **10% control** (always defaults, never routed) + **5% uniform exploration** slice. |
| Context | device, traffic_source, ad_network/campaign, visit (new/returning), time_of_day, day_type, plus custom dimensions (`personalize_by`, max 4). Segment splits need a higher evidence bar. Source-adjusted so strong campaigns don't inflate a variant. |
| Objective | Conversion event(s) with an outcome window (default 24h), or value-based (value per visit = CR × value, capped). Delayed learning: only closed windows count. |
| Retraining | Daily (free) / hourly (Pro). New variants get traffic "within minutes". Lineage (`parent`, `fix/refine/fork/recombine`) gives warm starts. |
| A/B mode | `fixed_share` 0–1 plus `weights`. At 1 it's a classic sticky A/B. |
| Conditions | `only`/`never` rules (device, campaign, audience, any/all/not nesting). |
| Delivery | (a) **Edge**: Vercel middleware / Cloudflare Worker decides before serving. (b) **Script**: about **35 KB compressed inline core** in `<head>`. Routed slots stay **hidden up to 1,000 ms** on a first view while weights load; later views use weights cached in localStorage (1 day). Needs CSS `:has()` and cascade layers. |
| Failover | Timeout → defaults. Undelivered events queued in localStorage and resent. Idempotent server events. |
| Tracking | `identify` / `track` in the browser, HTTP events API on the server, Stripe/Whop/PostHog connectors. Collects exposure, slot visibility/dwell, clicks, scroll, web vitals. |
| Analytics out | PostHog super-properties only, as far as the docs say. |
| DX | `npx routingcat init/push/build`, `routingcat.config.json`, agent skills (Claude Code, Codex, Cursor), MCP server, dashboard and CLI with JSON output. |
| Privacy | First-party cookie `rc_vid` (400d), no raw IPs, no PII, `data-nosnippet` on hidden variants for SEO. |
| Pricing | Free up to 10k visitors/mo; $100/mo Pro. |

**Gaps we can beat:** the script core is heavy (35 KB) and "zero flicker" in script mode really means slots are hidden for up
to a second. Analytics export is PostHog-only. It is closed SaaS.

## 2. Comparable products

- **Statsig Autotune**: Bayesian MAB on one metric with a holdback. "Autotune AI" is a contextual LinUCB bandit. SDK-based, so it isn't aimed at marketing pages.
- **GrowthBook** (open source, our nearest OSS neighbour): flags and experiments, a visual editor, URL redirects, bandits, warehouse-native stats. It's heavier and experiment-first, without per-visitor routing or ad-aware routing out of the box.
- **Unbounce / Leadpages Smart Traffic**: ML routing to landing-page variants. Locked to their page builders.
- **VWO / Optimizely / AB Tasty / Convert / Mutiny**: classic client-side CRO. They use anti-flicker snippets that hide the whole page (a known LCP penalty). Mutiny does B2B personalisation.
- **PostHog experiments**: flags plus stats, no bandit routing for pages.

**Positioning for Switchman:** RoutingCat's adaptive routing, GrowthBook's openness, and a tiny no-hide client that sends exposures to *your* analytics.

## 3. Product requirements

### Must-have (v1)
1. **Declarative variants in HTML.** `data-sm-slot` / `data-sm-variant` markup, plus React/Next and Astro components.
2. **Flicker-free decision without hiding the page.**
   - Inline head snippet, **≤ 2 KB gzipped**, that decides *synchronously*. It sets `data-sm-<slot>="<variant>"` on `<html>` before first paint. Static CSS (generated) reveals the chosen variant. No `:has()` dependency.
   - Weights come from three sources, in order: inlined at build/edge time, then localStorage cache, then the default. They never block on the network, and fresh weights are fetched asynchronously for the next view.
   - Edge mode (Vercel middleware, Cloudflare Worker) strips losing variants from the HTML server-side, so the page carries zero JS cost.
3. **Sticky assignment**: a first-party visitor id and a deterministic hash for fixed-share/A/B. Bandit assignments stay pinned for the visit (configurable).
4. **Bandit engine**: Beta-Bernoulli Thompson sampling per slot, 10% control and 5% exploration (configurable), floors/caps, and delayed-reward windows. Value objective (value per visit). Segment-level posteriors with hierarchical shrinkage for device/source/campaign.
5. **Classic A/B mode** (`fixed_share`, `weights`) and conditions (`only` / `never`).
6. **Analytics adapters**: one `exposure` event per slot per view and a `convert()` passthrough. Adapters for GA4/GTM dataLayer, PostHog, Segment, Amplitude, Mixpanel, Plausible, Umami and a custom callback. Consistent event schema (`sm_exposure`: page, slot, variant, is_control, policy_version).
7. **Collector + trainer (self-hostable)**: an ingest endpoint for exposures and conversions (idempotent ids), a scheduled trainer, and published weights JSON on a CDN. Reference deploys: Cloudflare Worker with D1, or Node with Postgres/SQLite. An optional "bring your own data" trainer reads exposures and conversions from PostHog or a GA4 BigQuery export.
8. **Failover**: unreachable collector → cached or default weights. An event outbox with retry. A kill switch that forces defaults.
9. **SEO/bots**: bots always get defaults. Hidden variants get `data-nosnippet`. No cloaking.
10. **CLI**: `init`, `validate`, `build` (generate CSS and inline weights), `status`, and `report` (JSON). **Agent skill** (SKILL.md) so Claude Code and others can propose variants.
11. **Minimal dashboard**: per-slot variant share, posterior conversion rate with credible intervals, P(best), lift vs control, and segments.
12. **Privacy**: no PII, no raw IP, first-party only, and a consent hook (`sm.consent(false)` → defaults, no tracking).

### Later
Ad-aware audiences, LinUCB/neural contextual policies, variant lineage warm-starts, a Stripe/Shopify value connector, MCP server, a visual editor, Shopify theme app.

## 4. Validation plan ("fully test and validate")
- **Unit tests**: sampler, hashing, conditions, config schema.
- **Simulation harness**: synthetic traffic with known true rates. It must show the bandit beats a 50/50 split on regret, converges to the best arm, and that the control holdout estimates lift without bias.
- **Flicker/perf tests (Playwright)**: filmstrip or first-paint screenshot shows the chosen variant only. CLS ≈ 0 and no LCP regression vs baseline. Bundle-size budget enforced in CI.
- **Failover tests**: collector down, slow network, JS disabled, cookie blocked, and bot user-agent.
- **Analytics adapter contract tests**: each adapter receives the correct exposure payload.
- **E2E demo site**: a demo site that dogfoods it, like RoutingCat's homepage, deployed on Vercel and Cloudflare.

## 5. Decisions (2026-11-16)
1. **Learning data:** Switchman's own self-hosted collector by default (Node + SQLite, or Cloudflare Workers + D1). Training from an existing warehouse (PostHog, GA4 BigQuery) comes later as an optional source.
2. **v1 installs:** script tag (plus `switchman build --inline` for static sites), Next.js proxy/middleware, Cloudflare Worker.
3. **Name:** Switchman (renamed from OpenCrow on 2026-11-16). The switchman at the lever sends each visitor down the right track. Domains: switchman.sh (primary), switchman.co.

**Spec change:** the browser runtime is 4.9 KB gzipped *including* seven analytics adapters, hold mode and identify, not the ≤2 KB first targeted for the decision part alone. The CI budget is 5 KB.
4. **Shape (2026-11-16):** a toolbox, not a platform. Everything beyond `decide()` and the trainer is optional (collector, edge, dashboard, autopilot, MCP, PostHog source, Stripe connector). Agent-driven: config in the repo, CLI/MCP, scheduled PRs. Deliberately out of scope: Slack/alert integrations, no-code copy editing, CMS plugins. A hosted Shopify app is the candidate commercial/marketer product (design in SHOPIFY.md).
