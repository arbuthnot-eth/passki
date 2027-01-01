/**
 * SQLite / memory store for verified-human series, views, and retention receipts.
 * Hosted on the existing PasskiX402Hub Durable Object (instance "shows-retention").
 * Public rows keep palias only — never an address, email, or IP.
 */

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface EpisodeGate {
  priceMist: number;
  priceUsdcMicros: number;
}

export interface SeriesEpisode {
  id: string;
  title: string;
  index: number;
  mediaUrl: string | null;
  minWatchPercent: number;
  gate: EpisodeGate | null;
}

export interface SeriesRecord {
  id: string;
  creator: string;
  title: string;
  createdAt: number;
  episodes: SeriesEpisode[];
}

export interface ViewRecord {
  seriesId: string;
  episodeId: string;
  palias: string;
  paid: boolean;
  watchPercent: number;
  createdAt: number;
}

export interface StoredRetentionReceipt {
  seriesId: string;
  receiptHash: string;
  snapshotHash: string;
  palias: string;
  storedAt: string;
  walrusBlobId: string | null;
  envelope: Record<string, unknown>;
}

export interface ShowsStore {
  ensureDemo(demo: SeriesRecord): Promise<void>;
  putSeries(series: SeriesRecord): Promise<{ inserted: boolean }>;
  getSeries(id: string): Promise<SeriesRecord | null>;
  listSeries(): Promise<SeriesRecord[]>;
  recordView(view: ViewRecord): Promise<{ counted: boolean }>;
  listViews(seriesId: string): Promise<ViewRecord[]>;
  hitRate(palias: string, now: number, windowMs: number, limit: number): Promise<boolean>;
  consumeDigest(digest: string): Promise<boolean>;
  putReceipt(row: StoredRetentionReceipt): Promise<void>;
  getReceipt(seriesId: string): Promise<StoredRetentionReceipt | null>;
}

function parseSeries(row: Record<string, unknown>, episodes: SeriesEpisode[]): SeriesRecord {
  return {
    id: String(row.id),
    creator: String(row.creator),
    title: String(row.title),
    createdAt: Number(row.created_at),
    episodes,
  };
}

function parseEpisode(row: Record<string, unknown>): SeriesEpisode {
  const priceMist = row.price_mist == null ? null : Number(row.price_mist);
  const priceUsdc = row.price_usdc_micros == null ? null : Number(row.price_usdc_micros);
  return {
    id: String(row.episode_id),
    title: String(row.title),
    index: Number(row.idx),
    mediaUrl: row.media_url == null || row.media_url === '' ? null : String(row.media_url),
    minWatchPercent: Number(row.min_watch_percent),
    gate: priceMist && priceMist > 0 ? { priceMist, priceUsdcMicros: priceUsdc && priceUsdc > 0 ? priceUsdc : 0 } : null,
  };
}

export class SqlShowsStore implements ShowsStore {
  #ready = false;
  constructor(private readonly sql: SqlStorageLike) {}

