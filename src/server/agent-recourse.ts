/**
 * Passki agent recourse: loss limits and payment disputes (passki-agent-recourse/v1).
 *
 * Hard rolling loss-limit circuit breakers on ephemeral $-capped agent cards (see agent-card.ts):
 *   POST /api/recourse/limits/:cardId   owner ML-DSA-65 signed: action "configure" | "unfreeze" | "freeze"
 *   GET  /api/recourse/limits/:cardId   policy, frozen state, rolling window totals in $
 *
 * Payment disputes (a signed record; Passki holds no funds and pays nothing out):
 *   POST /api/recourse/disputes               claimant-signed dispute with ML-DSA-65 receipt evidence
 *   GET  /api/recourse/disputes/:id           dispute status, evidence hash, refund state
 *   GET  /api/recourse/agent/:name            disputes + $ totals for a palias
 *   POST /api/recourse/disputes/:id/resolve   owner-signed resolution (under_review | refunded | rejected)
 *
 * Amounts are integer microUsd (1_000_000 = $1.00). Storage reuses the existing PASSKI_X402_HUB Durable
 * Object binding (SQLite) on the "agent-cards" instance, so circuit-breaker checks run synchronously inside
 * the same DO call as the card budget reservation (atomic), with no new binding or migration.
 * Every signed request works once (nonce store) and expires after 5 minutes. A dispute needs an agent card: the card
 * owner decides it, and an owner can only dispute a payment the agent itself signed for on that card. "refunded" is
 * accepted only when Sui mainnet shows the merchant sending the USDC back to the agent or the owner.
 */

import {
  agentCardCanonicalJson,
  cardStatus,
  microUsdToUsdNumber,
  microUsdToUsdString,
  parseMicroUsd,
  sanitizeAgentCardId,
  sanitizeAgentCardNonce,
  sanitizeAgentCardPaliasLabel,
  sanitizeAgentCardPayee,
  type AgentCardRecord,
  type AgentCardStore,
} from './agent-card.js';
import { sanitizeAnchorBatchId, verifyReceiptEvidenceForRecourse, type AnchoredBatchRecord } from './receipt-batch-anchor.js';
import { SUIPAY_USDC } from '../suipay.js';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';
import type { SuiPayTxFacts } from './suipay-verify.js';
import {
  mlDsa65PublicKeyToSuiAddress,
  parseMlDsa65SerializedSignature,
  verifySuiPersonalMessageMlDsa65,
} from '../sui-pq.js';

export const RECOURSE_VERSION = 'passki-agent-recourse/v1';
export const RECOURSE_LIMITS_PREFIX = 'Passki Agent Recourse Limits v1\n';
export const RECOURSE_DISPUTE_PREFIX = 'Passki Agent Recourse Dispute v1\n';
export const RECOURSE_RESOLVE_PREFIX = 'Passki Agent Recourse Resolve v1\n';
export const RECOURSE_MAX_BODY_BYTES = 300 * 1024;
export const RECOURSE_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
/** Default dispute refund window: 7 days after the disputed payment. */
export const RECOURSE_DEFAULT_REFUND_WINDOW_SECONDS = 7 * 24 * 3600;
export const RECOURSE_MAX_REFUND_WINDOW_SECONDS = 90 * 24 * 3600;
export const RECOURSE_AGENT_LIST_LIMIT = 100;

export const DISPUTE_REASON_CODES = ['refund_vault', 'merchant_overcharge', 'failed_delivery', 'unauthorized_spend'] as const;
export type DisputeReasonCode = (typeof DISPUTE_REASON_CODES)[number];
export type DisputeStatus = 'open' | 'under_review' | 'refunded' | 'rejected';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

// ── loss-limit policy + rolling windows ─────────────────────────────────────

export interface LossLimitPolicy {
  cardId: string;
  hourlyCapMicroUsd: number | null;
  dailyCapMicroUsd: number | null;
  perMerchantCapMicroUsd: number | null;
  /** Window for the velocity-spike detector. */
  velocityWindowSeconds: number | null;
  velocityMaxCount: number | null;
  velocityMaxMicroUsd: number | null;
  frozen: boolean;
  freezeReason: string | null;
  freezeDetail: Record<string, unknown> | null;
  frozenAt: string | null;
  /** Spend exposure recorded before this time is ignored by the rolling windows (owner unfreeze resets). */
  resetAtMs: number | null;
  updatedAt: string;
}

export interface LossEvent {
  authorizationId: string;
  cardId: string;
  merchant: string;
  amountMicroUsd: number;
  /** Released when a pending step-up is rejected, expires, or the card is revoked. */
  counted: boolean;
  createdAtMs: number;
}

export interface LossLimitConfig {
  hourlyCapMicroUsd?: number | null;
  dailyCapMicroUsd?: number | null;
  perMerchantCapMicroUsd?: number | null;
  velocityWindowSeconds?: number | null;
  velocityMaxCount?: number | null;
  velocityMaxMicroUsd?: number | null;
}

