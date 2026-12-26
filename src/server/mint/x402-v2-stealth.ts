/**
 * x402 v2 Multi-Rail Paywall + EIP-5564 Scheme ID 1 Stealth `payTo` + Replay Store.
 *
 * Upgrades Passki's x402 paywall surface with three composable primitives:
 *   1. EIP-5564 Scheme ID 1 (secp256k1 + keccak256 + 1-byte view tag) stealth
 *      address derivation & recipient ownership verification.
 *   2. x402 v2 multi-rail challenge & header codec (`PAYMENT-REQUIRED`,
 *      `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`) with CAIP-2 network IDs:
 *        - `eip155:8453`: Base mainnet USDC (EIP-3009 TransferWithAuthorization,
 *          optionally targeting a fresh EIP-5564 stealth `payTo`)
 *        - `sui:mainnet`: Sui mainnet USDC with gas-sponsored zero-fee transfer
 *          metadata (`gasSponsored: true, feeBps: 0, passkeySip9: true`)
 *      Plus transparent v1 `X-PAYMENT` fallback decoding.
 *   3. Atomic replay protection (`PaymentReplayStore`) for EIP-3009 nonces,
 *      Base tx hashes, and Sui transaction digests, with both in-memory and
 *      Cloudflare Durable Object `SqlStorage` adapters.
 *
 * Security invariants:
 *   - Zero server-held private keys (ephemeral keys exist only transiently in
 *     RAM during stealth derivation and are never persisted).
 *   - Pure Web-standard / @noble / viem primitives — works in Cloudflare Workers,
 *     Bun, and Node without native addons.
 */

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  getAddress,
  isAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import {
  assertPaymentRequiredHeaderSize,
  bazaarForHttp,
  methodFromResourceUrl,
  payeeBindingExtra,
} from '../x402-bazaar.js';

// ─── Protocol & Chain Constants ────────────────────────────────────────

export const EIP5564_SCHEME_ID_SECP256K1 = 1 as const;
export const STEALTH_META_ADDRESS_PREFIX = 'st:eth:0x' as const;

export const X402_V2_VERSION = 2 as const;
export const X402_V1_VERSION = 1 as const;

export const HEADER_PAYMENT_REQUIRED = 'PAYMENT-REQUIRED' as const;
export const HEADER_PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE' as const;
export const HEADER_PAYMENT_RESPONSE = 'PAYMENT-RESPONSE' as const;
export const HEADER_X_PAYMENT_V1 = 'X-PAYMENT' as const;

export const CAIP2_BASE_MAINNET = 'eip155:8453' as const;
export const CAIP2_SUI_MAINNET = 'sui:mainnet' as const;
export type Caip2Network = typeof CAIP2_BASE_MAINNET | typeof CAIP2_SUI_MAINNET;

/** Canonical USDC contract on Base mainnet (6 decimals, EIP-3009 v2). */
export const BASE_USDC_ADDRESS =
  '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;

/** Canonical native Circle USDC coin type on Sui mainnet (6 decimals). */
export const SUI_USDC_COIN_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC' as const;

export const PASSKI_SPONSOR_AGENT = 'passki-sponsor-agent' as const;
export const DEFAULT_MAX_TIMEOUT_SECONDS = 60;
export const DEFAULT_MAX_VALIDITY_WINDOW_SECONDS = 24 * 60 * 60;

/** EIP-712 domain for USDC v2 on Base mainnet (chainId 8453). */
export const BASE_USDC_EIP712_DOMAIN = {
  name: 'USD Coin',
  version: '2',
  chainId: 8453,
  verifyingContract: BASE_USDC_ADDRESS,
} as const;

const TRANSFER_WITH_AUTH_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const SECP256K1_ORDER = secp256k1.Point.CURVE().n;
const HEX_RE = /^[0-9a-fA-F]+$/;
const BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const SUI_ADDRESS_RE = /^0x[0-9a-fA-F]{64}$/;
const SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// ─── Low-level Byte / Hex / Base64 Utilities ───────────────────────────

