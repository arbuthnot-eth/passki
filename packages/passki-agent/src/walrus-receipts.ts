/**
 * Walrus agent payment receipts: an ML-DSA-65 signed, content-addressed log of every SuiPay / x402 micropayment
 * an agent (a "palias": a payment alias such as juno-agent.passki.eth) makes.
 *
 *   receipt  = canonical JSON of { version, protocol, palias, agentAddress, scheme, timestamp, url, method,
 *              challenge, paymentReceipt, txDigest, grantId?, accountId?, amount, asset, recipient }
 *   envelope = { receipt, receiptHash: sha256(canonical receipt), publicKey, signature }
 *
 * The agent signs the domain-separated message "Passki Walrus Agent Payment Receipt v1\n" + canonical receipt as a
 * Sui personal message, so the signature is a standard flag-0x07 ML-DSA-65 serialized signature that
 * https://passki.xyz/api/pq/verify also accepts. The envelope is stored on Walrus; anyone can fetch it by blob id,
 * recompute the hash, check the signature, and (online) check that the signer is the key bound to the palias.
 *
 * Only public material is ever written: the receipt, its hash, the public key and the signature.
 */
import {
  mlDsa65PublicKeyToSuiAddress,
  parseMlDsa65SerializedSignature,
  verifySuiPersonalMessageMlDsa65,
} from '../../../src/sui-pq.js';
import {
  enforceUsdCap,
  fetchSuiUsdPrice,
  formatSuiAmount,
  formatUsd,
  suiMistToUsd,
} from './usd.js';

export const AGENT_RECEIPT_VERSION = 1 as const;
export const AGENT_RECEIPT_SCHEME = 'ml-dsa-65' as const;
/** Domain separator prepended to the canonical receipt before signing. */
export const AGENT_RECEIPT_SIGNING_PREFIX = 'Passki Walrus Agent Payment Receipt v1\n';

/**
 * Legacy mainnet Walrus publishers (same list as src/client/walrus.ts), tried in order.
 * Note: Walrus does not operate a public unauthenticated mainnet publisher
 * (https://docs.wal.app/docs/network-reference). For mainnet uploads, configure a private
 * authenticated publisher via PASSKI_WALRUS_PUBLISHER (+ optional PASSKI_WALRUS_PUBLISHER_TOKEN)
 * or --walrus-publisher, or upload the returned signed envelope via the Walrus upload relay / SDK.
 */
export const WALRUS_PUBLISHERS_MAINNET: readonly string[] = [
  'https://publisher.mainnet.walrus.mirai.cloud',
  'https://publisher.walrus-mainnet.h2o-nodes.com',
  'https://walrus-publisher.stakely.io',
];
/**
 * Verified-live mainnet Walrus aggregators from https://docs.wal.app/operators.json
 * (same operators as src/client/walrus.ts), raced via Promise.any.
 */
export const WALRUS_AGGREGATORS_MAINNET: readonly string[] = [
  'https://aggregator.walrus-mainnet.walrus.space',
  'https://aggregator.walrus-mainnet.h2o-nodes.com',
  'https://aggregator.mainnet.walrus.mirai.cloud',
  'https://walrus-aggregator.stakely.io',
  'https://walrus-mainnet-aggregator.nami.cloud',
  'https://sui-walrus-mainnet-aggregator.bwarelabs.com',
];
/** Official Mysten Labs Walrus mainnet upload relay (tip-funded). */
export const WALRUS_UPLOAD_RELAY_MAINNET = 'https://upload-relay.mainnet.walrus.space';
export const DEFAULT_WALRUS_EPOCHS = 5;
export const DEFAULT_RECEIPT_API = 'https://passki.xyz';

export type AgentReceiptProtocol = 'suipay' | 'x402';

export interface AgentPaymentReceipt {
  version: 1;
  protocol: AgentReceiptProtocol;
  /** The agent's palias (handle), e.g. juno-agent.passki.eth; '' when the agent has no name yet. */
  palias: string;
  /** The agent's post-quantum Sui address (lowercase 0x + 64 hex). */
  agentAddress: string;
  scheme: 'ml-dsa-65';
  /** ISO 8601 time the payment completed. */
  timestamp: string;
  url: string;
  method: string;
  /** The 402 challenge: SuiPay MPP parameters (WWW-Authenticate) or x402 payment requirements. */
  challenge: unknown;
  /** The server's Payment-Receipt (SuiPay) or PAYMENT-RESPONSE (x402) receipt, decoded when possible. */
  paymentReceipt: unknown;
  txDigest: string;
  grantId?: string;
  accountId?: string;
  /** Amount in base units, decimal string. */
  amount: string;
  asset: string;
  recipient: string;
}

export interface AgentReceiptEnvelope {
  receipt: AgentPaymentReceipt;
  /** Lowercase hex SHA-256 of the canonical receipt JSON. */
  receiptHash: string;
  /** Base64 1952-byte ML-DSA-65 public key of the signer. */
  publicKey: string;
  /** Base64 Sui ML-DSA-65 serialized signature (flag 0x07) over the domain-separated canonical receipt. */
  signature: string;
}

export type WalrusUploadRelayTipConfig =
  | { kind: 'no_tip'; relayUrl: string }
  | { kind: 'const'; relayUrl: string; address: string; amountMist: bigint }
  | { kind: 'linear'; relayUrl: string; address: string; baseMist: bigint; perKibMist: bigint };

export interface WalrusUploadRelayTipQuote {
  relayUrl: string;
  tipConfig: WalrusUploadRelayTipConfig;
  unencodedBytes: number;
  encodedBytes: number;
  encodedBytesEstimated: boolean;
  tipMist: bigint;
  tipSui: string;
  suiUsdPrice: number | null;
  tipUsd: number | null;
  /** Human-readable US dollar amount (e.g. "$0.00 (no tip)", "~$0.0001 (0.00000256 SUI)"). */
  tipUsdFormatted: string;
  /** Number of receipts sharing this blob (when opts.receiptCount was given). */
  receiptCount?: number;
  /** Amortized relay tip per receipt in US dollars ($) when receiptCount was given. */
  tipUsdPerReceipt?: number | null;
  /** Human-readable amortized tip per receipt (e.g. "~$0.0000016 per receipt (1000 receipts)"). */
  tipUsdPerReceiptFormatted?: string;
}

