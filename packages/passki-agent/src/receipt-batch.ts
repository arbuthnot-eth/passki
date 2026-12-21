/**
 * Batched Walrus receipt log (passki-receipt-batch/v1).
 *
 * Two-tier agentic-commerce receipts:
 *   tier 1 (per payment, $0): sign the ML-DSA-65 receipt and append it to a local append-only queue
 *           ~/.passki/receipts/<agent>/pending.jsonl
 *   tier 2 (periodic flush): bundle every pending receipt into ONE ML-DSA-65 signed batch envelope with a
 *           SHA-256 Merkle root over the ordered receipt hashes, and store that bundle as ONE Walrus blob.
 *
 * Walrus mainnet bills every blob for at least ~64 MiB of RedStuff-encoded data (1,000 shards), so one blob per
 * micropayment costs about as much as one blob holding hundreds of receipts. Batching amortizes that fixed cost.
 *
 * Only public material is ever written: signed receipt envelopes, hashes, public keys and signatures.
 */
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseMlDsa65SerializedSignature, verifySuiPersonalMessageMlDsa65, mlDsa65PublicKeyToSuiAddress } from '../../../src/sui-pq.js';
import { fetchSuiUsdPrice, formatUsd, suiMistToUsd, usdAssetKind, usdcBaseUnitsToUsd } from './usd.js';
import {
  canonicalJson,
  checkPaliasBinding,
  publishWalrusJson,
  quoteWalrusUploadRelayTip,
  sha256HexBytes,
  verifyAgentReceipt,
  walrusUploadRelayUrl,
  type AgentReceiptEnvelope,
  type PaliasBindingCheck,
  type ReceiptSigner,
  type VerifyAgentReceiptOptions,
  type WalrusReceiptConfig,
} from './walrus-receipts.js';

export const RECEIPT_BATCH_VERSION = 'passki-receipt-batch/v1' as const;
/** Domain separator prepended to the canonical batch body before signing (distinct from single-receipt signatures). */
export const RECEIPT_BATCH_SIGNING_PREFIX = 'Passki Walrus Agent Receipt Batch v1\n';

// ── types ───────────────────────────────────────────────────────────────────

/** The signed body of a batch (everything covered by batchHash and the ML-DSA-65 batch signature). */
export interface ReceiptBatchBody {
  version: typeof RECEIPT_BATCH_VERSION;
  batchId: string;
  createdAt: string;
  /** The agent's palias (e.g. juno-agent.passki.eth), when known. */
  agentPalias?: string;
  receiptCount: number;
  /** Sum of the known $ amounts of the batched receipts (USDC exact; SUI at the SUI/USD price when available). */
  totalAmountUsd: number;
  /** Hex SHA-256 Merkle root over the ordered receiptHash values. */
  merkleRoot: string;
  receipts: AgentReceiptEnvelope[];
  /**
   * Stealth batch: signed by an app-scoped stealth ML-DSA-65 key, no agentPalias, every receipt has palias ''.
   * The anchor verifies it against signerPublicKey instead of a palias PQ binding.
   */
  stealth?: true;
  /** Optional salted commitment to the owning palias (hex SHA-256 of "passki/stealth-receipt-reveal/v1:" + palias + ":" + salt). */
  paliasCommitment?: string;
}

export interface SignedReceiptBatchEnvelope extends ReceiptBatchBody {
  /** Lowercase hex SHA-256 of the canonical batch body. */
  batchHash: string;
  /** Base64 1952-byte ML-DSA-65 public key of the batch signer. */
  signerPublicKey: string;
  /** Base64 Sui ML-DSA-65 serialized signature (flag 0x07) over the domain-separated canonical batch body. */
  signature: string;
  signatureAlgorithm: 'ML-DSA-65';
}

export interface ReceiptQueueOptions {
  /** Queue root. Default: PASSKI_RECEIPT_QUEUE_DIR, else ~/.passki/receipts. */
  queueDir?: string;
}

export interface PendingReceiptsStatus {
  agent: string;
  queuePath: string;
  pendingCount: number;
  totalAmountUsd: number;
  totalAmountUsdFormatted: string;
  /** Receipts whose $ value is unknown (e.g. SUI receipts without a price). */
  unknownAmountCount: number;
  /** UTF-8 bytes of the pending envelopes (unencoded). */
  pendingBytes: number;
  oldestTimestamp?: string;
  newestTimestamp?: string;
}

export interface FlushReceiptBatchOptions extends WalrusReceiptConfig, ReceiptQueueOptions {
  /** Build, sign and archive the batch locally without publishing or clearing the queue. */
  dryRun?: boolean;
  /** Palias recorded in the batch (default: the palias of the first queued receipt, if any). */
  agentPalias?: string;
  /** Quote the upload-relay tip for the batch and report the amortized $ tip per receipt (default true). */
  quoteRelayTip?: boolean;
  relayUrl?: string;
  suiUsdPrice?: number | null;
  now?: Date;
  fetch?: typeof fetch;
  /**
   * Anchor the signed batch on the Passki Worker (POST <passkiApi>/api/receipts/batch), which re-verifies the batch,
   * every inner ML-DSA-65 receipt, and the agentPalias PQ binding before storing it. When enabled, the Passki anchor
   * replaces the direct Walrus publish (the Worker may mirror to Walrus itself).
   */
  passkiAnchor?: boolean;
  /** Passki API base for passkiAnchor (default PASSKI_API or https://passki.xyz). */
  passkiApi?: string;
}

