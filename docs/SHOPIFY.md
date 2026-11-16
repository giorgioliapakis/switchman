# Switchman for Shopify (design draft, Nov 2026)

**Switchman for Shopify** is the hosted, commercial product for marketers: an App Store app that auto-optimises
storefront sections. A marketer installs it, picks a few sections (hero, headline, CTA, announcement bar, product
page copy), approves AI-written variants, and the bandit routes traffic and reports revenue lift against the
always-on control.

There is no code, no self-hosting, and no flicker. The open-source Switchman stays the developer and agent toolkit,
and the Shopify app is built on top of it.

The design below relies on platform facts checked against shopify.dev in November 2026, with sources linked
inline. Each claim is tagged with how sure we are:

* **[verified]** comes from official docs.
* **[unverified]** comes from community or third-party sources.
* **[assumption]** is our own and needs a spike.

## 1. Platform constraints that shape the design

**Liquid can't decide per visitor.**

* The Liquid `request` object exposes only `design_mode`, `host`, `locale`, `origin`, `page_type`, `path` and `visual_preview_mode`. There are no cookies or headers. [verified, https://shopify.dev/docs/api/liquid/objects/request]
* Storefront pages are also cached aggressively. Community reports say app metafields read from Liquid can be stale for hours, and Shoplift documents theme caches staying stale for days. [unverified: https://community.shopify.dev/t/app-metafields-in-theme-app-extension-are-cached-in-liquid-for-several-hours-before-refreshing/23217, https://docs.shoplift.ai/partners-and-developers/performance/shopify-caching]
* **So the decision has to happen in the browser, before first paint, with every variant already in the HTML.** That is exactly how Switchman's script mode works.

**Theme changes must go through theme app extensions.**

* Requirement 5.1.1 rules out editing theme code directly. [verified, https://shopify.dev/docs/apps/launch/shopify-app-store/app-store-requirements]
* *App embed blocks* render just before `</head>` or `</body>`, or in `compliance_head`. They are global, and the merchant switches them on with a deep link. [verified, https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration]
* *App blocks* go inside sections that accept `@app` blocks, which means Online Store 2.0 JSON templates. The merchant has to add them in the theme editor. [verified, same page]
* Size limits:

  | Item | Limit |
  |---|---|
  | All Liquid combined | 100 KB |
  | Whole extension | 10 MB |
  | Compressed JS (suggested) | 10 KB |
  | Compressed CSS (suggested) | 100 KB |

  [verified, same page]
* Script tags stop running on storefronts on **1 Mar 2027**, and no new ones can be created after 1 Oct 2026. Theme app extensions are the only route. [verified, https://shopify.dev/docs/apps/build/online-store/script-tag-deprecation]

**Storefront performance is a listing requirement.**

* An app may not lower the Lighthouse performance score by more than **10 points**. The score is weighted Home 17%, Product 40%, Collection 43%. [verified, https://shopify.dev/docs/apps/launch/app-requirements-checklist]
* Built for Shopify repeats the rule (2.2.1) and also requires theme app extensions. [verified, https://shopify.dev/docs/apps/launch/built-for-shopify/requirements]

**Checkout tracking means Web Pixels.**

* App pixels run in a strict sandbox (a web worker). They subscribe to standard events, `checkout_completed` among them. [verified, https://shopify.dev/docs/api/web-pixels-api, https://shopify.dev/docs/api/web-pixels-api/standard-events]
* `checkout_completed` carries `order.id`, `totalPrice {amount, currencyCode}` and the line items. [verified, https://shopify.dev/docs/api/web-pixels-api/standard-events/checkout_completed]
* Pixels can read cookies through the async `browser.cookie.get(name)`. [verified, https://shopify.dev/docs/api/web-pixels-api/standard-api/browser]
* Pixels only load after the consent they declare in `[customer_privacy]`. [verified, https://shopify.dev/docs/api/web-pixels-api/pixel-privacy]
* The protected customer data policy has been enforced on app pixels since 10 Dec 2025. [verified, https://shopify.dev/changelog/posts/protected-customer-data-scopes-required.md]

**Storing variants: metafields and metaobjects.**

* Apps can own reserved namespaces (`$app`) and read them in Liquid, e.g. `shop.metaobjects["$app:..."]`. [verified, theme app extension configuration page above]

| Item | Limit |
|---|---|
| Metaobject definitions per app | 128 |
| Fields per definition | 40 |
| Unique handle lookups per Liquid render | 20 |
| Metafield value | 64 KB, or 128 KB for `json` |

[verified, https://shopify.dev/docs/apps/build/custom-data/metaobjects/metaobject-limits, https://shopify.dev/docs/apps/build/custom-data/metafields/metafield-limits]

**App Proxy** (`/apps/<prefix>/…` on the shop domain) strips `Set-Cookie`, and its caching isn't documented. [verified, https://shopify.dev/docs/apps/build/online-store/app-proxies]
That makes it a poor fit for the decision path. It is fine as a first-party collector endpoint, because beacons to
the shop's own domain avoid ad blockers' third-party lists. [assumption]

**Hydrogen / Oxygen** runs on Cloudflare `workerd`. [verified, https://shopify.dev/docs/storefronts/headless/hydrogen/fundamentals]
`@switchman/edge`, which already runs in Workers, can decide in the server entry or a loader and render only the
chosen variant. [assumption: matches our Worker tests, not yet tried on Oxygen]

**Billing.** All charges must go through Shopify's Billing API or App Pricing. [verified, requirement 1.2.1]
Revenue share is 0% on the first US$1M of lifetime app revenue, then 15%, plus a 2.9% processing fee.
[verified, https://shopify.dev/docs/apps/launch/distribution/revenue-share]

**GDPR webhooks.** `customers/data_request`, `customers/redact` and `shop/redact` are mandatory and HMAC-verified.
`shop/redact` arrives 48 h after uninstall. [verified, https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance]

## 2. Architecture

```
 Shopify admin (embedded app, React Router + Polaris)
   │  pick section → AI drafts variants → marketer approves → "Go live"
   ▼
 Switchman Cloud (proprietary, multi-tenant)                Switchman core (MIT, shared)
   • shop ↔ site mapping, OAuth, Billing API               • config/policy compiler, decide()
   • variant authoring + AI generation + brand guardrails  • Thompson trainer, lift vs control
   • writes metaobjects / policy metafield via Admin API   • collector schema + Store, sources
   • hosted collector (Workers + D1/Postgres), trainer     • browser runtime (~4.4 KB gz)
   • order verification (Admin API), GDPR webhooks
   ▼
 Storefront (theme app extension)
   • App embed (head): inline runtime + policy → decides before <body> paints
   • App blocks: "Switchman Text", "Switchman Hero", "Switchman Banner"…  render ALL approved variants,
     default visible, others `hidden` (same data-sm-slot / data-sm-variant markup as OSS)
   • Web pixel: checkout_completed → {order id, total, currency, sm_vid} → collector
```

### Authoring (marketer-friendly)

1. **Pick a slot.** In the embedded admin the marketer chooses a template and an Switchman block (or "add an Switchman block here" through a theme-editor deep link). Each block instance is one slot.
2. **Draft variants.** The AI drafts 3–5 variants of the content: headline, subcopy, CTA label, image choice from the store's files, or the announcement text. It works from the store's products, existing copy and brand voice settings, and runs guardrails: no invented discounts or claims, length limits per field, and the store's locales.
3. **Approve.** The marketer edits and approves. Nothing goes live unapproved.
4. **Store.** Each slot is an app-owned metaobject (`$app:sm_slot`) with fields for slot key, variant list (`json`: `[{key, heading, body, cta, image}]`), status and content hash. A shop-level app metafield (`json`) holds the compiled **policy**: allocations, control, version.
5. **Autopilot (the commercial hook).** When the trainer retires a loser (P(best) below a floor for N days), the app drafts a new challenger. The marketer either approves it, or turns on "auto-approve within guardrails". The control group keeps measuring the real lift the whole time.

### Zero-flicker decision on Liquid themes

1. The app block's Liquid renders **every** variant into the HTML: the default visible, challengers with `hidden` and `data-nosnippet`. There is no per-request logic, so it works with Shopify's page cache.
2. The **app embed block in `head`** outputs an *inline* `<script>` containing the Switchman runtime and the policy read from the app metafield, plus the one-line CSS rule. It is inline rather than a `javascript` asset, because asset scripts load async [verified] and an async script would flicker.
   * The embed lands just before `</head>`. That is still before any body content parses, so the decision sets `data-sm-*` before first paint. This is the same mechanism our Playwright filmstrip tests already check. [assumption: verify on Dawn plus 2–3 popular paid themes]
3. **Stale policies are tolerated by design.** If the Liquid cache serves a policy that is hours old, the runtime still decides correctly with it. It also refreshes the policy from the collector in the background into localStorage and prefers the newer one on the next view. Policy changes are hourly anyway, and the kill switch works through the same refresh path. [assumption: the kill switch takes effect on the *second* page view when Liquid is stale; document it]
4. **Cost.** The cost is about 4.5 KB gz of inline JS plus about 1–2 ms of main-thread work, with no extra request. We expect to stay well inside the 10-point Lighthouse rule, but have to **measure it on Shopify's weighted pages before submitting**. [assumption]

**Not supported in v1:** changing content inside *existing* theme sections that we don't render. Doing that means
swapping DOM after paint (flicker) or editing the theme, which isn't allowed. Marketers have to replace or add a
section with an Switchman block. This is the biggest product trade-off, and it is deliberate. We can revisit it
with a "below-the-fold only" DOM mode later.

### Purchase and revenue attribution

* **Primary path: web pixel plus server verification.**
  1. The app pixel subscribes to `checkout_completed` and reads `sm_vid` with `browser.cookie.get`.
  2. It POSTs `{shop, order_id, sm_vid}` to the collector.
  3. The collector fetches the order through the Admin API (`read_orders`) and records a **server-trusted** conversion: id = order GID, value = `currentTotalPriceSet` in shop currency.

  The value is trusted because it comes from Shopify, not the browser. This is the same trust model as the Stripe connector in `docs/SOURCES.md`.
  * [assumption] Shopify-hosted checkout is served on the shop's domain, so the storefront's first-party `sm_vid` cookie is readable from the pixel. Verify this, including Shop Pay and accelerated checkouts.
  * [verified] The pixel needs analytics consent, and a declined consent means no attribution. That is the correct behaviour, and the control comparison is unbiased as long as consent rates don't differ by variant.
* **Fallback path: cart attributes.** On `product_added_to_cart`, the storefront runtime writes `_oc_vid` to cart attributes with one `/cart/update.js` call. That value flows into the order's `note_attributes`, and an `orders/paid` webhook attributes it without a pixel. It costs an extra request per session and touches cart data, so it stays off by default. [assumption]
* **Objectives.**
  * The default is "revenue per visitor" over a 7-day window (`objective.value: true`, with a per-order value cap to tame outliers).
  * Also available: "add to cart" from the pixel's `product_added_to_cart`, which is faster to learn but only a proxy.
* **Protected customer data.** Order webhooks and Admin API order reads need protected customer data approval (level 1). We store only order id, total, currency and `sm_vid`, with no PII.

### Hydrogen stores

Ship `@switchman/edge` usage as a Hydrogen recipe: decide in `server.ts` or the route loader, render only the chosen
variant, and keep the pixel for purchases. These stores get zero client JS for decisions. We should position it as
the "developer" install, alongside the OSS docs.

## 3. Open source vs proprietary

| Shared (MIT, this repo) | Proprietary (Switchman Cloud / Shopify app) |
|---|---|
| `@switchman/core`: decide, policy compiler, trainer, stats | Embedded admin UI, onboarding, theme-editor deep links |
| Browser runtime, edge package (incl. Hydrogen recipe) | AI variant generation, brand voice, guardrails, autopilot loop |
| Collector, Store schema, outcome sources, Stripe connector | Multi-tenant hosting, metaobject/metafield sync, Billing API |
| CLI + agent skill (the agent-driven workflow) | Shopify order verification, GDPR webhook handling, support |
| Theme block *markup contract* (`data-sm-*`) | Theme app extension blocks themselves (Liquid, schemas, presets) |

Anything that decides traffic or computes lift stays open, so results are auditable and match what a self-hoster
would get. What we sell is convenience, AI authoring and hosting. Because it's MIT, someone could clone the app.
The moat is the authoring UX, the autopilot quality and App Store presence, not the algorithm.

## 4. Pricing ideas

**Competitor pricing:**

* **Shoplift:** $74 / $299 / $699 a month, tiered by monthly unique visitors. Section, template and theme tests, with price tests on higher tiers. [verified listing, https://apps.shopify.com/shoplift]
* **Intelligems:** priced by order volume, roughly A$102–A$515 a month, and strong on price testing. [verified listing, https://apps.shopify.com/intelligems]
* **ABConvert:** priced by orders since Apr 2026. [unverified pricing, https://docs.abconvert.io/configuration/pricing-plans]
* **Shopify Rollouts:** native and free. It does whole-theme A/B tests and gradual rollouts, but not section-level tests or bandits. [verified changelog, https://changelog.shopify.com/posts/schedule-publish-and-a-b-test-new-themes-and-checkout-and-customer-account-configurations; plan gating unverified]

**Proposal** (to validate with design partners):

| Plan | Price | Includes |
|---|---|---|
| Free | $0 | Up to 10k monthly visitors, 1 live slot, manual variants (AI drafts limited) |
| Growth | ~$99/mo | 100k visitors, 5 slots, AI drafts, hourly retrain, revenue objective |
| Scale | ~$299/mo | 500k visitors, unlimited slots, autopilot, per-segment routing (device, source, market) |
| Plus | custom | Hydrogen recipe support, multiple stores, SLA |

A pure "% of measured lift" price is attractive, because the control group makes lift measurable. It doesn't fit
Billing API plans cleanly, though: usage charges need a capped amount. If we want it, run it as a usage-based add-on
with a cap. [assumption]

## 5. Risks and unknowns (honest list)

1. **Theme compatibility.**
   * App blocks only work in OS 2.0 sections that accept `@app`, and vintage themes have only app embeds.
   * Some premium themes restrict `@app` blocks in hero sections.
   * Mitigation: ship our own full sections as app blocks (hero, banner, rich text), and test them on the top 10 themes by install base.
2. **Inline synchronous script versus review.** Shopify's performance guidance prefers async/deferred assets. A reviewer may question an inline blocking script even though it's small and makes no network request. Mitigations:
   * Lighthouse numbers in the submission.
   * An "async with hold" fallback mode (the runtime's existing `wait` option) for themes or reviewers that insist.
   * Uncertain until we submit.
3. **Liquid and metafield caching** delays content changes. A new variant's *content* only appears after the page cache refreshes, which can take hours according to unverified reports. The runtime must never route to a variant missing from the HTML; it already falls back to the default. Approve-to-live latency has to be shown honestly in the UI.
4. **Attribution gaps.** These include consent declines, cookie loss across checkout domains, and accelerated checkout flows. We have to measure the match rate (pixel orders with `sm_vid` ÷ all orders) and surface it.
5. **Shopify Rollouts competition.** Shopify could extend native testing to sections. Our differentiation is adaptive routing, per-segment winners, AI variants, and an open, auditable core.
6. **Protected customer data review** and data-residency questions for EU merchants. Plan for an EU-hosted collector.
7. **AI content liability.** Generated copy could promise discounts, shipping times or health claims. We need hard guardrails, mandatory human approval by default, and an audit log.
8. **Statistical expectations.** Small stores won't reach significance quickly. The UI must show uncertainty (P(best), intervals), not "winner!" banners.

## 6. Phased build plan

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Spike** (2–3 wks) | Dev store. Inline app embed + one "Switchman Text" app block on Dawn and 2 paid themes. App pixel reading `sm_vid` on `checkout_completed`. Admin API order verification. | Filmstrip shows no flicker. Lighthouse delta measured on home, product and collection. Pixel cookie match rate ≥ 90% on standard checkout. Metafield staleness measured. |
| **1. Private beta** (6–8 wks) | Embedded admin (slot list, manual variants, approve, go live). Hosted multi-tenant collector + trainer, using the OSS core unchanged. Revenue objective. GDPR webhooks. 5–10 design-partner stores (custom distribution). | Real lift readouts against control. No storefront incidents. Merchants can go from install to live in under 15 minutes. |
| **2. App Store launch** | AI drafting with guardrails. Billing API plans. Onboarding with theme-editor deep links. Listing, review, and Lighthouse evidence. Docs. | App approved. First paying installs. |
| **3. Autopilot + segments** | Challenger regeneration loop, per-segment routing (device, source, market), product-page copy slots, Hydrogen recipe. | Retention, and measured lift across ≥ 20 stores. |
| **4. Built for Shopify** | Admin web vitals, ≥ 50 net paid installs and ≥ 5 reviews (BFS thresholds), polish. | BFS badge. |

## 7. What changes in the open-source repo for this

* **Theme-block markup contract.** Document the `data-sm-*` contract so Liquid blocks emit it verbatim. No runtime changes are expected.
* **Shopify outcome source or connector.** Add one alongside `docs/SOURCES.md` that does `orderId → verified value` through the Admin API. It can live in OSS, so self-hosted Shopify users get it too.
* **Policy staleness.** The runtime already refreshes policies in the background. Make sure "newer policy wins" compares `version`, not fetch time.