export function emptyLossLimitPolicy(cardId: string, nowMs: number): LossLimitPolicy {
  return {
    cardId, hourlyCapMicroUsd: null, dailyCapMicroUsd: null, perMerchantCapMicroUsd: null,
    velocityWindowSeconds: null, velocityMaxCount: null, velocityMaxMicroUsd: null,
    frozen: false, freezeReason: null, freezeDetail: null, frozenAt: null, resetAtMs: null,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * One key per merchant, however the agent spells it: case, a trailing dot and address zero-padding do not matter.
 * The agent still chooses the payee it declares, so the hourly and daily caps are the hard limits.
 */
export function merchantKey(payee: string): string {
  const p = payee.toLowerCase().replace(/\.+$/, '');
  if (!/^0x[0-9a-f]{1,64}$/.test(p)) return p;
  const hex = p.slice(2).replace(/^0+/, '');
  return '0x' + hex.padStart(hex.length <= 40 ? 40 : 64, '0');
}

export interface WindowTotals {
  hourlyMicroUsd: number;
  dailyMicroUsd: number;
  merchantMicroUsd: number;
  velocityMicroUsd: number;
  velocityCount: number;
}

/** Rolling totals of counted exposure for a card, optionally including a candidate spend. */
export function windowTotals(
  policy: LossLimitPolicy, events: readonly LossEvent[], nowMs: number, merchant: string | null,
  candidate?: { merchant: string; amountMicroUsd: number },
): WindowTotals {
  const reset = policy.resetAtMs ?? -Infinity;
  const vWin = (policy.velocityWindowSeconds ?? 0) * 1000;
  const t: WindowTotals = { hourlyMicroUsd: 0, dailyMicroUsd: 0, merchantMicroUsd: 0, velocityMicroUsd: 0, velocityCount: 0 };
  const m = merchant === null ? (candidate ? merchantKey(candidate.merchant) : null) : merchantKey(merchant);
  for (const e of events) {
    if (!e.counted || e.cardId !== policy.cardId || e.createdAtMs < reset || e.createdAtMs > nowMs) continue;
    if (e.createdAtMs > nowMs - HOUR_MS) t.hourlyMicroUsd += e.amountMicroUsd;
    if (e.createdAtMs > nowMs - DAY_MS) {
      t.dailyMicroUsd += e.amountMicroUsd;
      if (m !== null && merchantKey(e.merchant) === m) t.merchantMicroUsd += e.amountMicroUsd;
    }
    if (vWin > 0 && e.createdAtMs > nowMs - vWin) { t.velocityMicroUsd += e.amountMicroUsd; t.velocityCount++; }
  }
  return candidate ? addSpend(policy, t, candidate.amountMicroUsd) : t;
}

/** Totals as they would be with one more spend to the same merchant. */
export function addSpend(policy: LossLimitPolicy, t: WindowTotals, amountMicroUsd: number): WindowTotals {
  const v = policy.velocityWindowSeconds != null;
  return {
    hourlyMicroUsd: t.hourlyMicroUsd + amountMicroUsd,
    dailyMicroUsd: t.dailyMicroUsd + amountMicroUsd,
    merchantMicroUsd: t.merchantMicroUsd + amountMicroUsd,
    velocityMicroUsd: t.velocityMicroUsd + (v ? amountMicroUsd : 0),
    velocityCount: t.velocityCount + (v ? 1 : 0),
  };
}

export type TripReason = 'hourly_cap_exceeded' | 'daily_cap_exceeded' | 'per_merchant_cap_exceeded' | 'velocity_spike';

/** Returns the first tripped limit for a candidate spend, or null. */
export function evaluateLossLimits(policy: LossLimitPolicy, t: WindowTotals, merchant: string): { reason: TripReason; detail: Record<string, unknown> } | null {
  const usd = microUsdToUsdString;
  const base = {
    merchant,
    hourlyTotalUsd: usd(t.hourlyMicroUsd), dailyTotalUsd: usd(t.dailyMicroUsd), merchantDailyTotalUsd: usd(t.merchantMicroUsd),
    velocityTotalUsd: usd(t.velocityMicroUsd), velocityCount: t.velocityCount,
    hourlyCapUsd: policy.hourlyCapMicroUsd == null ? null : usd(policy.hourlyCapMicroUsd),
    dailyCapUsd: policy.dailyCapMicroUsd == null ? null : usd(policy.dailyCapMicroUsd),
    perMerchantCapUsd: policy.perMerchantCapMicroUsd == null ? null : usd(policy.perMerchantCapMicroUsd),
  };
  if (policy.hourlyCapMicroUsd != null && t.hourlyMicroUsd > policy.hourlyCapMicroUsd) return { reason: 'hourly_cap_exceeded', detail: base };
  if (policy.dailyCapMicroUsd != null && t.dailyMicroUsd > policy.dailyCapMicroUsd) return { reason: 'daily_cap_exceeded', detail: base };
  if (policy.perMerchantCapMicroUsd != null && t.merchantMicroUsd > policy.perMerchantCapMicroUsd) return { reason: 'per_merchant_cap_exceeded', detail: base };
  if (policy.velocityWindowSeconds != null) {
    if (policy.velocityMaxCount != null && t.velocityCount > policy.velocityMaxCount) return { reason: 'velocity_spike', detail: { ...base, velocityWindowSeconds: policy.velocityWindowSeconds, velocityMaxCount: policy.velocityMaxCount } };
    if (policy.velocityMaxMicroUsd != null && t.velocityMicroUsd > policy.velocityMaxMicroUsd) return { reason: 'velocity_spike', detail: { ...base, velocityWindowSeconds: policy.velocityWindowSeconds, velocityMaxMicroUsd: usd(policy.velocityMaxMicroUsd) } };
  }
  return null;
}

function usdView(micro: number) {
  return { microUsd: micro, usd: microUsdToUsdNumber(micro), formatted: microUsdToUsdString(micro) };
}

export function lossLimitView(card: AgentCardRecord, policy: LossLimitPolicy | null, t: WindowTotals, merchants: MerchantTotal[], nowMs: number, origin: string) {
  const p = policy ?? emptyLossLimitPolicy(card.cardId, nowMs);
  const cs = cardStatus(card, nowMs);
  const status = cs === 'active' && p.frozen ? 'frozen_circuit_breaker' : cs;
  return {
    ok: true,
    version: RECOURSE_VERSION,
    cardId: card.cardId,
    status,
    cardStatus: cs,
    ownerPalias: card.ownerLabel + '.passki.eth',
    agentPalias: card.agentLabel + '.passki.eth',
    configured: !!policy,
    limits: {
      hourlyCap: p.hourlyCapMicroUsd == null ? null : usdView(p.hourlyCapMicroUsd),
      dailyCap: p.dailyCapMicroUsd == null ? null : usdView(p.dailyCapMicroUsd),
      perMerchantCap: p.perMerchantCapMicroUsd == null ? null : usdView(p.perMerchantCapMicroUsd),
      velocity: p.velocityWindowSeconds == null ? null : {
        windowSeconds: p.velocityWindowSeconds,
        maxCount: p.velocityMaxCount,
        maxUsd: p.velocityMaxMicroUsd == null ? null : usdView(p.velocityMaxMicroUsd),
      },
    },
    windows: {
      rollingHour: usdView(t.hourlyMicroUsd),
      rollingDay: usdView(t.dailyMicroUsd),
      velocity: { ...usdView(t.velocityMicroUsd), count: t.velocityCount },
      merchantsRollingDay: merchants.map((x) => ({ merchant: x.merchant, ...usdView(x.microUsd) })),
    },
    circuitBreaker: p.frozen ? { frozen: true, reason: p.freezeReason, ...(p.freezeDetail ?? {}), frozenAt: p.frozenAt } : { frozen: false },
    resetAt: p.resetAtMs == null ? null : new Date(p.resetAtMs).toISOString(),
    updatedAt: p.updatedAt,
    budgetUsd: microUsdToUsdNumber(card.budgetMicroUsd),
    spentUsd: microUsdToUsdNumber(card.spentMicroUsd),
    limitsUrl: origin + '/api/recourse/limits/' + card.cardId,
  };
}

export interface MerchantTotal { merchant: string; microUsd: number }

export function merchantTotals(p: LossLimitPolicy, events: readonly LossEvent[], nowMs: number): MerchantTotal[] {
  const reset = p.resetAtMs ?? -Infinity;
  const m = new Map<string, number>();
  for (const e of events) {
    if (!e.counted || e.cardId !== p.cardId || e.createdAtMs < reset || e.createdAtMs > nowMs || !(e.createdAtMs > nowMs - DAY_MS)) continue;
    const k = merchantKey(e.merchant);
    m.set(k, (m.get(k) ?? 0) + e.amountMicroUsd);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50).map(([merchant, microUsd]) => ({ merchant, microUsd }));
}

// ── disputes ────────────────────────────────────────────────────────────────

export interface DisputeRecord {
  disputeId: string;
  agentLabel: string;
  claimantLabel: string;
  ownerLabel: string;
  cardId: string | null;
  /** The approved card spend an owner's dispute is tied to; one spend backs at most one dispute. */
  authorizationId: string | null;
  reasonCode: DisputeReasonCode;
  disputedMicroUsd: number;
  txDigest: string;
  merchant: string | null;
  evidenceKind: 'receipt' | 'anchored_batch';
  evidenceHash: string;
  evidenceRef: string;
  evidenceSignerAddress: string;
  paymentAt: string | null;
  refundWindowEndsAt: string;
  status: DisputeStatus;
  refundTxDigest: string | null;
  rejectionReason: string | null;
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type RecourseOutcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string; reason: string };

export type DisputeInsertRefusal = 'dispute_id_exists' | 'payment_already_disputed' | 'spend_already_disputed';

/** An approved card spend backs a payment made from 5 minutes before the approval to 1 hour after it. */
export const SPEND_MATCH_BEFORE_MS = 5 * 60 * 1000;
export const SPEND_MATCH_AFTER_MS = HOUR_MS;

export interface RecourseStore {
  /** Policy plus rolling totals. Totals, never the events: a busy card has far too many to return. */
  getPolicy(cardId: string, nowMs: number): Promise<{ policy: LossLimitPolicy | null; totals: WindowTotals; merchants: MerchantTotal[] }>;
  configurePolicy(cardId: string, cfg: LossLimitConfig, nowMs: number): Promise<LossLimitPolicy>;
  setFrozen(cardId: string, frozen: boolean, reason: string | null, nowMs: number): Promise<LossLimitPolicy>;
  insertDispute(d: DisputeRecord): Promise<{ inserted: boolean; reason?: DisputeInsertRefusal }>;
  getDispute(id: string): Promise<DisputeRecord | null>;
  listDisputesByAgent(label: string, limit: number): Promise<DisputeRecord[]>;
  resolveDispute(id: string, input: { status: DisputeStatus; refundTxDigest: string | null; rejectionReason: string | null; note: string | null; nowMs: number }): Promise<RecourseOutcome<{ dispute: DisputeRecord; idempotent: boolean }>>;
}

export function createMemoryRecourseStore(shared?: { lossPolicies: Map<string, LossLimitPolicy>; lossEvents: LossEvent[] }): RecourseStore & {
  policies: Map<string, LossLimitPolicy>; events: LossEvent[]; disputes: Map<string, DisputeRecord>;
} {
  const policies = shared?.lossPolicies ?? new Map<string, LossLimitPolicy>();
  const events: LossEvent[] = shared?.lossEvents ?? [];
  const disputes = new Map<string, DisputeRecord>();
  const clone = <T>(x: T): T => structuredClone(x);
  return {
    policies, events, disputes,
    async getPolicy(cardId, nowMs) {
      const p = policies.get(cardId);
      const q = p ?? emptyLossLimitPolicy(cardId, nowMs);
      return { policy: p ? clone(p) : null, totals: windowTotals(q, events, nowMs, null), merchants: merchantTotals(q, events, nowMs) };
    },
    async configurePolicy(cardId, cfg, nowMs) {
      const p = policies.get(cardId) ?? emptyLossLimitPolicy(cardId, nowMs);
      for (const k of ['hourlyCapMicroUsd', 'dailyCapMicroUsd', 'perMerchantCapMicroUsd', 'velocityWindowSeconds', 'velocityMaxCount', 'velocityMaxMicroUsd'] as const) {
        if (cfg[k] !== undefined) p[k] = cfg[k] as number | null;
      }
      if (p.velocityWindowSeconds == null) { p.velocityMaxCount = null; p.velocityMaxMicroUsd = null; }
      p.updatedAt = new Date(nowMs).toISOString();
      policies.set(cardId, p);
      return clone(p);
    },
    async setFrozen(cardId, frozen, reason, nowMs) {
      const p = policies.get(cardId) ?? emptyLossLimitPolicy(cardId, nowMs);
      const iso = new Date(nowMs).toISOString();
      if (frozen) { p.frozen = true; p.freezeReason = reason ?? 'owner_freeze'; p.freezeDetail = null; p.frozenAt = iso; }
      else { p.frozen = false; p.freezeReason = null; p.freezeDetail = null; p.frozenAt = null; p.resetAtMs = nowMs; for (const e of events) if (e.cardId === cardId) e.counted = false; }
      p.updatedAt = iso;
      policies.set(cardId, p);
      return clone(p);
    },
    async insertDispute(d) {
      if (disputes.has(d.disputeId)) return { inserted: false, reason: 'dispute_id_exists' };
      if ([...disputes.values()].some((x) => x.agentLabel === d.agentLabel && x.txDigest === d.txDigest)) return { inserted: false, reason: 'payment_already_disputed' };
      if (d.authorizationId && [...disputes.values()].some((x) => x.authorizationId === d.authorizationId)) return { inserted: false, reason: 'spend_already_disputed' };
      disputes.set(d.disputeId, clone(d));
      return { inserted: true };
    },
    async getDispute(id) { const d = disputes.get(id); return d ? clone(d) : null; },
    async listDisputesByAgent(label, limit) {
      return [...disputes.values()].filter((d) => d.agentLabel === label).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit).map(clone);
    },
    async resolveDispute(id, i) {
      const d = disputes.get(id);
      if (!d) return { ok: false, status: 404, error: 'dispute not found', reason: 'not_found' };
      const r = applyResolution(d, i);
      if (r.ok && r.value.dispute.refundTxDigest && [...disputes.values()].some((x) => x.disputeId !== id && x.refundTxDigest === r.value.dispute.refundTxDigest)) return refundAlreadyUsed();
      if (r.ok) disputes.set(id, r.value.dispute);
      return r.ok ? { ok: true, value: { dispute: clone(r.value.dispute), idempotent: r.value.idempotent } } : r;
    },
  };
}

export function refundAlreadyUsed(): { ok: false; status: number; error: string; reason: string } {
  return { ok: false, status: 409, error: 'this refund transaction already settled another dispute', reason: 'refund_tx_already_used' };
}

/**
 * Check on-chain facts for a claimed refund. Returns null when Sui mainnet shows the merchant losing, and the agent
 * or owner gaining, at least the disputed USDC in a successful transaction after the payment; otherwise the reason.
 */
export function refundProblem(d: DisputeRecord, digest: string, tx: SuiPayTxFacts | null, beneficiaries: readonly string[]): string | null {
  if (digest === d.txDigest) return 'the disputed payment cannot be its own refund';
  if (!tx) return 'refund transaction was not found on Sui mainnet';
  if (tx.digest !== digest) return 'refund transaction digest mismatch';
  if (!tx.success) return 'refund transaction failed on chain';
  if (tx.timestampMs == null || !Number.isFinite(tx.timestampMs)) return 'refund transaction is not finalized yet';
  const paidMs = d.paymentAt ? Date.parse(d.paymentAt) : NaN;
  if (!Number.isFinite(paidMs) || tx.timestampMs < paidMs) return 'refund transaction is older than the disputed payment';
  if (!d.merchant || !SUI_ADDRESS_RE.test(d.merchant)) return 'the merchant has no Sui address to check a refund against';
  const usdc = normalizeStructTag(SUIPAY_USDC['sui:mainnet']);
  const net = (address: string) => tx.balanceChanges
    .filter((b) => { try { return !!b.owner && normalizeSuiAddress(b.owner) === address && normalizeStructTag(b.coinType) === usdc; } catch { return false; } })
    .reduce((sum, b) => sum + b.amount, 0n);
  const want = BigInt(d.disputedMicroUsd); // USDC has 6 decimals, so 1 microUsd is 1 base unit
  const merchant = normalizeSuiAddress(d.merchant);
  // With another USDC payer in the same transaction, the money reaching the agent need not be the merchant's.
  if (tx.balanceChanges.some((b) => b.amount < 0n && b.owner && normalizeSuiAddress(b.owner) !== merchant && net(normalizeSuiAddress(b.owner)) < 0n)) return 'refund transaction has more than one USDC payer';
  if (net(merchant) > -want) return 'refund transaction does not take the disputed USDC from the merchant';
  if (!beneficiaries.map((a) => normalizeSuiAddress(a)).some((a) => a !== merchant && net(a) >= want)) return 'refund transaction does not pay the disputed USDC to the agent or the owner';
  return null;
}

/** Pure resolution state machine shared by memory + SQLite stores. */
export function applyResolution(d: DisputeRecord, i: { status: DisputeStatus; refundTxDigest: string | null; rejectionReason: string | null; note: string | null; nowMs: number }): RecourseOutcome<{ dispute: DisputeRecord; idempotent: boolean }> {
  if (d.status === i.status && (d.status === 'refunded' || d.status === 'rejected' || d.status === 'under_review')) {
    if (d.status !== 'refunded' || d.refundTxDigest === i.refundTxDigest) return { ok: true, value: { dispute: { ...d }, idempotent: true } };
  }
  if (d.status === 'refunded' || d.status === 'rejected') return { ok: false, status: 409, error: 'dispute is already ' + d.status, reason: 'dispute_' + d.status };
  if (i.status === 'open') return { ok: false, status: 400, error: 'cannot move a dispute back to open', reason: 'invalid_transition' };
  const iso = new Date(i.nowMs).toISOString();
  const next: DisputeRecord = { ...d, status: i.status, updatedAt: iso };
  if (i.note != null) next.resolutionNote = i.note;
  if (i.status === 'refunded') { next.refundTxDigest = i.refundTxDigest; next.resolvedAt = iso; }
  if (i.status === 'rejected') { next.rejectionReason = i.rejectionReason; next.resolvedAt = iso; }
  return { ok: true, value: { dispute: next, idempotent: false } };
}

export function disputeView(d: DisputeRecord, origin: string) {
  return {
    disputeId: d.disputeId,
    version: RECOURSE_VERSION,
    status: d.status,
    agentPalias: d.agentLabel + '.passki.eth',
    claimantPalias: d.claimantLabel + '.passki.eth',
    ownerPalias: d.ownerLabel + '.passki.eth',
    cardId: d.cardId,
    reasonCode: d.reasonCode,
    disputedAmount: usdView(d.disputedMicroUsd),
    disputedAmountUsd: microUsdToUsdNumber(d.disputedMicroUsd),
    txDigest: d.txDigest,
    merchant: d.merchant,
    evidence: { kind: d.evidenceKind, hash: d.evidenceHash, ref: d.evidenceRef, signerAddress: d.evidenceSignerAddress, verified: true, standard: 'NIST FIPS 204', alg: 'ML-DSA-65' },
    paymentAt: d.paymentAt,
    refundWindowEndsAt: d.refundWindowEndsAt,
    payout: {
      state: d.status === 'refunded' ? 'refund_verified_on_chain' : d.status === 'rejected' ? 'no_payout' : 'pending',
      refundTxDigest: d.refundTxDigest,
      refundedUsd: d.status === 'refunded' ? microUsdToUsdNumber(d.disputedMicroUsd) : 0,
      rejectionReason: d.rejectionReason,
    },
    resolutionNote: d.resolutionNote,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    resolvedAt: d.resolvedAt,
    disputeUrl: origin + '/api/recourse/disputes/' + d.disputeId,
  };
}

export function disputeTotals(list: readonly DisputeRecord[]) {
  let disputed = 0, refunded = 0, rejected = 0, pending = 0;
  const counts = { open: 0, under_review: 0, refunded: 0, rejected: 0 };
  for (const d of list) {
    disputed += d.disputedMicroUsd;
    counts[d.status]++;
    if (d.status === 'refunded') refunded += d.disputedMicroUsd;
    else if (d.status === 'rejected') rejected += d.disputedMicroUsd;
    else pending += d.disputedMicroUsd;
  }
  return {
    disputed: usdView(disputed), refunded: usdView(refunded), rejected: usdView(rejected), pending: usdView(pending),
    disputedUsd: microUsdToUsdNumber(disputed), refundedUsd: microUsdToUsdNumber(refunded), counts,
  };
}

// ── helpers ─────────────────────────────────────────────────────────────────

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, 'cache-control': 'no-store' } });
}
export function recourseOptions(): Response { return new Response(null, { status: 204, headers: CORS }); }

