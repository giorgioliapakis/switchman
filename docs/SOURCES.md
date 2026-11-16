# Outcome sources and connectors

Switchman learns from **outcomes**. Each outcome is one exposure (a visitor saw variant X of a slot during a
visit) together with what happened afterwards: how many objective conversions landed inside the window, and
their value. The trainer doesn't care where these rows come from. A **source** is anything that can produce them.

Sources are optional plug-ins. The built-in collector is the default, and it is all most sites need.

| Source | Where exposures come from | Where conversions come from | Use when |
|---|---|---|---|
| `collector` (default) | The runtime's beacon to `/v1/e` | `switchman.track()`, `POST /v1/sites/:site/events`, connectors | Always works. Nothing else to run. Trusted server values. |
| `posthog` | `switchman_exposure` events the runtime already sends to PostHog | Your existing PostHog events (`purchase`, `signup`, …) | Your conversions already live in PostHog and you don't want to instrument them twice |
| warehouse (write your own) | GA4 BigQuery export, Snowflake, ClickHouse… | Same warehouse | Big sites, or when the warehouse is the source of truth |

**Connectors** are a different thing. A source *reads* outcomes. A connector *feeds conversions into the
collector* from a third party: Stripe is the first. A connector only makes sense with the collector source.

## The interface

`packages/server/src/sources/types.ts`:

```ts
interface OutcomeQuery {
  site: string;
  from: number; until: number;   // exposures with from <= ts <= until (epoch ms); until = now - window
  events: string[];              // objective events
  windowMs: number;              // conversions within this long after the exposure (60 s slack before)
  serverValueOnly: boolean;      // only count values you can vouch for (not browser-sent)
}

interface OutcomeRow {
  vid: string; visit: string; page: string; slot: string; variant: string;
  how: string;   // C control | F fixed | E explore | B bandit | U uniform | D ineligible
  ctx: string;   // JSON object string, e.g. '{"device":"mobile","country":"AU"}'
  conv: number;  // conversions in the window
  value: number; // summed value in the window (0 if none / untrusted)
}

interface OutcomeSource { readonly name: string; outcomes(q: OutcomeQuery): Promise<OutcomeRow[]> }
```

To write an adapter correctly:

1. **Return one row per (vid, visit, page, slot):** the visitor's *first* exposure in that visit. Duplicates inflate counts.
2. **Attribute a conversion to an exposure** when `exposure.ts - 60s <= conversion.ts <= exposure.ts + windowMs`. One conversion can count for several slots, which is intended because every slot on the page contributed. `conv` counts conversions, and the trainer treats `conv > 0` as a success.
3. **Return only closed windows.** The trainer already passes `until = now - window`, so filter on it.
4. **Pass `how` through unchanged.** The trainer leaves `C` (control) and `D` (ineligible) out of the bandit but still uses `C` to measure lift.
5. **Keep `ctx` to the dimensions the slots personalise by** (`device`, `source`, `country`, …), with the same values the runtime produces (`mobile|tablet|desktop`, and so on). Missing keys read as "none".
6. **Respect `serverValueOnly`.** If you can't tell where a value came from, return 0, or make trusting it an explicit option.
7. **Throw `SourceError`** on upstream failure. Never return partial data silently: a truncated lookback biases the model.

### Collector (default)

```ts
import { collectorSource } from '@switchman/server/sources'; // needs a "./sources" export; until then import packages/server/src/sources/index.ts
const source = collectorSource(store); // wraps Store.outcomes
```

### PostHog

```ts
import { posthogSource } from '@switchman/server/sources'; // needs a "./sources" export; until then import packages/server/src/sources/index.ts
const source = posthogSource({
  host: 'https://eu.posthog.com',   // or us., or self-hosted
  projectId: 12345,
  apiKey: env.POSTHOG_PERSONAL_API_KEY, // personal key with "Query Read" (phx_…), never the public phc_ key
  // valueProperties: ['value', 'revenue'], joinOn: 'person_id', trustClientValues: false
});
```

How it works:

