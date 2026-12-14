/** A condition over visit context. Strings refer to named audiences. */
export type Condition =
  | string
  | { any?: Condition[]; all?: Condition[]; not?: Condition; [dim: string]: unknown };

/** How a slot's variant was chosen. Single letters keep cookies small. */
export type How =
  | 'H' // permanent original holdout
  | 'C' // control holdout: always default, never routed
  | 'F' // fixed share (classic A/B, sticky per visitor)
  | 'E' // uniform exploration slice
  | 'B' // bandit allocation
  | 'U' // no allocation yet: uniform
  | 'D'; // slot not eligible (conditions): default, not measured

export interface Assign { v: string; h: How }

export interface SlotPolicy {
  /** Variant keys. Index 0 is the default (what the page shows without Switchman). */
  variants: string[];
  /** Share (0..1) of routed visits split by `weights` (or evenly), sticky per visitor. */
  fixed?: number;
  weights?: number[];
  /** Slot only varies where this holds. */
  only?: Condition;
  /** Per-variant eligibility rules (key: variant). */
  rules?: Record<string, Condition>;
  /** Context dimensions the bandit personalises by. */
  by?: string[];
  /** Allocation probabilities per segment key ("*" = everyone), aligned with `variants`. */
  alloc?: Record<string, number[]>;
  /**
   * Logical default (what control and ineligible visits see) when it differs from the markup
   * default `variants[0]`, e.g. after a live "promote". Runtimes reveal it like any variant.
   */
  d?: string;
  original?: string;
  /** Variants switched off live (paused or retired): never served, even if markup has them. */
  off?: string[];
  guarded?: string[];
  /** Content version per variant key (hash stamped into markup by the CLI). */
  ver?: Record<string, string>;
}

/**
 * A custom dimension resolved at decision time.
 * `from`: "query:<param>" | "cookie:<name>" | "global:<window var>" | "header:<name>" (edge only)
 *         | "meta:<name>" (browser only, <meta name=...> must precede the script).
 * Values outside `levels` read as "other"; a missing value reads as "none".
 */
export interface DimensionDef { from: string; levels?: string[] }

export interface PagePolicy { routes: string[]; slots: Record<string, SlotPolicy> }

/** The compiled, public document every decision point (browser, edge) uses. */
export interface Policy {
  site: string;
  version: number;
  generated: string;
  /** Kill switch: everyone sees defaults, nothing is recorded. */
  off?: boolean;
  holdout?: number;
  control: number;
  explore: number;
  visitDays: number;
  audiences?: Record<string, Condition>;
  /** Custom dimensions (max 16). */
  dims?: Record<string, DimensionDef>;
  /**
   * Script "hold" mode: when > 0 the runtime is loaded async and only routed slots are held
   * (space kept, visibility hidden) for at most this many ms on a first view; past it the
   * defaults show and the view is not recorded.
   */
  wait?: number;
  pages: Record<string, PagePolicy>;
}

export interface Ctx { [dim: string]: string }

export interface Decision { page: string; control: boolean; a: Record<string, Assign> }

/**
 * Live state changed without a deploy ("acts"): keyed by "page.slot".
 * Compiled into the policy on top of the config from code.
 */
export interface LiveState {
  paused?: Record<string, string[]>;
  retired?: Record<string, string[]>;
  promoted?: Record<string, string>;
  /** Registered content version per "page.slot.variant" (from `switchman push --html`). */
  versions?: Record<string, string>;
}
