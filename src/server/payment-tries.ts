/**
 * One payment buys one delivery, for a service that can fail. Lives in PasskiLicenseLedger, next to the licenses table.
 *
 * begin → finish when delivered, or giveBack when not. If the Worker dies in between, the payment frees itself. Every
 * method is synchronous, so two requests can never hold the same payment.
 */
import type { LicenseReceipt } from './agents/passki-license-ledger.js';

/** Longer than one try can take, so a payment is only freed once its try is certainly over. */
export const TRY_MS = 150_000;
export const MAX_TRIES = 20;

type Sql = <T = Record<string, unknown>>(q: TemplateStringsArray, ...values: (string | number)[]) => T[];
export type TryResult = { state: 'go'; token: string; count: number } | { state: 'used' | 'busy' | 'too_many' };

export class PaymentTries {
  constructor(private readonly sql: Sql) {
    sql`CREATE TABLE IF NOT EXISTS tries (digest TEXT PRIMARY KEY, token TEXT NOT NULL, busy_until INTEGER NOT NULL, count INTEGER NOT NULL)`;
    sql`CREATE TABLE IF NOT EXISTS settlements (auth TEXT PRIMARY KEY, request TEXT NOT NULL, tx_hash TEXT NOT NULL)`;
  }

  /**
   * Remember which transaction settled a signed Base payment, so the buyer can send the same request again. The
   * request hash is part of the match because the signature is public once it is on chain, but the prompt is not.
   */
  saveSettlement(auth: string, request: string, txHash: string): void {
    this.sql`INSERT OR IGNORE INTO settlements (auth, request, tx_hash) VALUES (${auth}, ${request}, ${txHash})`;
  }

  findSettlement(auth: string, request: string): string | null {
    return this.sql<{ tx_hash: string }>`SELECT tx_hash FROM settlements WHERE auth = ${auth} AND request = ${request}`[0]?.tx_hash ?? null;
  }

  /** Reserve a payment for one try. */
  begin(digest: string, now: number): TryResult {
    if (this.sql`SELECT 1 AS x FROM licenses WHERE digest = ${digest}`.length) return { state: 'used' };
    const t = this.sql<{ busy_until: number; count: number }>`SELECT busy_until, count FROM tries WHERE digest = ${digest}`[0];
    if (t && t.busy_until > now) return { state: 'busy' };
    if (t && t.count >= MAX_TRIES) return { state: 'too_many' };
    const token = crypto.randomUUID(), count = (t?.count ?? 0) + 1;
    this.sql`INSERT OR REPLACE INTO tries (digest, token, busy_until, count) VALUES (${digest}, ${token}, ${now + TRY_MS}, ${count})`;
    return { state: 'go', token, count };
  }

  /** Delivered: the payment is used up. False if a later try has replaced this one. */
  finish(receipt: LicenseReceipt, token: string): { ok: boolean } {
    if (!this.sql`SELECT 1 AS x FROM tries WHERE digest = ${receipt.digest} AND token = ${token}`.length) return { ok: false };
    this.sql`INSERT INTO licenses (digest, created_at, receipt) VALUES (${receipt.digest}, ${receipt.createdAt}, ${JSON.stringify(receipt)})`;
    this.sql`DELETE FROM tries WHERE digest = ${receipt.digest}`;
    return { ok: true };
  }

  /** Not delivered: the payer may try again. */
  giveBack(digest: string, token: string): void {
    this.sql`UPDATE tries SET busy_until = 0 WHERE digest = ${digest} AND token = ${token}`;
  }

  /** Whether a prior try for this payment digest exists (e.g. eligible for a 502 retry). */
  has(digest: string): boolean {
    return this.sql`SELECT 1 AS x FROM tries WHERE digest = ${digest}`.length > 0;
  }
}