export interface WalrusUploadRelayRegistration {
  blobId: string;
  /** Base58 Sui transaction digest that registered the blob & paid the relay tip (required when relay requires a tip). */
  txId?: string;
  /** 32-byte nonce as URL-safe base64 without padding (required when relay requires a tip). */
  nonce?: string;
  /** Optional Sui object ID (0x + 64 hex) when storing a deletable blob. */
  deletableBlobObject?: string;
  /** Encoding type (defaults to RS2). */
  encodingType?: 'RS2';
}

export interface WalrusUploadRelayOptions {
  /** Upload relay base URL. Defaults to PASSKI_WALRUS_UPLOAD_RELAY or https://upload-relay.mainnet.walrus.space. */
  relayUrl?: string;
  /** Optional max relay tip cap in US dollars ($). Fails closed if exceeded or SUI/USD price is unavailable. */
  maxTipUsd?: number | string;
  /** Pre-registered blob metadata (blobId + tip txId + nonce) to upload directly via POST /v1/blob-upload-relay. */
  registration?: WalrusUploadRelayRegistration;
  /**
   * Optional callback that registers the blob on Sui (paying WAL storage + SUI relay tip) and returns
   * { blobId, txId, nonce, deletableBlobObject? } for POST /v1/blob-upload-relay.
   */
  registerBlob?: (ctx: {
    bytes: Uint8Array;
    epochs: number;
    tipConfig: WalrusUploadRelayTipConfig;
    tipQuote: WalrusUploadRelayTipQuote;
  }) => Promise<WalrusUploadRelayRegistration>;
  /** Optional SUI/USD spot price override (tests / callers that already fetched it). */
  suiUsdPrice?: number | null;
}

export interface WalrusUploadRelayResult {
  blobId: string;
  relayUrl: string;
  url: string;
  confirmationCertificate: unknown;
  tipMist: bigint;
  tipUsd: number | null;
  tipUsdFormatted: string;
}

export type WalrusReceiptOption =
  | boolean
  | {
      /**
       * 'publish' (default): store each signed receipt as its own Walrus blob right away.
       * 'queue': sign the receipt and append it to the local $0 pending queue (~/.passki/receipts/<agent>/pending.jsonl)
       * for a later batched flush (passki-receipt-batch/v1).
       * 'log': do not sign each receipt. One signature covers a whole window of them (passki-receipt-log/v1), and only
       * that signed summary is posted to passki.xyz.
       */
      mode?: 'publish' | 'queue' | 'log';
      /** Queue root for mode 'queue' (default PASSKI_RECEIPT_QUEUE_DIR or ~/.passki/receipts). */
      queueDir?: string;
      publisherUrl?: string;
      publisherToken?: string;
      aggregatorUrl?: string;
      epochs?: number;
      /** Walrus mainnet upload relay URL (or true for https://upload-relay.mainnet.walrus.space). */
      uploadRelayUrl?: string;
      /** Optional max relay tip cap in US dollars ($). */
      maxTipUsd?: number | string;
      /** Full upload-relay configuration (pre-registered blob or registerBlob hook). */
      uploadRelay?: WalrusUploadRelayOptions;
    };

export interface WalrusReceiptConfig {
  /** 'queue' signs + queues locally at $0 instead of publishing each receipt (see WalrusReceiptOption). */
  mode?: 'publish' | 'queue' | 'log';
  queueDir?: string;
  publisherUrl?: string;
  /** Optional Bearer token for an authenticated mainnet publisher (or PASSKI_WALRUS_PUBLISHER_TOKEN). */
  publisherToken?: string;
  aggregatorUrl?: string;
  epochs?: number;
  /** Walrus upload relay base URL (or PASSKI_WALRUS_UPLOAD_RELAY). */
  uploadRelayUrl?: string;
  /** Optional max relay tip cap in US dollars ($). */
  maxTipUsd?: number | string;
  /** Full upload-relay configuration (pre-registered blob or registerBlob hook). */
  uploadRelay?: WalrusUploadRelayOptions;
}

/** What the opt-in hook reports back on a paid fetch. */
export interface WalrusReceiptRecord {
  ok: boolean;
  blobId?: string;
  /** True when the signed receipt was queued locally ($0) instead of published. */
  queued?: boolean;
  /** Pending queue file the receipt was appended to (mode 'queue'). */
  queuePath?: string;
  /** Receipts now pending in the queue (mode 'queue'). */
  pendingCount?: number;
  /** Aggregator URL that serves the envelope. */
  url?: string;
  receiptHash: string;
  /** The signed receipt. Absent in mode 'log', where receipts are signed together. */
  envelope?: AgentReceiptEnvelope;
  /** Mode 'log': receipts now waiting for the window's signature. */
  waiting?: number;
  error?: string;
}

// ── canonical JSON ──────────────────────────────────────────────────────────

/**
 * Deterministic JSON: object keys sorted by UTF-16 code unit, undefined / function members dropped, no whitespace.
 * Throws on values JSON cannot represent losslessly (bigint, NaN, Infinity) so a hash can never silently change.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canon(value, '$'));
}

function canon(v: unknown, path: string): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number at ' + path);
    return v;
  }
  if (typeof v === 'bigint') throw new Error('canonicalJson: bigint at ' + path + ' (use a decimal string)');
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

export async function sha256HexBytes(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function fromBase64(s: string): Uint8Array {
  const bin = atob(s.trim());
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function sameJson(a: unknown, b: unknown): boolean {
  try { return canonicalJson(a) === canonicalJson(b); } catch { return false; }
}

// ── schema ──────────────────────────────────────────────────────────────────

const RECEIPT_KEYS = new Set(['version', 'protocol', 'palias', 'agentAddress', 'scheme', 'timestamp', 'url', 'method', 'challenge',
  'paymentReceipt', 'txDigest', 'grantId', 'accountId', 'amount', 'asset', 'recipient']);
const SUI_ADDR = /^0x[0-9a-f]{64}$/;

/** Normalize + validate a receipt. Returns the cleaned receipt (unknown fields rejected) or a list of problems. */
export function normalizeAgentReceipt(input: unknown): { ok: true; receipt: AgentPaymentReceipt } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['receipt must be an object'] };
  const r = input as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!RECEIPT_KEYS.has(k)) errors.push('unknown field ' + k);
  if (r.version !== 1) errors.push('version must be 1');
  if (r.protocol !== 'suipay' && r.protocol !== 'x402') errors.push('protocol must be "suipay" or "x402"');
  if (r.scheme !== AGENT_RECEIPT_SCHEME) errors.push('scheme must be "ml-dsa-65"');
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
    protocol: r.protocol as AgentReceiptProtocol,
    palias: r.palias as string,
    agentAddress: r.agentAddress as string,
    scheme: AGENT_RECEIPT_SCHEME,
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