function toBase64(bytes: Uint8Array): string { let bin = ''; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); }
function fromBase64(s: string): Uint8Array | null { try { return Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0)); } catch { return null; } }

async function sha256Hex(data: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

type SigCheck = { ok: true; signerAddress: string } | { ok: false; status: 400 | 401; error: string };
function verifyMlDsa65(prefix: string, payload: Record<string, unknown>, publicKey: unknown, signature: unknown): SigCheck {
  if (typeof signature !== 'string' || signature.length > 7100 || typeof publicKey !== 'string' || publicKey.length > 2700) {
    return { ok: false, status: 400, error: 'signature and publicKey must be base64 strings' };
  }
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) return { ok: false, status: 401, error: 'signature is not a Sui ML-DSA-65 (0x07) serialized signature' };
  const pk = fromBase64(publicKey);
  if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) return { ok: false, status: 401, error: 'publicKey does not match the key inside the signature' };
  if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) return { ok: false, status: 401, error: 'publicKey does not derive the signer address' };
  let msg: string;
  try { msg = prefix + agentCardCanonicalJson(payload); } catch { return { ok: false, status: 400, error: 'payload is not canonicalizable' }; }
  try { verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), signature, parsed.address); } catch { return { ok: false, status: 401, error: 'ML-DSA-65 signature is invalid' }; }
  return { ok: true, signerAddress: parsed.address };
}