export interface FlushReceiptBatchResult {
  ok: boolean;
  agent: string;
  batchId: string | null;
  receiptCount: number;
  totalAmountUsd: number;
  totalAmountUsdFormatted: string;
  unknownAmountCount: number;
  merkleRoot?: string;
  batchHash?: string;
  blobId?: string;
  url?: string;
  publisher?: string;
  /** UTF-8 size of the batch bundle. */
  bytes: number;
  dryRun: boolean;
  published: boolean;
  archivePath?: string;
  queuePath: string;
  /** Receipts still pending after the flush (0 on success; unchanged on dry-run or failure). */
  pendingAfter: number;
  relayTipUsd?: number | null;
  relayTipUsdFormatted?: string;
  amortizedTipUsd?: number | null;
  amortizedTipUsdFormatted?: string;
  /** True when the batch was anchored by the Passki Worker. */
  anchored?: boolean;
  anchorUrl?: string;
  anchoredAt?: string;
  walrusBlobId?: string;
  batch?: SignedReceiptBatchEnvelope;
  error?: string;
}

// ── helpers ─────────────────────────────────────────────────────────────────

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromBase64(s: string): Uint8Array {
  const bin = atob(s.trim());
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Merkle root over the ordered receipt hashes: leaf = SHA-256(0x00 || hash), node = SHA-256(0x01 || left || right),
 * with the last node duplicated on odd levels (domain-separated leaves/nodes prevent second-preimage swaps).
 */
export async function receiptBatchMerkleRoot(receiptHashes: readonly string[]): Promise<string> {
  if (receiptHashes.length === 0) return sha256HexBytes('passki-receipt-batch/v1:empty');
  let level: string[] = [];
  for (const h of receiptHashes) {
    const hex = String(h).toLowerCase();
    if (!HEX64.test(hex)) throw new Error('receiptHash must be 64 lowercase hex characters');
    level.push(await sha256HexBytes('00:' + hex));
  }
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!;
      const right = i + 1 < level.length ? level[i + 1]! : left;
      next.push(await sha256HexBytes('01:' + left + right));
    }
    level = next;
  }
  return level[0]!;
}

function batchBody(b: ReceiptBatchBody): ReceiptBatchBody {
  return {
    version: RECEIPT_BATCH_VERSION,
    batchId: b.batchId,
    createdAt: b.createdAt,
    ...(b.agentPalias !== undefined ? { agentPalias: b.agentPalias } : {}),
    ...(b.stealth !== undefined ? { stealth: b.stealth } : {}),
    ...(b.paliasCommitment !== undefined ? { paliasCommitment: b.paliasCommitment } : {}),
    receiptCount: b.receiptCount,
    totalAmountUsd: b.totalAmountUsd,
    merkleRoot: b.merkleRoot,
    receipts: b.receipts,
  };
}

export function canonicalReceiptBatch(b: ReceiptBatchBody): string {
  return canonicalJson(batchBody(b));
}

/** $ value of one receipt, or null when unknown (unsupported asset, or SUI without a price). */
export function receiptAmountUsd(env: AgentReceiptEnvelope, suiUsdPrice?: number | null): number | null {
  try {
    const kind = usdAssetKind(env.receipt.asset);
    if (kind === 'USDC') return usdcBaseUnitsToUsd(env.receipt.amount);
    if (kind === 'SUI') {
      if (suiUsdPrice == null || !Number.isFinite(suiUsdPrice) || suiUsdPrice <= 0) return null;
      return suiMistToUsd(env.receipt.amount, suiUsdPrice);
    }
  } catch { /* unknown */ }
  return null;
}

async function sumUsd(receipts: readonly AgentReceiptEnvelope[], suiUsdPrice?: number | null): Promise<{ total: number; unknown: number; price: number | null }> {
  let price = suiUsdPrice ?? null;
  if (suiUsdPrice === undefined && receipts.some((e) => usdAssetKind(e.receipt?.asset ?? '') === 'SUI')) {
    price = await fetchSuiUsdPrice();
  }
  let total = 0;
  let unknown = 0;
  for (const e of receipts) {
    const usd = receiptAmountUsd(e, price);
    if (usd == null) unknown++;
    else total += usd;
  }
  return { total: Math.round(total * 1e9) / 1e9, unknown, price };
}

function newBatchId(now: Date): string {
  const rnd = new Uint8Array(8);
  crypto.getRandomValues(rnd);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return 'rb-' + stamp + '-' + [...rnd].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const BATCH_ID_RE = /^rb-[0-9TZ]{16}-[0-9a-f]{16}$/;

// ── sign / verify ───────────────────────────────────────────────────────────

/** Build + sign a passki-receipt-batch/v1 bundle over already-signed receipt envelopes. */
export async function signReceiptBatch(
  receipts: readonly AgentReceiptEnvelope[],
  signer: ReceiptSigner,
  opts: {
    batchId?: string; createdAt?: string; agentPalias?: string; suiUsdPrice?: number | null; now?: Date;
    /** Build a stealth batch (no agentPalias) signed by the stealth key. */
    stealth?: boolean;
    /** Stealth batches only: salted palias commitment to embed (signed with the batch). */
    paliasCommitment?: string;
  } = {},
): Promise<SignedReceiptBatchEnvelope> {
  if (receipts.length === 0) throw new Error('cannot build an empty receipt batch');
  if (opts.stealth) {
    if (opts.agentPalias) throw new Error('stealth batches cannot carry an agentPalias');
    if (opts.paliasCommitment !== undefined && !HEX64.test(opts.paliasCommitment)) throw new Error('paliasCommitment must be 64 lowercase hex characters');
    for (const e of receipts) {
      if (e?.receipt?.palias) throw new Error('stealth batches cannot include receipts that record a palias (localOnly / revealed receipts)');
    }
  } else if (opts.paliasCommitment !== undefined) {
    throw new Error('paliasCommitment is only allowed on stealth batches');
  }
  const now = opts.now ?? new Date();
  const sums = await sumUsd(receipts, opts.suiUsdPrice);
  const palias = opts.stealth ? undefined : (opts.agentPalias ?? receipts.find((e) => e.receipt?.palias)?.receipt.palias);
  const body: ReceiptBatchBody = {
    version: RECEIPT_BATCH_VERSION,
    batchId: opts.batchId ?? newBatchId(now),
    createdAt: opts.createdAt ?? now.toISOString(),
    ...(palias ? { agentPalias: palias } : {}),
    receiptCount: receipts.length,
    totalAmountUsd: sums.total,
    merkleRoot: await receiptBatchMerkleRoot(receipts.map((e) => e.receiptHash)),
    receipts: [...receipts],
    ...(opts.stealth ? { stealth: true as const } : {}),
    ...(opts.stealth && opts.paliasCommitment !== undefined ? { paliasCommitment: opts.paliasCommitment } : {}),
  };
  const canonical = canonicalReceiptBatch(body);
  const { signature } = signer.signPersonalMessage(RECEIPT_BATCH_SIGNING_PREFIX + canonical);
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) throw new Error('Signer did not return an ML-DSA-65 signature');
  return {
    ...body,
    batchHash: await sha256HexBytes(canonical),
    signerPublicKey: toBase64(parsed.publicKey),
    signature,
    signatureAlgorithm: 'ML-DSA-65',
  };
}

