/**
 * PostHog outcome source: train from the `switchman_exposure` events the browser runtime already
 * sends to PostHog, joined to your existing conversion events, via one HogQL query per time chunk.
 *
 * Limits (PostHog query API, Nov 2026, https://posthog.com/docs/api/queries):
 *  - personal API key with "Query Read"; ~240 queries/min, 2,400/hour, 3 concurrent per project;
 *  - 10 s max execution per query; a LIMIT of at most 50,000 rows; OFFSET is rejected for personal
 *    keys, so we page by time instead: the lookback is split into chunks (1 day by default) and a
 *    chunk that fills the LIMIT is halved until it fits (down to `minChunkMs`).
 * A 30-day lookback is therefore ~30 sequential queries. Very large sites should use a warehouse
 * source (see docs/SOURCES.md) rather than the interactive query API.
 */
import { SLACK_MS, SourceError, type OutcomeQuery, type OutcomeRow, type OutcomeSource } from './types.ts';

export interface PostHogSourceOptions {
  /** e.g. https://us.posthog.com, https://eu.posthog.com or your self-hosted URL. */
  host: string;
  projectId: string | number;
  /** Personal API key with the "Query Read" scope (phx_...). Never the public project key. */
  apiKey: string;
  fetch?: typeof fetch;
  /** Exposure event name. Default "switchman_exposure". */
  exposureEvent?: string;
  /** Conversion properties tried in order for the value. Default ["value", "revenue"]. */
  valueProperties?: string[];
  /** Join exposures to conversions on PostHog's person (default) or the raw distinct_id. */
  joinOn?: 'person_id' | 'distinct_id';
  /**
   * Count values from posthog-js (browser) events when the trainer asks for server-only values.
   * Default false: like the collector, browser-sent amounts are ignored for learning; values from
   * server SDKs (posthog-node, posthog-python, ...) always count.
   */
  trustClientValues?: boolean;
  /** Initial time-chunk size. Default 1 day. */
  chunkMs?: number;
  /** Smallest chunk before giving up on a too-dense period. Default 1 minute. */
  minChunkMs?: number;
  /** Row LIMIT per query (max 50,000). Default 50,000. */
  pageSize?: number;
  /** Safety valve on total exposures returned. Default 2,000,000. */
  maxRows?: number;
  /** Retries on 429 / 5xx. Default 2. */
  retries?: number;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const HOW = /^[CFEBUDH]$/;
const PROP = /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** A HogQL string literal. Rejects control characters; escapes backslashes and quotes. */
export function hogString(s: string): string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 200 || CONTROL_CHARS.test(s)) {
    throw new SourceError('posthog', `invalid event name ${JSON.stringify(s)}`);
  }
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** A property access. Property names are whitelisted (identifier characters only), never escaped. */
export function hogProp(name: string): string {
  if (!PROP.test(name)) throw new SourceError('posthog', `invalid property name ${JSON.stringify(name)}`);
  return `properties.${name}`;
}

const int = (n: number, what: string) => {
  if (!Number.isFinite(n)) throw new SourceError('posthog', `invalid ${what}`);
  return Math.trunc(n);
};

export interface PostHogQueryParams {
  /** Exposure chunk [fromSec, untilSec) in epoch seconds. */
  fromSec: number;
  untilSec: number;
  events: string[];
  windowSec: number;
  serverValueOnly: boolean;
  exposureEvent?: string;
  valueProperties?: string[];
  joinOn?: 'person_id' | 'distinct_id';
  trustClientValues?: boolean;
  limit: number;
}

