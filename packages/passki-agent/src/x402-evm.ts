import { enforceUsdCap } from './usd.js';
import type { TempoMppPaidInfo } from './mpp-tempo.js';
/**
 * Base (EVM) x402 buyer support for Passki agents: the x402 "exact" scheme on Base mainnet (eip155:8453 / "base")
 * and Base Sepolia (eip155:84532 / "base-sepolia"), paid with a gasless EIP-3009 transferWithAuthorization that the
 * resource server (or its facilitator) relays on chain.
 *
 *   402 accepts[] → pick an "exact" Base USDC option → EIP-712 sign TransferWithAuthorization { from, to, value,
 *   validAfter, validBefore, nonce } with the agent's EVM key → retry with X-PAYMENT (v1) / PAYMENT-SIGNATURE (v2).
 *
 * Crypto uses only @noble/curves + @noble/hashes (already bundled by the agent build); signatures are checked
 * against viem in the tests. The EVM private key is never logged and key files are written with mode 0600.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  DEFAULT_MAX_PRICE, x402Fetch, readPaymentRequired, readPaymentResponse, selectSuiPayment,
  type X402Accept, type X402AssetKind, type X402Choice, type X402PaymentRequired,
} from './x402.js';

export type BaseNetwork = 'eip155:8453' | 'eip155:84532';
export type BaseNetworkName = 'base' | 'base-sepolia';

export interface BaseNetworkInfo {
  caip2: BaseNetwork;
  v1Name: BaseNetworkName;
  chainId: number;
  /** Native Circle USDC on that network. */
  usdc: string;
  /** EIP-712 domain of that USDC contract (used when the 402 does not carry extra.name / extra.version). */
  domainName: string;
  domainVersion: string;
}

