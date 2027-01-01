/**
 * Strict, fail-closed server-side SuiPay (Sui Agent Payments) MPP payment verification.
 *
 * Verifies `Authorization: Payment <base64url JSON>` proofs submitted by SuiPay-paying
 * agents (such as `passki-agent fetch --suipay-grant ...`) against Sui mainnet GraphQL:
 *   - Strict header & JSON schema parsing (rejects malformed, oversized, or mismatched proofs)
 *   - Pinned SuiPay mainnet package & settlement event check (`spend_account` / `payment`)
 *   - Pinned asset (mainnet USDC by default), recipient, and minimum amount in on-chain balanceChanges
 *   - Transaction success, finalization timestamp, freshness window, and sender === payer binding
 *   - Optional challenge_id / challenge_id_hash and resource binding
 *   - Replay protection via caller-supplied Durable Object / idempotency store (consumed only after all checks pass)
 */
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';
import {
  SUIPAY_GRAPHQL,
  SUIPAY_MAINNET,
  SUIPAY_MAINNET_EXCLUSION_DIRECTORY,
  SUIPAY_MAINNET_PACKAGE,
  SUIPAY_USDC,
  base64ToBytes,
  bytesToBase64Url,
  bytesToHex,
  encodeSuiPayChallenge,
  encodeSuiPayReceipt,
  sha256,
  suiPayChallengeIdHash,
  type SuiPayDeployment,
  type SuiPayNetwork,
  type SuiPayOffer,
  type SuiPayReceipt,
} from '../suipay.js';

