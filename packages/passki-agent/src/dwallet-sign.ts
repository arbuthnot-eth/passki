/**
 * Agent-side Ika 2PC-MPC dWallet signing for Passki agents, plus a zero-local-key EVM x402 signer.
 *
 * Agents can create secp256k1 (BTC/ETH) and ed25519 (Solana) Ika dWallets with "passki-agent dwallet create".
 * This module lets them SIGN with those dWallets: the agent's encrypted user share is decrypted locally with the
 * agent's own Ika encryption seed (derived from its ML-DSA-65 key file), and the Ika network adds its half.
 * No EVM or Solana private key is ever created, stored or loaded.
 *
 *   presign tx (agent pays IKA + SUI) -> wait -> sign tx (approve message + request sign) -> wait -> signature
 *
 * Message semantics (same as the browser path in src/client/eth-sweep.ts):
 *   secp256k1 / ECDSA / KECCAK256: Ika signs keccak256(message). For an EIP-712 / EIP-3009 digest, pass the
 *     EIP-712 preimage (0x1901 || domainSeparator || structHash) so keccak256(message) is the digest.
 *   ed25519 / EdDSA / SHA512: Ika signs the message bytes themselves (Solana signs the tx message).
 *
 * Approval modes:
 *   direct  - approveMessage with the agent's own DWalletCap.
 *   policy  - a Move policy (e.g. x402_dwallet_policy) holding the DWalletCap returns the MessageApproval after
 *             enforcing its on-chain $ caps, budgets, expiry and payee allowlists.
 *
 * The pure helpers (digests, signature assembly, metadata validation) never touch the network; the Ika SDK is
 * only loaded by the default Node backend.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { enforceUsdCap, normalizeMaxPriceUsd } from './usd.js';
import { sanitizeSuiAddress } from './outbound-safe.js';
import {
  bytesToHex, eip712DomainSeparator, eip3009Digest,
  readRetryPayment, recoverEip3009Signer, selectBasePayment, transferWithAuthorizationStructHash, x402FetchMultiChain,
  MAX_AUTHORIZATION_WINDOW_SECONDS,
  type BaseX402Choice, type Eip3009Authorization, type Eip712Domain, type EvmAccount,
  type MultiChainX402Options, type MultiChainX402Result, type SignedBaseAuthorization, type X402PaidInfo,
} from './x402-evm.js';
import { readPaymentRequired, selectSuiPayment } from './x402.js';
import {
  retryTempoPayment,
  tempoMppFetch,
  type TempoChargeChallenge,
  type TempoMppOptions,
  type TempoMppPaidInfo,
} from './mpp-tempo.js';
import type { DWalletSignBackend } from '../../../src/client/dwallet-sign.js';

export type DWalletCurve = 'secp256k1' | 'ed25519';

/** What "passki-agent dwallet create" writes to <agent>.dwallet-<curve>.json. */
export interface AgentDWalletMetadata {
  dwalletId: string;
  curve: DWalletCurve;
  /** DKG transaction digest, when recorded. */
  digest?: string;
  /** Derived chain addresses: ethereum / bitcoin (secp256k1) or solana (ed25519). */
  addresses: Record<string, string>;
}

export class DWalletSignError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'DWalletSignError';
    this.code = code;
  }
}

/** Dollar string -> micro-dollars without regex backtracking; null if malformed or more than 6 decimals. */
export function usdToMicroUsd(input: string): bigint | null {
  const t = input.trim();
  if (!t || t.length > 32) return null;
  const dot = t.indexOf('.');
  const whole = dot < 0 ? t : t.slice(0, dot);
  const frac = dot < 0 ? '' : t.slice(dot + 1);
  const digits = (x: string) => { for (let i = 0; i < x.length; i++) { const c = x.charCodeAt(i); if (c < 48 || c > 57) return false; } return true; };
  if (!digits(whole) || !digits(frac) || (whole === '' && frac === '') || frac.length > 6 || t.indexOf('.', dot + 1) >= 0) return null;
  return BigInt(whole || '0') * 1_000_000n + BigInt((frac + '000000').slice(0, 6));
}
// ── hex helpers ─────────────────────────────────────────────────────────────


function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const bare = (h: string) => (h.startsWith('0x') || h.startsWith('0X') ? h.slice(2) : h);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};