export function canonicalAgentReceipt(receipt: AgentPaymentReceipt): string {
  return canonicalJson(receipt);
}

export async function agentReceiptHash(receipt: AgentPaymentReceipt): Promise<string> {
  return sha256HexBytes(canonicalAgentReceipt(receipt));
}

/** The exact UTF-8 message the agent signs. */
export function agentReceiptSigningMessage(receipt: AgentPaymentReceipt): string {
  return AGENT_RECEIPT_SIGNING_PREFIX + canonicalAgentReceipt(receipt);
}

// ── sign / verify ───────────────────────────────────────────────────────────

export interface ReceiptSigner {
  address: string;
  signPersonalMessage(message: string | Uint8Array): { bytes: string; signature: string };
}

/** Build + sign an envelope with the agent's ML-DSA-65 key. */
export async function signAgentReceipt(receipt: AgentPaymentReceipt, signer: ReceiptSigner): Promise<AgentReceiptEnvelope> {
  const n = normalizeAgentReceipt(receipt);
  if (!n.ok) throw new Error('Invalid agent receipt: ' + n.errors.join('; '));
  if (n.receipt.agentAddress !== signer.address.toLowerCase()) throw new Error('Receipt agentAddress is not this signer');
  const { signature } = signer.signPersonalMessage(agentReceiptSigningMessage(n.receipt));
  const parsed = parseMlDsa65SerializedSignature(signature);
  if (!parsed) throw new Error('Signer did not return an ML-DSA-65 signature');
  return { receipt: n.receipt, receiptHash: await agentReceiptHash(n.receipt), publicKey: toBase64(parsed.publicKey), signature };
}

export interface VerifyAgentReceiptOptions {
  /** Also check the signer is the ML-DSA-65 key bound to receipt.palias via GET <api>/api/pq/name/:handle. */
  online?: boolean;
  api?: string;
  fetch?: typeof fetch;
}

export interface PaliasBindingCheck {
  checked: boolean;
  bound: boolean;
  palias: string;
  name?: string;
  pqAddress?: string | null;
  error?: string;
}

export interface VerifyAgentReceiptResult {
  ok: boolean;
  errors: string[];
  receiptHash?: string;
  signerAddress?: string;
  palias?: string;
  protocol?: string;
  txDigest?: string;
  binding?: PaliasBindingCheck;
}

export function parseAgentReceiptEnvelope(input: unknown): AgentReceiptEnvelope | null {
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  if (!e.receipt || typeof e.receipt !== 'object' || typeof e.receiptHash !== 'string' || typeof e.publicKey !== 'string' || typeof e.signature !== 'string') return null;
  return { receipt: e.receipt as AgentPaymentReceipt, receiptHash: e.receiptHash, publicKey: e.publicKey, signature: e.signature };
}

/**
 * Verify an envelope: schema, canonical hash, envelope public key matches the key inside the signature, signature
 * verifies over the domain-separated canonical receipt, and the signer address equals receipt.agentAddress.
 * With online: true, also confirms the signer is the key bound to the palias on passki.xyz.
 */
export async function verifyAgentReceipt(input: unknown, opts: VerifyAgentReceiptOptions = {}): Promise<VerifyAgentReceiptResult> {
  const errors: string[] = [];
  const env = parseAgentReceiptEnvelope(input);
  if (!env) return { ok: false, errors: ['not a receipt envelope ({ receipt, receiptHash, publicKey, signature })'] };
  const n = normalizeAgentReceipt(env.receipt);
  if (!n.ok) return { ok: false, errors: n.errors.map((e) => 'receipt: ' + e) };
  if (!sameJson(n.receipt, env.receipt)) errors.push('receipt is not in normalized form');
  const receipt = n.receipt;
  const computed = await agentReceiptHash(receipt);
  if (computed !== env.receiptHash.toLowerCase() || env.receiptHash !== env.receiptHash.toLowerCase()) errors.push('receiptHash does not match the canonical receipt');

  let signerAddress: string | undefined;
  const parsed = parseMlDsa65SerializedSignature(env.signature);
  if (!parsed) errors.push('signature is not a Sui ML-DSA-65 (0x07) serialized signature');
  else {
    signerAddress = parsed.address;
    let pk: Uint8Array | null = null;
    try { pk = fromBase64(env.publicKey); } catch { pk = null; }
    if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) errors.push('publicKey does not match the key inside the signature');
    else if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) errors.push('publicKey does not derive the signer address');
    try {
      verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(agentReceiptSigningMessage(receipt)), env.signature, receipt.agentAddress);
    } catch (e) {
      errors.push('signature invalid: ' + (e instanceof Error ? e.message : String(e)));
    }
    if (parsed.address !== receipt.agentAddress) errors.push('signer address differs from receipt.agentAddress');
  }

  let binding: PaliasBindingCheck | undefined;
  // Only perform an outbound palias lookup after local schema, hash, and ML-DSA-65 signature checks pass,
  // so untrusted or forged local files can never trigger arbitrary outbound network requests.
  if (opts.online && errors.length === 0) {
    binding = await checkPaliasBinding(receipt.palias, signerAddress ?? receipt.agentAddress, opts);
    if (!binding.bound) errors.push('palias binding: ' + (binding.error ?? 'signer is not bound to ' + receipt.palias));
  }
  return {
    ok: errors.length === 0,
    errors,
    receiptHash: computed,
    signerAddress,
    palias: receipt.palias,
    protocol: receipt.protocol,
    txDigest: receipt.txDigest,
    ...(binding ? { binding } : {}),
  };
}

const PALIAS_SAFE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789.-';
const PALIAS_HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.passki\.eth)?$/;

/**
 * Strictly validate a `.passki.eth` palias handle and reconstruct it from a constant character
 * allowlist before interpolating it into an outbound lookup URL. Prevents arbitrary local file data
 * from ever reaching HTTP request paths (CWE-200 / js/file-access-to-http).
 */
export function sanitizePaliasHandle(palias: string): string | null {
  const raw = String(palias ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (!PALIAS_HANDLE_RE.test(raw)) return null;
  let safe = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = PALIAS_SAFE_ALPHABET.indexOf(raw[i]!);
    if (idx < 0) return null;
    safe += PALIAS_SAFE_ALPHABET.charAt(idx);
  }
  return safe;
}

