/**
 * Server-verified ML-DSA-65 receipt batch anchor (passki-receipt-batch/v1).
 *
 *   POST /api/receipts/batch          verify + anchor a signed receipt batch
 *   GET  /api/receipts/batch/:batchId fetch an anchored batch (public, CORS)
 *   GET  /api/receipts/agent/:name    latest anchored batch summaries for a palias (newest first)
 *
 * A batch is anchored only when every check passes (fail closed):
 *   1. strict size cap (256 KiB) and strict passki-receipt-batch/v1 schema,
 *   2. batchHash == SHA-256(canonical batch body), merkleRoot recomputed over the ordered receipt hashes,
 *   3. the ML-DSA-65 batch signature verifies over "Passki Walrus Agent Receipt Batch v1\n" + canonical body,
 *   4. every inner receipt's SHA-256 hash and ML-DSA-65 signature verify, signed by the batch signer,
 *   5. the batch signer is the ML-DSA-65 key bound (passki.pq) to agentPalias in the PQ name registry.
 *
 * Storage reuses the existing PASSKI_X402_HUB Durable Object binding (SQLite), on a dedicated
 * "receipt-batch-anchor" instance, so no new Cloudflare binding or migration is needed.
 *
 * Verification reuses the exact client logic (packages/passki-agent) so server and CLI can never disagree.
 */
import {
  mlDsa65PublicKeyToSuiAddress,
  parseMlDsa65SerializedSignature,
  verifySuiPersonalMessageMlDsa65,
} from '../sui-pq.js';

// ── Self-contained copies of the client receipt primitives ──────────────────
// Mirrors packages/passki-agent/src/walrus-receipts.ts (canonical JSON, receipt schema, envelope verification)
// and usd.ts (USDC asset detection), kept inside src/ so the Worker stays within the tsconfig rootDir.

const AGENT_RECEIPT_SIGNING_PREFIX = 'Passki Walrus Agent Payment Receipt v1\n';

interface AgentPaymentReceipt {
  version: 1;
  protocol: 'suipay' | 'x402';
  palias: string;
  agentAddress: string;
  scheme: 'ml-dsa-65';
  timestamp: string;
  url: string;
  method: string;
  challenge: unknown;
  paymentReceipt: unknown;
  txDigest: string;
  grantId?: string;
  accountId?: string;
  amount: string;
  asset: string;
  recipient: string;
}
interface AgentReceiptEnvelope {
  receipt: AgentPaymentReceipt;
  receiptHash: string;
  publicKey: string;
  signature: string;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canon(value, '$'));
}
function canon(v: unknown, path: string): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number at ' + path);
    return v;
  }
  if (typeof v === 'bigint') throw new Error('canonicalJson: bigint at ' + path);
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

async function sha256HexBytes(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sameJson(a: unknown, b: unknown): boolean {
  try { return canonicalJson(a) === canonicalJson(b); } catch { return false; }
}

const RECEIPT_KEYS = new Set(['version', 'protocol', 'palias', 'agentAddress', 'scheme', 'timestamp', 'url', 'method', 'challenge',
  'paymentReceipt', 'txDigest', 'grantId', 'accountId', 'amount', 'asset', 'recipient']);
const SUI_ADDR = /^0x[0-9a-f]{64}$/;

function normalizeAgentReceipt(input: unknown): { ok: true; receipt: AgentPaymentReceipt } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['receipt must be an object'] };
  const r = input as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!RECEIPT_KEYS.has(k)) errors.push('unknown field ' + k);
  if (r.version !== 1) errors.push('version must be 1');
  if (r.protocol !== 'suipay' && r.protocol !== 'x402') errors.push('protocol must be "suipay" or "x402"');
  if (r.scheme !== 'ml-dsa-65') errors.push('scheme must be "ml-dsa-65"');
  for (const k of ['palias', 'url', 'method', 'txDigest', 'amount', 'asset', 'recipient'] as const) {
    if (typeof r[k] !== 'string') errors.push(k + ' must be a string');
  }
  if (typeof r.agentAddress !== 'string' || !SUI_ADDR.test(r.agentAddress)) errors.push('agentAddress must be a lowercase 0x + 64 hex Sui address');
  if (typeof r.timestamp !== 'string' || Number.isNaN(Date.parse(r.timestamp))) errors.push('timestamp must be an ISO 8601 string');
  for (const k of ['grantId', 'accountId'] as const) if (r[k] !== undefined && typeof r[k] !== 'string') errors.push(k + ' must be a string');
  if (!('challenge' in r)) errors.push('challenge is required');
  if (!('paymentReceipt' in r)) errors.push('paymentReceipt is required');
  if (errors.length) return { ok: false, errors };
  const receipt: AgentPaymentReceipt = {
    version: 1,
    protocol: r.protocol as 'suipay' | 'x402',
    palias: r.palias as string,
    agentAddress: r.agentAddress as string,
    scheme: 'ml-dsa-65',
    timestamp: r.timestamp as string,
    url: r.url as string,
    method: r.method as string,
    challenge: r.challenge,
    paymentReceipt: r.paymentReceipt,
    txDigest: r.txDigest as string,
    ...(r.grantId !== undefined ? { grantId: r.grantId as string } : {}),
    ...(r.accountId !== undefined ? { accountId: r.accountId as string } : {}),
    amount: r.amount as string,
    asset: r.asset as string,
    recipient: r.recipient as string,
  };
  return { ok: true, receipt };
}

