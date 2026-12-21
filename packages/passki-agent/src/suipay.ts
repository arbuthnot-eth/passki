/**
 * SuiPay (Sui Agent Payments) MPP payments for Passki agents.
 *
 * Opt-in: only used when the caller configures a SuiPay grant (accountId + grantId) or allowDirect.
 * A 402 whose WWW-Authenticate is an MPP "Payment" challenge for the live SuiPay package is settled on chain by the
 * agent's own key (ML-DSA-65), then retried with "Authorization: Payment <proof>". Anything else falls through to the
 * existing plain x402 USDC/SUI flow unchanged.
 */
import { Transaction } from '@mysten/sui/transactions';
import { enforceUsdCap } from './usd.js';
import { normalizeSuiAddress, normalizeStructTag } from '@mysten/sui/utils';
import {
  SUIPAY_MAINNET, SUIPAY_USDC, SUI_CLOCK,
  decodeSuiPayChallenge, decodeSuiPayReceipt, encodeSuiPayProof, isSuiPayMppHeader, isSuiPayOffer, offerRail,
  inspectSuiPayGrant, parseRegistryIdentity, resolveSuiPayRecipientRegistry, suiPaySettlementShard,
  suiPayChallengeIdHash, suiPayTermsHash, suiPayBodyHash, suiPayTargetHashHex,
  buildSettlePolicyTx, buildSettlePolicyToRefundVaultTx, buildSettleAnyRecipientTx, buildSettleAnyRecipientToRefundVaultTx,
  buildSettleDirectTx, buildSettleDirectToRefundVaultTx,
  type RefundTerms, type SuiPayOffer, type SuiPayDeployment, type SuiPayNetwork,
} from '../../../src/suipay.js';

export {
  inspectSuiPayGrant, readSuiPayGrant, readSuiPayAccount, findSuiPayGrants, findSuiPayAccountsByOwner,
  decodeSuiPayChallenge, decodeSuiPayReceipt, encodeSuiPayProof,
} from '../../../src/suipay.js';
export type { SuiPayOffer } from '../../../src/suipay.js';

export interface SuiPayAgentConfig {
  /** Spend account (Account<USDC>) object id. Looked up from the grant when omitted. */
  accountId?: string;
  /** Grant<USDC> object id whose delegate is this agent's address. */
  grantId?: string;
  /** Allow paying direct-rail SuiPay offers with payment::settle from the agent's own USDC when no grant is set. Default false. */
  allowDirect?: boolean;
  /** Per-payment ceiling in base units (default 1 USDC = 1_000_000). */
  maxAmount?: bigint | string;
  /** Per-payment ceiling in US dollars (USDC exact; a SUI offer uses the live SUI/USD price and fails closed if unavailable). */
  maxPriceUsd?: number;
  deployment?: SuiPayDeployment;
  /**
   * Ask Passki's /api/sponsor-gas to pay the SUI gas of delegate settlement transactions, so a PQ agent palias with
   * 0 SUI can spend its USDC grant. `true` uses https://passki.xyz; a string is the API base URL. Delegate rail only.
   */
  sponsorGas?: boolean | string;
}

export interface SuiPayPaid {
  digest: string;
  rail: 'delegate' | 'direct';
  function: string;
  challengeId: string;
  amount: string;
  asset: string;
  payTo: string;
  network: string;
  grantId?: string;
  accountId?: string;
}

export interface SuiPayHooks {
  /** The agent's Sui address (transaction sender). */
  address: string;
  /** Builds, signs with the agent's key and executes; returns the digest. */
  execute: (tx: Transaction, network: SuiPayNetwork) => Promise<string>;
  /** Executes a delegate settlement with Passki-sponsored gas (required when cfg.sponsorGas is set). */
  executeSponsored?: (tx: Transaction, network: SuiPayNetwork, sponsorApi: string) => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
  /** SUI/USD price lookup override (tests). */
  getSuiUsdPrice?: () => Promise<number | null>;
}

export class SuiPayError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = 'SuiPayError'; }
}

/** Reads the SuiPay MPP offer from a 402 response, or null when it is not a live-SuiPay challenge. */
export function readSuiPayChallenge(res: Response, deployment: SuiPayDeployment = SUIPAY_MAINNET): SuiPayOffer | null {
  const h = res.headers.get('www-authenticate');
  if (!isSuiPayMppHeader(h)) return null;
  const offer = decodeSuiPayChallenge(h);
  return isSuiPayOffer(offer, deployment.packageId) ? offer : null;
}