function validateHttpOrigin(url: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(label + ' must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(label + ' must use http:// or https://');
  }
  return parsed.toString().replace(/\/$/, '');
}

/** Look up the palias on passki.xyz and compare its bound ML-DSA-65 address with the signer. */
export async function checkPaliasBinding(palias: string, signerAddress: string, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<PaliasBindingCheck> {
  const raw = String(palias ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (!raw) return { checked: false, bound: false, palias: raw, error: 'receipt has no palias' };
  if (/\.(whelm|waap)\.eth$/.test(raw)) return { checked: false, bound: false, palias: raw, error: 'online binding is only available for .passki.eth paliases' };
  const safeHandle = sanitizePaliasHandle(raw);
  if (!safeHandle) return { checked: false, bound: false, palias: raw, error: 'invalid .passki.eth palias format' };
  let api: string;
  try {
    api = validateHttpOrigin(opts.api ?? DEFAULT_RECEIPT_API, 'Passki API URL');
  } catch (e) {
    return { checked: false, bound: false, palias: safeHandle, error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const lookupUrl = api + '/api/pq/name/' + safeHandle;
    const res = await (opts.fetch ?? fetch)(lookupUrl, { cache: 'no-store' } as RequestInit);
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; name?: string; bound?: boolean; pqAddress?: string | null; error?: string };
    if (!res.ok || !data.ok) return { checked: true, bound: false, palias: safeHandle, error: data.error ?? ('lookup failed (HTTP ' + res.status + ')') };
    if (!data.bound || !data.pqAddress) return { checked: true, bound: false, palias: safeHandle, name: data.name, pqAddress: data.pqAddress ?? null, error: 'no ML-DSA-65 key is bound to ' + (data.name ?? safeHandle) };
    const match = data.pqAddress.toLowerCase() === signerAddress.toLowerCase();
    return { checked: true, bound: match, palias: safeHandle, name: data.name, pqAddress: data.pqAddress, ...(match ? {} : { error: (data.name ?? safeHandle) + ' is bound to ' + data.pqAddress + ', not the signer ' + signerAddress }) };
  } catch (e) {
    return { checked: false, bound: false, palias: safeHandle, error: 'lookup error: ' + (e instanceof Error ? e.message : String(e)) };
  }
}

// ── Walrus ──────────────────────────────────────────────────────────────────

function envVar(name: string): string | undefined {
  const v = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  return v && v.trim() ? v.trim() : undefined;
}

export function walrusPublishers(publisherUrl?: string): string[] {
  const u = publisherUrl ?? envVar('PASSKI_WALRUS_PUBLISHER');
  return u ? [u.replace(/\/$/, '')] : [...WALRUS_PUBLISHERS_MAINNET];
}
export function walrusAggregators(aggregatorUrl?: string): string[] {
  const u = aggregatorUrl ?? envVar('PASSKI_WALRUS_AGGREGATOR');
  return u ? [u.replace(/\/$/, '')] : [...WALRUS_AGGREGATORS_MAINNET];
}

export function walrusBlobIdFromPutResponse(json: unknown): string | null {
  const j = json as { newlyCreated?: { blobObject?: { blobId?: string } }; alreadyCertified?: { blobId?: string } } | null;
  return j?.newlyCreated?.blobObject?.blobId ?? j?.alreadyCertified?.blobId ?? null;
}

const SUI_OBJECT_ID_RE = /^0x[0-9a-fA-F]{64}$/;
const SUI_TX_DIGEST_RE = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const WALRUS_NONCE_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;

export function walrusUploadRelayUrl(relayUrl?: string): string {
  const u = relayUrl ?? envVar('PASSKI_WALRUS_UPLOAD_RELAY') ?? WALRUS_UPLOAD_RELAY_MAINNET;
  return validateHttpOrigin(u, 'Walrus upload relay URL');
}

/** Parse and validate Mysten's GET /v1/tip-config JSON response. */
export function parseWalrusUploadRelayTipConfig(json: unknown, relayUrl: string): WalrusUploadRelayTipConfig {
  const base = validateHttpOrigin(relayUrl, 'Walrus upload relay URL');
  if (json === 'no_tip') return { kind: 'no_tip', relayUrl: base };
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('invalid Walrus upload relay tip-config response');
  }
  const sendTip = (json as Record<string, unknown>).send_tip;
  if (!sendTip || typeof sendTip !== 'object' || Array.isArray(sendTip)) {
    throw new Error('invalid Walrus upload relay tip-config: missing send_tip');
  }
  const address = (sendTip as Record<string, unknown>).address;
  if (typeof address !== 'string' || !SUI_OBJECT_ID_RE.test(address)) {
    throw new Error('invalid Walrus upload relay tip-config: invalid Sui tip address');
  }
  const kind = (sendTip as Record<string, unknown>).kind;
  if (!kind || typeof kind !== 'object' || Array.isArray(kind)) {
    throw new Error('invalid Walrus upload relay tip-config: missing tip kind');
  }
  const k = kind as Record<string, unknown>;
  if ('const' in k) {
    const amount = k.const;
    if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
      throw new Error('invalid Walrus upload relay tip-config: const tip must be a non-negative integer');
    }
    return { kind: 'const', relayUrl: base, address: address.toLowerCase(), amountMist: BigInt(amount) };
  }
  if ('linear' in k && k.linear && typeof k.linear === 'object' && !Array.isArray(k.linear)) {
    const lin = k.linear as Record<string, unknown>;
    const baseTip = lin.base;
    const perKib = lin.encoded_size_mul_per_kib;
    if (typeof baseTip !== 'number' || !Number.isSafeInteger(baseTip) || baseTip < 0) {
      throw new Error('invalid Walrus upload relay tip-config: linear.base must be a non-negative integer');
    }
    if (typeof perKib !== 'number' || !Number.isSafeInteger(perKib) || perKib < 0) {
      throw new Error('invalid Walrus upload relay tip-config: linear.encoded_size_mul_per_kib must be a non-negative integer');
    }
    return { kind: 'linear', relayUrl: base, address: address.toLowerCase(), baseMist: BigInt(baseTip), perKibMist: BigInt(perKib) };
  }
  throw new Error('invalid Walrus upload relay tip-config: unsupported tip kind');
}

