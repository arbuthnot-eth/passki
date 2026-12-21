/**
 * Passkey step-up co-signing + ephemeral $-capped agent cards (passki-agent-card/v1).
 *
 *   POST /api/agent-cards                              owner-signed mint of a time-boxed, $-capped, origin-scoped card
 *   GET  /api/agent-cards/:cardId                      public read-only card state ($ budget / spent / remaining)
 *   POST /api/agent-cards/:cardId/revoke               owner-signed instant revocation
 *   POST /api/agent-cards/:cardId/authorize            agent-signed spend check + atomic budget reservation
 *   GET  /api/agent-cards/step-up/:stepUpId            pending passkey step-up details (web popup / CLI polling)
 *   POST /api/agent-cards/step-up/:stepUpId/approve    owner ML-DSA-65 (passkey-derived) co-signature: approve | reject
 *
 * Every signature is a Sui ML-DSA-65 personal-message signature over a domain-separated canonical JSON payload,
 * and the signer must be the ML-DSA-65 key bound (passki.pq) to the relevant .passki.eth palias in the PQ name
 * registry. Every check fails closed. Amounts are integer microUsd (1_000_000 = $1.00), stored as decimal TEXT.
 *
 * Storage reuses the existing PASSKI_X402_HUB Durable Object binding (SQLite) on a dedicated "agent-cards"
 * instance, so no new Cloudflare binding or migration is needed. All state transitions run synchronously inside
 * one DO call, so budget reservations are atomic.
 */

import {
  mlDsa65PublicKeyToSuiAddress,
  parseMlDsa65SerializedSignature,
  verifySuiPersonalMessageMlDsa65,
} from '../sui-pq.js';
import {
  evaluateLossLimits,
  windowTotals,
  merchantKey,
  SPEND_MATCH_AFTER_MS,
  SPEND_MATCH_BEFORE_MS,
  type LossEvent,
  type LossLimitPolicy,
} from './agent-recourse.js';

export const AGENT_CARD_VERSION = 'passki-agent-card/v1';
export const AGENT_CARD_MINT_PREFIX = 'Passki Agent Card Mint v1\n';
export const AGENT_CARD_REVOKE_PREFIX = 'Passki Agent Card Revoke v1\n';
export const AGENT_CARD_AUTHORIZE_PREFIX = 'Passki Agent Card Authorize v1\n';
export const AGENT_CARD_STEP_UP_PREFIX = 'Passki Agent Card Step-Up v1\n';

export const AGENT_CARD_MAX_BODY_BYTES = 32 * 1024;
/** Maximum card lifetime (30 days). */
export const AGENT_CARD_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
/** Signed requests must carry an issuedAt within this window of server time. */
export const AGENT_CARD_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** How long a pending step-up waits for the owner's passkey co-signature. */
export const AGENT_CARD_STEP_UP_TTL_MS = 10 * 60 * 1000;
export const AGENT_CARD_MAX_ORIGINS = 16;
/** Hard ceiling on any single $ amount: $1,000,000.00. */
export const AGENT_CARD_MAX_MICRO_USD = 1_000_000_000_000;
/** Per-agent live card cap (spam guard). */
export const AGENT_CARD_MAX_PER_AGENT = 100;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

// ── canonical JSON ──────────────────────────────────────────────────────────

export function agentCardCanonicalJson(value: unknown): string {
  return JSON.stringify(canon(value, '$'));
}
function canon(v: unknown, path: string): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number at ' + path);
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => (x === undefined || typeof x === 'function' ? null : canon(x, path + '[' + i + ']')));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      const x = o[k];
      if (x === undefined || typeof x === 'function' || typeof x === 'symbol') continue;
      Object.defineProperty(out, k, { value: canon(x, path + '.' + k), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  if (v === undefined) return null;
  throw new Error('canonicalJson: unsupported ' + typeof v + ' at ' + path);
}

// ── sanitizers (constant-alphabet reconstruction) ───────────────────────────

const ID_BODY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const LABEL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-';
const PAYEE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:@-';
const ORIGIN_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789.-:[]';

function rebuild(raw: string, alphabet: string): string | null {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = alphabet.indexOf(raw.charAt(i));
    if (idx < 0) return null;
    out += alphabet.charAt(idx);
  }
  return out;
}

function isLowerAlnum(c: string): boolean {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z');
}

/** "<prefix>-<16 lowercase alnum>", rebuilt from a constant alphabet. */
function sanitizePrefixedId(input: unknown, prefix: 'ac-' | 'su-' | 'au-'): string | null {
  if (typeof input !== 'string' || input.length !== 19 || !input.startsWith(prefix)) return null;
  for (let i = 3; i < 19; i++) if (!isLowerAlnum(input.charAt(i))) return null;
  const body = rebuild(input.slice(3), ID_BODY_ALPHABET);
  return body && body.length === 16 ? prefix + body : null;
}
export const sanitizeAgentCardId = (input: unknown): string | null => sanitizePrefixedId(input, 'ac-');
export const sanitizeStepUpId = (input: unknown): string | null => sanitizePrefixedId(input, 'su-');
export const sanitizeAuthorizationId = (input: unknown): string | null => sanitizePrefixedId(input, 'au-');

/** Accepts a bare label or <label>.passki.eth (optional leading @); returns the lowercase label or null. */
export function sanitizeAgentCardPaliasLabel(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim().toLowerCase();
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  if (raw.length < 3 || raw.length > 63) return null;
  if (raw.startsWith('-') || raw.endsWith('-')) return null;
  const label = rebuild(raw, LABEL_ALPHABET);
  return label && label.length === raw.length ? label : null;
}

