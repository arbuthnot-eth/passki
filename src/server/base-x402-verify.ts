/**
 * Fail-closed Base mainnet USDC x402 verifier & settlement adapter (zero private keys).
 *
 * Matches Brave Search's x402 v2 Base USDC format (`eip155:8453`, canonical Base USDC
 * `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, EIP-3009 `TransferWithAuthorization`).
 *
 * Two keyless, cryptographically bound settlement modes:
 *   1. Standard x402 facilitator (`X402_FACILITATOR_URL`): verifies EIP-3009 locally first,
 *      sends a canonical v2 payload to the facilitator's `/settle` endpoint, then verifies
 *      the resulting Base transaction receipt on-chain (with short retry for RPC indexing lag).
 *   2. Buyer-submitted EIP-3009 Base tx: the buyer's wallet submits `USDC.transferWithAuthorization`
 *      directly on Base and sends `PAYMENT-SIGNATURE` + `X-PAYMENT-TX-HASH: 0x...` along with
 *      a cryptographic binding to `resource` — either:
 *        - `X-PAYMENT-SALT: <salt>` where EIP-3009 `nonce = keccak256("passki:x402:" + resource + ":" + salt)`, or
 *        - `X-PAYMENT-BINDING: 0x<eip191-sig>` signed by `from` over `"passki:x402:claim\n" + resource + "\n" + txHash`.
 *      This blocks mempool/calldata front-running of pass purchases and cross-endpoint replay.
 *
 * Unsettled EIP-3009 signatures without a facilitator or on-chain txHash fail closed (402).
 * Unsigned direct-tx payloads are never accepted.
 */
import { getAddress, isAddress, keccak256, toBytes, verifyMessage, type Address, type Hex } from 'viem';
import {
  BASE_USDC_ADDRESS,
  CAIP2_BASE_MAINNET,
  HEADER_PAYMENT_SIGNATURE,
  HEADER_X_PAYMENT_V1,
  decodePaymentHeader,
  encodePaymentResponse,
  verifyBaseEip3009Payment,
  type Eip3009AuthorizationPayload,
  type VerifiedBaseEip3009Payment,
  type X402V2BasePaymentRequirement,
} from './mint/x402-v2-stealth.js';

export const DEFAULT_BASE_RPC_URL = 'https://mainnet.base.org';
/** keccak256("Transfer(address,address,uint256)") */
export const ERC20_TRANSFER_TOPIC: Hex =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** keccak256("AuthorizationUsed(address,bytes32)") */
export const EIP3009_AUTH_USED_TOPIC: Hex =
  '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5';

const MAX_PAYMENT_HEADER_BYTES = 16_384;
const MAX_SALT_BYTES = 256;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ABI_ADDRESS_TOPIC_RE = /^0x0{24}[0-9a-fA-F]{40}$/;
const ABI_BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const EIP191_SIG_RE = /^0x[0-9a-fA-F]{130}$/;
const MAX_FUTURE_SKEW_MS = 2 * 60_000;
const RPC_TIMEOUT_MS = 15_000;
const DEFAULT_FACILITATOR_RECEIPT_ATTEMPTS = 3;
const DEFAULT_FACILITATOR_RETRY_DELAY_MS = 400;

export const baseLedgerKey = (txHash: string) => `base:${txHash.toLowerCase()}`;

/** Deterministic EIP-3009 nonce binding a buyer-submitted Base tx to an exact resource URL and caller salt. */
export function computeBaseX402Nonce(resource: string, salt: string): Hex {
  return keccak256(toBytes(`passki:x402:${resource}:${salt}`));
}

/** EIP-191 personal_sign message binding a buyer-submitted Base txHash to an exact resource URL. */
export function buildBaseX402BindingMessage(resource: string, txHash: Hex): string {
  return `passki:x402:claim\n${resource}\n${txHash.toLowerCase()}`;
}

export interface BaseTxLog {
  address: string;
  topics: readonly string[];
  data: string;
}

export interface BaseTxReceiptFacts {
  txHash: Hex;
  status: '0x1' | '0x0';
  blockNumber: bigint;
  blockTimestampMs: number;
  logs: readonly BaseTxLog[];
}

export type DecodedBaseX402Input =
  | {
      kind: 'eip3009';
      x402Version: 1 | 2;
      authorization: Eip3009AuthorizationPayload;
      txHash: Hex | null;
      salt: string | null;
      bindingSignature: Hex | null;
    }
  | { error: string };