  #init() {
    if (this.#ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_series (
      id TEXT PRIMARY KEY, creator TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_episodes (
      series_id TEXT NOT NULL, episode_id TEXT NOT NULL, idx INTEGER NOT NULL, title TEXT NOT NULL,
      media_url TEXT, min_watch_percent INTEGER NOT NULL, price_mist INTEGER, price_usdc_micros INTEGER,
      PRIMARY KEY (series_id, episode_id)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_views (
      series_id TEXT NOT NULL, episode_id TEXT NOT NULL, palias TEXT NOT NULL,
      paid INTEGER NOT NULL, watch_percent INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (series_id, episode_id, palias)
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_rate (
      palias TEXT NOT NULL, at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_digests (
      digest TEXT PRIMARY KEY, used_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS show_receipts (
      series_id TEXT PRIMARY KEY, receipt_hash TEXT NOT NULL, snapshot_hash TEXT NOT NULL,
      palias TEXT NOT NULL, stored_at TEXT NOT NULL, walrus_blob_id TEXT, envelope TEXT NOT NULL
    )`);
    this.#ready = true;
  }

  async ensureDemo(demo: SeriesRecord): Promise<void> {
    this.#init();
    if (this.sql.exec('SELECT 1 AS x FROM show_series WHERE id = ?', demo.id).toArray().length) return;
    await this.putSeries(demo);
  }

  async putSeries(series: SeriesRecord): Promise<{ inserted: boolean }> {
    this.#init();
    if (this.sql.exec('SELECT 1 AS x FROM show_series WHERE id = ?', series.id).toArray().length) return { inserted: false };
    this.sql.exec(
      'INSERT INTO show_series (id, creator, title, created_at) VALUES (?, ?, ?, ?)',
      series.id, series.creator, series.title, series.createdAt,
    );
    for (const ep of series.episodes) {
      this.sql.exec(
        'INSERT INTO show_episodes (series_id, episode_id, idx, title, media_url, min_watch_percent, price_mist, price_usdc_micros) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        series.id, ep.id, ep.index, ep.title, ep.mediaUrl, ep.minWatchPercent, ep.gate?.priceMist ?? null, ep.gate?.priceUsdcMicros ?? null,
      );
    }
    return { inserted: true };
  }

  async getSeries(id: string): Promise<SeriesRecord | null> {
    this.#init();
    const rows = this.sql.exec('SELECT id, creator, title, created_at FROM show_series WHERE id = ?', id).toArray();
    if (!rows.length) return null;
    const episodes = this.sql.exec(
      'SELECT episode_id, idx, title, media_url, min_watch_percent, price_mist, price_usdc_micros FROM show_episodes WHERE series_id = ? ORDER BY idx ASC',
      id,
    ).toArray().map(parseEpisode);
    return parseSeries(rows[0]!, episodes);
  }

  async listSeries(): Promise<SeriesRecord[]> {
    this.#init();
    const rows = this.sql.exec('SELECT id FROM show_series ORDER BY created_at ASC, id ASC').toArray();
    const out: SeriesRecord[] = [];
    for (const row of rows) {
      const s = await this.getSeries(String(row.id));
      if (s) out.push(s);
    }
    return out;
  }

  async recordView(view: ViewRecord): Promise<{ counted: boolean }> {
    this.#init();
    const existing = this.sql.exec(
      'SELECT paid FROM show_views WHERE series_id = ? AND episode_id = ? AND palias = ?',
      view.seriesId, view.episodeId, view.palias,
    ).toArray();
    if (existing.length) {
      if (view.paid && Number(existing[0]!.paid) !== 1) {
        this.sql.exec(
          'UPDATE show_views SET paid = 1, watch_percent = ? WHERE series_id = ? AND episode_id = ? AND palias = ?',
          view.watchPercent, view.seriesId, view.episodeId, view.palias,
        );
      }
      return { counted: false };
    }
    this.sql.exec(
      'INSERT INTO show_views (series_id, episode_id, palias, paid, watch_percent, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      view.seriesId, view.episodeId, view.palias, view.paid ? 1 : 0, view.watchPercent, view.createdAt,
    );
    return { counted: true };
  }

  async listViews(seriesId: string): Promise<ViewRecord[]> {
    this.#init();
    return this.sql.exec(
      'SELECT series_id, episode_id, palias, paid, watch_percent, created_at FROM show_views WHERE series_id = ?',
      seriesId,
    ).toArray().map((r) => ({
      seriesId: String(r.series_id),
      episodeId: String(r.episode_id),
      palias: String(r.palias),
      paid: Number(r.paid) === 1,
      watchPercent: Number(r.watch_percent),
      createdAt: Number(r.created_at),
    }));
  }

  async hitRate(palias: string, now: number, windowMs: number, limit: number): Promise<boolean> {
    this.#init();
    this.sql.exec('DELETE FROM show_rate WHERE at < ?', now - windowMs);
    const n = this.sql.exec('SELECT COUNT(*) AS n FROM show_rate WHERE palias = ? AND at >= ?', palias, now - windowMs).toArray();
    if (Number(n[0]?.n ?? 0) >= limit) return false;
    this.sql.exec('INSERT INTO show_rate (palias, at) VALUES (?, ?)', palias, now);
    return true;
  }

  async consumeDigest(digest: string): Promise<boolean> {
    this.#init();
    if (this.sql.exec('SELECT 1 AS x FROM show_digests WHERE digest = ?', digest).toArray().length) return false;
    this.sql.exec('INSERT INTO show_digests (digest, used_at) VALUES (?, ?)', digest, Date.now());
    return true;
  }

  async putReceipt(row: StoredRetentionReceipt): Promise<void> {
    this.#init();
    this.sql.exec(
      `INSERT INTO show_receipts (series_id, receipt_hash, snapshot_hash, palias, stored_at, walrus_blob_id, envelope)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(series_id) DO UPDATE SET
         receipt_hash = excluded.receipt_hash, snapshot_hash = excluded.snapshot_hash, palias = excluded.palias,
         stored_at = excluded.stored_at, walrus_blob_id = excluded.walrus_blob_id, envelope = excluded.envelope`,
      row.seriesId, row.receiptHash, row.snapshotHash, row.palias, row.storedAt, row.walrusBlobId, JSON.stringify(row.envelope),
    );
  }

  async getReceipt(seriesId: string): Promise<StoredRetentionReceipt | null> {
    this.#init();
    const rows = this.sql.exec(
      'SELECT series_id, receipt_hash, snapshot_hash, palias, stored_at, walrus_blob_id, envelope FROM show_receipts WHERE series_id = ?',
      seriesId,
    ).toArray();
    if (!rows.length) return null;
    const r = rows[0]!;
    return {
      seriesId: String(r.series_id),
      receiptHash: String(r.receipt_hash),
      snapshotHash: String(r.snapshot_hash),
      palias: String(r.palias),
      storedAt: String(r.stored_at),
      walrusBlobId: r.walrus_blob_id == null ? null : String(r.walrus_blob_id),
      envelope: JSON.parse(String(r.envelope)) as Record<string, unknown>,
    };
  }
}

export function createMemoryShowsStore(): ShowsStore {
  const series = new Map<string, SeriesRecord>();
  const views = new Map<string, ViewRecord>();
  const rates = new Map<string, number[]>();
  const digests = new Set<string>();
  const receipts = new Map<string, StoredRetentionReceipt>();
  const viewKey = (v: { seriesId: string; episodeId: string; palias: string }) => `${v.seriesId}\0${v.episodeId}\0${v.palias}`;
  return {
    async ensureDemo(demo) { if (!series.has(demo.id)) series.set(demo.id, structuredClone(demo)); },
    async putSeries(row) {
      if (series.has(row.id)) return { inserted: false };
      series.set(row.id, structuredClone(row));
      return { inserted: true };
    },
    async getSeries(id) { const s = series.get(id); return s ? structuredClone(s) : null; },
    async listSeries() { return [...series.values()].map((s) => structuredClone(s)); },
    async recordView(view) {
      const k = viewKey(view);
      const existing = views.get(k);
      if (existing) {
        if (view.paid) existing.paid = true;
        return { counted: false };
      }
      views.set(k, { ...view });
      return { counted: true };
    },
    async listViews(seriesId) { return [...views.values()].filter((v) => v.seriesId === seriesId).map((v) => ({ ...v })); },
    async hitRate(palias, now, windowMs, limit) {
      const next = (rates.get(palias) ?? []).filter((t) => t >= now - windowMs);
      if (next.length >= limit) { rates.set(palias, next); return false; }
      next.push(now);
      rates.set(palias, next);
      return true;
    },
    async consumeDigest(digest) {
      if (digests.has(digest)) return false;
      digests.add(digest);
      return true;
    },
    async putReceipt(row) { receipts.set(row.seriesId, structuredClone(row)); },
    async getReceipt(seriesId) { const r = receipts.get(seriesId); return r ? structuredClone(r) : null; },
  };
}
