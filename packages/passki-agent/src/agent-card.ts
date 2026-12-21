/**
 * Client SDK for Passki ephemeral $-capped agent cards + passkey step-up co-signing
 * (passki-agent-card/v1, served by src/server/agent-card.ts).
 *
 *   mintAgentCard(owner, {...})                 owner (human palias) signs + creates a card for an agent palias
 *   fetchAgentCard(cardId)                      read-only $ budget / spent / remaining / status
 *   revokeAgentCard(owner, cardId)              owner-signed instant revocation
 *   authorizeAgentCardSpend(agent, {...})       agent-signed spend check: approved | step_up_required | denied
 *   fetchStepUp(stepUpId)                       pending step-up details
 *   decideStepUp(owner, stepUp, approve|reject) owner ML-DSA-65 co-signature over the exact step-up fields
 *   awaitStepUpDecision(stepUpId)               poll until approved / rejected / expired
 *
 * Amounts are integer microUsd (1_000_000 = $1.00); user-facing values are in US dollars ($).
 */
import { parseMlDsa65SerializedSignature } from '../../../src/sui-pq.js';
import { requireHttpApiBase } from './outbound-safe.js';

export const AGENT_CARD_VERSION = 'passki-agent-card/v1';
export const AGENT_CARD_MINT_PREFIX = 'Passki Agent Card Mint v1\n';
export const AGENT_CARD_REVOKE_PREFIX = 'Passki Agent Card Revoke v1\n';
export const AGENT_CARD_AUTHORIZE_PREFIX = 'Passki Agent Card Authorize v1\n';
export const AGENT_CARD_STEP_UP_PREFIX = 'Passki Agent Card Step-Up v1\n';
export const AGENT_CARD_DEFAULT_API = 'https://passki.xyz';

export interface AgentCardSigner {
  address: string;
  signPersonalMessage(message: string | Uint8Array): { bytes: string; signature: string };
}

export interface AgentCardClientOptions {
  api?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

// ── canonical JSON (identical to the server) ──
export function agentCardCanonicalJson(value: unknown): string {
  return JSON.stringify(canon(value));
}
function canon(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number');
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => (x === undefined || typeof x === 'function' ? null : canon(x)));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      const x = o[k];
      if (x === undefined || typeof x === 'function' || typeof x === 'symbol') continue;
      Object.defineProperty(out, k, { value: canon(x), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  if (v === undefined) return null;
  throw new Error('canonicalJson: unsupported ' + typeof v);
}

// ── sanitizers: rebuild ids from a constant alphabet before placing them in URLs ──
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
function safeId(input: unknown, prefix: 'ac-' | 'su-'): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (raw.length !== 19 || !raw.startsWith(prefix)) return null;
  let out = '';
  for (let i = 3; i < 19; i++) {
    const idx = ID_ALPHABET.indexOf(raw.charAt(i));
    if (idx < 0) return null;
    out += ID_ALPHABET.charAt(idx);
  }
  return prefix + out;
}
export const sanitizeCardId = (v: unknown) => safeId(v, 'ac-');
export const sanitizeStepUpId = (v: unknown) => safeId(v, 'su-');

export function isAgentCardId(v: unknown): boolean { return sanitizeCardId(v) !== null; }
export function isStepUpId(v: unknown): boolean { return sanitizeStepUpId(v) !== null; }

/** "$0.05", "0.05", 0.05 -> 50000 microUsd. Exact decimal parsing (max 6 decimals); throws on invalid input. */
export function usdToMicroUsd(input: string | number): number {
  const raw = typeof input === 'number' ? String(input) : String(input ?? '').trim().replace(/^\$/, '');
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(raw)) throw new Error('invalid dollar amount "' + String(input) + '" (use e.g. 0.05 or $0.05, up to 6 decimals)');
  const [w, f = ''] = raw.split('.');
  const micro = Number(BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, '0') || '0'));
  if (!Number.isSafeInteger(micro)) throw new Error('dollar amount out of range');
  return micro;
}

/** 50000 -> "$0.05" (at least 2 decimals). */
export function microUsdToUsd(micro: number): string {
  const n = BigInt(Math.trunc(micro));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  let frac = (abs % 1_000_000n).toString().padStart(6, '0');
  while (frac.length > 2 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return (neg ? '-$' : '$') + (abs / 1_000_000n).toString() + '.' + frac;
}

function randomToken(len = 22): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(len * 2);
  let out = '';
  while (out.length < len) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) { if (out.length < len && b < 248) out += alphabet.charAt(b % 62); }
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function signPayload(signer: AgentCardSigner, prefix: string, payload: Record<string, unknown>): Record<string, unknown> {
  const { signature } = signer.signPersonalMessage(prefix + agentCardCanonicalJson(payload));
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) throw new Error('signer did not return an ML-DSA-65 signature');
  return { ...payload, signatureAlgorithm: 'ML-DSA-65', publicKey: toBase64(parsed.publicKey), signature };
}