function decodeBase64JsonSafe(raw: string): Record<string, unknown> | null {
  try {
    const normalized = raw.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLen = normalized.length % 4 === 0 ? 0 : 4 - (normalized.length % 4);
    const bin = atob(normalized + '='.repeat(padLen));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Decode an incoming Base x402 header (`PAYMENT-SIGNATURE` or `X-PAYMENT`).
 * Returns `null` when neither header is present.
 * Unsigned direct-tx payloads are always rejected with `{ error }`.
 */
export function decodeBaseX402Header(headers: Headers): DecodedBaseX402Input | null {
  const v2Raw = headers.get(HEADER_PAYMENT_SIGNATURE)?.trim() || null;
  const v1Raw = headers.get(HEADER_X_PAYMENT_V1)?.trim() || null;
  if (!v2Raw && !v1Raw) return null;

  const rawText = v2Raw ?? v1Raw!;
  if (rawText.length > MAX_PAYMENT_HEADER_BYTES) {
    return { error: `Payment header exceeds maximum size (${MAX_PAYMENT_HEADER_BYTES} bytes)` };
  }

  const headerTxHashRaw = headers.get('x-payment-tx-hash')?.trim() || null;
  if (headerTxHashRaw && !TX_HASH_RE.test(headerTxHashRaw)) {
    return { error: 'X-PAYMENT-TX-HASH must be a 0x-prefixed 32-byte Base transaction hash' };
  }

  const headerSalt = headers.get('x-payment-salt')?.trim() || null;
  if (headerSalt && headerSalt.length > MAX_SALT_BYTES) {
    return { error: `X-PAYMENT-SALT exceeds maximum length (${MAX_SALT_BYTES} bytes)` };
  }

  const bindingSigRaw = headers.get('x-payment-binding')?.trim() || null;
  if (bindingSigRaw && !EIP191_SIG_RE.test(bindingSigRaw)) {
    return { error: 'X-PAYMENT-BINDING must be a 65-byte 0x-prefixed EIP-191 signature' };
  }

  const rawParsed = decodeBase64JsonSafe(rawText);
  if (!rawParsed) {
    return { error: 'Payment header must be valid base64 JSON' };
  }

  const payloadObj =
    rawParsed.payload && typeof rawParsed.payload === 'object' && !Array.isArray(rawParsed.payload)
      ? (rawParsed.payload as Record<string, unknown>)
      : null;
  const payloadTxHash =
    typeof payloadObj?.txHash === 'string' && payloadObj.txHash.trim()
      ? payloadObj.txHash.trim()
      : null;
  if (payloadTxHash && !TX_HASH_RE.test(payloadTxHash)) {
    return { error: 'payload.txHash must be a 0x-prefixed 32-byte Base transaction hash' };
  }
  if (headerTxHashRaw && payloadTxHash && headerTxHashRaw.toLowerCase() !== payloadTxHash.toLowerCase()) {
    return { error: 'Conflicting Base txHash between X-PAYMENT-TX-HASH header and payment payload' };
  }

  const payloadSalt =
    typeof payloadObj?.salt === 'string' && payloadObj.salt.trim()
      ? payloadObj.salt.trim()
      : null;
  if (payloadSalt && payloadSalt.length > MAX_SALT_BYTES) {
    return { error: `payload.salt exceeds maximum length (${MAX_SALT_BYTES} bytes)` };
  }
  if (headerSalt && payloadSalt && headerSalt !== payloadSalt) {
    return { error: 'Conflicting salt between X-PAYMENT-SALT header and payment payload' };
  }

  // Standard EIP-3009 x402 v2 (PAYMENT-SIGNATURE) or v1 (X-PAYMENT) only (unsigned direct-tx is rejected).
  try {
    const decoded = decodePaymentHeader(headers);
    if (!decoded) return null;
    if (decoded.network !== CAIP2_BASE_MAINNET) {
      return { error: `Unsupported x402 network "${decoded.network}" on Base rail (expected ${CAIP2_BASE_MAINNET})` };
    }
    const txHash = (headerTxHashRaw ?? payloadTxHash)?.toLowerCase() as Hex | undefined;
    return {
      kind: 'eip3009',
      x402Version: decoded.x402Version,
      authorization: decoded.payload,
      txHash: txHash ?? null,
      salt: headerSalt ?? payloadSalt ?? null,
      bindingSignature: bindingSigRaw ? (bindingSigRaw as Hex) : null,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'Invalid Base x402 payment header' };
  }
}

async function baseJsonRpc(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Base RPC HTTP ${res.status}`);
  const data = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (data.error) throw new Error(data.error.message || 'Base RPC error');
  return data.result ?? null;
}

/** Fetch a confirmed Base mainnet transaction receipt and its block timestamp over JSON-RPC. */
export async function fetchBaseTxReceipt(
  txHash: Hex,
  rpcUrl = DEFAULT_BASE_RPC_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<BaseTxReceiptFacts | null> {
  const receipt = (await baseJsonRpc(rpcUrl, 'eth_getTransactionReceipt', [txHash], fetchImpl)) as {
    status?: string;
    blockNumber?: string;
    logs?: Array<{ address?: string; topics?: string[]; data?: string }>;
  } | null;
  if (!receipt || !receipt.blockNumber) return null;

  const block = (await baseJsonRpc(rpcUrl, 'eth_getBlockByNumber', [receipt.blockNumber, false], fetchImpl)) as {
    timestamp?: string;
  } | null;
  if (!block || typeof block.timestamp !== 'string') return null;

  return {
    txHash: txHash.toLowerCase() as Hex,
    status: receipt.status === '0x1' ? '0x1' : '0x0',
    blockNumber: BigInt(receipt.blockNumber),
    blockTimestampMs: Number(BigInt(block.timestamp)) * 1000,
    logs: (receipt.logs ?? []).map((l) => ({
      address: String(l.address || ''),
      topics: Array.isArray(l.topics) ? l.topics.map(String) : [],
      data: String(l.data || '0x'),
    })),
  };
}

/** Decode a strictly zero-padded 32-byte ABI address topic. */
function topicToAddress(topic: string | undefined): Address | null {
  if (!topic || !ABI_ADDRESS_TOPIC_RE.test(topic)) return null;
  const candidate = `0x${topic.slice(-40)}`;
  return isAddress(candidate) ? getAddress(candidate) : null;
}

export interface VerifyBaseX402Expected {
  payTo: Address;
  amount: bigint;
  resource: string;
  maxAgeMs: number;
  requirement: X402V2BasePaymentRequirement;
  now?: number;
}

export interface VerifyBaseX402Deps {
  rpcUrl?: string;
  facilitatorUrl?: string;
  facilitatorApiKey?: string;
  fetch?: typeof fetch;
  fetchBaseTx?: (txHash: Hex) => Promise<BaseTxReceiptFacts | null>;
  /** Returns true when this exact ledgerKey was already bound to this route (e.g. post-502 retry in tries or idempotent pass_buys). */
  isKnownRetry?: (ledgerKey: string) => Promise<boolean>;
  /** The transaction that already settled this signed payment for this exact request, if any. */
  findSettlement?: (auth: string) => Promise<string | null>;
  /** Called as soon as the facilitator reports a settlement, before anything else can fail. */
  saveSettlement?: (auth: string, txHash: Hex) => Promise<void>;
  consumeDigest: (ledgerKey: string, check: { paid: bigint; payer: Address; txHash: Hex }) => Promise<boolean>;
  /** Override backoff delay (ms) between receipt polls after facilitator settlement (defaults to 400ms; 0 when fetchBaseTx is mocked). */
  receiptRetryDelayMs?: number;
}

export type VerifyBaseX402Outcome =
  | {
      ok: true;
      rail: 'x402-base-eip3009';
      network: typeof CAIP2_BASE_MAINNET;
      txHash: Hex;
      ledgerKey: string;
      payer: Address;
      payTo: Address;
      paid: bigint;
      asset: typeof BASE_USDC_ADDRESS;
      paymentResponseHeader: string;
    }
  | {
      ok: false;
      status: 402 | 409 | 502 | 503;
      error: string;
      /** Included on 503 when facilitator already settled on-chain so caller can retry with X-PAYMENT-TX-HASH. */
      txHash?: Hex;
    };

async function settleViaFacilitator(
  facilitatorUrl: string,
  verifiedAuth: VerifiedBaseEip3009Payment,
  paymentRequirements: X402V2BasePaymentRequirement,
  fetchImpl: typeof fetch,
  apiKey?: string,
): Promise<{ ok: true; txHash: Hex } | { ok: false; status: 402 | 502; error: string }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(facilitatorUrl);
  } catch {
    return { ok: false, status: 502, error: 'Configured x402 facilitator URL is invalid' };
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    return { ok: false, status: 502, error: 'Configured x402 facilitator URL must be a plain HTTPS origin' };
  }
  const base = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, '')}`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  // Always send a canonical, locally-verified x402 v2 payload (never forward unvalidated client JSON).
  const canonicalPayload = {
    x402Version: 2,
    accepted: paymentRequirements,
    payload: {
      signature: verifiedAuth.signature,
      authorization: {
        from: verifiedAuth.buyer,
        to: verifiedAuth.payTo,
        value: verifiedAuth.amountUsdc.toString(),
        validAfter: verifiedAuth.validAfter.toString(),
        validBefore: verifiedAuth.validBefore.toString(),
        nonce: verifiedAuth.nonce,
      },
    },
  };

  let res: Response;
  try {
    res = await fetchImpl(`${base}/settle`, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: canonicalPayload,
        paymentRequirements,
      }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 502, error: 'x402 Base facilitator could not be reached' };
  }

  const data = (await res.json().catch(() => null)) as {
    success?: boolean;
    transaction?: string;
    errorReason?: string;
    error?: string;
  } | null;

  if (!res.ok) {
    const reason = data?.errorReason || data?.error || `Facilitator settlement failed (HTTP ${res.status})`;
    return { ok: false, status: res.status >= 500 ? 502 : 402, error: reason };
  }
  if (!data || typeof data.success !== 'boolean') {
    return { ok: false, status: 502, error: 'x402 Base facilitator returned a malformed response' };
  }
  if (!data.success) {
    return { ok: false, status: 402, error: data.errorReason || data.error || 'Facilitator rejected payment settlement' };
  }
  if (typeof data.transaction !== 'string' || !TX_HASH_RE.test(data.transaction)) {
    return { ok: false, status: 502, error: 'x402 Base facilitator returned an invalid transaction hash' };
  }
  return { ok: true, txHash: data.transaction.toLowerCase() as Hex };
}

function formatWindow(ms: number): string {
  const hours = ms / 3_600_000;
  if (Number.isInteger(hours) && hours >= 1) return `${hours}-hour window`;
  return `${Math.max(1, Math.round(ms / 60_000))}-minute window`;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Verify (and optionally settle via a configured x402 facilitator) a Base mainnet USDC payment,
 * confirm the on-chain USDC `Transfer` and `AuthorizationUsed` logs, verify resource binding for
 * client-supplied txHashes, and atomically claim the Base transaction hash once via `deps.consumeDigest`.
 */
export async function verifyBaseX402Payment(
  decoded: Exclude<DecodedBaseX402Input, { error: string }>,
  expected: VerifyBaseX402Expected,
  deps: VerifyBaseX402Deps,
): Promise<VerifyBaseX402Outcome> {
  const nowMs = expected.now ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const fetchImpl = deps.fetch ?? fetch;
  const expectedPayTo = getAddress(expected.payTo);
  const loadReceipt = (hash: Hex) =>
    deps.fetchBaseTx
      ? deps.fetchBaseTx(hash)
      : fetchBaseTxReceipt(hash, deps.rpcUrl || DEFAULT_BASE_RPC_URL, fetchImpl);

  // The same signed request sent again after we settled it: use that transaction, never settle twice.
  const authKey = `${decoded.authorization.from}:${decoded.authorization.nonce}`.toLowerCase();
  let settledBefore: string | null;
  try {
    settledBefore = (await deps.findSettlement?.(authKey)) ?? null;
  } catch {
    return { ok: false, status: 503, error: 'Payment ledger unavailable. Send the same request again shortly.' };
  }

  let txHash: Hex | null = decoded.txHash ?? (settledBefore as Hex | null);
  const isOwnSettlement = txHash !== null && txHash === settledBefore;
  let settledByFacilitator = false;
  let receipt: BaseTxReceiptFacts | null = null;
  let verifiedAuth: VerifiedBaseEip3009Payment;

  if (!txHash) {
    // ── Mode A: Unsettled EIP-3009 — verify against current wall clock first, then settle via facilitator ──
    try {
      verifiedAuth = await verifyBaseEip3009Payment(decoded.authorization, {
        payTo: expectedPayTo,
        minAmount: expected.amount,
        nowSeconds: nowSec,
      });
    } catch (err) {
      return { ok: false, status: 402, error: err instanceof Error ? err.message : 'Invalid Base EIP-3009 authorization' };
    }

    if (!deps.facilitatorUrl) {
      return {
        ok: false,
        status: 402,
        error:
          'No x402 Base facilitator is configured on this gateway. Submit USDC.transferWithAuthorization on Base mainnet with nonce = keccak256("passki:x402:" + resource + ":" + salt) and retry with X-PAYMENT-TX-HASH and X-PAYMENT-SALT (or X-PAYMENT-BINDING), or pay via SuiPay on Sui mainnet.',
      };
    }

    const settled = await settleViaFacilitator(
      deps.facilitatorUrl,
      verifiedAuth,
      expected.requirement,
      fetchImpl,
      deps.facilitatorApiKey,
    );
    if (!settled.ok) return settled;
    txHash = settled.txHash;
    settledByFacilitator = true;
    // If this fails the payment still counts; only a resend without the transaction hash would not find it.
    await deps.saveSettlement?.(authKey, txHash).catch(() => undefined);

    // Poll Base RPC briefly to absorb normal 1-3s indexing lag behind the facilitator.
    const baseDelay = deps.receiptRetryDelayMs ?? (deps.fetchBaseTx ? 0 : DEFAULT_FACILITATOR_RETRY_DELAY_MS);
    for (let attempt = 0; attempt < DEFAULT_FACILITATOR_RECEIPT_ATTEMPTS; attempt++) {
      try {
        receipt = await loadReceipt(txHash);
      } catch (err) {
        if (attempt === DEFAULT_FACILITATOR_RECEIPT_ATTEMPTS - 1) {
          return {
            ok: false,
            status: 503,
            txHash,
            error: `Base RPC unavailable after facilitator settlement: ${err instanceof Error ? err.message : 'fetch failed'}. Retry with X-PAYMENT-TX-HASH: ${txHash}.`,
          };
        }
      }
      if (receipt) break;
      if (attempt < DEFAULT_FACILITATOR_RECEIPT_ATTEMPTS - 1) await sleep(baseDelay * (attempt + 1));
    }
    if (!receipt) {
      return {
        ok: false,
        status: 503,
        txHash,
        error: `Facilitator settled payment ${txHash}, but Base RPC has not indexed it yet. Send the same request again shortly; you will not be charged twice.`,
      };
    }
  } else {
    // ── Mode B: Confirmed Base txHash (buyer-submitted or post-502 retry) ──
    try {
      receipt = await loadReceipt(txHash);
    } catch (err) {
      return { ok: false, status: 503, error: `Base RPC unavailable: ${err instanceof Error ? err.message : 'fetch failed'}` };
    }
    if (!receipt && isOwnSettlement) {
      return { ok: false, status: 503, txHash, error: `Your payment ${txHash} settled, but Base RPC has not indexed it yet. Send the same request again shortly.` };
    }
    if (!receipt) {
      return { ok: false, status: 402, error: 'Base transaction not found or not yet confirmed on mainnet' };
    }
    if (receipt.status !== '0x1') {
      return { ok: false, status: 402, error: 'Base payment transaction reverted on chain' };
    }
    if (nowMs - receipt.blockTimestampMs > expected.maxAgeMs) {
      return { ok: false, status: 402, error: `Base payment transaction is older than the ${formatWindow(expected.maxAgeMs)}` };
    }
    if (receipt.blockTimestampMs - nowMs > MAX_FUTURE_SKEW_MS) {
      return { ok: false, status: 402, error: 'Base payment block timestamp is too far in the future' };
    }

    // Verify EIP-3009 validity window against the block timestamp when the tx was mined,
    // so confirmed payments remain retryable for the full 24h window even after `validBefore` passes.
    try {
      verifiedAuth = await verifyBaseEip3009Payment(decoded.authorization, {
        payTo: expectedPayTo,
        minAmount: expected.amount,
        nowSeconds: Math.floor(receipt.blockTimestampMs / 1000),
      });
    } catch (err) {
      return { ok: false, status: 402, error: err instanceof Error ? err.message : 'Invalid Base EIP-3009 authorization' };
    }

    // Require cryptographic binding to `expected.resource` (or a prior server-recorded try/pass_buy)
    // so on-chain calldata cannot be scraped to front-run pass purchases or replayed across endpoints.
    const saltBound =
      decoded.salt !== null &&
      verifiedAuth.nonce.toLowerCase() === computeBaseX402Nonce(expected.resource, decoded.salt).toLowerCase();

    let sigBound = false;
    if (!saltBound && decoded.bindingSignature !== null) {
      sigBound = await verifyMessage({
        address: verifiedAuth.buyer,
        message: buildBaseX402BindingMessage(expected.resource, txHash),
        signature: decoded.bindingSignature,
      }).catch(() => false);
    }

    const priorBound =
      isOwnSettlement || (!saltBound && !sigBound && deps.isKnownRetry
        ? await deps.isKnownRetry(baseLedgerKey(txHash))
        : false);

    if (!saltBound && !sigBound && !priorBound) {
      return {
        ok: false,
        status: 402,
        error:
          'Buyer-submitted Base tx must be bound to this resource URL: derive EIP-3009 nonce = keccak256("passki:x402:" + resource + ":" + salt) and send X-PAYMENT-SALT, or sign "passki:x402:claim\\n" + resource + "\\n" + txHash with the payer address in X-PAYMENT-BINDING.',
      };
    }
  }

  // Common on-chain receipt checks (also applied to facilitator-settled receipts).
  if (receipt.status !== '0x1') {
    return { ok: false, status: 402, error: 'Base payment transaction reverted on chain' };
  }
  if (nowMs - receipt.blockTimestampMs > expected.maxAgeMs) {
    return { ok: false, status: 402, error: `Base payment transaction is older than the ${formatWindow(expected.maxAgeMs)}` };
  }
  if (receipt.blockTimestampMs - nowMs > MAX_FUTURE_SKEW_MS) {
    return { ok: false, status: 402, error: 'Base payment block timestamp is too far in the future' };
  }

  const usdcLower = BASE_USDC_ADDRESS.toLowerCase();
  const payToLower = expectedPayTo.toLowerCase();
  const expectedPayerLower = verifiedAuth.buyer.toLowerCase();
  const expectedNonceLower = verifiedAuth.nonce.toLowerCase();

  if (expectedPayerLower === payToLower) {
    return { ok: false, status: 402, error: 'Base payment payer cannot be the payout address' };
  }

  const authUsed = receipt.logs.some((log) => {
    if (log.address.toLowerCase() !== usdcLower) return false;
    if (log.topics.length !== 3) return false;
    if (log.topics[0]?.toLowerCase() !== EIP3009_AUTH_USED_TOPIC) return false;
    const authorizer = topicToAddress(log.topics[1]);
    const loggedNonce = log.topics[2];
    if (!authorizer || !loggedNonce || !ABI_BYTES32_RE.test(loggedNonce)) return false;
    return authorizer.toLowerCase() === expectedPayerLower && loggedNonce.toLowerCase() === expectedNonceLower;
  });
  if (!authUsed) {
    return { ok: false, status: 402, error: 'Base transaction did not execute the signed EIP-3009 authorization' };
  }

  let paid = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== usdcLower) continue;
    if (log.topics.length !== 3) continue;
    if (log.topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    if (!ABI_BYTES32_RE.test(log.data)) continue;
    const from = topicToAddress(log.topics[1]);
    const to = topicToAddress(log.topics[2]);
    if (!from || !to) continue;
    if (from.toLowerCase() === payToLower) continue;
    if (to.toLowerCase() !== payToLower) continue;
    if (from.toLowerCase() !== expectedPayerLower) continue;
    const value = BigInt(log.data);
    if (value <= 0n) continue;
    paid += value;
  }

  const requiredPaid = verifiedAuth.amountUsdc > expected.amount ? verifiedAuth.amountUsdc : expected.amount;
  if (paid < requiredPaid) {
    return {
      ok: false,
      status: 402,
      error: `Base USDC transfer to ${expectedPayTo} underfunds required ${requiredPaid.toString()} (got ${paid.toString()})`,
    };
  }

  const key = baseLedgerKey(txHash);
  const claimed = await deps.consumeDigest(key, { paid, payer: verifiedAuth.buyer, txHash });
  if (!claimed) {
    return {
      ok: false,
      status: 409,
      error: settledByFacilitator
        ? 'This Base payment transaction has already been claimed'
        : 'This Base payment transaction has already been used',
    };
  }

  const paymentResponseHeader = encodePaymentResponse({
    success: true,
    network: CAIP2_BASE_MAINNET,
    transaction: txHash,
    payer: verifiedAuth.buyer,
    payTo: expectedPayTo,
    amount: paid.toString(),
    settledAt: nowSec,
  });

  return {
    ok: true,
    rail: 'x402-base-eip3009',
    network: CAIP2_BASE_MAINNET,
    txHash,
    ledgerKey: key,
    payer: verifiedAuth.buyer,
    payTo: expectedPayTo,
    paid,
    asset: BASE_USDC_ADDRESS,
    paymentResponseHeader,
  };
}