function checkIssuedAt(issuedAt: unknown, nowMs: number): boolean {
  if (typeof issuedAt !== 'string' || issuedAt.length > 40) return false;
  const t = Date.parse(issuedAt);
  return Number.isFinite(t) && Math.abs(t - nowMs) <= RECOURSE_CLOCK_SKEW_MS;
}

function randomDisputeId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(32);
  let out = '';
  while (out.length < 16) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) { if (out.length < 16 && b < 252) out += alphabet.charAt(b % 36); }
  }
  return 'rd-' + out;
}

export function sanitizeDisputeId(input: unknown): string | null {
  if (typeof input !== 'string' || !/^rd-[a-z0-9]{16}$/.test(input)) return null;
  return 'rd-' + input.slice(3);
}

function decodeParam(raw: string): string | null { try { return decodeURIComponent(raw); } catch { return null; } }

async function readJsonBody(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
  const declared = req.headers.get('content-length');
  if (declared && /^\d{1,12}$/.test(declared) && Number(declared) > RECOURSE_MAX_BODY_BYTES) return { ok: false, res: json({ ok: false, error: 'body too large' }, 413) };
  let text: string;
  try { text = await req.text(); } catch { return { ok: false, res: json({ ok: false, error: 'body unreadable' }, 400) }; }
  if (new TextEncoder().encode(text).byteLength > RECOURSE_MAX_BODY_BYTES) return { ok: false, res: json({ ok: false, error: 'body too large' }, 413) };
  let body: unknown;
  try { body = JSON.parse(text); } catch { return { ok: false, res: json({ ok: false, error: 'body must be valid JSON' }, 400) }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, res: json({ ok: false, error: 'body must be a JSON object' }, 400) };
  return { ok: true, body: body as Record<string, unknown> };
}

