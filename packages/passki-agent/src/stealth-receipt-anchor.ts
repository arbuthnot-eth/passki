/**
 * Selective-disclosure stealth receipt anchoring.
 *
 * A stealth SuiPay receipt (palias '', agentAddress = app-scoped stealth ML-DSA-65 address) can be bundled into a
 * stealth batch (stealth: true, no agentPalias) signed by the stealth key and anchored publicly on
 * POST https://passki.xyz/api/receipts/batch. The anchor verifies the ML-DSA-65 signatures against signerPublicKey and
 * checks every receipt names the stealth address derived from it, so the batch is publicly verifiable while the
 * agent's main palias is never sent or stored.
 *
 * Optional selective disclosure: the batch may carry paliasCommitment = hex SHA-256(
 *   "passki/stealth-receipt-reveal/v1:" + <label>.passki.eth + ":" + salt ). Later the agent can hand an auditor the
 * proof { palias, salt }; anyone can check it against the commitment (locally, or via the stateless
 * POST /api/receipts/verify-disclosure, which never stores the revealed palias). Without the salt the commitment
 * reveals nothing about the palias (the salt is 128-bit random).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { sha256HexBytes, sanitizePaliasHandle, type AgentReceiptEnvelope, type ReceiptSigner } from './walrus-receipts.js';
import {
  anchorReceiptBatchOnPasski,
  describePublishFailure,
  readPendingReceipts,
  receiptQueuePaths,
  sanitizeReceiptBatchId,
  signReceiptBatch,
  type FlushReceiptBatchOptions,
  type SignedReceiptBatchEnvelope,
} from './receipt-batch.js';
import { formatUsd } from './usd.js';

export const STEALTH_REVEAL_DOMAIN = 'passki/stealth-receipt-reveal/v1:';
export const STEALTH_DISCLOSURE_VERSION = 'passki-stealth-disclosure/v1' as const;
const DISCLOSURE_PALIAS_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-.@';
const DISCLOSURE_SALT_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
const DISCLOSURE_BATCH_ALPHABET = 'abcdefghijklmnopqrstuvwxyzTZ0123456789-';
/** Rebuild s character by character from a constant alphabet; throws if any character is outside it. */
function rebuildFromAlphabet(s: string, alphabet: string, what: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const idx = alphabet.indexOf(s.charAt(i));
    if (idx < 0) throw new Error('disclosure ' + what + ' contains unsupported characters');
    out += alphabet.charAt(idx);
  }
  return out;
}
const API_BASE_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:/.-_[]%';
const SALT_RE = /^[A-Za-z0-9_-]{16,256}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BATCH_ID_RE = /^rb-[0-9TZ]{16}-[0-9a-f]{16}$/;

const randomHex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Canonical palias used in commitments: lowercase <label>.passki.eth (accepts a bare label or leading @). */
export function canonicalCommitmentPalias(palias: string): string {
  const raw = String(palias ?? '').trim().toLowerCase().replace(/^@+/, '');
  const full = raw.includes('.') ? raw : raw + '.passki.eth';
  const safe = sanitizePaliasHandle(full);
  if (!safe || !safe.endsWith('.passki.eth')) throw new Error('palias must be a .passki.eth palias');
  return safe;
}

/** Fresh 128-bit disclosure salt (32 lowercase hex chars). */
export function newDisclosureSalt(): string {
  return randomHex(16);
}

export function isDisclosureSalt(salt: unknown): salt is string {
  return typeof salt === 'string' && SALT_RE.test(salt);
}

/** Hex SHA-256 of "passki/stealth-receipt-reveal/v1:" + canonical palias + ":" + salt. */
export async function computePaliasCommitment(palias: string, salt: string): Promise<string> {
  if (!isDisclosureSalt(salt)) throw new Error('salt must be 16-256 chars of [A-Za-z0-9_-]');
  return sha256HexBytes(STEALTH_REVEAL_DOMAIN + canonicalCommitmentPalias(palias) + ':' + salt);
}

