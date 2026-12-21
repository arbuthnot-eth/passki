/**
 * Client SDK for Passki Agent Recourse & Insured Loss-Limit Accounts (passki-agent-recourse/v1,
 * served by src/server/agent-recourse.ts).
 *
 *   configureLossLimits(owner, cardId, {...})   owner-signed rolling hourly / daily / per-merchant $ caps + velocity spike detector
 *   freezeLossLimits(owner, cardId, reason?)    owner-signed manual freeze
 *   unfreezeLossLimits(owner, cardId)           owner-signed unfreeze after a circuit-breaker trip
 *   fetchLossLimits(cardId)                     policy, frozen state, rolling window totals in $
 *   openDispute(claimant, {...})                claimant-signed dispute with ML-DSA-65 receipt evidence
 *   fetchDispute(disputeId)                     status, evidence hash, payout / clawback state
 *   listAgentDisputes(palias)                   disputes + loss-coverage accounting in $ for a palias
 *   resolveDispute(owner, disputeId, {...})     owner / arbiter signed resolution
 */
import { parseMlDsa65SerializedSignature } from '../../../src/sui-pq.js';
import { requireHttpApiBase } from './outbound-safe.js';
import { agentCardCanonicalJson, usdToMicroUsd, type AgentCardSigner } from './agent-card.js';

export const RECOURSE_VERSION = 'passki-agent-recourse/v1';
export const RECOURSE_LIMITS_PREFIX = 'Passki Agent Recourse Limits v1\n';
export const RECOURSE_DISPUTE_PREFIX = 'Passki Agent Recourse Dispute v1\n';
export const RECOURSE_RESOLVE_PREFIX = 'Passki Agent Recourse Resolve v1\n';
export const DISPUTE_REASON_CODES = ['refund_vault', 'merchant_overcharge', 'failed_delivery', 'unauthorized_spend'] as const;
export type DisputeReasonCode = (typeof DISPUTE_REASON_CODES)[number];

export interface RecourseClientOptions { api?: string; fetch?: typeof fetch; now?: () => Date }
export interface RecourseHttpResult { status: number; body: Record<string, unknown> }

function base(opts: RecourseClientOptions): string {
  let b = requireHttpApiBase(opts.api ?? 'https://passki.xyz');
  while (b.endsWith('/')) b = b.slice(0, -1); // linear trim (no regex backtracking)
  return b;
}

async function call(opts: RecourseClientOptions, method: 'GET' | 'POST', path: string, body?: unknown): Promise<RecourseHttpResult> {
  const f = opts.fetch ?? fetch;
  const res = await f(base(opts) + path, {
    method,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (text.length > 2 * 1024 * 1024) throw new Error('recourse response is too large');
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw new Error('recourse response is not JSON (HTTP ' + res.status + ')'); }
  return { status: res.status, body: (j && typeof j === 'object' ? j : {}) as Record<string, unknown> };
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

function toBase64(bytes: Uint8Array): string { let bin = ''; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); }

function signPayload(signer: AgentCardSigner, prefix: string, payload: Record<string, unknown>): Record<string, unknown> {
  const { signature } = signer.signPersonalMessage(prefix + agentCardCanonicalJson(payload));
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) throw new Error('signer did not return an ML-DSA-65 signature');
  return { ...payload, signatureAlgorithm: 'ML-DSA-65', publicKey: toBase64(parsed.publicKey), signature };
}

function cardId(v: string): string {
  if (!/^ac-[a-z0-9]{16}$/.test(v)) throw new Error('invalid cardId (expected ac-<16 lowercase alnum>)');
  return v;
}
export function isDisputeId(v: unknown): boolean { return typeof v === 'string' && /^rd-[a-z0-9]{16}$/.test(v); }
function disputeId(v: string): string {
  if (!isDisputeId(v)) throw new Error('invalid disputeId (expected rd-<16 lowercase alnum>)');
  return v;
}

const nowIso = (opts: RecourseClientOptions) => (opts.now?.() ?? new Date()).toISOString();
const usd = (v: string | number) => usdToMicroUsd(v);

// ── loss limits ──

export interface LossLimitsInput {
  ownerPalias: string;
  /** Rolling 1-hour $ cap (null clears). */
  hourlyCapUsd?: string | number | null;
  /** Rolling 24-hour $ cap (null clears). */
  dailyCapUsd?: string | number | null;
  /** Rolling 24-hour $ cap per merchant / payee (null clears). */
  perMerchantCapUsd?: string | number | null;
  velocityWindowSeconds?: number | null;
  velocityMaxCount?: number | null;
  velocityMaxUsd?: string | number | null;
}

const cap = (v: string | number | null | undefined) => (v === undefined ? undefined : v === null ? null : usd(v));

export function buildLossLimitsRequest(owner: AgentCardSigner, id: string, action: 'configure' | 'unfreeze' | 'freeze', input: Partial<LossLimitsInput> & { ownerPalias: string; reason?: string }, opts: RecourseClientOptions = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = { version: RECOURSE_VERSION, action, cardId: cardId(id), ownerPalias: input.ownerPalias };
  if (action === 'configure') {
    const fields: Record<string, unknown> = {
      hourlyCapMicroUsd: cap(input.hourlyCapUsd), dailyCapMicroUsd: cap(input.dailyCapUsd), perMerchantCapMicroUsd: cap(input.perMerchantCapUsd),
      velocityWindowSeconds: input.velocityWindowSeconds, velocityMaxCount: input.velocityMaxCount, velocityMaxMicroUsd: cap(input.velocityMaxUsd),
    };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) payload[k] = v;
  }
  if (action === 'freeze' && input.reason) payload.reason = input.reason;
  payload.issuedAt = nowIso(opts);
  payload.nonce = randomToken();
  return signPayload(owner, RECOURSE_LIMITS_PREFIX, payload);
}