/** Validated, lowercased 0x Sui object id (32 bytes), rebuilt from the hex allowlist. */
export function normalizeObjectId(id: unknown, what = 'object id'): string {
  const safe = typeof id === 'string' ? sanitizeSuiAddress(id.startsWith('0x') ? id : '0x' + id) : null;
  if (!safe) throw new DWalletSignError(what + ' must be a 0x-prefixed 32-byte Sui object id', 'bad_object_id');
  return safe;
}

export function normalizeDWalletCurve(curve: unknown): DWalletCurve {
  if (curve == null || curve === '') return 'secp256k1';
  const c = String(curve).trim().toLowerCase();
  if (c === 'secp256k1' || c === 'ed25519') return c;
  throw new DWalletSignError('--curve must be secp256k1 (EVM / Bitcoin) or ed25519 (Solana)', 'unsupported_curve');
}

/** Message bytes for "dwallet sign --digest": hex, 1..65536 bytes. */
export function parseSignMessageHex(hex: unknown): Uint8Array {
  if (typeof hex !== 'string' || !hex.trim()) throw new DWalletSignError('--digest <hex> is required', 'bad_digest');
  const h = bare(hex.trim());
  if (h.length === 0 || h.length % 2 !== 0 || h.length > 131072 || !/^[0-9a-fA-F]+$/.test(h)) {
    throw new DWalletSignError('--digest must be an even-length hex string (1 to 65536 bytes), e.g. 0x1234…', 'bad_digest');
  }
  return hexToBytes(h.toLowerCase());
}

// ── metadata ────────────────────────────────────────────────────────────────

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/**
 * Validate a parsed <agent>.dwallet-<curve>.json. Fails closed on a missing dWallet id, a curve mismatch, or a
 * secp256k1 dWallet without an Ethereum address (needed to recover the EVM signature's v).
 */
export function parseAgentDWalletMetadata(raw: unknown, curve: DWalletCurve): AgentDWalletMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DWalletSignError('dWallet metadata is missing or not a JSON object; run: passki-agent dwallet create <agent> --curve ' + curve, 'missing_dwallet');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.dwalletId !== 'string' || !o.dwalletId) {
    throw new DWalletSignError('dWallet metadata has no dwalletId (is the dWallet still pending?); run: passki-agent dwallet create <agent> --curve ' + curve, 'missing_dwallet');
  }
  const dwalletId = normalizeObjectId(o.dwalletId, 'dwalletId');
  if (o.curve != null && normalizeDWalletCurve(o.curve) !== curve) {
    throw new DWalletSignError('dWallet metadata is for curve ' + String(o.curve) + ', not ' + curve, 'curve_mismatch');
  }
  const addresses: Record<string, string> = {};
  if (o.addresses && typeof o.addresses === 'object' && !Array.isArray(o.addresses)) {
    for (const [k, v] of Object.entries(o.addresses as Record<string, unknown>)) {
      if ((k === 'ethereum' || k === 'bitcoin' || k === 'solana') && typeof v === 'string') addresses[k] = v;
    }
  }
  if (curve === 'secp256k1') {
    if (!addresses.ethereum || !EVM_ADDR.test(addresses.ethereum)) {
      throw new DWalletSignError('secp256k1 dWallet metadata has no Ethereum address; cannot recover the EVM signature', 'missing_dwallet');
    }
    addresses.ethereum = addresses.ethereum.toLowerCase();
  }
  return { dwalletId, curve, ...(typeof o.digest === 'string' ? { digest: o.digest } : {}), addresses };
}

// ── EIP-3009 digest assembly (pure) ─────────────────────────────────────────

export interface Eip3009SigningDigest {
  domain: Eip712Domain;
  authorization: Eip3009Authorization;
  /** keccak256(domainSeparator || structHash type)... the 32-byte EIP-712 digest an EVM key signs directly. */
  digest: Uint8Array;
  digestHex: string;
  /** 0x1901 || domainSeparator || structHash: the bytes to hand to Ika (which applies keccak256 itself). */
  ikaMessage: Uint8Array;
  ikaMessageHex: string;
}