export const SUIPAY_MAX_TX_AGE_MS = 15 * 60_000;
const MAX_AUTH_HEADER_BYTES = 16_384;
const MAX_FUTURE_SKEW_MS = 60_000;
const SUI_DIGEST_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SUI_ADDR_RE = /^0x[0-9a-fA-F]{1,64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const SUIPAY_SETTLE_MODULES = new Set(['spend_account', 'payment']);
const SUIPAY_SETTLE_EVENT_RE = /settle/i;

export interface DecodedSuiPayProof {
  digest: string;
  payer: string;
  challengeId: string;
  offer: SuiPayOffer | null;
  intent: 'charge' | 'subscription';
}

/**
 * Parse an `Authorization: Payment <token>` header for SuiPay MPP.
 * Returns:
 *   - `null` when the header is missing or uses another scheme (e.g. Bearer)
 *   - `{ error }` when the header uses the Payment scheme but is malformed
 *   - `DecodedSuiPayProof` when structurally valid
 */
export function decodeSuiPayProof(authHeader: string | null | undefined): DecodedSuiPayProof | { error: string } | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!/^Payment(?:\s|$)/i.test(trimmed)) return null;
  if (trimmed.length > MAX_AUTH_HEADER_BYTES) return { error: 'SuiPay Authorization header exceeds maximum size' };
  const sp = trimmed.indexOf(' ');
  if (sp < 0) return { error: 'SuiPay Authorization header is missing payment token' };
  const token = trimmed.slice(sp + 1).trim();
  if (!token || !B64URL_RE.test(token)) return { error: 'SuiPay Authorization token must be base64url' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64ToBytes(token)));
  } catch {
    return { error: 'SuiPay Authorization token is not valid base64url JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'SuiPay Authorization payload must be a JSON object' };
  }
  const root = parsed as Record<string, unknown>;
  const challenge = root.challenge;
  const payload = root.payload;
  if (!challenge || typeof challenge !== 'object' || Array.isArray(challenge)) {
    return { error: 'SuiPay proof is missing challenge object' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { error: 'SuiPay proof is missing payload object' };
  }

  const ch = challenge as Record<string, unknown>;
  const pl = payload as Record<string, unknown>;
  if (ch.realm !== 'suipay') return { error: 'SuiPay proof challenge.realm must be "suipay"' };
  if (ch.method !== 'sui' && ch.method !== 'sui.charge') return { error: 'SuiPay proof challenge.method must be "sui"' };
  if (typeof ch.id !== 'string' || !ch.id.trim() || ch.id.length > 256) {
    return { error: 'SuiPay proof challenge.id must be a non-empty string' };
  }
  const intent = ch.intent === 'subscription' ? 'subscription' : ch.intent === 'charge' || ch.intent === undefined ? 'charge' : null;
  if (!intent) return { error: 'SuiPay proof challenge.intent must be "charge" or "subscription"' };

  if (typeof pl.digest !== 'string' || !SUI_DIGEST_RE.test(pl.digest.trim())) {
    return { error: 'SuiPay proof payload.digest must be a valid Sui transaction digest' };
  }
  if (typeof pl.payer !== 'string' || !SUI_ADDR_RE.test(pl.payer.trim())) {
    return { error: 'SuiPay proof payload.payer must be a valid 0x Sui address' };
  }

  let offer: SuiPayOffer | null = null;
  if (pl.offer !== undefined) {
    if (typeof pl.offer !== 'string' || !B64URL_RE.test(pl.offer)) {
      return { error: 'SuiPay proof payload.offer must be base64url JSON' };
    }
    try {
      const dec = JSON.parse(new TextDecoder().decode(base64ToBytes(pl.offer)));
      if (!dec || typeof dec !== 'object' || Array.isArray(dec)) {
        return { error: 'SuiPay proof payload.offer must decode to an object' };
      }
      offer = dec as SuiPayOffer;
    } catch {
      return { error: 'SuiPay proof payload.offer is not valid base64url JSON' };
    }
    if (typeof offer.challengeId !== 'string' || offer.challengeId !== ch.id) {
      return { error: 'SuiPay proof offer.challengeId does not match challenge.id' };
    }
  }

  return {
    digest: pl.digest.trim(),
    payer: normalizeSuiAddress(pl.payer.trim()),
    challengeId: ch.id,
    offer,
    intent,
  };
}

export interface SuiPayTxEvent {
  packageId: string | null;
  module: string | null;
  type: string;
  sender: string | null;
  json: Record<string, unknown> | null;
}

export interface SuiPayTxFacts {
  digest: string;
  sender: string | null;
  success: boolean;
  timestampMs: number | null;
  balanceChanges: Array<{ owner: string | null; coinType: string; amount: bigint }>;
  events: SuiPayTxEvent[];
}

export async function fetchSuiPayTxFacts(
  digest: string,
  f: typeof fetch = fetch,
  url: string = SUIPAY_GRAPHQL['sui:mainnet'],
): Promise<SuiPayTxFacts | null> {
  const query = `query($d: String!) { transaction(digest: $d) { digest sender { address }
    effects { status timestamp
      balanceChanges(first: 50) { nodes { owner { address } amount coinType { repr } } }
      events(first: 50) { nodes { sender { address } transactionModule { name package { address } } contents { type { repr } json } } }
    } } }`;
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables: { d: digest } }),
  });
  if (!res.ok) throw new Error(`Sui GraphQL HTTP ${res.status}`);
  const j = (await res.json()) as {
    errors?: Array<{ message: string }>;
    data?: {
      transaction?: {
        digest: string;
        sender?: { address?: string } | null;
        effects?: {
          status?: string;
          timestamp?: string | null;
          balanceChanges?: { nodes?: Array<{ owner?: { address?: string } | null; amount?: string; coinType?: { repr?: string } }> };
          events?: {
            nodes?: Array<{
              sender?: { address?: string } | null;
              transactionModule?: { name?: string; package?: { address?: string } } | null;
              contents?: { type?: { repr?: string }; json?: unknown } | null;
            }>;
          };
        } | null;
      } | null;
    };
  };
  if (j.errors?.length) throw new Error('Sui GraphQL: ' + j.errors.map((e) => e.message).join('; '));
  const t = j.data?.transaction;
  if (!t) return null;
  return {
    digest: t.digest,
    sender: t.sender?.address ?? null,
    success: t.effects?.status === 'SUCCESS',
    timestampMs: t.effects?.timestamp ? Date.parse(t.effects.timestamp) : null,
    balanceChanges: (t.effects?.balanceChanges?.nodes ?? []).map((n) => ({
      owner: n.owner?.address ?? null,
      coinType: n.coinType?.repr ?? '',
      amount: BigInt(n.amount ?? '0'),
    })),
    events: (t.effects?.events?.nodes ?? []).map((ev) => ({
      packageId: ev.transactionModule?.package?.address ?? null,
      module: ev.transactionModule?.name ?? null,
      type: ev.contents?.type?.repr ?? '',
      sender: ev.sender?.address ?? null,
      json: ev.contents?.json && typeof ev.contents.json === 'object' && !Array.isArray(ev.contents.json)
        ? (ev.contents.json as Record<string, unknown>)
        : null,
    })),
  };
}