export function isReceiptBatchEnvelope(input: unknown): boolean {
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return false; } }
  return !!v && typeof v === 'object' && !Array.isArray(v) && (v as Record<string, unknown>).version === RECEIPT_BATCH_VERSION;
}

export interface VerifyReceiptBatchResult {
  ok: boolean;
  kind: 'batch';
  errors: string[];
  batchId?: string;
  batchHash?: string;
  merkleRoot?: string;
  receiptCount?: number;
  totalAmountUsd?: number;
  totalAmountUsdFormatted?: string;
  signerAddress?: string;
  agentPalias?: string;
  /** True when the bundle is a stealth batch (stealth: true). */
  stealth?: boolean;
  /** Stealth address derived from signerPublicKey (stealth batches). */
  stealthAddress?: string;
  paliasCommitment?: string;
  /** Per-receipt verification (index-aligned with batch.receipts). */
  receipts: Array<{ index: number; ok: boolean; receiptHash?: string; txDigest?: string; errors: string[] }>;
  binding?: PaliasBindingCheck;
}

const BATCH_KEYS = new Set(['version', 'batchId', 'createdAt', 'agentPalias', 'receiptCount', 'totalAmountUsd', 'merkleRoot', 'receipts',
  'batchHash', 'signerPublicKey', 'signature', 'signatureAlgorithm', 'stealth', 'paliasCommitment']);

/**
 * Verify a passki-receipt-batch/v1 bundle: schema, batchHash, ML-DSA-65 batch signature, merkleRoot, receiptCount,
 * and every inner signed receipt (hash + ML-DSA-65 signature). With online: true, also checks the batch signer's
 * palias binding -- only after every local check passed, so forged local files never trigger outbound lookups.
 */
