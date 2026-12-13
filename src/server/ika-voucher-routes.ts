/**
 * USDC-paid sponsored dWallets — mounted at /api/ika.
 *
 *   POST /api/ika/voucher          create a payment intent (402 + USDC requirements + QR/pay URL),
 *                                  or a funded voucher (operator token / x402 Base EIP-3009 header)
 *   GET  /api/ika/voucher/:id      status; auto-detects the Sui USDC payment (pending → funded)
 *   POST /api/ika/voucher/:id/pay  { digest } — verify a specific Sui USDC payment right away
 *                                  { chain: 'solana', signature } — verify a Solana Pay USDC transfer
 *
 *   sourceChain ('sui' | 'base' | 'ethereum' | 'solana', default 'sui') on POST /voucher and
 *   ?chain= on GET /voucher/:id pick the payment instructions: Sui QR (?ikaPay=), Base x402 or
 *   Circle CCTP V2 burn (Base/Ethereum -> Sui treasury, completed via POST /api/bridge/usdc/complete),
 *   or a Solana Pay USDC URI (auto-detected through its reference key).
 *   POST /api/ika/redeem           recipient-signed redeem: ultron fronts SUI gas + 0.1 SUI DKG fee
 *                                  + IKA fee and submits request_dwallet_dkg; the recipient receives
 *                                  the DWalletCap. The recipient ran prepareDKG locally and only
 *                                  sends the *encrypted* share — Passki never sees the secret share.
 *
 *   GET  /api/ika/quote            read-only: the live cent-rounded DKG price per source chain plus
 *                                  treasury { ready, mode, suiMist, ikaMist, usdcMicro } (cached 20 s)
 *
 * Self-funding treasury (ika-treasury.ts): POST /voucher answers 503 while the Sui treasury cannot fund a
 * DKG, and POST /redeem first tops the treasury up (Cetus SUI -> IKA, or DeepBook USDC -> SUI + Cetus) when
 * it lacks IKA or SUI, so a paid voucher never fails with "Treasury has no IKA". A voucher's sourceChain
 * is persisted, so a plain GET /voucher/:id auto-detects Solana payments too.
 *
 * Pricing: every USDC amount is rounded UP to the nearest cent (roundUpToCentMicro) so a payer can
 * tap a link, scan the QR or just type "$1.60". Payment detection: a pending voucher owns its exact
 * cent amount (a second concurrent voucher is bumped by one cent: 1.60, 1.61, ...), so a payment
 * from any wallet is matched without a memo; paying MORE than the price also settles when it comes
 * from the voucher's sponsor/recipient wallet. Solana is matched by reference key, Base/Ethereum by
 * the CCTP burn — those accept any amount >= the price. Vouchers issued before cent pricing keep
 * the legacy 9xxxx tail matching.
 */

import { Hono } from 'hono';
import { verifyPersonalMessageSignaturePQ } from '../sui-pq.js';
import {
  IKA_CURVE_NUMBER,
  buildIkaCreateMessage,
  buildIkaRedeemMessage,
  ikaDkgHash,
  isFreshTimestamp,
  isIkaVoucherId,
  normalizeCurve,
  normalizeSuiAddr,
  type IkaVoucherCurve,
} from '../ika-voucher-message.js';
import {
  VOUCHER_CENT_MICRO,
  VOUCHER_TAIL_MOD,
  isCentPriced,
  roundUpToCentMicro,
  type NewVoucher,
  type PaymentRail,
  type SponsorVoucher,
  type StoreResult,
  type VoucherCaps,
} from './ika-voucher-store.js';
import { evaluateVoucherDkgTx, IKA_DKG_FEE_SUI_MIST } from './sponsor-policy.js';
import { isOperatorRequest } from './ens-subname-routes.js';
import { base58 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  DKG_SUI_NEED_MIST,
  buildTreasurySwapTransaction,
  createTreasuryReadinessChecker,
  fetchSuiUsd,
  fetchTreasurySnapshot,
  planTreasuryFunding,
  type FundingPlan,
  type TreasuryMode,
  type TreasuryReadiness,
  type TreasurySnapshot,
} from './ika-treasury.js';
import {
  CCTP_V2,
  FALLBACK_FAST_FEE_BPS,
  FINALITY_FAST,
  buildEvmBurn,
  buildSolanaBurn,
  voucherBurnAmountMicro,
  isCctpChain,
  maxFeeFor,
  solanaPayUri,
  type CctpChain,
} from '../cctp-v2.js';

// ── Constants ─────────────────────────────────────────────────────────

export const SUI_USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const IKA_COIN_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
/** Canonical ultron treasury address — where voucher USDC lands. */
export const VOUCHER_PAY_TO = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
/** ultron's Solana treasury (same address treasury-agents watches) — Solana Pay voucher payments land here. */
export const VOUCHER_PAY_TO_SOLANA = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';
const SOL_USDC_MINT = CCTP_V2.solana.usdc;
const SUI_GQL = 'https://graphql.mainnet.sui.io/graphql';
const DEFAULT_SOL_RPC = 'https://solana-rpc.publicnode.com';

export const IKA_COORDINATOR = {
  package: '0x23b5bd96051923f800c3a2150aacdcdd8d39e1df2dce4dac69a00d2d8c7f7e77',
  objectId: '0x5ea59bce034008a006425df777da925633ef384ce25761657ea89e2a08ec75f3',
  initialSharedVersion: 595876492,
  /** Mainnet network encryption key (same id the browser client uses). */
  networkEncryptionKeyId: '0x0a9c0b88a5c729378bce1a98a8c285f1dde26f89e53d07164dba8a059dc15587',
} as const;

const DEFAULT_PRICE_MICRO = 1_600_000; // $1.60 USDC (whole cents; concurrent vouchers bump by 1 cent)
const MAX_PRICE_BUMPS = 25;
const DEFAULT_MAX_IKA_MIST = 5_000_000_000n; // 5 IKA
const DEFAULT_GAS_BUDGET_MIST = 50_000_000n; // 0.05 SUI
const DEFAULT_MAX_SUI_MIST = IKA_DKG_FEE_SUI_MIST + DEFAULT_GAS_BUDGET_MIST;
const PAY_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_EXPIRY_S = 7 * 24 * 60 * 60;
const MIN_EXPIRY_S = 10 * 60;
const MAX_EXPIRY_S = 30 * 24 * 60 * 60;
const SUI_RPC = 'https://fullnode.mainnet.sui.io:443';

// ── Types ─────────────────────────────────────────────────────────────

export interface VoucherBackend {
  create(v: NewVoucher): Promise<StoreResult>;
  get(id: string): Promise<SponsorVoucher | null>;
  fund(id: string, p: { rail: PaymentRail; ref: string; paidMicro: number }): Promise<StoreResult>;
  beginRedeem(id: string, a: { recipient: string; curve: IkaVoucherCurve }, caps: Record<keyof VoucherCaps, string>): Promise<StoreResult>;
  finishRedeem(id: string, digest: string): Promise<StoreResult>;
  abortRedeem(id: string, refund: boolean): Promise<StoreResult>;
}

/** Recipient's locally-prepared DKG material (base64). No secret share. */
export interface RedeemDkgPayload {
  userDKGMessage: string;
  encryptedUserShareAndProof: string;
  userPublicOutput: string;
  signerPublicKey: string;
  encryptionKeyAddress: string;
  sessionIdentifier: string;
  /** Present when the recipient's encryption key still needs registering. */
  encryptionKey?: string;
  encryptionKeySignature?: string;
}

export interface FoundPayment { digest: string; amountMicro: number }

export class DkgExecutionError extends Error {
  constructor(message: string, readonly onChain: boolean) { super(message); this.name = 'DkgExecutionError'; }
}