export interface SuiPayVerifyRequirement {
  /** Recipient Sui address that must receive the funds. */
  payTo: string;
  /** Minimum amount in base units (must be > 0). */
  amount: bigint;
  /** Required coin type (defaults to mainnet USDC). */
  asset?: string;
  /** Pinned SuiPay package ID (defaults to live mainnet SuiPay package). */
  packageId?: string;
  /** Expected network (defaults to 'sui:mainnet'). */
  network?: SuiPayNetwork;
  /** Optional signed agent/caller address that must match tx.sender and proof.payer. */
  expectedSender?: string | null;
  /** Optional expected resource URL to cross-check against proof.offer.resource. */
  resource?: string;
  /** Refuse any payment that does not come with the offer Passki made for this resource. Always on for direct payments. */
  requireOffer?: boolean;
  /** Maximum age of the settlement transaction in ms (default 15 minutes). */
  maxAgeMs?: number;
  /** Clock override for testing. */
  now?: number;
}

export type SuiPayCheckResult =
  | { ok: true; paid: bigint; payer: string; rail: 'delegate' | 'direct'; challengeId: string; asset: string; network: SuiPayNetwork; challengeBound: boolean }
  | { ok: false; error: string };

function normalizeHashField(v: unknown): string | null {
  if (Array.isArray(v) && v.every((x) => typeof x === 'number' && x >= 0 && x <= 255)) {
    return bytesToHex(Uint8Array.from(v));
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^(0x)?[0-9a-f]{64}$/i.test(t)) return t.replace(/^0x/i, '').toLowerCase();
    try {
      const b = base64ToBytes(t);
      if (b.length === 32) return bytesToHex(b);
    } catch { /* fall through */ }
  }
  return null;
}

function sameStructTagSafe(a: string, b: string): boolean {
  try {
    return normalizeStructTag(a) === normalizeStructTag(b);
  } catch {
    return false;
  }
}

/**
 * Pure, fail-closed verification of a SuiPay settlement transaction against a decoded proof and server requirement.
 */