/** Payee: 1-128 chars of [A-Za-z0-9._:@-], rebuilt from a constant alphabet. */
export function sanitizeAgentCardPayee(input: unknown): string | null {
  if (typeof input !== 'string' || input.length < 1 || input.length > 128) return null;
  return rebuild(input, PAYEE_ALPHABET);
}

/** Nonce: 16-64 chars of [A-Za-z0-9_-]. */
export function sanitizeAgentCardNonce(input: unknown): string | null {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(input)) return null;
  return input;
}

/** 64 lowercase hex SHA-256 request hash. */
export function sanitizeAgentCardRequestHash(input: unknown): string | null {
  if (typeof input !== 'string' || !/^[0-9a-f]{64}$/.test(input)) return null;
  return input;
}

/** https origin (http only for localhost / 127.0.0.1), normalized to URL.origin. */
export function sanitizeAgentCardOrigin(input: unknown): string | null {
  if (typeof input !== 'string' || input.length < 8 || input.length > 255) return null;
  let u: URL;
  try { u = new URL(input); } catch { return null; }
  if (u.username || u.password) return null;
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  if (input !== u.origin) return null;
  const o = rebuild(u.origin.slice(u.protocol.length + 2), ORIGIN_ALPHABET);
  return o && o.length === u.origin.length - u.protocol.length - 2 ? u.protocol + '//' + o : null;
}

/** microUsd: a safe non-negative integer number. */
export function parseMicroUsd(input: unknown, opts: { allowZero?: boolean } = {}): number | null {
  if (typeof input !== 'number' || !Number.isSafeInteger(input)) return null;
  if (input < (opts.allowZero ? 0 : 1) || input > AGENT_CARD_MAX_MICRO_USD) return null;
  return input;
}