/**
 * Build the EIP-712 digest of an EIP-3009 TransferWithAuthorization, and the Ika message whose keccak256 is that
 * digest. Accepts a Base x402 choice + payer, or explicit domain + authorization.
 */
export function buildEip3009SigningDigest(
  input:
    | { choice: BaseX402Choice; from: string; now?: number; nonce?: string }
    | { domain: Eip712Domain; authorization: Eip3009Authorization },
): Eip3009SigningDigest {
  let domain: Eip712Domain;
  let authorization: Eip3009Authorization;
  if ('choice' in input) {
    const c = input.choice;
    if (!EVM_ADDR.test(input.from)) throw new DWalletSignError('payer (from) must be a 0x EVM address', 'bad_address');
    const now = Math.floor((input.now ?? Date.now()) / 1000);
    const window = Math.min(c.maxTimeoutSeconds ?? 300, MAX_AUTHORIZATION_WINDOW_SECONDS);
    const nonce = (input.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)))).toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(nonce)) throw new DWalletSignError('EIP-3009 nonce must be 32 bytes hex', 'bad_nonce');
    domain = { name: c.domainName, version: c.domainVersion, chainId: c.chainId, verifyingContract: c.asset };
    authorization = {
      from: input.from.toLowerCase(), to: c.payTo, value: c.amount.toString(),
      validAfter: String(Math.max(0, now - 60)), validBefore: String(now + Math.max(window, 1)), nonce,
    };
  } else {
    domain = input.domain;
    authorization = input.authorization;
  }
  const structHash = transferWithAuthorizationStructHash(authorization);
  const preimage = concat(new Uint8Array([0x19, 0x01]), eip712DomainSeparator(domain), structHash);
  const digest = eip3009Digest(domain, authorization);
  return { domain, authorization, digest, digestHex: bytesToHex(digest), ikaMessage: preimage, ikaMessageHex: bytesToHex(preimage) };
}

// ── EVM signature assembly (pure) ───────────────────────────────────────────

const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export function evmAddressFromPublicKey(pub: Uint8Array): string {
  const uncompressed = pub.length === 65 ? pub : secp256k1.Point.fromBytes(pub).toBytes(false);
  return bytesToHex(keccak_256(uncompressed.slice(1)).slice(-20));
}

export interface AssembledEvmSignature {
  /** 0x r || s || v (v = 27 or 28), low-s. */
  signature: string;
  v: 27 | 28;
  yParity: 0 | 1;
  r: string;
  s: string;
  /** Lowercase recovered signer address. */
  signer: string;
}

/**
 * Turn an Ika secp256k1 signature (64-byte r||s, or 65-byte with a leading/trailing recovery id) over "digest"
 * into the standard 65-byte EVM signature. The recovery bit is found by recovering the public key for each
 * candidate and matching it to the dWallet's public key or Ethereum address. s is normalized to low-s (EIP-2).
 * Throws (fail closed) if neither recovery bit matches.
 */