export async function checkSuiPayPayment(
  tx: SuiPayTxFacts,
  proof: DecodedSuiPayProof,
  want: SuiPayVerifyRequirement,
): Promise<SuiPayCheckResult> {
  if (want.amount <= 0n) return { ok: false, error: 'Required payment amount must be positive' };
  if (!SUI_ADDR_RE.test(want.payTo)) return { ok: false, error: 'Invalid payTo address' };
  if (!tx.success) return { ok: false, error: 'SuiPay transaction did not succeed' };
  if (tx.digest && tx.digest !== proof.digest) return { ok: false, error: 'Transaction digest mismatch' };

  const now = want.now ?? Date.now();
  if (tx.timestampMs == null || Number.isNaN(tx.timestampMs)) {
    return { ok: false, error: 'Transaction is not finalized yet; retry in a few seconds' };
  }
  const maxAgeMs = want.maxAgeMs ?? SUIPAY_MAX_TX_AGE_MS;
  if (now - tx.timestampMs > maxAgeMs) {
    return { ok: false, error: 'SuiPay payment is older than the allowed settlement window' };
  }
  if (tx.timestampMs - now > MAX_FUTURE_SKEW_MS) {
    return { ok: false, error: 'SuiPay transaction timestamp is in the future' };
  }

  if (!tx.sender || !SUI_ADDR_RE.test(tx.sender)) {
    return { ok: false, error: 'SuiPay transaction has no valid sender' };
  }
  const sender = normalizeSuiAddress(tx.sender);
  const proofPayer = normalizeSuiAddress(proof.payer);
  if (sender !== proofPayer) {
    return { ok: false, error: 'SuiPay transaction sender does not match proof payer' };
  }
  if (want.expectedSender) {
    if (!SUI_ADDR_RE.test(want.expectedSender) || normalizeSuiAddress(want.expectedSender) !== sender) {
      return { ok: false, error: 'SuiPay payment was sent from a different address than the signed agent' };
    }
  }

  const network: SuiPayNetwork = want.network ?? 'sui:mainnet';
  const pinnedPkg = normalizeSuiAddress(want.packageId ?? SUIPAY_MAINNET_PACKAGE);
  const payTo = normalizeSuiAddress(want.payTo);
  const asset = normalizeStructTag(want.asset ?? SUIPAY_USDC[network]);

  // Verify embedded offer consistency when present (standard encodeSuiPayProof always includes it).
  if (proof.offer) {
    const o = proof.offer;
    if (!o.packageId || !SUI_ADDR_RE.test(o.packageId) || normalizeSuiAddress(o.packageId) !== pinnedPkg) {
      return { ok: false, error: 'SuiPay offer packageId does not match pinned SuiPay package' };
    }
    if (o.network !== network) {
      return { ok: false, error: `SuiPay offer network "${o.network}" does not match "${network}"` };
    }
    if (!o.payTo || !SUI_ADDR_RE.test(o.payTo) || normalizeSuiAddress(o.payTo) !== payTo) {
      return { ok: false, error: 'SuiPay offer recipient does not match payTo' };
    }
    if (!o.asset || !sameStructTagSafe(o.asset, asset)) {
      return { ok: false, error: 'SuiPay offer asset does not match required coin type' };
    }
    if (typeof o.amount !== 'string' || !/^\d+$/.test(o.amount) || BigInt(o.amount) < want.amount) {
      return { ok: false, error: 'SuiPay offer amount is below the required price' };
    }
    if (Number.isFinite(o.expiresAt) && tx.timestampMs > o.expiresAt) {
      return { ok: false, error: 'SuiPay transaction settled after the challenge expired' };
    }
    if (want.resource && o.resource && o.resource !== want.resource) {
      return { ok: false, error: 'SuiPay offer resource does not match this endpoint' };
    }
  }

  // Must emit a settlement event from the pinned SuiPay package in spend_account or payment.
  const settleEvents = tx.events.filter((ev) => {
    if (!ev.packageId || !SUI_ADDR_RE.test(ev.packageId)) return false;
    if (normalizeSuiAddress(ev.packageId) !== pinnedPkg) return false;
    if (!ev.module || !SUIPAY_SETTLE_MODULES.has(ev.module)) return false;
    const typeName = ev.type.split('::').pop() ?? '';
    // Both ordinary kinds of payment, from a grant and from the payer's own coins, announce themselves as PaymentMade.
    return SUIPAY_SETTLE_EVENT_RE.test(typeName) || typeName === 'PaymentMade';
  });
  if (settleEvents.length === 0) {
    return { ok: false, error: 'Transaction did not settle through the pinned SuiPay package' };
  }

  const settleEv = settleEvents[0];
  const rail: 'delegate' | 'direct' = settleEv.module === 'spend_account' ? 'delegate' : 'direct';

  let challengeBound = false;
  if (settleEv.json) {
    const evRecipient = settleEv.json.recipient;
    if (typeof evRecipient === 'string' && SUI_ADDR_RE.test(evRecipient)) {
      if (normalizeSuiAddress(evRecipient) !== payTo) {
        return { ok: false, error: 'SuiPay settlement event recipient does not match payTo' };
      }
    }
    const evChallengeHash = normalizeHashField(settleEv.json.challenge_id_hash);
    if (evChallengeHash) {
      const expectedHash = bytesToHex(await suiPayChallengeIdHash(proof.challengeId));
      if (evChallengeHash !== expectedHash) {
        return { ok: false, error: 'SuiPay settlement event challenge_id_hash does not match proof challenge' };
      }
      challengeBound = true;
    } else if (typeof settleEv.json.challenge_id === 'string') {
      // The chain stores it as bytes, which Sui GraphQL returns as base64.
      const id = settleEv.json.challenge_id;
      if (id !== proof.challengeId && id !== btoa(String.fromCharCode(...new TextEncoder().encode(proof.challengeId)))) {
        return { ok: false, error: 'SuiPay settlement event challenge_id does not match proof challenge' };
      }
      challengeBound = true;
    }
  }

  // A direct payment's own event must cover the price, not only the transaction's total.
  if (rail === 'direct' && !(typeof settleEv.json?.amount === 'string' && /^\d+$/.test(settleEv.json.amount) && BigInt(settleEv.json.amount) >= want.amount)) {
    return { ok: false, error: 'SuiPay direct payment is below the required price' };
  }

  // Verify actual on-chain balance change to payTo in the pinned asset.
  const paid = tx.balanceChanges
    .filter((c) => c.owner && SUI_ADDR_RE.test(c.owner) && normalizeSuiAddress(c.owner) === payTo && sameStructTagSafe(c.coinType, asset))
    .reduce((sum, c) => sum + c.amount, 0n);
  if (paid < want.amount) {
    return { ok: false, error: `Recipient received ${paid} base units of required asset; minimum is ${want.amount}` };
  }

  return { ok: true, paid, payer: sender, rail, challengeId: proof.challengeId, asset, network, challengeBound };
}

