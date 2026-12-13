/**
 * Server half of private receiving: holds each name's public receive addresses and
 * hands every payer the next unused one. Never sees keys. Never lists the pool publicly.
 */
import type { SqlStorageLike } from './agents/ens-subnames.js';

/** A payer retrying within this window gets the same address. */
export const SESSION_HOLD_MS = 10 * 60 * 1000;

export class ReceivePoolStore {
  private ready = false;
  constructor(private readonly sql: SqlStorageLike) {}

  private ensure(): void {
    if (this.ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receive_pool (
      name TEXT NOT NULL, idx INTEGER NOT NULL, address TEXT NOT NULL,
      issued_at INTEGER, session TEXT, PRIMARY KEY (name, idx))`);
    this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS receive_pool_addr ON receive_pool(address)`);
    this.ready = true;
  }

  /** Add addresses (dupes ignored). Returns the next index to derive and how many are unused. */
  addAddresses(name: string, entries: { index: number; address: string }[], _now: number): { nextIndex: number; unused: number; total: number } {
    this.ensure();
    const n = name.toLowerCase();
    for (const e of entries) {
      this.sql.exec(`INSERT OR IGNORE INTO receive_pool (name, idx, address) VALUES (?, ?, ?)`, n, e.index, e.address.toLowerCase());
    }
    return this.status(n);
  }

  status(name: string): { nextIndex: number; unused: number; total: number } {
    this.ensure();
    const r = this.sql.exec(
      `SELECT COALESCE(MAX(idx) + 1, 0) AS next, COUNT(*) AS total, SUM(CASE WHEN issued_at IS NULL THEN 1 ELSE 0 END) AS unused FROM receive_pool WHERE name = ?`,
      name.toLowerCase(),
    ).toArray()[0] ?? {};
    return { nextIndex: Number(r.next ?? 0), unused: Number(r.unused ?? 0), total: Number(r.total ?? 0) };
  }

  /** Next address for a payer session; null when the name has no pool. */
  issue(name: string, session: string, now: number): string | null {
    this.ensure();
    const n = name.toLowerCase();
    const held = this.sql.exec(
      `SELECT address FROM receive_pool WHERE name = ? AND session = ? AND issued_at > ? ORDER BY issued_at DESC LIMIT 1`,
      n, session, now - SESSION_HOLD_MS,
    ).toArray()[0];
    if (held) return String(held.address);
    const pick = this.sql.exec(`SELECT idx, address FROM receive_pool WHERE name = ? AND issued_at IS NULL ORDER BY idx LIMIT 1`, n).toArray()[0]
      ?? this.sql.exec(`SELECT idx, address FROM receive_pool WHERE name = ? ORDER BY issued_at ASC, idx ASC LIMIT 1`, n).toArray()[0];
    if (!pick) return null;
    this.sql.exec(`UPDATE receive_pool SET issued_at = ?, session = ? WHERE name = ? AND idx = ?`, now, session, n, Number(pick.idx));
    return String(pick.address);
  }
}