export async function verifyReceiptBatchEnvelope(input: unknown, opts: VerifyAgentReceiptOptions = {}): Promise<VerifyReceiptBatchResult> {
  const errors: string[] = [];
  let v: unknown = input;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, kind: 'batch', errors: ['not a receipt batch bundle'], receipts: [] };
  const b = v as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!BATCH_KEYS.has(k)) errors.push('unknown field ' + k);
  if (b.version !== RECEIPT_BATCH_VERSION) errors.push('version must be "passki-receipt-batch/v1"');
  if (typeof b.batchId !== 'string' || !BATCH_ID_RE.test(b.batchId)) errors.push('batchId has an invalid format');
  if (typeof b.createdAt !== 'string' || Number.isNaN(Date.parse(b.createdAt))) errors.push('createdAt must be an ISO 8601 string');
  if (b.agentPalias !== undefined && typeof b.agentPalias !== 'string') errors.push('agentPalias must be a string');
  const stealth = b.stealth === true;
  if (b.stealth !== undefined && b.stealth !== true) errors.push('stealth must be true when present');
  if (stealth) {
    if (b.agentPalias !== undefined && b.agentPalias !== '') errors.push('stealth batches must omit agentPalias (or leave it empty)');
    if (b.paliasCommitment !== undefined && (typeof b.paliasCommitment !== 'string' || !HEX64.test(b.paliasCommitment))) errors.push('paliasCommitment must be 64 lowercase hex characters');
  } else if (b.paliasCommitment !== undefined) {
    errors.push('paliasCommitment is only allowed on stealth batches');
  }
  if (typeof b.totalAmountUsd !== 'number' || !Number.isFinite(b.totalAmountUsd) || b.totalAmountUsd < 0) errors.push('totalAmountUsd must be a non-negative number');
  if (typeof b.merkleRoot !== 'string' || !HEX64.test(b.merkleRoot)) errors.push('merkleRoot must be 64 lowercase hex characters');
  if (typeof b.batchHash !== 'string' || !HEX64.test(b.batchHash)) errors.push('batchHash must be 64 lowercase hex characters');
  if (b.signatureAlgorithm !== 'ML-DSA-65') errors.push('signatureAlgorithm must be "ML-DSA-65"');
  if (typeof b.signerPublicKey !== 'string' || typeof b.signature !== 'string') errors.push('signerPublicKey and signature must be strings');
  if (!Array.isArray(b.receipts) || b.receipts.length === 0) errors.push('receipts must be a non-empty array');
  if (errors.length) return { ok: false, kind: 'batch', errors, receipts: [] };

  const receipts = b.receipts as AgentReceiptEnvelope[];
  if (b.receiptCount !== receipts.length) errors.push('receiptCount does not match receipts.length');

  let computedBatchHash = '';
  let canonical = '';
  try {
    canonical = canonicalReceiptBatch(b as unknown as ReceiptBatchBody);
    computedBatchHash = await sha256HexBytes(canonical);
    if (computedBatchHash !== b.batchHash) errors.push('batchHash does not match the canonical batch body');
  } catch (e) {
    errors.push('batch body is not canonicalizable: ' + (e instanceof Error ? e.message : String(e)));
  }

  let signerAddress: string | undefined;
  const parsed = parseMlDsa65SerializedSignature(b.signature as string);
  if (!parsed) errors.push('batch signature is not a Sui ML-DSA-65 (0x07) serialized signature');
  else {
    signerAddress = parsed.address;
    let pk: Uint8Array | null = null;
    try { pk = fromBase64(b.signerPublicKey as string); } catch { pk = null; }
    if (!pk || toBase64(pk) !== toBase64(parsed.publicKey)) errors.push('signerPublicKey does not match the key inside the batch signature');
    else if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) errors.push('signerPublicKey does not derive the signer address');
    try {
      verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(RECEIPT_BATCH_SIGNING_PREFIX + canonical), b.signature as string, parsed.address);
    } catch (e) {
      errors.push('batch signature invalid: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  // totalAmountUsd is covered by the batch hash + signature; when every receipt has an exact $ value (USDC),
  // also recompute the sum so a signer cannot misreport the batch total.
  if (receipts.every((e) => e && typeof e === 'object' && e.receipt && usdAssetKind(String(e.receipt.asset ?? '')) === 'USDC')) {
    const sums = await sumUsd(receipts, null);
    if (Math.abs(sums.total - (b.totalAmountUsd as number)) > 1e-9) errors.push('totalAmountUsd does not match the sum of the receipt amounts');
  }

  let computedRoot: string | undefined;
  const hashes = receipts.map((e) => (e && typeof e === 'object' && typeof e.receiptHash === 'string' ? e.receiptHash : ''));
  try {
    computedRoot = await receiptBatchMerkleRoot(hashes);
    if (computedRoot !== b.merkleRoot) errors.push('merkleRoot does not match the ordered receipt hashes');
  } catch {
    errors.push('merkleRoot cannot be computed: a receiptHash is malformed');
  }

  const perReceipt: VerifyReceiptBatchResult['receipts'] = [];
  for (let i = 0; i < receipts.length; i++) {
    // Inner receipts are verified locally only; the palias binding is checked once for the batch signer below.
    const r = await verifyAgentReceipt(receipts[i], { online: false });
    const errs = [...r.errors];
    if (signerAddress && r.signerAddress && r.signerAddress !== signerAddress) errs.push('receipt signer differs from the batch signer');
    if (stealth) {
      const rc = receipts[i]?.receipt;
      if (!rc || rc.palias !== '') errs.push('stealth receipts must have an empty palias');
      if (signerAddress && rc && rc.agentAddress !== signerAddress) errs.push('receipt.agentAddress is not the stealth address derived from signerPublicKey');
    }
    if (errs.length) errors.push('receipt[' + i + ']: ' + errs.join('; '));
    perReceipt.push({ index: i, ok: errs.length === 0, ...(r.receiptHash ? { receiptHash: r.receiptHash } : {}), ...(r.txDigest ? { txDigest: r.txDigest } : {}), errors: errs });
  }

  let binding: PaliasBindingCheck | undefined;
  if (opts.online && errors.length === 0 && !stealth) {
    const palias = typeof b.agentPalias === 'string' ? b.agentPalias : (receipts[0]?.receipt?.palias ?? '');
    binding = await checkPaliasBinding(palias, signerAddress!, opts);
    if (!binding.bound) errors.push('palias binding: ' + (binding.error ?? 'signer is not bound to ' + palias));
  }

  return {
    ok: errors.length === 0,
    kind: 'batch',
    errors,
    batchId: b.batchId as string,
    batchHash: computedBatchHash || (b.batchHash as string),
    ...(computedRoot ? { merkleRoot: computedRoot } : {}),
    receiptCount: receipts.length,
    totalAmountUsd: b.totalAmountUsd as number,
    totalAmountUsdFormatted: formatUsd(b.totalAmountUsd as number),
    ...(signerAddress ? { signerAddress } : {}),
    ...(typeof b.agentPalias === 'string' && !stealth ? { agentPalias: b.agentPalias } : {}),
    ...(stealth ? { stealth: true, ...(signerAddress ? { stealthAddress: signerAddress } : {}), ...(typeof b.paliasCommitment === 'string' ? { paliasCommitment: b.paliasCommitment } : {}) } : {}),
    receipts: perReceipt,
    ...(binding ? { binding } : {}),
  };
}

export type VerifyAnyReceiptResult =
  | (Awaited<ReturnType<typeof verifyAgentReceipt>> & { kind: 'receipt' })
  | VerifyReceiptBatchResult;

/** Verify either a single passki receipt envelope (v1) or a passki-receipt-batch/v1 bundle (auto-detected). */
export async function verifyAnyReceiptEnvelope(input: unknown, opts: VerifyAgentReceiptOptions = {}): Promise<VerifyAnyReceiptResult> {
  if (isReceiptBatchEnvelope(input)) return verifyReceiptBatchEnvelope(input, opts);
  return { ...(await verifyAgentReceipt(input, opts)), kind: 'receipt' };
}

// ── Passki Worker receipt batch anchor ──────────────────────────────────────

const BATCH_ID_EXACT_RE = /^rb-[0-9TZ]{16}-[0-9a-f]{16}$/;

/** True when ref is a passki receipt batch id (rb-<stamp>-<hex>). */
export function isReceiptBatchId(ref: unknown): boolean {
  return typeof ref === 'string' && BATCH_ID_EXACT_RE.test(ref);
}

function anchorApiBase(api: string | undefined): string {
  const env = typeof process !== 'undefined' ? process.env?.PASSKI_API?.trim() : undefined;
  const raw = (api ?? env ?? 'https://passki.xyz').trim();
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Passki API URL must be a valid http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Passki API URL must use http:// or https://');
  let base = u.origin + u.pathname;
  while (base.endsWith('/')) base = base.slice(0, -1);
  return base;
}

/** Public verification URL of an anchored batch: <api>/api/receipts/batch/<batchId>. */
export function receiptBatchAnchorUrl(batchId: string, api?: string): string {
  return anchorApiBase(api) + '/api/receipts/batch/' + sanitizeReceiptBatchId(batchId);
}

class AnchorHttpError extends Error {
  constructor(readonly status: number) { super('Passki receipt batch anchor failed: HTTP ' + status); }
}

export interface ReceiptBatchAnchorResponse {
  anchorUrl: string;
  anchoredAt?: string;
  walrusBlobId?: string;
  idempotent: boolean;
  httpStatus: number;
}

/** POST a signed batch to the Passki Worker anchor. Throws AnchorHttpError (status only) on rejection. */
export async function anchorReceiptBatchOnPasski(
  batch: SignedReceiptBatchEnvelope,
  opts: { passkiApi?: string; fetch?: typeof fetch } = {},
): Promise<ReceiptBatchAnchorResponse> {
  const batchId = sanitizeReceiptBatchId(batch.batchId);
  const url = anchorApiBase(opts.passkiApi) + '/api/receipts/batch';
  const f = opts.fetch ?? fetch;
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(batch),
  });
  if (res.status !== 200 && res.status !== 201) throw new AnchorHttpError(res.status);
  const j = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!j || j.ok !== true || j.batchId !== batchId || (typeof j.batchHash === 'string' && j.batchHash !== batch.batchHash)) {
    throw new Error('Passki receipt batch anchor returned an unexpected response');
  }
  const blob = sanitizeArchiveBlobId(j.walrusBlobId);
  const anchoredAt = typeof j.anchoredAt === 'string' && j.anchoredAt.length <= 40 && !Number.isNaN(Date.parse(j.anchoredAt))
    ? new Date(j.anchoredAt).toISOString() : undefined;
  return {
    anchorUrl: receiptBatchAnchorUrl(batchId, opts.passkiApi),
    ...(anchoredAt ? { anchoredAt } : {}),
    ...(blob ? { walrusBlobId: blob } : {}),
    idempotent: res.status === 200,
    httpStatus: res.status,
  };
}

