# Measurement and automatic decisions

Use the current control to measure the live policy against today's default. Promotion changes that default and starts a new comparison period. It does not force 100% allocation. For a long-running comparison, add a separate original holdout before launching. Keep the original markup in every subsequent release.

```json
{
  "site": "demo",
  "control": 0.1,
  "holdout": 0.05,
  "objective": { "events": "purchase", "window": "24h", "value": true },
  "funnel": ["cart", "checkout", "purchase"],
  "outcomes": ["refund", "sm_error"],
  "guardrails": { "refund": "down", "sm_error": "down" },
  "pages": {
    "home": {
      "routes": ["/"],
      "slots": { "hero": { "variants": ["base", "short"], "original": "base" } }
    }
  }
}
```

In this example 10% of visitors get the current control (C), another 5% get the original (H), and the remaining 85% are routed. The original must be unrestricted and cannot be retired or paused. Use content versions to protect the original. A routed guard never disables the dedicated baseline. Disable the holdout if the original itself becomes unsafe. A changed objective or baseline definition starts a separate measurement period.

The report stores complete UTC days for the original comparison. Training replaces overlapping day totals within the lookback so retries do not accumulate gain. Earlier archived days remain fixed. Days missed during outages longer than the lookback cannot be reconstructed from the archive. The legacy liftAllTime field covers only the training lookback. Permanent gains compare routed visits against the original, excluding the current control. Avoid adding results across pages.

## Interpret results

* Conversion lift needs at least 30 visits per side and a nonzero control rate. Missing estimates are null. Inspect the interval before relying on an estimate.
* Incremental value uses the difference of capped value per visit times routed visits. Its approximate 95% normal interval uses sample second moments including zero visits, with at least 30 visits and five converted visits per side. This is a display threshold, not a significance guarantee. Repeated visitors, rare large orders and correlated outcomes can make intervals too narrow. Compare a single currency.
* Optional server event `cost` is subtracted from `value` before training. Supply both in the same units. Expected loss is the model's mean shortfall per visit against the best eligible arm in posterior draws. The monetary model assumes nonnegative values. Use it only for nonnegative margins.
* The report and dashboard count server objective receipts in the lookback without a matching page exposure. This is a tracking diagnostic including open windows. One receipt may match multiple visits or pages.
* Ordered funnels use the collector visitor ID, timestamp order (ties allowed) and the first exposure per visit. Account-only joins across devices are excluded. Funnel counts include all cohorts and recorded visits during gaps, so they can differ from training counts. Each named step must occur within the same objective window. The first step allows 60 seconds of delivery skew.
* Source-adjusted differences standardise randomised conversion rates to the pooled traffic mix across sources with 30 or more observations on each side. The dashboard also reports exploratory differences of differences for pairs among the first six unrestricted binary fixed slots with at least 100 simultaneous observations in each cell. Estimates use markup order, with approximate unadjusted 95% intervals. Neither analysis triggers an automatic action.

## Controls

Guarded challengers get zero routed share, including fixed and exploration traffic, until retraining clears the guard. The collector rejects direct promotion of guarded variants. The planner skips guarded promotions and blocks automatic changes on health errors, kill, stale training or a different policy version. A manual autopilot run still respects these blocks. Resolve them with `switchman doctor` and retrain first.

Optional `"autopilot": {"rollback": true}` restores the markup default after a live promotion if recent randomised conversion evidence favours it with probability at least 0.995 and 300 observations per arm. The window is the last seven mature days since the promotion. This rule applies only to conversion objectives while both variants are active. It does not revert code or pause the losing challenger. Monitor results after the change.

## Payments

Stripe payment intents and checkout or invoice payloads carrying the same payment intent settle once. Different mapped milestones remain separate events. Only the first receipt carries value. Payloads with no shared identifier deduplicate by event ID only. Subscribe to charge.refunded for cumulative refunds against a payment intent. Partial and out-of-order refunds update the receipt, including refunds delivered before payment. Refund adjustment does not emit a separate guardrail event. Send that event explicitly if required. Revisions outside the training lookback do not correct frozen daily history. Use connectors.stripe.currency to restrict to one lowercase currency code.

See the Stripe [charge fields](https://docs.stripe.com/api/charges/object) and [event types](https://docs.stripe.com/api/events/types).