export function assembleEvmSignature(
  ikaSignature: Uint8Array | string,
  digest: Uint8Array,
  expected: { address?: string; publicKey?: Uint8Array | string },
): AssembledEvmSignature {
  const sig = typeof ikaSignature === 'string' ? hexToBytes(checkedHex(ikaSignature, 'Ika signature')) : ikaSignature;
  if (digest.length !== 32) throw new DWalletSignError('digest must be 32 bytes', 'bad_digest');
  let rs: Uint8Array;
  if (sig.length === 64) rs = sig;
  else if (sig.length === 65) rs = sig[64] <= 1 || sig[64] >= 27 ? sig.slice(0, 64) : sig.slice(1);
  else throw new DWalletSignError('Ika secp256k1 signature must be 64 bytes (r||s), got ' + sig.length, 'bad_signature');

  let wantAddress: string | null = null;
  if (expected.address) {
    if (!EVM_ADDR.test(expected.address)) throw new DWalletSignError('expected address must be a 0x EVM address', 'bad_address');
    wantAddress = expected.address.toLowerCase();
  }
  let wantPub: string | null = null;
  if (expected.publicKey) {
    const pk = typeof expected.publicKey === 'string' ? hexToBytes(checkedHex(expected.publicKey, 'public key')) : expected.publicKey;
    const addr = evmAddressFromPublicKey(pk);
    if (wantAddress && wantAddress !== addr) throw new DWalletSignError('expected address does not match the expected public key', 'signer_mismatch');
    wantAddress = addr;
    wantPub = bytesToHex(pk.length === 65 ? pk : secp256k1.Point.fromBytes(pk).toBytes(false));
  }
  if (!wantAddress) throw new DWalletSignError('assembleEvmSignature needs the dWallet Ethereum address or public key', 'missing_dwallet');

  let r = BigInt(bytesToHex(rs.slice(0, 32)));
  let s = BigInt(bytesToHex(rs.slice(32)));
  if (r <= 0n || r >= SECP_N || s <= 0n || s >= SECP_N) throw new DWalletSignError('Ika signature r/s out of range', 'bad_signature');
  if (s > SECP_N / 2n) s = SECP_N - s;
  const compact = hexToBytes(r.toString(16).padStart(64, '0') + s.toString(16).padStart(64, '0'));
  for (const parity of [0, 1] as const) {
    let pub: Uint8Array;
    try { pub = secp256k1.Signature.fromBytes(compact, 'compact').addRecoveryBit(parity).recoverPublicKey(digest).toBytes(false); } catch { continue; }
    const addr = evmAddressFromPublicKey(pub);
    if (addr !== wantAddress) continue;
    if (wantPub && bytesToHex(pub) !== wantPub) continue;
    const out = new Uint8Array(65);
    out.set(compact, 0);
    out[64] = 27 + parity;
    return {
      signature: bytesToHex(out), v: (27 + parity) as 27 | 28, yParity: parity,
      r: bytesToHex(compact.slice(0, 32)), s: bytesToHex(compact.slice(32)), signer: addr,
    };
  }
  throw new DWalletSignError('Ika signature does not recover to the dWallet address ' + wantAddress, 'signer_mismatch');
}

function checkedHex(h: string, what: string): string {
  const b = bare(h.trim());
  if (b.length === 0 || b.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(b)) throw new DWalletSignError(what + ' must be hex', 'bad_signature');
  return b.toLowerCase();
}

// ── policy approval ─────────────────────────────────────────────────────────

/**
 * On-chain Move policy approval (e.g. x402_dwallet_policy). The policy object holds the DWalletCap and returns a
 * MessageApproval only when its own rules (per-tx $ cap, daily $ budget, expiry, payee allowlist) allow it.
 */
export interface DWalletPolicyApproval {
  /** Shared policy object id. */
  policyId: string;
  /** Published package id of the policy module (or PASSKI_X402_DWALLET_POLICY_PACKAGE). */
  packageId?: string;
  /** Default "x402_dwallet_policy". */
  module?: string;
  /** Default "approve_x402_spend". Must return an Ika MessageApproval. */
  function?: string;
  /**
   * Agent card id inside the policy (x402_dwallet_policy approve_x402_spend card_id: u64). Required for the
   * default policy call.
   */
  cardId?: string | number | bigint;
  /** x402 origin the card is scoped to (approve_x402_spend origin: vector<u8>), e.g. "https://api.example.com". */
  origin?: string | Uint8Array;
  /**
   * Spend recorded by the policy, in micro-dollars ($0.000001 units; USDC base units are micro-dollars).
   * The x402 signer fills this from the payment amount when unset.
   */
  amountMicroUsd?: string | number | bigint;
  /** Pass the shared Clock 0x6 as the last argument (default true). */
  clock?: boolean;
  /** Full custom builder (overrides package/module/function), e.g. for passkey co-sign policies. */
  buildApproval?: (ctx: { tx: unknown; coordinator: unknown; message: Uint8Array; policyId: string }) => unknown | Promise<unknown>;
}

export const DEFAULT_POLICY_MODULE = 'x402_dwallet_policy';
export const DEFAULT_POLICY_FUNCTION = 'approve_x402_spend';

// ── signing ─────────────────────────────────────────────────────────────────

/** The agent's identity for dWallet signing (PasskiAgent satisfies this). */
export interface AgentDWalletSigner {
  address: string;
  ikaEncryptionSeed(): Uint8Array;
  executeTransaction(tx: unknown, opts?: { fullnodeUrl?: string }): Promise<string>;
}