* **Exposures.** These are PostHog `switchman_exposure` events with `sm_page`, `sm_slot`, `sm_variant`, `sm_how`, `sm_control`, `sm_vid` and `sm_visit`. They are deduplicated in SQL to the first event per (`sm_vid`, `sm_visit`, page, slot).
* **Conversions.** These are your objective event names, joined on `person_id` (or `distinct_id` with `joinOn: 'distinct_id'`) inside the window. Joining on the person means a conversion sent from your backend under the identified user still counts after `posthog.identify()` merged the anonymous visitor.
* **Value.** The value is the first numeric property among `valueProperties` (default `value`, then `revenue`). When the trainer asks for server-only values (it always does), values from `posthog-js` events (`$lib = 'web'`) count as 0. Values from server SDKs count. Set `trustClientValues: true` to change that, for example when a Shopify web pixel sends the purchase.
* **Context.** `$device_type` maps to `device` (`mobile|tablet|desktop`, anything else is dropped) and `$geoip_country_code` maps to `country`. Other runtime dimensions (traffic source, campaign, new/returning) aren't in PostHog's exposure event, so slots that personalise by them fall back to the overall allocation under this source.
* **Safety.** Event names become escaped string literals, and anything with control characters or over 200 characters is rejected. Property names must match `[A-Za-z_$][A-Za-z0-9_$]*` and are never escaped. Times and windows are integers. Nothing from config is interpolated raw.