async function sha256Hex(data: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 hex of an arbitrary request body/string, for binding a step-up to the exact request. */
export async function agentCardRequestHash(input: string | Uint8Array | unknown): Promise<string> {
  if (typeof input === 'string') return sha256Hex(input);
  if (input instanceof Uint8Array) {
    const d = await crypto.subtle.digest('SHA-256', input as BufferSource);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex(agentCardCanonicalJson(input));
}

function base(opts: AgentCardClientOptions): string {
  let b = requireHttpApiBase(opts.api ?? AGENT_CARD_DEFAULT_API);
  while (b.endsWith('/')) b = b.slice(0, -1);
  return b;
}

export interface AgentCardHttpResult { status: number; body: Record<string, unknown> }

async function call(opts: AgentCardClientOptions, method: 'GET' | 'POST', path: string, body?: unknown): Promise<AgentCardHttpResult> {
  const f = opts.fetch ?? fetch;
  const res = await f(base(opts) + path, {
    method,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (text.length > 1024 * 1024) throw new Error('agent card response is too large');
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw new Error('agent card response is not JSON (HTTP ' + res.status + ')'); }
  return { status: res.status, body: (j && typeof j === 'object' ? j : {}) as Record<string, unknown> };
}

function nowIso(opts: AgentCardClientOptions): string {
  return (opts.now?.() ?? new Date()).toISOString();
}

export interface MintAgentCardInput {
  ownerPalias: string;
  agentPalias: string;
  /** Total card budget in microUsd. */
  budgetMicroUsd: number;
  /** Per-transaction cap in microUsd. */
  maxPerTxMicroUsd: number;
  /** Spends at or below this microUsd amount are approved autonomously; above it needs owner passkey step-up. */
  stepUpThresholdMicroUsd: number;
  allowedOrigins: string[];
  /** ISO 8601 expiry, or use expiresInSeconds. */
  expiresAt?: string;
  expiresInSeconds?: number;
  cardId?: string;
}

export async function buildMintAgentCardRequest(owner: AgentCardSigner, input: MintAgentCardInput, opts: AgentCardClientOptions = {}): Promise<Record<string, unknown>> {
  const now = opts.now?.() ?? new Date();
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + (input.expiresInSeconds ?? 24 * 3600) * 1000).toISOString();
  const payload: Record<string, unknown> = {
    version: AGENT_CARD_VERSION,
    action: 'mint',
    ...(input.cardId ? { cardId: input.cardId } : {}),
    ownerPalias: input.ownerPalias,
    agentPalias: input.agentPalias,
    maxPerTxMicroUsd: input.maxPerTxMicroUsd,
    budgetMicroUsd: input.budgetMicroUsd,
    stepUpThresholdMicroUsd: input.stepUpThresholdMicroUsd,
    allowedOrigins: input.allowedOrigins,
    expiresAt,
    issuedAt: now.toISOString(),
    nonce: randomToken(),
  };
  return signPayload(owner, AGENT_CARD_MINT_PREFIX, payload);
}

export async function mintAgentCard(owner: AgentCardSigner, input: MintAgentCardInput, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  return call(opts, 'POST', '/api/agent-cards', await buildMintAgentCardRequest(owner, input, opts));
}

export async function fetchAgentCard(cardId: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  const id = sanitizeCardId(cardId);
  if (!id) throw new Error('invalid cardId (expected ac-<16 lowercase letters/digits>)');
  return call(opts, 'GET', '/api/agent-cards/' + id);
}

export async function revokeAgentCard(owner: AgentCardSigner, cardId: string, ownerPalias: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  const id = sanitizeCardId(cardId);
  if (!id) throw new Error('invalid cardId');
  const body = signPayload(owner, AGENT_CARD_REVOKE_PREFIX, {
    version: AGENT_CARD_VERSION, action: 'revoke', cardId: id, ownerPalias, issuedAt: nowIso(opts), nonce: randomToken(),
  });
  return call(opts, 'POST', '/api/agent-cards/' + id + '/revoke', body);
}

export interface AuthorizeSpendInput {
  cardId: string;
  agentPalias: string;
  amountMicroUsd: number;
  payee: string;
  origin: string;
  /** 64 lowercase hex; defaults to SHA-256 of the canonical (cardId, amount, payee, origin). */
  requestHash?: string;
  /** Reuse a nonce to retry the same authorization idempotently. */
  nonce?: string;
}

export async function buildAuthorizeSpendRequest(agent: AgentCardSigner, input: AuthorizeSpendInput, opts: AgentCardClientOptions = {}): Promise<Record<string, unknown>> {
  const id = sanitizeCardId(input.cardId);
  if (!id) throw new Error('invalid cardId');
  const requestHash = input.requestHash ?? await agentCardRequestHash({ cardId: id, amountMicroUsd: input.amountMicroUsd, payee: input.payee, origin: input.origin });
  return signPayload(agent, AGENT_CARD_AUTHORIZE_PREFIX, {
    version: AGENT_CARD_VERSION,
    action: 'authorize',
    cardId: id,
    agentPalias: input.agentPalias,
    amountMicroUsd: input.amountMicroUsd,
    payee: input.payee,
    origin: input.origin,
    requestHash,
    nonce: input.nonce ?? randomToken(),
    issuedAt: nowIso(opts),
  });
}

export type AgentCardDecision = 'approved' | 'step_up_required' | 'denied';

export interface AuthorizeSpendResult extends AgentCardHttpResult {
  decision: AgentCardDecision;
  stepUpId?: string;
  approveUrl?: string;
  authorizationId?: string;
  remainingUsd?: number;
}

export async function authorizeAgentCardSpend(agent: AgentCardSigner, input: AuthorizeSpendInput, opts: AgentCardClientOptions = {}): Promise<AuthorizeSpendResult> {
  const id = sanitizeCardId(input.cardId);
  if (!id) throw new Error('invalid cardId');
  const r = await call(opts, 'POST', '/api/agent-cards/' + id + '/authorize', await buildAuthorizeSpendRequest(agent, input, opts));
  const d = r.body.decision;
  const decision: AgentCardDecision = d === 'approved' || d === 'step_up_required' ? d : 'denied';
  return {
    ...r,
    decision,
    ...(typeof r.body.stepUpId === 'string' ? { stepUpId: r.body.stepUpId } : {}),
    ...(typeof r.body.approveUrl === 'string' ? { approveUrl: r.body.approveUrl } : {}),
    ...(typeof r.body.authorizationId === 'string' ? { authorizationId: r.body.authorizationId } : {}),
    ...(typeof r.body.remainingUsd === 'number' ? { remainingUsd: r.body.remainingUsd } : {}),
  };
}

export async function fetchStepUp(stepUpId: string, opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  const id = sanitizeStepUpId(stepUpId);
  if (!id) throw new Error('invalid stepUpId (expected su-<16 lowercase letters/digits>)');
  return call(opts, 'GET', '/api/agent-cards/step-up/' + id);
}

export interface StepUpFields {
  stepUpId: string;
  cardId: string;
  amountMicroUsd: number;
  payee: string;
  origin: string;
  requestHash: string;
}

/** Owner co-signs the exact stored step-up fields (fetched from the server, never from agent input). */
export async function decideStepUp(owner: AgentCardSigner, fields: StepUpFields, decision: 'approve' | 'reject', opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  const id = sanitizeStepUpId(fields.stepUpId);
  if (!id) throw new Error('invalid stepUpId');
  const body = signPayload(owner, AGENT_CARD_STEP_UP_PREFIX, {
    version: AGENT_CARD_VERSION,
    action: 'step-up',
    stepUpId: id,
    cardId: fields.cardId,
    amountMicroUsd: fields.amountMicroUsd,
    payee: fields.payee,
    origin: fields.origin,
    requestHash: fields.requestHash,
    decision,
    issuedAt: nowIso(opts),
    nonce: randomToken(),
  });
  return call(opts, 'POST', '/api/agent-cards/step-up/' + id + '/approve', body);
}

/** Fetch a step-up and co-sign exactly the fields the server stored for it. */
export async function decideStepUpById(owner: AgentCardSigner, stepUpId: string, decision: 'approve' | 'reject', opts: AgentCardClientOptions = {}): Promise<AgentCardHttpResult> {
  const got = await fetchStepUp(stepUpId, opts);
  if (got.status !== 200) return got;
  const b = got.body;
  return decideStepUp(owner, {
    stepUpId: String(b.stepUpId), cardId: String(b.cardId), amountMicroUsd: Number(b.amountMicroUsd),
    payee: String(b.payee), origin: String(b.origin), requestHash: String(b.requestHash),
  }, decision, opts);
}

/** Poll a step-up until it leaves "pending" or timeoutMs elapses. */
export async function awaitStepUpDecision(stepUpId: string, opts: AgentCardClientOptions & { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<AgentCardHttpResult> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60 * 1000);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    const r = await fetchStepUp(stepUpId, opts);
    if (r.status !== 200 || r.body.status !== 'pending' || Date.now() >= deadline) return r;
    await sleep(opts.intervalMs ?? 2000);
  }
}