export interface StealthDisclosureProof {
  version: typeof STEALTH_DISCLOSURE_VERSION;
  palias: string;
  salt: string;
  paliasCommitment: string;
  batchId?: string;
}

/** Build a disclosure proof for an auditor. Keep it private until you choose to disclose. */
export async function createStealthDisclosureProof(palias: string, batchId?: string, salt?: string): Promise<StealthDisclosureProof> {
  const s = salt ?? newDisclosureSalt();
  const p = canonicalCommitmentPalias(palias);
  if (batchId !== undefined && !BATCH_ID_RE.test(batchId)) throw new Error('invalid receipt batch id');
  return {
    version: STEALTH_DISCLOSURE_VERSION,
    palias: p,
    salt: s,
    paliasCommitment: await computePaliasCommitment(p, s),
    ...(batchId ? { batchId } : {}),
  };
}

export interface StealthDisclosureVerification {
  valid: boolean;
  paliasCommitment: string;
  computedCommitment?: string;
  palias?: string;
  batchId?: string;
  error?: string;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Check a disclosure proof against a commitment (from the anchored batch or the anchor response). Local, offline. */
export async function verifyStealthDisclosureProof(commitment: string, proof: unknown): Promise<StealthDisclosureVerification> {
  const c = String(commitment ?? '').trim().toLowerCase();
  if (!HEX64.test(c)) return { valid: false, paliasCommitment: c, error: 'commitment must be 64 lowercase hex characters' };
  let p: unknown = proof;
  if (typeof p === 'string') { try { p = JSON.parse(p); } catch { p = null; } }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { valid: false, paliasCommitment: c, error: 'proof must be an object { palias, salt }' };
  const o = p as Record<string, unknown>;
  if (o.version !== undefined && o.version !== STEALTH_DISCLOSURE_VERSION) return { valid: false, paliasCommitment: c, error: 'unsupported proof version' };
  if (!isDisclosureSalt(o.salt)) return { valid: false, paliasCommitment: c, error: 'proof salt must be 16-256 chars of [A-Za-z0-9_-]' };
  let palias: string;
  try { palias = canonicalCommitmentPalias(String(o.palias ?? '')); } catch { return { valid: false, paliasCommitment: c, error: 'proof palias must be a .passki.eth palias' }; }
  if (typeof o.paliasCommitment === 'string' && o.paliasCommitment.toLowerCase() !== c) {
    return { valid: false, paliasCommitment: c, error: 'proof paliasCommitment differs from the commitment being checked' };
  }
  const computed = await computePaliasCommitment(palias, o.salt);
  const batchId = typeof o.batchId === 'string' && BATCH_ID_RE.test(o.batchId) ? o.batchId : undefined;
  return { valid: timingSafeEqualHex(computed, c), paliasCommitment: c, computedCommitment: computed, palias, ...(batchId ? { batchId } : {}) };
}

export interface AnchorStealthReceiptBatchOptions extends Pick<FlushReceiptBatchOptions, 'queueDir' | 'dryRun' | 'passkiApi' | 'fetch' | 'suiUsdPrice' | 'now'> {
  /** Attach a salted commitment to this palias (usually the owning agent's palias). */
  commitPalias?: string;
  /** Reuse a disclosure salt (default: fresh random salt when commitPalias is set). */
  salt?: string;
  /** Anchor on the Passki Worker (default true). false = sign + archive locally only. */
  anchor?: boolean;
}

export interface AnchorStealthReceiptBatchResult {
  ok: boolean;
  mode: 'stealth';
  stealthAddress: string;
  queueAgent: string;
  batchId: string | null;
  receiptCount: number;
  totalAmountUsd: number;
  totalAmountUsdFormatted: string;
  merkleRoot?: string;
  batchHash?: string;
  paliasCommitment?: string;
  /**
   * Disclosure proof (contains the palias and salt). Local only: never sent to the anchor. Also saved next to the
   * archived batch as <batchId>.disclosure.json (0600).
   */
  disclosure?: StealthDisclosureProof;
  disclosurePath?: string;
  anchored?: boolean;
  anchorUrl?: string;
  anchoredAt?: string;
  dryRun: boolean;
  archivePath?: string;
  queuePath: string;
  pendingAfter: number;
  batch?: SignedReceiptBatchEnvelope;
  error?: string;
}

function writePrivate(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* ignore */ }
}