export const BASE_NETWORKS: Record<BaseNetwork, BaseNetworkInfo> = {
  'eip155:8453': { caip2: 'eip155:8453', v1Name: 'base', chainId: 8453, usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', domainName: 'USD Coin', domainVersion: '2' },
  'eip155:84532': { caip2: 'eip155:84532', v1Name: 'base-sepolia', chainId: 84532, usdc: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', domainName: 'USDC', domainVersion: '2' },
};

/** Map an x402 network id (v1 name or CAIP-2) to a Base CAIP-2 id, or null if it isn't Base. */
export function normalizeBaseNetwork(network: string): BaseNetwork | null {
  const n = network.trim().toLowerCase();
  if (n === 'base' || n === 'eip155:8453') return 'eip155:8453';
  if (n === 'base-sepolia' || n === 'eip155:84532') return 'eip155:84532';
  return null;
}

export interface BaseX402Choice {
  accept: X402Accept;
  kind: 'USDC';
  network: BaseNetwork;
  chainId: number;
  amount: bigint;
  /** Lowercase 0x + 40 hex recipient. */
  payTo: string;
  /** Lowercase USDC contract (the EIP-712 verifyingContract). */
  asset: string;
  domainName: string;
  domainVersion: string;
  maxTimeoutSeconds?: number;
}

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;

/** "exact" Base USDC options from an accepts list: mainnet before Sepolia, in server order otherwise. */
export function selectBasePayment(accepts: X402Accept[]): BaseX402Choice | null {
  const out: BaseX402Choice[] = [];
  for (const accept of accepts) {
    if (accept.scheme !== 'exact') continue;
    const network = normalizeBaseNetwork(accept.network);
    if (!network) continue;
    const info = BASE_NETWORKS[network];
    if (accept.asset.trim().toLowerCase() !== info.usdc) continue;
    if (!EVM_ADDR.test(accept.payTo) || !/^\d+$/.test(accept.amount)) continue;
    const extra = (accept as { extra?: Record<string, unknown> }).extra;
    const name = extra && typeof extra.name === 'string' && extra.name ? extra.name : info.domainName;
    const version = extra && (typeof extra.version === 'string' || typeof extra.version === 'number') ? String(extra.version) : info.domainVersion;
    const mt = (accept as { maxTimeoutSeconds?: unknown }).maxTimeoutSeconds;
    out.push({
      accept, kind: 'USDC', network, chainId: info.chainId, amount: BigInt(accept.amount), payTo: accept.payTo.toLowerCase(),
      asset: info.usdc, domainName: name, domainVersion: version,
      ...(typeof mt === 'number' && Number.isFinite(mt) && mt > 0 ? { maxTimeoutSeconds: Math.floor(mt) } : {}),
    });
  }
  return out.sort((a, b) => (a.network === 'eip155:8453' ? 0 : 1) - (b.network === 'eip155:8453' ? 0 : 1))[0] ?? null;
}

// ── EVM keys ────────────────────────────────────────────────────────────────

export interface EvmAccount {
  /** Checksummed-free lowercase 0x + 40 hex address. */
  address: string;
  /** Signs a 32-byte digest; returns 0x r||s||v (v = 27/28). */
  signDigest(digest: Uint8Array): string;
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function bytesToHex(b: Uint8Array): string {
  let s = '0x';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** An EVM account from a 32-byte secp256k1 private key (0x-prefixed or bare hex). Errors never echo the key. */
export function evmAccountFromPrivateKey(key: string): EvmAccount {
  const k = key.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) throw new Error('EVM private key must be 32 bytes of hex (64 hex chars, optional 0x)');
  const priv = hexToBytes(k);
  if (!secp256k1.utils.isValidSecretKey(priv)) throw new Error('EVM private key is out of range for secp256k1');
  const pub = secp256k1.getPublicKey(priv, false);
  const address = bytesToHex(keccak_256(pub.slice(1)).slice(-20));
  return {
    address,
    signDigest(digest) {
      const sig = secp256k1.sign(digest, priv, { prehash: false, format: 'recovered', lowS: true } as never) as Uint8Array;
      const out = new Uint8Array(65);
      out.set(sig.slice(1), 0);
      out[64] = 27 + sig[0];
      return bytesToHex(out);
    },
  };
}

/** Fresh random EVM private key (0x + 64 hex), e.g. for "passki-agent evm-key <name> --generate". */
export function generateEvmPrivateKey(): string {
  for (;;) {
    const b = crypto.getRandomValues(new Uint8Array(32));
    if (secp256k1.utils.isValidSecretKey(b)) return bytesToHex(b);
  }
}

// ── EIP-712 ─────────────────────────────────────────────────────────────────

export interface Eip3009Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export const TRANSFER_WITH_AUTHORIZATION_TYPES = [
  { name: 'from', type: 'address' },
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' },
  { name: 'validBefore', type: 'uint256' },
  { name: 'nonce', type: 'bytes32' },
] as const;

const enc = new TextEncoder();
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function word(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 256n) throw new Error('EIP-712 uint256 out of range');
  return hexToBytes(n.toString(16).padStart(64, '0'));
}
function addrWord(a: string): Uint8Array {
  if (!EVM_ADDR.test(a)) throw new Error('EIP-712 address must be 0x + 40 hex');
  return hexToBytes(a.slice(2).toLowerCase().padStart(64, '0'));
}

export interface Eip712Domain { name: string; version: string; chainId: number; verifyingContract: string }

export function eip712DomainSeparator(d: Eip712Domain): Uint8Array {
  return keccak_256(concat(
    keccak_256(enc.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')),
    keccak_256(enc.encode(d.name)),
    keccak_256(enc.encode(d.version)),
    word(BigInt(d.chainId)),
    addrWord(d.verifyingContract),
  ));
}

export function transferWithAuthorizationStructHash(a: Eip3009Authorization): Uint8Array {
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) throw new Error('EIP-3009 nonce must be 32 bytes hex');
  return keccak_256(concat(
    keccak_256(enc.encode('TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)')),
    addrWord(a.from), addrWord(a.to), word(BigInt(a.value)), word(BigInt(a.validAfter)), word(BigInt(a.validBefore)), hexToBytes(a.nonce),
  ));
}

/** keccak256(0x1901 || domainSeparator || structHash): the digest the EVM key signs. */
export function eip3009Digest(domain: Eip712Domain, a: Eip3009Authorization): Uint8Array {
  return keccak_256(concat(new Uint8Array([0x19, 0x01]), eip712DomainSeparator(domain), transferWithAuthorizationStructHash(a)));
}

/** Recover the lowercase signer address of an EIP-3009 signature (0x r||s||v). */
export function recoverEip3009Signer(domain: Eip712Domain, a: Eip3009Authorization, signature: string): string {
  const sig = hexToBytes(signature);
  if (sig.length !== 65) throw new Error('signature must be 65 bytes');
  let v = sig[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw new Error('bad recovery id');
  const rs = secp256k1.Signature.fromBytes(sig.slice(0, 64), 'compact').addRecoveryBit(v);
  const pub = rs.recoverPublicKey(eip3009Digest(domain, a)).toBytes(false);
  return bytesToHex(keccak_256(pub.slice(1)).slice(-20));
}

// ── authorization + header ──────────────────────────────────────────────────

/** Longest validity window the agent will sign, whatever the server asks (seconds). */
export const MAX_AUTHORIZATION_WINDOW_SECONDS = 3600;
const DEFAULT_TIMEOUT_SECONDS = 300;
/** Backdate validAfter to tolerate clock skew between agent and chain. */
const CLOCK_SKEW_SECONDS = 60;

export interface SignedBaseAuthorization {
  signature: string;
  authorization: Eip3009Authorization;
  payer: string;
}

/** Build and sign an EIP-3009 authorization for a Base x402 option. */
export function signBaseAuthorization(choice: BaseX402Choice, account: EvmAccount, opts: { now?: number; nonce?: string } = {}): SignedBaseAuthorization {
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const window = Math.min(choice.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, MAX_AUTHORIZATION_WINDOW_SECONDS);
  const nonce = opts.nonce ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const authorization: Eip3009Authorization = {
    from: account.address,
    to: choice.payTo,
    value: choice.amount.toString(),
    validAfter: String(Math.max(0, now - CLOCK_SKEW_SECONDS)),
    validBefore: String(now + Math.max(window, 1)),
    nonce: nonce.toLowerCase(),
  };
  const domain = { name: choice.domainName, version: choice.domainVersion, chainId: choice.chainId, verifyingContract: choice.asset };
  return { signature: account.signDigest(eip3009Digest(domain, authorization)), authorization, payer: account.address };
}

function b64encode(s: string): string {
  const bytes = enc.encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * Encode the payment header(s) for a signed Base authorization. v1 challenges get X-PAYMENT with the v1 network
 * name ("base"); v2 challenges get PAYMENT-SIGNATURE with CAIP-2 and the accepted requirement echoed back.
 */
export function encodeBasePaymentHeaders(p: { x402Version: number; choice: BaseX402Choice; signed: SignedBaseAuthorization }): Record<string, string> {
  const payload = { signature: p.signed.signature, authorization: p.signed.authorization };
  if (p.x402Version >= 2) {
    const accepted = { ...p.choice.accept, network: p.choice.network };
    return { 'payment-signature': b64encode(JSON.stringify({ x402Version: 2, scheme: 'exact', network: p.choice.network, accepted, payload })) };
  }
  return { 'x-payment': b64encode(JSON.stringify({ x402Version: 1, scheme: 'exact', network: BASE_NETWORKS[p.choice.network].v1Name, payload })) };
}

// ── fetch ───────────────────────────────────────────────────────────────────

export type X402NetworkPreference = 'sui' | 'base';

/** What a paid x402 call reports. Sui payments keep the historical shape; Base payments add EVM fields. */
export type X402PaidInfo =
  | { digest: string; network: 'sui:mainnet' | 'sui:testnet'; asset: X402AssetKind; coinType: string; amount: string; payTo: string }
  | {
    /** Base settlement tx hash from PAYMENT-RESPONSE when the server reports one, else the EIP-3009 nonce. */
    digest: string;
    network: BaseNetwork;
    asset: 'USDC';
    /** USDC contract address on Base. */
    coinType: string;
    amount: string;
    payTo: string;
    rail: 'base-eip3009';
    payer: string;
    nonce: string;
    authorization: Eip3009Authorization;
  };

/**
 * The seller received a signed payment but the connection failed, so it may or may not have been charged.
 * Fetch again with `retryPayment` to send the same signature, which can only settle once.
 */
export class X402PaymentUnsettledError extends Error {
  readonly retryPayment: string;
  constructor(retryPayment: string, cause: unknown) {
    super('The connection failed after the payment was sent, so it may still settle. Retry the same request with retryPayment to avoid paying twice.', { cause });
    this.name = 'X402PaymentUnsettledError';
    this.retryPayment = retryPayment;
  }
}

type BasePaidInfo = Extract<X402PaidInfo, { rail: 'base-eip3009' }>;
/** What a retryPayment string holds: one signed payment, tied to the request it was made for. */
export interface RetryPayment {
  v: 1;
  request: string;
  /** Unix seconds after which the signature cannot settle; null when it is already broadcast. */
  validBefore: number | null;
  headers: Record<string, string>;
  /** Tempo push mode: the signed transaction, so a retry can broadcast it again (same nonce, so it runs once). */
  rawTx?: string;
  paid: BasePaidInfo | TempoMppPaidInfo;
}

/** Fingerprint of url + method + body, so a payment can only be retried for the request it was made for. */
export function requestFingerprint(url: string, init: RequestInit): string {
  const b = init.body;
  const body = b == null ? new Uint8Array(0) : typeof b === 'string' ? enc.encode(b)
    : b instanceof Uint8Array ? b : b instanceof ArrayBuffer ? new Uint8Array(b) : null;
  if (!body) throw new Error('A paid request body must be a string or bytes, so it can be sent again');
  const head = enc.encode(JSON.stringify([new URL(url).href, (init.method ?? 'GET').toUpperCase()]));
  return bytesToHex(keccak_256(concat(keccak_256(head), keccak_256(body))));
}

export function encodeRetryPayment(p: RetryPayment): string { return b64encode(JSON.stringify(p)); }

export function readRetryPayment(token: string, url: string, init: RequestInit, now: number): RetryPayment {
  let p: RetryPayment | null = null;
  try { p = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token), (c) => c.charCodeAt(0)))) as RetryPayment; } catch { /* reported below */ }
  if (p?.v !== 1 || typeof p.request !== 'string' || !p.headers || !Object.keys(p.headers).length || !p.paid?.rail
    || !(p.validBefore === null || Number.isFinite(p.validBefore))) throw new Error('retryPayment is not valid');
  if (p.request !== requestFingerprint(url, init)) throw new Error('retryPayment was made for a different request (url, method or body)');
  if (p.validBefore !== null && now >= p.validBefore * 1000) {
    throw new Error('retryPayment has expired. Check whether payment ' + p.paid.digest + ' from ' + p.paid.payer + ' settled on ' + p.paid.network + ' before paying again');
  }
  return p;
}