/** Fetch an anchored batch bundle from the Passki Worker by batch id. */
export interface AnchoredBatchLookup {
  batch: unknown;
  anchoredAt?: string;
  walrusBlobId?: string;
  anchorUrl: string;
  /** 'stealth' when the anchor stored the batch as a stealth batch. */
  mode?: 'stealth';
  bound?: boolean;
  verified?: boolean;
  stealthAddress?: string;
  paliasCommitment?: string;
  agentPalias?: string;
}

export async function fetchAnchoredReceiptBatch(
  batchId: string,
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<AnchoredBatchLookup> {
  const safeId = sanitizeReceiptBatchId(String(batchId ?? ''));
  const anchorUrl = receiptBatchAnchorUrl(safeId, opts.api);
  const f = opts.fetch ?? fetch;
  const res = await f(anchorUrl, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Passki receipt batch lookup failed: HTTP ' + res.status);
  const text = await res.text();
  if (text.length > 4 * 1024 * 1024) throw new Error('anchored receipt batch response is too large');
  const j = JSON.parse(text) as Record<string, unknown>;
  if (!j || j.ok !== true || !j.batch || typeof j.batch !== 'object') throw new Error('anchored receipt batch response is malformed');
  const b = j.batch as Record<string, unknown>;
  if (b.batchId !== safeId) throw new Error('anchored receipt batch id does not match the requested batch id');
  const blob = sanitizeArchiveBlobId(j.walrusBlobId);
  return {
    batch: b,
    ...(typeof j.anchoredAt === 'string' ? { anchoredAt: j.anchoredAt } : {}),
    ...(blob ? { walrusBlobId: blob } : {}),
    anchorUrl,
    ...(j.mode === 'stealth' ? { mode: 'stealth' as const } : {}),
    ...(typeof j.bound === 'boolean' ? { bound: j.bound } : {}),
    ...(typeof j.verified === 'boolean' ? { verified: j.verified } : {}),
    ...(typeof j.stealthAddress === 'string' && /^0x[0-9a-f]{64}$/.test(j.stealthAddress) ? { stealthAddress: j.stealthAddress } : {}),
    ...(typeof j.paliasCommitment === 'string' && HEX64.test(j.paliasCommitment) ? { paliasCommitment: j.paliasCommitment } : {}),
    ...(typeof j.agentPalias === 'string' && j.mode !== 'stealth' ? { agentPalias: j.agentPalias } : {}),
  };
}

/**
 * Verify a batch fetched from the Passki anchor, for both palias-bound and stealth batches.
 *   - palias-bound: same as verifyReceiptBatchEnvelope (online also checks the palias PQ binding), plus the anchor's
 *     agentPalias must equal the batch agentPalias.
 *   - stealth: verifies the batch + every inner receipt against signerPublicKey, requires the anchor to report
 *     mode "stealth" with stealthAddress == the batch signer, and never performs a palias lookup.
 */
export async function verifyAnchoredReceiptBatch(
  lookup: AnchoredBatchLookup,
  opts: VerifyAgentReceiptOptions = {},
): Promise<VerifyReceiptBatchResult & { anchor?: { mode: 'stealth' | 'bound'; bound: boolean; stealthAddress?: string; paliasCommitment?: string; anchorUrl: string } }> {
  const v = await verifyReceiptBatchEnvelope(lookup.batch, { ...opts, online: opts.online === true && lookup.mode !== 'stealth' && !(lookup.batch as { stealth?: unknown })?.stealth });
  const errors = [...v.errors];
  const isStealth = v.stealth === true || lookup.mode === 'stealth';
  if (isStealth) {
    if (v.stealth !== true) errors.push('anchor reports a stealth batch but the bundle is not marked stealth');
    if (lookup.mode !== 'stealth') errors.push('bundle is a stealth batch but the anchor did not report mode "stealth"');
    if (lookup.stealthAddress && v.signerAddress && lookup.stealthAddress !== v.signerAddress) errors.push('anchor stealthAddress differs from the batch signer');
    if ((lookup.paliasCommitment ?? undefined) !== (v.paliasCommitment ?? undefined)) errors.push('anchor paliasCommitment differs from the signed batch');
    if (lookup.agentPalias) errors.push('anchor leaked a palias for a stealth batch');
  } else if (lookup.agentPalias && v.agentPalias && lookup.agentPalias !== v.agentPalias) {
    errors.push('anchor agentPalias differs from the batch agentPalias');
  }
  const bound = !isStealth && !!v.binding?.bound;
  return {
    ...v,
    ok: errors.length === 0,
    errors,
    anchor: {
      mode: isStealth ? 'stealth' : 'bound',
      bound,
      ...(isStealth && v.signerAddress ? { stealthAddress: v.signerAddress } : {}),
      ...(isStealth && v.paliasCommitment ? { paliasCommitment: v.paliasCommitment } : {}),
      anchorUrl: lookup.anchorUrl,
    },
  };
}

// ── local $0 queue ──────────────────────────────────────────────────────────

const AGENT_DIR_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789_-';

/**
 * Queue directory name for an agent: bare lowercase label (parent suffix stripped), rebuilt character by
 * character from a constant allowlist so an agent name can never escape the queue root (no '/', '.', '..').
 */
export function receiptQueueAgentDirName(agentName: string): string {
  let raw = String(agentName ?? '').trim().toLowerCase().replace(/^@+/, '');
  for (const p of ['passki.eth', 'whelm.eth', 'waap.eth']) if (raw.endsWith('.' + p)) raw = raw.slice(0, -(p.length + 1));
  if (!raw || raw.length > 128) throw new Error('invalid receipt queue agent name');
  let safe = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = AGENT_DIR_ALPHABET.indexOf(raw[i]!);
    if (idx < 0) throw new Error('invalid receipt queue agent name: ' + agentName);
    safe += AGENT_DIR_ALPHABET.charAt(idx);
  }
  return safe;
}

export function receiptQueueRoot(opts: ReceiptQueueOptions = {}): string {
  const env = typeof process !== 'undefined' ? process.env?.PASSKI_RECEIPT_QUEUE_DIR?.trim() : undefined;
  return opts.queueDir ?? (env || join(homedir(), '.passki', 'receipts'));
}

export function receiptQueuePaths(agentName: string, opts: ReceiptQueueOptions = {}) {
  const agent = receiptQueueAgentDirName(agentName);
  const dir = join(receiptQueueRoot(opts), agent);
  return { agent, dir, pending: join(dir, 'pending.jsonl'), flushedDir: join(dir, 'flushed'), lock: join(dir, '.lock') };
}


/**
 * Rebuild a locally generated batch id character by character from a constant allowlist before it is used in any
 * file path, so no archive path can ever depend on unexpected (or externally influenced) data.
 */
export function sanitizeReceiptBatchId(batchId: string): string {
  const raw = String(batchId ?? '');
  if (!BATCH_ID_RE.test(raw)) throw new Error('invalid receipt batch id');
  let safe = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = BATCH_ID_ALPHABET.indexOf(raw[i]!);
    if (idx < 0) throw new Error('invalid receipt batch id');
    safe += BATCH_ID_ALPHABET.charAt(idx);
  }
  return safe;
}
const BATCH_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzTZ0123456789-';