function sameCoin(a: string, b: string): boolean {
  try { return normalizeStructTag(a) === normalizeStructTag(b); } catch { return false; }
}

async function requestBodyBytes(init: RequestInit): Promise<string | Uint8Array | null> {
  const b = init.body;
  if (b == null) return null;
  if (typeof b === 'string') return b;
  if (b instanceof Uint8Array) return b;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  throw new SuiPayError('SuiPay request bodies must be a string or bytes so they can be replayed', 'body_not_replayable');
}

/**
 * How this agent can pay the offer: the merchant's preferred way if possible, otherwise the other way if the merchant
 * accepts it. Null when neither works.
 */
export function payableRail(offer: SuiPayOffer, cfg: Pick<SuiPayAgentConfig, 'grantId' | 'allowDirect'>): 'delegate' | 'direct' | null {
  for (const rail of [offerRail(offer), ...(offer.acceptedRails ?? [])]) {
    if (rail === 'delegate' && cfg.grantId) return rail;
    if (rail === 'direct' && cfg.allowDirect) return rail;
  }
  return null;
}

/**
 * Validate the offer against the request and pick the settlement path. Returns the transaction plus metadata.
 * Throws SuiPayError before anything is signed when the offer does not match.
 */
export async function prepareSuiPaySettlement(offer: SuiPayOffer, url: string, init: RequestInit, cfg: SuiPayAgentConfig, hooks: SuiPayHooks): Promise<{ tx: Transaction; paid: Omit<SuiPayPaid, 'digest'>; network: SuiPayNetwork }> {
  const d = cfg.deployment ?? SUIPAY_MAINNET;
  if (offer.network !== 'sui:mainnet' && offer.network !== 'sui:testnet') throw new SuiPayError('Unsupported SuiPay network ' + offer.network, 'network');
  const network = offer.network as SuiPayNetwork;
  const now = (hooks.now ?? Date.now)();
  if (offer.expiresAt <= now) throw new SuiPayError('SuiPay challenge expired', 'expired');
  const max = BigInt(cfg.maxAmount ?? 1_000_000n);
  if (BigInt(offer.amount) > max) throw new SuiPayError('SuiPay price ' + offer.amount + ' base units is over the ceiling of ' + max, 'over_ceiling');
  if (cfg.maxPriceUsd != null) {
    try {
      await enforceUsdCap({ asset: offer.asset, amount: offer.amount, maxPriceUsd: cfg.maxPriceUsd, getSuiUsdPrice: hooks.getSuiUsdPrice });
    } catch (e) {
      if (e instanceof Error && e.name === 'UsdCapError') throw new SuiPayError(e.message, (e as { code: string }).code);
      throw e;
    }
  }
  const u = new URL(url);
  if (offer.resource && new URL(offer.resource).origin !== u.origin) throw new SuiPayError('SuiPay offer resource origin differs from the request origin', 'origin');
  const method = (init.method ?? 'GET').toUpperCase();
  if (offer.method && offer.method.toUpperCase() !== method) throw new SuiPayError('SuiPay offer is bound to ' + offer.method + ', request is ' + method, 'method');
  if (offer.path && offer.path !== u.pathname) throw new SuiPayError('SuiPay offer is bound to path ' + offer.path, 'path');
  if (offer.bodyHash) {
    const got = await suiPayBodyHash(await requestBodyBytes(init));
    if (got !== offer.bodyHash) throw new SuiPayError('SuiPay offer body hash does not match this request body', 'body_hash');
  }
  if (offer.intent === 'subscription') throw new SuiPayError('SuiPay subscription offers are not supported by passki-agent', 'subscription');

  const rail = payableRail(offer, cfg);
  const refundable = offer.refundable === true;
  let refund: RefundTerms | undefined;
  if (refundable) {
    if (offer.chainId === undefined || offer.decideWindowMs === undefined || offer.refundWindowMs === undefined || !offer.paymentSalt) {
      throw new SuiPayError('Refundable SuiPay offer is missing refund terms', 'refund_terms');
    }
    refund = { chainId: offer.chainId, refundConfigId: offer.refundConfigId, decideWindowMs: offer.decideWindowMs, refundWindowMs: offer.refundWindowMs, paymentSalt: offer.paymentSalt, refundTo: offer.refundTo };
  }
  const reg = parseRegistryIdentity(offer.registryIdentity);
  const directoryId = reg?.directoryId ?? d.exclusionDirectoryId;
  if (reg && reg.packageId !== normalizeSuiAddress(d.packageId)) throw new SuiPayError('SuiPay offer registry identity names another package', 'package');

  const readOpts = { network, fetch: hooks.fetch };
  const me = normalizeSuiAddress(hooks.address);

  if (rail === 'delegate') {
    const grantId = cfg.grantId!;
    const status = await inspectSuiPayGrant(grantId, readOpts);
    if (!status) throw new SuiPayError('SuiPay grant ' + grantId + ' not found', 'grant_not_found');
    const { grant, account, policies } = status;
    if (grant.delegate !== me) throw new SuiPayError('This agent (' + me + ') is not the delegate of grant ' + grant.id, 'not_delegate');
    if (!status.active) throw new SuiPayError('SuiPay grant or account is paused, revoked or expired', 'grant_inactive');
    if (!sameCoin(grant.coinType, offer.asset)) throw new SuiPayError('Grant coin type ' + grant.coinType + ' does not match offer asset ' + offer.asset, 'asset');
    const accountId = cfg.accountId ?? grant.accountId;
    if (normalizeSuiAddress(accountId) !== grant.accountId) throw new SuiPayError('Configured accountId is not the grant\'s account', 'account_mismatch');
    const amount = BigInt(offer.amount);
    if (grant.maxPerPayment != null && amount > grant.maxPerPayment) throw new SuiPayError('Amount exceeds the grant per-payment cap', 'grant_cap');
    if (grant.totalBudget != null && grant.totalSpent + amount > grant.totalBudget) throw new SuiPayError('Amount exceeds the remaining grant budget', 'grant_budget');
    if (account && amount > account.balance) throw new SuiPayError('Spend account balance is too low', 'account_balance');

    const open = grant.scopeKind !== 0 || grant.policyIds.length === 0;
    let policyId: bigint | undefined;
    let recipient = normalizeSuiAddress(offer.payTo);
    if (!open) {
      if (!offer.targetHash) throw new SuiPayError('SuiPay offer has no target_hash for a policy grant', 'target');
      const th = suiPayTargetHashHex(offer.targetHash);
      const pol = policies.find((p) => !p.paused && !p.revoked && p.targets.some((t) => t.targetHash === th));
      if (!pol) throw new SuiPayError('No active policy on this grant covers target ' + th, 'target_not_allowed');
      policyId = pol.id;
      recipient = pol.targets.find((t) => t.targetHash === th)!.recipient;
    }
    const shard = await suiPaySettlementShard({ challengeId: offer.challengeId, amount: offer.amount, coinType: offer.asset, recipient });
    let registry = await resolveSuiPayRecipientRegistry({ directoryId, packageId: d.packageId, recipient, shard }, readOpts);
    if (!registry && recipient !== normalizeSuiAddress(offer.payTo)) {
      const payTo = normalizeSuiAddress(offer.payTo);
      const s2 = await suiPaySettlementShard({ challengeId: offer.challengeId, amount: offer.amount, coinType: offer.asset, recipient: payTo });
      registry = await resolveSuiPayRecipientRegistry({ directoryId, packageId: d.packageId, recipient: payTo, shard: s2 }, readOpts);
    }
    if (!registry) throw new SuiPayError('No RecipientRegistry is provisioned for recipient ' + recipient, 'registry');
    const base = {
      delegate: me, accountId: grant.accountId, grantId: grant.id, coinType: grant.coinType,
      exclusionDirectoryId: directoryId, recipientRegistryId: registry, amount: offer.amount,
      challengeIdHash: await suiPayChallengeIdHash(offer.challengeId), termsHash: await suiPayTermsHash(offer.digest),
      targetHash: offer.targetHash ?? '00'.repeat(32), expiresAtMs: offer.expiresAt, deployment: d,
    };
    let tx: Transaction, fn: string;
    if (open) {
      fn = refund ? 'settle_any_recipient_to_refund_vault' : 'settle_any_recipient';
      tx = refund ? buildSettleAnyRecipientToRefundVaultTx({ ...base, recipient: normalizeSuiAddress(offer.payTo), refund }) : buildSettleAnyRecipientTx({ ...base, recipient: normalizeSuiAddress(offer.payTo) });
    } else {
      fn = refund ? 'settle_policy_to_refund_vault' : 'settle_policy';
      tx = refund ? buildSettlePolicyToRefundVaultTx({ ...base, policyId: policyId!, refund }) : buildSettlePolicyTx({ ...base, policyId: policyId! });
    }
    return { tx, network, paid: { rail: 'delegate', function: 'spend_account::' + fn, challengeId: offer.challengeId, amount: offer.amount, asset: offer.asset, payTo: offer.payTo, network, grantId: grant.id, accountId: grant.accountId } };
  }

  if (rail === 'direct') {
    if (!sameCoin(offer.asset, SUIPAY_USDC[network]) && !sameCoin(offer.asset, '0x2::sui::SUI')) throw new SuiPayError('Unsupported SuiPay asset ' + offer.asset, 'asset');
    const recipient = normalizeSuiAddress(offer.payTo);
    const shard = await suiPaySettlementShard({ challengeId: offer.challengeId, amount: offer.amount, coinType: offer.asset, recipient });
    const registry = await resolveSuiPayRecipientRegistry({ directoryId, packageId: d.packageId, recipient, shard }, readOpts);
    if (!registry) throw new SuiPayError('No RecipientRegistry is provisioned for recipient ' + recipient, 'registry');
    const p = { sender: me, recipient, coinType: offer.asset, amount: offer.amount, challengeId: offer.challengeId, exclusionDirectoryId: directoryId, recipientRegistryId: registry, expiresAtMs: offer.expiresAt, deployment: d };
    const tx = refund ? buildSettleDirectToRefundVaultTx({ ...p, refund }) : buildSettleDirectTx(p);
    return { tx, network, paid: { rail: 'direct', function: refund ? 'payment::settle_direct_to_refund_vault' : 'payment::settle', challengeId: offer.challengeId, amount: offer.amount, asset: offer.asset, payTo: offer.payTo, network } };
  }

  throw new SuiPayError(offerRail(offer) === 'delegate' ? 'SuiPay delegate offer but no grantId configured' : 'SuiPay ' + offerRail(offer) + ' offer not payable with this configuration', 'not_configured');
}