Limits, from [PostHog's query API docs](https://posthog.com/docs/api/queries) as of Nov 2026:

| Limit | Value |
|---|---|
| Requests per project | ~240 per minute, 2,400 per hour, 3 concurrent |
| Execution time | 10 s per query |
| Rows per query | `LIMIT` of at most 50,000 |
| Pagination | `OFFSET` is rejected for personal keys |

Because `OFFSET` isn't available, the source pages **by time**:

* The lookback is split into 1-day chunks, queried one after another.
* A chunk that returns a full page is halved and re-queried, down to 1 minute. Past that it throws.
* A visit that straddles a chunk boundary keeps its earlier exposure.
* There's a safety cap of 2 M exposures (`maxRows`).

A 30-day lookback is about 30 queries per training run. Hourly training on many sites can hit the hourly
budget. Train less often, or use a warehouse source.

What PostHog training can't do:

* It can't see exposures from visitors who blocked PostHog.
* It doesn't have the collector's server-trusted values unless you send purchases from a server SDK.

Keep the collector running alongside it if you want the dashboard's live counts.

### Writing a warehouse adapter: GA4 BigQuery export (skeleton)

GA4 exports `events_*` tables with `event_params` as a repeated key/value field. The runtime sends
`switchman_exposure` to `gtag`/`dataLayer` with the same `sm_*` parameters.

GA4 custom parameters have to be registered as custom dimensions to show up in the GA4 UI. The BigQuery export
includes them either way.

A minimal adapter:

* Runs this SQL with your BigQuery client of choice, using **query parameters** (`@from_us`, `@until_us`, `@window_us`, `@events`) and never string interpolation.
* Maps each result row to an `OutcomeRow`.

```sql
-- Timestamps in GA4 export are microseconds (event_timestamp, INT64).
WITH x AS (
  SELECT
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_vid')     AS vid,
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_visit')   AS visit,
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_page')    AS page,
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_slot')    AS slot,
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_variant') AS variant,
    (SELECT value.string_value FROM UNNEST(event_params) WHERE key = 'sm_how')     AS how,
    user_pseudo_id, device.category AS device, geo.country AS country, event_timestamp AS ts
  FROM `project.analytics_123456.events_*`
  WHERE _TABLE_SUFFIX BETWEEN FORMAT_DATE('%Y%m%d', DATE(TIMESTAMP_MICROS(@from_us)))
                          AND FORMAT_DATE('%Y%m%d', DATE(TIMESTAMP_MICROS(@until_us)))
    AND event_name = 'switchman_exposure'
    AND event_timestamp BETWEEN @from_us AND @until_us
  QUALIFY ROW_NUMBER() OVER (PARTITION BY vid, visit, page, slot ORDER BY event_timestamp) = 1
),
c AS (
  SELECT user_pseudo_id, event_timestamp AS ts,
         COALESCE(ecommerce.purchase_revenue,
                  (SELECT COALESCE(value.double_value, value.int_value) FROM UNNEST(event_params) WHERE key = 'value'), 0) AS value
  FROM `project.analytics_123456.events_*`
  WHERE _TABLE_SUFFIX BETWEEN FORMAT_DATE('%Y%m%d', DATE(TIMESTAMP_MICROS(@from_us - 60000000)))
                          AND FORMAT_DATE('%Y%m%d', DATE(TIMESTAMP_MICROS(@until_us + @window_us)))
    AND event_name IN UNNEST(@events)
)
SELECT x.vid, x.visit, x.page, x.slot, x.variant, x.how, LOWER(x.device) AS device, x.country,
       COUNTIF(c.ts IS NOT NULL) AS conv, COALESCE(SUM(c.value), 0) AS value
FROM x
LEFT JOIN c
  ON c.user_pseudo_id = x.user_pseudo_id
 AND c.ts BETWEEN x.ts - 60000000 AND x.ts + @window_us
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
```

Notes for this adapter:

* `geo.country` is a country *name* in the GA4 export, so map it to ISO-2 yourself if you personalise by country.
* Purchase values in GA4 come from the browser, so treat them like `trustClientValues`.
* Joining on `user_pseudo_id` follows GA4's own client id. Joining on `sm_vid` sent on the conversion event is stricter if you can add it.
* Snowflake, ClickHouse and Postgres follow the same shape: dedupe exposures with a window function, then a left join on the visitor with a time-range condition.

## Stripe connector

`handleStripeWebhook(rawBody, signatureHeader, signingSecret, opts?)` does two things:

1. It verifies the `Stripe-Signature` header. That means HMAC-SHA256 over `"{t}.{rawBody}"` with WebCrypto, a constant-time comparison against every `v1`, and a 300 s tolerance. It runs on Node and Cloudflare Workers.
2. It returns `{ conversions, ignored }`.

A bad signature throws `StripeSignatureError` with `code` set to one of `missing_header`, `bad_header`, `expired`, `mismatch` or `bad_payload`. Respond 400. Anything else, including ignored events, should get a 200 so Stripe stops retrying.

| Stripe event | value | vid | account |
|---|---|---|---|
| `checkout.session.completed` (paid / no payment required) and `checkout.session.async_payment_succeeded` | `amount_total` | `client_reference_id`, else `metadata.sm_vid` | `metadata.sm_account`, else `customer` |
| `payment_intent.succeeded` | `amount_received` | `metadata.sm_vid` | `metadata.sm_account` (no `customer` fallback, which avoids double-counting Checkout's own intents) |
| `invoice.paid` (subscription revenue; $0 invoices skipped) | `amount_paid` | `sm_vid` in invoice / `subscription_details` / `parent.subscription_details` / line metadata | same `sm_account`, else `customer` |

How amounts and ids are handled:

* **Currency units.** Amounts are converted from minor units. Zero-decimal currencies (JPY, KRW, VND, CLP, …) are not divided. Three-decimal currencies (KWD, BHD, JOD, OMR, TND) are divided by 1000.
* **Conversion id.** Each conversion's `id` is the Stripe **event id**, so webhook retries are idempotent in the collector (`INSERT OR IGNORE`).
* **Event name.** The event name defaults to `purchase`. Override it with `eventName: 'subscribe'` or per type: `{ 'invoice.paid': 'renewal' }`.

### Passing the visitor id into Checkout

The runtime stores the visitor id in the first-party `sm_vid` cookie. Read it on your server when you create the
session:

```ts
// e.g. a Next.js route handler / Express handler
const vid = cookies().get('sm_vid')?.value; // [0-9a-z], safe for client_reference_id
const session = await stripe.checkout.sessions.create({
  mode: 'payment',
  line_items: [{ price: 'price_123', quantity: 1 }],
  success_url: 'https://example.com/thanks',
  client_reference_id: vid,                       // read by the connector
  metadata: { sm_account: user?.id ?? '' },       // optional
  // subscriptions: copy it onto the subscription so renewals (invoice.paid) carry it too
  // subscription_data: { metadata: { sm_vid: vid ?? '' } },
});
```

For PaymentIntents set `metadata: { sm_vid: vid }`. Then subscribe the webhook endpoint to
`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `payment_intent.succeeded` (only if you
tag intents yourself) and `invoice.paid`.

Renewals often land long after the objective window. They only count for learning if the window is long enough,
for example `objective.window: "30d"` with `value: true`.

Conversions that carry only an `account` and no `vid` need an account → visitor mapping to be attributed. The
collector doesn't keep one yet, so pass `sm_vid` whenever you can.