function parseAgentReceiptEnvelope(input: unknown): AgentReceiptEnvelope | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const e = input as Record<string, unknown>;
  if (!e.receipt || typeof e.receipt !== 'object' || typeof e.receiptHash !== 'string' || typeof e.publicKey !== 'string' || typeof e.signature !== 'string') return null;
  return { receipt: e.receipt as AgentPaymentReceipt, receiptHash: e.receiptHash, publicKey: e.publicKey, signature: e.signature };
}

/** Local verification of one inner receipt envelope (same checks as the client verifyAgentReceipt, offline). */
async function verifyAgentReceipt(input: unknown): Promise<{ errors: string[]; signerAddress?: string }> {
  const errors: string[] = [];
  const env = parseAgentReceiptEnvelope(input);
  if (!env) return { errors: ['not a receipt envelope ({ receipt, receiptHash, publicKey, signature })'] };
  const n = normalizeAgentReceipt(env.receipt);
  if (!n.ok) return { errors: n.errors.map((e) => 'receipt: ' + e) };
  if (!sameJson(n.receipt, env.receipt)) errors.push('receipt is not in normalized form');
  const receipt = n.receipt;
  const computed = await sha256HexBytes(canonicalJson(receipt));
  if (computed !== env.receiptHash.toLowerCase() || env.receiptHash !== env.receiptHash.toLowerCase()) errors.push('receiptHash does not match the canonical receipt');

  let signerAddress: string | undefined;
  const parsed = parseMlDsa65SerializedSignature(env.signature);
  if (!parsed) errors.push('signature is not a Sui ML-DSA-65 (0x07) serialized signature');
  else {
    signerAddress = parsed.address;
    const pk = fromBase64(env.publicKey);
    if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) errors.push('publicKey does not match the key inside the signature');
    else if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) errors.push('publicKey does not derive the signer address');
    try {
      verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(AGENT_RECEIPT_SIGNING_PREFIX + canonicalJson(receipt)), env.signature, receipt.agentAddress);
    } catch (e) {
      errors.push('signature invalid: ' + (e instanceof Error ? e.message : String(e)));
    }
    if (parsed.address !== receipt.agentAddress) errors.push('signer address differs from receipt.agentAddress');
  }
  return { errors, ...(signerAddress ? { signerAddress } : {}) };
}

function usdAssetKind(asset: string): 'USDC' | 'SUI' | null {
  const a = asset.trim();
  if (a.toUpperCase() === 'USDC') return 'USDC';
  if (a.toUpperCase() === 'SUI') return 'SUI';
  if (/::usdc::usdc$/i.test(a)) return 'USDC';
  if (/^(0x0*2)::sui::sui$/i.test(a)) return 'SUI';
  const lower = a.toLowerCase();
  if (lower === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' || lower === '0x036cbd53842c5426634e7929541ec2318f3dcf7e') return 'USDC';
  return null;
}

function usdcBaseUnitsToUsd(baseUnits: string): number {
  const s = String(baseUnits).trim();
  if (!/^\d+$/.test(s)) throw new RangeError('USDC base units must be a non-negative integer in base units');
  const n = BigInt(s);
  const frac = (n % 1_000_000n).toString().padStart(6, '0');
  let end = frac.length;
  while (end > 0 && frac.charAt(end - 1) === '0') end--;
  const f = frac.slice(0, end);
  return Number(f ? (n / 1_000_000n).toString() + '.' + f : (n / 1_000_000n).toString());
}

export const RECEIPT_BATCH_VERSION = 'passki-receipt-batch/v1';
export const RECEIPT_BATCH_SIGNING_PREFIX = 'Passki Walrus Agent Receipt Batch v1\n';
/** Strict request body cap for POST /api/receipts/batch. */
export const RECEIPT_BATCH_MAX_BODY_BYTES = 256 * 1024;
export const RECEIPT_BATCH_MAX_RECEIPTS = 1000;
/** Per-agent index keeps the latest N batch summaries. */
export const RECEIPT_BATCH_AGENT_INDEX_LIMIT = 50;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

// ── sanitizers (constant-alphabet reconstruction, linear loops) ─────────────

const BATCH_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzTZ0123456789-';
const LABEL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-';
const BLOB_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function rebuild(raw: string, alphabet: string): string | null {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = alphabet.indexOf(raw.charAt(i));
    if (idx < 0) return null;
    out += alphabet.charAt(idx);
  }
  return out;
}