export interface IkaVoucherEnv {
  SPONSOR_QUOTA?: DurableObjectNamespace;
  SPONSOR_RATE_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  PASSKI_OPERATOR_TOKEN?: string;
  IKA_VOUCHER_PRICE_USDC_MICRO?: string;
  IKA_VOUCHER_MAX_IKA_MIST?: string;
  IKA_VOUCHER_CAP_SUI_TOTAL_MIST?: string;
  IKA_VOUCHER_CAP_SUI_PER_SPONSOR_MIST?: string;
  IKA_VOUCHER_CAP_SUI_PER_RECIPIENT_MIST?: string;
  IKA_VOUCHER_CAP_IKA_TOTAL_MIST?: string;
  IKA_VOUCHER_CAP_IKA_PER_SPONSOR_MIST?: string;
  IKA_VOUCHER_CAP_IKA_PER_RECIPIENT_MIST?: string;
  HELIUS_API_KEY?: string;
  [k: string]: unknown;
}

export interface IkaVoucherDeps {
  backend?: (env: IkaVoucherEnv) => VoucherBackend;
  now?: () => number;
  randomId?: () => string;
  verifyPersonalMessage?: (message: string, signature: string, address: string) => Promise<boolean>;
  detectSuiPayment?: (v: SponsorVoucher) => Promise<FoundPayment | null>;
  verifySuiDigest?: (digest: string, v: SponsorVoucher) => Promise<FoundPayment | null>;
  settleBasePayment?: (env: IkaVoucherEnv, header: string, v: SponsorVoucher) => Promise<{ ref: string; paidMicro: number }>;
  executeDkg?: (env: IkaVoucherEnv, v: SponsorVoucher, dkg: RedeemDkgPayload) => Promise<{ digest: string }>;
  /** Find a Solana Pay USDC transfer for v (by its reference key). */
  detectSolanaPayment?: (env: IkaVoucherEnv, v: SponsorVoucher) => Promise<FoundSolanaPayment | null>;
  /** Verify one Solana transaction signature pays v. */
  verifySolanaSignature?: (env: IkaVoucherEnv, signature: string, v: SponsorVoucher) => Promise<FoundSolanaPayment | null>;
  /**
   * Make sure the Sui treasury can pay for v's DKG (IKA coin >= maxIkaMist + SUI fee/gas), swapping
   * SUI -> IKA (Cetus) or USDC -> SUI -> IKA (DeepBook + Cetus) first when needed. Runs before executeDkg.
   */
  ensureTreasuryFunds?: (env: IkaVoucherEnv, v: SponsorVoucher) => Promise<TreasuryFundingResult>;
  /** Cached treasury readiness for GET /quote and POST /voucher. */
  checkTreasury?: (env: IkaVoucherEnv, maxIkaMist: bigint) => Promise<TreasuryReadiness>;
}

export interface TreasuryFundingResult { mode: TreasuryMode; swapDigest?: string }

/** The treasury cannot fund a DKG right now (nothing was spent). */
export class TreasuryEmptyError extends DkgExecutionError {
  constructor(message: string) { super(message, false); this.name = 'TreasuryEmptyError'; }
}

export const TREASURY_EMPTY_ERROR = 'Passki Sui treasury is temporarily out of SUI/IKA liquidity; top up 0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7 with SUI (or USDC + gas) and retry.';

export interface FoundSolanaPayment { signature: string; amountMicro: number }

// ── Helpers ───────────────────────────────────────────────────────────

const big = (v: unknown, d: bigint) => { try { return typeof v === 'string' && v ? BigInt(v) : d; } catch { return d; } };

export function voucherCaps(env: IkaVoucherEnv): Record<keyof VoucherCaps, string> {
  const ika = big(env.IKA_VOUCHER_MAX_IKA_MIST, DEFAULT_MAX_IKA_MIST);
  return {
    suiTotal: big(env.IKA_VOUCHER_CAP_SUI_TOTAL_MIST, DEFAULT_MAX_SUI_MIST * 40n).toString(),
    suiPerSponsor: big(env.IKA_VOUCHER_CAP_SUI_PER_SPONSOR_MIST, DEFAULT_MAX_SUI_MIST * 10n).toString(),
    suiPerRecipient: big(env.IKA_VOUCHER_CAP_SUI_PER_RECIPIENT_MIST, DEFAULT_MAX_SUI_MIST * 2n).toString(),
    ikaTotal: big(env.IKA_VOUCHER_CAP_IKA_TOTAL_MIST, ika * 40n).toString(),
    ikaPerSponsor: big(env.IKA_VOUCHER_CAP_IKA_PER_SPONSOR_MIST, ika * 10n).toString(),
    ikaPerRecipient: big(env.IKA_VOUCHER_CAP_IKA_PER_RECIPIENT_MIST, ika * 2n).toString(),
  };
}

/** Current DKG price in micro-USDC, rounded UP to the nearest cent (what GET /quote and a fresh voucher charge). */
export function ikaDkgPriceMicro(env: IkaVoucherEnv): number {
  const base = Number(env.IKA_VOUCHER_PRICE_USDC_MICRO ?? DEFAULT_PRICE_MICRO);
  return roundUpToCentMicro(Number.isSafeInteger(base) && base > 0 ? base : DEFAULT_PRICE_MICRO);
}

/** Voucher price: the cent-rounded DKG price plus `bumpCents` (used to keep concurrent pending vouchers unique). */
export function voucherPrice(env: IkaVoucherEnv, bumpCents = 0): number {
  return ikaDkgPriceMicro(env) + Math.max(0, Math.floor(bumpCents)) * VOUCHER_CENT_MICRO;
}

/** "1.60" for whole-cent amounts, six decimals otherwise (legacy vouchers, odd CCTP remainders). */
export const formatUsdc = (micro: number) => (micro % VOUCHER_CENT_MICRO === 0 ? (micro / 1_000_000).toFixed(2) : (micro / 1_000_000).toFixed(6));

/** 1-tap pay link: opens passki.xyz with the voucher's pay sheet (amount + destination prefilled). */
export const voucherPayUrl = (origin: string, id: string) => `${origin}/?ikaPay=${id}`;

export type VoucherSourceChain = CctpChain;

/** Solana Pay reference key for a voucher: sha256('passki:ika-voucher:' + id) as a base58 pubkey. */
export function voucherSolanaReference(voucherId: string): string {
  return base58.encode(sha256(new TextEncoder().encode('passki:ika-voucher:' + voucherId)));
}

/** CCTP burn amount for a price: covers price + worst-case Fast fee, rounded up to the nearest cent. */
export function cctpGross(price: bigint): { amount: bigint; maxFee: bigint } {
  const amount = voucherBurnAmountMicro(price);
  return { amount, maxFee: maxFeeFor(amount, FALLBACK_FAST_FEE_BPS) };
}

/** The read-only per-chain DKG quote (GET /api/ika/quote). */
export function ikaQuote(env: IkaVoucherEnv, curve: IkaVoucherCurve, now: number) {
  const micro = ikaDkgPriceMicro(env);
  const price = BigInt(micro);
  const cctp = () => { const { amount, maxFee } = cctpGross(price); return { amountMicro: Number(amount), usdcAmount: formatUsdc(Number(amount)), maxFeeMicro: Number(maxFee) }; };
  const entry = <T extends object>(method: string, payTo: string | null, howToPay: string, extra: T) => ({
    usdcAmount: formatUsdc(micro), usdcAmountMicro: micro, method, payTo, howToPay, ...extra,
  });
  return {
    ok: true as const,
    curve,
    usdcAmount: formatUsdc(micro),
    usdcAmountMicro: micro,
    quotedAt: now,
    chains: {
      sui: entry('sui-transfer', VOUCHER_PAY_TO,
        'Tap the pay link, scan its QR, or send exactly the amount of your voucher in USDC on Sui to payTo. Detected automatically; Passki pays the gas and IKA fees.', {}),
      solana: entry('solana-pay', VOUCHER_PAY_TO_SOLANA,
        'Open the Solana Pay link/QR from your voucher (USDC, reference key attached) or send the amount to payTo with the voucher id as memo. Detected automatically.', { cctp: cctp() }),
      base: entry('x402-or-cctp', VOUCHER_PAY_TO,
        'Pay the voucher link with an EVM wallet: x402 (EIP-3009) for the amount above, or a CCTP burn of cctp.amountMicro USDC that mints natively on Sui (payTo is the Sui mint recipient).', { cctp: cctp() }),
      ethereum: entry('cctp', VOUCHER_PAY_TO,
        'Pay the voucher link with an EVM wallet: a CCTP burn of cctp.amountMicro USDC that mints natively on Sui (payTo is the Sui mint recipient).', { cctp: cctp() }),
    },
  };
}