export interface MultiChainX402Options {
  pay: (choice: X402Choice) => Promise<string>;
  fetch?: typeof fetch;
  prefer?: X402AssetKind;
  maxPrice?: Partial<Record<X402AssetKind, bigint>>;
  signHeaders?: (paymentHeader: string) => Promise<Record<string, string>>;
  retries?: number;
  retryDelayMs?: number;
  onPaying?: (choice: X402Choice) => void | Promise<void>;
  /** Per-request ceiling in US dollars (see X402FetchOptions.maxPriceUsd). */
  maxPriceUsd?: number;
  getSuiUsdPrice?: () => Promise<number | null>;
  /** EVM account that signs Base EIP-3009 authorizations. Without it, Base options are ignored (Sui-only). */
  evmAccount?: EvmAccount | null;
  /** Which rail to try first when the 402 offers both (default "sui"). */
  preferNetwork?: X402NetworkPreference;
  onPayingBase?: (choice: BaseX402Choice) => void | Promise<void>;
  /**
   * Async authorization signer, e.g. an Ika dWallet signer with no local EVM key (createDWalletEvmX402Signer).
   * When set it signs instead of evmAccount.signDigest; evmAccount is still needed for rail selection.
   */
  signBaseAuthorization?: (choice: BaseX402Choice) => Promise<SignedBaseAuthorization> | SignedBaseAuthorization;
  /** From an earlier result or X402PaymentUnsettledError: send that same payment again and sign nothing new. */
  retryPayment?: string;
  /** Clock override in ms (tests). */
  now?: () => number;
}

