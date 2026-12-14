# Browser and edge delivery

Use the blocking snippet on static pages where first-visit measurement matters.
The collector gives scripts and policies a 60 second HTTP lifetime with mandatory
revalidation. Its process cache can lag other instances by up to 10 seconds.
The browser refreshes policy in the background and keeps that copy for 60 seconds.
A newer known version takes precedence even if it has expired. An expired
decision shows the markup default and triggers a refresh for the next navigation.
A kill applies to new decisions. It doesn't replace content on an open tab.
The collector discards browser events while its policy is off.

**CLI inline builds use the embedded decision for 120 seconds** from script
generation. Later visits load a live collector script asynchronously and hide
only the slots while waiting. The timeout is 1,000 ms by default. On timeout
the markup defaults stay visible and the late decision is ignored. Allow the
collector script origin in your content security policy for this fallback.
Direct callers of `Switchman.init` can pass an absolute millisecond `expires`
alongside `e`. Without the CLI wrapper, an expired copy shows defaults and
refreshes for the next navigation. A caller omitting the timestamp owns the
embedded policy lifetime.

The edge waits up to `timeoutMs` (300 ms by default) for cold and expired
policies. Concurrent requests share one refresh. A timeout aborts the fetch.
On failure the request passes through with no new decision, and the next
request can retry. The default in-process TTL is 60 seconds. A custom loader
must also bound the age of any data it returns.

## Measurement

The first animation frame after DOM readiness checks that the assigned direct
child exists, has visible computed visibility and contains a layout rectangle.
Missing alternatives leave the default intact. A missing, hidden or empty
choice does not produce an exposure. Keep one slot of each name on the page
and render its content by DOM readiness. This check doesn't establish viewport
intersection, user attention or paint through an opaque overlay.

`switchman build` adds `loading="lazy"` to images inside hidden variants
unless a loading attribute already exists. Set explicit `loading="eager"` on
critical images when testing shows that delaying them hurts LCP. Browsers
can preload the markup default even when another variant wins. The edge HTML
rewriter can remove unselected markup before it reaches the browser.

The runtime stores up to 50 pending request bodies per site, each with at most
50 events. Requests of 64 KiB or more use ordinary fetch. Smaller requests use keepalive.
Browsers supporting AbortSignal.timeout limit each attempt to ten seconds. An acknowledged HTTP success removes that exact body. HTTP errors
and network failures leave it queued for the next event, online notification
or eligible page, including unrouted pages. A retry keeps the original visitor,
visit, policy version and conversion ID. The collector timestamps receipt.
Use a stable order ID and trusted server-side reporting for purchases. Blocked
storage limits retries to the current document. Storage limits, concurrent
writers and closing a tab can still lose data. `switchman.optOut()` clears the
local queue and stops further sends on the page.

## Optional integrations

Before the runtime, set `window.__smAdapters = ['ph', 'ga']` to select PostHog
and Google Analytics. Other codes are `seg`, `amp`, `mp`, `pl` and `um` for
Segment, Amplitude, Mixpanel, Plausible and Umami respectively. Omit the setting
for auto-detection. An empty array disables third-party forwarding. Local
listeners and the collector stay active. Set `window.__smConsent = false`
before the runtime to prevent browser measurement entirely.

After consent and runtime initialization, import the optional module from a
bundled application or serve `packages/runtime/dist/signals.js` as an ES module.

```js
import { start } from '@switchman/runtime/signals'

const stop = start(['visibility', 'click', 'dwell', 'scroll', 'form', 'vitals', 'errors'])
// Call stop() before unmounting the page.
```

Each signal uses the existing `track` path once per event name per installation.
These events contribute to raw conversion totals. Select only desired outcomes
in the objective. No form contents, clicked text or error messages are sent.

| Group | Events |
| --- | --- |
| visibility | `sm_visible_<slot>` on positive intersection of a selected element or its children for display:contents |
| click | `sm_click_<slot>` |
| dwell | `sm_dwell_ms` at first hide or page exit |
| scroll | `sm_scroll_25`, `sm_scroll_50`, `sm_scroll_75`, `sm_scroll_100` |
| form | `sm_form_input`, `sm_form_invalid`, `sm_form_submit` |
| vitals | `sm_lcp_ms`, `sm_max_interaction_ms`, `sm_layout_shift_sum` when observed and positive |
| errors | `sm_error`, `sm_rejection` |

Visibility requires child elements inside a display:contents wrapper. Vitals
depend on PerformanceObserver support. The maximum observed interaction and
sum of unexpected shifts are diagnostics. They do not calculate official INP
or windowed CLS.

## Local measurements

Run `pnpm --filter @switchman/runtime build`, then
`CHROME_CHANNEL=chrome pnpm exec tsx sim/delivery.ts`. Omit the environment
variable for Playwright Chromium. To compare against the baseline, copy the
same benchmark into a checkout of `3cfa615` and rebuild that runtime first.

Measured on Node 24.22.3 and Chrome 158.0.8127.108. The fixture expands the demo
to 12 pages with 3 slots each and 12 hero segments per page. It always chooses
the markup default to keep visible content constant. Gzip uses level 9.
Timestamps in policies and expiry fields cause small compressed size changes.

| Metric | Baseline | Updated |
| --- | ---: | ---: |
| Runtime gzip bytes | 4,948 | 5,111 |
| Policy raw bytes | 10,977 | 10,977 |
| Policy gzip bytes | 1,207 | 1,207 |
| Combined blocking script gzip bytes | 6,299 | 6,479 |
| Edge cold decision ms | 0.053 | 0.050 |
| Edge warm decision ms | 0.009 | 0.008 |
| First contentful paint ms | 188 | 172 |
| Largest contentful paint ms | 188 | 172 |
| Layout shift | 0 | 0 |
| Main thread task time ms | 78.965 | 57.516 |
| Hidden image requests | 4 | 0 |

The optional signals module adds 1,153 gzip bytes only when imported. The
5,120 byte build limit applies to the runtime with all analytics adapters.
The policy is additional.

Times are upper medians. Edge trials use 100 fresh instances after 10 warmups,
each followed by a cached decision. The in-memory fetch includes response
parsing and excludes network delay. Browser trials use 10 fresh mobile contexts
at 390 x 844, 4x CPU slowdown, 50 ms network latency and 4 Mbps down. The
fixture uses a local HTTP server and small SVG assets. TaskDuration covers the
whole page through 500 ms after load. Background policy refresh is outside the
sample. Timing differences are noisy and do not establish a production speedup.
The reduction in unselected downloads applies to this stamped fixture.