export interface RecourseDeps {
  cards: Pick<AgentCardStore, 'getCard'> | null;
  store: RecourseStore | null;
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  getAnchoredBatch: (batchId: string) => Promise<AnchoredBatchRecord | null>;
  /** Undisputed spends to this payee of at least this amount, approved around paidAtMs: the agent signed, the card approved. */
  findApprovedSpend?: (cardId: string, payee: string, minMicroUsd: number, paidAtMs: number) => Promise<string[]>;
  /** Atomically consume a signed request's nonce; false when it was already used. Missing store = refuse (503). */
  consumeNonce?: (key: string, expiresAtMs: number) => Promise<boolean>;
  /** Sui mainnet transaction facts, or null when the digest does not exist. */
  fetchTxFacts?: (digest: string) => Promise<SuiPayTxFacts | null>;
  now?: () => Date;
  randomDisputeId?: () => string;
}

async function boundTo(deps: RecourseDeps, label: string, signer: string): Promise<{ ok: true } | { ok: false; res: Response }> {
  let reg: { claimed: boolean; pqAddress: string | null };
  try { reg = await deps.lookupPq(label); } catch { return { ok: false, res: json({ ok: false, error: 'PQ name registry unavailable' }, 503) }; }
  if (!reg.claimed || !reg.pqAddress) return { ok: false, res: json({ ok: false, error: label + '.passki.eth has no registered ML-DSA-65 key' }, 403) };
  if (reg.pqAddress.toLowerCase() !== signer.toLowerCase()) return { ok: false, res: json({ ok: false, error: 'signer is not the ML-DSA-65 key bound to ' + label + '.passki.eth' }, 403) };
  return { ok: true };
}

/** Each signed request works once. Call after every authorization check, right before the change it authorizes. */
async function useNonce(deps: RecourseDeps, signer: string, nonce: unknown, nowMs: number): Promise<Response | null> {
  if (!deps.consumeNonce) return json({ ok: false, error: 'nonce store unavailable' }, 503);
  let fresh: boolean;
  // Kept for twice the accepted clock skew, so a nonce outlives the signature it protects.
  try { fresh = await deps.consumeNonce('recourse:' + signer.toLowerCase() + ':' + String(nonce), nowMs + 2 * RECOURSE_CLOCK_SKEW_MS + 60_000); } catch { return json({ ok: false, error: 'nonce store unavailable' }, 503); }
  return fresh ? null : json({ ok: false, error: 'this signed request was already used; sign a new one', reason: 'nonce_replayed' }, 409);
}

// ── limits handlers ─────────────────────────────────────────────────────────

const LIMITS_KEYS = new Set(['version', 'action', 'cardId', 'ownerPalias', 'hourlyCapMicroUsd', 'dailyCapMicroUsd', 'perMerchantCapMicroUsd',
  'velocityWindowSeconds', 'velocityMaxCount', 'velocityMaxMicroUsd', 'reason', 'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

function optCap(v: unknown, errors: string[], name: string, allowZero = false): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = parseMicroUsd(v, { allowZero });
  if (n === null) { errors.push(name + ' must be a positive integer microUsd or null'); return undefined; }
  return n;
}
function optInt(v: unknown, errors: string[], name: string, min: number, max: number): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) { errors.push(name + ' must be an integer ' + min + '-' + max + ' or null'); return undefined; }
  return v;
}

export async function handleRecourseLimitsGet(req: Request, rawCardId: string, deps: RecourseDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawCardId);
  const cardId = decoded === null ? null : sanitizeAgentCardId(decoded);
  if (!cardId) return json({ ok: false, error: 'invalid cardId' }, 400);
  if (!deps.store || !deps.cards) return json({ ok: false, error: 'recourse storage unavailable' }, 503);
  const card = await deps.cards.getCard(cardId);
  if (!card) return json({ ok: false, error: 'agent card not found', cardId }, 404);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const { policy, totals, merchants } = await deps.store.getPolicy(cardId, nowMs);
  return json(lossLimitView(card, policy, totals, merchants, nowMs, origin), 200);
}