/**
 * Rebuild a Walrus blob id returned by a publisher / relay HTTP response from the constant base64url alphabet
 * (43-44 chars) before it is written to the local archive. Returns null for anything that is not a blob id.
 */
export function sanitizeArchiveBlobId(blobId: unknown): string | null {
  if (typeof blobId !== 'string' || !/^[A-Za-z0-9_-]{43,44}$/.test(blobId)) return null;
  let safe = '';
  for (let i = 0; i < blobId.length; i++) {
    const idx = BLOB_ID_ALPHABET.indexOf(blobId[i]!);
    if (idx < 0) return null;
    safe += BLOB_ID_ALPHABET.charAt(idx);
  }
  return safe;
}
const BLOB_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/**
 * Reduce a publish failure to a bounded, locally generated description. Raw error text can embed HTTP response
 * bodies / status text from remote publishers, so it is never written to disk; only a known failure category and an
 * HTTP status parsed as digits are kept.
 */
export function describePublishFailure(e: unknown): { category: string; httpStatus?: number } {
  const msg = e instanceof Error ? e.message : '';
  const m = /HTTP (\d{3})(?!\d)/.exec(msg);
  const status = m ? Number(m[1]) : NaN;
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  let category = 'publish_failed';
  if (/requires on-chain Sui blob registration/.test(msg)) category = 'upload_relay_registration_required';
  else if (/all Walrus publishers failed/.test(msg)) category = 'all_publishers_failed';
  else if (/upload relay/i.test(msg)) category = 'upload_relay_failed';
  else if (/USD ceiling|price could not be fetched/.test(msg)) category = 'relay_tip_cap';
  else if (/epochs must be/.test(msg)) category = 'invalid_epochs';
  else if (/receipt batch anchor/.test(msg)) category = 'passki_anchor_failed';
  return { category, ...(httpStatus !== undefined ? { httpStatus } : {}) };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best effort */ }
}

