/**
 * Keyless Tempo MPP (Machine Payments Protocol) buyer support for Passki agents.
 *
 * Implements IETF `draft-httpauth-payment-01` ("Payment" HTTP Auth Scheme) and
 * `draft-tempo-charge-00` (Tempo `charge` intent: TIP-20 `0x76` pull/push transactions
 * and EIP-712 v3 zero-dollar identity proofs), designed to sign directly through an
 * agent's Ika 2PC-MPC secp256k1 dWallet with ZERO local EVM/Tempo private keys.
 *
 * Works against any MPP `method="tempo", intent="charge"` server (OpenRouter credit
 * purchases, Stripe MPP, Quicknode, 0x, or any `mppx` endpoint), including:
 *   - Multi-challenge `WWW-Authenticate` headers
 *   - `header="Payment-Authorization"` (preserving `Authorization: Bearer ...`)
 *   - Server-sponsored fees (`feePayer: true`, placeholder `0x00` & empty `feeToken`)
 *   - Batched `splits` transfers + normative attribution memos (`0xef1ed71201...`)
 *   - Fresh random 192-bit 2D nonce keys (`1 <= nonceKey < 2^192`, `nonce = 0n`) so parallel
 *     calls never collide, no sequential nonce RPC query is needed, and transactions safely
 *     survive Ika 2PC-MPC signing latency (unlike TIP-1009's 30s expiring-nonce cap)
 *   - Zero-dollar EIP-712 v3 proofs with strict realm-hostname pinning
 *
 * Crypto uses only `@noble/hashes/sha3.js` (already bundled by `passki-agent`).
 */
import { keccak_256 } from '@noble/hashes/sha3.js';
import { X402PaymentUnsettledError, bytesToHex, encodeRetryPayment, requestFingerprint, type RetryPayment } from './x402-evm.js';
import { DEFAULT_MAX_PRICE } from './x402.js';
import { enforceUsdCap, normalizeMaxPriceUsd } from './usd.js';

export const TEMPO_CHAIN_ID = {
  mainnet: 4217,
  testnet: 42431,
} as const;

export const TEMPO_RPC_URL: Record<number, string> = {
  [TEMPO_CHAIN_ID.mainnet]: 'https://rpc.tempo.xyz',
  [TEMPO_CHAIN_ID.testnet]: 'https://rpc.moderato.tempo.xyz',
};

/** Canonical TIP-20 stablecoins on Tempo (all 6 decimals = micro-USD). */
export const TEMPO_TOKENS = {
  /** OpenUSD (OUSD) on Tempo mainnet & Moderato testnet. */
  ousd: '0x20c0000000000000000000006a37da5c996874be',
  /** Bridged USDC (USDC.e) on Tempo mainnet (chainId 4217). */
  usdc: '0x20c000000000000000000000b9537d11c60e8b50',
  /** Bridged USDC (USDC.e) on Tempo Moderato testnet (chainId 42431). */
  usdcTestnet: '0x20c0000000000000000000009e8d7eb59b783726',
  /** pathUSD on Tempo. */
  pathUsd: '0x20c0000000000000000000000000000000000000',
} as const;

/** Known 6-decimal USD-pegged TIP-20 stablecoins per canonical Tempo chain. */
export const KNOWN_TEMPO_USD_CURRENCIES: Record<number, ReadonlySet<string>> = {
  [TEMPO_CHAIN_ID.mainnet]: new Set([TEMPO_TOKENS.ousd, TEMPO_TOKENS.usdc, TEMPO_TOKENS.pathUsd]),
  [TEMPO_CHAIN_ID.testnet]: new Set([TEMPO_TOKENS.ousd, TEMPO_TOKENS.usdcTestnet, TEMPO_TOKENS.pathUsd]),
};

/** TIP-1009 expiring nonce lane (`maxUint256`, requires `nonce = 0n` and <= 30s `validBefore`). */
export const TEMPO_EXPIRING_NONCE_KEY = (1n << 256n) - 1n;
/** Upper bound for Tempo 2D nonce keys (192-bit lane, starting at nonce 0). */
const MAX_2D_NONCE_KEY = (1n << 192n) - 1n;
/** Default validity window (seconds) for random 2D-nonce Tempo txs (safely covers Ika 2PC-MPC signing latency). */
const DEFAULT_VALIDITY_WINDOW_SECONDS = 270;
/** Minimum remaining validity (seconds) required by Tempo fee-sponsored servers (`mppx` default). */
const MIN_SPONSORED_VALIDITY_SECONDS = 15;
/** Hard upper bound (500 gwei) on RPC-supplied gas fees to protect against a compromised/malicious RPC draining fee tokens. */
const MAX_RPC_FEE_PER_GAS = 500_000_000_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_REQUEST_PARAM_BYTES = 16_384;
const MAX_OPAQUE_PARAM_BYTES = 8_192;
const MAX_SPLITS = 10;
const RPC_TIMEOUT_MS = 15_000;

/** TIP-20 selectors: transfer(address,uint256) and transferWithMemo(address,uint256,bytes32). */
const TIP20_TRANSFER_SELECTOR = 'a9059cbb';
const TIP20_TRANSFER_WITH_MEMO_SELECTOR = '95777d59';

/** Attribution memo header: keccak256("mpp")[0..4] (0xef1ed712) || version 0x01. */
const ATTRIBUTION_TAG = 'ef1ed712';
const ATTRIBUTION_VERSION = 0x01;

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const UINT_RE = /^\d+$/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;
const enc = new TextEncoder();

export class TempoMppError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'TempoMppError';
    this.code = code;
  }
}

export function isKnownTempoUsdCurrency(chainId: number, currency: string): boolean {
  return KNOWN_TEMPO_USD_CURRENCIES[chainId]?.has(currency.toLowerCase()) ?? false;
}

// ── Byte, Hex, Base64url & Canonical RLP helpers ────────────────────────────

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (h.length % 2 !== 0 || (h.length > 0 && !/^[0-9a-fA-F]+$/.test(h))) {
    throw new TempoMppError('Invalid hex string', 'bad_hex');
  }
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function uintToMinBytes(n: bigint): Uint8Array {
  if (n < 0n || n > MAX_UINT256) throw new TempoMppError('RLP quantity out of uint256 range', 'bad_rlp');
  if (n === 0n) return new Uint8Array(0);
  let h = n.toString(16);
  if (h.length % 2 !== 0) h = '0' + h;
  return hexToBytes(h);
}

function encodeRlpLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([offset + len]);
  const lenBytes = uintToMinBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

export type RlpInput = Uint8Array | readonly RlpInput[];

