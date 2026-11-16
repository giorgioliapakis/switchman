/**
 * Outcome sources: where the trainer reads "exposure -> did it convert, and for how much" from.
 *
 * The built-in collector store is the default. Other sources (PostHog, a warehouse) are optional
 * plug-ins that return exactly the same rows, so the trainer never knows the difference.
 */

/** One row per exposure: the first exposure of a visitor's visit to a slot, plus what followed it. */
export interface OutcomeRow {
  vid: string;
  visit: string;
  page: string;
  slot: string;
  variant: string;
  /** How the variant was chosen: C (control) | F | E | B | U | D. See `How` in @switchman/core. */
  how: string;
  /** Visit context as a JSON object string, e.g. '{"device":"mobile"}'. Used for segment splits. */
  ctx: string;
  /** Number of objective conversions inside the window after the exposure. */
  conv: number;
  /** Summed conversion value inside the window (0 when none, or when values aren't trusted). */
  value: number;
  /** Exposure time, epoch ms. Needed for eras, gain series and tracking-gap exclusion. */
  ts?: number;
  /** Content version of the variant at exposure time, when known. */
  ver?: string | null;
}

export interface OutcomeQuery {
  site: string;
  /** Exposures with from <= ts <= until (epoch ms). The trainer passes until = now - window. */
  from: number;
  until: number;
  /** Objective event names. */
  events: string[];
  /** A conversion counts if it lands within this many ms after the exposure (60 s of slack before). */
  windowMs: number;
  /** Only count values the source can vouch for (server-side), never browser-sent amounts. */
  serverValueOnly: boolean;
}

export interface OutcomeSource {
  /** Short identifier for logs and reports, e.g. "collector", "posthog". */
  readonly name: string;
  outcomes(q: OutcomeQuery): Promise<OutcomeRow[]>;
}

/** Thrown by sources when the upstream system fails or returns something unusable. */
export class SourceError extends Error {
  constructor(readonly source: string, message: string, readonly status?: number) {
    super(`${source}: ${message}`);
    this.name = 'SourceError';
  }
}

/** Slack before an exposure in which a conversion still counts (out-of-order delivery). */
export const SLACK_MS = 60_000;