/**
 * Chain-specific payment instructions. CCTP burns gross up the amount so the
 * worst-case Fast Transfer fee still leaves the voucher price on Sui.
 */
export function voucherPaymentInstructions(v: SponsorVoucher, origin: string, chain: VoucherSourceChain) {
  const payUrl = voucherPayUrl(origin, v.voucherId);
  const price = BigInt(v.usdcPriceMicro);
  const completeUrl = origin + '/api/bridge/usdc/complete';
  const cctpFor = (from: 'base' | 'ethereum' | 'solana') => {
    const { amount, maxFee } = cctpGross(price);
    const args = { fromChain: from, toChain: 'sui' as const, amountMicro: amount, recipient: v.payTo, maxFeeMicro: maxFee, minFinalityThreshold: FINALITY_FAST };
    return {
      protocol: 'circle-cctp-v2', sourceDomain: CCTP_V2[from].domain, destinationDomain: CCTP_V2.sui.domain,
      amountMicro: amount.toString(), usdcAmount: formatUsdc(Number(amount)), maxFeeMicro: maxFee.toString(), mintRecipient: v.payTo,
      burn: from === 'solana' ? buildSolanaBurn(args) : buildEvmBurn(args),
      complete: { method: 'POST', url: completeUrl, body: { sourceChain: from, txHash: '<burn tx>', voucherId: v.voucherId } },
    };
  };
  switch (chain) {
    case 'sui':
      return { chain, method: 'sui-transfer' as const, amountMicro: String(v.usdcPriceMicro), payTo: v.payTo, coinType: SUI_USDC_TYPE, payUrl, qrPayload: payUrl };
    case 'base':
      return { chain, method: 'x402-or-cctp' as const, payUrl: payUrl + '&chain=base', qrPayload: payUrl + '&chain=base',
        x402: { network: 'eip155:8453', asset: BASE_USDC, amountMicro: String(v.usdcPriceMicro), header: 'X-PAYMENT (EIP-3009) on POST /api/ika/voucher with voucherId' },
        cctp: cctpFor('base') };
    case 'ethereum':
      return { chain, method: 'cctp' as const, payUrl: payUrl + '&chain=ethereum', qrPayload: payUrl + '&chain=ethereum', cctp: cctpFor('ethereum') };
    case 'solana': {
      const reference = voucherSolanaReference(v.voucherId);
      const uri = solanaPayUri({ recipient: VOUCHER_PAY_TO_SOLANA, amountMicro: price, reference, label: 'Passki', message: 'Sponsored dWallet', memo: v.voucherId });
      return { chain, method: 'solana-pay' as const, amountMicro: String(v.usdcPriceMicro), payTo: VOUCHER_PAY_TO_SOLANA, mint: SOL_USDC_MINT,
        reference, solanaPayUri: uri, qrPayload: uri, payUrl: payUrl + '&chain=solana', cctp: cctpFor('solana') };
    }
  }
}

function publicVoucher(v: SponsorVoucher, origin: string, chain: VoucherSourceChain = v.sourceChain ?? 'sui') {
  const pay = voucherPaymentInstructions(v, origin, chain);
  return {
    voucherId: v.voucherId,
    status: v.status,
    recipient: v.recipientAddress,
    sponsor: v.sponsorAddress,
    curve: v.curve,
    usdcAmountMicro: v.usdcPriceMicro,
    usdcAmount: formatUsdc(v.usdcPriceMicro),
    usdcPaidMicro: v.usdcPaidMicro,
    paymentRail: v.paymentRail,
    paymentRef: v.paymentRef,
    payTo: v.payTo,
    chain: 'sui' as const,
    coinType: SUI_USDC_TYPE,
    payUrl: voucherPayUrl(origin, v.voucherId),
    qrPayload: pay.qrPayload,
    sourceChain: chain,
    pay,
    statusUrl: `${origin}/api/ika/voucher/${v.voucherId}`,
    createdAt: v.createdAt,
    payBy: v.payBy,
    expiresAt: v.expiresAt,
    fundedAt: v.fundedAt,
    redeemedAt: v.redeemedAt,
    redeemDigest: v.redeemDigest,
  };
}

function paymentRequirements(v: SponsorVoucher, origin: string) {
  return {
    x402Version: 2,
    resource: `${origin}/api/ika/voucher`,
    accepts: [
      {
        scheme: 'exact', network: 'sui:mainnet', asset: SUI_USDC_TYPE, amount: String(v.usdcPriceMicro),
        payTo: v.payTo, maxTimeoutSeconds: Math.round((v.payBy - v.createdAt) / 1000),
        extra: { voucherId: v.voucherId, settle: 'transfer exact amount; detected automatically or POST /api/ika/voucher/:id/pay {digest}' },
      },
      {
        scheme: 'exact', network: 'eip155:8453', asset: BASE_USDC, amount: String(v.usdcPriceMicro),
        maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2', voucherId: v.voucherId, settle: 'EIP-3009 transferWithAuthorization in X-PAYMENT' },
      },
    ],
  };
}

const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));

function fromB64(s: unknown, max: number): Uint8Array | null {
  if (typeof s !== 'string' || !s || s.length > Math.ceil(max / 3) * 4 + 4) return null;
  try {
    const bin = atob(s);
    if (!bin.length || bin.length > max) return null;
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch { return null; }
}

/** Shape-check the recipient's DKG payload. Rejects anything carrying a raw secret share. */
export function parseRedeemDkg(raw: unknown): { ok: true; dkg: RedeemDkgPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'dkg payload required' };
  const d = raw as Record<string, unknown>;
  if ('userSecretKeyShare' in d) return { ok: false, error: 'Never send the user secret share — only the encrypted share' };
  const MAX = 256 * 1024;
  for (const k of ['userDKGMessage', 'encryptedUserShareAndProof', 'userPublicOutput', 'signerPublicKey', 'sessionIdentifier'] as const) {
    if (!fromB64(d[k], MAX)) return { ok: false, error: `dkg.${k} must be base64` };
  }
  if (!normalizeSuiAddr(d.encryptionKeyAddress)) return { ok: false, error: 'dkg.encryptionKeyAddress must be a Sui address' };
  const hasKey = d.encryptionKey !== undefined || d.encryptionKeySignature !== undefined;
  if (hasKey && (!fromB64(d.encryptionKey, MAX) || !fromB64(d.encryptionKeySignature, MAX))) {
    return { ok: false, error: 'dkg.encryptionKey and dkg.encryptionKeySignature must both be base64' };
  }
  return {
    ok: true,
    dkg: {
      userDKGMessage: d.userDKGMessage as string,
      encryptedUserShareAndProof: d.encryptedUserShareAndProof as string,
      userPublicOutput: d.userPublicOutput as string,
      signerPublicKey: d.signerPublicKey as string,
      encryptionKeyAddress: (d.encryptionKeyAddress as string).toLowerCase(),
      sessionIdentifier: d.sessionIdentifier as string,
      ...(hasKey ? { encryptionKey: d.encryptionKey as string, encryptionKeySignature: d.encryptionKeySignature as string } : {}),
    },
  };
}

// ── /api/ika/create authentication (WaaP ultron-submitted DKG) ───────

export type IkaCreateAuth = { ok: true } | { ok: false; status: 400 | 401; error: string };

/**
 * The caller must sign the canonical "Passki IKA dWallet Create" message for
 * `address`, bound to this DKG (sha256 of userPublicOutput) and a fresh
 * timestamp. Ed25519 / secp256k1 / passkey / zkLogin / ML-DSA-65 all verify
 * through verifyPersonalMessageSignaturePQ.
 */