/** Minimal canonical RLP encoder (Ethereum / Tempo EIP-2718). */
export function rlpEncode(input: RlpInput): Uint8Array {
  if (input instanceof Uint8Array) {
    if (input.length === 1 && input[0]! < 0x80) return input;
    return concatBytes(encodeRlpLength(input.length, 0x80), input);
  }
  const encodedItems = input.map((item) => rlpEncode(item));
  const payload = concatBytes(...encodedItems);
  return concatBytes(encodeRlpLength(payload.length, 0xc0), payload);
}

function b64urlDecodeUtf8(s: string): string {
  const std = s.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = std.length % 4 === 0 ? '' : '='.repeat(4 - (std.length % 4));
  const bin = atob(std + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function b64urlEncodeUtf8(s: string): string {
  const bytes = enc.encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function stdBase64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function abiUint256(n: bigint): string {
  if (n < 0n || n > MAX_UINT256) throw new TempoMppError('uint256 out of range', 'bad_amount');
  return n.toString(16).padStart(64, '0');
}

function abiAddress(addr: string): string {
  if (!EVM_ADDR_RE.test(addr)) throw new TempoMppError(`Invalid EVM address: ${addr}`, 'bad_address');
  return addr.slice(2).toLowerCase().padStart(64, '0');
}

function abiBytes32(hex: string): string {
  if (!BYTES32_RE.test(hex)) throw new TempoMppError(`Expected 32-byte hex: ${hex}`, 'bad_bytes32');
  return hex.slice(2).toLowerCase();
}

// ── Normative Attribution Memo & TIP-20 Calldata ────────────────────────────

/**
 * Encode the normative 32-byte Tempo MPP attribution memo (`draft-tempo-charge-00`):
 *   keccak256("mpp")[0..4] (0xef1ed712) || 0x01 || keccak256(realm)[0..10]
 *   || (keccak256(clientId)[0..10] or 10 zero bytes) || keccak256(challengeId)[0..7]
 */
export function encodeTempoAttributionMemo(params: {
  realm: string;
  challengeId: string;
  clientId?: string;
}): string {
  const tag = hexToBytes(ATTRIBUTION_TAG);
  const ver = new Uint8Array([ATTRIBUTION_VERSION]);
  const realmFp = keccak_256(enc.encode(params.realm)).slice(0, 10);
  const clientFp = params.clientId
    ? keccak_256(enc.encode(params.clientId)).slice(0, 10)
    : new Uint8Array(10);
  const challengeFp = keccak_256(enc.encode(params.challengeId)).slice(0, 7);
  return bytesToHex(concatBytes(tag, ver, realmFp, clientFp, challengeFp));
}

/** Verify an attribution memo matches the expected realm and challengeId. */
export function verifyTempoAttributionMemo(
  memo: string,
  expected: { realm: string; challengeId: string },
): boolean {
  if (!BYTES32_RE.test(memo)) return false;
  const lower = memo.toLowerCase();
  if (lower.slice(2, 10) !== ATTRIBUTION_TAG) return false;
  if (parseInt(lower.slice(10, 12), 16) !== ATTRIBUTION_VERSION) return false;
  const wantRealm = bytesToHex(keccak_256(enc.encode(expected.realm)).slice(0, 10)).slice(2);
  const wantChallenge = bytesToHex(keccak_256(enc.encode(expected.challengeId)).slice(0, 7)).slice(2);
  return lower.slice(12, 32) === wantRealm && lower.slice(52, 66) === wantChallenge;
}

/** Encode TIP-20 `transfer(address to, uint256 amount)`. */
export function encodeTip20Transfer(to: string, amount: bigint): string {
  return `0x${TIP20_TRANSFER_SELECTOR}${abiAddress(to)}${abiUint256(amount)}`;
}

/** Encode TIP-20 `transferWithMemo(address to, uint256 amount, bytes32 memo)`. */
export function encodeTip20TransferWithMemo(to: string, amount: bigint, memo: string): string {
  return `0x${TIP20_TRANSFER_WITH_MEMO_SELECTOR}${abiAddress(to)}${abiUint256(amount)}${abiBytes32(memo)}`;
}

// ── IETF HTTP "Payment" Auth-Scheme Parsing ─────────────────────────────────

export interface MppChallenge {
  id: string;
  realm: string;
  method: string;
  intent: string;
  /** Exact wire base64url `request` string (echoed verbatim in credential). */
  requestRaw: string;
  /** Decoded JSON object from `request`. */
  request: Record<string, unknown>;
  expires?: string;
  digest?: string;
  description?: string;
  /** Exact wire `header` spelling if advertised (`Payment-Authorization` only). */
  header?: string;
  /** Exact wire base64url `opaque` string (echoed verbatim in credential). */
  opaqueRaw?: string;
}

export interface TempoSplit {
  amount: bigint;
  recipient: string;
  memo?: string;
}

export type TempoSubmissionMode = 'pull' | 'push';

export interface TempoChargeChallenge extends MppChallenge {
  method: 'tempo';
  intent: 'charge';
  amount: bigint;
  currency: string;
  recipient: string;
  chainId: number;
  feePayer: boolean;
  memo?: string;
  splits: TempoSplit[];
  supportedModes: TempoSubmissionMode[];
}

/**
 * Parse one or more `Payment` challenges from a `WWW-Authenticate` header (RFC 9110 auth-list).
 * Uses null-prototype maps, rejects duplicate auth-params within a challenge, skips non-`Payment`
 * schemes, and skips challenges advertising unsupported `header` fields (`req-core-026`).
 */
export function parseMppChallenges(headerValue: string | null | undefined): MppChallenge[] {
  if (!headerValue || !headerValue.trim()) return [];
  const s = headerValue;
  const len = s.length;
  let i = 0;

  const skipWsAndCommas = () => {
    while (i < len && (s[i] === ' ' || s[i] === '\t' || s[i] === ',')) i++;
  };
  const readToken = (): string => {
    const start = i;
    while (i < len && !/[\s=,\\"]/.test(s[i]!)) i++;
    return s.slice(start, i);
  };
  const readQuoted = (): string | null => {
    if (s[i] !== '"') return null;
    i++; // opening quote
    let out = '';
    while (i < len) {
      const ch = s[i++]!;
      if (ch === '\\') {
        if (i >= len) return null;
        out += s[i++]!;
      } else if (ch === '"') {
        return out;
      } else {
        out += ch;
      }
    }
    return null;
  };

  const rawChallenges: Array<{ scheme: string; params: Record<string, string>; invalid: boolean }> = [];
  let current: { scheme: string; params: Record<string, string>; invalid: boolean } | null = null;

  while (i < len) {
    skipWsAndCommas();
    if (i >= len) break;
    const tok = readToken();
    if (!tok) {
      i++;
      continue;
    }
    while (i < len && (s[i] === ' ' || s[i] === '\t')) i++;
    if (s[i] === '=') {
      // auth-param: key=value
      i++; // '='
      while (i < len && (s[i] === ' ' || s[i] === '\t')) i++;
      let val: string | null;
      if (s[i] === '"') {
        val = readQuoted();
      } else {
        val = readToken();
      }
      if (current) {
        if (val === null) {
          current.invalid = true;
        } else {
          const key = tok.toLowerCase();
          if (Object.prototype.hasOwnProperty.call(current.params, key)) {
            // Reject duplicate parameters to prevent proxy/client parameter smuggling.
            current.invalid = true;
          } else {
            current.params[key] = val;
          }
        }
      }
    } else {
      // New auth-scheme (e.g. `Payment ...` or `Bearer ...`)
      current = { scheme: tok, params: Object.create(null) as Record<string, string>, invalid: false };
      rawChallenges.push(current);
    }
  }

  const out: MppChallenge[] = [];
  for (const ch of rawChallenges) {
    if (ch.invalid || ch.scheme.toLowerCase() !== 'payment') continue;
    const p = ch.params;
    if (!p.id || !p.realm || !p.method || !p.intent || !p.request) continue;
    if (p.request.length > MAX_REQUEST_PARAM_BYTES) continue;
    if (p.opaque && p.opaque.length > MAX_OPAQUE_PARAM_BYTES) continue;
    // Per IETF draft req-core-026: only `Payment-Authorization` is allowed as alternate credential header.
    if (p.header !== undefined && p.header.toLowerCase() !== 'payment-authorization') continue;
    let decodedReq: unknown;
    try {
      decodedReq = JSON.parse(b64urlDecodeUtf8(p.request));
    } catch {
      continue;
    }
    if (!decodedReq || typeof decodedReq !== 'object' || Array.isArray(decodedReq)) continue;
    out.push({
      id: p.id,
      realm: p.realm,
      method: p.method,
      intent: p.intent,
      requestRaw: p.request,
      request: decodedReq as Record<string, unknown>,
      ...(p.expires !== undefined ? { expires: p.expires } : {}),
      ...(p.digest !== undefined ? { digest: p.digest } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.header !== undefined ? { header: p.header } : {}),
      ...(p.opaque !== undefined ? { opaqueRaw: p.opaque } : {}),
    });
  }
  return out;
}

/**
 * Select and validate a Tempo `charge` challenge from parsed MPP challenges.
 * By default restricts accepted `(chainId, currency)` pairs strictly to known 6-decimal USD TIP-20
 * stablecoins on Tempo mainnet (`4217`) and Moderato testnet (`42431`), preventing non-USD token
 * and foreign-chain cap bypasses.
 */
export function selectTempoChargeChallenge(
  challenges: readonly MppChallenge[],
  opts: {
    expectedChainId?: number;
    preferCurrency?: string;
    allowedCurrencies?: readonly string[];
    now?: number;
  } = {},
): TempoChargeChallenge | null {
  const nowMs = opts.now ?? Date.now();
  const explicitAllowed = opts.allowedCurrencies
    ? new Set(opts.allowedCurrencies.map((c) => c.toLowerCase()))
    : null;
  const preferLower = opts.preferCurrency?.toLowerCase();

  const candidates: TempoChargeChallenge[] = [];
  let sawWrongChain = false;
  let wrongChainId: number | null = null;

  for (const ch of challenges) {
    if (ch.method.toLowerCase() !== 'tempo' || ch.intent.toLowerCase() !== 'charge') continue;
    const r = ch.request;
    if (typeof r.amount !== 'string' || !UINT_RE.test(r.amount)) continue;
    if (typeof r.currency !== 'string' || !EVM_ADDR_RE.test(r.currency)) continue;
    if (typeof r.recipient !== 'string' || !EVM_ADDR_RE.test(r.recipient)) continue;
    const currency = r.currency.toLowerCase();

    const md =
      r.methodDetails && typeof r.methodDetails === 'object' && !Array.isArray(r.methodDetails)
        ? (r.methodDetails as Record<string, unknown>)
        : {};
    const rawChainId = md.chainId;
    let chainId: number;
    if (typeof rawChainId === 'number' && Number.isSafeInteger(rawChainId) && rawChainId > 0) {
      chainId = rawChainId;
    } else if (rawChainId === undefined) {
      chainId = opts.expectedChainId ?? TEMPO_CHAIN_ID.mainnet;
    } else {
      continue;
    }

    // Track chain-pin mismatch before filtering currencies on known chains.
    if (opts.expectedChainId !== undefined && chainId !== opts.expectedChainId) {
      sawWrongChain = true;
      if (wrongChainId === null) wrongChainId = chainId;
      continue;
    }

    // Default fail-closed: only accept known Tempo chains & known 6-decimal USD TIP-20 stablecoins
    // unless caller explicitly passed `allowedCurrencies` (and pinned `expectedChainId` for custom chains).
    if (explicitAllowed) {
      if (!explicitAllowed.has(currency)) continue;
      if (opts.expectedChainId === undefined && !(chainId in KNOWN_TEMPO_USD_CURRENCIES)) continue;
    } else {
      if (!isKnownTempoUsdCurrency(chainId, currency)) continue;
    }

    const feePayer = md.feePayer === true;
    // Strictly reject malformed methodDetails.memo whenever present (never coerce "" or non-string to undefined).
    let memo: string | undefined;
    if (md.memo !== undefined) {
      if (typeof md.memo !== 'string' || !BYTES32_RE.test(md.memo)) continue;
      memo = md.memo;
    }

    const amount = BigInt(r.amount);
    const splits: TempoSplit[] = [];
    let splitsBad = false;
    if (md.splits !== undefined) {
      if (!Array.isArray(md.splits) || md.splits.length > MAX_SPLITS) continue;
      let splitSum = 0n;
      for (const sp of md.splits) {
        if (!sp || typeof sp !== 'object' || Array.isArray(sp)) { splitsBad = true; break; }
        const s = sp as Record<string, unknown>;
        if (typeof s.amount !== 'string' || !UINT_RE.test(s.amount)) { splitsBad = true; break; }
        if (typeof s.recipient !== 'string' || !EVM_ADDR_RE.test(s.recipient)) { splitsBad = true; break; }
        const sAmt = BigInt(s.amount);
        if (sAmt <= 0n) { splitsBad = true; break; }
        let sMemo: string | undefined;
        if (s.memo !== undefined) {
          if (typeof s.memo !== 'string' || !BYTES32_RE.test(s.memo)) { splitsBad = true; break; }
          sMemo = s.memo;
        }
        splitSum += sAmt;
        splits.push({ amount: sAmt, recipient: s.recipient.toLowerCase(), ...(sMemo ? { memo: sMemo } : {}) });
      }
      if (splitsBad || (splits.length > 0 && splitSum >= amount)) continue;
    }

    // Forward-compatible mode filtering: recognize 'pull' | 'push' and require at least one usable mode.
    let supportedModes: TempoSubmissionMode[];
    if (md.supportedModes !== undefined) {
      if (!Array.isArray(md.supportedModes) || md.supportedModes.length === 0) continue;
      const modes = md.supportedModes.filter((m): m is TempoSubmissionMode => m === 'pull' || m === 'push');
      if (modes.length === 0) continue;
      supportedModes = modes;
    } else {
      supportedModes = ['pull', 'push'];
    }
    // Per draft-tempo-charge-00 req-tempo-charge-031 & 051: never push with server memo or feePayer.
    if (memo || feePayer) {
      supportedModes = supportedModes.filter((m) => m !== 'push');
    }

    candidates.push({
      ...ch,
      method: 'tempo',
      intent: 'charge',
      amount,
      currency,
      recipient: r.recipient.toLowerCase(),
      chainId,
      feePayer,
      ...(memo ? { memo } : {}),
      splits,
      supportedModes,
    });
  }

  if (candidates.length === 0) {
    if (sawWrongChain && opts.expectedChainId !== undefined) {
      throw new TempoMppError(
        `Tempo MPP challenge chainId ${wrongChainId} does not match pinned chainId ${opts.expectedChainId}`,
        'chain_mismatch',
      );
    }
    return null;
  }

  const rank = (c: TempoChargeChallenge): number => {
    const curScore =
      preferLower && c.currency === preferLower
        ? 0
        : c.currency === TEMPO_TOKENS.ousd
          ? 1
          : c.currency === TEMPO_TOKENS.usdc || c.currency === TEMPO_TOKENS.usdcTestnet
            ? 2
            : 3;
    const netScore = c.chainId === TEMPO_CHAIN_ID.mainnet ? 0 : 10;
    return netScore + curScore;
  };
  const chosen = candidates.sort((a, b) => rank(a) - rank(b))[0]!;

  if (chosen.expires !== undefined) {
    if (!RFC3339_RE.test(chosen.expires)) {
      throw new TempoMppError(`Tempo MPP challenge ${chosen.id} has invalid RFC 3339 expires timestamp`, 'expired');
    }
    const expMs = Date.parse(chosen.expires);
    if (!Number.isFinite(expMs) || expMs <= nowMs) {
      throw new TempoMppError(`Tempo MPP challenge ${chosen.id} is expired`, 'expired');
    }
  }
  return chosen;
}

// ── Tempo Transaction (type 0x76) Builder & Serializer ──────────────────────

export interface TempoCall {
  to: string;
  value?: bigint;
  data?: string;
}

export interface TempoTxParams {
  chainId: number;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gas: bigint;
  calls: readonly TempoCall[];
  nonceKey?: bigint;
  nonce?: bigint;
  validBefore?: number;
  validAfter?: number;
  /** When true, omits feeToken and encodes fee_payer_signature as 0x00 placeholder (req-tempo-charge-029). */
  feePayer?: boolean;
  feeToken?: string;
}

export interface TempoTxSigningPayload {
  params: TempoTxParams;
  /** RLP item list prior to appending the sender signature. */
  rlpItems: RlpInput[];
  /** `0x76 || RLP(rlpItems)`: the exact bytes handed to Ika secp256k1 (Ika hashes with keccak256). */
  ikaMessage: Uint8Array;
  ikaMessageHex: string;
  /** `keccak256(ikaMessage)`: the 32-byte digest recovered against the dWallet Ethereum address. */
  digest: Uint8Array;
  digestHex: string;
}

/**
 * Build the unsigned Tempo `0x76` transaction preimage (`ikaMessage`) and signing digest (`keccak256(ikaMessage)`),
 * matching `ox/tempo` `TxEnvelopeTempo.encodeForSigning` byte-for-byte.
 */
export function buildTempoTxSigningPayload(params: TempoTxParams): TempoTxSigningPayload {
  if (!Number.isSafeInteger(params.chainId) || params.chainId <= 0) {
    throw new TempoMppError('Tempo tx chainId must be a positive integer', 'bad_chain_id');
  }
  if (!params.calls.length) {
    throw new TempoMppError('Tempo tx must have at least one call', 'empty_calls');
  }
  if (params.maxFeePerGas < 0n || params.maxPriorityFeePerGas < 0n || params.maxFeePerGas > MAX_UINT256) {
    throw new TempoMppError('Gas fee values out of range', 'bad_fees');
  }
  if (params.maxPriorityFeePerGas > params.maxFeePerGas) {
    throw new TempoMppError('maxPriorityFeePerGas cannot exceed maxFeePerGas', 'bad_fees');
  }
  if (params.validBefore !== undefined && params.validAfter !== undefined && params.validBefore <= params.validAfter) {
    throw new TempoMppError('validBefore must be greater than validAfter', 'bad_validity');
  }
  if (params.nonceKey === TEMPO_EXPIRING_NONCE_KEY && params.nonce && params.nonce !== 0n) {
    throw new TempoMppError('TIP-1009 expiring nonce transactions (nonceKey = maxUint256) require nonce = 0', 'bad_nonce');
  }

  const EMPTY = new Uint8Array(0);
  const callsRlp: RlpInput[] = params.calls.map((c) => {
    if (!EVM_ADDR_RE.test(c.to)) throw new TempoMppError(`Invalid call.to address: ${c.to}`, 'bad_address');
    return [
      hexToBytes(c.to),
      c.value ? uintToMinBytes(c.value) : EMPTY,
      c.data ? hexToBytes(c.data) : EMPTY,
    ];
  });

  const feePayer = params.feePayer === true;
  if (!feePayer && params.feeToken && !EVM_ADDR_RE.test(params.feeToken)) {
    throw new TempoMppError(`Invalid feeToken address: ${params.feeToken}`, 'bad_address');
  }
  const feeTokenBytes = !feePayer && params.feeToken ? hexToBytes(params.feeToken) : EMPTY;
  const feePayerMarker = feePayer ? new Uint8Array([0x00]) : EMPTY;

  const rlpItems: RlpInput[] = [
    uintToMinBytes(BigInt(params.chainId)),
    params.maxPriorityFeePerGas ? uintToMinBytes(params.maxPriorityFeePerGas) : EMPTY,
    params.maxFeePerGas ? uintToMinBytes(params.maxFeePerGas) : EMPTY,
    params.gas ? uintToMinBytes(params.gas) : EMPTY,
    callsRlp,
    [], // access_list
    params.nonceKey ? uintToMinBytes(params.nonceKey) : EMPTY,
    params.nonce ? uintToMinBytes(params.nonce) : EMPTY,
    params.validBefore !== undefined ? uintToMinBytes(BigInt(params.validBefore)) : EMPTY,
    params.validAfter !== undefined ? uintToMinBytes(BigInt(params.validAfter)) : EMPTY,
    feeTokenBytes,
    feePayerMarker,
    [], // aa_authorization_list
  ];

  const ikaMessage = concatBytes(new Uint8Array([0x76]), rlpEncode(rlpItems));
  const digest = keccak_256(ikaMessage);
  return {
    params,
    rlpItems,
    ikaMessage,
    ikaMessageHex: bytesToHex(ikaMessage),
    digest,
    digestHex: bytesToHex(digest),
  };
}

/** Append a 65-byte low-s EVM secp256k1 signature (`r || s || v`, `v = 27|28`) to a Tempo `0x76` transaction. */
export function serializeSignedTempoTx(built: TempoTxSigningPayload, evmSignatureHex: string): string {
  const sigBytes = hexToBytes(evmSignatureHex);
  if (sigBytes.length !== 65) {
    throw new TempoMppError(`Tempo secp256k1 signature must be 65 bytes, got ${sigBytes.length}`, 'bad_signature');
  }
  const signedBytes = concatBytes(new Uint8Array([0x76]), rlpEncode([...built.rlpItems, sigBytes]));
  return bytesToHex(signedBytes);
}

// ── Tempo Zero-Dollar Proof (EIP-712 v3) ────────────────────────────────────

export interface TempoProofSigningDigest {
  ikaMessage: Uint8Array;
  ikaMessageHex: string;
  digest: Uint8Array;
  digestHex: string;
}

/**
 * Build the EIP-712 v3 signing preimage (`0x1901 || domainSeparator || structHash`) for a Tempo zero-dollar
 * `type="proof"` credential (`draft-tempo-charge-00` `req-tempo-charge-020` & `021`).
 */
export function buildTempoProofSigningDigest(params: {
  account: string;
  chainId: number;
  challengeId: string;
  realm: string;
}): TempoProofSigningDigest {
  if (!EVM_ADDR_RE.test(params.account)) throw new TempoMppError('Proof account must be a 0x EVM address', 'bad_address');
  if (!Number.isSafeInteger(params.chainId) || params.chainId <= 0) throw new TempoMppError('Invalid chainId', 'bad_chain_id');

  const domainTypeHash = keccak_256(enc.encode('EIP712Domain(string name,string version,uint256 chainId)'));
  const domainSeparator = keccak_256(
    concatBytes(
      domainTypeHash,
      keccak_256(enc.encode('MPP')),
      keccak_256(enc.encode('3')),
      hexToBytes(abiUint256(BigInt(params.chainId))),
    ),
  );

  const proofTypeHash = keccak_256(enc.encode('Proof(address account,string challengeId,string realm)'));
  const structHash = keccak_256(
    concatBytes(
      proofTypeHash,
      hexToBytes(abiAddress(params.account)),
      keccak_256(enc.encode(params.challengeId)),
      keccak_256(enc.encode(params.realm)),
    ),
  );

  const ikaMessage = concatBytes(new Uint8Array([0x19, 0x01]), domainSeparator, structHash);
  const digest = keccak_256(ikaMessage);
  return {
    ikaMessage,
    ikaMessageHex: bytesToHex(ikaMessage),
    digest,
    digestHex: bytesToHex(digest),
  };
}

// ── Credential & Receipt Encoding ───────────────────────────────────────────

export type TempoCredentialPayload =
  | { type: 'transaction'; signature: string }
  | { type: 'hash'; hash: string }
  | { type: 'proof'; signature: string };

/** Build the wire `Payment <base64url>` credential header value, echoing all wire challenge fields verbatim. */
export function encodeMppCredential(params: {
  challenge: MppChallenge;
  source: string;
  payload: TempoCredentialPayload;
}): { headerName: 'Authorization' | 'Payment-Authorization'; headerValue: string } {
  const ch = params.challenge;
  const echoedChallenge: Record<string, string> = {
    id: ch.id,
    realm: ch.realm,
    method: ch.method,
    intent: ch.intent,
    request: ch.requestRaw,
  };
  if (ch.expires !== undefined) echoedChallenge.expires = ch.expires;
  if (ch.digest !== undefined) echoedChallenge.digest = ch.digest;
  if (ch.description !== undefined) echoedChallenge.description = ch.description;
  if (ch.header !== undefined) echoedChallenge.header = ch.header;
  if (ch.opaqueRaw !== undefined) echoedChallenge.opaque = ch.opaqueRaw;

  const json = JSON.stringify({
    challenge: echoedChallenge,
    payload: params.payload,
    source: params.source,
  });
  const headerName =
    ch.header && ch.header.toLowerCase() === 'payment-authorization'
      ? 'Payment-Authorization'
      : 'Authorization';
  return { headerName, headerValue: `Payment ${b64urlEncodeUtf8(json)}` };
}

/** Decode a base64url JSON `Payment-Receipt` header, or return null if absent/invalid. */
export function decodeMppReceipt(value: string | null | undefined): Record<string, unknown> | null {
  if (!value || !value.trim()) return null;
  try {
    const parsed = JSON.parse(b64urlDecodeUtf8(value.trim())) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// ── Tempo JSON-RPC Helpers ──────────────────────────────────────────────────

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // Reject integer/octal/hex IPv4 literals (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  // Dotted IPv4 checks
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 loopback / unspecified / link-local / ULA / IPv4-mapped
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('::ffff:')) {
      return true;
    }
  }
  return false;
}

/** Validate a Tempo RPC URL. Blocks non-HTTPS, embedded credentials, and private/loopback/link-local targets unless `allowLocalRpc` is set. */
export function validateTempoRpcUrl(url: string, allowLocalRpc = false): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TempoMppError('Invalid Tempo RPC URL', 'bad_rpc_url');
  }
  if (parsed.username || parsed.password) {
    throw new TempoMppError('Tempo RPC URL must not embed credentials', 'bad_rpc_url');
  }
  const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (allowLocalRpc && isLocalHost && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.toString();
  }
  if (parsed.protocol !== 'https:') {
    throw new TempoMppError('Tempo RPC URL must use HTTPS', 'bad_rpc_url');
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new TempoMppError('Tempo RPC URL must not target a private, link-local, or loopback host', 'bad_rpc_url');
  }
  return parsed.toString();
}

async function tempoJsonRpc(rpcUrl: string, method: string, params: unknown[], f: typeof fetch, allowLocalRpc = false): Promise<unknown> {
  const safeUrl = validateTempoRpcUrl(rpcUrl, allowLocalRpc);
  const res = await f(safeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new TempoMppError(`Tempo RPC HTTP ${res.status} on ${method}`, 'rpc_error');
  const data = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: string } } | null;
  if (!data || data.error) throw new TempoMppError(data?.error?.message || `Tempo RPC error on ${method}`, 'rpc_error');
  return data.result;
}

async function resolveGasParams(
  chainId: number,
  callCount: number,
  override: TempoMppOptions['gasPrice'],
  rpcUrl: string | undefined,
  allowLocalRpc: boolean,
  f: typeof fetch,
): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; gas: bigint }> {
  const defaultGas = BigInt(120_000 + Math.max(0, callCount - 1) * 70_000);
  if (override?.maxFeePerGas !== undefined && override?.maxPriorityFeePerGas !== undefined) {
    return {
      maxFeePerGas: override.maxFeePerGas,
      maxPriorityFeePerGas: override.maxPriorityFeePerGas,
      gas: override.gas ?? defaultGas,
    };
  }
  const url = rpcUrl ?? TEMPO_RPC_URL[chainId];
  if (!url) {
    return {
      maxFeePerGas: override?.maxFeePerGas ?? 2_000_000_000n,
      maxPriorityFeePerGas: override?.maxPriorityFeePerGas ?? 1_000_000_000n,
      gas: override?.gas ?? defaultGas,
    };
  }
  // Validate RPC URL BEFORE catching network errors so malformed/SSRF URLs ALWAYS fail closed.
  const safeUrl = validateTempoRpcUrl(url, allowLocalRpc);
  const [gasPriceHex, tipHex] = await Promise.all([
    tempoJsonRpc(safeUrl, 'eth_gasPrice', [], f, allowLocalRpc).catch(() => '0x77359400'),
    tempoJsonRpc(safeUrl, 'eth_maxPriorityFeePerGas', [], f, allowLocalRpc).catch(() => '0x3b9aca00'),
  ]);
  const tip = override?.maxPriorityFeePerGas ?? (typeof tipHex === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(tipHex) ? BigInt(tipHex) : 1_000_000_000n);
  const rawBase = typeof gasPriceHex === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(gasPriceHex) ? BigInt(gasPriceHex) : 2_000_000_000n;
  const maxFee = override?.maxFeePerGas ?? (rawBase * 2n > tip ? rawBase * 2n : tip);
  if (override?.maxPriorityFeePerGas === undefined && tip > MAX_RPC_FEE_PER_GAS) {
    throw new TempoMppError(`Tempo RPC returned excessive maxPriorityFeePerGas (${tip})`, 'bad_fees');
  }
  if (override?.maxFeePerGas === undefined && maxFee > MAX_RPC_FEE_PER_GAS) {
    throw new TempoMppError(`Tempo RPC returned excessive maxFeePerGas (${maxFee})`, 'bad_fees');
  }
  return { maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, gas: override?.gas ?? defaultGas };
}