/** Fetch Mysten's Walrus upload-relay tip configuration (GET /v1/tip-config). */
export async function fetchWalrusUploadRelayTipConfig(
  relayUrl?: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<WalrusUploadRelayTipConfig> {
  const base = walrusUploadRelayUrl(relayUrl);
  const f = opts.fetch ?? fetch;
  const res = await f(base + '/v1/tip-config', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Walrus upload relay tip-config failed: HTTP ' + res.status);
  const json = await res.json().catch(() => null);
  return parseWalrusUploadRelayTipConfig(json, base);
}

/**
 * Walrus mainnet runs 1,000 shards. RedStuff (RS2) encoding stores primary + secondary slivers, and the
 * per-shard symbol size has a minimum, so every blob (even a 2 KB receipt) is billed for at least
 * ~64 MiB of encoded data: 64 storage units of 1 MiB.
 */
export const WALRUS_MAINNET_SHARDS = 1000;
export const WALRUS_ENCODED_SIZE_FLOOR_BYTES = 64 * 1024 * 1024;
/** Approximate RS2 expansion (primary + secondary slivers + metadata) above the encoded floor. */
export const WALRUS_RS2_EXPANSION = 4.5;

/**
 * RS2 encoded-size estimate (bytes) for quoting a Walrus upload-relay tip / storage before erasure encoding:
 *   max(64 MiB, ceil(unencodedBytes * 4.5))
 * Callers that know the exact encoded size can pass it explicitly (quoteWalrusUploadRelayTip opts.encodedBytes).
 */
export function estimateWalrusEncodedSizeBytes(unencodedBytes: number): number {
  if (!Number.isSafeInteger(unencodedBytes) || unencodedBytes < 0) {
    throw new RangeError('unencodedBytes must be a non-negative integer');
  }
  return Math.max(WALRUS_ENCODED_SIZE_FLOOR_BYTES, Math.ceil(unencodedBytes * WALRUS_RS2_EXPANSION));
}

/**
 * Compute the relay tip in SUI MIST per Mysten's OpenAPI spec:
 *   no_tip -> 0
 *   const  -> amountMist
 *   linear -> baseMist + ceil(encodedSizeBytes / 1024) * perKibMist
 */
export function computeWalrusRelayTipMist(config: WalrusUploadRelayTipConfig, encodedSizeBytes: number): bigint {
  if (!Number.isSafeInteger(encodedSizeBytes) || encodedSizeBytes < 0) {
    throw new RangeError('encodedSizeBytes must be a non-negative integer');
  }
  if (config.kind === 'no_tip') return 0n;
  if (config.kind === 'const') return config.amountMist;
  const kib = BigInt(Math.ceil(encodedSizeBytes / 1024));
  return config.baseMist + kib * config.perKibMist;
}

/**
 * Quote the Walrus upload-relay tip in both SUI MIST and US dollars ($).
 * Fetches GET /v1/tip-config and the live SUI/USD spot price unless pre-supplied.
 */
export async function quoteWalrusUploadRelayTip(
  unencodedBytes: number,
  opts: {
    relayUrl?: string;
    encodedBytes?: number;
    tipConfig?: WalrusUploadRelayTipConfig;
    suiUsdPrice?: number | null;
    /** Receipts batched into this one blob: also report the amortized tip per receipt in $. */
    receiptCount?: number;
    fetch?: typeof fetch;
  } = {},
): Promise<WalrusUploadRelayTipQuote> {
  const receiptCount = opts.receiptCount;
  if (receiptCount !== undefined && (!Number.isSafeInteger(receiptCount) || receiptCount < 1)) {
    throw new RangeError('receiptCount must be a positive integer');
  }
  const tipConfig = opts.tipConfig ?? (await fetchWalrusUploadRelayTipConfig(opts.relayUrl, { fetch: opts.fetch }));
  const encodedBytesEstimated = opts.encodedBytes === undefined;
  const encodedBytes = opts.encodedBytes ?? estimateWalrusEncodedSizeBytes(unencodedBytes);
  const tipMist = computeWalrusRelayTipMist(tipConfig, encodedBytes);
  const tipSui = formatSuiAmount(tipMist);
  const suiUsdPrice = tipMist === 0n
    ? (opts.suiUsdPrice ?? null)
    : (opts.suiUsdPrice !== undefined ? opts.suiUsdPrice : await fetchSuiUsdPrice(opts.fetch));
  const tipUsd = tipMist === 0n
    ? 0
    : (suiUsdPrice != null && Number.isFinite(suiUsdPrice) && suiUsdPrice > 0 ? suiMistToUsd(tipMist, suiUsdPrice) : null);
  const tipUsdFormatted = tipMist === 0n
    ? '$0.00 (no tip)'
    : tipUsd != null
      ? '~' + formatUsd(tipUsd) + ' (' + tipSui + ' SUI)'
      : tipSui + ' SUI (USD price unavailable)';
  return {
    relayUrl: tipConfig.relayUrl,
    tipConfig,
    unencodedBytes,
    encodedBytes,
    encodedBytesEstimated,
    tipMist,
    tipSui,
    suiUsdPrice,
    tipUsd,
    tipUsdFormatted,
    ...(receiptCount !== undefined
      ? {
          receiptCount,
          tipUsdPerReceipt: tipUsd == null ? null : tipUsd / receiptCount,
          tipUsdPerReceiptFormatted: tipUsd == null
            ? tipSui + ' SUI total (USD price unavailable)'
            : (tipMist === 0n ? '$0.00' : '~' + formatUsd(tipUsd / receiptCount)) + ' per receipt (' + receiptCount + ' receipt' + (receiptCount === 1 ? '' : 's') + ')',
        }
      : {}),
  };
}

/**
 * Compute the 32-byte Walrus upload-relay tip authentication hash:
 *   SHA-256(blobDigest[32] || nonce[32] || u64_le(unencodedLength))
 * This digest is embedded as a pure input in the Sui registration+tip transaction.
 */
export async function buildWalrusRelayTipAuthHash(
  blobDigest: Uint8Array,
  nonce: Uint8Array,
  unencodedLength: number | bigint,
): Promise<Uint8Array> {
  if (blobDigest.length !== 32) throw new RangeError('blobDigest must be 32 bytes');
  if (nonce.length !== 32) throw new RangeError('nonce must be 32 bytes');
  const len = typeof unencodedLength === 'bigint' ? unencodedLength : BigInt(unencodedLength);
  if (len < 0n) throw new RangeError('unencodedLength must be non-negative');
  const buf = new Uint8Array(72);
  buf.set(blobDigest, 0);
  buf.set(nonce, 32);
  new DataView(buf.buffer).setBigUint64(64, len, true);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

/**
 * Upload raw blob bytes to Mysten's Walrus Upload Relay (POST /v1/blob-upload-relay).
 *
 * Per Mysten's Walrus Upload Relay OpenAPI specification, the blob must already be registered
 * on Sui (paying WAL for storage epochs and SUI for any required relay tip, with the tip auth
 * hash included in the transaction inputs). The relay fans out slivers to storage nodes and
 * returns the confirmation certificate used to certify the blob on Sui.
 */
export async function uploadBlobToWalrusRelay(
  bytes: Uint8Array,
  registration: WalrusUploadRelayRegistration,
  opts: {
    relayUrl?: string;
    aggregatorUrl?: string;
    tipConfig?: WalrusUploadRelayTipConfig;
    maxTipUsd?: number | string;
    encodedBytes?: number;
    suiUsdPrice?: number | null;
    fetch?: typeof fetch;
  } = {},
): Promise<WalrusUploadRelayResult> {
  const f = opts.fetch ?? fetch;
  if (!isWalrusBlobId(registration.blobId)) {
    throw new Error('Not a valid Walrus blobId: ' + registration.blobId);
  }
  const tipQuote = await quoteWalrusUploadRelayTip(bytes.byteLength, {
    relayUrl: opts.relayUrl,
    encodedBytes: opts.encodedBytes,
    tipConfig: opts.tipConfig,
    suiUsdPrice: opts.suiUsdPrice,
    fetch: f,
  });
  if (opts.maxTipUsd !== undefined && tipQuote.tipMist > 0n) {
    await enforceUsdCap({
      asset: 'SUI',
      amount: tipQuote.tipMist,
      maxPriceUsd: opts.maxTipUsd,
      suiUsdPrice: tipQuote.suiUsdPrice,
      getSuiUsdPrice: () => Promise.resolve(tipQuote.suiUsdPrice),
    });
  }
  const needsTip = tipQuote.tipConfig.kind !== 'no_tip';
  if (needsTip) {
    if (!registration.txId || !SUI_TX_DIGEST_RE.test(registration.txId)) {
      throw new Error('Walrus upload relay requires a valid Base58 Sui txId that paid the tip (' + tipQuote.tipUsdFormatted + ')');
    }
    if (!registration.nonce || !WALRUS_NONCE_B64URL_RE.test(registration.nonce)) {
      throw new Error('Walrus upload relay requires a 32-byte base64url (no padding) nonce');
    }
  }
  if (registration.deletableBlobObject !== undefined && !SUI_OBJECT_ID_RE.test(registration.deletableBlobObject)) {
    throw new Error('deletableBlobObject must be a 0x + 64 hex Sui object ID');
  }
  const params = new URLSearchParams({ blob_id: registration.blobId });
  if (registration.txId) params.set('tx_id', registration.txId);
  if (registration.nonce) params.set('nonce', registration.nonce);
  if (registration.deletableBlobObject) params.set('deletable_blob_object', registration.deletableBlobObject);
  if (registration.encodingType) params.set('encoding_type', registration.encodingType);

  const endpoint = tipQuote.relayUrl + '/v1/blob-upload-relay?' + params.toString();
  const res = await f(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes as unknown as BodyInit,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error('Walrus upload relay failed (HTTP ' + res.status + ')' + (detail ? ': ' + detail.slice(0, 240) : ''));
  }
  const json = (await res.json().catch(() => null)) as { blob_id?: string; confirmation_certificate?: unknown } | null;
  const blobId = json?.blob_id && isWalrusBlobId(json.blob_id) ? json.blob_id : registration.blobId;
  return {
    blobId,
    relayUrl: tipQuote.relayUrl,
    url: walrusAggregators(opts.aggregatorUrl)[0] + '/v1/blobs/' + blobId,
    confirmationCertificate: json?.confirmation_certificate ?? json,
    tipMist: tipQuote.tipMist,
    tipUsd: tipQuote.tipUsd,
    tipUsdFormatted: tipQuote.tipUsdFormatted,
  };
}

export interface WalrusPublishResult {
  blobId: string;
  publisher: string;
  url: string;
  confirmationCertificate?: unknown;
  tipMist?: bigint;
  tipUsd?: number | null;
  tipUsdFormatted?: string;
}

/** Store an envelope on Walrus (see publishWalrusJson for the publisher / upload-relay selection). */
export async function publishAgentReceipt(
  envelope: AgentReceiptEnvelope,
  opts: WalrusReceiptConfig & { fetch?: typeof fetch } = {},
): Promise<WalrusPublishResult> {
  return publishWalrusJson(envelope, opts);
}

/**
 * Store any JSON value (a single receipt envelope or a signed passki-receipt-batch/v1 bundle) on Walrus as ONE blob.
 * - When uploadRelay / uploadRelayUrl (or PASSKI_WALRUS_UPLOAD_RELAY) is configured without an explicit
 *   publisherUrl, uses Mysten's Walrus upload-relay protocol (GET /v1/tip-config + POST /v1/blob-upload-relay).
 * - Otherwise uses HTTP publishers (PUT /v1/blobs?epochs=N), trying each publisher in turn.
 */
export async function publishWalrusJson(
  payload: unknown,
  opts: WalrusReceiptConfig & { fetch?: typeof fetch } = {},
): Promise<WalrusPublishResult> {
  const f = opts.fetch ?? fetch;
  const epochs = opts.epochs ?? DEFAULT_WALRUS_EPOCHS;
  if (!Number.isInteger(epochs) || epochs < 1) throw new Error('epochs must be a positive integer');
  const body = JSON.stringify(payload);

  const relayOpt = opts.uploadRelay;
  const relayUrlRaw = relayOpt?.relayUrl ?? opts.uploadRelayUrl ?? (!opts.publisherUrl ? envVar('PASSKI_WALRUS_UPLOAD_RELAY') : undefined);
  if (relayOpt || relayUrlRaw) {
    const relayUrl = walrusUploadRelayUrl(relayUrlRaw);
    const bytes = new TextEncoder().encode(body);
    const tipQuote = await quoteWalrusUploadRelayTip(bytes.byteLength, {
      relayUrl,
      suiUsdPrice: relayOpt?.suiUsdPrice,
      fetch: f,
    });
    const maxTipUsd = relayOpt?.maxTipUsd ?? opts.maxTipUsd;
    if (maxTipUsd !== undefined && tipQuote.tipMist > 0n) {
      await enforceUsdCap({
        asset: 'SUI',
        amount: tipQuote.tipMist,
        maxPriceUsd: maxTipUsd,
        suiUsdPrice: tipQuote.suiUsdPrice,
        getSuiUsdPrice: () => Promise.resolve(tipQuote.suiUsdPrice),
      });
    }
    const registration = relayOpt?.registration
      ?? (relayOpt?.registerBlob
        ? await relayOpt.registerBlob({ bytes, epochs, tipConfig: tipQuote.tipConfig, tipQuote })
        : null);
    if (!registration) {
      const tipAddr = tipQuote.tipConfig.kind === 'no_tip' ? 'none (no_tip)' : tipQuote.tipConfig.address;
      throw new Error(
        'Walrus upload relay (' + relayUrl + ', tip ' + tipQuote.tipUsdFormatted + ', tip address ' + tipAddr +
        ') requires on-chain Sui blob registration (WAL storage + SUI tip) before POST /v1/blob-upload-relay; ' +
        'pass uploadRelay.registerBlob / uploadRelay.registration in the SDK, or use an authenticated publisher ' +
        '(--walrus-publisher + --walrus-publisher-token)',
      );
    }
    const relayed = await uploadBlobToWalrusRelay(bytes, registration, {
      relayUrl,
      aggregatorUrl: opts.aggregatorUrl,
      tipConfig: tipQuote.tipConfig,
      maxTipUsd,
      suiUsdPrice: tipQuote.suiUsdPrice,
      fetch: f,
    });
    return {
      blobId: relayed.blobId,
      publisher: relayed.relayUrl,
      url: relayed.url,
      confirmationCertificate: relayed.confirmationCertificate,
      tipMist: relayed.tipMist,
      tipUsd: relayed.tipUsd,
      tipUsdFormatted: relayed.tipUsdFormatted,
    };
  }

  const token = opts.publisherToken ?? envVar('PASSKI_WALRUS_PUBLISHER_TOKEN');
  const hasCustomPublisher = Boolean(opts.publisherUrl ?? envVar('PASSKI_WALRUS_PUBLISHER'));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const errors: string[] = [];
  for (const base of walrusPublishers(opts.publisherUrl)) {
    try {
      const res = await f(base + '/v1/blobs?epochs=' + epochs, { method: 'PUT', body, headers });
      if (!res.ok) { errors.push(base + ': HTTP ' + res.status); continue; }
      const blobId = walrusBlobIdFromPutResponse(await res.json().catch(() => null));
      if (!blobId) { errors.push(base + ': no blobId in response'); continue; }
      return { blobId, publisher: base, url: walrusAggregators(opts.aggregatorUrl)[0] + '/v1/blobs/' + blobId };
    } catch (e) {
      errors.push(base + ': ' + (e instanceof Error ? e.message : String(e)));
    }
  }
  const hint = hasCustomPublisher
    ? ''
    : ' (Walrus has no public unauthenticated mainnet publisher; set PASSKI_WALRUS_PUBLISHER / --walrus-publisher to an authenticated publisher with optional PASSKI_WALRUS_PUBLISHER_TOKEN, or use --walrus-upload-relay)';
  throw new Error('all Walrus publishers failed: ' + errors.join('; ') + hint);
}

const WALRUS_BLOB_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const BLOB_ID = /^[A-Za-z0-9_-]{43,44}$/;
export function isWalrusBlobId(s: string): boolean {
  return BLOB_ID.test(s);
}

/**
 * Fetch a raw receipt blob (single envelope or batch bundle JSON) by blob id. The blob id is validated against
 * the base64url Walrus blob-id alphabet and percent-encoded before it is placed in the aggregator URL.
 */
export async function fetchWalrusBlobJson(blobId: string, opts: { aggregatorUrl?: string; fetch?: typeof fetch } = {}): Promise<{ json: unknown; text: string; aggregator: string }> {
  const raw = String(blobId ?? '').trim();
  if (!isWalrusBlobId(raw)) throw new Error('Not a Walrus blob id: ' + blobId);
  // Reconstruct from a constant alphabet so blob content / caller input cannot alter the request path.
  let id = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = WALRUS_BLOB_ID_ALPHABET.indexOf(raw[i]!);
    if (idx < 0) throw new Error('Not a Walrus blob id: ' + blobId);
    id += WALRUS_BLOB_ID_ALPHABET.charAt(idx);
  }
  const f = opts.fetch ?? fetch;
  const errors: string[] = [];
  const attempts = walrusAggregators(opts.aggregatorUrl).map(async (base) => {
    const res = await f(base + '/v1/blobs/' + encodeURIComponent(id));
    if (!res.ok) { errors.push(base + ': HTTP ' + res.status); throw new Error('HTTP ' + res.status); }
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { errors.push(base + ': blob is not JSON'); throw new Error('not JSON'); }
    return { json, text, aggregator: base };
  });
  try {
    return await Promise.any(attempts);
  } catch {
    throw new Error('could not fetch receipt blob ' + id + ': ' + errors.join('; '));
  }
}

/** Fetch an envelope by blob id (races the aggregators; first 2xx wins). */
export async function fetchAgentReceipt(blobId: string, opts: { aggregatorUrl?: string; fetch?: typeof fetch } = {}): Promise<{ envelope: AgentReceiptEnvelope; aggregator: string }> {
  const b = await fetchWalrusBlobJson(blobId, opts);
  const env = parseAgentReceiptEnvelope(b.text);
  if (!env) throw new Error('could not fetch receipt blob ' + blobId.trim() + ': blob is not a receipt envelope');
  return { envelope: env, aggregator: b.aggregator };
}

// ── opt-in hook ─────────────────────────────────────────────────────────────

/**
 * Resolve the opt-in setting. Explicit false disables; explicit true / object enables; undefined falls back to
 * PASSKI_WALRUS_RECEIPTS=1. Returns null when receipts are off.
 */
export function resolveWalrusReceiptOption(opt: WalrusReceiptOption | undefined, env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): WalrusReceiptConfig | null {
  if (opt === false) return null;
  if (opt === true) return {};
  if (opt && typeof opt === 'object') return {
    ...(opt.mode !== undefined ? { mode: opt.mode } : {}),
    ...(opt.queueDir !== undefined ? { queueDir: opt.queueDir } : {}),
    publisherUrl: opt.publisherUrl,
    ...(opt.publisherToken !== undefined ? { publisherToken: opt.publisherToken } : {}),
    aggregatorUrl: opt.aggregatorUrl,
    epochs: opt.epochs,
    ...(opt.uploadRelayUrl !== undefined ? { uploadRelayUrl: opt.uploadRelayUrl } : {}),
    ...(opt.maxTipUsd !== undefined ? { maxTipUsd: opt.maxTipUsd } : {}),
    ...(opt.uploadRelay !== undefined ? { uploadRelay: opt.uploadRelay } : {}),
  };
  const v = (env.PASSKI_WALRUS_RECEIPTS ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' ? {} : null;
}

/** Records the first HTTP 402 challenge seen by the wrapped fetch, without consuming the response. */
export function captureChallengeFetch(f: typeof fetch): { fetch: typeof fetch; challenge: () => unknown } {
  let seen: unknown;
  const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await f(input as never, init);
    if (res.status === 402 && seen === undefined) {
      try {
        const c = res.clone();
        const wwwAuthenticate = c.headers.get('www-authenticate');
        const pr = c.headers.get('payment-required');
        let paymentRequired: unknown = pr ?? undefined;
        if (pr) { try { paymentRequired = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(pr.trim().replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0)))); } catch { /* keep raw */ } }
        const text = await c.text().catch(() => '');
        let body: unknown = text || undefined;
        if (text) { try { body = JSON.parse(text); } catch { /* keep text */ } }
        seen = {
          status: 402,
          ...(wwwAuthenticate ? { wwwAuthenticate } : {}),
          ...(paymentRequired !== undefined ? { paymentRequired } : {}),
          ...(body !== undefined ? { body } : {}),
        };
      } catch { seen = { status: 402 }; }
    }
    return res;
  }) as typeof fetch;
  return { fetch: wrapped, challenge: () => seen ?? null };
}

