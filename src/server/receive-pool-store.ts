/**
 * Server half of private receiving: holds each name's public receive addresses and
 * hands every payer the next unused one. Never sees keys. Never lists the pool publicly.
 * Every row is bound to the owner who published it; a pool is only served while that
 * owner still owns the name.
 */
import type { SqlStorageLike } from './agents/ens-subnames.js';

/** A payer retrying within this window gets the same address. */
export const SESSION_HOLD_MS = 10 * 60 * 1000;
/** New addresses handed out per name per hour — caps pool enumeration. */
export const MAX_ISSUES_PER_HOUR = 30;
const HOUR_MS = 60 * 60 * 1000;

export class ReceivePoolStore {
  private ready = false;
  constructor(private readonly sql: SqlStorageLike) {}

  private ensure(): void {
    if (this.ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receive_pool_v2 (
      name TEXT NOT NULL, idx INTEGER NOT NULL, address TEXT NOT NULL, owner_sui TEXT NOT NULL,
      issued_at INTEGER, session TEXT, PRIMARY KEY (name, idx))`);
    this.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS receive_pool_v2_addr ON receive_pool_v2(address)`);
    this.ready = true;
  }

  /**
   * Add addresses for `owner`. A different owner's pool under this name is deleted first.
   * Same owner + same index + different address throws (conflict).
   */
  addAddresses(name: string, entries: { index: number; address: string }[], _now: number, owner: string): { nextIndex: number; unused: number; total: number } {
    this.ensure();
    const n = name.toLowerCase();
    const o = owner.toLowerCase();
    this.sql.exec(`DELETE FROM receive_pool_v2 WHERE name = ? AND owner_sui != ?`, n, o);
    for (const e of entries) {
      const a = e.address.toLowerCase();
      const at = this.sql.exec(`SELECT address FROM receive_pool_v2 WHERE name = ? AND idx = ?`, n, e.index).toArray()[0];
      if (at && String(at.address) !== a) throw new Error(`Receive address conflict at index ${e.index}`);
      const elsewhere = this.sql.exec(`SELECT name FROM receive_pool_v2 WHERE address = ?`, a).toArray()[0];
      if (elsewhere && String(elsewhere.name) !== n) throw new Error('Receive address conflict: already used by another name');
      if (!at) this.sql.exec(`INSERT INTO receive_pool_v2 (name, idx, address, owner_sui) VALUES (?, ?, ?, ?)`, n, e.index, a, o);
    }
    return this.status(n, o);
  }

  status(name: string, owner: string): { nextIndex: number; unused: number; total: number } {
    this.ensure();
    const r = this.sql.exec(
      `SELECT COALESCE(MAX(idx) + 1, 0) AS next, COUNT(*) AS total, SUM(CASE WHEN issued_at IS NULL THEN 1 ELSE 0 END) AS unused FROM receive_pool_v2 WHERE name = ? AND owner_sui = ?`,
      name.toLowerCase(), owner.toLowerCase(),
    ).toArray()[0] ?? {};
    return { nextIndex: Number(r.next ?? 0), unused: Number(r.unused ?? 0), total: Number(r.total ?? 0) };
  }

  /** Drop a name's pool (record deleted or ownership moved). */
  clear(name: string): void {
    this.ensure();
    this.sql.exec(`DELETE FROM receive_pool_v2 WHERE name = ?`, name.toLowerCase());
  }

  /**
   * Next address for a payer session, only from the pool `owner` (the name's live owner)
   * published. Null → caller shows the main address: no pool, hourly cap hit, or every
   * address is held by another payer right now.
   */
  issue(name: string, session: string, now: number, owner: string): string | null {
    this.ensure();
    const n = name.toLowerCase();
    const o = owner.toLowerCase();
    const held = this.sql.exec(
      `SELECT address FROM receive_pool_v2 WHERE name = ? AND owner_sui = ? AND session = ? AND issued_at > ? ORDER BY issued_at DESC LIMIT 1`,
      n, o, session, now - SESSION_HOLD_MS,
    ).toArray()[0];
    if (held) return String(held.address);
    const recent = Number(this.sql.exec(
      `SELECT COUNT(*) AS c FROM receive_pool_v2 WHERE name = ? AND owner_sui = ? AND issued_at > ?`, n, o, now - HOUR_MS,
    ).toArray()[0]?.c ?? 0);
    if (recent >= MAX_ISSUES_PER_HOUR) return null;
    const pick = this.sql.exec(`SELECT idx, address FROM receive_pool_v2 WHERE name = ? AND owner_sui = ? AND issued_at IS NULL ORDER BY idx LIMIT 1`, n, o).toArray()[0]
      ?? this.sql.exec(`SELECT idx, address FROM receive_pool_v2 WHERE name = ? AND owner_sui = ? AND issued_at <= ? ORDER BY issued_at ASC, idx ASC LIMIT 1`, n, o, now - SESSION_HOLD_MS).toArray()[0];
    if (!pick) return null;
    this.sql.exec(`UPDATE receive_pool_v2 SET issued_at = ?, session = ? WHERE name = ? AND idx = ?`, now, session, n, Number(pick.idx));
    return String(pick.address);
  }
}

/**
 * Hand a payer a pool address only if `recordOwner` (the name's live owner; null = no
 * record) published the pool AND is the address the pay surface would otherwise show.
 */
export function issueForName(
  store: ReceivePoolStore,
  recordOwner: string | null,
  name: string,
  session: string,
  now: number,
  displayedSui: string | null,
): string | null {
  if (!recordOwner) { store.clear(name); return null; }
  if (!displayedSui || displayedSui.toLowerCase() !== recordOwner.toLowerCase()) return null;
  return store.issue(name, session, now, recordOwner);
}