/**
 * Sign the stealth receipts queued under `queueAgent` (the stealth address, where stealth receipts with palias ''
 * are queued) into one stealth batch signed by `signer` (the stealth key) and anchor it on the Passki Worker.
 * Refuses receipts that record a palias or that were signed by another key, so the anchored batch cannot link the
 * stealth address to the main palias.
 */
export async function anchorStealthReceiptBatch(
  queueAgent: string,
  signer: ReceiptSigner & { address: string },
  opts: AnchorStealthReceiptBatchOptions = {},
): Promise<AnchorStealthReceiptBatchResult> {
  const p = receiptQueuePaths(queueAgent, opts);
  const stealthAddress = signer.address.toLowerCase();
  const pending = readPendingReceipts(queueAgent, opts);
  const base = { mode: 'stealth' as const, stealthAddress, queueAgent: p.agent, queuePath: p.pending, dryRun: opts.dryRun === true };
  if (pending.length === 0) {
    return { ...base, ok: true, batchId: null, receiptCount: 0, totalAmountUsd: 0, totalAmountUsdFormatted: '$0.00', pendingAfter: 0 };
  }
  for (const e of pending) {
    if (e.receipt?.palias) throw new Error('refusing to anchor: a queued receipt records a palias (revealed / localOnly receipts must stay local)');
    if (String(e.receipt?.agentAddress ?? '').toLowerCase() !== stealthAddress) throw new Error('refusing to anchor: a queued receipt was not signed by this stealth address');
  }

  let disclosure: StealthDisclosureProof | undefined;
  if (opts.commitPalias) disclosure = await createStealthDisclosureProof(opts.commitPalias, undefined, opts.salt);
  else if (opts.salt) throw new Error('salt requires commitPalias');

  // Snapshot the exact pending lines so receipts appended meanwhile are kept.
  const snapshotText = existsSync(p.pending) ? readFileSync(p.pending, 'utf8') : '';
  const snapshotLines = snapshotText.split('\n').filter((l) => l.trim()).length;

  const batch = await signReceiptBatch(pending as AgentReceiptEnvelope[], signer, {
    stealth: true,
    ...(disclosure ? { paliasCommitment: disclosure.paliasCommitment } : {}),
    suiUsdPrice: opts.suiUsdPrice,
    now: opts.now,
  });
  if (disclosure) disclosure = { ...disclosure, batchId: batch.batchId };
  mkdirSync(p.flushedDir, { recursive: true, mode: 0o700 });
  const id = sanitizeReceiptBatchId(batch.batchId);
  const disclosurePath = disclosure ? join(p.flushedDir, id + '.disclosure.json') : undefined;
  if (disclosure && disclosurePath) writePrivate(disclosurePath, JSON.stringify(disclosure, null, 2) + '\n');

  const common = {
    ...base,
    batchId: batch.batchId,
    receiptCount: batch.receiptCount,
    totalAmountUsd: batch.totalAmountUsd,
    totalAmountUsdFormatted: formatUsd(batch.totalAmountUsd),
    merkleRoot: batch.merkleRoot,
    batchHash: batch.batchHash,
    ...(disclosure ? { paliasCommitment: disclosure.paliasCommitment, disclosure, ...(disclosurePath ? { disclosurePath } : {}) } : {}),
    batch,
  };

  if (opts.dryRun || opts.anchor === false) {
    const archivePath = join(p.flushedDir, id + '.dry-run.json');
    writePrivate(archivePath, JSON.stringify(batch, null, 2) + '\n');
    return { ...common, ok: true, anchored: false, archivePath, pendingAfter: pending.length };
  }

  let a: Awaited<ReturnType<typeof anchorReceiptBatchOnPasski>>;
  try {
    a = await anchorReceiptBatchOnPasski(batch, { passkiApi: opts.passkiApi, fetch: opts.fetch });
  } catch (e) {
    const archivePath = join(p.flushedDir, id + '.unpublished.json');
    writePrivate(archivePath, JSON.stringify({ ...batch, publishFailure: describePublishFailure(e) }, null, 2) + '\n');
    return { ...common, ok: false, anchored: false, archivePath, pendingAfter: readPendingReceipts(queueAgent, opts).length, error: e instanceof Error ? e.message : String(e) };
  }
  const archivePath = join(p.flushedDir, id + '.json');
  writePrivate(archivePath, JSON.stringify({ ...batch, anchorUrl: a.anchorUrl, flushedAt: new Date().toISOString() }, null, 2) + '\n');

  // Remove exactly the snapshot lines (same approach as flushReceiptBatch).
  const current = existsSync(p.pending) ? readFileSync(p.pending, 'utf8').split('\n') : [];
  const nonEmptyIdx = current.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
  const drop = new Set(nonEmptyIdx.slice(0, snapshotLines));
  const rest = current.filter((l, i) => !drop.has(i) && l.trim());
  writePrivate(p.pending, rest.length ? rest.join('\n') + '\n' : '');

  return {
    ...common, ok: true, anchored: true, anchorUrl: a.anchorUrl,
    ...(a.anchoredAt ? { anchoredAt: a.anchoredAt } : {}),
    archivePath, pendingAfter: rest.length,
  };
}

