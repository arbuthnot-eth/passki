/**
 * Metering rules for the open-model gateway. Pure functions (no Workers
 * imports) so they can be unit-tested; PasskiAiAgent applies them.
 *
 * Every call reserves a worst-case token estimate *before* the model runs,
 * against the caller's daily cap and a global daily cap, then settles to the
 * real count afterwards. So the caps bound spend even under concurrency.
 */
import { AI_SIGNATURE_MAX_SKEW_MS } from '../passki-ai-message.js';

export const DEFAULT_AI_CAPS = {
  /** Anonymous callers, per hashed IP per UTC day. */
  anonTokensPerDay: 20_000,
  /** Callers that sign with a .passki.eth post-quantum key, per name per UTC day. */
  namedTokensPerDay: 200_000,
  /** Everyone together per UTC day: the hard ceiling on the inference bill. */
  globalTokensPerDay: 3_000_000,
} as const;

export interface AiCaps { anonTokensPerDay: number; namedTokensPerDay: number; globalTokensPerDay: number }

export interface AiCapEnv {
  AI_DAILY_TOKENS_ANON?: string;
  AI_DAILY_TOKENS_NAMED?: string;
  AI_DAILY_TOKENS_GLOBAL?: string;
}

const positiveInt = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : d;
};

export function resolveAiCaps(env: AiCapEnv): AiCaps {
  return {
    anonTokensPerDay: positiveInt(env.AI_DAILY_TOKENS_ANON, DEFAULT_AI_CAPS.anonTokensPerDay),
    namedTokensPerDay: positiveInt(env.AI_DAILY_TOKENS_NAMED, DEFAULT_AI_CAPS.namedTokensPerDay),
    globalTokensPerDay: positiveInt(env.AI_DAILY_TOKENS_GLOBAL, DEFAULT_AI_CAPS.globalTokensPerDay),
  };
}

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export interface DayUsage { day: string; tokens: number }

/** Reserve `amount` tokens against `cap` for `today`. A refusal consumes nothing. */
export function reserveTokens(state: DayUsage | null, today: string, amount: number, cap: number): { next: DayUsage; ok: boolean } {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid token reservation');
  const used = state && state.day === today ? state.tokens : 0;
  if (used + amount > cap) return { next: { day: today, tokens: used }, ok: false };
  return { next: { day: today, tokens: used + amount }, ok: true };
}

/**
 * Replace a reservation with the real count. Only adjusts today's counter:
 * a reservation made before UTC midnight is simply dropped from the new day.
 */
export function settleTokens(state: DayUsage | null, today: string, reserved: number, actual: number): DayUsage {
  if (!state || state.day !== today) return { day: today, tokens: 0 };
  return { day: today, tokens: Math.max(0, state.tokens - reserved + Math.max(0, actual)) };
}

/**
 * Worst-case token estimate for one gateway call. Characters / 3 over-counts
 * tokens for typical English and code, so it's a safe upper bound. With tools
 * on there are two model calls, and the second also carries tool output.
 */
export function estimateCallTokens(promptChars: number, maxTokens: number, toolsEnabled: boolean): number {
  const prompt = Math.ceil(Math.max(0, promptChars) / 3);
  if (!toolsEnabled) return prompt + maxTokens;
  const TOOL_OUTPUT_ALLOWANCE = 3_000;
  return 2 * (prompt + maxTokens) + TOOL_OUTPUT_ALLOWANCE;
}

/**
 * Tokens to charge after the call. Some models don't report usage; then the
 * reservation stands, so missing usage can never make a call free.
 */
export function chargedTokens(reported: number, reserved: number): number {
  return Number.isFinite(reported) && reported > 0 ? Math.ceil(reported) : reserved;
}

export type SignedHeaders =
  | { kind: 'none' }
  | { kind: 'signed'; label: string; address: string; timestampMs: number; signature: string }
  | { kind: 'invalid'; error: string };

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Read X-Passki-Name / -Address / -Timestamp / -Signature. All four or none. */
export function parseSignedHeaders(headers: Headers, now = Date.now()): SignedHeaders {
  const name = (headers.get('x-passki-name') || '').trim().toLowerCase();
  const address = (headers.get('x-passki-address') || '').trim().toLowerCase();
  const ts = (headers.get('x-passki-timestamp') || '').trim();
  const signature = (headers.get('x-passki-signature') || '').trim();
  if (!name && !address && !ts && !signature) return { kind: 'none' };
  if (!name || !address || !ts || !signature) {
    return { kind: 'invalid', error: 'Send all of X-Passki-Name, X-Passki-Address, X-Passki-Timestamp and X-Passki-Signature' };
  }
  if (!/^0x[0-9a-f]{64}$/.test(address)) return { kind: 'invalid', error: 'X-Passki-Address must be a 0x-prefixed 32-byte Sui address' };
  const label = name.replace(/^@+/, '').replace(/\.(passki\.eth|sui)$/, '');
  if (!LABEL_RE.test(label)) return { kind: 'invalid', error: 'X-Passki-Name is not a valid name' };
  if (!/^\d{13}$/.test(ts)) return { kind: 'invalid', error: 'X-Passki-Timestamp must be Unix time in milliseconds' };
  const timestampMs = Number(ts);
  if (Math.abs(now - timestampMs) > AI_SIGNATURE_MAX_SKEW_MS) {
    return { kind: 'invalid', error: 'X-Passki-Timestamp is more than 5 minutes from server time' };
  }
  return { kind: 'signed', label, address, timestampMs, signature };
}