/** Build the HogQL for one chunk. Exported for tests; every interpolated piece is a checked number, a whitelisted identifier or an escaped literal. */
export function buildPostHogQuery(p: PostHogQueryParams): string {
  if (!p.events.length) throw new SourceError('posthog', 'objective has no events');
  const from = int(p.fromSec, 'from'), until = int(p.untilSec, 'until');
  const win = int(p.windowSec, 'window'), slack = Math.round(SLACK_MS / 1000);
  const limit = int(p.limit, 'limit');
  const join = p.joinOn === 'distinct_id' ? 'distinct_id' : 'person_id';
  const exposure = hogString(p.exposureEvent ?? 'switchman_exposure');
  const events = p.events.map(hogString).join(', ');
  const valueProps = (p.valueProperties?.length ? p.valueProperties : ['value', 'revenue']).map(hogProp);
  let value = `coalesce(${valueProps.map((v) => `toFloat(${v})`).join(', ')}, 0)`;
  if (p.serverValueOnly && !p.trustClientValues) value = `if(coalesce(toString(properties.$lib), '') = 'web', 0, ${value})`;
  const s = (prop: string) => `coalesce(toString(properties.${prop}), '')`;
  const inWindow = `c.ts >= x.ts - toIntervalSecond(${slack}) AND c.ts <= x.ts + toIntervalSecond(${win})`;

  return `SELECT x.vid, x.visit, x.page, x.slot, x.variant, x.how, x.control, x.device, x.country,
       toUnixTimestamp(x.ts) * 1000 AS ts,
       countIf(${inWindow}) AS conv,
       coalesce(sumIf(c.value, ${inWindow}), 0) AS value
  FROM (
    SELECT ${s('sm_vid')} AS vid, ${s('sm_visit')} AS visit, ${s('sm_page')} AS page, ${s('sm_slot')} AS slot,
           argMin(${join}, timestamp) AS pid,
           argMin(${s('sm_variant')}, timestamp) AS variant,
           argMin(${s('sm_how')}, timestamp) AS how,
           argMin(${s('sm_control')}, timestamp) AS control,
           argMin(${s('$device_type')}, timestamp) AS device,
           argMin(${s('$geoip_country_code')}, timestamp) AS country,
           min(timestamp) AS ts
      FROM events
     WHERE event = ${exposure}
       AND timestamp >= fromUnixTimestamp(${from}) AND timestamp < fromUnixTimestamp(${until})
       AND ${s('sm_vid')} != '' AND ${s('sm_visit')} != '' AND ${s('sm_page')} != '' AND ${s('sm_slot')} != ''
     GROUP BY vid, visit, page, slot
  ) AS x
  LEFT JOIN (
    SELECT ${join} AS pid, timestamp AS ts, ${value} AS value
      FROM events
     WHERE event IN (${events})
       AND timestamp >= fromUnixTimestamp(${from - slack}) AND timestamp <= fromUnixTimestamp(${until + win})
  ) AS c ON c.pid = x.pid
 GROUP BY x.vid, x.visit, x.page, x.slot, x.variant, x.how, x.control, x.device, x.country, x.ts
 LIMIT ${limit}`;
}

const DEVICES = new Set(['mobile', 'tablet', 'desktop']);

/** Map a HogQL response (columns + results) to outcome rows. Rows without a usable `how` are dropped. */
export function mapPostHogRows(columns: string[], results: unknown[][]): OutcomeRow[] {
  const ix = (name: string) => {
    const i = columns.indexOf(name);
    if (i < 0) throw new SourceError('posthog', `response is missing column "${name}"`);
    return i;
  };
  const c = Object.fromEntries(
    ['vid', 'visit', 'page', 'slot', 'variant', 'how', 'control', 'device', 'country', 'conv', 'value'].map((k) => [k, ix(k)]),
  ) as Record<string, number>;
  const tsIx = columns.indexOf('ts');
  const out: OutcomeRow[] = [];
  for (const r of results) {
    const str = (k: string) => (r[c[k]] == null ? '' : String(r[c[k]]));
    let how = str('how');
    if (!HOW.test(how)) {
      if (str('control') === 'true' || str('control') === '1') how = 'C';
      else continue;
    }
    const ctx: Record<string, string> = {};
    const device = str('device').toLowerCase();
    if (DEVICES.has(device)) ctx.device = device;
    const country = str('country').toUpperCase();
    if (/^[A-Z]{2}$/.test(country)) ctx.country = country;
    out.push({
      vid: str('vid'), visit: str('visit'), page: str('page'), slot: str('slot'), variant: str('variant'), how,
      ctx: JSON.stringify(ctx),
      conv: Number(r[c.conv]) || 0,
      value: Number(r[c.value]) || 0,
      ...(tsIx >= 0 && Number.isFinite(Number(r[tsIx])) ? { ts: Number(r[tsIx]) } : {}),
    });
  }
  return out;
}