/** Ties a public challenge ID to the offer's secret, price, recipient and page. */
async function offerChallengeId(secret: string, p: { network: string; asset: string; amount: string; payTo: string; resource: string }): Promise<string> {
  const terms = JSON.stringify(['passki-suipay-offer/v2', secret, p.network, normalizeStructTag(p.asset), p.amount, normalizeSuiAddress(p.payTo), p.resource]);
  return 'sp_' + bytesToHex(await sha256(new TextEncoder().encode(terms)));
}

export type SuiPayVerifyResult =
  | {
      ok: true;
      digest: string;
      paid: bigint;
      payer: string;
      rail: 'delegate' | 'direct';
      challengeId: string;
      asset: string;
      network: SuiPayNetwork;
      challengeBound: boolean;
      receipt: SuiPayReceipt;
      receiptHeader: string;
    }
  | { ok: false; status: 402 | 409 | 503; error: string };

/**
 * End-to-end server-side SuiPay MPP verification: decode Authorization: Payment header,
 * fetch transaction from Sui GraphQL, run fail-closed on-chain checks, and enforce replay
 * protection (consuming the digest only after all checks pass).
 */
export async function verifySuiPayPayment(
  authHeader: string | null | undefined,
  want: SuiPayVerifyRequirement,
  deps: {
    fetchTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
    /** Atomically record a digest once. Must return false if already used. */
    consumeDigest: (digest: string, result: Extract<SuiPayCheckResult, { ok: true }>) => Promise<boolean>;
  },
): Promise<SuiPayVerifyResult> {
  const decoded = decodeSuiPayProof(authHeader);
  if (!decoded) return { ok: false, status: 402, error: 'Missing Authorization: Payment header' };
  if ('error' in decoded) return { ok: false, status: 402, error: decoded.error };

  const network: SuiPayNetwork = want.network ?? 'sui:mainnet';
  let tx: SuiPayTxFacts | null;
  try {
    tx = await (deps.fetchTx ?? ((d) => fetchSuiPayTxFacts(d, fetch, SUIPAY_GRAPHQL[network])))(decoded.digest);
  } catch {
    return { ok: false, status: 503, error: 'Could not reach Sui GraphQL to verify SuiPay payment; retry' };
  }
  if (!tx) return { ok: false, status: 402, error: 'SuiPay transaction not found yet; retry in a few seconds' };

  const check = await checkSuiPayPayment(tx, decoded, want);
  if (!check.ok) return { ok: false, status: 402, error: check.error };
  // A direct payment puts its challenge ID on chain for anyone to copy, so the payer must also show the offer it came from.
  if (check.rail === 'direct' || want.requireOffer) {
    const secret = decoded.offer?.digest;
    if (!check.challengeBound || typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret) || !want.resource
      || decoded.challengeId !== await offerChallengeId(secret, { network, asset: want.asset ?? SUIPAY_USDC[network], amount: String(want.amount), payTo: want.payTo, resource: want.resource })) {
      return { ok: false, status: 402, error: 'This payment does not come with the offer Passki made for this page' };
    }
  }

  const fresh = await deps.consumeDigest(decoded.digest, check);
  if (!fresh) return { ok: false, status: 409, error: 'This SuiPay payment was already used' };

  const receipt: SuiPayReceipt = {
    challengeId: check.challengeId,
    txDigest: decoded.digest,
    network: check.network,
    payer: check.payer,
    amount: check.paid.toString(),
    asset: check.asset,
    status: 'settled',
  };
  return {
    ok: true,
    digest: decoded.digest,
    paid: check.paid,
    payer: check.payer,
    rail: check.rail,
    challengeId: check.challengeId,
    asset: check.asset,
    network: check.network,
    challengeBound: check.challengeBound,
    receipt,
    receiptHeader: encodeSuiPayReceipt(receipt),
  };
}