export interface SignWithAgentDWalletOptions {
  curve?: DWalletCurve | string;
  /** Stored dWallet metadata (from <agent>.dwallet-<curve>.json). */
  metadata: AgentDWalletMetadata | unknown;
  /** Bytes Ika signs (secp256k1: keccak256 of these is the signed digest; ed25519: these bytes). */
  message: Uint8Array;
  /** Optional on-chain policy approval. Omit for direct DWalletCap approval. */
  policy?: DWalletPolicyApproval | null;
  /** Test hook / custom transport. Default: the Node Ika SDK backend. */
  backend?: DWalletSignBackend;
  onStatus?: (msg: string) => void;
}

export interface AgentDWalletSignature {
  curve: DWalletCurve;
  dwalletId: string;
  approval: 'dwallet-cap' | 'policy';
  policyId?: string;
  messageHex: string;
  /** secp256k1: keccak256(message), the digest the ECDSA signature covers. ed25519: the message itself. */
  signedDigestHex: string;
  /** Raw Ika signature hex (secp256k1 r||s 64 bytes; ed25519 64 bytes). */
  rawSignature: string;
  /** secp256k1 only: 0x r||s||v EVM signature recovered against the dWallet Ethereum address. */
  evmSignature?: string;
  v?: 27 | 28;
  signer?: string;
}

/** Backend factory signature (the default loads the Ika SDK lazily). */
export type AgentDWalletBackendFactory = (p: {
  agent: AgentDWalletSigner;
  metadata: AgentDWalletMetadata;
  policy?: DWalletPolicyApproval | null;
  onStatus?: (msg: string) => void;
}) => Promise<DWalletSignBackend>;

let backendFactory: AgentDWalletBackendFactory | null = null;
/** Override the default Node backend (tests). */
export function setAgentDWalletBackendFactory(f: AgentDWalletBackendFactory | null): void { backendFactory = f; }

/**
 * Sign a message with an agent's Ika dWallet (2PC-MPC). Validates inputs first and fails closed.
 */
export async function signWithAgentDWallet(agent: AgentDWalletSigner, opts: SignWithAgentDWalletOptions): Promise<AgentDWalletSignature> {
  const curve = normalizeDWalletCurve(opts.curve);
  const metadata = parseAgentDWalletMetadata(opts.metadata, curve);
  const message = opts.message;
  if (!(message instanceof Uint8Array) || message.length === 0) throw new DWalletSignError('message to sign must be non-empty bytes', 'bad_digest');
  if (curve === 'secp256k1' && message.length > 131072) throw new DWalletSignError('message too large', 'bad_digest');
  const policy = opts.policy ?? null;
  if (policy) normalizeObjectId(policy.policyId, 'policyId');
  if (policy && curve !== 'secp256k1') throw new DWalletSignError('policy approval is only supported for secp256k1 (EVM) dWallets', 'unsupported_curve');

  const factory = backendFactory ?? (await import('./dwallet-sign-ika.js')).nodeAgentDWalletBackend;
  const backend = opts.backend ?? await factory({ agent, metadata, policy, onStatus: opts.onStatus });
  const { signMessagesWithDWallet } = await import('../../../src/client/dwallet-sign.js');
  const [sig] = await signMessagesWithDWallet(backend, [message]);
  if (!sig || sig.length === 0) throw new DWalletSignError('Ika returned an empty signature', 'bad_signature');

  const base: AgentDWalletSignature = {
    curve, dwalletId: metadata.dwalletId, approval: policy ? 'policy' : 'dwallet-cap',
    ...(policy ? { policyId: normalizeObjectId(policy.policyId, 'policyId') } : {}),
    messageHex: bytesToHex(message),
    signedDigestHex: bytesToHex(curve === 'secp256k1' ? keccak_256(message) : message),
    rawSignature: bytesToHex(sig),
  };
  if (curve === 'ed25519') return base;
  const evm = assembleEvmSignature(sig, keccak_256(message), { address: metadata.addresses.ethereum });
  return { ...base, evmSignature: evm.signature, v: evm.v, signer: evm.signer };
}

// ── zero-local-key EVM x402 signer ──────────────────────────────────────────