/** rb-<16 chars of [0-9TZ]>-<16 lowercase hex>, rebuilt from a constant alphabet. */
export function sanitizeAnchorBatchId(input: unknown): string | null {
  if (typeof input !== 'string' || input.length !== 36) return null;
  if (!input.startsWith('rb-')) return null;
  for (let i = 3; i < 19; i++) {
    const c = input.charAt(i);
    if (!((c >= '0' && c <= '9') || c === 'T' || c === 'Z')) return null;
  }
  if (input.charAt(19) !== '-') return null;
  for (let i = 20; i < 36; i++) {
    const c = input.charAt(i);
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return null;
  }
  return rebuild(input, BATCH_ID_ALPHABET);
}

/** Accepts a bare label or <label>.passki.eth (optional leading @); returns the lowercase label or null. */
export function sanitizeAnchorPaliasLabel(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim().toLowerCase();
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  if (raw.length < 3 || raw.length > 63) return null;
  if (raw.startsWith('-') || raw.endsWith('-')) return null;
  const label = rebuild(raw, LABEL_ALPHABET);
  return label && label.length === raw.length ? label : null;
}

export function sanitizeAnchorBlobId(input: unknown): string | null {
  if (typeof input !== 'string' || input.length < 43 || input.length > 44) return null;
  return rebuild(input, BLOB_ID_ALPHABET);
}

// ── canonical form + Merkle root (identical to packages/passki-agent/src/receipt-batch.ts) ──

const HEX64 = '0123456789abcdef';
function isHex64(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 64) return false;
  for (let i = 0; i < 64; i++) if (HEX64.indexOf(s.charAt(i)) < 0) return false;
  return true;
}

export async function anchorMerkleRoot(receiptHashes: readonly string[]): Promise<string> {
  if (receiptHashes.length === 0) return sha256HexBytes('passki-receipt-batch/v1:empty');
  let level: string[] = [];
  for (const h of receiptHashes) {
    const hex = String(h).toLowerCase();
    if (!isHex64(hex)) throw new Error('receiptHash must be 64 lowercase hex characters');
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

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromBase64(s: string): Uint8Array | null {
  try { return Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0)); } catch { return null; }
}

const BATCH_KEYS = new Set(['version', 'batchId', 'createdAt', 'agentPalias', 'receiptCount', 'totalAmountUsd', 'merkleRoot', 'receipts',
  'batchHash', 'signerPublicKey', 'signature', 'signatureAlgorithm', 'stealth', 'paliasCommitment']);

/** Domain prefix of the salted palias commitment used for selective disclosure of stealth batches. */
export const STEALTH_REVEAL_DOMAIN = 'passki/stealth-receipt-reveal/v1:';
/**
 * Marker prefix stored in the existing agent_label column for stealth batches ("stealth:0x…"). It contains ':' which
 * no palias label can contain, so stealth batches are never listed by GET /api/receipts/agent/:name, and the table
 * schema is unchanged (no migration).
 */
export const STEALTH_LABEL_PREFIX = 'stealth:';

/** Canonical palias for commitments: lowercase, no leading @, <label>.passki.eth. */
export function canonicalCommitmentPalias(input: unknown): string | null {
  const label = sanitizeAnchorPaliasLabel(input);
  return label ? label + '.passki.eth' : null;
}