/** "1500" microUsd -> "$0.0015" style dollar string with at least 2 decimals, no float math. */
export function microUsdToUsdString(micro: number | bigint): string {
  const n = BigInt(micro);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = (abs / 1_000_000n).toString();
  let frac = (abs % 1_000_000n).toString().padStart(6, '0');
  while (frac.length > 2 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return (neg ? '-$' : '$') + whole + '.' + frac;
}
export function microUsdToUsdNumber(micro: number): number {
  return micro / 1_000_000;
}

// ── records ─────────────────────────────────────────────────────────────────

export type AgentCardStatus = 'active' | 'revoked' | 'expired' | 'frozen_circuit_breaker';
export type StepUpStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface AgentCardRecord {
  cardId: string;
  ownerLabel: string;
  agentLabel: string;
  maxPerTxMicroUsd: number;
  budgetMicroUsd: number;
  stepUpThresholdMicroUsd: number;
  spentMicroUsd: number;
  /** Reserved by pending step-ups (not yet charged). */
  heldMicroUsd: number;
  allowedOrigins: string[];
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
  mintJson: string;
}

export interface StepUpRecord {
  stepUpId: string;
  cardId: string;
  authorizationId: string;
  amountMicroUsd: number;
  payee: string;
  origin: string;
  requestHash: string;
  status: StepUpStatus;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface AuthorizationRecord {
  authorizationId: string;
  cardId: string;
  nonce: string;
  requestDigest: string;
  amountMicroUsd: number;
  status: 'approved' | 'step_up_pending';
  stepUpId: string | null;
  createdAt: string;
}

export type StoreOutcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string; reason: string; circuitBreaker?: Record<string, unknown> };

export interface AgentCardStore {
  getCard(cardId: string): Promise<AgentCardRecord | null>;
  /** True when the rolling loss-limit circuit breaker has frozen this card. */
  isFrozen?(cardId: string): Promise<boolean>;
  insertCard(record: AgentCardRecord): Promise<{ inserted: boolean }>;
  revokeCard(cardId: string, nowIso: string): Promise<StoreOutcome<AgentCardRecord>>;
  authorize(input: {
    cardId: string; agentLabel: string; nonce: string; requestDigest: string; amountMicroUsd: number;
    payee: string; origin: string; requestHash: string; nowMs: number; authorizationId: string; stepUpId: string;
  }): Promise<StoreOutcome<{ replay: boolean; authorization: AuthorizationRecord; stepUp: StepUpRecord | null; card: AgentCardRecord }>>;
  getStepUp(stepUpId: string, nowMs: number): Promise<{ stepUp: StepUpRecord; card: AgentCardRecord } | null>;
  decideStepUp(input: {
    stepUpId: string; decision: 'approve' | 'reject'; amountMicroUsd: number; payee: string; origin: string; requestHash: string; cardId: string; nowMs: number;
  }): Promise<StoreOutcome<{ stepUp: StepUpRecord; card: AgentCardRecord; idempotent: boolean }>>;
}

// ── pure state-machine helpers shared by memory + (mirrored by) SQLite store ──

export function cardStatus(card: AgentCardRecord, nowMs: number): AgentCardStatus {
  if (card.revokedAt) return 'revoked';
  if (!(Date.parse(card.expiresAt) > nowMs)) return 'expired';
  return 'active';
}

// ── in-memory store (tests / fallback) ──────────────────────────────────────

export function createMemoryAgentCardStore(): AgentCardStore & { lossPolicies: Map<string, LossLimitPolicy>; lossEvents: LossEvent[]; findApprovedSpend(cardId: string, payee: string, minMicroUsd: number, paidAtMs: number): Promise<string[]> } {
  const cards = new Map<string, AgentCardRecord>();
  const stepUps = new Map<string, StepUpRecord>();
  const auths = new Map<string, AuthorizationRecord>(); // key cardId + '\\n' + nonce
  // Rolling loss-limit circuit breakers (passki-agent-recourse/v1); shared with createMemoryRecourseStore.
  const lossPolicies = new Map<string, LossLimitPolicy>();
  const lossEvents: LossEvent[] = [];

  const expireStepUps = (card: AgentCardRecord, nowMs: number) => {
    for (const s of stepUps.values()) {
      if (s.cardId !== card.cardId || s.status !== 'pending') continue;
      if (!(Date.parse(s.expiresAt) > nowMs)) {
        s.status = 'expired';
        s.decidedAt = new Date(nowMs).toISOString();
        card.heldMicroUsd -= s.amountMicroUsd;
        releaseLossEvent(lossEvents, s.authorizationId);
      }
    }
  };
  const clone = <T>(x: T): T => structuredClone(x);

  return {
    async getCard(id) { const c = cards.get(id); return c ? clone(c) : null; },
    async isFrozen(id) { return !!lossPolicies.get(id)?.frozen; },
    async insertCard(record) {
      if (cards.has(record.cardId)) return { inserted: false };
      let live = 0;
      const now = Date.parse(record.createdAt);
      for (const c of cards.values()) if (c.agentLabel === record.agentLabel && cardStatus(c, now) === 'active') live++;
      if (live >= AGENT_CARD_MAX_PER_AGENT) return { inserted: false };
      cards.set(record.cardId, clone(record));
      return { inserted: true };
    },
    async revokeCard(cardId, nowIso) {
      const c = cards.get(cardId);
      if (!c) return { ok: false, status: 404, error: 'agent card not found', reason: 'not_found' };
      if (!c.revokedAt) {
        c.revokedAt = nowIso;
        for (const s of stepUps.values()) {
          if (s.cardId === cardId && s.status === 'pending') {
            s.status = 'rejected';
            s.decidedAt = nowIso;
            c.heldMicroUsd -= s.amountMicroUsd;
            releaseLossEvent(lossEvents, s.authorizationId);
          }
        }
      }
      return { ok: true, value: clone(c) };
    },
    async authorize(i) {
      const c = cards.get(i.cardId);
      if (!c) return { ok: false, status: 404, error: 'agent card not found', reason: 'not_found' };
      expireStepUps(c, i.nowMs);
      const key = i.cardId + '\n' + i.nonce;
      const prior = auths.get(key);
      if (prior) {
        if (prior.requestDigest !== i.requestDigest) return { ok: false, status: 409, error: 'nonce already used with a different request', reason: 'nonce_reuse' };
        const su = prior.stepUpId ? stepUps.get(prior.stepUpId) ?? null : null;
        return { ok: true, value: { replay: true, authorization: clone(prior), stepUp: su ? clone(su) : null, card: clone(c) } };
      }
      if (c.agentLabel !== i.agentLabel) return { ok: false, status: 403, error: 'agentPalias is not the agent this card was issued to', reason: 'agent_mismatch' };
      const st = cardStatus(c, i.nowMs);
      if (st !== 'active') return { ok: false, status: 403, error: 'agent card is ' + st, reason: 'card_' + st };
      if (!c.allowedOrigins.includes(i.origin)) return { ok: false, status: 403, error: 'origin is not allowed by this card', reason: 'origin_not_allowed' };
      if (i.amountMicroUsd > c.maxPerTxMicroUsd) return { ok: false, status: 403, error: 'amount exceeds the per-transaction cap', reason: 'per_tx_cap_exceeded' };
      if (c.spentMicroUsd + c.heldMicroUsd + i.amountMicroUsd > c.budgetMicroUsd) return { ok: false, status: 403, error: 'amount exceeds the remaining card budget', reason: 'budget_exceeded' };
      const frozen = checkLossLimits(lossPolicies, lossEvents, c.cardId, i.payee, i.amountMicroUsd, i.nowMs);
      if (frozen) return frozen;
      const nowIso = new Date(i.nowMs).toISOString();
      let stepUp: StepUpRecord | null = null;
      let auth: AuthorizationRecord;
      if (i.amountMicroUsd <= c.stepUpThresholdMicroUsd) {
        c.spentMicroUsd += i.amountMicroUsd;
        auth = { authorizationId: i.authorizationId, cardId: c.cardId, nonce: i.nonce, requestDigest: i.requestDigest, amountMicroUsd: i.amountMicroUsd, status: 'approved', stepUpId: null, createdAt: nowIso };
      } else {
        const ttlEnd = Math.min(i.nowMs + AGENT_CARD_STEP_UP_TTL_MS, Date.parse(c.expiresAt));
        c.heldMicroUsd += i.amountMicroUsd;
        stepUp = { stepUpId: i.stepUpId, cardId: c.cardId, authorizationId: i.authorizationId, amountMicroUsd: i.amountMicroUsd, payee: i.payee, origin: i.origin, requestHash: i.requestHash, status: 'pending', expiresAt: new Date(ttlEnd).toISOString(), createdAt: nowIso, decidedAt: null };
        stepUps.set(stepUp.stepUpId, stepUp);
        auth = { authorizationId: i.authorizationId, cardId: c.cardId, nonce: i.nonce, requestDigest: i.requestDigest, amountMicroUsd: i.amountMicroUsd, status: 'step_up_pending', stepUpId: stepUp.stepUpId, createdAt: nowIso };
      }
      auths.set(key, auth);
      lossEvents.push({ authorizationId: auth.authorizationId, cardId: c.cardId, merchant: i.payee, amountMicroUsd: i.amountMicroUsd, counted: true, createdAtMs: i.nowMs });
      return { ok: true, value: { replay: false, authorization: clone(auth), stepUp: stepUp ? clone(stepUp) : null, card: clone(c) } };
    },
    async getStepUp(id, nowMs) {
      const s = stepUps.get(id);
      if (!s) return null;
      const c = cards.get(s.cardId);
      if (!c) return null;
      expireStepUps(c, nowMs);
      return { stepUp: clone(s), card: clone(c) };
    },
    async decideStepUp(i) {
      const s = stepUps.get(i.stepUpId);
      if (!s) return { ok: false, status: 404, error: 'step-up request not found', reason: 'not_found' };
      const c = cards.get(s.cardId)!;
      expireStepUps(c, i.nowMs);
      if (s.cardId !== i.cardId || s.amountMicroUsd !== i.amountMicroUsd || s.payee !== i.payee || s.origin !== i.origin || s.requestHash !== i.requestHash) {
        return { ok: false, status: 409, error: 'signed step-up fields do not match the pending request', reason: 'step_up_mismatch' };
      }
      const want: StepUpStatus = i.decision === 'approve' ? 'approved' : 'rejected';
      if (s.status === want) return { ok: true, value: { stepUp: clone(s), card: clone(c), idempotent: true } };
      if (s.status !== 'pending') return { ok: false, status: 409, error: 'step-up request is already ' + s.status, reason: 'step_up_' + s.status };
      const nowIso = new Date(i.nowMs).toISOString();
      if (i.decision === 'approve') {
        const st = cardStatus(c, i.nowMs);
        if (st !== 'active') return { ok: false, status: 403, error: 'agent card is ' + st, reason: 'card_' + st };
        const pol = lossPolicies.get(c.cardId);
        if (pol?.frozen) return frozenOutcome(pol);

        c.heldMicroUsd -= s.amountMicroUsd;
        c.spentMicroUsd += s.amountMicroUsd;
        s.status = 'approved';
        // Counts from the approval, even when an unfreeze cleared the windows while it was pending.
        for (const e of lossEvents) if (e.authorizationId === s.authorizationId) { e.counted = true; e.createdAtMs = i.nowMs; }
      } else {
        c.heldMicroUsd -= s.amountMicroUsd;
        s.status = 'rejected';
        releaseLossEvent(lossEvents, s.authorizationId);
      }
      s.decidedAt = nowIso;
      return { ok: true, value: { stepUp: clone(s), card: clone(c), idempotent: false } };
    },
    lossPolicies,
    lossEvents,
    /** Approved spends to this payee of at least this amount around paidAtMs, latest first. The recourse store refuses reuse. */
    async findApprovedSpend(cardId, payee, minMicroUsd, paidAtMs) {
      return lossEvents.filter((e) => {
        if (e.cardId !== cardId || merchantKey(e.merchant) !== merchantKey(payee) || e.amountMicroUsd < minMicroUsd) return false;
        if (e.createdAtMs < paidAtMs - SPEND_MATCH_AFTER_MS || e.createdAtMs > paidAtMs + SPEND_MATCH_BEFORE_MS) return false;
        const a = [...auths.values()].find((x) => x.authorizationId === e.authorizationId);
        return a?.status === 'approved' || (!!a?.stepUpId && stepUps.get(a.stepUpId)?.status === 'approved');
      }).sort((x, y) => y.createdAtMs - x.createdAtMs).map((e) => e.authorizationId);
    },
  };
}

export type MemoryAgentCardStore = ReturnType<typeof createMemoryAgentCardStore>;

// ── rolling loss-limit circuit breaker helpers (shared logic with the SQLite store) ──

export function releaseLossEvent(events: LossEvent[], authorizationId: string): void {
  for (const e of events) if (e.authorizationId === authorizationId) e.counted = false;
}

export function frozenOutcome(p: LossLimitPolicy): { ok: false; status: 403; error: string; reason: string; circuitBreaker: Record<string, unknown> } {
  return {
    ok: false, status: 403, error: 'agent card is frozen by the loss-limit circuit breaker until the owner unfreezes it', reason: 'frozen_circuit_breaker',
    circuitBreaker: { status: 'frozen_circuit_breaker', reason: p.freezeReason, ...(p.freezeDetail ?? {}), frozenAt: p.frozenAt },
  };
}

/**
 * Evaluate rolling loss limits for a candidate spend. If a limit trips, the policy is frozen atomically
 * (status frozen_circuit_breaker) and the spend is denied. Returns null when the spend may proceed.
 */
export function checkLossLimits(
  policies: Map<string, LossLimitPolicy>, events: LossEvent[], cardId: string, merchant: string, amountMicroUsd: number, nowMs: number,
): ReturnType<typeof frozenOutcome> | null {
  const p = policies.get(cardId);
  if (!p) return null;
  if (p.frozen) return frozenOutcome(p);
  const t = windowTotals(p, events, nowMs, merchant, { merchant, amountMicroUsd });
  const trip = evaluateLossLimits(p, t, merchant);
  if (!trip) return null;
  const iso = new Date(nowMs).toISOString();
  p.frozen = true;
  p.freezeReason = trip.reason;
  p.freezeDetail = { ...trip.detail, attemptedUsd: microUsdToUsdString(amountMicroUsd) };
  p.frozenAt = iso;
  p.updatedAt = iso;
  return frozenOutcome(p);
}

// ── signature verification ──────────────────────────────────────────────────

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromBase64(s: string): Uint8Array | null {
  try { return Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0)); } catch { return null; }
}