async function verifyRequestDigest(challengeDigest: string, body: RequestInit['body']): Promise<void> {
  const m = /^sha-256=:([A-Za-z0-9+/=]+):$/i.exec(challengeDigest.trim());
  if (!m) throw new TempoMppError(`Unsupported MPP challenge digest format: ${challengeDigest}`, 'digest_mismatch');
  let bodyBytes: Uint8Array;
  if (body == null) {
    bodyBytes = new Uint8Array(0);
  } else if (typeof body === 'string') {
    bodyBytes = enc.encode(body);
  } else if (body instanceof Uint8Array) {
    bodyBytes = body;
  } else if (body instanceof ArrayBuffer) {
    bodyBytes = new Uint8Array(body);
  } else {
    throw new TempoMppError('Request body must be a string or bytes when challenge specifies digest binding', 'body_not_replayable');
  }
  const hashBuf = await crypto.subtle.digest('SHA-256', bodyBytes as unknown as ArrayBuffer);
  const actual = stdBase64(new Uint8Array(hashBuf));
  if (actual !== m[1]) {
    throw new TempoMppError('Request body SHA-256 does not match MPP challenge digest', 'digest_mismatch');
  }
}

/** Generate a fresh random Tempo 2D nonce key in `[1, 2^192 - 1]`. Unused lanes start at `nonce = 0n`. */
export function randomTempoNonceKey(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(24));
  let n = 0n;
  for (const byte of b) n = (n << 8n) | BigInt(byte);
  return n === 0n ? 1n : n > MAX_2D_NONCE_KEY ? MAX_2D_NONCE_KEY : n;
}

