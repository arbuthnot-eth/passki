/**
 * One-command buyer & balance checker for Passki's $0.50 Brave Leo prepaid pass
 * (100 calls to DeepSeek V4.1 Flash 1214, valid 30 days, zero account or API key).
 *
 * The raw secret is generated locally and never sent to the purchase endpoint —
 * only its SHA-256 hex digest is sent to POST .../pass/<hash>.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const LEO_BYOM_ENDPOINT_PATH = '/api/ai/v1/chat/completions';
export const LEO_BYOM_DEFAULT_MODEL = 'deepseek-v4.1-flash-1214';
export const LEO_BYOM_CONTEXT_SIZE = 4000;
export const LEO_PASS_BASE_PATH = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass';
export const LEO_PASS_DEFAULT_MAX_PRICE_USD = 0.5;

export interface LeoPassSecretPair {
  secret: string;
  hash: string;
}

export interface BraveLeoByomSettings {
  settingsUrl: 'brave://settings/leo-ai';
  serverEndpoint: string;
  modelRequestName: string;
  contextSize: number;
  apiKey: string;
}

export interface LeoPassBalance {
  callsLeft: number;
  expiresAt: string | null;
}

export interface PaidPassResponse {
  status: number;
  paid: unknown;
  receipt?: unknown;
  data: unknown;
  retryPayment?: string;
  retryAuthorization?: string;
  stealth?: unknown;
  walrusReceipt?: unknown;
  signedBy?: unknown;
}

export interface BuyLeoPassOptions {
  api?: string;
  /** Optional existing secret (e.g. to top up an existing pass). Generated locally if omitted. */
  secret?: string;
  /** Optional path where the raw secret is written with mode 0600 after purchase succeeds. */
  secretFile?: string;
  /** Paid POST executor (dWallet Base x402, SuiPay MPP, or direct agent fetch). */
  payRequest: (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<PaidPassResponse>;
  /** Fetch implementation for the read-only balance check (defaults to globalThis.fetch). */
  fetchFn?: typeof fetch;
  /** Skip the post-purchase GET .../pass balance verification (default: false). */
  skipBalanceCheck?: boolean;
}

export interface BuyLeoPassResult {
  ok: boolean;
  status: number;
  pass: {
    hash: string;
    callsLeft: number | null;
    expiresAt: string | null;
    secretFile: string | null;
    verified: boolean;
  };
  braveLeo: BraveLeoByomSettings;
  paid: unknown;
  receipt?: unknown;
  signedBy?: unknown;
  stealth?: unknown;
  walrusReceipt?: unknown;
  retryPayment?: string;
  retryAuthorization?: string;
  data: unknown;
}

/** Hash a prepaid pass secret identically to the Passki Worker (SHA-256 of UTF-8 secret). */
export function hashLeoPassSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Generate a fresh 32-byte random hex secret and its SHA-256 hex digest locally. */
export function generateLeoPassSecret(): LeoPassSecretPair {
  const secret = randomBytes(32).toString('hex');
  return { secret, hash: hashLeoPassSecret(secret) };
}