type SigCheck = { ok: true; signerAddress: string } | { ok: false; status: 400 | 401; error: string };

export function verifyMlDsa65(prefix: string, payload: Record<string, unknown>, publicKey: unknown, signature: unknown): SigCheck {
  if (typeof signature !== 'string' || signature.length > 7100 || typeof publicKey !== 'string' || publicKey.length > 2700) {
    return { ok: false, status: 400, error: 'signature and publicKey must be base64 strings' };
  }
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) return { ok: false, status: 401, error: 'signature is not a Sui ML-DSA-65 (0x07) serialized signature' };
  const pk = fromBase64(publicKey);
  if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) {
    return { ok: false, status: 401, error: 'publicKey does not match the key inside the signature' };
  }
  if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) return { ok: false, status: 401, error: 'publicKey does not derive the signer address' };
  let msg: string;
  try { msg = prefix + agentCardCanonicalJson(payload); } catch { return { ok: false, status: 400, error: 'payload is not canonicalizable' }; }
  try {
    verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), signature, parsed.address);
  } catch {
    return { ok: false, status: 401, error: 'ML-DSA-65 signature is invalid' };
  }
  return { ok: true, signerAddress: parsed.address };
}

export function checkIssuedAt(issuedAt: unknown, nowMs: number): boolean {
  if (typeof issuedAt !== 'string' || issuedAt.length > 40) return false;
  const t = Date.parse(issuedAt);
  return Number.isFinite(t) && Math.abs(t - nowMs) <= AGENT_CARD_CLOCK_SKEW_MS;
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId(prefix: 'ac-' | 'su-' | 'au-'): string {
  const alphabet = ID_BODY_ALPHABET;
  const bytes = new Uint8Array(16);
  let out = '';
  while (out.length < 16) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (out.length >= 16) break;
      if (b < 252) out += alphabet.charAt(b % 36); // reject to avoid modulo bias
    }
  }
  return prefix + out;
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