// ── High-level Keyless Tempo MPP Fetch ──────────────────────────────────────

export interface TempoMppOptions {
  /** Pinned Tempo chainId (e.g. 4217 mainnet or 42431 Moderato testnet). Rejects other chains. */
  expectedChainId?: number;
  /** Preferred TIP-20 currency when multiple Tempo challenges are offered (e.g. OUSD or USDC.e). */
  preferCurrency?: string;
  /** Optional allowlist of TIP-20 currency addresses. Non-known-USD tokens fail closed when USD caps/policies are set. */
  allowedCurrencies?: readonly string[];
  /** Override submission mode ('pull' default, or 'push' to broadcast on Tempo RPC and send tx hash). */
  mode?: TempoSubmissionMode;
  /** Optional client identifier included in the attribution memo (defaults to 'passki-agent'). */
  clientId?: string;
  /** Optional feeToken override for client-paid fees (ignored when challenge sets feePayer: true). */
  feeToken?: string;
  /** Tempo JSON-RPC endpoint override (defaults to https://rpc.tempo.xyz or https://rpc.moderato.tempo.xyz). */
  rpcUrl?: string;
  /** Explicitly opt in to local `http://localhost` / `http://127.0.0.1` Tempo RPC URLs (dev/tests only). */
  allowLocalRpc?: boolean;
  /** Pre-supplied gas parameters (avoids RPC roundtrip for pull mode / deterministic tests). */
  gasPrice?: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gas?: bigint };
  /** Additional realms trusted for zero-dollar proof signing beyond the request hostname. */
  trustedProofRealms?: readonly string[];
}