export async function configureLossLimits(owner: AgentCardSigner, id: string, input: LossLimitsInput, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'POST', '/api/recourse/limits/' + cardId(id), buildLossLimitsRequest(owner, id, 'configure', input, opts));
}
export async function unfreezeLossLimits(owner: AgentCardSigner, id: string, ownerPalias: string, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'POST', '/api/recourse/limits/' + cardId(id), buildLossLimitsRequest(owner, id, 'unfreeze', { ownerPalias }, opts));
}
export async function freezeLossLimits(owner: AgentCardSigner, id: string, ownerPalias: string, reason?: string, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'POST', '/api/recourse/limits/' + cardId(id), buildLossLimitsRequest(owner, id, 'freeze', { ownerPalias, ...(reason ? { reason } : {}) }, opts));
}
export async function fetchLossLimits(id: string, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'GET', '/api/recourse/limits/' + cardId(id));
}

// ── disputes ──

export type DisputeEvidence =
  | { kind: 'receipt'; receipt: unknown }
  | { kind: 'anchored_batch'; batchId: string; receiptHash?: string };

export interface OpenDisputeInput {
  claimantPalias: string;
  agentPalias: string;
  ownerPalias?: string;
  cardId?: string;
  reasonCode: DisputeReasonCode;
  disputedAmountUsd: string | number;
  txDigest: string;
  evidence: DisputeEvidence;
  refundWindowSeconds?: number;
  disputeId?: string;
}

export function buildOpenDisputeRequest(claimant: AgentCardSigner, input: OpenDisputeInput, opts: RecourseClientOptions = {}): Record<string, unknown> {
  if (!(DISPUTE_REASON_CODES as readonly string[]).includes(input.reasonCode)) throw new Error('reasonCode must be one of ' + DISPUTE_REASON_CODES.join(', '));
  if (!input.evidence || (input.evidence.kind !== 'receipt' && input.evidence.kind !== 'anchored_batch')) throw new Error('evidence.kind must be "receipt" or "anchored_batch"');
  const payload: Record<string, unknown> = {
    version: RECOURSE_VERSION,
    action: 'open',
    ...(input.disputeId ? { disputeId: disputeId(input.disputeId) } : {}),
    claimantPalias: input.claimantPalias,
    agentPalias: input.agentPalias,
    ...(input.ownerPalias ? { ownerPalias: input.ownerPalias } : {}),
    ...(input.cardId ? { cardId: cardId(input.cardId) } : {}),
    reasonCode: input.reasonCode,
    disputedAmountMicroUsd: usd(input.disputedAmountUsd),
    txDigest: input.txDigest,
    evidence: input.evidence,
    ...(input.refundWindowSeconds !== undefined ? { refundWindowSeconds: input.refundWindowSeconds } : {}),
    issuedAt: nowIso(opts),
    nonce: randomToken(),
  };
  return signPayload(claimant, RECOURSE_DISPUTE_PREFIX, payload);
}

export async function openDispute(claimant: AgentCardSigner, input: OpenDisputeInput, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'POST', '/api/recourse/disputes', buildOpenDisputeRequest(claimant, input, opts));
}
export async function fetchDispute(id: string, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'GET', '/api/recourse/disputes/' + disputeId(id));
}
export async function listAgentDisputes(palias: string, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  const label = palias.trim().toLowerCase().replace(/^@/, '').replace(/\.passki\.eth$/, '');
  if (!/^[a-z0-9-]{3,63}$/.test(label)) throw new Error('invalid palias');
  return call(opts, 'GET', '/api/recourse/agent/' + label);
}

export interface ResolveDisputeInput {
  ownerPalias: string;
  decision: 'under_review' | 'refunded' | 'rejected';
  refundTxDigest?: string;
  rejectionReason?: string;
  note?: string;
}

export function buildResolveDisputeRequest(owner: AgentCardSigner, id: string, input: ResolveDisputeInput, opts: RecourseClientOptions = {}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    version: RECOURSE_VERSION, action: 'resolve', disputeId: disputeId(id), ownerPalias: input.ownerPalias, decision: input.decision,
    ...(input.refundTxDigest ? { refundTxDigest: input.refundTxDigest } : {}),
    ...(input.rejectionReason ? { rejectionReason: input.rejectionReason } : {}),
    ...(input.note ? { note: input.note } : {}),
    issuedAt: nowIso(opts), nonce: randomToken(),
  };
  return signPayload(owner, RECOURSE_RESOLVE_PREFIX, payload);
}

export async function resolveDispute(owner: AgentCardSigner, id: string, input: ResolveDisputeInput, opts: RecourseClientOptions = {}): Promise<RecourseHttpResult> {
  return call(opts, 'POST', '/api/recourse/disputes/' + disputeId(id) + '/resolve', buildResolveDisputeRequest(owner, id, input, opts));
}