export async function verifyIkaCreateAuth(
  body: { address?: unknown; authSignature?: unknown; authTimestamp?: unknown; dkgData?: { curve?: unknown; userPublicOutput?: unknown } },
  now: number,
  verify: (message: string, signature: string, address: string) => Promise<boolean> = defaultVerify,
): Promise<IkaCreateAuth> {
  const address = normalizeSuiAddr(body.address);
  if (!address) return { ok: false, status: 400, error: 'address must be a Sui address' };
  if (typeof body.authSignature !== 'string' || !body.authSignature) return { ok: false, status: 401, error: 'authSignature required' };
  if (!isFreshTimestamp(body.authTimestamp, now)) return { ok: false, status: 401, error: 'authTimestamp missing or outside the 5-minute window' };
  const curve = body.dkgData?.curve;
  const out = body.dkgData?.userPublicOutput;
  if (typeof curve !== 'number' || !Array.isArray(out) || !out.length) return { ok: false, status: 400, error: 'dkgData.curve and dkgData.userPublicOutput required' };
  const message = buildIkaCreateMessage({ address, curve, dkgHash: await ikaDkgHash(out as number[]), timestamp: body.authTimestamp });
  const ok = await verify(message, body.authSignature, address).catch(() => false);
  return ok ? { ok: true } : { ok: false, status: 401, error: 'authSignature is not valid for this address' };
}

async function defaultVerify(message: string, signature: string, address: string): Promise<boolean> {
  try {
    await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(message), signature, { address });
    return true;
  } catch { return false; }
}

// ── Default chain integrations ───────────────────────────────────────

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(SUI_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error || json.result === undefined) throw new Error(json.error?.message ?? `${method} failed`);
  return json.result;
}

type TxBlock = { digest: string; sender?: string; timestampMs?: string; effects?: { status?: { status?: string } }; balanceChanges?: Array<{ owner?: { AddressOwner?: string }; coinType: string; amount: string }> };

/** USDC (micro) a successful tx credited to `payTo`. */
export function usdcCredited(tx: TxBlock, payTo: string): number {
  if (tx.effects?.status?.status && tx.effects.status.status !== 'success') return 0;
  let total = 0n;
  for (const b of tx.balanceChanges ?? []) {
    if (b.owner?.AddressOwner?.toLowerCase() === payTo.toLowerCase() && b.coinType === SUI_USDC_TYPE) {
      try { const v = BigInt(b.amount); if (v > 0n) total += v; } catch { /* skip */ }
    }
  }
  return Number(total);
}

/**
 * Does this Sui payment belong to voucher v? Landed inside the window and covers the price, and either
 * is exactly the voucher's cent amount, or is an overpayment from the voucher's sponsor/recipient wallet.
 * Legacy (pre-cent) vouchers match any amount >= price with the same 9xxxx tail.
 */
export function paymentMatches(v: SponsorVoucher, amountMicro: number, timestampMs?: number, sender?: string): boolean {
  if (amountMicro < v.usdcPriceMicro) return false;
  if (isCentPriced(v.usdcPriceMicro)) {
    const s = sender?.toLowerCase();
    const mine = !!s && (s === v.sponsorAddress?.toLowerCase() || s === v.recipientAddress.toLowerCase());
    if (amountMicro !== v.usdcPriceMicro && !mine) return false;
  } else if (amountMicro % VOUCHER_TAIL_MOD !== v.usdcPriceMicro % VOUCHER_TAIL_MOD) return false;
  if (timestampMs !== undefined && (timestampMs < v.createdAt - 60_000 || timestampMs > v.payBy + 60_000)) return false;
  return true;
}

/**
 * Recent treasury transactions from Sui GraphQL, in TxBlock shape. Public Sui
 * JSON-RPC is gone and the in-process shim has no suix_queryTransactionBlocks,
 * so the #211 JSON-RPC query silently never matched in production.
 */
export async function recentTreasuryTxs(payTo: string, f: typeof fetch = fetch): Promise<TxBlock[]> {
  const query = 'query($a: SuiAddress!) { transactions(last: 50, filter: { affectedAddress: $a }) { nodes { digest sender { address } effects { status timestamp balanceChanges(first: 50) { nodes { owner { address } amount coinType { repr } } } } } } }';
  const res = await f(SUI_GQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { a: payTo } }) });
  const j = (await res.json()) as { data?: { transactions?: { nodes?: Array<{ digest: string; sender?: { address?: string }; effects?: { status?: string; timestamp?: string; balanceChanges?: { nodes?: Array<{ owner?: { address?: string }; amount: string; coinType?: { repr?: string } }> } } }> } } };
  const nodes = j.data?.transactions?.nodes ?? [];
  const norm = (t: string) => t.replace(/^0x0*/, '0x');
  return nodes.reverse().map((n) => ({
    digest: n.digest,
    sender: n.sender?.address,
    timestampMs: n.effects?.timestamp ? String(Date.parse(n.effects.timestamp)) : undefined,
    effects: { status: { status: n.effects?.status === 'SUCCESS' ? 'success' : 'failure' } },
    balanceChanges: (n.effects?.balanceChanges?.nodes ?? []).map((b) => ({
      owner: { AddressOwner: b.owner?.address },
      coinType: norm(b.coinType?.repr ?? '') === norm(SUI_USDC_TYPE) ? SUI_USDC_TYPE : (b.coinType?.repr ?? ''),
      amount: b.amount,
    })),
  }));
}

async function defaultDetectSuiPayment(v: SponsorVoucher): Promise<FoundPayment | null> {
  const txs = await recentTreasuryTxs(v.payTo);
  for (const tx of txs) {
    const ts = tx.timestampMs ? Number(tx.timestampMs) : undefined;
    if (ts !== undefined && ts < v.createdAt - 60_000) break; // descending: older from here on
    const amt = usdcCredited(tx, v.payTo);
    if (amt && paymentMatches(v, amt, ts, tx.sender)) return { digest: tx.digest, amountMicro: amt };
  }
  return null;
}

async function defaultVerifySuiDigest(digest: string, v: SponsorVoucher): Promise<FoundPayment | null> {
  const tx = await rpc<TxBlock & { transaction?: { data?: { sender?: string } } }>('sui_getTransactionBlock', [digest, { showInput: true, showBalanceChanges: true, showEffects: true }]);
  const amt = usdcCredited(tx, v.payTo);
  const ts = tx.timestampMs ? Number(tx.timestampMs) : undefined;
  return amt && paymentMatches(v, amt, ts, tx.sender ?? tx.transaction?.data?.sender) ? { digest: tx.digest, amountMicro: amt } : null;
}

async function defaultSettleBase(env: IkaVoucherEnv, header: string, v: SponsorVoucher): Promise<{ ref: string; paidMicro: number }> {
  const { decodeXPaymentHeader, verifyPayment } = await import('./mint/x402-paywall.js');
  const { settleViaIka } = await import('./mint/ika-settle.js');
  const payload = decodeXPaymentHeader(header);
  const verified = await verifyPayment(payload, BigInt(v.usdcPriceMicro));
  await settleViaIka(env as never, verified, payload.payload.signature as `0x${string}`);
  return { ref: `base:${verified.nonce.toLowerCase()}`, paidMicro: Number(verified.amount_usdc) };
}

// ── Solana Pay voucher payments ───────────────────────────────────────

const solRpcUrl = (env: IkaVoucherEnv) => env.HELIUS_API_KEY ? 'https://mainnet.helius-rpc.com/?api-key=' + encodeURIComponent(env.HELIUS_API_KEY) : DEFAULT_SOL_RPC;

async function solRpc<T>(env: IkaVoucherEnv, method: string, params: unknown[], f: typeof fetch = fetch): Promise<T> {
  const res = await f(solRpcUrl(env), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await res.json()) as { result?: T; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message ?? method + ' failed');
  return j.result as T;
}

export interface SolanaParsedTx {
  blockTime?: number | null;
  meta?: { err?: unknown; preTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }>; postTokenBalances?: Array<{ owner?: string; mint?: string; uiTokenAmount?: { amount?: string } }> } | null;
  transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string }> } };
}