export interface TempoMppSigner {
  /** Lowercase 0x EVM/Tempo address of the Ika dWallet. */
  address: string;
  /** Whether a USD-denominated on-chain Move policy is attached to this signer. */
  hasUsdPolicy?: boolean;
  /** Sign a pre-hash message with Ika 2PC-MPC secp256k1 (Ika computes keccak256(message)), returning 65-byte EVM sig. */
  signMessage: (message: Uint8Array, ctx: { amountMicroUsd: bigint; origin: string }) => Promise<{ evmSignature: string }>;
}

export interface TempoMppPaidInfo {
  digest: string;
  network: `eip155:${number}`;
  asset: 'USDC' | string;
  coinType: string;
  amount: string;
  payTo: string;
  rail: 'tempo-mpp';
  payer: string;
  mode: TempoSubmissionMode | 'proof';
  challengeId: string;
  headerName: 'Authorization' | 'Payment-Authorization';
}

export interface TempoMppFetchResult {
  status: number;
  ok: boolean;
  data: unknown;
  headers: Record<string, string>;
  paid: TempoMppPaidInfo | null;
  receipt: Record<string, unknown> | null;
  /** Set when the payment was sent but the request failed: retry with it instead of paying again. Keep it private. */
  retryPayment?: string;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

/**
 * Settle an HTTP 402 Tempo MPP (`method="tempo", intent="charge"`) challenge using a keyless signer
 * (e.g. an Ika 2PC-MPC dWallet). Returns `null` when the initial response is not a Tempo MPP 402 so callers
 * can fall through to Base x402 or SuiPay.
 */
export async function tempoMppFetch(
  url: string,
  init: RequestInit,
  opts: {
    signer: TempoMppSigner;
    /** Explicit per-request ceiling in base units (overrides default $1 backstop when set). */
    maxAmount?: bigint;
    /** Explicit per-request ceiling in US dollars (6-decimal known USD TIP-20 tokens only). */
    maxPriceUsd?: number | string;
    fetch?: typeof fetch;
    now?: () => number;
    tempo?: TempoMppOptions;
    onPaying?: (challenge: TempoChargeChallenge) => void | Promise<void>;
  },
  firstResponse?: Response,
): Promise<TempoMppFetchResult | null> {
  const f = opts.fetch ?? fetch;
  const nowFn = opts.now ?? Date.now;
  const res0 = firstResponse ?? await f(url, init);
  if (res0.status !== 402) return null;

  const challenges = parseMppChallenges(res0.headers.get('www-authenticate'));
  const tOpts = opts.tempo ?? {};
  const ch = selectTempoChargeChallenge(challenges, {
    expectedChainId: tOpts.expectedChainId,
    preferCurrency: tOpts.preferCurrency,
    allowedCurrencies: tOpts.allowedCurrencies,
    now: nowFn(),
  });
  if (!ch) return null;

  // Also refuses a body that could not be sent again, before anything is signed.
  const request = requestFingerprint(url, init);
  const targetUrl = new URL(url);
  const nowMs = nowFn();
  const nowSec = Math.floor(nowMs / 1000);
  const knownUsd = isKnownTempoUsdCurrency(ch.chainId, ch.currency);

  // 1. Validate request body digest binding if advertised by server.
  if (ch.digest) {
    await verifyRequestDigest(ch.digest, init.body);
  }

  // 2. Enforce spend ceilings BEFORE any signing (fail closed).
  const capUsd = normalizeMaxPriceUsd(opts.maxPriceUsd);
  if (ch.amount > 0n) {
    if (!knownUsd && (capUsd !== undefined || opts.signer.hasUsdPolicy)) {
      throw new TempoMppError(
        `Refusing to price unknown Tempo currency ${ch.currency} on chain ${ch.chainId} against a USD cap or policy`,
        'unknown_currency',
      );
    }
    if (opts.maxAmount !== undefined && ch.amount > opts.maxAmount) {
      throw new TempoMppError(
        `Tempo MPP price ${ch.amount} base units is over the ceiling of ${opts.maxAmount} for this request`,
        'over_ceiling',
      );
    }
    if (capUsd !== undefined) {
      await enforceUsdCap({ asset: 'USDC', amount: ch.amount, maxPriceUsd: capUsd });
    } else if (opts.maxAmount === undefined) {
      // Safe default backstop ($1.00 = 1,000,000 micro-USD) whenever caller sets neither maxPriceUsd nor maxAmount.
      if (ch.amount > DEFAULT_MAX_PRICE.USDC) {
        throw new TempoMppError(
          `Tempo MPP price ${ch.amount} base units is over the default ceiling of ${DEFAULT_MAX_PRICE.USDC} ($1.00); pass maxPriceUsd or maxPrice to raise it`,
          'over_ceiling',
        );
      }
    }
  }

  // 3. Guard against clobbering an existing non-Payment Authorization header (e.g. Bearer token).
  const usesAlternateHeader = Boolean(ch.header && ch.header.toLowerCase() === 'payment-authorization');
  if (!usesAlternateHeader) {
    const existingAuth = new Headers(init.headers).get('authorization');
    if (existingAuth && !/^payment\s+/i.test(existingAuth.trim())) {
      throw new TempoMppError(
        'Refusing to overwrite existing Authorization header because the Tempo MPP challenge did not specify header="Payment-Authorization"',
        'auth_header_conflict',
      );
    }
  }

  const payer = opts.signer.address.toLowerCase();
  if (!EVM_ADDR_RE.test(payer)) throw new TempoMppError('Signer address must be a 0x EVM address', 'bad_address');
  const source = `did:pkh:eip155:${ch.chainId}:${payer}`;

  let payload: TempoCredentialPayload;
  let usedMode: TempoSubmissionMode | 'proof';
  let digestRef: string;
  let validUntil: number | null = ch.expires ? Math.floor(Date.parse(ch.expires) / 1000) : null;
  let rawTx: string | undefined;
  let broadcastError: unknown;

  if (ch.amount === 0n) {
    // ── Zero-dollar identity proof (EIP-712 v3) ──
    const trusted = new Set([
      targetUrl.hostname.toLowerCase(),
      ...(tOpts.trustedProofRealms ?? []).map((r) => r.toLowerCase()),
    ]);
    if (!trusted.has(ch.realm.toLowerCase())) {
      throw new TempoMppError(
        `Refusing to sign Tempo zero-dollar proof: challenge realm "${ch.realm}" does not match request host "${targetUrl.hostname}"`,
        'realm_mismatch',
      );
    }
    await opts.onPaying?.(ch);
    const builtProof = buildTempoProofSigningDigest({
      account: payer,
      chainId: ch.chainId,
      challengeId: ch.id,
      realm: ch.realm,
    });
    const signed = await opts.signer.signMessage(builtProof.ikaMessage, {
      amountMicroUsd: 0n,
      origin: targetUrl.origin,
    });
    payload = { type: 'proof', signature: signed.evmSignature };
    usedMode = 'proof';
    digestRef = ch.id;
  } else {
    // ── Non-zero TIP-20 transfer (pull or push) ──
    const explicitMode = tOpts.mode;
    if (explicitMode === 'push') {
      if (ch.feePayer) throw new TempoMppError('Push mode is forbidden when challenge sets feePayer: true', 'mode_unsupported');
      if (ch.memo) throw new TempoMppError('Push mode is forbidden when challenge sets methodDetails.memo', 'mode_unsupported');
      if (!ch.supportedModes.includes('push')) throw new TempoMppError('Challenge does not support push mode', 'mode_unsupported');
    } else if (explicitMode === 'pull') {
      if (!ch.supportedModes.includes('pull')) throw new TempoMppError('Challenge does not support pull mode', 'mode_unsupported');
    }

    const mode: TempoSubmissionMode =
      explicitMode ??
      (ch.supportedModes.includes('pull') ? 'pull' : ch.supportedModes.includes('push') ? 'push' : (() => {
        throw new TempoMppError('Challenge advertises no supported Tempo submission mode', 'mode_unsupported');
      })());

    // Build primary + split TIP-20 calls
    const primaryMemo =
      ch.memo ??
      encodeTempoAttributionMemo({
        realm: ch.realm,
        challengeId: ch.id,
        clientId: tOpts.clientId ?? 'passki-agent',
      });
    const splitSum = ch.splits.reduce((s, sp) => s + sp.amount, 0n);
    const primaryAmount = ch.amount - splitSum;
    const calls: TempoCall[] = [
      { to: ch.currency, data: encodeTip20TransferWithMemo(ch.recipient, primaryAmount, primaryMemo) },
      ...ch.splits.map((sp) => ({
        to: ch.currency,
        data: sp.memo
          ? encodeTip20TransferWithMemo(sp.recipient, sp.amount, sp.memo)
          : encodeTip20Transfer(sp.recipient, sp.amount),
      })),
    ];

    const defaultValidBefore = nowSec + DEFAULT_VALIDITY_WINDOW_SECONDS;
    const validBefore = ch.expires
      ? Math.min(defaultValidBefore, Math.ceil(Date.parse(ch.expires) / 1000))
      : defaultValidBefore;
    if (ch.feePayer && validBefore - nowSec < MIN_SPONSORED_VALIDITY_SECONDS) {
      throw new TempoMppError('Tempo fee-sponsored challenge expires too soon to safely co-sign', 'expired');
    }
    if (validBefore <= nowSec) {
      throw new TempoMppError('Tempo challenge validity window has already elapsed', 'expired');
    }

    const allowLocalRpc = tOpts.allowLocalRpc === true;
    const gasParams = await resolveGasParams(ch.chainId, calls.length, tOpts.gasPrice, tOpts.rpcUrl, allowLocalRpc, f);
    // Use a fresh random 192-bit 2D nonce lane (`nonce = 0n`): collision-free for concurrent calls,
    // zero sequential nonce RPC lookup, and safely survives Ika 2PC-MPC signing latency.
    const builtTx = buildTempoTxSigningPayload({
      chainId: ch.chainId,
      maxPriorityFeePerGas: gasParams.maxPriorityFeePerGas,
      maxFeePerGas: gasParams.maxFeePerGas,
      gas: gasParams.gas,
      calls,
      nonceKey: randomTempoNonceKey(),
      nonce: 0n,
      validBefore,
      feePayer: mode === 'pull' && ch.feePayer,
      feeToken: mode === 'pull' && ch.feePayer ? undefined : (tOpts.feeToken ?? ch.currency),
    });

    await opts.onPaying?.(ch);
    const signed = await opts.signer.signMessage(builtTx.ikaMessage, {
      amountMicroUsd: ch.amount,
      origin: targetUrl.origin,
    });
    const signedRawTx = serializeSignedTempoTx(builtTx, signed.evmSignature);
    const localHash = bytesToHex(keccak_256(hexToBytes(signedRawTx)));

    if (mode === 'push') {
      const rpcUrl = tOpts.rpcUrl ?? TEMPO_RPC_URL[ch.chainId];
      if (!rpcUrl) throw new TempoMppError(`No Tempo RPC URL configured for chainId ${ch.chainId}`, 'missing_rpc');
      rawTx = signedRawTx;
      validUntil = null;
      let txHash = localHash;
      try {
        const answer = await tempoJsonRpc(rpcUrl, 'eth_sendRawTransaction', [signedRawTx], f, allowLocalRpc);
        if (typeof answer !== 'string' || !BYTES32_RE.test(answer)) throw new TempoMppError('Tempo RPC returned invalid transaction hash', 'rpc_error');
        txHash = answer.toLowerCase();
      } catch (e) { broadcastError = e; } // It may have been broadcast anyway, so keep the payment for a retry.
      payload = { type: 'hash', hash: txHash };
      usedMode = 'push';
      digestRef = txHash;
    } else {
      payload = { type: 'transaction', signature: signedRawTx };
      usedMode = 'pull';
      validUntil = validBefore;
      digestRef = ch.feePayer ? builtTx.digestHex : localHash;
    }
  }

  const { headerName, headerValue } = encodeMppCredential({ challenge: ch, source, payload });
  const payment: RetryPayment = {
    v: 1, request, validBefore: validUntil, headers: { [headerName]: headerValue }, ...(rawTx ? { rawTx } : {}),
    paid: {
      digest: digestRef,
      network: `eip155:${ch.chainId}`,
      asset: knownUsd ? 'USDC' : ch.currency,
      coinType: ch.currency,
      amount: ch.amount.toString(),
      payTo: ch.recipient,
      rail: 'tempo-mpp',
      payer,
      mode: usedMode,
      challengeId: ch.id,
      headerName,
    },
  };
  if (broadcastError !== undefined) throw new X402PaymentUnsettledError(encodeRetryPayment(payment), broadcastError);

  // Drain initial 402 body before retrying.
  await res0.arrayBuffer().catch(() => undefined);
  return sendTempoPayment(f, url, init, payment);
}

/** Send an earlier Tempo payment again. Signs nothing; a pushed transaction is broadcast again first (same nonce, so it runs once). */
export async function retryTempoPayment(
  url: string, init: RequestInit, payment: RetryPayment, opts: { fetch?: typeof fetch; tempo?: TempoMppOptions } = {},
): Promise<TempoMppFetchResult> {
  const f = opts.fetch ?? fetch;
  if (payment.rawTx) {
    const rpcUrl = opts.tempo?.rpcUrl ?? TEMPO_RPC_URL[Number(payment.paid.network.split(':')[1])];
    // Usually refused as already known; the seller checks the transaction hash either way.
    if (rpcUrl) await tempoJsonRpc(rpcUrl, 'eth_sendRawTransaction', [payment.rawTx], f, opts.tempo?.allowLocalRpc === true).catch(() => undefined);
  }
  return sendTempoPayment(f, url, init, payment);
}

/** Unless the request succeeds, the result (or error) carries the payment as retryPayment. */
async function sendTempoPayment(f: typeof fetch, url: string, init: RequestInit, payment: RetryPayment): Promise<TempoMppFetchResult> {
  const retryPayment = encodeRetryPayment(payment);
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(payment.headers)) headers.set(k, v);
  let res: Response;
  try { res = await f(url, { ...init, headers }); } catch (e) { throw new X402PaymentUnsettledError(retryPayment, e); }
  const data = await bodyOf(res);
  const receipt = decodeMppReceipt(res.headers.get('payment-receipt'));
  const reference = receipt && typeof receipt.reference === 'string' && receipt.reference ? receipt.reference : null;
  const outHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => { outHeaders[k] = v; });
  const paid = payment.paid as TempoMppPaidInfo;
  const settled = res.ok || (receipt?.status === 'success' && reference !== null);
  return {
    status: res.status, ok: res.ok, data, headers: outHeaders, paid: settled ? { ...paid, digest: reference ?? paid.digest } : null, receipt,
    ...(res.ok ? {} : { retryPayment }),
  };
}