/** Hex SHA-256 of "passki/stealth-receipt-reveal/v1:" + palias + ":" + salt (palias canonicalized). */
export async function computeStealthPaliasCommitment(palias: string, salt: string): Promise<string> {
  const p = canonicalCommitmentPalias(palias);
  if (!p) throw new Error('invalid palias');
  return sha256HexBytes(STEALTH_REVEAL_DOMAIN + p + ':' + salt);
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface VerifiedReceiptBatch {
  ok: true;
  batchId: string;
  agentLabel: string;
  agentPalias: string;
  batchHash: string;
  merkleRoot: string;
  receiptCount: number;
  totalAmountUsd: number;
  signerAddress: string;
  batch: Record<string, unknown>;
  /** True for stealth batches (stealth: true, no agentPalias): verified against signerPublicKey only. */
  stealth: boolean;
  paliasCommitment?: string;
}
export interface RejectedReceiptBatch { ok: false; status: 400 | 401 | 403; error: string; details?: string[] }

/** Cryptographic + schema verification of a batch (no registry lookup). */
/** Recourse evidence check: verify one ML-DSA-65 signed payment receipt and extract its $ facts. */
export async function verifyReceiptEvidenceForRecourse(input: unknown): Promise<
  | { ok: true; receiptHash: string; signerAddress: string; agentAddress: string; txDigest: string; timestamp: string; palias: string; recipient: string; amountMicroUsd: number | null }
  | { ok: false; errors: string[] }
> {
  const r = await verifyAgentReceipt(input);
  if (r.errors.length || !r.signerAddress) return { ok: false, errors: r.errors.length ? r.errors : ['receipt signer missing'] };
  const env = parseAgentReceiptEnvelope(input)!;
  let amountMicroUsd: number | null = null;
  if (usdAssetKind(String(env.receipt.asset ?? '')) === 'USDC') {
    try { amountMicroUsd = Math.round(usdcBaseUnitsToUsd(env.receipt.amount) * 1_000_000); } catch { amountMicroUsd = null; }
  }
  return {
    ok: true, receiptHash: env.receiptHash.toLowerCase(), signerAddress: r.signerAddress, agentAddress: String(env.receipt.agentAddress ?? '').toLowerCase(), txDigest: String(env.receipt.txDigest ?? ''),
    timestamp: String(env.receipt.timestamp ?? ''), palias: String(env.receipt.palias ?? ''), recipient: String(env.receipt.recipient ?? ''), amountMicroUsd,
  };
}

export async function verifyReceiptBatchForAnchor(input: unknown): Promise<VerifiedReceiptBatch | RejectedReceiptBatch> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, status: 400, error: 'body must be a passki-receipt-batch/v1 JSON object' };
  const b = input as Record<string, unknown>;
  const schema: string[] = [];
  for (const k of Object.keys(b)) if (!BATCH_KEYS.has(k)) schema.push('unknown field');
  if (b.version !== RECEIPT_BATCH_VERSION) schema.push('version must be "passki-receipt-batch/v1"');
  const batchId = sanitizeAnchorBatchId(b.batchId);
  if (!batchId) schema.push('batchId must match rb-<16 chars of 0-9TZ>-<16 lowercase hex>');
  if (typeof b.createdAt !== 'string' || b.createdAt.length > 40 || Number.isNaN(Date.parse(b.createdAt))) schema.push('createdAt must be an ISO 8601 string');
  const stealth = b.stealth === true;
  if (b.stealth !== undefined && b.stealth !== true) schema.push('stealth must be true when present');
  let agentLabel: string | null = null;
  if (stealth) {
    if (b.agentPalias !== undefined && b.agentPalias !== '') schema.push('stealth batches must omit agentPalias (or leave it empty)');
    if (b.paliasCommitment !== undefined && !isHex64(b.paliasCommitment)) schema.push('paliasCommitment must be 64 lowercase hex characters');
  } else {
    if (b.paliasCommitment !== undefined) schema.push('paliasCommitment is only allowed on stealth batches');
    agentLabel = sanitizeAnchorPaliasLabel(b.agentPalias);
    if (!agentLabel) schema.push('agentPalias must be a .passki.eth palias (label or <label>.passki.eth)');
  }
  if (typeof b.totalAmountUsd !== 'number' || !Number.isFinite(b.totalAmountUsd) || b.totalAmountUsd < 0) schema.push('totalAmountUsd must be a non-negative number');
  if (!isHex64(b.merkleRoot)) schema.push('merkleRoot must be 64 lowercase hex characters');
  if (!isHex64(b.batchHash)) schema.push('batchHash must be 64 lowercase hex characters');
  if (b.signatureAlgorithm !== 'ML-DSA-65') schema.push('signatureAlgorithm must be "ML-DSA-65"');
  if (typeof b.signerPublicKey !== 'string' || b.signerPublicKey.length > 2700) schema.push('signerPublicKey must be a base64 string');
  if (typeof b.signature !== 'string' || b.signature.length > 7100) schema.push('signature must be a base64 string');
  if (!Array.isArray(b.receipts) || b.receipts.length === 0) schema.push('receipts must be a non-empty array');
  else if (b.receipts.length > RECEIPT_BATCH_MAX_RECEIPTS) schema.push('receipts must contain at most ' + RECEIPT_BATCH_MAX_RECEIPTS + ' entries');
  if (schema.length) return { ok: false, status: 400, error: 'invalid receipt batch', details: schema };

  const receipts = b.receipts as AgentReceiptEnvelope[];
  if (b.receiptCount !== receipts.length) return { ok: false, status: 400, error: 'receiptCount does not match receipts.length' };

  let canonical = '';
  try {
    canonical = canonicalJson({
      version: b.version,
      batchId: b.batchId,
      createdAt: b.createdAt,
      ...(b.agentPalias !== undefined ? { agentPalias: b.agentPalias } : {}),
      ...(b.stealth !== undefined ? { stealth: b.stealth } : {}),
      ...(b.paliasCommitment !== undefined ? { paliasCommitment: b.paliasCommitment } : {}),
      receiptCount: b.receiptCount,
      totalAmountUsd: b.totalAmountUsd,
      merkleRoot: b.merkleRoot,
      receipts: b.receipts,
    });
  } catch {
    return { ok: false, status: 400, error: 'batch body is not canonicalizable' };
  }
  const computedBatchHash = await sha256HexBytes(canonical);
  if (computedBatchHash !== b.batchHash) return { ok: false, status: 400, error: 'batchHash does not match the canonical batch body' };

  const hashes = receipts.map((e) => (e && typeof e === 'object' && typeof e.receiptHash === 'string' ? e.receiptHash : ''));
  let root: string;
  try { root = await anchorMerkleRoot(hashes); } catch { return { ok: false, status: 400, error: 'merkleRoot cannot be computed: a receiptHash is malformed' }; }
  if (root !== b.merkleRoot) return { ok: false, status: 400, error: 'merkleRoot does not match the ordered receipt hashes' };

  // USDC totals are exact: recompute so a signer cannot misreport the batch $ total.
  if (receipts.every((e) => e && typeof e === 'object' && e.receipt && usdAssetKind(String(e.receipt.asset ?? '')) === 'USDC')) {
    let total = 0;
    try { for (const e of receipts) total += usdcBaseUnitsToUsd(e.receipt.amount); } catch { return { ok: false, status: 400, error: 'a receipt amount is invalid' }; }
    if (Math.abs(Math.round(total * 1e9) / 1e9 - (b.totalAmountUsd as number)) > 1e-9) return { ok: false, status: 400, error: 'totalAmountUsd does not match the sum of the receipt amounts' };
  }

  const parsed = parseMlDsa65SerializedSignature(b.signature as string);
  if (!parsed) return { ok: false, status: 401, error: 'batch signature is not a Sui ML-DSA-65 (0x07) serialized signature' };
  const pk = fromBase64(b.signerPublicKey as string);
  if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) {
    return { ok: false, status: 401, error: 'signerPublicKey does not match the key inside the batch signature' };
  }
  if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) return { ok: false, status: 401, error: 'signerPublicKey does not derive the signer address' };
  try {
    verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(RECEIPT_BATCH_SIGNING_PREFIX + canonical), b.signature as string, parsed.address);
  } catch {
    return { ok: false, status: 401, error: 'batch ML-DSA-65 signature is invalid' };
  }

  const innerErrors: string[] = [];
  for (let i = 0; i < receipts.length; i++) {
    const r = await verifyAgentReceipt(receipts[i]);
    const errs = [...r.errors];
    if (r.signerAddress && r.signerAddress !== parsed.address) errs.push('receipt signer differs from the batch signer');
    if (stealth) {
      const rc = receipts[i] && typeof receipts[i] === 'object' ? receipts[i].receipt : undefined;
      if (!rc || typeof rc !== 'object') errs.push('receipt missing');
      else {
        // A stealth batch must never carry the main palias, and every receipt must name the stealth address
        // derived from the batch signerPublicKey (nobody can anchor receipts under someone else's address).
        if (rc.palias !== '') errs.push('stealth receipts must have an empty palias');
        if (rc.agentAddress !== parsed.address) errs.push('receipt.agentAddress is not the stealth address derived from signerPublicKey');
      }
    }
    if (errs.length) innerErrors.push('receipt[' + i + ']: ' + errs.join('; '));
  }
  if (innerErrors.length) return { ok: false, status: 401, error: 'one or more inner receipts failed verification', details: innerErrors.slice(0, 20) };

  return {
    ok: true,
    batchId: batchId!,
    agentLabel: stealth ? '' : agentLabel!,
    agentPalias: stealth ? '' : agentLabel! + '.passki.eth',
    stealth,
    ...(stealth && typeof b.paliasCommitment === 'string' ? { paliasCommitment: b.paliasCommitment } : {}),
    batchHash: computedBatchHash,
    merkleRoot: root,
    receiptCount: receipts.length,
    totalAmountUsd: b.totalAmountUsd as number,
    signerAddress: parsed.address,
    batch: b,
  };
}