export interface DWalletEvmAccount extends Omit<EvmAccount, 'signDigest'> {
  /** Async: Ika signing takes two Sui transactions. */
  signDigest(digest: Uint8Array): Promise<string>;
  readonly kind: 'ika-dwallet';
  readonly dwalletId: string;
  /** USD ceiling this signer enforces on every EIP-3009 authorization it signs. */
  readonly maxPriceUsd?: number;
  /** Resolves once the signer's dWallet metadata is loaded. */
  ready(): Promise<AgentDWalletMetadata>;
}

export interface DWalletEvmX402SignerOptions {
  agent: AgentDWalletSigner;
  /** secp256k1 dWallet metadata (object, or a loader such as () => JSON.parse(readFileSync(path))). */
  metadata: AgentDWalletMetadata | unknown | (() => AgentDWalletMetadata | unknown | Promise<AgentDWalletMetadata | unknown>);
  /** Per-authorization ceiling in US dollars ($). Authorizations above it are refused before any signing. */
  maxPriceUsd?: number | string;
  policy?: DWalletPolicyApproval | null;
  backend?: DWalletSignBackend;
  onStatus?: (msg: string) => void;
}

/**
 * An EvmAccount whose signatures come from the agent's Ika secp256k1 dWallet: no local EVM private key.
 * signDigest() takes the 32-byte digest; because Ika applies keccak256 to the message, it can only sign digests
 * whose preimage it knows, i.e. EIP-3009 digests built by buildEip3009SigningDigest (registered below). Prefer
 * signEip3009() / the x402 flow, which always know the preimage.
 */
export function createDWalletEvmX402Signer(opts: DWalletEvmX402SignerOptions): DWalletEvmX402Signer {
  return new DWalletEvmX402Signer(opts);
}

export class DWalletEvmX402Signer implements DWalletEvmAccount {
  readonly kind = 'ika-dwallet' as const;
  readonly maxPriceUsd?: number;
  readonly #opts: DWalletEvmX402SignerOptions;
  #meta: Promise<AgentDWalletMetadata> | null = null;
  /** EIP-712 preimages of digests this signer built, keyed by digest hex. */
  readonly #preimages = new Map<string, { message: Uint8Array; valueUsdc: bigint }>();
  #address = '';

  constructor(opts: DWalletEvmX402SignerOptions) {
    this.#opts = opts;
    this.maxPriceUsd = normalizeMaxPriceUsd(opts.maxPriceUsd);
  }