export interface OnlineDisclosureResult {
  ok: boolean;
  valid: boolean;
  batchId?: string;
  reason?: string;
  httpStatus: number;
}

/** Ask the Passki Worker to check a disclosure (stateless; the server does not store the palias or salt). */
export async function verifyStealthDisclosureOnline(
  input: { batchId?: string; paliasCommitment?: string; palias: string; salt: string },
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<OnlineDisclosureResult> {
  const env = typeof process !== 'undefined' ? process.env?.PASSKI_API?.trim() : undefined;
  const raw = (opts.api ?? env ?? 'https://passki.xyz').trim();
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Passki API URL must be a valid http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Passki API URL must use http:// or https://');
  let base = u.origin + u.pathname;
  while (base.endsWith('/')) base = base.slice(0, -1);
  // Rebuild the API base from a constant allowlist so no unvalidated local data reaches the request URL.
  let safeBase = '';
  for (let i = 0; i < base.length; i++) {
    const idx = API_BASE_ALPHABET.indexOf(base.charAt(i));
    if (idx < 0) throw new Error('Passki API URL contains unsupported characters');
    safeBase += API_BASE_ALPHABET.charAt(idx);
  }
  const f = opts.fetch ?? fetch;
  // Rebuild every field from constant allowlists before it is placed in the outbound request body.
  const body: Record<string, string> = {
    palias: rebuildFromAlphabet(String(input.palias ?? '').trim().toLowerCase(), DISCLOSURE_PALIAS_ALPHABET, 'palias'),
    salt: rebuildFromAlphabet(String(input.salt ?? ''), DISCLOSURE_SALT_ALPHABET, 'salt'),
  };
  if (input.batchId !== undefined) body.batchId = rebuildFromAlphabet(String(input.batchId), DISCLOSURE_BATCH_ALPHABET, 'batchId');
  if (input.paliasCommitment !== undefined) body.paliasCommitment = rebuildFromAlphabet(String(input.paliasCommitment).toLowerCase(), '0123456789abcdef', 'paliasCommitment');
  const res = await f(safeBase + '/api/receipts/verify-disclosure', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => null) as Record<string, unknown> | null;
  return {
    ok: res.ok && j?.ok === true,
    valid: res.ok && j?.valid === true,
    ...(typeof j?.batchId === 'string' ? { batchId: j.batchId } : {}),
    ...(typeof j?.reason === 'string' ? { reason: j.reason } : typeof j?.error === 'string' ? { reason: j.error } : {}),
    httpStatus: res.status,
  };
}
