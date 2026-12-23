/**
 * BattleworldArena — one Durable Object holding live arenas and spent ticket digests.
 */
import { Agent } from 'agents';

export class BattleworldArena extends Agent<Record<string, unknown>> {
  #ready = false;

  #init() {
    if (this.#ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS arenas (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS digests (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`;
    this.#ready = true;
  }

  async getArena(id: string): Promise<string | null> {
    this.#init();
    const rows = this.sql`SELECT json FROM arenas WHERE id = ${id}` as Array<{ json: string }>;
    return rows[0]?.json ?? null;
  }

  async putArena(id: string, json: string, updatedAt: number): Promise<void> {
    this.#init();
    this.sql`INSERT INTO arenas (id, json, updated_at) VALUES (${id}, ${json}, ${updatedAt})
      ON CONFLICT(id) DO UPDATE SET json = ${json}, updated_at = ${updatedAt}`;
  }

  async listArenas(): Promise<string[]> {
    this.#init();
    const rows = this.sql`SELECT json FROM arenas ORDER BY updated_at DESC LIMIT 200` as Array<{ json: string }>;
    return rows.map((r) => r.json);
  }

  async claimDigest(digest: string, now: number): Promise<boolean> {
    this.#init();
    if ((this.sql`SELECT 1 AS x FROM digests WHERE digest = ${digest}` as unknown[]).length) return false;
    this.sql`INSERT INTO digests (digest, created_at) VALUES (${digest}, ${now})`;
    return true;
  }
}
