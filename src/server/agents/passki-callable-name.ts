/**
 * PasskiCallableName — one Durable Object per palias label, plus a singleton
 * index (`__index__`) of enabled callable names. Config is owner-edited;
 * payment digests are claimed once.
 */
import { Agent } from 'agents';
import type { CallableNameConfig } from '../callable-names.js';

export class PasskiCallableName extends Agent<Record<string, unknown>> {
  #ready = false;

  #init() {
    if (this.#ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS claims (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS names (label TEXT PRIMARY KEY, body TEXT NOT NULL)`;
    this.#ready = true;
  }

  async getConfig(): Promise<CallableNameConfig | null> {
    this.#init();
    const row = this.sql<{ body: string }>`SELECT body FROM config WHERE id = 1`[0];
    return row ? JSON.parse(row.body) as CallableNameConfig : null;
  }

  async putConfig(config: CallableNameConfig): Promise<void> {
    this.#init();
    this.sql`INSERT OR REPLACE INTO config (id, body) VALUES (1, ${JSON.stringify(config)})`;
  }

  async claim(digest: string): Promise<boolean> {
    this.#init();
    if (this.sql`SELECT 1 AS x FROM claims WHERE digest = ${digest}`.length) return false;
    this.sql`INSERT INTO claims (digest, created_at) VALUES (${digest}, ${Date.now()})`;
    return true;
  }

  async issueNonce(nonce: string, expiresAt: number): Promise<void> {
    this.#init();
    this.sql`DELETE FROM nonces WHERE expires_at < ${Date.now()}`;
    this.sql`INSERT OR REPLACE INTO nonces (nonce, expires_at) VALUES (${nonce}, ${expiresAt})`;
  }

  async consumeNonce(nonce: string, now: number): Promise<boolean> {
    this.#init();
    const row = this.sql<{ expires_at: number }>`SELECT expires_at FROM nonces WHERE nonce = ${nonce}`[0];
    if (!row || row.expires_at < now) return false;
    this.sql`DELETE FROM nonces WHERE nonce = ${nonce}`;
    return true;
  }

  async indexUpsert(label: string, summary: unknown): Promise<void> {
    this.#init();
    this.sql`INSERT OR REPLACE INTO names (label, body) VALUES (${label}, ${JSON.stringify(summary)})`;
  }

  async indexRemove(label: string): Promise<void> {
    this.#init();
    this.sql`DELETE FROM names WHERE label = ${label}`;
  }

  async indexList(): Promise<unknown[]> {
    this.#init();
    return this.sql<{ body: string }>`SELECT body FROM names ORDER BY label`.map((r) => JSON.parse(r.body));
  }
}