export interface SuiPayFetchResult {
  status: number;
  ok: boolean;
  data: unknown;
  headers: Record<string, string>;
  paid: SuiPayPaid | null;
  receipt: unknown;
  /** Set when the seller failed after payment (5xx): send the same request with this as its Authorization header to try again without paying. */
  retryAuthorization?: string;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

/**
 * One SuiPay MPP round: request -> 402 -> settle -> retry with Authorization: Payment.
 * Returns null when the first response is not a live SuiPay MPP 402 (caller then uses the plain x402 flow).
 */
export async function suiPayFetch(url: string, init: RequestInit, cfg: SuiPayAgentConfig, hooks: SuiPayHooks, first?: Response): Promise<SuiPayFetchResult | null> {
  const f = hooks.fetch ?? fetch;
  const res0 = first ?? await f(url, init);
  if (res0.status !== 402) return null;
  const offer = readSuiPayChallenge(res0, cfg.deployment ?? SUIPAY_MAINNET);
  if (!offer) return null;
  if (!payableRail(offer, cfg)) return null;
  await res0.arrayBuffer().catch(() => undefined);
  const { tx, paid, network } = await prepareSuiPaySettlement(offer, url, init, cfg, hooks);
  let digest: string;
  if (cfg.sponsorGas && paid.rail === 'delegate') {
    if (!hooks.executeSponsored) throw new SuiPayError('Sponsored SuiPay settlement is not available in this context', 'sponsor_unavailable');
    const api = typeof cfg.sponsorGas === 'string' ? cfg.sponsorGas : 'https://passki.xyz';
    digest = await hooks.executeSponsored(tx, network, api);
  } else {
    digest = await hooks.execute(tx, network);
  }
  const headers = new Headers(init.headers);
  const proof = encodeSuiPayProof({ offer, payer: normalizeSuiAddress(hooks.address), txDigest: digest });
  headers.set('authorization', proof);
  const res = await f(url, { ...init, headers });
  const data = await bodyOf(res);
  const hs: Record<string, string> = {};
  res.headers.forEach((v, k) => { hs[k] = v; });
  return { status: res.status, ok: res.ok, data, headers: hs, paid: { ...paid, digest }, receipt: decodeSuiPayReceipt(res.headers.get('payment-receipt')), ...(res.status >= 500 ? { retryAuthorization: proof } : {}) };
}

export { SUI_CLOCK };
