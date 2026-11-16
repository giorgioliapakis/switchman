/**
 * Glue between the pluggable sources and the collector: adapt a source to the trainer's interface,
 * and build one from `config.source` + environment secrets. Everything here is optional; with no
 * `source` in the config the collector trains from its own data.
 */
import type { Config } from '@switchman/core';
import type { OutcomeSource as TrainingSource } from '../training.ts';
import type { OutcomeRow as StoreRow } from '../store.ts';
import { posthogSource } from './posthog.ts';
import { SourceError, type OutcomeSource } from './types.ts';

/** Adapt a pluggable source to the trainer. Rows without a timestamp are placed at the window end. */
export function toTrainingSource(src: OutcomeSource): TrainingSource {
  return {
    async outcomes(site, from, until, events, windowMs, serverValueOnly, pages) {
      const rows = await src.outcomes({ site, from, until, events, windowMs, serverValueOnly });
      const keep = pages?.length ? new Set(pages) : null;
      const out: StoreRow[] = [];
      for (const r of rows) {
        if (keep && !keep.has(r.page)) continue;
        out.push({ ...r, ts: r.ts ?? until, ver: r.ver ?? null });
      }
      return out;
    },
  };
}

export type Env = Record<string, string | undefined>;

/** Per-site env lookup: NAME__SITE (site upper-cased, non-alphanumerics as _) wins over NAME. */
export function envFor(env: Env, name: string, site: string): string | undefined {
  return env[`${name}__${site.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] || env[name];
}

/**
 * Build the trainer source a config asks for, or undefined for the built-in collector data.
 * Supported: { "type": "posthog", "host", "project_id", "value_properties"?, "join_on"?, "trust_client_values"? }
 * with the personal API key in SWITCHMAN_POSTHOG_API_KEY (or SWITCHMAN_POSTHOG_API_KEY__<SITE>).
 */
export function sourceFromConfig(site: string, config: Config, env: Env, fetchImpl?: typeof fetch): TrainingSource | undefined {
  const s = config.source as Record<string, any> | undefined;
  if (!s || !s.type || s.type === 'collector') return undefined;
  if (s.type === 'posthog') {
    const apiKey = envFor(env, 'SWITCHMAN_POSTHOG_API_KEY', site);
    if (!apiKey) throw new SourceError('posthog', `SWITCHMAN_POSTHOG_API_KEY is not set for site ${site}`);
    return toTrainingSource(posthogSource({
      host: s.host, projectId: s.project_id, apiKey, fetch: fetchImpl,
      valueProperties: s.value_properties, joinOn: s.join_on, trustClientValues: s.trust_client_values,
      exposureEvent: s.exposure_event,
    }));
  }
  throw new SourceError(String(s.type), 'unknown source type');
}