function hexToBytes(hex: string, label: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length === 0 || clean.length % 2 !== 0 || !HEX_RE.test(clean)) {
    throw new Error(`Invalid hex for ${label}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out as Hex;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8n) | BigInt(bytes[i]);
  }
  return acc;
}

function bigIntToBytes32(n: bigint): Uint8Array {
  if (n < 0n) throw new Error('Expected non-negative scalar');
  const hex = n.toString(16).padStart(64, '0');
  if (hex.length > 64) throw new Error('Scalar exceeds 32 bytes');
  return hexToBytes(hex, 'scalar');
}

function toBytesInput(input: Hex | Uint8Array, label: string): Uint8Array {
  return typeof input === 'string' ? hexToBytes(input, label) : input;
}

function encodeBase64Json(value: unknown): string {
  const json = JSON.stringify(value);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64Json(encoded: string, label: string): unknown {
  const trimmed = encoded.trim();
  if (!trimmed) {
    throw new Error(`${label} is empty`);
  }
  const std = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std.length % 4 === 0 ? std : std + '='.repeat(4 - (std.length % 4));
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
    throw new Error(`${label} is not valid base64`);
  }
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error(`${label} is not valid base64`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function parseCompressedSecp256k1Point(bytes: Uint8Array, label: string) {
  if (bytes.length !== 33 || (bytes[0] !== 0x02 && bytes[0] !== 0x03)) {
    throw new Error(
      `${label} must be a 33-byte compressed secp256k1 public key (0x02 or 0x03 prefix)`,
    );
  }
  try {
    const point = secp256k1.Point.fromBytes(bytes);
    point.assertValidity();
    if (point.is0()) {
      throw new Error('point at infinity');
    }
    return point;
  } catch (err) {
    throw new Error(
      `${label} is not a valid secp256k1 curve point: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertValidSecp256k1Scalar(bytes: Uint8Array, label: string): void {
  if (bytes.length !== 32 || !secp256k1.utils.isValidSecretKey(bytes)) {
    throw new Error(`${label} must be a valid 32-byte secp256k1 scalar in [1, n-1]`);
  }
}

function pointToEthereumAddress(
  point: ReturnType<typeof secp256k1.Point.fromBytes>,
): Address {
  // Uncompressed SEC1 encoding is 65 bytes: 0x04 || X(32) || Y(32).
  // Ethereum address = last 20 bytes of keccak256(X || Y).
  const uncompressed = point.toBytes(false);
  const hash = keccak_256(uncompressed.subarray(1));
  return getAddress(bytesToHex(hash.subarray(12)));
}

// ─── 1. EIP-5564 Scheme ID 1 Stealth Address Primitives ────────────────

export interface ParsedStealthMetaAddress {
  readonly schemeId: typeof EIP5564_SCHEME_ID_SECP256K1;
  readonly chain: 'eth';
  readonly raw: string;
  /** 33-byte compressed secp256k1 spending public key (0x-prefixed). */
  readonly spendingPubKey: Hex;
  /** 33-byte compressed secp256k1 viewing public key (0x-prefixed). */
  readonly viewingPubKey: Hex;
  readonly spendingPubKeyBytes: Uint8Array;
  readonly viewingPubKeyBytes: Uint8Array;
}

export interface DerivedStealthPayTo {
  readonly schemeId: typeof EIP5564_SCHEME_ID_SECP256K1;
  /** EIP-55 checksummed one-time stealth Ethereum address. */
  readonly stealthAddress: Address;
  /** 33-byte compressed derived stealth public key. */
  readonly stealthPubKey: Hex;
  /** 33-byte compressed ephemeral public key to publish/embed in x402 extra. */
  readonly ephemeralPubKey: Hex;
  /** 1-byte view tag (0..255) = keccak256(S_compressed)[0]. */
  readonly viewTag: number;
}

export interface VerifyStealthOwnershipParams {
  stealthAddress: Address;
  ephemeralPubKey: Hex | Uint8Array;
  viewTag: number;
  viewingPrivKey: Hex | Uint8Array;
  spendingPubKey: Hex | Uint8Array;
}

export interface VerifyStealthOwnershipResult {
  readonly isOwner: boolean;
  readonly viewTagMatched: boolean;
  readonly derivedViewTag: number;
  readonly derivedStealthAddress?: Address;
  readonly tweakScalar?: Hex;
}

export interface DeriveStealthPrivateKeyParams {
  ephemeralPubKey: Hex | Uint8Array;
  viewingPrivKey: Hex | Uint8Array;
  spendingPrivKey: Hex | Uint8Array;
}

export interface DerivedStealthPrivateKey {
  readonly stealthPrivateKey: Hex;
  readonly stealthAddress: Address;
  readonly viewTag: number;
}

/**
 * Format a valid EIP-5564 Scheme ID 1 stealth meta-address string:
 * `st:eth:0x<66-hex-spending><66-hex-viewing>`.
 */
export function formatStealthMetaAddress(
  spendingPubKey: Hex | Uint8Array,
  viewingPubKey: Hex | Uint8Array,
): string {
  const spendBytes = toBytesInput(spendingPubKey, 'spendingPubKey');
  const viewBytes = toBytesInput(viewingPubKey, 'viewingPubKey');
  parseCompressedSecp256k1Point(spendBytes, 'spendingPubKey');
  parseCompressedSecp256k1Point(viewBytes, 'viewingPubKey');
  const spendHex = bytesToHex(spendBytes).slice(2);
  const viewHex = bytesToHex(viewBytes).slice(2);
  return `${STEALTH_META_ADDRESS_PREFIX}${spendHex}${viewHex}`;
}

/**
 * Parse and validate an EIP-5564 Scheme ID 1 stealth meta-address:
 * `st:eth:0x<66-hex-spending><66-hex-viewing>` (66 bytes total).
 *
 * Validates prefix, exact byte length, compressed SEC1 prefix (`02`/`03`),
 * and verifies that both keys are valid non-zero points on secp256k1.
 */
export function parseStealthMetaAddress(meta: string): ParsedStealthMetaAddress {
  if (typeof meta !== 'string') {
    throw new Error('Stealth meta-address must be a string');
  }
  const trimmed = meta.trim();
  if (!trimmed.startsWith(STEALTH_META_ADDRESS_PREFIX)) {
    throw new Error(
      `Invalid stealth meta-address prefix (expected "${STEALTH_META_ADDRESS_PREFIX}")`,
    );
  }
  const hexPayload = trimmed.slice(STEALTH_META_ADDRESS_PREFIX.length);
  if (hexPayload.length !== 132 || !HEX_RE.test(hexPayload)) {
    throw new Error(
      `Invalid stealth meta-address payload length (expected 132 hex chars / 66 bytes, got ${hexPayload.length})`,
    );
  }

  const spendingHex = hexPayload.slice(0, 66);
  const viewingHex = hexPayload.slice(66, 132);
  const spendingPubKeyBytes = hexToBytes(spendingHex, 'spendingPubKey');
  const viewingPubKeyBytes = hexToBytes(viewingHex, 'viewingPubKey');

  // Strictly validate both keys lie on secp256k1.
  parseCompressedSecp256k1Point(spendingPubKeyBytes, 'spendingPubKey');
  parseCompressedSecp256k1Point(viewingPubKeyBytes, 'viewingPubKey');

  const normalizedSpend = bytesToHex(spendingPubKeyBytes);
  const normalizedView = bytesToHex(viewingPubKeyBytes);

  return {
    schemeId: EIP5564_SCHEME_ID_SECP256K1,
    chain: 'eth',
    raw: `${STEALTH_META_ADDRESS_PREFIX}${normalizedSpend.slice(2)}${normalizedView.slice(2)}`,
    spendingPubKey: normalizedSpend,
    viewingPubKey: normalizedView,
    spendingPubKeyBytes,
    viewingPubKeyBytes,
  };
}

/**
 * Derive a one-time EIP-5564 Scheme ID 1 stealth `payTo` address from a
 * recipient's stealth meta-address:
 *   1. `S = e * P_view` (33-byte compressed secp256k1 ECDH point)
 *   2. `s_h = keccak256(S_compressed)`
 *   3. `viewTag = s_h[0]`
 *   4. `h = s_h mod n`
 *   5. `P_stealth = P_spend + h * G`
 *   6. `stealthAddress = EIP55(keccak256(uncompressed(P_stealth)[1..65])[12..32])`
 */
export function deriveStealthPayTo(
  meta: string | ParsedStealthMetaAddress,
  ephemeralPrivKey?: Uint8Array,
): DerivedStealthPayTo {
  const parsed = typeof meta === 'string' ? parseStealthMetaAddress(meta) : meta;
  const spendPoint = parseCompressedSecp256k1Point(
    parsed.spendingPubKeyBytes,
    'spendingPubKey',
  );
  // Ensure viewing key is also valid if a pre-constructed object was passed.
  parseCompressedSecp256k1Point(parsed.viewingPubKeyBytes, 'viewingPubKey');

  const explicitEphemeral = ephemeralPrivKey !== undefined;
  let attempts = 0;

  while (attempts < 8) {
    attempts++;
    const ephPriv = explicitEphemeral
      ? ephemeralPrivKey
      : secp256k1.utils.randomSecretKey();
    assertValidSecp256k1Scalar(ephPriv, 'ephemeralPrivKey');

    const ephemeralPubBytes = secp256k1.getPublicKey(ephPriv, true);
    const sharedCompressed = secp256k1.getSharedSecret(
      ephPriv,
      parsed.viewingPubKeyBytes,
      true,
    );
    const hashedSecret = keccak_256(sharedCompressed);
    const viewTag = hashedSecret[0];
    const tweak = bytesToBigInt(hashedSecret) % SECP256K1_ORDER;

    if (tweak === 0n) {
      if (explicitEphemeral) {
        throw new Error('Degenerate ephemeralPrivKey produced zero tweak scalar');
      }
      continue;
    }

    const stealthPoint = spendPoint.add(secp256k1.Point.BASE.multiply(tweak));
    if (stealthPoint.is0()) {
      if (explicitEphemeral) {
        throw new Error('Degenerate ephemeralPrivKey produced point at infinity');
      }
      continue;
    }

    return {
      schemeId: EIP5564_SCHEME_ID_SECP256K1,
      stealthAddress: pointToEthereumAddress(stealthPoint),
      stealthPubKey: bytesToHex(stealthPoint.toBytes(true)),
      ephemeralPubKey: bytesToHex(ephemeralPubBytes),
      viewTag,
    };
  }

  throw new Error('Failed to derive non-degenerate stealth address');
}

/**
 * Fast recipient scanner & exact ownership verifier for EIP-5564 Scheme ID 1.
 *
 * Performs the O(1) 1-byte `viewTag` filter BEFORE any scalar multiplication
 * or point addition (skipping ~255/256 non-matching announcements), then
 * verifies `P_stealth = P_spend + h * G` derives the exact `stealthAddress`.
 */
export function verifyStealthOwnership(
  params: VerifyStealthOwnershipParams,
): VerifyStealthOwnershipResult {
  if (!isAddress(params.stealthAddress)) {
    throw new Error(`Invalid stealthAddress: ${params.stealthAddress}`);
  }
  if (!Number.isInteger(params.viewTag) || params.viewTag < 0 || params.viewTag > 255) {
    throw new Error(`viewTag must be an integer in 0..255 (got ${params.viewTag})`);
  }

  const ephPubBytes = toBytesInput(params.ephemeralPubKey, 'ephemeralPubKey');
  const viewPrivBytes = toBytesInput(params.viewingPrivKey, 'viewingPrivKey');
  const spendPubBytes = toBytesInput(params.spendingPubKey, 'spendingPubKey');

  parseCompressedSecp256k1Point(ephPubBytes, 'ephemeralPubKey');
  assertValidSecp256k1Scalar(viewPrivBytes, 'viewingPrivKey');
  const spendPoint = parseCompressedSecp256k1Point(spendPubBytes, 'spendingPubKey');

  // 1. Compute shared secret S = p_view * P_ephemeral (compressed 33B) and hash.
  const sharedCompressed = secp256k1.getSharedSecret(viewPrivBytes, ephPubBytes, true);
  const hashedSecret = keccak_256(sharedCompressed);
  const derivedViewTag = hashedSecret[0];

  // 2. Fast 1-byte view-tag short-circuit (~99.6% rejection before EC mul/add).
  if (derivedViewTag !== params.viewTag) {
    return {
      isOwner: false,
      viewTagMatched: false,
      derivedViewTag,
    };
  }

  // 3. Exact secp256k1 point check: P_stealth = P_spend + (h mod n) * G.
  const tweak = bytesToBigInt(hashedSecret) % SECP256K1_ORDER;
  if (tweak === 0n) {
    return {
      isOwner: false,
      viewTagMatched: true,
      derivedViewTag,
    };
  }

  const stealthPoint = spendPoint.add(secp256k1.Point.BASE.multiply(tweak));
  if (stealthPoint.is0()) {
    return {
      isOwner: false,
      viewTagMatched: true,
      derivedViewTag,
    };
  }

  const derivedStealthAddress = pointToEthereumAddress(stealthPoint);
  const isOwner =
    derivedStealthAddress.toLowerCase() === params.stealthAddress.toLowerCase();

  return {
    isOwner,
    viewTagMatched: true,
    derivedViewTag,
    derivedStealthAddress,
    tweakScalar: bytesToHex(bigIntToBytes32(tweak)),
  };
}

/**
 * Pure recipient-side EIP-5564 Scheme ID 1 stealth private key derivation:
 *   `d_stealth = (d_spend + keccak256(p_view * P_ephemeral)) mod n`.
 *
 * Stateless helper intended for recipient wallets / verification tests.
 */
export function deriveStealthPrivateKey(
  params: DeriveStealthPrivateKeyParams,
): DerivedStealthPrivateKey {
  const ephPubBytes = toBytesInput(params.ephemeralPubKey, 'ephemeralPubKey');
  const viewPrivBytes = toBytesInput(params.viewingPrivKey, 'viewingPrivKey');
  const spendPrivBytes = toBytesInput(params.spendingPrivKey, 'spendingPrivKey');

  parseCompressedSecp256k1Point(ephPubBytes, 'ephemeralPubKey');
  assertValidSecp256k1Scalar(viewPrivBytes, 'viewingPrivKey');
  assertValidSecp256k1Scalar(spendPrivBytes, 'spendingPrivKey');

  const sharedCompressed = secp256k1.getSharedSecret(viewPrivBytes, ephPubBytes, true);
  const hashedSecret = keccak_256(sharedCompressed);
  const viewTag = hashedSecret[0];
  const tweak = bytesToBigInt(hashedSecret) % SECP256K1_ORDER;
  const spendScalar = bytesToBigInt(spendPrivBytes);
  const stealthScalar = (spendScalar + tweak) % SECP256K1_ORDER;

  if (stealthScalar === 0n) {
    throw new Error('Degenerate stealth private key (zero mod n)');
  }

  const stealthPrivBytes = bigIntToBytes32(stealthScalar);
  const stealthPoint = secp256k1.Point.BASE.multiply(stealthScalar);

  return {
    stealthPrivateKey: bytesToHex(stealthPrivBytes),
    stealthAddress: pointToEthereumAddress(stealthPoint),
    viewTag,
  };
}

// ─── 2. Multi-Rail x402 v2 Challenge + Header Codec ────────────────────

export interface X402V2Resource {
  url: string;
  description: string;
  mimeType: string;
}

export interface X402V2StealthExtra {
  schemeId: typeof EIP5564_SCHEME_ID_SECP256K1;
  ephemeralPubKey: Hex;
  viewTag: number;
}

export interface X402V2BasePaymentRequirement {
  scheme: 'exact';
  network: typeof CAIP2_BASE_MAINNET;
  /** Required payment amount in USDC base units (6 decimals). */
  amount: string;
  /** Compatibility mirror of `amount` for v1/v2 bridge clients. */
  maxAmountRequired: string;
  asset: typeof BASE_USDC_ADDRESS;
  payTo: Address;
  maxTimeoutSeconds: number;
  extra: {
    name: 'USD Coin';
    version: '2';
    stealth?: X402V2StealthExtra;
    palias?: string;
    payeeBinding?: { palias: string; resolve: string; spec: 'passki-palias-v1' };
    erc8004?: { spec: 'ERC-8478'; palias: string; note: string };
  };
}

export interface X402V2SuiPaymentRequirement {
  scheme: 'exact';
  network: typeof CAIP2_SUI_MAINNET;
  /** Required payment amount in Sui USDC base units (6 decimals). */
  amount: string;
  /** Compatibility mirror of `amount` for v1/v2 bridge clients. */
  maxAmountRequired: string;
  asset: typeof SUI_USDC_COIN_TYPE;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    gasSponsored: true;
    feeBps: 0;
    sponsor: string;
    passkeySip9: true;
    palias?: string;
    payeeBinding?: { palias: string; resolve: string; spec: 'passki-palias-v1' };
    erc8004?: { spec: 'ERC-8478'; palias: string; note: string };
  };
}

export type X402V2PaymentRequirement =
  | X402V2BasePaymentRequirement
  | X402V2SuiPaymentRequirement;

export interface X402V2ChallengeBody {
  x402Version: typeof X402_V2_VERSION;
  error?: string;
  resource: X402V2Resource;
  accepts: X402V2PaymentRequirement[];
  extensions?: {
    bazaar: import('../x402-bazaar.js').BazaarExtension;
  };
}

export interface X402V2ChallengeResponse {
  status: 402;
  headers: {
    readonly 'PAYMENT-REQUIRED': string;
  };
  body: X402V2ChallengeBody;
  /** Populated when Base rail derived a fresh EIP-5564 stealth `payTo`. */
  stealth?: DerivedStealthPayTo;
}

export interface BuildX402V2ChallengeOptions {
  resourceUrl: string;
  description: string;
  mimeType?: string;
  /** Default USDC base units (6 decimals) across rails unless overridden per rail. */
  amountUsdc: bigint | string;
  maxTimeoutSeconds?: number;
  error?: string;
  base?: {
    /** Static fallback receiver address when stealthMetaAddress is omitted. */
    payTo?: Address;
    /** EIP-5564 meta-address (`st:eth:0x...`) to derive a fresh one-time `payTo`. */
    stealthMetaAddress?: string;
    /** Optional explicit 32-byte ephemeral key (useful for deterministic vectors). */
    ephemeralPrivKey?: Uint8Array;
    /** Optional per-rail amount override in USDC base units. */
    amountUsdc?: bigint | string;
  };
  sui?: {
    /** 32-byte Sui recipient address (`0x` + 64 hex chars). */
    payTo: string;
    /** Optional per-rail amount override in USDC base units. */
    amountUsdc?: bigint | string;
    /** Sponsor agent identifier (defaults to `'passki-sponsor-agent'`). */
    sponsor?: string;
  };
  /**
   * When set, each accept advertises this palias so paying agents can check
   * that `payTo` belongs to the claimed identity. Omit when `payTo` is not
   * that palias's wallet (for example a mint treasury or stealth address).
   */
  payeePalias?: string;
  /** HTTP method advertised in extensions.bazaar (default inferred from the resource URL). */
  bazaarMethod?: string;
}

function parsePositiveUsdcAmount(val: bigint | string, label: string): string {
  let n: bigint;
  try {
    n = typeof val === 'bigint' ? val : BigInt(val);
  } catch {
    throw new Error(`${label} must be a valid integer`);
  }
  if (n <= 0n) {
    throw new Error(`${label} must be > 0`);
  }
  return n.toString();
}

/**
 * Build an x402 v2 HTTP 402 challenge supporting Base (`eip155:8453`, with
 * optional fresh EIP-5564 stealth `payTo`) and Sui (`sui:mainnet`, gasless
 * zero-fee sponsored stablecoin transfer).
 */
export function buildX402V2Challenge(
  opts: BuildX402V2ChallengeOptions,
): X402V2ChallengeResponse {
  if (!opts.resourceUrl || !opts.resourceUrl.trim()) {
    throw new Error('resourceUrl is required');
  }
  if (!opts.description || !opts.description.trim()) {
    throw new Error('description is required');
  }
  const defaultAmount = parsePositiveUsdcAmount(opts.amountUsdc, 'amountUsdc');
  const maxTimeoutSeconds = opts.maxTimeoutSeconds ?? DEFAULT_MAX_TIMEOUT_SECONDS;
  if (!Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds <= 0) {
    throw new Error('maxTimeoutSeconds must be a positive integer');
  }

  const accepts: X402V2PaymentRequirement[] = [];
  let derivedStealth: DerivedStealthPayTo | undefined;

  if (opts.base) {
    const baseAmount =
      opts.base.amountUsdc !== undefined
        ? parsePositiveUsdcAmount(opts.base.amountUsdc, 'base.amountUsdc')
        : defaultAmount;

    let payTo: Address;
    let stealthExtra: X402V2StealthExtra | undefined;

    if (opts.base.stealthMetaAddress) {
      derivedStealth = deriveStealthPayTo(
        opts.base.stealthMetaAddress,
        opts.base.ephemeralPrivKey,
      );
      payTo = derivedStealth.stealthAddress;
      stealthExtra = {
        schemeId: EIP5564_SCHEME_ID_SECP256K1,
        ephemeralPubKey: derivedStealth.ephemeralPubKey,
        viewTag: derivedStealth.viewTag,
      };
    } else if (opts.base.payTo) {
      if (!isAddress(opts.base.payTo)) {
        throw new Error(`Invalid Base payTo address: ${opts.base.payTo}`);
      }
      payTo = getAddress(opts.base.payTo);
    } else {
      throw new Error('base rail requires either stealthMetaAddress or payTo');
    }

    const payee = opts.payeePalias && !stealthExtra ? payeeBindingExtra(opts.payeePalias) : null;
    accepts.push({
      scheme: 'exact',
      network: CAIP2_BASE_MAINNET,
      amount: baseAmount,
      maxAmountRequired: baseAmount,
      asset: BASE_USDC_ADDRESS,
      payTo,
      maxTimeoutSeconds,
      extra: {
        name: 'USD Coin',
        version: '2',
        ...(stealthExtra ? { stealth: stealthExtra } : {}),
        ...(payee ?? {}),
      },
    });
  }

  if (opts.sui) {
    const suiPayTo = opts.sui.payTo.trim().toLowerCase();
    if (!SUI_ADDRESS_RE.test(suiPayTo)) {
      throw new Error(
        `Invalid Sui payTo address (expected 0x + 64 hex chars): ${opts.sui.payTo}`,
      );
    }
    const suiAmount =
      opts.sui.amountUsdc !== undefined
        ? parsePositiveUsdcAmount(opts.sui.amountUsdc, 'sui.amountUsdc')
        : defaultAmount;

    const suiPayee = opts.payeePalias ? payeeBindingExtra(opts.payeePalias) : null;
    accepts.push({
      scheme: 'exact',
      network: CAIP2_SUI_MAINNET,
      amount: suiAmount,
      maxAmountRequired: suiAmount,
      asset: SUI_USDC_COIN_TYPE,
      payTo: suiPayTo,
      maxTimeoutSeconds,
      extra: {
        gasSponsored: true,
        feeBps: 0,
        sponsor: opts.sui.sponsor ?? PASSKI_SPONSOR_AGENT,
        passkeySip9: true,
        ...(suiPayee ?? {}),
      },
    });
  }

  if (accepts.length === 0) {
    throw new Error('At least one payment rail (base or sui) must be configured');
  }

  const body: X402V2ChallengeBody = {
    x402Version: X402_V2_VERSION,
    ...(opts.error ? { error: opts.error } : {}),
    resource: {
      url: opts.resourceUrl,
      description: opts.description,
      mimeType: opts.mimeType ?? 'application/json',
    },
    accepts,
    extensions: {
      bazaar: bazaarForHttp({
        method: opts.bazaarMethod ?? methodFromResourceUrl(opts.resourceUrl, 'GET'),
        outputExample: { ok: true },
      }),
    },
  };

  const paymentRequired = encodeBase64Json(body);
  assertPaymentRequiredHeaderSize(paymentRequired);

  return {
    status: 402,
    headers: {
      [HEADER_PAYMENT_REQUIRED]: paymentRequired,
    },
    body,
    ...(derivedStealth ? { stealth: derivedStealth } : {}),
  };
}

/**
 * Decode a base64-encoded `PAYMENT-REQUIRED` x402 v2 challenge header.
 */
export function decodePaymentRequiredHeader(headerValue: string): X402V2ChallengeBody {
  const parsed = decodeBase64Json(headerValue, HEADER_PAYMENT_REQUIRED) as Partial<X402V2ChallengeBody>;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${HEADER_PAYMENT_REQUIRED} payload must be a JSON object`);
  }
  if (parsed.x402Version !== X402_V2_VERSION) {
    throw new Error(
      `${HEADER_PAYMENT_REQUIRED} x402Version mismatch (expected ${X402_V2_VERSION})`,
    );
  }
  if (!parsed.resource || typeof parsed.resource.url !== 'string') {
    throw new Error(`${HEADER_PAYMENT_REQUIRED} missing resource metadata`);
  }
  if (!Array.isArray(parsed.accepts) || parsed.accepts.length === 0) {
    throw new Error(`${HEADER_PAYMENT_REQUIRED} must contain at least one accepted rail`);
  }
  return parsed as X402V2ChallengeBody;
}

// ─── Payment Header Decode (v2 PAYMENT-SIGNATURE + v1 X-PAYMENT) ───────

export interface Eip3009AuthorizationPayload {
  from: Address;
  to: Address;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
  signature: Hex;
}

export interface SuiPaymentPayload {
  /** Sui transaction digest (Base58) or signed tx payload. */
  digest?: string;
  txBytes?: string;
  signature?: string;
  sender: string;
  recipient: string;
  amount: string;
  coinType: string;
}

export interface DecodedBasePaymentHeader {
  readonly x402Version: typeof X402_V1_VERSION | typeof X402_V2_VERSION;
  readonly sourceHeader: typeof HEADER_PAYMENT_SIGNATURE | typeof HEADER_X_PAYMENT_V1;
  readonly scheme: 'exact';
  readonly network: typeof CAIP2_BASE_MAINNET;
  readonly payload: Eip3009AuthorizationPayload;
}

export interface DecodedSuiPaymentHeader {
  readonly x402Version: typeof X402_V2_VERSION;
  readonly sourceHeader: typeof HEADER_PAYMENT_SIGNATURE;
  readonly scheme: 'exact';
  readonly network: typeof CAIP2_SUI_MAINNET;
  readonly payload: SuiPaymentPayload;
}

export type DecodedPaymentHeader =
  | DecodedBasePaymentHeader
  | DecodedSuiPaymentHeader;

export type HeaderBag =
  | Headers
  | Record<string, string | undefined | null>;

function readHeaderCaseInsensitive(headers: HeaderBag, name: string): string | null {
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const val = headers.get(name);
    return val && val.trim() ? val.trim() : null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined | null>)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return null;
}

function normalizeEip3009Payload(
  rawPayload: unknown,
  label: string,
): Eip3009AuthorizationPayload {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error(`${label} missing payment payload`);
  }
  const obj = rawPayload as Record<string, unknown>;

  // Support both official x402 nested `{ signature, authorization: {...} }`
  // and Passki v1 flat `{ from, to, value, validAfter, validBefore, nonce, signature }`.
  const auth =
    obj.authorization && typeof obj.authorization === 'object'
      ? (obj.authorization as Record<string, unknown>)
      : obj;
  const signature = (obj.signature ?? auth.signature) as unknown;

  const from = auth.from;
  const to = auth.to;
  const value = auth.value;
  const validAfter = auth.validAfter;
  const validBefore = auth.validBefore;
  const nonce = auth.nonce;

  if (typeof from !== 'string' || !isAddress(from)) {
    throw new Error(`${label} invalid authorization.from address`);
  }
  if (typeof to !== 'string' || !isAddress(to)) {
    throw new Error(`${label} invalid authorization.to address`);
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new Error(`${label} missing authorization.value`);
  }
  if (typeof validAfter !== 'string' && typeof validAfter !== 'number') {
    throw new Error(`${label} missing authorization.validAfter`);
  }
  if (typeof validBefore !== 'string' && typeof validBefore !== 'number') {
    throw new Error(`${label} missing authorization.validBefore`);
  }
  if (typeof nonce !== 'string' || !BYTES32_HEX_RE.test(nonce)) {
    throw new Error(`${label} invalid authorization.nonce (expected 32-byte 0x hex)`);
  }
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130,}$/.test(signature)) {
    throw new Error(`${label} invalid EIP-712 signature hex`);
  }

  return {
    from: getAddress(from),
    to: getAddress(to),
    value: String(value),
    validAfter: String(validAfter),
    validBefore: String(validBefore),
    nonce: nonce as Hex,
    signature: signature as Hex,
  };
}

function normalizeSuiPayload(
  rawPayload: unknown,
  label: string,
): SuiPaymentPayload {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error(`${label} missing Sui payment payload`);
  }
  const obj = rawPayload as Record<string, unknown>;
  const sender = obj.sender;
  const recipient = obj.recipient;
  const amount = obj.amount;
  const digest = obj.digest;
  const txBytes = obj.txBytes;
  const signature = obj.signature;
  const coinType =
    typeof obj.coinType === 'string' && obj.coinType.trim()
      ? obj.coinType.trim()
      : SUI_USDC_COIN_TYPE;

  if (typeof sender !== 'string' || !SUI_ADDRESS_RE.test(sender)) {
    throw new Error(`${label} invalid Sui sender address`);
  }
  if (typeof recipient !== 'string' || !SUI_ADDRESS_RE.test(recipient)) {
    throw new Error(`${label} invalid Sui recipient address`);
  }
  if (typeof amount !== 'string' && typeof amount !== 'number') {
    throw new Error(`${label} missing Sui payment amount`);
  }
  if (!digest && !(txBytes && signature)) {
    throw new Error(`${label} Sui payload requires digest or (txBytes + signature)`);
  }

  return {
    sender: sender.toLowerCase(),
    recipient: recipient.toLowerCase(),
    amount: String(amount),
    coinType,
    ...(typeof digest === 'string' ? { digest } : {}),
    ...(typeof txBytes === 'string' ? { txBytes } : {}),
    ...(typeof signature === 'string' ? { signature } : {}),
  };
}

/**
 * Decode an incoming payment header from either:
 *   - x402 v2 `PAYMENT-SIGNATURE` (CAIP-2 networks `eip155:8453` or `sui:mainnet`)
 *   - x402 v1 `X-PAYMENT` fallback (legacy `network: 'base'`, normalized to `eip155:8453`)
 *
 * Returns `null` when neither header is present. Throws a descriptive `Error`
 * if a payment header is present but malformed or unsupported.
 */
export function decodePaymentHeader(headers: HeaderBag): DecodedPaymentHeader | null {
  const v2Raw = readHeaderCaseInsensitive(headers, HEADER_PAYMENT_SIGNATURE);
  if (v2Raw !== null) {
    const parsed = decodeBase64Json(v2Raw, HEADER_PAYMENT_SIGNATURE) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`${HEADER_PAYMENT_SIGNATURE} must decode to a JSON object`);
    }
    if (parsed.x402Version !== X402_V2_VERSION) {
      throw new Error(
        `${HEADER_PAYMENT_SIGNATURE} x402Version mismatch (expected ${X402_V2_VERSION})`,
      );
    }

    // x402 v2 accepts either top-level `{ scheme, network }` or `{ accepted: { scheme, network } }`.
    const accepted =
      parsed.accepted && typeof parsed.accepted === 'object'
        ? (parsed.accepted as Record<string, unknown>)
        : parsed;
    const scheme = accepted.scheme ?? parsed.scheme;
    const network = accepted.network ?? parsed.network;

    if (scheme !== 'exact') {
      throw new Error(
        `${HEADER_PAYMENT_SIGNATURE} scheme "${String(scheme)}" unsupported (expected "exact")`,
      );
    }

    if (network === CAIP2_BASE_MAINNET) {
      return {
        x402Version: X402_V2_VERSION,
        sourceHeader: HEADER_PAYMENT_SIGNATURE,
        scheme: 'exact',
        network: CAIP2_BASE_MAINNET,
        payload: normalizeEip3009Payload(parsed.payload, HEADER_PAYMENT_SIGNATURE),
      };
    }

    if (network === CAIP2_SUI_MAINNET) {
      return {
        x402Version: X402_V2_VERSION,
        sourceHeader: HEADER_PAYMENT_SIGNATURE,
        scheme: 'exact',
        network: CAIP2_SUI_MAINNET,
        payload: normalizeSuiPayload(parsed.payload, HEADER_PAYMENT_SIGNATURE),
      };
    }

    throw new Error(
      `${HEADER_PAYMENT_SIGNATURE} network "${String(network)}" unsupported`,
    );
  }

  const v1Raw = readHeaderCaseInsensitive(headers, HEADER_X_PAYMENT_V1);
  if (v1Raw !== null) {
    const parsed = decodeBase64Json(v1Raw, HEADER_X_PAYMENT_V1) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`${HEADER_X_PAYMENT_V1} must decode to a JSON object`);
    }
    if (parsed.x402Version !== X402_V1_VERSION) {
      throw new Error(
        `${HEADER_X_PAYMENT_V1} x402Version mismatch (expected ${X402_V1_VERSION})`,
      );
    }
    if (parsed.scheme !== 'exact') {
      throw new Error(
        `${HEADER_X_PAYMENT_V1} scheme "${String(parsed.scheme)}" unsupported (expected "exact")`,
      );
    }
    if (parsed.network !== 'base' && parsed.network !== CAIP2_BASE_MAINNET) {
      throw new Error(
        `${HEADER_X_PAYMENT_V1} network "${String(parsed.network)}" unsupported (expected "base")`,
      );
    }

    return {
      x402Version: X402_V1_VERSION,
      sourceHeader: HEADER_X_PAYMENT_V1,
      scheme: 'exact',
      network: CAIP2_BASE_MAINNET,
      payload: normalizeEip3009Payload(parsed.payload, HEADER_X_PAYMENT_V1),
    };
  }

  return null;
}

// ─── PAYMENT-RESPONSE Receipt Codec ────────────────────────────────────

export interface X402PaymentReceipt {
  success: boolean;
  network: Caip2Network;
  /** Base tx hash (`0x...`) or Sui transaction digest. */
  transaction: string;
  payer: string;
  payTo?: string;
  amount?: string;
  errorReason?: string;
  stealth?: X402V2StealthExtra;
  gasSponsored?: boolean;
  settledAt?: number;
}

/** Encode an x402 v2 `PAYMENT-RESPONSE` receipt header (base64 JSON). */
export function encodePaymentResponse(receipt: X402PaymentReceipt): string {
  if (typeof receipt.success !== 'boolean') {
    throw new Error('receipt.success must be a boolean');
  }
  if (receipt.network !== CAIP2_BASE_MAINNET && receipt.network !== CAIP2_SUI_MAINNET) {
    throw new Error(`Unsupported receipt network: ${String(receipt.network)}`);
  }
  if (!receipt.transaction || !receipt.transaction.trim()) {
    throw new Error('receipt.transaction is required');
  }
  if (!receipt.payer || !receipt.payer.trim()) {
    throw new Error('receipt.payer is required');
  }
  return encodeBase64Json(receipt);
}

/** Decode an x402 v2 `PAYMENT-RESPONSE` receipt header. */
export function decodePaymentResponse(headerValue: string): X402PaymentReceipt {
  const parsed = decodeBase64Json(
    headerValue,
    HEADER_PAYMENT_RESPONSE,
  ) as Partial<X402PaymentReceipt>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.success !== 'boolean' ||
    typeof parsed.transaction !== 'string' ||
    typeof parsed.payer !== 'string'
  ) {
    throw new Error(`${HEADER_PAYMENT_RESPONSE} receipt shape is invalid`);
  }
  if (parsed.network !== CAIP2_BASE_MAINNET && parsed.network !== CAIP2_SUI_MAINNET) {
    throw new Error(
      `${HEADER_PAYMENT_RESPONSE} unsupported network "${String(parsed.network)}"`,
    );
  }
  return parsed as X402PaymentReceipt;
}

// ─── Base EIP-3009 Payment Verification ────────────────────────────────

export interface Eip712DomainLike {
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
  readonly verifyingContract: Address;
}

export interface VerifyBaseEip3009Expected {
  /** Expected recipient (e.g. derived EIP-5564 stealth address or static payTo). */
  payTo: Address;
  /** Minimum required USDC base units. */
  minAmount: bigint;
  /** Optional current unix timestamp in seconds (defaults to `Date.now() / 1000`). */
  nowSeconds?: number;
  /** Max allowed `validBefore - validAfter` window in seconds (default 24h). */
  maxValidityWindowSeconds?: number;
  /** Optional replay store to reject and consume reused EIP-3009 nonces. */
  replayStore?: PaymentReplayStore;
  /** Optional replay record TTL in seconds (defaults to remaining window or 24h). */
  replayTtlSeconds?: number;
  /** Optional EIP-712 domain override (defaults to `BASE_USDC_EIP712_DOMAIN`). */
  domain?: Eip712DomainLike;
}

export interface VerifiedBaseEip3009Payment {
  readonly network: typeof CAIP2_BASE_MAINNET;
  readonly buyer: Address;
  readonly payTo: Address;
  readonly amountUsdc: bigint;
  readonly validAfter: number;
  readonly validBefore: number;
  readonly nonce: Hex;
  readonly signature: Hex;
  readonly replayKey: string;
}

/**
 * Verify a Base USDC EIP-3009 `TransferWithAuthorization` payment payload:
 *   - Recipient `to` matches `expected.payTo` (case-insensitive)
 *   - `value >= expected.minAmount`
 *   - `validAfter <= now <= validBefore` within max validity window
 *   - EIP-712 signature recovers to `from` via `viem`'s `recoverTypedDataAddress`
 *   - Optional atomic replay check + consumption against `expected.replayStore`
 */
export async function verifyBaseEip3009Payment(
  input: DecodedBasePaymentHeader | Eip3009AuthorizationPayload,
  expected: VerifyBaseEip3009Expected,
): Promise<VerifiedBaseEip3009Payment> {
  const auth = 'payload' in input ? input.payload : input;
  const domain = expected.domain ?? BASE_USDC_EIP712_DOMAIN;

  if (!isAddress(expected.payTo)) {
    throw new Error(`Invalid expected.payTo address: ${expected.payTo}`);
  }
  if (!isAddress(auth.from)) {
    throw new Error(`Invalid authorization.from address: ${auth.from}`);
  }
  if (!isAddress(auth.to)) {
    throw new Error(`Invalid authorization.to address: ${auth.to}`);
  }
  if (!BYTES32_HEX_RE.test(auth.nonce)) {
    throw new Error(`Invalid authorization.nonce: ${auth.nonce}`);
  }
  if (!/^0x[0-9a-fA-F]{130,}$/.test(auth.signature)) {
    throw new Error('Invalid authorization.signature hex');
  }

  // 1. Recipient must match expected payTo (including fresh stealth address).
  if (auth.to.toLowerCase() !== expected.payTo.toLowerCase()) {
    throw new Error(
      `payment recipient mismatch: expected ${getAddress(expected.payTo)}, got ${auth.to}`,
    );
  }

  // 2. Amount must cover minimum required.
  let amount: bigint;
  try {
    amount = BigInt(auth.value);
  } catch {
    throw new Error('payment value is not a valid integer');
  }
  if (amount < 0n) {
    throw new Error('payment value must be non-negative');
  }
  if (amount < expected.minAmount) {
    throw new Error(
      `payment underfunds: ${amount} < minAmount ${expected.minAmount}`,
    );
  }

  // 3. Time window check: validAfter <= now <= validBefore.
  let validAfterBig: bigint;
  let validBeforeBig: bigint;
  try {
    validAfterBig = BigInt(auth.validAfter);
    validBeforeBig = BigInt(auth.validBefore);
  } catch {
    throw new Error('payment validAfter/validBefore must be valid integers');
  }
  if (validAfterBig < 0n || validBeforeBig < 0n) {
    throw new Error('payment validAfter/validBefore must be non-negative');
  }
  if (validBeforeBig < validAfterBig) {
    throw new Error('payment validBefore precedes validAfter');
  }

  const now = BigInt(
    expected.nowSeconds ?? Math.floor(Date.now() / 1000),
  );
  if (now < validAfterBig) {
    throw new Error('payment not yet valid (validAfter in future)');
  }
  if (now > validBeforeBig) {
    throw new Error('payment expired (validBefore in past)');
  }

  const maxWindow = BigInt(
    expected.maxValidityWindowSeconds ?? DEFAULT_MAX_VALIDITY_WINDOW_SECONDS,
  );
  if (validBeforeBig - validAfterBig > maxWindow) {
    throw new Error(
      `payment validity window exceeds maximum (${maxWindow}s)`,
    );
  }

  const replayKey = makeReplayKey(
    'eip3009-nonce',
    `eip155:${domain.chainId}:${auth.nonce}`,
  );

  // Fast pre-check before EC recovery if replay store already has this nonce.
  if (expected.replayStore && (await expected.replayStore.has(replayKey))) {
    throw new Error(`payment nonce already used (replay detected): ${auth.nonce}`);
  }

  // 4. Verify EIP-712 signature recovers to claimed `from`.
  const recovered = await recoverTypedDataAddress({
    domain,
    types: TRANSFER_WITH_AUTH_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: getAddress(auth.from),
      to: getAddress(auth.to),
      value: amount,
      validAfter: validAfterBig,
      validBefore: validBeforeBig,
      nonce: auth.nonce,
    },
    signature: auth.signature,
  });

  if (recovered.toLowerCase() !== auth.from.toLowerCase()) {
    throw new Error(
      `signature mismatch: recovered ${recovered}, claimed from ${auth.from}`,
    );
  }

  // 5. Atomically consume nonce AFTER valid signature check (prevents
  //    unauthenticated griefing of a victim's unused nonce).
  if (expected.replayStore) {
    const ttlSec =
      expected.replayTtlSeconds ??
      Math.max(
        Number(validBeforeBig - now) + 300,
        DEFAULT_MAX_VALIDITY_WINDOW_SECONDS,
      );
    const consumed = await expected.replayStore.consume(replayKey, {
      network: CAIP2_BASE_MAINNET,
      payer: getAddress(auth.from),
      payTo: getAddress(auth.to),
      amount: amount.toString(),
      expiresAtMs: Number(now) * 1000 + ttlSec * 1000,
    });
    if (!consumed) {
      throw new Error(`payment nonce already used (replay detected): ${auth.nonce}`);
    }
  }

  return {
    network: CAIP2_BASE_MAINNET,
    buyer: getAddress(auth.from),
    payTo: getAddress(auth.to),
    amountUsdc: amount,
    validAfter: Number(validAfterBig),
    validBefore: Number(validBeforeBig),
    nonce: auth.nonce,
    signature: auth.signature,
    replayKey,
  };
}

// ─── 3. Replay Protection Store (In-Memory + DO SqlStorage) ────────────

export type ReplayKeyKind = 'eip3009-nonce' | 'base-tx' | 'sui-digest';

/**
 * Construct a canonical namespaced replay key.
 * Preserves case for Base58 Sui digests while normalizing hex EVM identifiers.
 */
export function makeReplayKey(kind: ReplayKeyKind, identifier: string): string {
  const trimmed = identifier.trim();
  if (!trimmed) {
    throw new Error('replay identifier must be non-empty');
  }
  const normalized = kind === 'sui-digest' ? trimmed : trimmed.toLowerCase();
  return `${kind}:${normalized}`;
}

export interface ReplayRecordMetadata {
  network?: string;
  payer?: string;
  payTo?: string;
  amount?: string;
  /** Optional unix timestamp in milliseconds after which the record may expire. */
  expiresAtMs?: number;
}

export interface ReplayRecord extends ReplayRecordMetadata {
  readonly key: string;
  readonly consumedAtMs: number;
}

export interface PaymentReplayStore {
  /** Check whether `key` is currently consumed (and unexpired). */
  has(key: string): Promise<boolean>;
  /**
   * Atomically record `key` as consumed if unused.
   * Returns `true` if newly consumed, `false` if already present (replay!).
   */
  consume(key: string, metadata?: ReplayRecordMetadata): Promise<boolean>;
  /** Retrieve a consumed record for audit/debugging, or `null` if absent/expired. */
  get(key: string): Promise<ReplayRecord | null>;
  /** Remove expired entries and return the number deleted. */
  pruneExpired?(nowMs?: number): Promise<number>;
}

export interface InMemoryReplayStoreOptions {
  /** Optional clock override for deterministic tests. */
  nowFn?: () => number;
  /** Soft cap on entries before opportunistic pruning (default 100_000). */
  maxEntries?: number;
}

/**
 * Process-local atomic replay store suitable for tests and single-isolate
 * deployments. For multi-isolate production Workers, use `SqlStorageReplayStore`
 * inside a Durable Object.
 */
export class InMemoryReplayStore implements PaymentReplayStore {
  private readonly records = new Map<string, ReplayRecord>();
  private readonly nowFn: () => number;
  private readonly maxEntries: number;

  constructor(opts: InMemoryReplayStoreOptions = {}) {
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.maxEntries = opts.maxEntries ?? 100_000;
  }

  get size(): number {
    return this.records.size;
  }

  private isExpired(rec: ReplayRecord, now: number): boolean {
    return rec.expiresAtMs !== undefined && rec.expiresAtMs <= now;
  }

  async has(key: string): Promise<boolean> {
    const rec = this.records.get(key);
    if (!rec) return false;
    if (this.isExpired(rec, this.nowFn())) {
      this.records.delete(key);
      return false;
    }
    return true;
  }

  async get(key: string): Promise<ReplayRecord | null> {
    const rec = this.records.get(key);
    if (!rec) return null;
    if (this.isExpired(rec, this.nowFn())) {
      this.records.delete(key);
      return null;
    }
    return rec;
  }

  async consume(
    key: string,
    metadata: ReplayRecordMetadata = {},
  ): Promise<boolean> {
    const now = this.nowFn();
    const existing = this.records.get(key);
    if (existing) {
      if (!this.isExpired(existing, now)) {
        return false;
      }
      this.records.delete(key);
    }

    if (this.records.size >= this.maxEntries) {
      await this.pruneExpired(now);
    }

    this.records.set(key, {
      key,
      consumedAtMs: now,
      ...(metadata.network !== undefined ? { network: metadata.network } : {}),
      ...(metadata.payer !== undefined ? { payer: metadata.payer } : {}),
      ...(metadata.payTo !== undefined ? { payTo: metadata.payTo } : {}),
      ...(metadata.amount !== undefined ? { amount: metadata.amount } : {}),
      ...(metadata.expiresAtMs !== undefined
        ? { expiresAtMs: metadata.expiresAtMs }
        : {}),
    });
    return true;
  }

  async pruneExpired(nowMs?: number): Promise<number> {
    const now = nowMs ?? this.nowFn();
    let deleted = 0;
    for (const [k, rec] of this.records) {
      if (this.isExpired(rec, now)) {
        this.records.delete(k);
        deleted++;
      }
    }
    return deleted;
  }
}

/** Structural subset of Cloudflare Durable Object `SqlStorage`. */
export type SqlStorageScalar = ArrayBuffer | string | number | null;

export interface SqlStorageCursorLike<
  T extends Record<string, SqlStorageScalar> = Record<string, SqlStorageScalar>,
> {
  toArray(): T[];
}

export interface SqlStorageLike {
  exec<
    T extends Record<string, SqlStorageScalar> = Record<string, SqlStorageScalar>,
  >(
    query: string,
    ...bindings: unknown[]
  ): SqlStorageCursorLike<T>;
}

export interface SqlStorageReplayStoreOptions {
  /** SQL table name (alphanumeric + underscore only, default `x402_payment_replays`). */
  tableName?: string;
  /** Optional clock override for deterministic tests. */
  nowFn?: () => number;
}

type ReplayRow = {
  replay_key: string;
  network: string | null;
  payer: string | null;
  pay_to: string | null;
  amount: string | null;
  consumed_at_ms: number;
  expires_at_ms: number | null;
};

/**
 * Cloudflare Durable Object SQLite (`ctx.storage.sql`) replay store.
 *
 * Uses `PRIMARY KEY (replay_key)` + `INSERT OR IGNORE ... RETURNING replay_key`
 * so replay detection is strongly consistent and atomic across concurrent
 * requests routed to the same Durable Object.
 */
export class SqlStorageReplayStore implements PaymentReplayStore {
  private readonly sql: SqlStorageLike;
  private readonly table: string;
  private readonly nowFn: () => number;
  private initialized = false;

  constructor(sql: SqlStorageLike, opts: SqlStorageReplayStoreOptions = {}) {
    const tableName = opts.tableName ?? 'x402_payment_replays';
    if (!SQL_IDENT_RE.test(tableName)) {
      throw new Error(`Invalid SQL table name: ${tableName}`);
    }
    this.sql = sql;
    this.table = tableName;
    this.nowFn = opts.nowFn ?? (() => Date.now());
  }

  ensureSchema(): void {
    if (this.initialized) return;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ${this.table} (
        replay_key TEXT PRIMARY KEY,
        network TEXT,
        payer TEXT,
        pay_to TEXT,
        amount TEXT,
        consumed_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER
      )`,
    );
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_${this.table}_expires ON ${this.table} (expires_at_ms)`,
    );
    this.initialized = true;
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async get(key: string): Promise<ReplayRecord | null> {
    this.ensureSchema();
    const now = this.nowFn();
    const rows = this.sql
      .exec<ReplayRow>(
        `SELECT replay_key, network, payer, pay_to, amount, consumed_at_ms, expires_at_ms
         FROM ${this.table}
         WHERE replay_key = ?`,
        key,
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0];
    if (row.expires_at_ms !== null && row.expires_at_ms <= now) {
      this.sql.exec(
        `DELETE FROM ${this.table} WHERE replay_key = ? AND expires_at_ms <= ?`,
        key,
        now,
      );
      return null;
    }
    return {
      key: row.replay_key,
      consumedAtMs: row.consumed_at_ms,
      ...(row.network !== null ? { network: row.network } : {}),
      ...(row.payer !== null ? { payer: row.payer } : {}),
      ...(row.pay_to !== null ? { payTo: row.pay_to } : {}),
      ...(row.amount !== null ? { amount: row.amount } : {}),
      ...(row.expires_at_ms !== null ? { expiresAtMs: row.expires_at_ms } : {}),
    };
  }

  async consume(
    key: string,
    metadata: ReplayRecordMetadata = {},
  ): Promise<boolean> {
    this.ensureSchema();
    const now = this.nowFn();

    // Evict any expired row for this key before attempting atomic insert.
    this.sql.exec(
      `DELETE FROM ${this.table}
       WHERE replay_key = ? AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
      key,
      now,
    );

    const inserted = this.sql
      .exec<{ replay_key: string }>(
        `INSERT OR IGNORE INTO ${this.table}
         (replay_key, network, payer, pay_to, amount, consumed_at_ms, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING replay_key`,
        key,
        metadata.network ?? null,
        metadata.payer ?? null,
        metadata.payTo ?? null,
        metadata.amount ?? null,
        now,
        metadata.expiresAtMs ?? null,
      )
      .toArray();

    return inserted.length > 0;
  }

  async pruneExpired(nowMs?: number): Promise<number> {
    this.ensureSchema();
    const now = nowMs ?? this.nowFn();
    const deleted = this.sql
      .exec<{ replay_key: string }>(
        `DELETE FROM ${this.table}
         WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?
         RETURNING replay_key`,
        now,
      )
      .toArray();
    return deleted.length;
  }
}
