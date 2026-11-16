/**
 * Storage over a minimal async SQL interface, so the same queries run on SQLite (Node)
 * and Cloudflare D1.
 */
export interface Sql {
  all<T = Record<string, unknown>>(q: string, params?: unknown[]): Promise<T[]>;
  run(q: string, params?: unknown[]): Promise<void>;
  batch(items: { q: string; params: unknown[] }[]): Promise<void>;
}

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sites (site TEXT PRIMARY KEY, config TEXT NOT NULL, policy TEXT NOT NULL, secret TEXT NOT NULL,
     report TEXT, trained_at INTEGER, state TEXT NOT NULL DEFAULT '{}', meta TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE IF NOT EXISTS exposures (site TEXT NOT NULL, vid TEXT NOT NULL, visit TEXT NOT NULL, page TEXT NOT NULL, slot TEXT NOT NULL,
     variant TEXT NOT NULL, how TEXT NOT NULL, ctx TEXT NOT NULL, pv INTEGER, ts INTEGER NOT NULL, ver TEXT,
     PRIMARY KEY (site, vid, visit, page, slot))`,
  `CREATE INDEX IF NOT EXISTS exposures_ts ON exposures (site, ts)`,
  `CREATE TABLE IF NOT EXISTS conversions (site TEXT NOT NULL, id TEXT NOT NULL, vid TEXT NOT NULL, event TEXT NOT NULL, value REAL,
     src TEXT NOT NULL, ts INTEGER NOT NULL, account TEXT, PRIMARY KEY (site, id))`,
  `CREATE INDEX IF NOT EXISTS conversions_vid ON conversions (site, vid, ts)`,
  `CREATE INDEX IF NOT EXISTS conversions_ts ON conversions (site, ts)`,
  `CREATE TABLE IF NOT EXISTS identities (site TEXT NOT NULL, vid TEXT NOT NULL, account TEXT NOT NULL, ts INTEGER NOT NULL,
     PRIMARY KEY (site, vid, account))`,
  `CREATE INDEX IF NOT EXISTS identities_account ON identities (site, account)`,
  `CREATE TABLE IF NOT EXISTS publications (site TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL,
     reason TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (site, version))`,
  `CREATE TABLE IF NOT EXISTS learnings (site TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, page TEXT NOT NULL, slot TEXT NOT NULL,
     variant TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (site, id))`,
  `CREATE TABLE IF NOT EXISTS gaps (site TEXT NOT NULL, event TEXT NOT NULL, from_ts INTEGER NOT NULL, to_ts INTEGER NOT NULL,
     reason TEXT NOT NULL, PRIMARY KEY (site, event, from_ts))`,
];

/** Columns added after v0.1; applied to existing databases, ignored when present. */
const UPGRADES = [
  `ALTER TABLE sites ADD COLUMN state TEXT NOT NULL DEFAULT '{}'`,
  `ALTER TABLE sites ADD COLUMN meta TEXT NOT NULL DEFAULT '{}'`,
  `ALTER TABLE exposures ADD COLUMN ver TEXT`,
  `ALTER TABLE conversions ADD COLUMN account TEXT`,
];

export interface SiteRow {
  site: string; config: string; policy: string; secret: string; report: string | null; trained_at: number | null;
  state: string; meta: string;
}
export interface Exposure { vid: string; visit: string; page: string; slot: string; variant: string; how: string; ctx: string; pv: number; ts: number; ver?: string | null }
export interface Conversion { id: string; vid: string; event: string; value: number | null; src: 'browser' | 'server'; ts: number; account?: string | null }
export interface OutcomeRow { vid: string; visit: string; page: string; slot: string; variant: string; how: string; ctx: string; ts: number; ver: string | null; conv: number; value: number }
export interface Gap { event: string; from_ts: number; to_ts: number; reason: string }

export class Store {
  constructor(readonly sql: Sql) {}

  async migrate() {
    for (const q of SCHEMA) await this.sql.run(q);
    for (const q of UPGRADES) { try { await this.sql.run(q); } catch { /* column exists */ } }
  }

  async site(site: string): Promise<SiteRow | null> {
    return (await this.sql.all<SiteRow>('SELECT * FROM sites WHERE site = ?', [site]))[0] ?? null;
  }

  async sites(): Promise<string[]> {
    return (await this.sql.all<{ site: string }>('SELECT site FROM sites')).map((r) => r.site);
  }

  async putSite(r: { site: string; config: string; policy: string; secret: string }) {
    await this.sql.run(
      `INSERT INTO sites (site, config, policy, secret) VALUES (?, ?, ?, ?)
       ON CONFLICT(site) DO UPDATE SET config = excluded.config, policy = excluded.policy`,
      [r.site, r.config, r.policy, r.secret],
    );
  }

  async putPolicy(site: string, policy: string) {
    await this.sql.run('UPDATE sites SET policy = ? WHERE site = ?', [policy, site]);
  }

  async putState(site: string, state: string) {
    await this.sql.run('UPDATE sites SET state = ? WHERE site = ?', [state, site]);
  }

  async putMeta(site: string, meta: string) {
    await this.sql.run('UPDATE sites SET meta = ? WHERE site = ?', [meta, site]);
  }

  async putTrained(site: string, policy: string, report: string, at: number) {
    await this.sql.run('UPDATE sites SET policy = ?, report = ?, trained_at = ? WHERE site = ?', [policy, report, at, site]);
  }

  async addExposures(site: string, xs: Exposure[]) {
    if (!xs.length) return;
    await this.sql.batch(xs.map((x) => ({
      q: `INSERT OR IGNORE INTO exposures (site, vid, visit, page, slot, variant, how, ctx, pv, ts, ver) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      params: [site, x.vid, x.visit, x.page, x.slot, x.variant, x.how, x.ctx, x.pv, x.ts, x.ver ?? null],
    })));
  }

  async addConversions(site: string, cs: Conversion[]) {
    if (!cs.length) return;
    await this.sql.batch(cs.map((c) => ({
      q: `INSERT OR IGNORE INTO conversions (site, id, vid, event, value, src, ts, account) VALUES (?,?,?,?,?,?,?,?)`,
      params: [site, c.id, c.vid, c.event, c.value, c.src, c.ts, c.account ?? null],
    })));
  }

  async identify(site: string, vid: string, account: string, ts: number) {
    await this.sql.run('INSERT OR REPLACE INTO identities (site, vid, account, ts) VALUES (?,?,?,?)', [site, vid, account, ts]);
  }

  /** Most recent visitor id linked to an account (for server events that only know the account). */
  async vidFor(site: string, account: string): Promise<string | null> {
    return (await this.sql.all<{ vid: string }>('SELECT vid FROM identities WHERE site = ? AND account = ? ORDER BY ts DESC LIMIT 1', [site, account]))[0]?.vid ?? null;
  }

  /**
   * Every exposure in [from, until], with the conversions that followed it inside the window,
   * matched by visitor id or by an account the visitor identified as. A minute of slack absorbs
   * beacons arriving out of order. Conversions are counted once per exposure (any = converted).
   */
  async outcomes(site: string, from: number, until: number, events: string[], windowMs: number, serverValueOnly: boolean, pages?: string[]): Promise<OutcomeRow[]> {
    const ph = events.map(() => '?').join(',');
    const val = serverValueOnly ? `CASE WHEN c.src = 'server' THEN c.value ELSE NULL END` : 'c.value';
    const pageFilter = pages?.length ? `AND e.page IN (${pages.map(() => '?').join(',')})` : '';
    return this.sql.all<OutcomeRow>(
      `SELECT e.vid, e.visit, e.page, e.slot, e.variant, e.how, e.ctx, e.ts, e.ver,
              COUNT(c.id) AS conv, COALESCE(SUM(${val}), 0) AS value
         FROM exposures e
         LEFT JOIN conversions c
           ON c.site = e.site AND c.ts >= e.ts - 60000 AND c.ts <= e.ts + ? AND c.event IN (${ph})
          AND (c.vid = e.vid OR (c.account IS NOT NULL AND c.account IN
                (SELECT i.account FROM identities i WHERE i.site = e.site AND i.vid = e.vid)))
        WHERE e.site = ? AND e.ts >= ? AND e.ts <= ? ${pageFilter}
        GROUP BY e.site, e.vid, e.visit, e.page, e.slot`,
      [windowMs, ...events, site, from, until, ...(pages || [])],
    );
  }

  /** Hourly exposure and conversion counts (tracking-gap detection, pulse). */
  async hourly(site: string, from: number, until: number, events: string[]) {
    const ph = events.map(() => '?').join(',');
    const x = await this.sql.all<{ h: number; n: number }>(
      `SELECT ts / 3600000 AS h, COUNT(*) AS n FROM exposures WHERE site = ? AND ts >= ? AND ts <= ? GROUP BY ts / 3600000`, [site, from, until]);
    const c = await this.sql.all<{ h: number; n: number }>(
      `SELECT ts / 3600000 AS h, COUNT(*) AS n FROM conversions WHERE site = ? AND ts >= ? AND ts <= ? AND event IN (${ph}) GROUP BY ts / 3600000`,
      [site, from, until, ...events]);
    return { exposures: new Map(x.map((r) => [Math.floor(r.h), r.n])), conversions: new Map(c.map((r) => [Math.floor(r.h), r.n])) };
  }

  async pulse(site: string, since: number) {
    const ex = await this.sql.all<{ page: string; slot: string; n: number }>(
      'SELECT page, slot, COUNT(*) AS n FROM exposures WHERE site = ? AND ts >= ? GROUP BY page, slot', [site, since]);
    const cv = await this.sql.all<{ event: string; src: string; n: number }>(
      'SELECT event, src, COUNT(*) AS n FROM conversions WHERE site = ? AND ts >= ? GROUP BY event, src', [site, since]);
    const how = await this.sql.all<{ how: string; n: number }>(
      'SELECT how, COUNT(*) AS n FROM exposures WHERE site = ? AND ts >= ? GROUP BY how', [site, since]);
    const [last] = await this.sql.all<{ x: number | null; c: number | null }>(
      'SELECT (SELECT MAX(ts) FROM exposures WHERE site = ?) AS x, (SELECT MAX(ts) FROM conversions WHERE site = ?) AS c', [site, site]);
    return { exposures: ex, conversions: cv, how, lastExposure: last?.x ?? null, lastConversion: last?.c ?? null };
  }

  /** Visits per assignment mode and variant (sample-ratio checks). */
  async splits(site: string, since: number) {
    return this.sql.all<{ page: string; slot: string; variant: string; how: string; n: number; units: number }>(
      `SELECT page, slot, variant, how, COUNT(*) AS n, COUNT(DISTINCT vid) AS units FROM exposures WHERE site = ? AND ts >= ? GROUP BY page, slot, variant, how`,
      [site, since]);
  }

  async controlShare(site: string, since: number) {
    const [r] = await this.sql.all<{ visitors: number; control: number }>(
      `SELECT COUNT(DISTINCT vid) AS visitors, COUNT(DISTINCT CASE WHEN how = 'C' THEN vid END) AS control
         FROM exposures WHERE site = ? AND ts >= ? AND how != 'D'`, [site, since]);
    return r;
  }

  async publish(site: string, version: number, at: number, actor: string, reason: string, state: string) {
    await this.sql.run('INSERT OR REPLACE INTO publications (site, version, at, actor, reason, state) VALUES (?,?,?,?,?,?)', [site, version, at, actor, reason, state]);
  }

  async publications(site: string, limit = 50) {
    return this.sql.all<{ version: number; at: number; actor: string; reason: string; state: string }>(
      'SELECT version, at, actor, reason, state FROM publications WHERE site = ? ORDER BY version DESC LIMIT ?', [site, limit]);
  }

  async publication(site: string, version: number) {
    return (await this.sql.all<{ version: number; state: string }>('SELECT version, state FROM publications WHERE site = ? AND version = ?', [site, version]))[0] ?? null;
  }

  async addLearning(site: string, l: { id: string; at: number; page: string; slot: string; variant: string; kind: string; data: unknown }) {
    await this.sql.run('INSERT OR REPLACE INTO learnings (site, id, at, page, slot, variant, kind, data) VALUES (?,?,?,?,?,?,?,?)',
      [site, l.id, l.at, l.page, l.slot, l.variant, l.kind, JSON.stringify(l.data)]);
  }

  async learnings(site: string) {
    const rows = await this.sql.all<{ id: string; at: number; page: string; slot: string; variant: string; kind: string; data: string }>(
      'SELECT * FROM learnings WHERE site = ? ORDER BY at DESC', [site]);
    return rows.map((r) => ({ id: r.id, at: new Date(r.at).toISOString(), page: r.page, slot: r.slot, variant: r.variant, kind: r.kind, ...JSON.parse(r.data) }));
  }

  async gaps(site: string): Promise<Gap[]> {
    return this.sql.all<Gap>('SELECT event, from_ts, to_ts, reason FROM gaps WHERE site = ? ORDER BY from_ts', [site]);
  }

  async addGap(site: string, g: Gap) {
    await this.sql.run('INSERT OR REPLACE INTO gaps (site, event, from_ts, to_ts, reason) VALUES (?,?,?,?,?)', [site, g.event, g.from_ts, g.to_ts, g.reason]);
  }

  async counts(site: string) {
    const [x] = await this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM exposures WHERE site = ?', [site]);
    const [c] = await this.sql.all<{ n: number }>('SELECT COUNT(*) AS n FROM conversions WHERE site = ?', [site]);
    return { exposures: x.n, conversions: c.n };
  }
}