export async function handleRecourseLimitsPost(req: Request, rawCardId: string, deps: RecourseDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawCardId);
  const cardId = decoded === null ? null : sanitizeAgentCardId(decoded);
  if (!cardId) return json({ ok: false, error: 'invalid cardId' }, 400);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!LIMITS_KEYS.has(k)) errors.push('unknown field: ' + k.slice(0, 40));
  if (body.version !== RECOURSE_VERSION) errors.push('version must be "' + RECOURSE_VERSION + '"');
  const action = body.action;
  if (action !== 'configure' && action !== 'unfreeze' && action !== 'freeze') errors.push('action must be "configure", "unfreeze" or "freeze"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (body.cardId !== cardId) errors.push('cardId must match the URL');
  const ownerLabel = sanitizeAgentCardPaliasLabel(body.ownerPalias);
  if (!ownerLabel) errors.push('ownerPalias must be a .passki.eth palias');
  const cfg: LossLimitConfig = {
    hourlyCapMicroUsd: optCap(body.hourlyCapMicroUsd, errors, 'hourlyCapMicroUsd'),
    dailyCapMicroUsd: optCap(body.dailyCapMicroUsd, errors, 'dailyCapMicroUsd'),
    perMerchantCapMicroUsd: optCap(body.perMerchantCapMicroUsd, errors, 'perMerchantCapMicroUsd'),
    velocityWindowSeconds: optInt(body.velocityWindowSeconds, errors, 'velocityWindowSeconds', 1, 86_400),
    velocityMaxCount: optInt(body.velocityMaxCount, errors, 'velocityMaxCount', 1, 100_000),
    velocityMaxMicroUsd: optCap(body.velocityMaxMicroUsd, errors, 'velocityMaxMicroUsd'),
  };
  if (action === 'configure') {
    const anySet = Object.values(cfg).some((v) => v !== undefined);
    if (!anySet) errors.push('configure requires at least one limit field');
    if (typeof body.hourlyCapMicroUsd === 'number' && typeof body.dailyCapMicroUsd === 'number' && body.hourlyCapMicroUsd > body.dailyCapMicroUsd) errors.push('hourlyCapMicroUsd cannot exceed dailyCapMicroUsd');
  }
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > 200)) errors.push('reason must be a string up to 200 chars');
  if (!checkIssuedAt(body.issuedAt, nowMs)) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid loss-limit request', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(RECOURSE_LIMITS_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  if (!deps.store || !deps.cards) return json({ ok: false, error: 'recourse storage unavailable' }, 503);
  const card = await deps.cards.getCard(cardId);
  if (!card) return json({ ok: false, error: 'agent card not found', cardId }, 404);
  if (card.ownerLabel !== ownerLabel) return json({ ok: false, error: 'only the card owner can change loss limits or unfreeze this card' }, 403);
  const bound = await boundTo(deps, card.ownerLabel, sig.signerAddress);
  if (!bound.ok) return bound.res;
  const replayed = await useNonce(deps, sig.signerAddress, body.nonce, nowMs);
  if (replayed) return replayed;

  let policy: LossLimitPolicy;
  if (action === 'configure') policy = await deps.store.configurePolicy(cardId, cfg, nowMs);
  else if (action === 'unfreeze') policy = await deps.store.setFrozen(cardId, false, null, nowMs);
  else policy = await deps.store.setFrozen(cardId, true, typeof body.reason === 'string' && body.reason ? 'owner_freeze: ' + body.reason : 'owner_freeze', nowMs);
  const { totals, merchants } = await deps.store.getPolicy(cardId, nowMs);
  return json({ ...lossLimitView(card, policy, totals, merchants, nowMs, origin), action }, 200);
}

// ── dispute handlers ────────────────────────────────────────────────────────