/** Normalize a base API URL (strip trailing slashes). */
function normalizeApiBase(api?: string): string {
  let s = api || 'https://passki.xyz';
  while (s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** Format the exact four fields to paste into brave://settings/leo-ai -> Bring your own model. */
export function buildBraveLeoSettings(api: string, secret: string, model = LEO_BYOM_DEFAULT_MODEL): BraveLeoByomSettings {
  return {
    settingsUrl: 'brave://settings/leo-ai',
    serverEndpoint: `${normalizeApiBase(api)}${LEO_BYOM_ENDPOINT_PATH}`,
    modelRequestName: model,
    contextSize: LEO_BYOM_CONTEXT_SIZE,
    apiKey: secret,
  };
}

/** Extract `{ callsLeft, expiresAt }` from either `{ pass: { ... } }` or a flat balance object. */
export function parsePassBalancePayload(data: unknown): LeoPassBalance | null {
  if (!data || typeof data !== 'object') return null;
  const root = data as Record<string, unknown>;
  const inner = (root.pass && typeof root.pass === 'object' ? root.pass : root) as Record<string, unknown>;
  if (typeof inner.callsLeft !== 'number') return null;
  return {
    callsLeft: inner.callsLeft,
    expiresAt: typeof inner.expiresAt === 'string' ? inner.expiresAt : null,
  };
}

/** Check remaining calls and expiry for a prepaid pass secret (read-only, zero cost). */
export async function checkLeoPassBalance(
  secret: string,
  options: { api?: string; fetchFn?: typeof fetch } = {},
): Promise<{ ok: boolean; status: number; balance: LeoPassBalance | null; error?: string }> {
  const trimmed = secret.trim();
  if (!trimmed) return { ok: false, status: 400, balance: null, error: 'Pass secret is empty' };
  const fn = options.fetchFn ?? globalThis.fetch;
  const url = `${normalizeApiBase(options.api)}${LEO_PASS_BASE_PATH}`;
  const res = await fn(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${trimmed}` },
  });
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const errObj = body && typeof body === 'object' ? (body as Record<string, unknown>).error : null;
    const msg = typeof errObj === 'string'
      ? errObj
      : errObj && typeof errObj === 'object' && typeof (errObj as Record<string, unknown>).message === 'string'
        ? String((errObj as Record<string, unknown>).message)
        : `HTTP ${res.status}`;
    return { ok: false, status: res.status, balance: null, error: msg };
  }
  const balance = parsePassBalancePayload(body);
  return { ok: balance !== null, status: res.status, balance };
}

/**
 * Buy (or top up) a $0.50 Brave Leo prepaid pass (100 calls) in one step.
 * Only the SHA-256 hash of the secret is sent to POST .../pass/<hash>.
 */
export async function buyLeoPass(options: BuyLeoPassOptions): Promise<BuyLeoPassResult> {
  const api = normalizeApiBase(options.api);
  const secret = options.secret?.trim() || generateLeoPassSecret().secret;
  const hash = hashLeoPassSecret(secret);
  const buyUrl = `${api}${LEO_PASS_BASE_PATH}/${hash}`;

  const paidRes = await options.payRequest(buyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

  const ok = paidRes.status >= 200 && paidRes.status < 300;
  let secretFile: string | null = null;
  if (ok && options.secretFile) {
    mkdirSync(dirname(options.secretFile), { recursive: true, mode: 0o700 });
    writeFileSync(options.secretFile, `${secret}\n`, { mode: 0o600 });
    chmodSync(options.secretFile, 0o600);
    secretFile = options.secretFile;
  }

  let balance = parsePassBalancePayload(paidRes.data);
  let verified = false;
  if (ok && !options.skipBalanceCheck) {
    const check = await checkLeoPassBalance(secret, { api, fetchFn: options.fetchFn }).catch(() => null);
    if (check?.ok && check.balance) {
      balance = check.balance;
      verified = true;
    }
  }

  return {
    ok,
    status: paidRes.status,
    pass: {
      hash,
      callsLeft: balance?.callsLeft ?? null,
      expiresAt: balance?.expiresAt ?? null,
      secretFile,
      verified,
    },
    braveLeo: buildBraveLeoSettings(api, secret),
    paid: paidRes.paid,
    ...(paidRes.receipt !== undefined ? { receipt: paidRes.receipt } : {}),
    ...(paidRes.signedBy !== undefined ? { signedBy: paidRes.signedBy } : {}),
    ...(paidRes.stealth !== undefined ? { stealth: paidRes.stealth } : {}),
    ...(paidRes.walrusReceipt !== undefined ? { walrusReceipt: paidRes.walrusReceipt } : {}),
    ...(paidRes.retryPayment !== undefined ? { retryPayment: paidRes.retryPayment } : {}),
    ...(paidRes.retryAuthorization !== undefined ? { retryAuthorization: paidRes.retryAuthorization } : {}),
    data: paidRes.data,
  };
}