function writePrivate(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Cross-process lock around queue rewrites (mkdir is atomic). Stale locks older than 60 s are broken. */
function withQueueLock<T>(lock: string, fn: () => T): T {
  for (let i = 0; i < 200; i++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      try { return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(lock).mtimeMs > 60_000) rmSync(lock, { recursive: true, force: true }); } catch { /* raced */ }
      sleepMs(25);
    }
  }
  throw new Error('receipt queue is locked by another process: ' + lock);
}

function parsePending(text: string): AgentReceiptEnvelope[] {
  const out: AgentReceiptEnvelope[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as AgentReceiptEnvelope;
      if (e && typeof e === 'object' && typeof e.receiptHash === 'string') out.push(e);
    } catch { /* skip corrupt line */ }
  }
  return out;
}

function readPendingLines(pending: string): string[] {
  if (!existsSync(pending)) return [];
  return readFileSync(pending, 'utf8').split('\n').filter((l) => l.trim() !== '');
}

/**
 * Append a signed receipt envelope to the agent's local pending queue ($0, no network). The envelope is verified
 * locally first so a corrupt or forged receipt never enters a batch.
 */
export async function enqueueAgentReceipt(agentName: string, envelope: AgentReceiptEnvelope, opts: ReceiptQueueOptions = {}): Promise<{ queuePath: string; pendingCount: number }> {
  const v = await verifyAgentReceipt(envelope, { online: false });
  if (!v.ok) throw new Error('refusing to queue an invalid receipt: ' + v.errors.join('; '));
  const p = receiptQueuePaths(agentName, opts);
  ensureDir(p.dir);
  return withQueueLock(p.lock, () => {
    const fd = openSync(p.pending, 'a', 0o600);
    try { appendFileSync(fd, JSON.stringify(envelope) + '\n'); } finally { closeSync(fd); }
    try { chmodSync(p.pending, 0o600); } catch { /* best effort */ }
    return { queuePath: p.pending, pendingCount: readPendingLines(p.pending).length };
  });
}

/** Read the pending (not yet flushed) signed receipts for an agent. */
export function readPendingReceipts(agentName: string, opts: ReceiptQueueOptions = {}): AgentReceiptEnvelope[] {
  const p = receiptQueuePaths(agentName, opts);
  if (!existsSync(p.pending)) return [];
  return parsePending(readFileSync(p.pending, 'utf8'));
}

/** Summarize the pending queue: count, $ spend queued, and estimated batch size. */
export async function receiptQueueStatus(agentName: string, opts: ReceiptQueueOptions & { suiUsdPrice?: number | null } = {}): Promise<PendingReceiptsStatus> {
  const p = receiptQueuePaths(agentName, opts);
  const lines = readPendingLines(p.pending);
  const receipts = parsePending(lines.join('\n'));
  const sums = await sumUsd(receipts, opts.suiUsdPrice);
  const times = receipts.map((e) => e.receipt?.timestamp).filter((t): t is string => typeof t === 'string').sort();
  const pendingBytes = receipts.length ? new TextEncoder().encode(JSON.stringify({ version: RECEIPT_BATCH_VERSION, receipts })).byteLength : 0;
  return {
    agent: p.agent,
    queuePath: p.pending,
    pendingCount: receipts.length,
    totalAmountUsd: sums.total,
    totalAmountUsdFormatted: formatUsd(sums.total) + (sums.unknown ? ' (+' + sums.unknown + ' receipt' + (sums.unknown === 1 ? '' : 's') + ' with unknown $ value)' : ''),
    unknownAmountCount: sums.unknown,
    pendingBytes,
    ...(times.length ? { oldestTimestamp: times[0], newestTimestamp: times[times.length - 1] } : {}),
  };
}

/** Remove exactly the snapshot lines from pending.jsonl; receipts appended meanwhile stay pending. */
function clearSnapshot(p: ReturnType<typeof receiptQueuePaths>, snapshot: string[]): number {
  return withQueueLock(p.lock, () => {
    const current = readPendingLines(p.pending);
    const remaining = current.slice(0, snapshot.length).join('\n') === snapshot.join('\n')
      ? current.slice(snapshot.length)
      : current.filter((l) => !snapshot.includes(l));
    const tmp = p.pending + '.tmp';
    writePrivate(tmp, remaining.length ? remaining.join('\n') + '\n' : '');
    renameSync(tmp, p.pending);
    return parsePending(remaining.join('\n')).length;
  });
}

/**
 * Flush the pending queue into ONE signed passki-receipt-batch/v1 bundle and publish it as ONE Walrus blob
 * (authenticated publisher, custom publisher, or upload relay via publishWalrusJson). On success the batch is
 * archived to flushed/<batchId>.json (with blobId) and exactly the flushed lines are removed from pending.jsonl.
 * dryRun signs and archives locally (flushed/<batchId>.dry-run.json) without publishing or touching the queue.
 * If publishing fails, the signed batch is archived locally (flushed/<batchId>.unpublished.json) and the queue is kept.
 */