export function posthogSource(o: PostHogSourceOptions): OutcomeSource {
  const f = o.fetch ?? fetch;
  const host = o.host.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(host)) throw new SourceError('posthog', 'host must be an http(s) URL');
  if (!o.apiKey) throw new SourceError('posthog', 'apiKey is required (personal API key with Query Read)');
  const url = `${host}/api/projects/${encodeURIComponent(String(o.projectId))}/query/`;
  const pageSize = Math.min(o.pageSize ?? 50_000, 50_000);
  const chunkSec = Math.max(1, Math.round((o.chunkMs ?? 864e5) / 1000));
  const minChunkSec = Math.max(1, Math.round((o.minChunkMs ?? 60_000) / 1000));
  const maxRows = o.maxRows ?? 2_000_000;
  const retries = o.retries ?? 2;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function run(query: string): Promise<OutcomeRow[]> {
    for (let attempt = 0; ; attempt++) {
      const res = await f(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: { kind: 'HogQLQuery', query }, name: 'switchman-outcomes' }),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 2000 * 2 ** attempt);
        continue;
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 300);
        throw new SourceError('posthog', `query failed (${res.status}): ${text}`, res.status);
      }
      const b: any = await res.json();
      if (b?.error) throw new SourceError('posthog', `query error: ${String(b.error).slice(0, 300)}`);
      if (!Array.isArray(b?.results) || !Array.isArray(b?.columns)) throw new SourceError('posthog', 'unexpected response shape');
      return mapPostHogRows(b.columns, b.results);
    }
  }

  return {
    name: 'posthog',
    async outcomes(q: OutcomeQuery): Promise<OutcomeRow[]> {
      const out: OutcomeRow[] = [];
      const seen = new Set<string>();
      const endSec = Math.floor(q.until / 1000) + 1; // `until` is inclusive
      let start = Math.floor(q.from / 1000);
      while (start < endSec) {
        let span = chunkSec, rows: OutcomeRow[], end: number;
        for (;;) {
          end = Math.min(start + span, endSec);
          rows = await run(buildPostHogQuery({
            fromSec: start, untilSec: end, events: q.events, windowSec: Math.round(q.windowMs / 1000),
            serverValueOnly: q.serverValueOnly, exposureEvent: o.exposureEvent, valueProperties: o.valueProperties,
            joinOn: o.joinOn, trustClientValues: o.trustClientValues, limit: pageSize,
          }));
          if (rows.length < pageSize) break;
          if (end - start <= minChunkSec) {
            throw new SourceError('posthog', `more than ${pageSize} exposures between ${new Date(start * 1000).toISOString()} and ${new Date(end * 1000).toISOString()}; use a warehouse source`);
          }
          span = Math.max(minChunkSec, Math.floor((end - start) / 2));
        }
        // A visit that straddles a chunk boundary keeps its earliest exposure.
        for (const r of rows) {
          const k = `${r.vid}\u0000${r.visit}\u0000${r.page}\u0000${r.slot}`;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(r);
        }
        if (out.length > maxRows) throw new SourceError('posthog', `more than ${maxRows} exposures in the lookback; raise maxRows or shorten lookback_days`);
        start = end;
      }
      return out;
    },
  };
}