// ── storage ─────────────────────────────────────────────────────────────────

export interface AnchoredBatchRecord {
  batchId: string;
  agentLabel: string;
  agentPalias: string;
  batchHash: string;
  merkleRoot: string;
  receiptCount: number;
  totalAmountUsd: number;
  anchoredAt: string;
  walrusBlobId: string | null;
  batch: Record<string, unknown>;
  /** 'stealth' for stealth batches; absent/'bound' for palias-bound batches. */
  mode?: 'bound' | 'stealth';
  /** Stealth batches only: the stealth ML-DSA-65 address that signed the batch. */
  stealthAddress?: string | null;
  /** Stealth batches only: salted commitment to the owning palias, if the agent chose to attach one. */
  paliasCommitment?: string | null;
}

export interface ReceiptBatchAnchorStore {
  get(batchId: string): Promise<AnchoredBatchRecord | null>;
  /** Atomically insert unless the batchId exists. Returns the existing record on conflict. */
  insert(record: AnchoredBatchRecord): Promise<{ inserted: boolean; existing: AnchoredBatchRecord | null }>;
  setWalrusBlobId(batchId: string, blobId: string): Promise<void>;
  listByAgent(agentLabel: string, limit: number): Promise<AnchoredBatchRecord[]>;
}

/** In-memory store (tests / fallback). */
export function createMemoryReceiptBatchStore(): ReceiptBatchAnchorStore {
  const byId = new Map<string, AnchoredBatchRecord>();
  return {
    async get(id) { const r = byId.get(id); return r ? structuredClone(r) : null; },
    async insert(record) {
      const ex = byId.get(record.batchId);
      if (ex) return { inserted: false, existing: structuredClone(ex) };
      byId.set(record.batchId, structuredClone(record));
      return { inserted: true, existing: null };
    },
    async setWalrusBlobId(id, blobId) { const r = byId.get(id); if (r) r.walrusBlobId = blobId; },
    async listByAgent(label, limit) {
      return [...byId.values()].filter((r) => r.agentLabel === label)
        .sort((a, b) => (a.anchoredAt < b.anchoredAt ? 1 : a.anchoredAt > b.anchoredAt ? -1 : 0)).slice(0, limit).map((r) => structuredClone(r));
    },
  };
}