export interface MultiChainX402Result {
  status: number;
  ok: boolean;
  data: unknown;
  headers: Record<string, string>;
  paid: X402PaidInfo | null;
  receipt: Record<string, unknown> | null;
  /**
   * Set when a signed payment was sent but the request failed. The seller can still charge it, so repeat the
   * request with this value instead of paying again. Keep it private: whoever has it can use the payment.
   */
  retryPayment?: string;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}
function toResult(res: Response, data: unknown, paid: X402PaidInfo | null): MultiChainX402Result {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, ok: res.ok, data, headers, paid, receipt: readPaymentResponse(res) };
}

/** Pick the rail: Sui first unless preferNetwork is "base"; Base only when an EVM account is configured. */
export function chooseX402Rail(required: X402PaymentRequired, opts: { prefer?: X402AssetKind; preferNetwork?: X402NetworkPreference; evmAccount?: EvmAccount | null }):
  { rail: 'sui'; sui: X402Choice } | { rail: 'base'; base: BaseX402Choice } | null {
  const sui = selectSuiPayment(required.accepts, { prefer: opts.prefer });
  const base = opts.evmAccount ? selectBasePayment(required.accepts) : null;
  if (opts.preferNetwork === 'base' && base) return { rail: 'base', base };
  if (sui) return { rail: 'sui', sui };
  if (base) return { rail: 'base', base };
  return null;
}