const DISPUTE_KEYS = new Set(['version', 'action', 'disputeId', 'claimantPalias', 'agentPalias', 'cardId', 'reasonCode',
  'disputedAmountMicroUsd', 'txDigest', 'evidence', 'refundWindowSeconds', 'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

const TX_DIGEST_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SUI_ADDRESS_RE = /^0x[0-9a-fA-F]{64}$/;

export async function handleDisputeOpen(req: Request, deps: RecourseDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!DISPUTE_KEYS.has(k)) errors.push('unknown field: ' + k.slice(0, 40));
  if (body.version !== RECOURSE_VERSION) errors.push('version must be "' + RECOURSE_VERSION + '"');
  if (body.action !== 'open') errors.push('action must be "open"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  const disputeId = body.disputeId === undefined ? null : sanitizeDisputeId(body.disputeId);
  if (body.disputeId !== undefined && !disputeId) errors.push('disputeId must match rd-<16 lowercase alnum>');
  const claimant = sanitizeAgentCardPaliasLabel(body.claimantPalias);
  if (!claimant) errors.push('claimantPalias must be a .passki.eth palias');
  const agentLabel = sanitizeAgentCardPaliasLabel(body.agentPalias);
  if (!agentLabel) errors.push('agentPalias must be a .passki.eth palias');
  const cardId = sanitizeAgentCardId(body.cardId);
  if (!cardId) errors.push('cardId is required and must match ac-<16 lowercase alnum>; the card owner decides the dispute');
  const reasonCode = body.reasonCode as DisputeReasonCode;
  if (!(DISPUTE_REASON_CODES as readonly unknown[]).includes(body.reasonCode)) errors.push('reasonCode must be one of ' + DISPUTE_REASON_CODES.join(', '));
  const amount = parseMicroUsd(body.disputedAmountMicroUsd);
  if (amount === null) errors.push('disputedAmountMicroUsd must be a positive integer microUsd');
  const txDigest = typeof body.txDigest === 'string' && TX_DIGEST_RE.test(body.txDigest) ? body.txDigest : null;
  if (!txDigest) errors.push('txDigest must be a Sui transaction digest (base58) ');
  const windowSecs = body.refundWindowSeconds === undefined ? RECOURSE_DEFAULT_REFUND_WINDOW_SECONDS : body.refundWindowSeconds;
  if (typeof windowSecs !== 'number' || !Number.isSafeInteger(windowSecs) || windowSecs < 60 || windowSecs > RECOURSE_MAX_REFUND_WINDOW_SECONDS) errors.push('refundWindowSeconds must be an integer 60-' + RECOURSE_MAX_REFUND_WINDOW_SECONDS);
  if (!body.evidence || typeof body.evidence !== 'object' || Array.isArray(body.evidence)) errors.push('evidence is required');
  if (!checkIssuedAt(body.issuedAt, nowMs)) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid dispute', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(RECOURSE_DISPUTE_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  const bound = await boundTo(deps, claimant!, sig.signerAddress);
  if (!bound.ok) return bound.res;
  if (!deps.store || !deps.cards) return json({ ok: false, error: 'recourse storage unavailable' }, 503);

  const card = await deps.cards.getCard(cardId!);
  if (!card) return json({ ok: false, error: 'agent card not found', cardId }, 404);
  if (card.agentLabel !== agentLabel) return json({ ok: false, error: 'agentPalias is not the agent this card was issued to' }, 403);
  const ownerLabel = card.ownerLabel;
  if (claimant !== agentLabel && claimant !== ownerLabel) return json({ ok: false, error: 'only the agent or the card owner can open a dispute' }, 403);

  // Evidence: ML-DSA-65 signed receipt envelope, or anchored batch id + tx digest.
  const ev = body.evidence as Record<string, unknown>;
  let evidenceKind: 'receipt' | 'anchored_batch';
  let evidenceHash: string;
  let evidenceRef: string;
  let evidenceSigner: string;
  let paymentAt: string | null = null;
  let receiptAmountMicroUsd: number | null = null;
  let merchant: string | null = null;
  if (ev.kind === 'receipt') {
    const v = await verifyReceiptEvidenceForRecourse(ev.receipt);
    if (!v.ok) return json({ ok: false, error: 'receipt evidence failed ML-DSA-65 verification', details: v.errors }, 401);
    if (v.txDigest !== txDigest) return json({ ok: false, error: 'txDigest does not match the receipt evidence' }, 409);
    // Binding rules (fail closed):
    //  - the receipt's agentAddress must be the Sui ML-DSA-65 address of the key that signed it;
    //  - if the signer is the key registered (passki.pq) to the disputed agent palias, the receipt is bound;
    //  - otherwise (e.g. an app-scoped stealth key) the receipt must not claim any palias, because a palias claim
    //    signed by a key that is not bound to that palias could be forged under someone else's palias.
    if (!v.agentAddress || v.agentAddress !== v.signerAddress.toLowerCase()) {
      return json({ ok: false, error: 'receipt agentAddress does not match the ML-DSA-65 key that signed the receipt' }, 403);
    }
    const rp = v.palias ? sanitizeAgentCardPaliasLabel(v.palias) : null;
    if (v.palias && rp !== agentLabel) return json({ ok: false, error: 'receipt evidence belongs to a different agent palias' }, 403);
    const agentReg = await deps.lookupPq(agentLabel!).catch(() => null);
    const boundSigner = !!agentReg?.pqAddress && agentReg.pqAddress.toLowerCase() === v.signerAddress.toLowerCase();
    if (!boundSigner && v.palias) {
      return json({ ok: false, error: 'receipt claims ' + agentLabel + '.passki.eth but is signed by a key that is not bound to that palias', reason: 'unbound_palias_claim' }, 403);
    }
    // Anyone can sign a palias-free receipt with a fresh key, so only the agent itself may present one.
    if (!boundSigner && claimant !== agentLabel) {
      return json({ ok: false, error: 'only the agent can use a stealth receipt as evidence', reason: 'stealth_receipt_not_from_agent' }, 403);
    }
    evidenceKind = 'receipt';
    evidenceHash = v.receiptHash;
    evidenceRef = v.receiptHash;
    evidenceSigner = v.signerAddress;
    paymentAt = v.timestamp;
    receiptAmountMicroUsd = v.amountMicroUsd;
    merchant = v.recipient;
  } else if (ev.kind === 'anchored_batch') {
    const batchId = sanitizeAnchorBatchId(ev.batchId);
    if (!batchId) return json({ ok: false, error: 'evidence.batchId must be a valid anchored receipt batch id' }, 400);
    let batch: AnchoredBatchRecord | null;
    try { batch = await deps.getAnchoredBatch(batchId); } catch { return json({ ok: false, error: 'receipt anchor unavailable' }, 503); }
    if (!batch) return json({ ok: false, error: 'anchored receipt batch not found', batchId }, 404);
    if (batch.agentLabel !== agentLabel) return json({ ok: false, error: 'anchored batch belongs to a different agent palias' }, 403);
    const receipts = Array.isArray(batch.batch.receipts) ? (batch.batch.receipts as Array<Record<string, unknown>>) : [];
    const hit = receipts.find((e) => e && typeof e === 'object' && e.receipt && typeof e.receipt === 'object' && (e.receipt as Record<string, unknown>).txDigest === txDigest);
    if (!hit) return json({ ok: false, error: 'txDigest is not included in the anchored batch' }, 409);
    if (ev.receiptHash !== undefined && ev.receiptHash !== hit.receiptHash) return json({ ok: false, error: 'receiptHash does not match the anchored receipt for this txDigest' }, 409);
    const v = await verifyReceiptEvidenceForRecourse(hit);
    if (!v.ok) return json({ ok: false, error: 'anchored receipt failed ML-DSA-65 verification', details: v.errors }, 401);
    evidenceKind = 'anchored_batch';
    evidenceHash = batch.batchHash;
    evidenceRef = batchId;
    evidenceSigner = v.signerAddress;
    paymentAt = v.timestamp;
    receiptAmountMicroUsd = v.amountMicroUsd;
    merchant = v.recipient;
  } else {
    return json({ ok: false, error: 'evidence.kind must be "receipt" or "anchored_batch"' }, 400);
  }

  if (receiptAmountMicroUsd == null || !merchant || !SUI_ADDRESS_RE.test(merchant)) {
    return json({ ok: false, error: 'only USDC payments to a Sui address can be disputed, because other payments cannot be checked for amount and refund', reason: 'unsupported_payment' }, 400);
  }
  // Anyone can issue a card that names someone else's agent, and anchored receipts are public. An owner may therefore
  // only dispute a payment the agent itself signed for on this card.
  let spends: string[] = [];
  if (claimant !== agentLabel) {
    if (!deps.findApprovedSpend) return json({ ok: false, error: 'agent card storage unavailable' }, 503);
    const at = paymentAt ? Date.parse(paymentAt) : NaN;
    spends = Number.isFinite(at) ? await deps.findApprovedSpend(cardId!, merchant, receiptAmountMicroUsd, at) : [];
    if (!spends.length) {
      return json({ ok: false, error: 'no undisputed spend the agent signed on this card matches this payment', reason: 'payment_not_on_card' }, 403);
    }
  }
  if (amount! > receiptAmountMicroUsd) {
    return json({ ok: false, error: 'disputed amount exceeds the $ amount of the receipt evidence', receiptAmountUsd: microUsdToUsdNumber(receiptAmountMicroUsd) }, 409);
  }
  const paidMs = paymentAt ? Date.parse(paymentAt) : NaN;
  const windowEnd = (Number.isFinite(paidMs) ? paidMs : nowMs) + (windowSecs as number) * 1000;
  if (Number.isFinite(paidMs) && paidMs > nowMs + RECOURSE_CLOCK_SKEW_MS) return json({ ok: false, error: 'receipt evidence timestamp is in the future' }, 400);
  if (nowMs > windowEnd) {
    return json({ ok: false, error: 'refund window has expired', reason: 'refund_window_expired', refundWindowEndsAt: new Date(windowEnd).toISOString() }, 409);
  }

  const replayed = await useNonce(deps, sig.signerAddress, body.nonce, nowMs);
  if (replayed) return replayed;
  const id = disputeId ?? (deps.randomDisputeId ?? randomDisputeId)();
  const iso = new Date(nowMs).toISOString();
  const rec: DisputeRecord = {
    disputeId: id, agentLabel: agentLabel!, claimantLabel: claimant!, ownerLabel, cardId, authorizationId: spends[0] ?? null, reasonCode, disputedMicroUsd: amount!,
    txDigest: txDigest!, merchant: merchant ? sanitizeAgentCardPayee(merchant) : null, evidenceKind, evidenceHash, evidenceRef,
    evidenceSignerAddress: evidenceSigner!, paymentAt, refundWindowEndsAt: new Date(windowEnd).toISOString(),
    status: 'open', refundTxDigest: null, rejectionReason: null, resolutionNote: null, createdAt: iso, updatedAt: iso, resolvedAt: null,
  };
  const ins = await deps.store.insertDispute(rec);
  if (!ins.inserted) {
    return ins.reason === 'spend_already_disputed'
      ? json({ ok: false, error: 'the card spend behind this payment already has a dispute', reason: ins.reason }, 409)
      : ins.reason === 'payment_already_disputed'
      ? json({ ok: false, error: 'this payment already has a dispute', reason: ins.reason }, 409)
      : json({ ok: false, error: 'disputeId already exists', reason: 'dispute_id_exists', disputeId: id }, 409);
  }
  return json({ ok: true, ...disputeView(rec, origin) }, 201);
}

export async function handleDisputeGet(req: Request, rawId: string, deps: Pick<RecourseDeps, 'store'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawId);
  const id = decoded === null ? null : sanitizeDisputeId(decoded);
  if (!id) return json({ ok: false, error: 'invalid disputeId' }, 400);
  if (!deps.store) return json({ ok: false, error: 'recourse storage unavailable' }, 503);
  const d = await deps.store.getDispute(id);
  if (!d) return json({ ok: false, error: 'dispute not found', disputeId: id }, 404);
  return json({ ok: true, ...disputeView(d, origin) }, 200);
}

export async function handleDisputesByAgent(req: Request, rawName: string, deps: Pick<RecourseDeps, 'store'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawName);
  const label = decoded === null ? null : sanitizeAgentCardPaliasLabel(decoded);
  if (!label) return json({ ok: false, error: 'invalid palias' }, 400);
  if (!deps.store) return json({ ok: false, error: 'recourse storage unavailable' }, 503);
  const list = await deps.store.listDisputesByAgent(label, RECOURSE_AGENT_LIST_LIMIT);
  return json({ ok: true, agentPalias: label + '.passki.eth', count: list.length, totals: disputeTotals(list), disputes: list.map((d) => disputeView(d, origin)) }, 200);
}