/**
 * Build a SuiPay MPP 402 offer + `WWW-Authenticate` header for a Passki paywalled endpoint.
 * Advertises both delegate (grant) and direct rails on Sui mainnet USDC.
 */
export async function buildPasskiSuiPayChallenge(p: {
  resource: string;
  description: string;
  mimeType?: string;
  amount: bigint | string | number;
  payTo: string;
  asset?: string;
  decimals?: number;
  network?: SuiPayNetwork;
  deployment?: SuiPayDeployment;
  challengeId?: string;
  ttlMs?: number;
  now?: number;
}): Promise<{ offer: SuiPayOffer; wwwAuthenticate: string }> {
  const network: SuiPayNetwork = p.network ?? 'sui:mainnet';
  const deployment = p.deployment ?? SUIPAY_MAINNET;
  const asset = p.asset ?? SUIPAY_USDC[network];
  const amount = String(p.amount);
  const payTo = normalizeSuiAddress(p.payTo);
  const issuedAt = p.now ?? Date.now();
  const expiresAt = issuedAt + (p.ttlMs ?? SUIPAY_MAX_TX_AGE_MS);
  // Known only to whoever received this offer. Clients send it back with their payment; on chain there is at most a hash of it.
  const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const challengeId = p.challengeId ?? await offerChallengeId(secret, { network, asset, amount, payTo, resource: p.resource });

  const offer: SuiPayOffer = {
    challengeId,
    resource: p.resource,
    description: p.description,
    mimeType: p.mimeType ?? 'application/json',
    amount,
    asset,
    decimals: p.decimals ?? 6,
    network,
    payTo,
    packageId: normalizeSuiAddress(deployment.packageId),
    issuedAt,
    expiresAt,
    digest: secret,
    settlementRail: 'delegate',
    // With a caller's own challengeId there is no link to the secret, so a direct payment could not be checked.
    acceptedRails: p.challengeId ? ['delegate'] : ['delegate', 'direct'],
    intent: 'charge',
    registryIdentity: `${normalizeSuiAddress(deployment.packageId)}:${normalizeSuiAddress(deployment.exclusionDirectoryId ?? SUIPAY_MAINNET_EXCLUSION_DIRECTORY)}`,
  };
  return { offer, wwwAuthenticate: encodeSuiPayChallenge(offer) };
}

// ── x402 dialect of a SuiPay offer ──────────────────────────────────────────

export const SUIPAY_X402_SCHEME = 'suipay';

/**
 * The same SuiPay offer as the MPP `WWW-Authenticate` challenge, carried as an x402 v2 `accepts[]` entry.
 * `scheme` is "suipay" (not "exact"): settlement is a SuiPay `spend_account` / `payment` call, not a plain transfer,
 * and the proof is the MPP-style proof object. Plain x402 payers skip entries whose scheme they do not know.
 */