export interface PaidFetchLike {
  status: number;
  headers: Record<string, string>;
  paid: null | { digest: string; asset: string; coinType?: string; amount: string; payTo: string };
  receipt: unknown;
  suipayPaid?: null | { digest: string; amount: string; asset: string; payTo: string; grantId?: string; accountId?: string };
}

function decodeMaybeB64Json(v: string | undefined): unknown {
  if (!v) return null;
  try {
    const t = new TextDecoder().decode(Uint8Array.from(atob(v.trim().replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
    try { return JSON.parse(t); } catch { return t; }
  } catch { return v; }
}

/** Build the receipt for a paid SuiPay or x402 fetch result. */
export function receiptFromPaidFetch(p: {
  protocol: AgentReceiptProtocol;
  palias: string | null;
  agentAddress: string;
  url: string;
  method: string;
  challenge: unknown;
  result: PaidFetchLike;
  now?: Date;
}): AgentPaymentReceipt {
  const r = p.result;
  const sp = p.protocol === 'suipay' ? r.suipayPaid : null;
  const paid = sp ?? r.paid;
  if (!paid) throw new Error('nothing was paid');
  const headerReceipt = p.protocol === 'suipay' ? decodeMaybeB64Json(r.headers?.['payment-receipt']) : null;
  return {
    version: 1,
    protocol: p.protocol,
    palias: p.palias ?? '',
    agentAddress: p.agentAddress.toLowerCase(),
    scheme: AGENT_RECEIPT_SCHEME,
    timestamp: (p.now ?? new Date()).toISOString(),
    url: p.url,
    method: p.method.toUpperCase(),
    challenge: p.challenge ?? null,
    paymentReceipt: (p.protocol === 'suipay' ? (r.receipt ?? headerReceipt) : r.receipt) ?? headerReceipt ?? null,
    txDigest: paid.digest,
    ...(sp?.grantId ? { grantId: sp.grantId } : {}),
    ...(sp?.accountId ? { accountId: sp.accountId } : {}),
    amount: String(paid.amount),
    asset: sp ? sp.asset : ((r.paid?.coinType) ?? paid.asset),
    recipient: paid.payTo,
  };
}

/** Sign + publish. Never throws: a Walrus failure returns ok:false with the signed envelope so it can be retried. */
export async function publishPaidFetchReceipt(
  receipt: AgentPaymentReceipt,
  signer: ReceiptSigner,
  cfg: WalrusReceiptConfig,
  opts: { fetch?: typeof fetch; queue?: (agentName: string, envelope: AgentReceiptEnvelope, cfg: WalrusReceiptConfig) => Promise<{ queuePath: string; pendingCount: number }>; log?: (receipt: AgentPaymentReceipt, signer: ReceiptSigner) => Promise<{ receiptHash: string; waiting: number; error?: string }> } = {},
): Promise<WalrusReceiptRecord> {
  if (cfg.mode === 'log') {
    try {
      if (!opts.log) throw new Error('the receipt log is unavailable in this runtime');
      return { ok: true, ...(await opts.log(receipt, signer)) };
    } catch (e) {
      // It could not be recorded, so sign it on its own and hand it back: the caller then holds the only copy.
      const envelope = await signAgentReceipt(receipt, signer);
      return { ok: false, receiptHash: envelope.receiptHash, envelope, error: 'not in the receipt log, keep this signed copy: ' + (e instanceof Error ? e.message : String(e)) };
    }
  }
  const envelope = await signAgentReceipt(receipt, signer);
  if (cfg.mode === 'queue') {
    // Tier 1: queue the signed receipt locally at $0; a later flush publishes the whole batch as one Walrus blob.
    try {
      if (!opts.queue) throw new Error('receipt queue is unavailable in this runtime');
      const q = await opts.queue(receipt.palias || receipt.agentAddress, envelope, cfg);
      return { ok: true, queued: true, queuePath: q.queuePath, pendingCount: q.pendingCount, receiptHash: envelope.receiptHash, envelope };
    } catch (e) {
      return { ok: false, queued: false, receiptHash: envelope.receiptHash, envelope, error: e instanceof Error ? e.message : String(e) };
    }
  }
  try {
    const up = await publishAgentReceipt(envelope, { ...cfg, fetch: opts.fetch });
    return { ok: true, blobId: up.blobId, url: up.url, receiptHash: envelope.receiptHash, envelope };
  } catch (e) {
    return { ok: false, receiptHash: envelope.receiptHash, envelope, error: e instanceof Error ? e.message : String(e) };
  }
}