const RESOLVE_KEYS = new Set(['version', 'action', 'disputeId', 'ownerPalias', 'decision', 'refundTxDigest', 'rejectionReason', 'note',
  'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

export async function handleDisputeResolve(req: Request, rawId: string, deps: RecourseDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawId);
  const id = decoded === null ? null : sanitizeDisputeId(decoded);
  if (!id) return json({ ok: false, error: 'invalid disputeId' }, 400);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!RESOLVE_KEYS.has(k)) errors.push('unknown field: ' + k.slice(0, 40));
  if (body.version !== RECOURSE_VERSION) errors.push('version must be "' + RECOURSE_VERSION + '"');
  if (body.action !== 'resolve') errors.push('action must be "resolve"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (body.disputeId !== id) errors.push('disputeId must match the URL');
  const ownerLabel = sanitizeAgentCardPaliasLabel(body.ownerPalias);
  if (!ownerLabel) errors.push('ownerPalias must be a .passki.eth palias');
  const decision = body.decision as DisputeStatus;
  if (decision !== 'under_review' && decision !== 'refunded' && decision !== 'rejected') errors.push('decision must be "under_review", "refunded" or "rejected"');
  const refundTx = body.refundTxDigest === undefined ? null : (typeof body.refundTxDigest === 'string' && TX_DIGEST_RE.test(body.refundTxDigest) ? body.refundTxDigest : undefined);
  if (refundTx === undefined) errors.push('refundTxDigest must be a Sui transaction digest');
  if (decision === 'refunded' && !refundTx) errors.push('refundTxDigest is required when decision is "refunded"');
  const rejection = body.rejectionReason === undefined ? null : (typeof body.rejectionReason === 'string' && body.rejectionReason.length > 0 && body.rejectionReason.length <= 500 ? body.rejectionReason : undefined);
  if (rejection === undefined) errors.push('rejectionReason must be a string of 1-500 chars');
  if (decision === 'rejected' && !rejection) errors.push('rejectionReason is required when decision is "rejected"');
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500)) errors.push('note must be a string up to 500 chars');
  if (!checkIssuedAt(body.issuedAt, nowMs)) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid dispute resolution', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(RECOURSE_RESOLVE_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  if (!deps.store) return json({ ok: false, error: 'recourse storage unavailable' }, 503);
  const d = await deps.store.getDispute(id);
  if (!d) return json({ ok: false, error: 'dispute not found', disputeId: id }, 404);
  if (d.ownerLabel !== ownerLabel) return json({ ok: false, error: 'only the card owner can resolve this dispute' }, 403);
  const bound = await boundTo(deps, d.ownerLabel, sig.signerAddress);
  if (!bound.ok) return bound.res;
  if (decision === 'refunded') {
    if (!deps.fetchTxFacts) return json({ ok: false, error: 'Sui transaction lookup unavailable' }, 503);
    let facts: SuiPayTxFacts | null;
    try { facts = await deps.fetchTxFacts(refundTx!); } catch { return json({ ok: false, error: 'Sui transaction lookup unavailable; try again' }, 503); }
    const problem = refundProblem(d, refundTx!, facts, [d.evidenceSignerAddress, sig.signerAddress]);
    if (problem) return json({ ok: false, error: problem, reason: 'refund_not_verified', disputeId: id }, 409);
  }
  const replayed = await useNonce(deps, sig.signerAddress, body.nonce, nowMs);
  if (replayed) return replayed;
  const r = await deps.store.resolveDispute(id, { status: decision, refundTxDigest: refundTx ?? null, rejectionReason: rejection ?? null, note: typeof body.note === 'string' ? body.note : null, nowMs });
  if (!r.ok) return json({ ok: false, error: r.error, reason: r.reason, disputeId: id }, r.status);
  const list = await deps.store.listDisputesByAgent(r.value.dispute.agentLabel, RECOURSE_AGENT_LIST_LIMIT);
  return json({ ok: true, idempotent: r.value.idempotent, ...disputeView(r.value.dispute, origin), totals: disputeTotals(list) }, 200);
}