export function suiPayX402Accept(offer: SuiPayOffer): Record<string, unknown> {
  return {
    scheme: SUIPAY_X402_SCHEME,
    network: offer.network,
    amount: offer.amount,
    maxAmountRequired: offer.amount,
    asset: offer.asset,
    payTo: offer.payTo,
    maxTimeoutSeconds: Math.max(1, Math.round((offer.expiresAt - offer.issuedAt) / 1000)),
    extra: {
      decimals: offer.decimals,
      paymentFlow: 'upfront',
      dialect: 'x402',
      suipay: {
        challengeId: offer.challengeId,
        packageId: offer.packageId,
        digest: offer.digest,
        settlementRail: offer.settlementRail ?? 'delegate',
        acceptedRails: offer.acceptedRails ?? ['delegate', 'direct'],
        resource: offer.resource,
        issuedAt: offer.issuedAt,
        expiresAt: offer.expiresAt,
        registryIdentity: offer.registryIdentity,
        intent: offer.intent ?? 'charge',
      },
      howToPay:
        'Settle this SuiPay USDC offer on Sui mainnet (spend_account grant or payment::settle), then retry with '
        + 'PAYMENT-SIGNATURE: base64(JSON {x402Version:2, scheme:"suipay", network:"sui:mainnet", '
        + 'payload:{digest, payer, challengeId, offer?}}), or with the MPP header Authorization: Payment <proof>. '
        + 'Passki checks the settlement digest on Sui mainnet before serving.',
    },
  };
}

/** Append the SuiPay x402 accept to a challenge and return the matching base64 PAYMENT-REQUIRED value. */
export function withSuiPayX402Accept<T extends { accepts?: unknown }>(challenge: T, offer: SuiPayOffer | null): { challenge: T; paymentRequired: string } {
  const next = offer && Array.isArray(challenge.accepts)
    ? { ...challenge, accepts: [...(challenge.accepts as unknown[]), suiPayX402Accept(offer)] }
    : challenge;
  return { challenge: next, paymentRequired: bytesToBase64(new TextEncoder().encode(JSON.stringify(next))) };
}

function bytesToBase64(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

export type X402SuiPayCredential =
  | { kind: 'proof'; authorization: string }
  | { kind: 'error'; error: string }
  | null;

/**
 * Read a SuiPay proof carried in the x402 `PAYMENT-SIGNATURE` header.
 * Returns null when the header is absent or is an ordinary x402 payment (scheme "exact"), so existing rails are unchanged.
 */
export function suiPayCredentialFromX402(header: string | null | undefined): X402SuiPayCredential {
  if (!header || header.length > MAX_AUTH_HEADER_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64ToBytes(header.trim().replace(/-/g, '+').replace(/_/g, '/'))));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const accepted = root.accepted && typeof root.accepted === 'object' ? (root.accepted as Record<string, unknown>) : null;
  const scheme = typeof root.scheme === 'string' ? root.scheme : typeof accepted?.scheme === 'string' ? accepted.scheme : null;
  if (scheme !== SUIPAY_X402_SCHEME) return null;
  const payload = root.payload && typeof root.payload === 'object' && !Array.isArray(root.payload)
    ? (root.payload as Record<string, unknown>)
    : null;
  if (!payload) return { kind: 'error', error: 'SuiPay x402 payment is missing payload' };
  let proof: Record<string, unknown>;
  if (payload.challenge && payload.payload) {
    proof = payload;
  } else {
    if (typeof payload.challengeId !== 'string' || !payload.challengeId) {
      return { kind: 'error', error: 'SuiPay x402 payload.challengeId is required' };
    }
    proof = {
      challenge: { id: payload.challengeId, realm: 'suipay', method: 'sui', intent: 'charge' },
      payload: {
        digest: payload.digest,
        payer: payload.payer,
        ...(payload.offer !== undefined ? { offer: payload.offer } : {}),
      },
    };
  }
  return { kind: 'proof', authorization: 'Payment ' + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(proof))) };
}