export async function flushReceiptBatch(agentName: string, signer: ReceiptSigner, opts: FlushReceiptBatchOptions = {}): Promise<FlushReceiptBatchResult> {
  const p = receiptQueuePaths(agentName, opts);
  ensureDir(p.dir);
  const snapshot = withQueueLock(p.lock, () => readPendingLines(p.pending));
  const receipts = parsePending(snapshot.join('\n'));
  const base = {
    agent: p.agent,
    queuePath: p.pending,
    dryRun: opts.dryRun === true,
  };
  if (receipts.length === 0) {
    return { ...base, ok: true, batchId: null, receiptCount: 0, totalAmountUsd: 0, totalAmountUsdFormatted: '$0.00', unknownAmountCount: 0, bytes: 0, published: false, pendingAfter: 0 };
  }
  const batch = await signReceiptBatch(receipts, signer, { agentPalias: opts.agentPalias, suiUsdPrice: opts.suiUsdPrice, now: opts.now });
  const sums = await sumUsd(receipts, opts.suiUsdPrice);
  const body = JSON.stringify(batch);
  const bytes = new TextEncoder().encode(body).byteLength;
  ensureDir(p.flushedDir);

  let relayTipUsd: number | null | undefined;
  let relayTipUsdFormatted: string | undefined;
  let amortizedTipUsd: number | null | undefined;
  let amortizedTipUsdFormatted: string | undefined;
  if (opts.quoteRelayTip !== false) {
    try {
      const q = await quoteWalrusUploadRelayTip(bytes, {
        relayUrl: opts.relayUrl ?? opts.uploadRelayUrl ?? opts.uploadRelay?.relayUrl ?? walrusUploadRelayUrl(),
        receiptCount: receipts.length,
        suiUsdPrice: opts.suiUsdPrice,
        fetch: opts.fetch,
      });
      relayTipUsd = q.tipUsd;
      relayTipUsdFormatted = q.tipUsdFormatted;
      amortizedTipUsd = q.tipUsdPerReceipt;
      amortizedTipUsdFormatted = q.tipUsdPerReceiptFormatted;
    } catch { /* quoting is informational */ }
  }

  const common = {
    ...base,
    batchId: batch.batchId,
    receiptCount: receipts.length,
    totalAmountUsd: sums.total,
    totalAmountUsdFormatted: formatUsd(sums.total) + (sums.unknown ? ' (+' + sums.unknown + ' with unknown $ value)' : ''),
    unknownAmountCount: sums.unknown,
    merkleRoot: batch.merkleRoot,
    batchHash: batch.batchHash,
    bytes,
    batch,
    ...(relayTipUsd !== undefined ? { relayTipUsd, relayTipUsdFormatted } : {}),
    ...(amortizedTipUsd !== undefined ? { amortizedTipUsd, amortizedTipUsdFormatted } : {}),
  };

  if (opts.dryRun) {
    const archivePath = join(p.flushedDir, sanitizeReceiptBatchId(batch.batchId) + '.dry-run.json');
    writePrivate(archivePath, JSON.stringify(batch, null, 2) + '\n');
    return { ...common, ok: true, published: false, archivePath, pendingAfter: receipts.length };
  }

  if (opts.passkiAnchor) {
    let a: ReceiptBatchAnchorResponse;
    try {
      a = await anchorReceiptBatchOnPasski(batch, { passkiApi: opts.passkiApi, fetch: opts.fetch });
    } catch (e) {
      // describePublishFailure keeps only a locally generated category + an HTTP status re-parsed as digits.
      const error = e instanceof Error ? e.message : String(e);
      const archivePath = join(p.flushedDir, sanitizeReceiptBatchId(batch.batchId) + '.unpublished.json');
      writePrivate(archivePath, JSON.stringify({ ...batch, publishFailure: describePublishFailure(e) }, null, 2) + '\n');
      return { ...common, ok: false, published: false, anchored: false, archivePath, pendingAfter: readPendingReceipts(agentName, opts).length, error };
    }
    const archivePath = join(p.flushedDir, sanitizeReceiptBatchId(batch.batchId) + '.json');
    writePrivate(archivePath, JSON.stringify({
      ...batch,
      anchorUrl: a.anchorUrl,
      flushedAt: new Date().toISOString(),
    }, null, 2) + '\n');
    const pendingAfter = clearSnapshot(p, snapshot);
    return {
      ...common, ok: true, published: false, anchored: true, anchorUrl: a.anchorUrl,
      ...(a.anchoredAt ? { anchoredAt: a.anchoredAt } : {}),
      ...(a.walrusBlobId ? { walrusBlobId: a.walrusBlobId, blobId: a.walrusBlobId } : {}),
      archivePath, pendingAfter,
    };
  }

  let up: Awaited<ReturnType<typeof publishWalrusJson>>;
  try {
    up = await publishWalrusJson(batch, opts);
  } catch (e) {
    // The full error (which may quote remote HTTP responses) is returned to the caller but never written to disk.
    const error = e instanceof Error ? e.message : String(e);
    const archivePath = join(p.flushedDir, sanitizeReceiptBatchId(batch.batchId) + '.unpublished.json');
    writePrivate(archivePath, JSON.stringify({ ...batch, publishFailure: describePublishFailure(e) }, null, 2) + '\n');
    return { ...common, ok: false, published: false, archivePath, pendingAfter: readPendingReceipts(agentName, opts).length, error };
  }

  const archivePath = join(p.flushedDir, sanitizeReceiptBatchId(batch.batchId) + '.json');
  // Only an allowlist-rebuilt blob id from the HTTP publish response is archived (no raw URLs / response fields).
  const archivedBlobId = sanitizeArchiveBlobId(up.blobId);
  writePrivate(archivePath, JSON.stringify({ ...batch, ...(archivedBlobId ? { blobId: archivedBlobId } : {}), flushedAt: new Date().toISOString() }, null, 2) + '\n');

  // Remove exactly the snapshot lines; receipts appended while publishing stay pending.
  const pendingAfter = clearSnapshot(p, snapshot);

  return { ...common, ok: true, published: true, blobId: up.blobId, url: up.url, publisher: up.publisher, archivePath, pendingAfter };
}
