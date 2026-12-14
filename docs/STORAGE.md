# Collector storage

Training reads closed exposures once per distinct attribution window. SQLite and D1 look up conversions by visitor and linked account, then union the row IDs. A conversion matching both still counts once per exposure. Event selection and the value trust rule apply after matching. The exposure range and both conversion boundaries are inclusive, including the 60 second allowance for out of order delivery.

A warm collector keeps up to 50,000 attribution rows and 64 query entries per Store. The cache keys include site and window plus page and event sets. Daily database revisions let each run reuse closed rows until the first day affected by an insert, allowing for the conversion window. Identity writes, updates and deletes invalidate the whole site. These triggers add writes and the account index costs space. Large result sets bypass reuse. Changing a gap or objective cap takes effect when the trainer next aggregates the rows.

PostHog shares identical event sets and windows across pages within one training run. Later runs query again to include late events. Node uses one serial worker per file-backed server for manual and scheduled training. In-memory SQLite runs inline. A concurrent policy or configuration change rejects a stale training commit.

Raw data retention is off by default. Set `SWITCHMAN_RETENTION_DAYS` to a positive integer to prune on scheduled runs. The collector preserves at least the configured lookback (default 30 days), plus 60 seconds for conversions. This permanently deletes older exposures and conversions. Identity links, payment records and historical reports remain. Back up first. Increasing the lookback later cannot recover deleted events.

## Local measurements

Run `pnpm exec tsx sim/storage.ts` and `pnpm exec tsx sim/storage-ingest.ts`. Results below use Node 24 on macOS. Miniflare runs the local D1 adapter. The attribution benchmark checks matching results before taking the median of three runs for two pages with three events each. It uses a dense synthetic hour with one conversion per five exposures.

| Attribution time in ms | Original | Indexed, separate | Batched cold | Batched warm |
| --- | ---: | ---: | ---: | ---: |
| SQLite, 5,000 exposures | 438.43 | 25.11 | 15.86 | 6.70 |
| Local D1, 2,000 exposures | 149.48 | 80.12 | 27.54 | 8.63 |

For 30,000 exposures, a single inline training run blocked a 1 ms timer for 148.83 ms. A cold worker took 228.08 ms total with a maximum 2.69 ms timer gap. A warm worker took 88.65 ms with a 1.18 ms gap. The mock two-day PostHog run made 6 requests versus 12 before reuse. No remote service was measured.

For 5,000 in-memory SQLite inserts, median time over five runs fell from 23.07 ms to 12.50 ms for individual requests and from 16.88 ms to 9.50 ms in batches of 50. This includes revision triggers and prepared statement reuse.