export interface ReceiptBatchAnchorDeps {
  store: ReceiptBatchAnchorStore | null;
  /** Registered ML-DSA-65 address (passki.pq) for a label: { claimed, pqAddress }. */
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  walrusPublisherUrl?: string;
  walrusPublisherToken?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, 'cache-control': 'no-store', ...extra } });
}

function verifyUrl(origin: string, batchId: string): string {
  return origin + '/api/receipts/batch/' + batchId;
}

function isStealthRecord(r: AnchoredBatchRecord): boolean {
  return r.mode === 'stealth';
}

/** Public stealth metadata (never contains a palias). */
function stealthMeta(r: AnchoredBatchRecord) {
  return {
    mode: 'stealth' as const,
    bound: false,
    verified: true,
    stealthAddress: r.stealthAddress ?? String((r.batch as { receipts?: Array<{ receipt?: { agentAddress?: unknown } }> }).receipts?.[0]?.receipt?.agentAddress ?? ''),
    ...(r.paliasCommitment ? { paliasCommitment: r.paliasCommitment } : {}),
  };
}

function summary(r: AnchoredBatchRecord, origin: string) {
  return {
    batchId: r.batchId,
    receiptCount: r.receiptCount,
    totalAmountUsd: r.totalAmountUsd,
    merkleRoot: r.merkleRoot,
    batchHash: r.batchHash,
    anchoredAt: r.anchoredAt,
    ...(r.walrusBlobId ? { walrusBlobId: r.walrusBlobId } : {}),
    verifyUrl: verifyUrl(origin, r.batchId),
  };
}

/** Read the body with a hard byte cap, even when Content-Length is absent or lies. */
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

async function mirrorToWalrus(deps: ReceiptBatchAnchorDeps, batch: unknown): Promise<string | null> {
  let base = deps.walrusPublisherUrl?.trim() ?? '';
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!base) return null;
  let url: URL;
  try { url = new URL(base); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const f = deps.fetch ?? fetch;
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (deps.walrusPublisherToken?.trim()) headers.authorization = 'Bearer ' + deps.walrusPublisherToken.trim();
    const res = await f(base + '/v1/blobs?epochs=5', {
      method: 'PUT', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null) as { newlyCreated?: { blobObject?: { blobId?: unknown } }; alreadyCertified?: { blobId?: unknown } } | null;
    return sanitizeAnchorBlobId(j?.newlyCreated?.blobObject?.blobId ?? j?.alreadyCertified?.blobId);
  } catch {
    return null;
  }
}

