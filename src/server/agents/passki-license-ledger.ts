/**
 * PasskiLicenseLedger — Agents SDK Durable Object, one per creator
 * (`creator:<label>`). Records each paid license and makes each payment
 * digest usable exactly once (requests are processed one at a time).
 */
import { Agent } from 'agents';
import { CallPasses } from '../call-passes.js';
import { PaymentTries } from '../payment-tries.js';

export interface LicenseReceipt {
  id: string;
  createdAt: number;
  creator: string;
  item: string;
  title: string;
  priceMist: string;
  paidMist: string;
  payer: string;
  agentName: string | null;
  postQuantum: boolean;
  digest: string;
  network: string;
  explorer: string;
}

export class PasskiLicenseLedger extends Agent<Record<string, unknown>> {
  #ready = false;

  #init() {
    if (this.#ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)`;
    this.#ready = true;
  }

  /** Record a license for a payment digest. Refuses a digest already used. */
  async claim(receipt: LicenseReceipt): Promise<{ ok: boolean }> {
    this.#init();
    if (this.sql`SELECT 1 AS x FROM licenses WHERE digest = ${receipt.digest}`.length) return { ok: false };
    this.sql`INSERT INTO licenses (digest, created_at, receipt) VALUES (${receipt.digest}, ${receipt.createdAt}, ${JSON.stringify(receipt)})`;
    return { ok: true };
  }

  // ── Payments for a service that can fail (src/server/payment-tries.ts) ──

  get #tries() { this.#init(); return new PaymentTries((q, ...v) => this.sql(q, ...v)); }
  async begin(digest: string, now: number) { return this.#tries.begin(digest, now); }
  async finish(receipt: LicenseReceipt, token: string) { return this.#tries.finish(receipt, token); }
  async giveBack(digest: string, token: string) { this.#tries.giveBack(digest, token); }
  async hasTry(digest: string) { return this.#tries.has(digest); }
  async saveSettlement(auth: string, request: string, txHash: string) { this.#tries.saveSettlement(auth, request, txHash); }
  async findSettlement(auth: string, request: string) { return this.#tries.findSettlement(auth, request); }

  // ── Prepaid calls (src/server/call-passes.ts) ──

  get #passes() { this.#init(); return new CallPasses((q, ...v) => this.sql(q, ...v)); }
  async buyPass(receipt: LicenseReceipt, hash: string, calls: number, expiresAt: number) {
    const passes = this.#passes;
    // All or nothing: a half-saved purchase would use up the payment without loading the calls.
    return this.ctx.storage.transactionSync(() => passes.buy(receipt, hash, calls, expiresAt));
  }
  async hasPassBuy(digest: string, hash: string) { return this.#passes.hasBuy(digest, hash); }
  async passBalance(hash: string) { return this.#passes.balance(hash); }
  async takeCall(hash: string, now: number) { return this.#passes.take(hash, now); }
  async callDone(token: string) { this.#passes.done(token); }
  async giveCallBack(token: string) { return this.#passes.giveBack(token); }

  async list(limit = 50): Promise<{ count: number; totalPaidMist: string; receipts: LicenseReceipt[] }> {
    this.#init();
    const n = Math.min(Math.max(Math.floor(limit), 1), 200);
    const rows = this.sql<{ receipt: string }>`SELECT receipt FROM licenses ORDER BY created_at DESC LIMIT ${n}`;
    const all = this.sql<{ receipt: string }>`SELECT receipt FROM licenses`;
    const total = all.reduce((s, r) => s + BigInt((JSON.parse(r.receipt) as LicenseReceipt).paidMist), 0n);
    return { count: all.length, totalPaidMist: total.toString(), receipts: rows.map((r) => JSON.parse(r.receipt) as LicenseReceipt) };
  }
}
