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

export type WalrusReceiptOption = boolean | { publisherUrl?: string; publisherToken?: string; aggregatorUrl?: string; epochs?: number };

export interface WalrusReceiptConfig {
  publisherUrl?: string;
  /** Optional Bearer token for an authenticated mainnet publisher (or PASSKI_WALRUS_PUBLISHER_TOKEN). */
  publisherToken?: string;
  aggregatorUrl?: string;
  epochs?: number;
}

/** What the opt-in hook reports back on a paid fetch. */
export interface WalrusReceiptRecord {
  ok: boolean;
  blobId?: string;
  /** Aggregator URL that serves the envelope. */
  url?: string;
  receiptHash: string;
  envelope: AgentReceiptEnvelope;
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
  if (opts.online) {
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

/** Look up the palias on passki.xyz and compare its bound ML-DSA-65 address with the signer. */
export async function checkPaliasBinding(palias: string, signerAddress: string, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<PaliasBindingCheck> {
  const handle = String(palias ?? '').trim().toLowerCase().replace(/^@+/, '');
  if (!handle) return { checked: false, bound: false, palias: handle, error: 'receipt has no palias' };
  if (/\.(whelm|waap)\.eth$/.test(handle)) return { checked: false, bound: false, palias: handle, error: 'online binding is only available for .passki.eth paliases' };
  const api = (opts.api ?? DEFAULT_RECEIPT_API).replace(/\/$/, '');
  try {
    const res = await (opts.fetch ?? fetch)(api + '/api/pq/name/' + encodeURIComponent(handle), { cache: 'no-store' } as RequestInit);
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; name?: string; bound?: boolean; pqAddress?: string | null; error?: string };
    if (!res.ok || !data.ok) return { checked: true, bound: false, palias: handle, error: data.error ?? ('lookup failed (HTTP ' + res.status + ')') };
    if (!data.bound || !data.pqAddress) return { checked: true, bound: false, palias: handle, name: data.name, pqAddress: data.pqAddress ?? null, error: 'no ML-DSA-65 key is bound to ' + (data.name ?? handle) };
    const match = data.pqAddress.toLowerCase() === signerAddress.toLowerCase();
    return { checked: true, bound: match, palias: handle, name: data.name, pqAddress: data.pqAddress, ...(match ? {} : { error: (data.name ?? handle) + ' is bound to ' + data.pqAddress + ', not the signer ' + signerAddress }) };
  } catch (e) {
    return { checked: false, bound: false, palias: handle, error: 'lookup error: ' + (e instanceof Error ? e.message : String(e)) };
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

/** Store an envelope on Walrus (PUT /v1/blobs?epochs=N). Tries each publisher in turn. */
export async function publishAgentReceipt(envelope: AgentReceiptEnvelope, opts: WalrusReceiptConfig & { fetch?: typeof fetch } = {}): Promise<{ blobId: string; publisher: string; url: string }> {
  const f = opts.fetch ?? fetch;
  const epochs = opts.epochs ?? DEFAULT_WALRUS_EPOCHS;
  if (!Number.isInteger(epochs) || epochs < 1) throw new Error('epochs must be a positive integer');
  const token = opts.publisherToken ?? envVar('PASSKI_WALRUS_PUBLISHER_TOKEN');
  const hasCustomPublisher = Boolean(opts.publisherUrl ?? envVar('PASSKI_WALRUS_PUBLISHER'));
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const body = JSON.stringify(envelope);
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
    : ' (Walrus has no public unauthenticated mainnet publisher; set PASSKI_WALRUS_PUBLISHER / --walrus-publisher to an authenticated publisher, with optional PASSKI_WALRUS_PUBLISHER_TOKEN)';
  throw new Error('all Walrus publishers failed: ' + errors.join('; ') + hint);
}

const BLOB_ID = /^[A-Za-z0-9_-]{43,44}$/;
export function isWalrusBlobId(s: string): boolean {
  return BLOB_ID.test(s);
}

/** Fetch an envelope by blob id (races the aggregators; first 2xx wins). */
export async function fetchAgentReceipt(blobId: string, opts: { aggregatorUrl?: string; fetch?: typeof fetch } = {}): Promise<{ envelope: AgentReceiptEnvelope; aggregator: string }> {
  const id = blobId.trim();
  if (!isWalrusBlobId(id)) throw new Error('Not a Walrus blob id: ' + blobId);
  const f = opts.fetch ?? fetch;
  const errors: string[] = [];
  const attempts = walrusAggregators(opts.aggregatorUrl).map(async (base) => {
    const res = await f(base + '/v1/blobs/' + encodeURIComponent(id));
    if (!res.ok) { errors.push(base + ': HTTP ' + res.status); throw new Error('HTTP ' + res.status); }
    const text = await res.text();
    const env = parseAgentReceiptEnvelope(text);
    if (!env) { errors.push(base + ': blob is not a receipt envelope'); throw new Error('not an envelope'); }
    return { envelope: env, aggregator: base };
  });
  try {
    return await Promise.any(attempts);
  } catch {
    throw new Error('could not fetch receipt blob ' + id + ': ' + errors.join('; '));
  }
}

// ── opt-in hook ─────────────────────────────────────────────────────────────

/**
 * Resolve the opt-in setting. Explicit false disables; explicit true / object enables; undefined falls back to
 * PASSKI_WALRUS_RECEIPTS=1. Returns null when receipts are off.
 */
export function resolveWalrusReceiptOption(opt: WalrusReceiptOption | undefined, env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}): WalrusReceiptConfig | null {
  if (opt === false) return null;
  if (opt === true) return {};
  if (opt && typeof opt === 'object') return { publisherUrl: opt.publisherUrl, ...(opt.publisherToken !== undefined ? { publisherToken: opt.publisherToken } : {}), aggregatorUrl: opt.aggregatorUrl, epochs: opt.epochs };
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
  opts: { fetch?: typeof fetch } = {},
): Promise<WalrusReceiptRecord> {
  const envelope = await signAgentReceipt(receipt, signer);
  try {
    const up = await publishAgentReceipt(envelope, { ...cfg, fetch: opts.fetch });
    return { ok: true, blobId: up.blobId, url: up.url, receiptHash: envelope.receiptHash, envelope };
  } catch (e) {
    return { ok: false, receiptHash: envelope.receiptHash, envelope, error: e instanceof Error ? e.message : String(e) };
  }
}