export async function handleReceiptBatchAnchorPost(req: Request, deps: ReceiptBatchAnchorDeps): Promise<Response> {
  const origin = new URL(req.url).origin;
  const bytes = await readCappedBody(req, RECEIPT_BATCH_MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: 'receipt batch exceeds the ' + RECEIPT_BATCH_MAX_BODY_BYTES / 1024 + ' KiB limit' }, 413);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return json({ ok: false, error: 'body must be valid JSON' }, 400); }

  const v = await verifyReceiptBatchForAnchor(body);
  if (!v.ok) return json({ ok: false, error: v.error, ...(v.details ? { details: v.details } : {}) }, v.status);

  if (!v.stealth) {
    let reg: { claimed: boolean; pqAddress: string | null };
    try { reg = await deps.lookupPq(v.agentLabel); } catch { return json({ ok: false, error: 'PQ name registry unavailable' }, 503); }
    if (!reg.claimed || !reg.pqAddress) return json({ ok: false, error: 'agentPalias has no registered ML-DSA-65 key' }, 403);
    if (reg.pqAddress.toLowerCase() !== v.signerAddress.toLowerCase()) return json({ ok: false, error: 'batch signer is not the ML-DSA-65 key bound to agentPalias' }, 403);
  }

  if (!deps.store) return json({ ok: false, error: 'receipt batch anchor storage unavailable' }, 503);
  const store = deps.store;

  const existing = await store.get(v.batchId);
  const respond = (r: AnchoredBatchRecord, status: number, idempotent: boolean) => isStealthRecord(r)
    ? json({ ok: true, ...summary(r, origin), ...stealthMeta(r), idempotent }, status)
    : json({ ok: true, ...summary(r, origin), agentPalias: r.agentPalias, idempotent }, status);

  // A batchId can never switch modes or commitments on an idempotent re-post.
  const sameAnchor = (r: AnchoredBatchRecord) => r.batchHash === v.batchHash && isStealthRecord(r) === v.stealth;

  if (existing) {
    if (sameAnchor(existing)) return respond(existing, 200, true);
    return json({ ok: false, error: 'batchId already anchored with a different batchHash', batchId: v.batchId }, 409);
  }

  const record: AnchoredBatchRecord = {
    batchId: v.batchId, agentLabel: v.agentLabel, agentPalias: v.agentPalias, batchHash: v.batchHash, merkleRoot: v.merkleRoot,
    receiptCount: v.receiptCount, totalAmountUsd: v.totalAmountUsd, anchoredAt: (deps.now?.() ?? new Date()).toISOString(),
    walrusBlobId: null, batch: v.batch,
    ...(v.stealth ? { mode: 'stealth' as const, stealthAddress: v.signerAddress.toLowerCase(), paliasCommitment: v.paliasCommitment ?? null } : {}),
  };
  const ins = await store.insert(record);
  if (!ins.inserted) {
    const ex = ins.existing;
    if (ex && sameAnchor(ex)) return respond(ex, 200, true);
    return json({ ok: false, error: 'batchId already anchored with a different batchHash', batchId: v.batchId }, 409);
  }

  const blobId = await mirrorToWalrus(deps, v.batch);
  if (blobId) {
    try { await store.setWalrusBlobId(v.batchId, blobId); record.walrusBlobId = blobId; } catch { /* best effort */ }
  }
  return respond(record, 201, false);
}

export async function handleReceiptBatchAnchorGet(req: Request, rawBatchId: string, deps: Pick<ReceiptBatchAnchorDeps, 'store'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  let decoded = rawBatchId;
  try { decoded = decodeURIComponent(rawBatchId); } catch { return json({ ok: false, error: 'invalid batchId' }, 400); }
  const batchId = sanitizeAnchorBatchId(decoded);
  if (!batchId) return json({ ok: false, error: 'invalid batchId' }, 400);
  if (!deps.store) return json({ ok: false, error: 'receipt batch anchor storage unavailable' }, 503);
  const r = await deps.store.get(batchId);
  if (!r) return json({ ok: false, error: 'receipt batch not found', batchId }, 404);
  if (isStealthRecord(r)) {
    return json({
      ok: true,
      batch: r.batch,
      ...stealthMeta(r),
      anchoredAt: r.anchoredAt,
      ...(r.walrusBlobId ? { walrusBlobId: r.walrusBlobId } : {}),
      verifyUrl: verifyUrl(origin, batchId),
    }, 200, { 'cache-control': 'public, max-age=30' });
  }
  return json({
    ok: true,
    batch: r.batch,
    agentPalias: r.agentPalias,
    anchoredAt: r.anchoredAt,
    ...(r.walrusBlobId ? { walrusBlobId: r.walrusBlobId } : {}),
    verifyUrl: verifyUrl(origin, batchId),
  }, 200, { 'cache-control': 'public, max-age=30' });
}

