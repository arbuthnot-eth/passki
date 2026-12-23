/**
 * Prepaid calls: one payment loads a pass, and each delivered call takes one off. Lives in PasskiLicenseLedger.
 *
 * The buyer makes up the pass secret and only its hash is stored, so neither this table nor a published payment
 * receipt can be used to spend the calls. Every method is synchronous, so a call can't be taken twice.
 */
import type { LicenseReceipt } from './agents/passki-license-ledger.js';
import { TRY_MS } from './payment-tries.js';

type Sql = <T = Record<string, unknown>>(q: TemplateStringsArray, ...values: (string | number)[]) => T[];
export interface PassBalance { left: number; expiresAt: number }
export type TakeResult = { state: 'go'; token: string; left: number } | { state: 'unknown' | 'expired' | 'empty' };

export class CallPasses {
  constructor(private readonly sql: Sql) {
    sql`CREATE TABLE IF NOT EXISTS passes (hash TEXT PRIMARY KEY, left_calls INTEGER NOT NULL, bought INTEGER NOT NULL, given_back INTEGER NOT NULL, expires_at INTEGER NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS pass_buys (digest TEXT PRIMARY KEY, hash TEXT NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS pass_calls (token TEXT PRIMARY KEY, hash TEXT NOT NULL, until INTEGER NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS tries (digest TEXT PRIMARY KEY, token TEXT NOT NULL, busy_until INTEGER NOT NULL, count INTEGER NOT NULL)`;
  }

  /** Load calls onto a pass. Asking again with the same payment changes nothing and returns the balance; null if it was used elsewhere. */
  buy(receipt: LicenseReceipt, hash: string, calls: number, expiresAt: number): PassBalance | null {
    const before = this.sql<{ hash: string }>`SELECT hash FROM pass_buys WHERE digest = ${receipt.digest}`[0];
    if (before) return before.hash === hash ? this.balance(hash) : null;
    if (this.sql`SELECT 1 AS x FROM licenses WHERE digest = ${receipt.digest}`.length) return null;
    if (this.sql`SELECT 1 AS x FROM tries WHERE digest = ${receipt.digest}`.length) return null;
    this.sql`INSERT INTO licenses (digest, created_at, receipt) VALUES (${receipt.digest}, ${receipt.createdAt}, ${JSON.stringify(receipt)})`;
    this.sql`INSERT INTO pass_buys (digest, hash) VALUES (${receipt.digest}, ${hash})`;
    // Calls that had already expired don't come back with a top-up.
    this.sql`UPDATE passes SET left_calls = 0 WHERE hash = ${hash} AND expires_at <= ${receipt.createdAt}`;
    this.sql`INSERT INTO passes (hash, left_calls, bought, given_back, expires_at) VALUES (${hash}, ${calls}, ${calls}, 0, ${expiresAt})
      ON CONFLICT(hash) DO UPDATE SET left_calls = left_calls + ${calls}, bought = bought + ${calls}, expires_at = MAX(expires_at, ${expiresAt})`;
    return this.balance(hash);
  }

  hasBuy(digest: string, hash: string): boolean {
    const row = this.sql<{ hash: string }>`SELECT hash FROM pass_buys WHERE digest = ${digest}`[0];
    return row?.hash === hash;
  }

  balance(hash: string): PassBalance | null {
    const p = this.sql<{ left_calls: number; expires_at: number }>`SELECT left_calls, expires_at FROM passes WHERE hash = ${hash}`[0];
    return p ? { left: p.left_calls, expiresAt: p.expires_at } : null;
  }

  /** Take one call. End it with done or giveBack; if the Worker dies first, it comes back by itself. */
  take(hash: string, now: number): TakeResult {
    for (const c of this.sql<{ token: string }>`SELECT token FROM pass_calls WHERE hash = ${hash} AND until <= ${now}`) this.giveBack(c.token);
    const p = this.balance(hash);
    if (!p) return { state: 'unknown' };
    if (p.expiresAt <= now) return { state: 'expired' };
    if (p.left < 1) return { state: 'empty' };
    const token = crypto.randomUUID();
    this.sql`UPDATE passes SET left_calls = left_calls - 1 WHERE hash = ${hash}`;
    this.sql`INSERT INTO pass_calls (token, hash, until) VALUES (${token}, ${hash}, ${now + TRY_MS})`;
    return { state: 'go', token, left: p.left - 1 };
  }

  done(token: string): void {
    this.sql`DELETE FROM pass_calls WHERE token = ${token}`;
  }

  /**
   * Not delivered. Failed calls can cost Passki too, so a pass gets back at most as many as were bought.
   * Returns whether the call came back.
   */
  giveBack(token: string): boolean {
    const c = this.sql<{ hash: string }>`SELECT hash FROM pass_calls WHERE token = ${token}`[0];
    if (!c) return false;
    this.sql`DELETE FROM pass_calls WHERE token = ${token}`;
    const p = this.sql<{ bought: number; given_back: number }>`SELECT bought, given_back FROM passes WHERE hash = ${c.hash}`[0];
    if (!p || p.given_back >= p.bought) return false;
    this.sql`UPDATE passes SET left_calls = left_calls + 1, given_back = given_back + 1 WHERE hash = ${c.hash}`;
    return true;
  }
}
