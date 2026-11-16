---
name: switchman
description: Add, edit, analyse, promote and retire Switchman page variants (adaptive conversion optimisation). Use when the user wants to test copy/CTAs/images/sections, "optimise conversion", write a new challenger, check which variant is winning, act on Switchman's recommendations, or set up Switchman on a site.
---

# Switchman

Switchman sends each visitor to the page variant most likely to convert, using a Thompson-sampling
bandit with optional per-segment splits. It keeps a 10% control on the defaults and reports the lift.
Variants live in the page's own markup, and `switchman.config.json` (in the repo) declares them.
You write the variants. Switchman measures them. A human merges.

Every command takes `--json`. Admin commands need `SWITCHMAN_ADMIN_KEY`. The collector comes from the config, or from `SWITCHMAN_COLLECTOR`.
If the `switchman` MCP server is connected, prefer its tools (`switchman_status`, `switchman_results`,
`switchman_plan`, `switchman_brief`, `switchman_learnings`, `switchman_doctor`, `switchman_history`). They return the same data.

## Setup (once)
1. Run `npm create switchman <site>`. It writes the config and prints the `<head>` snippet. Then `npm install --save-dev @switchman/cli` so `npx switchman` works in the project.
2. Install in one of these ways:
   - **Script tag, first in `<head>`**, synchronous.
   - `switchman snippet --hold` for an async script that hides only routed slots, for at most `wait_ms`.
   - `switchman build <dist> --inline` for static sites.
   - Next.js: `proxy.ts` with `switchman({ site, collector })`, which is dynamic via `variantFor(await cookies(), page, slot)`. Add `rewrite: ['page']` for SSG pages under `app/sm-v/[combo]/…` with `comboParams` / `parseCombo`. Keep a plain defaults page for bots.
   - Cloudflare Worker: `@switchman/edge/worker`.
3. Track the objective:
   - `switchman.track('signup')` in the browser;
   - `switchman.identify(accountId)` after login or signup, so later server conversions join the visitor;
   - trusted values from the server: POST `{ events: [{ id, vid | account, event, value }] }` to `/v1/sites/<site>/events` with the site secret;
   - or the Stripe webhook connector (`/v1/sites/<site>/connectors/stripe`, `SWITCHMAN_STRIPE_WEBHOOK_SECRET`). Pass the `sm_vid` cookie as `client_reference_id`.
4. Run `npx switchman validate --html <built dir>`, then `npx switchman push`. Then run `npx switchman doctor`.

## Writing a challenger (the core loop)
1. **Brief first:** `npx switchman brief <page>/<slot> --html <built dir>`. It shows current results, what has already been tried, the learnings library, and the live markup. Don't repeat an idea the learnings already settled.
2. The slot wrapper is `<div data-sm-slot="hero">`. Each variant is a **direct child** with `data-sm-variant="<key>"`.
   - The config's first variant is the default and is the only one without `hidden`.
   - Every other variant has `hidden`. `switchman build` adds `data-nosnippet`.
3. Add the key to `pages.<page>.slots.<slot>.variants`. Keys are `[A-Za-z0-9_-]`, at most 40 characters. Fill in `variant_info.<key>`:
   - `hypothesis`: one sentence, the "why".
   - `tags`, e.g. `["social-proof", "urgency"]`.
   - `parent`: the variant it was derived from. This gives a warm start.
   - Optionally `expect` (e.g. `0.1` for +10%). It is a prior that evidence overrides, so stay modest.
4. Rules:
   - **One idea per variant**, so the result teaches something.
   - Keep roughly the default's height, to avoid layout shift. Images in hidden variants get `loading="lazy"`.
   - **Never change prices, legal terms or claims** without the user's explicit sign-off.
   - Keep 2–4 live variants per slot. More dilutes traffic.
   - Editing an existing variant's markup starts fresh evidence for it. Prefer a new key for a new idea.
5. `switchman validate --html <dir>` must pass. Deploy the page, then `switchman push`. Preview with `?sm=hero:<key>`.

## Reading results
- `switchman show` gives the short view: a label per variant (favored, learning, losing, new, prior, guarded, paused, retired), a 0–100 signal, traffic share and lift vs control.
- `switchman report` gives full intervals, P(best), measured comparisons on randomised traffic, segments, outcomes and guardrails.
- `switchman pulse` shows live traffic and conversions per hour. `switchman doctor` checks sample-ratio mismatch, tracking gaps, missing slots and drift.

When reporting:
- Don't call a winner below P(best) 0.95, under ~100 conversions per arm, or with less than a week of data. The planner applies the same bar.
- If doctor reports a tracking gap or SRM, report that **first**: the numbers are suspect until it's fixed.
- Mention segment splits only when present. They appear only with strong evidence.

## Acting
`switchman plan` ranks the recommendations. Do what they say:

| type | what to do |
|---|---|
| `promote` | `switchman act promote page/slot:key` (live, no deploy). Then **codify** it. |
| `retire` | `switchman act retire page/slot:key`, then remove it from the markup and config in a PR |
| `codify` | Live state differs from the code. Make the winner the default in the markup and config, remove retired variants, deploy and push, then `switchman act reset page/slot` |
| `challenge` | Write a new challenger (loop above) |
| `personalize` | Propose adding `personalize_by` (`device`, `source`, `ad_network`, `campaign`, `visit`, `time_of_day`, `day_type`, `country` or a custom dimension) and explain the evidence |
| `fix` | Tracking problem. Investigate before anything else |

`switchman autopilot` lists what autopilot would apply. `--apply` applies only promote and retire.
Ask before running `act` or `--apply` unless the user has said autopilot is on.
Undo with `switchman act reset page/slot` or `switchman act revert <version>` (see `switchman history`).

## Config knobs
| Knob | What it does |
|---|---|
| `objective` | `{ events, window, value, cap }`, per page via `pages.<p>.objective` |
| `outcomes` | Reported only, never steers |
| `guardrails` | `{ "refund": "down" }`. A variant that clearly worsens one is held at its floor |
| `fixed_share` + `weights` | Classic sticky A/B |
| `only` / `variant_rules.<v>.only` / `never` | Conditions, e.g. `{ "device": "mobile" }`, `any`, `all`, `not`, or an audience name |
| `personalize_by` | Up to 4 dimensions |
| `dimensions` | `{ "plan": { "from": "cookie:plan" } }`. `from` can be `query:`, `cookie:`, `global:`, `meta:` or `header:` |
| `floor`, `cap` | Per-variant traffic bounds |
| `control`, `explore`, `wait_ms` | Control share, exploration share, hold-mode wait |
| `autopilot` | `{ promote, retire, confidence, min_conversions, min_days }` |
| `source` | `{ "type": "posthog", "host", "project_id" }`. The key comes from env, never the config |

## Safety
- `switchman kill` sends everyone to defaults immediately. `kill --on` resumes.
- Secrets (admin key, site secret, PostHog key, Stripe secret) never go in `switchman.config.json` or the markup.