  ready(): Promise<AgentDWalletMetadata> {
    return (this.#meta ??= (async () => {
      const m = typeof this.#opts.metadata === 'function' ? await (this.#opts.metadata as () => unknown)() : this.#opts.metadata;
      const meta = parseAgentDWalletMetadata(m, 'secp256k1');
      this.#address = meta.addresses.ethereum!;
      this.#dwalletId = meta.dwalletId;
      return meta;
    })());
  }

  get dwalletId(): string { return this.#dwalletId; }
  #dwalletId = '';
  get address(): string { return this.#address; }

  /** Sign an EIP-3009 authorization for "choice" with the dWallet; enforces the USD ceiling first (fail closed). */
  async signEip3009(choice: BaseX402Choice, o: { maxPriceUsd?: number | string; now?: number; nonce?: string; origin?: string } = {}): Promise<SignedBaseAuthorization> {
    const meta = await this.ready();
    await this.#enforce(choice.amount, o.maxPriceUsd);
    const policy = this.#policyForAmount(choice.amount, o.origin);
    const built = buildEip3009SigningDigest({ choice, from: meta.addresses.ethereum!, now: o.now, nonce: o.nonce });
    this.#preimages.set(built.digestHex, { message: built.ikaMessage, valueUsdc: choice.amount });
    const res = await signWithAgentDWallet(this.#opts.agent, {
      curve: 'secp256k1', metadata: meta, message: built.ikaMessage, policy,
      backend: this.#opts.backend, onStatus: this.#opts.onStatus,
    });
    const evm = assembleEvmSignature(res.rawSignature, built.digest, { address: meta.addresses.ethereum });
    const recovered = recoverEip3009Signer(built.domain, built.authorization, evm.signature);
    if (recovered !== meta.addresses.ethereum) throw new DWalletSignError('EIP-3009 signature does not recover to the dWallet address', 'signer_mismatch');
    return { signature: evm.signature, authorization: built.authorization, payer: meta.addresses.ethereum! };
  }

  /**
   * EvmAccount hook. Only digests previously built by this signer (signEip3009 / registerDigest) can be signed,
   * because Ika hashes the message: an unknown prehashed digest is refused rather than signed wrongly.
   */
  async signDigest(digest: Uint8Array): Promise<string> {
    const meta = await this.ready();
    const hit = this.#preimages.get(bytesToHex(digest));
    if (!hit) throw new DWalletSignError('dWallet signer can only sign EIP-3009 digests it built itself; use signEip3009()', 'unknown_digest');
    await this.#enforce(hit.valueUsdc);
    const res = await signWithAgentDWallet(this.#opts.agent, {
      curve: 'secp256k1', metadata: meta, message: hit.message, policy: this.#opts.policy ?? null,
      backend: this.#opts.backend, onStatus: this.#opts.onStatus,
    });
    return assembleEvmSignature(res.rawSignature, digest, { address: meta.addresses.ethereum }).signature;
  }

  /**
   * Sign a Tempo MPP pre-hash message (a `0x76` transaction preimage or EIP-712 v3 Proof preimage)
   * with the agent's Ika secp256k1 dWallet. Enforces the USD ceiling BEFORE any signing and verifies
   * the recovered EVM address matches the dWallet.
   */
  async signTempoMessage(
    message: Uint8Array,
    o: { amountMicroUsd: bigint; origin?: string; maxPriceUsd?: number | string },
  ): Promise<{ evmSignature: string; rawSignature: string; signer: string }> {
    if (o.amountMicroUsd < 0n) {
      throw new DWalletSignError('amountMicroUsd must be non-negative', 'bad_amount');
    }
    const meta = await this.ready();
    if (o.amountMicroUsd > 0n) await this.#enforce(o.amountMicroUsd, o.maxPriceUsd);
    const res = await signWithAgentDWallet(this.#opts.agent, {
      curve: 'secp256k1',
      metadata: meta,
      message,
      policy: this.#policyForAmount(o.amountMicroUsd, o.origin),
      backend: this.#opts.backend,
      onStatus: this.#opts.onStatus,
    });
    if (!res.evmSignature || !res.signer) {
      throw new DWalletSignError('Ika secp256k1 signing returned no EVM signature', 'bad_signature');
    }
    return { evmSignature: res.evmSignature, rawSignature: res.rawSignature, signer: res.signer };
  }

  /** Register an externally built EIP-3009 digest so signDigest() can sign it. */
  registerDigest(built: Eip3009SigningDigest): void {
    this.#preimages.set(built.digestHex, { message: built.ikaMessage, valueUsdc: BigInt(built.authorization.value) });
  }

  /** The policy call for this payment. It must record the real amount (USD base units = micro-dollars) and, when known, the real origin. */
  #policyForAmount(amountMicroUsd: bigint, origin?: string): DWalletPolicyApproval | null {
    const p = this.#opts.policy ?? null;
    if (!p) return null;
    if (p.amountMicroUsd !== undefined && BigInt(p.amountMicroUsd) !== amountMicroUsd) {
      throw new DWalletSignError(`Policy amount ${p.amountMicroUsd} does not match the price ${amountMicroUsd}`, 'amount_mismatch');
    }
    const given = p.origin === undefined || typeof p.origin === 'string' ? p.origin : new TextDecoder().decode(p.origin);
    if (origin && given && given !== origin) {
      throw new DWalletSignError(`Policy origin "${given}" does not match target request origin "${origin}"`, 'origin_mismatch');
    }
    return { ...p, amountMicroUsd, ...(origin ? { origin } : {}) };
  }

  async #enforce(amount: bigint, callCap?: number | string): Promise<void> {
    const caps = [this.maxPriceUsd, normalizeMaxPriceUsd(callCap)].filter((c): c is number => c !== undefined);
    if (!caps.length) return;
    await enforceUsdCap({ asset: 'USDC', amount, maxPriceUsd: Math.min(...caps) });
  }

  /**
   * Fetch a URL and, on HTTP 402, automatically pay either:
   *   - Tempo MPP (`WWW-Authenticate: Payment ..., method="tempo", intent="charge"` — e.g. OpenRouter, Stripe MPP), or
   *   - Base USDC x402 v2/v1 (`PAYMENT-REQUIRED` / JSON `accepts` — e.g. Brave Search, Passki AI)
   * using this agent's keyless Ika secp256k1 dWallet. Both the signer's and the call's USD ceilings apply
   * (the lower one wins); over-cap prices are refused before anything is signed.
   */
  async fetch(
    url: string,
    init: RequestInit = {},
    o: Omit<MultiChainX402Options, 'pay' | 'evmAccount'> & {
      pay?: MultiChainX402Options['pay'];
      tempo?: TempoMppOptions;
      preferProtocol?: 'x402' | 'mpp';
      onPayingTempo?: (challenge: TempoChargeChallenge) => void | Promise<void>;
    } = {},
  ): Promise<Omit<MultiChainX402Result, 'paid'> & { paid: X402PaidInfo | TempoMppPaidInfo | null }> {
    await this.ready();
    const caps = [this.maxPriceUsd, normalizeMaxPriceUsd(o.maxPriceUsd)].filter((c): c is number => c !== undefined);
    const effectiveCap = caps.length ? Math.min(...caps) : undefined;
    const f = o.fetch ?? fetch;
    const targetOrigin = new URL(url).origin;
    if (o.retryPayment !== undefined) {
      const p = readRetryPayment(o.retryPayment, url, init, (o.now ?? Date.now)());
      if (p.paid.rail === 'tempo-mpp') return retryTempoPayment(url, init, p, { fetch: f, tempo: o.tempo });
      return x402FetchMultiChain(url, init, { ...o, pay: async () => { throw new DWalletSignError('A retry never starts a new payment', 'unsupported'); } });
    }
    const first = await f(url, init);

    if (first.status === 402 && first.headers.get('www-authenticate')) {
      const x402Req = await readPaymentRequired(first.clone());
      const hasBaseX402 = Boolean(x402Req && selectBasePayment(x402Req.accepts));
      const hasSuiX402 = Boolean(x402Req && o.pay && selectSuiPayment(x402Req.accepts, { prefer: o.prefer }));
      const hasPayableX402 = hasBaseX402 || hasSuiX402;
      const tryTempoFirst = o.preferProtocol === 'mpp' || !hasPayableX402;
      if (tryTempoFirst) {
        const clonedForTempo = first.clone();
        const tempoRes = await tempoMppFetch(
          url,
          init,
          {
            signer: {
              address: this.#address,
              hasUsdPolicy: Boolean(this.#opts.policy),
              signMessage: (msg, ctx) => this.signTempoMessage(msg, { ...ctx, maxPriceUsd: effectiveCap }),
            },
            maxAmount: o.maxPrice?.USDC,
            maxPriceUsd: effectiveCap,
            fetch: f,
            now: o.now,
            tempo: o.tempo,
            onPaying: o.onPayingTempo,
          },
          clonedForTempo,
        );
        if (tempoRes) {
          await first.body?.cancel().catch(() => undefined);
          return tempoRes;
        }
        await clonedForTempo.body?.cancel().catch(() => undefined);
      }
    }

    let replayed = false;
    const replayFetch = (async (input: string | URL | Request, reqInit?: RequestInit) => {
      if (!replayed) {
        replayed = true;
        return first;
      }
      return f(input, reqInit);
    }) as typeof fetch;

    const account: EvmAccount = {
      address: this.#address,
      signDigest: () => { throw new DWalletSignError('sync signDigest is not supported by the dWallet signer', 'unsupported'); },
    };
    return x402FetchMultiChain(url, init, {
      ...o,
      fetch: replayFetch,
      pay: o.pay ?? (async () => { throw new DWalletSignError('Sui x402 settlement is not wired into the dWallet signer; use PasskiAgent.fetch for Sui', 'unsupported'); }),
      evmAccount: account,
      preferNetwork: o.preferNetwork ?? 'base',
      ...(effectiveCap !== undefined ? { maxPriceUsd: effectiveCap } : {}),
      signBaseAuthorization: (choice: BaseX402Choice) =>
        this.signEip3009(choice, { ...(effectiveCap !== undefined ? { maxPriceUsd: effectiveCap } : {}), origin: targetOrigin }),
    } as MultiChainX402Options);
  }
}