/**
 * x402 fetch that can also settle Base "exact" (EIP-3009) options. Callers without an EVM account should keep
 * using x402Fetch; PasskiAgent.fetch routes here only when an EVM key is configured, so Sui behaviour is unchanged.
 */
export async function x402FetchMultiChain(url: string, init: RequestInit, opts: MultiChainX402Options): Promise<MultiChainX402Result> {
  const f = opts.fetch ?? fetch;
  if (opts.retryPayment !== undefined) {
    const p = readRetryPayment(opts.retryPayment, url, init, (opts.now ?? Date.now)());
    if (p.paid.rail !== 'base-eip3009') throw new Error('This retryPayment is for Tempo; retry it with the dWallet fetch (--dwallet or passki_dwallet_fetch)');
    return sendBasePayment(f, url, init, opts, p);
  }
  const first = await f(url, init);
  if (first.status !== 402) return toResult(first, await bodyOf(first), null);
  const required = await readPaymentRequired(first);
  if (!required) return toResult(first, await bodyOf(first), null);
  const pick = chooseX402Rail(required, opts);
  if (!pick) {
    const offered = required.accepts.map((a) => a.network + ' ' + a.asset).join(', ') || 'nothing';
    const baseOffered = selectBasePayment(required.accepts);
    throw new Error('No Sui USDC/SUI payment option offered (offered: ' + offered + ')' + (baseOffered && !opts.evmAccount ? '; a Base USDC option is offered but no EVM key is configured (PASSKI_EVM_PRIVATE_KEY, --evm-key, or <agent>.evm.key)' : ''));
  }
  if (pick.rail === 'sui') {
    // Delegate to the original Sui flow by replaying the first response.
    let used = false;
    const replay = (async (input: any, i?: RequestInit) => { if (!used) { used = true; return first; } return f(input, i); }) as typeof fetch;
    return x402Fetch(url, init, { ...opts, fetch: replay }) as Promise<MultiChainX402Result>;
  }
  const choice = pick.base;
  const max = opts.maxPrice?.USDC ?? DEFAULT_MAX_PRICE.USDC;
  if (choice.amount > max) throw new Error('Price ' + choice.amount + ' (USDC base units) is over the ceiling of ' + max + ' for this request');
  await enforceUsdCap({ asset: 'USDC', amount: choice.amount, maxPriceUsd: opts.maxPriceUsd });
  const request = requestFingerprint(url, init);
  await opts.onPayingBase?.(choice);
  if (!opts.onPayingBase && opts.onPaying) {
    await opts.onPaying({ accept: choice.accept, kind: 'USDC', network: choice.network as never, amount: choice.amount, payTo: choice.payTo, coinType: choice.asset });
  }
  const signed = opts.signBaseAuthorization ? await opts.signBaseAuthorization(choice) : signBaseAuthorization(choice, opts.evmAccount!);
  return sendBasePayment(f, url, init, opts, {
    v: 1, request, validBefore: Number(signed.authorization.validBefore), headers: encodeBasePaymentHeaders({ x402Version: required.x402Version, choice, signed }),
    paid: {
      digest: signed.authorization.nonce, network: choice.network, asset: 'USDC', coinType: choice.asset,
      amount: choice.amount.toString(), payTo: choice.payTo, rail: 'base-eip3009', payer: signed.payer,
      nonce: signed.authorization.nonce, authorization: signed.authorization,
    },
  });
}

/** Send a signed Base payment. Unless the request succeeds, the result (or error) carries it as retryPayment. */
async function sendBasePayment(f: typeof fetch, url: string, init: RequestInit, opts: MultiChainX402Options, payment: RetryPayment): Promise<MultiChainX402Result> {
  const retryPayment = encodeRetryPayment(payment);
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(payment.headers)) headers.set(k, v);
  const primary = payment.headers['payment-signature'] ?? payment.headers['x-payment'];
  let res: Response;
  try {
    if (opts.signHeaders) for (const [k, v] of Object.entries(await opts.signHeaders(primary))) headers.set(k, v);
    res = await f(url, { ...init, headers });
  } catch (e) { throw new X402PaymentUnsettledError(retryPayment, e); }
  const data = await bodyOf(res);
  const receipt = readPaymentResponse(res);
  const tx = receipt && typeof receipt.transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction.toLowerCase() : null;
  const settled = res.ok || (receipt?.success === true && tx !== null);
  const result = toResult(res, data, settled ? { ...(payment.paid as BasePaidInfo), digest: tx ?? payment.paid.digest } : null);
  return res.ok ? result : { ...result, retryPayment };
}