export async function handleReceiptBatchAgentList(req: Request, rawName: string, deps: Pick<ReceiptBatchAnchorDeps, 'store'>): Promise<Response> {
  const origin = new URL(req.url).origin;
  let decoded = rawName;
  try { decoded = decodeURIComponent(rawName); } catch { return json({ ok: false, error: 'invalid palias' }, 400); }
  const label = sanitizeAnchorPaliasLabel(decoded);
  if (!label) return json({ ok: false, error: 'invalid palias (use a label or <label>.passki.eth)' }, 400);
  if (!deps.store) return json({ ok: false, error: 'receipt batch anchor storage unavailable' }, 503);
  const rows = await deps.store.listByAgent(label, RECEIPT_BATCH_AGENT_INDEX_LIMIT);
  return json({
    ok: true,
    palias: label + '.passki.eth',
    count: rows.length,
    batches: rows.map((r) => summary(r, origin)),
  }, 200, { 'cache-control': 'public, max-age=15' });
}

export const STEALTH_DISCLOSURE_MAX_BODY_BYTES = 8 * 1024;
const SALT_RE = /^[A-Za-z0-9_-]{16,256}$/;

/**
 * POST /api/receipts/verify-disclosure  { batchId?, paliasCommitment?, palias, salt } -> { ok, valid }
 *
 * Stateless selective disclosure check: recomputes the salted commitment and compares it with the commitment stored
 * for the stealth batch (or the supplied paliasCommitment). The revealed palias and salt are never stored or echoed.
 */
export async function handleStealthDisclosureVerify(req: Request, deps: Pick<ReceiptBatchAnchorDeps, 'store'>): Promise<Response> {
  const bytes = await readCappedBody(req, STEALTH_DISCLOSURE_MAX_BODY_BYTES);
  if (bytes === null) return json({ ok: false, error: 'disclosure request too large' }, 413);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return json({ ok: false, error: 'body must be valid JSON' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'body must be a JSON object' }, 400);
  const b = body as Record<string, unknown>;
  const palias = canonicalCommitmentPalias(b.palias);
  if (!palias) return json({ ok: false, error: 'palias must be a .passki.eth palias' }, 400);
  if (typeof b.salt !== 'string' || !SALT_RE.test(b.salt)) return json({ ok: false, error: 'salt must be 16-256 chars of [A-Za-z0-9_-]' }, 400);
  let expected: string | null = null;
  let batchId: string | null = null;
  if (b.batchId !== undefined) {
    batchId = sanitizeAnchorBatchId(b.batchId);
    if (!batchId) return json({ ok: false, error: 'invalid batchId' }, 400);
    if (!deps.store) return json({ ok: false, error: 'receipt batch anchor storage unavailable' }, 503);
    const r = await deps.store.get(batchId);
    if (!r) return json({ ok: false, error: 'receipt batch not found', batchId }, 404);
    if (!isStealthRecord(r)) return json({ ok: true, valid: false, batchId, reason: 'batch is not a stealth batch' }, 200);
    expected = r.paliasCommitment ?? null;
    if (!expected) return json({ ok: true, valid: false, batchId, reason: 'stealth batch has no paliasCommitment' }, 200);
    if (b.paliasCommitment !== undefined && b.paliasCommitment !== expected) {
      return json({ ok: true, valid: false, batchId, reason: 'paliasCommitment does not match the anchored batch' }, 200);
    }
  } else if (typeof b.paliasCommitment === 'string' && isHex64(b.paliasCommitment)) {
    expected = b.paliasCommitment;
  } else {
    return json({ ok: false, error: 'batchId or paliasCommitment is required' }, 400);
  }
  const computed = await computeStealthPaliasCommitment(palias, b.salt);
  const valid = timingSafeEqualHex(computed, expected);
  return json({ ok: true, valid, ...(batchId ? { batchId } : {}), mode: 'stealth', stored: false }, 200);
}

export function receiptBatchAnchorOptions(): Response {
  return new Response(null, { status: 204, headers: CORS });
}