/** USDC (micro) a confirmed Solana tx credited to the treasury, if it carries this voucher's reference key. */
export function solanaUsdcCredited(tx: SolanaParsedTx | null, v: SponsorVoucher, treasury = VOUCHER_PAY_TO_SOLANA): number {
  if (!tx || !tx.meta || tx.meta.err) return 0;
  const keys = (tx.transaction?.message?.accountKeys ?? []).map((k) => typeof k === 'string' ? k : k.pubkey ?? '');
  // A Solana Pay transfer carries the voucher's reference key. A hand-typed cent-priced voucher amount
  // has none, so it only counts when it is exactly the voucher's (unique) price.
  const hasRef = keys.includes(voucherSolanaReference(v.voucherId));
  if (!hasRef && !isCentPriced(v.usdcPriceMicro)) return 0;
  if (tx.blockTime != null && (tx.blockTime * 1000 < v.createdAt - 60_000 || tx.blockTime * 1000 > v.payBy + 60_000)) return 0;
  type TokenRow = { owner?: string; mint?: string; uiTokenAmount?: { amount?: string } };
  const sum = (rows: TokenRow[] | undefined) => {
    let t = 0n;
    for (const r of rows ?? []) {
      if (r.owner === treasury && r.mint === SOL_USDC_MINT) { try { t += BigInt(r.uiTokenAmount?.amount ?? '0'); } catch { /* skip */ } }
    }
    return t;
  };
  const delta = sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
  if (delta <= 0n) return 0;
  if (!hasRef && delta !== BigInt(v.usdcPriceMicro)) return 0;
  return Number(delta);
}

