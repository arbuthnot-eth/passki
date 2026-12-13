/**
 * PasskiAiAgent — Cloudflare Agents SDK Durable Object that meters the
 * open-model gateway (`/api/ai/v1`).
 *
 * One instance per caller (`name:<label>` for a signed .passki.eth agent,
 * `ip:<hash>` for anonymous callers) plus one `global` instance. Each instance
 * handles one request at a time, so token reservations can't race past a cap.
 *
 * Per caller it keeps: today's token count, signatures already used (replay
 * protection) and a receipt per call. This is where per-agent budgets and
 * x402 settlement will live next.
 */
import { Agent } from 'agents';
import { reserveTokens, settleTokens, utcDay, type DayUsage } from '../ai-metering.js';

export interface AiReceipt {
  id: string;
  createdAt: number;
  model: string;
  provider: string;
  promptTokens: number;
  completionTokens: number;
  chargedTokens: number;
  requestSha256: string;
}

export interface ReserveResult {
  ok: boolean;
  reason?: 'cap' | 'replay';
  usedToday: number;
  cap: number;
}

const SIGNATURE_TTL_MS = 15 * 60_000; // longer than the 5-minute timestamp window
const RECEIPT_KEEP = 500;

export class PasskiAiAgent extends Agent<Record<string, unknown>> {
  #ready = false;

  #init() {
    if (this.#ready) return;
    this.sql`CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, tokens INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS ai_signatures (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)`;
    this.sql`CREATE TABLE IF NOT EXISTS ai_receipts (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL, completion_tokens INTEGER NOT NULL, charged_tokens INTEGER NOT NULL,
      request_sha256 TEXT NOT NULL)`;
    this.#ready = true;
  }

  #load(today: string): DayUsage | null {
    const row = this.sql<{ day: string; tokens: number }>`SELECT day, tokens FROM ai_usage WHERE day = ${today}`[0];
    return row ? { day: row.day, tokens: Number(row.tokens) } : null;
  }

  #store(u: DayUsage) {
    this.sql`INSERT INTO ai_usage (day, tokens) VALUES (${u.day}, ${u.tokens})
      ON CONFLICT(day) DO UPDATE SET tokens = excluded.tokens`;
    this.sql`DELETE FROM ai_usage WHERE day < ${u.day}`;
  }

  /**
   * Reserve `tokens` against today's `cap`. With `signatureHash`, also refuse a
   * signature this caller already used, and remember it.
   */
  async reserve(tokens: number, cap: number, signatureHash?: string): Promise<ReserveResult> {
    this.#init();
    const now = Date.now();
    const today = utcDay(now);
    if (signatureHash) {
      this.sql`DELETE FROM ai_signatures WHERE expires_at < ${now}`;
      const seen = this.sql`SELECT 1 AS x FROM ai_signatures WHERE hash = ${signatureHash}`;
      if (seen.length) return { ok: false, reason: 'replay', usedToday: this.#load(today)?.tokens ?? 0, cap };
    }
    const { next, ok } = reserveTokens(this.#load(today), today, tokens, cap);
    if (!ok) return { ok: false, reason: 'cap', usedToday: next.tokens, cap };
    this.#store(next);
    if (signatureHash) {
      this.sql`INSERT INTO ai_signatures (hash, expires_at) VALUES (${signatureHash}, ${now + SIGNATURE_TTL_MS})`;
    }
    return { ok: true, usedToday: next.tokens, cap };
  }

  /** Swap a reservation for the real count, and record a receipt if given. */
  async settle(reserved: number, charged: number, receipt?: AiReceipt): Promise<{ usedToday: number }> {
    this.#init();
    const today = utcDay();
    const next = settleTokens(this.#load(today), today, reserved, charged);
    this.#store(next);
    if (receipt) {
      this.sql`INSERT OR REPLACE INTO ai_receipts
        (id, created_at, model, provider, prompt_tokens, completion_tokens, charged_tokens, request_sha256)
        VALUES (${receipt.id}, ${receipt.createdAt}, ${receipt.model}, ${receipt.provider},
          ${receipt.promptTokens}, ${receipt.completionTokens}, ${receipt.chargedTokens}, ${receipt.requestSha256})`;
      this.sql`DELETE FROM ai_receipts WHERE id NOT IN
        (SELECT id FROM ai_receipts ORDER BY created_at DESC LIMIT ${RECEIPT_KEEP})`;
    }
    return { usedToday: next.tokens };
  }

  /** Give back a reservation for a call that failed before the model ran. */
  async refund(reserved: number): Promise<void> {
    await this.settle(reserved, 0);
  }

  async usage(limit = 20): Promise<{ day: string; usedToday: number; receipts: AiReceipt[] }> {
    this.#init();
    const today = utcDay();
    const n = Math.min(Math.max(Math.floor(limit), 1), 100);
    const rows = this.sql<{
      id: string; created_at: number; model: string; provider: string;
      prompt_tokens: number; completion_tokens: number; charged_tokens: number; request_sha256: string;
    }>`SELECT * FROM ai_receipts ORDER BY created_at DESC LIMIT ${n}`;
    return {
      day: today,
      usedToday: this.#load(today)?.tokens ?? 0,
      receipts: rows.map((r) => ({
        id: r.id,
        createdAt: Number(r.created_at),
        model: r.model,
        provider: r.provider,
        promptTokens: Number(r.prompt_tokens),
        completionTokens: Number(r.completion_tokens),
        chargedTokens: Number(r.charged_tokens),
        requestSha256: r.request_sha256,
      })),
    };
  }
}