export function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, 'cache-control': 'no-store', ...extra } });
}

export function agentCardOptions(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

async function readCappedBody(req: Request, cap: number): Promise<Uint8Array | null> {
  const declared = req.headers.get('content-length');
  if (declared && /^\d{1,12}$/.test(declared) && Number(declared) > cap) return null;
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

export async function readJsonBody(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
  const bytes = await readCappedBody(req, AGENT_CARD_MAX_BODY_BYTES);
  if (bytes === null) return { ok: false, res: json({ ok: false, error: 'body exceeds the ' + AGENT_CARD_MAX_BODY_BYTES / 1024 + ' KiB limit' }, 413) };
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return { ok: false, res: json({ ok: false, error: 'body must be valid JSON' }, 400) }; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, res: json({ ok: false, error: 'body must be a JSON object' }, 400) };
  return { ok: true, body: body as Record<string, unknown> };
}

function decodeParam(raw: string): string | null {
  try { return decodeURIComponent(raw); } catch { return null; }
}

export interface AgentCardDeps {
  store: AgentCardStore | null;
  /** Registered ML-DSA-65 address (passki.pq) for a label: { claimed, pqAddress }. */
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  now?: () => Date;
  /** Override id generation (tests). */
  randomId?: (prefix: 'ac-' | 'su-' | 'au-') => string;
}

export async function boundTo(deps: Pick<AgentCardDeps, 'lookupPq'>, label: string, signer: string): Promise<{ ok: true } | { ok: false; res: Response }> {
  let reg: { claimed: boolean; pqAddress: string | null };
  try { reg = await deps.lookupPq(label); } catch { return { ok: false, res: json({ ok: false, error: 'PQ name registry unavailable' }, 503) }; }
  if (!reg.claimed || !reg.pqAddress) return { ok: false, res: json({ ok: false, error: label + '.passki.eth has no registered ML-DSA-65 key' }, 403) };
  if (reg.pqAddress.toLowerCase() !== signer.toLowerCase()) return { ok: false, res: json({ ok: false, error: 'signer is not the ML-DSA-65 key bound to ' + label + '.passki.eth' }, 403) };
  return { ok: true };
}

function usdView(micro: number) {
  return { microUsd: micro, usd: microUsdToUsdNumber(micro), formatted: microUsdToUsdString(micro) };
}

export function agentCardPublicView(card: AgentCardRecord, nowMs: number, origin: string, frozen = false) {
  const remaining = Math.max(0, card.budgetMicroUsd - card.spentMicroUsd - card.heldMicroUsd);
  return {
    cardId: card.cardId,
    version: AGENT_CARD_VERSION,
    status: frozen && cardStatus(card, nowMs) === 'active' ? 'frozen_circuit_breaker' : cardStatus(card, nowMs),
    ownerPalias: card.ownerLabel + '.passki.eth',
    agentPalias: card.agentLabel + '.passki.eth',
    budgetUsd: microUsdToUsdNumber(card.budgetMicroUsd),
    spentUsd: microUsdToUsdNumber(card.spentMicroUsd),
    heldUsd: microUsdToUsdNumber(card.heldMicroUsd),
    remainingUsd: microUsdToUsdNumber(remaining),
    maxPerTxUsd: microUsdToUsdNumber(card.maxPerTxMicroUsd),
    stepUpThresholdUsd: microUsdToUsdNumber(card.stepUpThresholdMicroUsd),
    budget: usdView(card.budgetMicroUsd),
    spent: usdView(card.spentMicroUsd),
    held: usdView(card.heldMicroUsd),
    remaining: usdView(remaining),
    maxPerTx: usdView(card.maxPerTxMicroUsd),
    stepUpThreshold: usdView(card.stepUpThresholdMicroUsd),
    allowedOrigins: [...card.allowedOrigins],
    expiresAt: card.expiresAt,
    createdAt: card.createdAt,
    revokedAt: card.revokedAt,
    cardUrl: origin + '/api/agent-cards/' + card.cardId,
  };
}

function stepUpView(s: StepUpRecord, card: AgentCardRecord, origin: string, nowMs: number) {
  return {
    stepUpId: s.stepUpId,
    cardId: s.cardId,
    authorizationId: s.authorizationId,
    status: s.status,
    ownerPalias: card.ownerLabel + '.passki.eth',
    agentPalias: card.agentLabel + '.passki.eth',
    amountMicroUsd: s.amountMicroUsd,
    amountUsd: microUsdToUsdNumber(s.amountMicroUsd),
    amountUsdFormatted: microUsdToUsdString(s.amountMicroUsd),
    payee: s.payee,
    origin: s.origin,
    requestHash: s.requestHash,
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
    decidedAt: s.decidedAt,
    cardStatus: cardStatus(card, nowMs),
    signingPayload: stepUpSigningPayload(s, 'approve'),
    stepUpUrl: origin + '/api/agent-cards/step-up/' + s.stepUpId,
  };
}

/** The exact payload the owner co-signs (decision filled in by the approver). */
export function stepUpSigningPayload(s: StepUpRecord, decision: 'approve' | 'reject') {
  return {
    version: AGENT_CARD_VERSION,
    action: 'step-up',
    stepUpId: s.stepUpId,
    cardId: s.cardId,
    amountMicroUsd: s.amountMicroUsd,
    payee: s.payee,
    origin: s.origin,
    requestHash: s.requestHash,
    decision,
  };
}

// ── handlers ────────────────────────────────────────────────────────────────

const MINT_KEYS = new Set(['version', 'action', 'cardId', 'ownerPalias', 'agentPalias', 'maxPerTxMicroUsd', 'budgetMicroUsd',
  'stepUpThresholdMicroUsd', 'allowedOrigins', 'expiresAt', 'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

export async function handleAgentCardMint(req: Request, deps: AgentCardDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const now = deps.now?.() ?? new Date();
  const nowMs = now.getTime();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!MINT_KEYS.has(k)) errors.push('unknown field');
  if (body.version !== AGENT_CARD_VERSION) errors.push('version must be "passki-agent-card/v1"');
  if (body.action !== 'mint') errors.push('action must be "mint"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  const cardId = body.cardId === undefined ? null : sanitizeAgentCardId(body.cardId);
  if (body.cardId !== undefined && !cardId) errors.push('cardId must match ac-<16 lowercase alnum>');
  const ownerLabel = sanitizeAgentCardPaliasLabel(body.ownerPalias);
  if (!ownerLabel) errors.push('ownerPalias must be a .passki.eth palias');
  const agentLabel = sanitizeAgentCardPaliasLabel(body.agentPalias);
  if (!agentLabel) errors.push('agentPalias must be a .passki.eth palias');
  const budget = parseMicroUsd(body.budgetMicroUsd);
  if (budget === null) errors.push('budgetMicroUsd must be a positive integer microUsd');
  const maxPerTx = parseMicroUsd(body.maxPerTxMicroUsd);
  if (maxPerTx === null) errors.push('maxPerTxMicroUsd must be a positive integer microUsd');
  const threshold = parseMicroUsd(body.stepUpThresholdMicroUsd, { allowZero: true });
  if (threshold === null) errors.push('stepUpThresholdMicroUsd must be a non-negative integer microUsd');
  if (budget !== null && maxPerTx !== null && maxPerTx > budget) errors.push('maxPerTxMicroUsd cannot exceed budgetMicroUsd');
  const origins: string[] = [];
  if (!Array.isArray(body.allowedOrigins) || body.allowedOrigins.length === 0 || body.allowedOrigins.length > AGENT_CARD_MAX_ORIGINS) {
    errors.push('allowedOrigins must be an array of 1-' + AGENT_CARD_MAX_ORIGINS + ' origins');
  } else {
    for (const o of body.allowedOrigins) {
      const s = sanitizeAgentCardOrigin(o);
      if (!s) { errors.push('allowedOrigins entries must be https origins (e.g. https://api.example.com)'); break; }
      if (!origins.includes(s)) origins.push(s);
    }
  }
  const expiresMs = typeof body.expiresAt === 'string' && body.expiresAt.length <= 40 ? Date.parse(body.expiresAt) : NaN;
  if (!Number.isFinite(expiresMs)) errors.push('expiresAt must be an ISO 8601 string');
  else if (!(expiresMs > nowMs)) errors.push('expiresAt must be in the future');
  else if (expiresMs - nowMs > AGENT_CARD_MAX_LIFETIME_MS) errors.push('expiresAt must be within 30 days');
  if (!checkIssuedAt(body.issuedAt, nowMs)) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid agent card', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(AGENT_CARD_MINT_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  const bound = await boundTo(deps, ownerLabel!, sig.signerAddress);
  if (!bound.ok) return bound.res;
  if (!deps.store) return json({ ok: false, error: 'agent card storage unavailable' }, 503);

  const id = cardId ?? (deps.randomId ?? randomId)('ac-');
  const record: AgentCardRecord = {
    cardId: id, ownerLabel: ownerLabel!, agentLabel: agentLabel!, maxPerTxMicroUsd: maxPerTx!, budgetMicroUsd: budget!,
    stepUpThresholdMicroUsd: threshold!, spentMicroUsd: 0, heldMicroUsd: 0, allowedOrigins: origins,
    expiresAt: new Date(expiresMs).toISOString(), createdAt: now.toISOString(), revokedAt: null, mintJson: JSON.stringify(body),
  };
  const ins = await deps.store.insertCard(record);
  if (!ins.inserted) return json({ ok: false, error: 'cardId already exists (or the agent has too many live cards)', cardId: id }, 409);
  return json({ ok: true, ...agentCardPublicView(record, nowMs, origin) }, 201);
}

export async function handleAgentCardGet(req: Request, rawCardId: string, deps: Pick<AgentCardDeps, 'store' | 'now'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawCardId);
  const cardId = decoded === null ? null : sanitizeAgentCardId(decoded);
  if (!cardId) return json({ ok: false, error: 'invalid cardId' }, 400);
  if (!deps.store) return json({ ok: false, error: 'agent card storage unavailable' }, 503);
  const card = await deps.store.getCard(cardId);
  if (!card) return json({ ok: false, error: 'agent card not found', cardId }, 404);
  return json({ ok: true, ...agentCardPublicView(card, (deps.now?.() ?? new Date()).getTime(), origin, deps.store.isFrozen ? await deps.store.isFrozen(cardId) : false) }, 200);
}

const REVOKE_KEYS = new Set(['version', 'action', 'cardId', 'ownerPalias', 'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

export async function handleAgentCardRevoke(req: Request, rawCardId: string, deps: AgentCardDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawCardId);
  const cardId = decoded === null ? null : sanitizeAgentCardId(decoded);
  if (!cardId) return json({ ok: false, error: 'invalid cardId' }, 400);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const now = deps.now?.() ?? new Date();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!REVOKE_KEYS.has(k)) errors.push('unknown field');
  if (body.version !== AGENT_CARD_VERSION) errors.push('version must be "passki-agent-card/v1"');
  if (body.action !== 'revoke') errors.push('action must be "revoke"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (body.cardId !== cardId) errors.push('cardId must match the URL');
  const ownerLabel = sanitizeAgentCardPaliasLabel(body.ownerPalias);
  if (!ownerLabel) errors.push('ownerPalias must be a .passki.eth palias');
  if (!checkIssuedAt(body.issuedAt, now.getTime())) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid revoke request', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(AGENT_CARD_REVOKE_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  if (!deps.store) return json({ ok: false, error: 'agent card storage unavailable' }, 503);
  const card = await deps.store.getCard(cardId);
  if (!card) return json({ ok: false, error: 'agent card not found', cardId }, 404);
  if (card.ownerLabel !== ownerLabel) return json({ ok: false, error: 'only the card owner can revoke this card' }, 403);
  const bound = await boundTo(deps, card.ownerLabel, sig.signerAddress);
  if (!bound.ok) return bound.res;
  const r = await deps.store.revokeCard(cardId, now.toISOString());
  if (!r.ok) return json({ ok: false, error: r.error, reason: r.reason }, r.status);
  return json({ ok: true, ...agentCardPublicView(r.value, now.getTime(), origin) }, 200);
}

const AUTH_KEYS = new Set(['version', 'action', 'cardId', 'agentPalias', 'amountMicroUsd', 'payee', 'origin', 'requestHash', 'nonce',
  'issuedAt', 'signatureAlgorithm', 'publicKey', 'signature']);

export async function handleAgentCardAuthorize(req: Request, rawCardId: string, deps: AgentCardDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawCardId);
  const cardId = decoded === null ? null : sanitizeAgentCardId(decoded);
  if (!cardId) return json({ ok: false, error: 'invalid cardId' }, 400);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const now = deps.now?.() ?? new Date();
  const nowMs = now.getTime();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!AUTH_KEYS.has(k)) errors.push('unknown field');
  if (body.version !== AGENT_CARD_VERSION) errors.push('version must be "passki-agent-card/v1"');
  if (body.action !== 'authorize') errors.push('action must be "authorize"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (body.cardId !== cardId) errors.push('cardId must match the URL');
  const agentLabel = sanitizeAgentCardPaliasLabel(body.agentPalias);
  if (!agentLabel) errors.push('agentPalias must be a .passki.eth palias');
  const amount = parseMicroUsd(body.amountMicroUsd);
  if (amount === null) errors.push('amountMicroUsd must be a positive integer microUsd');
  const payee = sanitizeAgentCardPayee(body.payee);
  if (!payee) errors.push('payee must be 1-128 chars of [A-Za-z0-9._:@-]');
  const reqOrigin = sanitizeAgentCardOrigin(body.origin);
  if (!reqOrigin) errors.push('origin must be an https origin');
  const requestHash = sanitizeAgentCardRequestHash(body.requestHash);
  if (!requestHash) errors.push('requestHash must be 64 lowercase hex characters');
  const nonce = sanitizeAgentCardNonce(body.nonce);
  if (!nonce) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (!checkIssuedAt(body.issuedAt, nowMs)) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (errors.length) return json({ ok: false, decision: 'denied', error: 'invalid authorization request', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(AGENT_CARD_AUTHORIZE_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, decision: 'denied', error: sig.error }, sig.status);
  const bound = await boundTo(deps, agentLabel!, sig.signerAddress);
  if (!bound.ok) return bound.res;
  if (!deps.store) return json({ ok: false, decision: 'denied', error: 'agent card storage unavailable' }, 503);

  const digest = await sha256Hex(agentCardCanonicalJson(payload));
  const r = await deps.store.authorize({
    cardId, agentLabel: agentLabel!, nonce: nonce!, requestDigest: digest, amountMicroUsd: amount!, payee: payee!, origin: reqOrigin!,
    requestHash: requestHash!, nowMs, authorizationId: (deps.randomId ?? randomId)('au-'), stepUpId: (deps.randomId ?? randomId)('su-'),
  });
  if (!r.ok) return json({ ok: false, decision: 'denied', cardId, error: r.error, reason: r.reason, ...(r.circuitBreaker ? { status: 'frozen_circuit_breaker', circuitBreaker: r.circuitBreaker } : {}) }, r.status);
  const { authorization, stepUp, card, replay } = r.value;
  const view = agentCardPublicView(card, nowMs, origin, deps.store.isFrozen ? await deps.store.isFrozen(cardId) : false);
  if (authorization.status === 'approved') {
    return json({ ok: true, decision: 'approved', cardId, authorizationId: authorization.authorizationId, amountUsd: microUsdToUsdNumber(authorization.amountMicroUsd), remainingUsd: view.remainingUsd, replay }, 200);
  }
  const su = stepUp!;
  if (su.status === 'approved') {
    return json({ ok: true, decision: 'approved', cardId, authorizationId: authorization.authorizationId, stepUpId: su.stepUpId, amountUsd: microUsdToUsdNumber(su.amountMicroUsd), remainingUsd: view.remainingUsd, replay: true }, 200);
  }
  if (su.status !== 'pending') {
    return json({ ok: false, decision: 'denied', cardId, stepUpId: su.stepUpId, error: 'step-up request is ' + su.status, reason: 'step_up_' + su.status, replay: true }, 403);
  }
  return json({
    ok: true, decision: 'step_up_required', cardId, authorizationId: authorization.authorizationId, stepUpId: su.stepUpId,
    approveUrl: origin + '/api/agent-cards/step-up/' + su.stepUpId, expiresAt: su.expiresAt,
    amountMicroUsd: su.amountMicroUsd, amountUsd: microUsdToUsdNumber(su.amountMicroUsd), amountUsdFormatted: microUsdToUsdString(su.amountMicroUsd),
    payee: su.payee, origin: su.origin, requestHash: su.requestHash, remainingUsd: view.remainingUsd, replay,
  }, 202);
}

export async function handleStepUpGet(req: Request, rawStepUpId: string, deps: Pick<AgentCardDeps, 'store' | 'now'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawStepUpId);
  const stepUpId = decoded === null ? null : sanitizeStepUpId(decoded);
  if (!stepUpId) return json({ ok: false, error: 'invalid stepUpId' }, 400);
  if (!deps.store) return json({ ok: false, error: 'agent card storage unavailable' }, 503);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const r = await deps.store.getStepUp(stepUpId, nowMs);
  if (!r) return json({ ok: false, error: 'step-up request not found', stepUpId }, 404);
  return json({ ok: true, ...stepUpView(r.stepUp, r.card, origin, nowMs) }, 200);
}

const STEP_UP_KEYS = new Set(['version', 'action', 'stepUpId', 'cardId', 'amountMicroUsd', 'payee', 'origin', 'requestHash', 'decision',
  'issuedAt', 'nonce', 'signatureAlgorithm', 'publicKey', 'signature']);

export async function handleStepUpApprove(req: Request, rawStepUpId: string, deps: AgentCardDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const decoded = decodeParam(rawStepUpId);
  const stepUpId = decoded === null ? null : sanitizeStepUpId(decoded);
  if (!stepUpId) return json({ ok: false, error: 'invalid stepUpId' }, 400);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const body = b.body;
  const now = deps.now?.() ?? new Date();
  const errors: string[] = [];
  for (const k of Object.keys(body)) if (!STEP_UP_KEYS.has(k)) errors.push('unknown field');
  if (body.version !== AGENT_CARD_VERSION) errors.push('version must be "passki-agent-card/v1"');
  if (body.action !== 'step-up') errors.push('action must be "step-up"');
  if (body.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (body.stepUpId !== stepUpId) errors.push('stepUpId must match the URL');
  if (body.decision !== 'approve' && body.decision !== 'reject') errors.push('decision must be "approve" or "reject"');
  const cardId = sanitizeAgentCardId(body.cardId);
  if (!cardId) errors.push('cardId must match ac-<16 lowercase alnum>');
  const amount = parseMicroUsd(body.amountMicroUsd);
  if (amount === null) errors.push('amountMicroUsd must be a positive integer microUsd');
  const payee = sanitizeAgentCardPayee(body.payee);
  if (!payee) errors.push('payee is invalid');
  const reqOrigin = sanitizeAgentCardOrigin(body.origin);
  if (!reqOrigin) errors.push('origin must be an https origin');
  const requestHash = sanitizeAgentCardRequestHash(body.requestHash);
  if (!requestHash) errors.push('requestHash must be 64 lowercase hex characters');
  if (!checkIssuedAt(body.issuedAt, now.getTime())) errors.push('issuedAt must be an ISO 8601 time within 5 minutes of server time');
  if (!sanitizeAgentCardNonce(body.nonce)) errors.push('nonce must be 16-64 chars of [A-Za-z0-9_-]');
  if (errors.length) return json({ ok: false, error: 'invalid step-up decision', details: errors }, 400);

  const { signature: _s, publicKey: _p, signatureAlgorithm: _a, ...payload } = body;
  const sig = verifyMlDsa65(AGENT_CARD_STEP_UP_PREFIX, payload, body.publicKey, body.signature);
  if (!sig.ok) return json({ ok: false, error: sig.error }, sig.status);
  if (!deps.store) return json({ ok: false, error: 'agent card storage unavailable' }, 503);
  const found = await deps.store.getStepUp(stepUpId, now.getTime());
  if (!found) return json({ ok: false, error: 'step-up request not found', stepUpId }, 404);
  const bound = await boundTo(deps, found.card.ownerLabel, sig.signerAddress);
  if (!bound.ok) return bound.res;
  const r = await deps.store.decideStepUp({
    stepUpId, decision: body.decision as 'approve' | 'reject', cardId: cardId!, amountMicroUsd: amount!, payee: payee!, origin: reqOrigin!, requestHash: requestHash!, nowMs: now.getTime(),
  });
  if (!r.ok) return json({ ok: false, error: r.error, reason: r.reason, stepUpId }, r.status);
  const view = agentCardPublicView(r.value.card, now.getTime(), origin, deps.store.isFrozen ? await deps.store.isFrozen(r.value.card.cardId) : false);
  return json({ ok: true, decision: r.value.stepUp.status, idempotent: r.value.idempotent, ...stepUpView(r.value.stepUp, r.value.card, origin, now.getTime()), remainingUsd: view.remainingUsd, spentUsd: view.spentUsd }, 200);
}