async function defaultVerifySolanaSignature(env: IkaVoucherEnv, signature: string, v: SponsorVoucher): Promise<FoundSolanaPayment | null> {
  const tx = await solRpc<SolanaParsedTx | null>(env, 'getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
  const amt = solanaUsdcCredited(tx, v);
  return amt >= v.usdcPriceMicro ? { signature, amountMicro: amt } : null;
}

async function defaultDetectSolanaPayment(env: IkaVoucherEnv, v: SponsorVoucher): Promise<FoundSolanaPayment | null> {
  const sigs = await solRpc<Array<{ signature: string; err?: unknown }>>(env, 'getSignaturesForAddress', [voucherSolanaReference(v.voucherId), { limit: 10, commitment: 'confirmed' }]);
  for (const s of sigs ?? []) {
    if (s.err) continue;
    const found = await defaultVerifySolanaSignature(env, s.signature, v).catch(() => null);
    if (found) return found;
  }
  if (!isCentPriced(v.usdcPriceMicro)) return null;
  // No reference-tagged transfer: look for a hand-typed transfer of exactly the cent amount into the treasury's USDC account.
  const accounts = await solRpc<{ value?: Array<{ pubkey: string }> }>(env, 'getTokenAccountsByOwner', [VOUCHER_PAY_TO_SOLANA, { mint: SOL_USDC_MINT }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  for (const acct of (accounts.value ?? []).slice(0, 2)) {
    const recent = await solRpc<Array<{ signature: string; err?: unknown; blockTime?: number | null }>>(env, 'getSignaturesForAddress', [acct.pubkey, { limit: 15, commitment: 'confirmed' }]);
    for (const s of recent ?? []) {
      if (s.err) continue;
      if (s.blockTime != null && s.blockTime * 1000 < v.createdAt - 60_000) break; // newest first: older from here on
      const found = await defaultVerifySolanaSignature(env, s.signature, v).catch(() => null);
      if (found) return found;
    }
  }
  return null;
}

export interface ObjectRefLike { objectId: string; version: string; digest: string }

/**
 * The voucher DKG transaction (unbuilt): sponsor is sender + gas owner, fronts
 * the 0.1 SUI fee from gas and a bounded IKA split, and the DWalletCap goes to
 * the recipient. Shape is exactly what evaluateVoucherDkgTx allows.
 */
export async function buildVoucherDkgTransaction(p: {
  sponsor: string;
  recipient: string;
  curve: IkaVoucherCurve;
  dkg: RedeemDkgPayload;
  ikaCoin: ObjectRefLike;
  gasCoins: ObjectRefLike[];
  maxIkaMist: bigint;
  gasBudgetMist?: bigint;
  gasPrice?: bigint;
}) {
  const { Transaction } = await import('@mysten/sui/transactions');
  const { bcs } = await import('@mysten/sui/bcs');
  const bytes = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  const vec = (s: string) => bcs.vector(bcs.u8()).serialize(bytes(s));
  const { dkg } = p;
  const tx = new Transaction();
  tx.setSender(p.sponsor);
  tx.setGasOwner(p.sponsor);
  tx.setGasBudget(p.gasBudgetMist ?? DEFAULT_GAS_BUDGET_MIST);
  if (p.gasPrice !== undefined) tx.setGasPrice(p.gasPrice);
  tx.setGasPayment(p.gasCoins.slice(0, 3));
  const coord = tx.sharedObjectRef({ objectId: IKA_COORDINATOR.objectId, initialSharedVersion: IKA_COORDINATOR.initialSharedVersion, mutable: true });
  const pkg = IKA_COORDINATOR.package;
  const curveNum = IKA_CURVE_NUMBER[p.curve];

  const suiFee = tx.splitCoins(tx.gas, [tx.pure.u64(IKA_DKG_FEE_SUI_MIST)]);
  const ikaFee = tx.splitCoins(tx.objectRef(p.ikaCoin), [tx.pure.u64(p.maxIkaMist)]);
  if (dkg.encryptionKey && dkg.encryptionKeySignature) {
    tx.moveCall({
      target: `${pkg}::coordinator::register_encryption_key`,
      arguments: [coord, tx.pure.u32(curveNum), tx.pure(vec(dkg.encryptionKey)), tx.pure(vec(dkg.encryptionKeySignature)), tx.pure(vec(dkg.signerPublicKey))],
    });
  }
  const [session] = tx.moveCall({ target: `${pkg}::coordinator::register_session_identifier`, arguments: [coord, tx.pure(vec(dkg.sessionIdentifier))] });
  const [none] = tx.moveCall({ target: '0x1::option::none', typeArguments: [`${pkg}::coordinator_inner::SignDuringDKGRequest`] });
  const [cap] = tx.moveCall({
    target: `${pkg}::coordinator::request_dwallet_dkg`,
    arguments: [
      coord,
      tx.pure.id(IKA_COORDINATOR.networkEncryptionKeyId),
      tx.pure.u32(curveNum),
      tx.pure(vec(dkg.userDKGMessage)),
      tx.pure(vec(dkg.encryptedUserShareAndProof)),
      tx.pure.address(dkg.encryptionKeyAddress),
      tx.pure(vec(dkg.userPublicOutput)),
      tx.pure(vec(dkg.signerPublicKey)),
      none,
      session,
      ikaFee,
      suiFee,
    ],
  });
  tx.transferObjects([cap], tx.pure.address(p.recipient));
  tx.transferObjects([suiFee], tx.pure.address(p.sponsor));
  tx.transferObjects([ikaFee], tx.pure.address(p.sponsor));
  return tx;
}

/**
 * Build, police, sign and submit the voucher DKG with ultron as sender + gas
 * owner. The tx is re-decoded by evaluateVoucherDkgTx before signing.
 */
async function defaultExecuteDkg(env: IkaVoucherEnv, v: SponsorVoucher, dkg: RedeemDkgPayload): Promise<{ digest: string }> {
  const { SuiJsonRpcClient } = await import('@mysten/sui/jsonRpc');
  const keypair = await treasurySigner(env);
  const sponsor = keypair.toSuiAddress();
  const maxIka = BigInt(v.maxIkaMist);

  type Coin = { coinObjectId: string; version: string; digest: string; balance: string };
  const [sui, ika] = await Promise.all([
    rpc<{ data: Coin[] }>('suix_getCoins', [sponsor, '0x2::sui::SUI', null, 5]),
    rpc<{ data: Coin[] }>('suix_getCoins', [sponsor, IKA_COIN_TYPE, null, 10]),
  ]);
  const ikaCoin = ika.data.find((c) => BigInt(c.balance) >= maxIka);
  if (!sui.data.length) throw new DkgExecutionError('Treasury has no SUI', false);
  if (!ikaCoin) throw new DkgExecutionError('Treasury has no IKA', false);

  const pkg = IKA_COORDINATOR.package;
  const tx = await buildVoucherDkgTransaction({
    sponsor, recipient: v.recipientAddress, curve: v.curve, dkg, maxIkaMist: maxIka,
    ikaCoin: { objectId: ikaCoin.coinObjectId, version: ikaCoin.version, digest: ikaCoin.digest },
    gasCoins: sui.data.map((c) => ({ objectId: c.coinObjectId, version: c.version, digest: c.digest })),
  });

  const client = new SuiJsonRpcClient({ url: SUI_RPC, network: 'mainnet' });
  let txBytes: Uint8Array;
  try { txBytes = await tx.build({ client: client as never }); } catch (e) { throw new DkgExecutionError(`Build failed: ${String(e)}`, false); }

  const policy = evaluateVoucherDkgTx(txBytes, {
    sponsor, recipient: v.recipientAddress, coordinatorPackage: pkg, coordinatorId: IKA_COORDINATOR.objectId,
    sponsorIkaCoinIds: [ikaCoin.coinObjectId], maxIkaMist: maxIka, maxSuiMist: IKA_DKG_FEE_SUI_MIST,
    maxBudgetMist: DEFAULT_GAS_BUDGET_MIST,
  });
  if (!policy.ok) throw new DkgExecutionError(`Policy refused voucher DKG: ${policy.reason}`, false);

  const { signature } = await keypair.signTransaction(txBytes);
  let b = ''; for (const x of txBytes) b += String.fromCharCode(x);
  const res = await rpc<{ digest?: string; effects?: { status?: { status?: string; error?: string } } }>(
    'sui_executeTransactionBlock', [btoa(b), [signature], { showEffects: true }, 'WaitForLocalExecution'],
  ).catch((e) => { throw new DkgExecutionError(`Submit failed: ${String(e)}`, false); });
  if (!res.digest) throw new DkgExecutionError('DKG tx returned no digest', false);
  if (res.effects?.status?.status !== 'success') throw new DkgExecutionError(`DKG tx failed: ${res.effects?.status?.error ?? 'unknown'}`, true);
  return { digest: res.digest };
}

/** The one place the voucher flow loads ultron's key (DKG submit + treasury self-funding swaps share it). */
async function treasurySigner(env: IkaVoucherEnv) {
  const { ultronKeypair } = await import('./ultron-key.js');
  return ultronKeypair(env as never);
}

type RpcCoin = { coinObjectId: string; version: string; digest: string; balance: string };

async function treasuryCoins(owner: string) {
  const list = (type: string) => rpc<{ data: RpcCoin[] }>('suix_getCoins', [owner, type, null, 50]).then((r) => r.data ?? []);
  const [sui, ika, usdc] = await Promise.all([list('0x2::sui::SUI'), list(IKA_COIN_TYPE), list(SUI_USDC_TYPE)]);
  return { sui, ika, usdc };
}

const sumCoins = (cs: RpcCoin[]) => cs.reduce((t, c) => t + BigInt(c.balance), 0n);
const maxCoin = (cs: RpcCoin[]) => cs.reduce((m, c) => (BigInt(c.balance) > m ? BigInt(c.balance) : m), 0n);
const coinRef = (c: RpcCoin) => ({ objectId: c.coinObjectId, version: c.version, digest: c.digest });

/** Treasury snapshot from its live coin objects plus the Cetus IKA price. */
export function snapshotFromCoins(coins: { sui: RpcCoin[]; ika: RpcCoin[]; usdc: RpcCoin[] }, ikaPriceSui: number | null, suiUsd: number | null): TreasurySnapshot {
  return { suiMist: sumCoins(coins.sui), ikaMist: sumCoins(coins.ika), usdcMicro: sumCoins(coins.usdc), maxIkaCoinMist: maxCoin(coins.ika), ikaPriceSui, suiUsd };
}

/**
 * Default ensureTreasuryFunds: plan from the treasury's live coins; for swap-sui / swap-usdc sign and
 * submit the swap PTB with ultron, then wait until the merged IKA coin is visible before the DKG.
 */
async function defaultEnsureTreasuryFunds(env: IkaVoucherEnv, v: SponsorVoucher): Promise<TreasuryFundingResult> {
  const keypair = await treasurySigner(env);
  const treasury = keypair.toSuiAddress();
  const maxIka = BigInt(v.maxIkaMist);
  const coins = await treasuryCoins(treasury).catch((e) => { throw new DkgExecutionError('Treasury lookup failed: ' + String(e), false); });
  const price = await fetchTreasurySnapshot().then((s) => s.ikaPriceSui).catch(() => null);
  let snap = snapshotFromCoins(coins, price, null);
  let plan: FundingPlan = planTreasuryFunding(snap, maxIka);
  if (plan.mode === 'empty' && snap.usdcMicro > 0n) {
    snap = { ...snap, suiUsd: await fetchSuiUsd() };
    plan = planTreasuryFunding(snap, maxIka);
  }
  if (plan.mode === 'direct') return { mode: 'direct' };
  if (plan.mode === 'empty') throw new TreasuryEmptyError(TREASURY_EMPTY_ERROR);

  const tx = await buildTreasurySwapTransaction({
    treasury, plan, maxIkaMist: maxIka,
    gasCoins: coins.sui.map(coinRef), ikaCoins: coins.ika.map(coinRef), usdcCoins: coins.usdc.map(coinRef),
  });
  const { SuiJsonRpcClient } = await import('@mysten/sui/jsonRpc');
  const client = new SuiJsonRpcClient({ url: SUI_RPC, network: 'mainnet' });
  let txBytes: Uint8Array;
  try { txBytes = await tx.build({ client: client as never }); } catch (e) { throw new DkgExecutionError('Treasury swap build failed: ' + String(e), false); }
  const { signature } = await keypair.signTransaction(txBytes);
  let b = ''; for (const x of txBytes) b += String.fromCharCode(x);
  const res = await rpc<{ digest?: string; effects?: { status?: { status?: string; error?: string } } }>(
    'sui_executeTransactionBlock', [btoa(b), [signature], { showEffects: true }, 'WaitForLocalExecution'],
  ).catch((e) => { throw new DkgExecutionError('Treasury swap submit failed: ' + String(e), false); });
  if (!res.digest) throw new DkgExecutionError('Treasury swap returned no digest', false);
  if (res.effects?.status?.status !== 'success') throw new DkgExecutionError('Treasury ' + plan.mode + ' swap failed: ' + (res.effects?.status?.error ?? 'unknown'), true);

  // Wait for the swapped IKA (and SUI) to be visible to coin listing before the DKG picks its inputs.
  for (let i = 0; i < 10; i++) {
    const seen = await treasuryCoins(treasury).catch(() => null);
    if (seen && maxCoin(seen.ika) >= maxIka && sumCoins(seen.sui) >= DKG_SUI_NEED_MIST) return { mode: plan.mode, swapDigest: res.digest };
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new DkgExecutionError('Treasury swap ' + res.digest + ' landed but the IKA coin is not visible yet; retry the redeem', true);
}

/** VoucherBackend over the SponsorQuota Durable Object ('ika-vouchers' instance). */
export function durableVoucherBackend(env: IkaVoucherEnv): VoucherBackend {
  const ns = env.SPONSOR_QUOTA;
  if (!ns) throw new Error('Voucher store unavailable');
  const stub = ns.get(ns.idFromName('ika-vouchers')) as unknown as {
    ikaVoucherCreate(v: NewVoucher): Promise<StoreResult>;
    ikaVoucherGet(id: string): Promise<SponsorVoucher | null>;
    ikaVoucherFund(id: string, p: { rail: PaymentRail; ref: string; paidMicro: number }): Promise<StoreResult>;
    ikaVoucherBeginRedeem(id: string, a: { recipient: string; curve: IkaVoucherCurve }, caps: Record<keyof VoucherCaps, string>): Promise<StoreResult>;
    ikaVoucherFinishRedeem(id: string, digest: string): Promise<StoreResult>;
    ikaVoucherAbortRedeem(id: string, refund: boolean): Promise<StoreResult>;
  };
  return {
    create: (v) => stub.ikaVoucherCreate(v),
    get: (id) => stub.ikaVoucherGet(id),
    fund: (id, p) => stub.ikaVoucherFund(id, p),
    beginRedeem: (id, a, caps) => stub.ikaVoucherBeginRedeem(id, a, caps),
    finishRedeem: (id, d) => stub.ikaVoucherFinishRedeem(id, d),
    abortRedeem: (id, r) => stub.ikaVoucherAbortRedeem(id, r),
  };
}

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const STATUS_FOR: Record<string, 400 | 403 | 404 | 409 | 410 | 402 | 429> = {
  not_found: 404, expired: 410, bad_state: 409, wrong_recipient: 403, wrong_curve: 400, underpaid: 402, payment_reused: 409, budget: 429, duplicate: 409,
};

// ── Routes ────────────────────────────────────────────────────────────

export function createIkaVoucherApp(deps: IkaVoucherDeps = {}) {
  const now = deps.now ?? Date.now;
  const backendOf = deps.backend ?? durableVoucherBackend;
  const verify = deps.verifyPersonalMessage ?? defaultVerify;
  const detect = deps.detectSuiPayment ?? defaultDetectSuiPayment;
  const verifyDigest = deps.verifySuiDigest ?? defaultVerifySuiDigest;
  const settleBase = deps.settleBasePayment ?? defaultSettleBase;
  const executeDkg = deps.executeDkg ?? defaultExecuteDkg;
  const detectSolana = deps.detectSolanaPayment ?? defaultDetectSolanaPayment;
  const verifySolana = deps.verifySolanaSignature ?? defaultVerifySolanaSignature;
  const ensureTreasury = deps.ensureTreasuryFunds ?? defaultEnsureTreasuryFunds;
  const liveChecker = createTreasuryReadinessChecker({ now });
  const checkTreasury = deps.checkTreasury ?? ((_env: IkaVoucherEnv, maxIka: bigint) => liveChecker(maxIka));
  const maxIkaOf = (env: IkaVoucherEnv) => big(env.IKA_VOUCHER_MAX_IKA_MIST, DEFAULT_MAX_IKA_MIST);
  const chainParam = (v: unknown): VoucherSourceChain | null => v === undefined || v === null || v === '' ? 'sui' : isCctpChain(v) ? v : null;
  const randomId = deps.randomId ?? (() => `iv_${randomHex(16)}`);

  const app = new Hono<{ Bindings: IkaVoucherEnv }>();
  const originOf = (url: string) => new URL(url).origin;

  const limited = async (env: IkaVoucherEnv, key: string) => !!env.SPONSOR_RATE_LIMITER && !(await env.SPONSOR_RATE_LIMITER.limit({ key })).success;

  /** Read-only price quote for all four source chains. Creates nothing and touches no Durable Object. */
  app.get('/quote', async (c) => {
    const raw = c.req.query('curve');
    const curve = raw === undefined || raw === '' ? 'secp256k1' : normalizeCurve(raw, null);
    if (!curve) return c.json({ ok: false, error: "curve must be 'secp256k1' or 'ed25519'" }, 400);
    const treasury = await checkTreasury(c.env, maxIkaOf(c.env));
    c.header('cache-control', 'no-store');
    return c.json({ ...ikaQuote(c.env, curve, now()), treasury });
  });

  app.post('/voucher', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const recipient = normalizeSuiAddr(body.recipient);
    if (!recipient) return c.json({ ok: false, error: 'recipient must be a Sui address (0x + 64 hex)' }, 400);
    const curve = normalizeCurve(body.curve);
    if (!curve) return c.json({ ok: false, error: "curve must be 'secp256k1' or 'ed25519'" }, 400);
    const chainGiven = body.sourceChain !== undefined && body.sourceChain !== null && body.sourceChain !== '';
    let chain = chainParam(body.sourceChain);
    if (!chain) return c.json({ ok: false, error: "sourceChain must be 'sui', 'base', 'ethereum' or 'solana'" }, 400);
    const sponsor = body.sponsor === undefined || body.sponsor === null || body.sponsor === '' ? null : normalizeSuiAddr(body.sponsor);
    if (sponsor === null && body.sponsor) return c.json({ ok: false, error: 'sponsor must be a Sui address' }, 400);
    const expRaw = body.expiresInSec === undefined ? DEFAULT_EXPIRY_S : Number(body.expiresInSec);
    if (!Number.isFinite(expRaw)) return c.json({ ok: false, error: 'expiresInSec must be a number' }, 400);
    const expiresInSec = Math.min(MAX_EXPIRY_S, Math.max(MIN_EXPIRY_S, Math.round(expRaw)));
    const origin = originOf(c.req.url);
    let backend: VoucherBackend;
    try { backend = backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }

    const operator = isOperatorRequest(c.req.header('x-passki-operator'), c.env.PASSKI_OPERATOR_TOKEN);
    const payHeader = c.req.header('x-payment') ?? c.req.header('payment-signature');

    // Retry of an existing intent with an x402 Base payment attached.
    let voucher: SponsorVoucher | null = null;
    if (isIkaVoucherId(body.voucherId)) {
      voucher = await backend.get(body.voucherId);
      if (!voucher) return c.json({ ok: false, error: 'Voucher not found' }, 404);
      if (voucher.recipientAddress !== recipient) return c.json({ ok: false, error: 'recipient does not match the voucher' }, 400);
      if (!chainGiven) chain = voucher.sourceChain ?? 'sui';
    } else {
      const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
      if (!operator && await limited(c.env, `ika-voucher:${ip}`)) return c.json({ ok: false, error: 'Too many voucher requests — try again in a minute' }, 429);
      // Never sell a voucher the treasury cannot redeem right now.
      const treasury = await checkTreasury(c.env, maxIkaOf(c.env));
      if (!treasury.ready) return c.json({ ok: false, error: TREASURY_EMPTY_ERROR, treasury }, 503);
      const t = now();
      let created: StoreResult | null = null;
      for (let attempt = 0; attempt < MAX_PRICE_BUMPS; attempt++) {
        created = await backend.create({
          voucherId: randomId(),
          sponsorAddress: sponsor,
          recipientAddress: recipient,
          curve,
          usdcPriceMicro: voucherPrice(c.env, attempt),
          payTo: VOUCHER_PAY_TO,
          maxIkaMist: maxIkaOf(c.env).toString(),
          maxSuiMist: DEFAULT_MAX_SUI_MIST.toString(),
          sourceChain: chain,
          createdAt: t,
          payBy: t + Math.min(PAY_WINDOW_MS, expiresInSec * 1000),
          expiresAt: t + expiresInSec * 1000,
        });
        if (created.ok || created.code !== 'duplicate') break;
      }
      if (!created || !created.ok) return c.json({ ok: false, error: created?.error ?? 'Could not create voucher' }, 503);
      voucher = created.voucher;
    }

    if (operator && voucher.status === 'pending') {
      const funded = await backend.fund(voucher.voucherId, { rail: 'operator', ref: `operator:${voucher.voucherId}`, paidMicro: 0 });
      if (!funded.ok) return c.json({ ok: false, error: funded.error }, STATUS_FOR[funded.code] ?? 400);
      return c.json({ ok: true, ...publicVoucher(funded.voucher, origin, chain), voucher: publicVoucher(funded.voucher, origin, chain) }, 201);
    }

    if (payHeader && voucher.status === 'pending') {
      let settled: { ref: string; paidMicro: number };
      try { settled = await settleBase(c.env, payHeader, voucher); } catch (e) {
        return c.json({ ok: false, error: `Payment rejected: ${e instanceof Error ? e.message : String(e)}`, ...paymentRequirements(voucher, origin) }, 402);
      }
      const funded = await backend.fund(voucher.voucherId, { rail: 'base', ref: settled.ref, paidMicro: settled.paidMicro });
      if (!funded.ok) return c.json({ ok: false, error: funded.error }, STATUS_FOR[funded.code] ?? 400);
      return c.json({ ok: true, ...publicVoucher(funded.voucher, origin, chain), voucher: publicVoucher(funded.voucher, origin, chain) }, 201);
    }

    if (voucher.status !== 'pending') return c.json({ ok: true, ...publicVoucher(voucher, origin, chain), voucher: publicVoucher(voucher, origin, chain) });

    const reqs = paymentRequirements(voucher, origin);
    c.header('PAYMENT-REQUIRED', b64(JSON.stringify(reqs)));
    return c.json({ ok: true, ...publicVoucher(voucher, origin, chain), voucher: publicVoucher(voucher, origin, chain), ...reqs }, 402);
  });

  app.get('/voucher/:id', async (c) => {
    const id = c.req.param('id');
    if (!isIkaVoucherId(id)) return c.json({ ok: false, error: 'Invalid voucher id' }, 400);
    let backend: VoucherBackend;
    try { backend = backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
    const queryChain = c.req.query('chain') ? chainParam(c.req.query('chain')) : null;
    let v = await backend.get(id);
    if (!v) return c.json({ ok: false, error: 'Voucher not found' }, 404);
    // ?chain= overrides the instructions shown; otherwise the voucher's own source chain.
    const chain: VoucherSourceChain = queryChain ?? v.sourceChain ?? 'sui';
    if (v.status === 'pending') {
      const found = await detect(v).catch(() => null);
      if (found) {
        const funded = await backend.fund(id, { rail: 'sui', ref: `sui:${found.digest}`, paidMicro: found.amountMicro });
        if (funded.ok) v = funded.voucher;
      }
    }
    // Solana vouchers are checked even on a plain GET (no ?chain=solana needed).
    if (v.status === 'pending' && (queryChain === 'solana' || v.sourceChain === 'solana')) {
      const found = await detectSolana(c.env, v).catch(() => null);
      if (found) {
        const funded = await backend.fund(id, { rail: 'solana', ref: 'solana:' + found.signature, paidMicro: found.amountMicro });
        if (funded.ok) v = funded.voucher;
      }
    }
    return c.json({ ok: true, ...publicVoucher(v, originOf(c.req.url), chain) });
  });

  app.post('/voucher/:id/pay', async (c) => {
    const id = c.req.param('id');
    if (!isIkaVoucherId(id)) return c.json({ ok: false, error: 'Invalid voucher id' }, 400);
    const payBody = await c.req.json<{ digest?: unknown; chain?: unknown; signature?: unknown }>().catch(() => ({} as { digest?: unknown; chain?: unknown; signature?: unknown }));
    const { digest } = payBody;
    if (payBody.chain === 'solana') {
      const sig = payBody.signature;
      if (typeof sig !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return c.json({ ok: false, error: 'signature must be a Solana transaction signature' }, 400);
      let sb: VoucherBackend;
      try { sb = backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
      const sv = await sb.get(id);
      if (!sv) return c.json({ ok: false, error: 'Voucher not found' }, 404);
      if (sv.status !== 'pending') return c.json({ ok: sv.status === 'funded' || sv.status === 'redeemed', ...publicVoucher(sv, originOf(c.req.url), 'solana') }, sv.status === 'expired' ? 410 : 200);
      const found = await verifySolana(c.env, sig, sv).catch(() => null);
      if (!found) return c.json({ ok: false, error: "That Solana transaction did not send this voucher's USDC (with its reference) to the treasury" }, 402);
      const funded = await sb.fund(id, { rail: 'solana', ref: 'solana:' + found.signature, paidMicro: found.amountMicro });
      if (!funded.ok) return c.json({ ok: false, error: funded.error }, STATUS_FOR[funded.code] ?? 400);
      return c.json({ ok: true, ...publicVoucher(funded.voucher, originOf(c.req.url), 'solana') });
    }
    if (typeof digest !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(digest)) return c.json({ ok: false, error: 'digest must be a Sui transaction digest' }, 400);
    let backend: VoucherBackend;
    try { backend = backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
    const v = await backend.get(id);
    if (!v) return c.json({ ok: false, error: 'Voucher not found' }, 404);
    if (v.status !== 'pending') return c.json({ ok: v.status === 'funded' || v.status === 'redeemed', ...publicVoucher(v, originOf(c.req.url)) }, v.status === 'expired' ? 410 : 200);
    const found = await verifyDigest(digest, v).catch(() => null);
    if (!found) return c.json({ ok: false, error: 'That transaction did not send this voucher\'s USDC amount to the treasury' }, 402);
    const funded = await backend.fund(id, { rail: 'sui', ref: `sui:${found.digest}`, paidMicro: found.amountMicro });
    if (!funded.ok) return c.json({ ok: false, error: funded.error }, STATUS_FOR[funded.code] ?? 400);
    return c.json({ ok: true, ...publicVoucher(funded.voucher, originOf(c.req.url)) });
  });

  app.post('/redeem', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const voucherId = body.voucherId;
    if (!isIkaVoucherId(voucherId)) return c.json({ ok: false, error: 'voucherId required' }, 400);
    const recipient = normalizeSuiAddr(body.recipient);
    if (!recipient) return c.json({ ok: false, error: 'recipient must be a Sui address' }, 400);
    const curve = normalizeCurve(body.curve, null);
    if (!curve) return c.json({ ok: false, error: "curve must be 'secp256k1' or 'ed25519'" }, 400);
    const t = now();
    if (!isFreshTimestamp(body.timestamp, t)) return c.json({ ok: false, error: 'timestamp missing or outside the 5-minute window' }, 401);
    if (typeof body.signature !== 'string' || !body.signature) return c.json({ ok: false, error: 'signature required' }, 401);
    const message = buildIkaRedeemMessage({ voucherId, recipient, curve, timestamp: body.timestamp });
    if (!(await verify(message, body.signature, recipient).catch(() => false))) {
      return c.json({ ok: false, error: 'Signature is not valid for the recipient' }, 401);
    }
    const parsed = parseRedeemDkg(body.dkg);
    if (!parsed.ok) return c.json({ ok: false, error: parsed.error }, 400);
    if (parsed.dkg.encryptionKeyAddress === VOUCHER_PAY_TO) return c.json({ ok: false, error: 'Share must be encrypted to the recipient' }, 400);

    let backend: VoucherBackend;
    try { backend = backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
    const claimed = await backend.beginRedeem(voucherId, { recipient, curve }, voucherCaps(c.env));
    if (!claimed.ok) return c.json({ ok: false, error: claimed.error, code: claimed.code }, STATUS_FOR[claimed.code] ?? 400);

    try {
      // Self-funding: top the treasury up (SUI -> IKA, or USDC -> SUI -> IKA) before the DKG if needed.
      const funding = await ensureTreasury(c.env, claimed.voucher);
      const { digest } = await executeDkg(c.env, claimed.voucher, parsed.dkg);
      const done = await backend.finishRedeem(voucherId, digest);
      return c.json({
        ok: true, digest, voucher: publicVoucher(done.ok ? done.voucher : claimed.voucher, originOf(c.req.url)),
        treasuryFunding: { mode: funding.mode, ...(funding.swapDigest ? { swapDigest: funding.swapDigest } : {}) },
      });
    } catch (e) {
      const onChain = e instanceof DkgExecutionError && e.onChain;
      // Off-chain failure: nothing spent, refund today's budget. On-chain failure: gas was spent, keep it counted.
      await backend.abortRedeem(voucherId, !onChain).catch(() => {});
      if (e instanceof TreasuryEmptyError) return c.json({ ok: false, error: e.message, code: 'treasury_empty' }, 503);
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
    }
  });

  return app;
}

export { publicVoucher as _publicVoucherForTesting };
