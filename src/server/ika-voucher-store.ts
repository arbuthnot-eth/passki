/**
 * SponsorVoucher storage: single-use, USDC-paid vouchers that let Passki's
 * treasury (ultron) front the SUI gas, the 0.1 SUI DKG fee and the IKA fee
 * for one recipient-owned dWallet.
 *
 * Lives in the existing SponsorQuota Durable Object (already a SQLite class,
 * so CREATE TABLE IF NOT EXISTS — no migration). One DO instance holds every
 * voucher and processes calls one at a time, so fund / redeem transitions
 * are atomic and a voucher can never be funded or redeemed twice.
 *
 *   pending ──(USDC verified | operator)──▶ funded ──beginRedeem──▶ redeeming ──▶ redeemed
 *                                              ▲                         │
 *                                              └──────abortRedeem────────┘
 */

import type { IkaVoucherCurve } from '../ika-voucher-message.js';

export interface SqlCursorLike { toArray(): Record<string, unknown>[] }
export interface SqlStorageLike { exec(query: string, ...bindings: unknown[]): SqlCursorLike }

export type PaymentRail = 'sui' | 'base' | 'operator' | 'cctp' | 'solana';
/** Chain the payer was told to pay on (persisted so a plain GET /voucher/:id keeps detecting it). */
export type VoucherSourceChain = 'sui' | 'base' | 'ethereum' | 'solana';
const SOURCE_CHAINS: readonly VoucherSourceChain[] = ['sui', 'base', 'ethereum', 'solana'];
export type VoucherStatus = 'pending' | 'funded' | 'redeeming' | 'redeemed' | 'expired';

export interface SponsorVoucher {
  voucherId: string;
  sponsorAddress: string | null;
  recipientAddress: string;
  curve: IkaVoucherCurve;
  /** Exact USDC (micro) the payer must send; its last 5 digits identify this voucher. */
  usdcPriceMicro: number;
  usdcPaidMicro: number;
  paymentRail: PaymentRail | null;
  paymentRef: string | null;
  payTo: string;
  maxIkaMist: string;
  maxSuiMist: string;
  createdAt: number;
  /** Payment must land before this (pending vouchers only). */
  payBy: number;
  expiresAt: number;
  fundedAt: number | null;
  redeemedAt: number | null;
  redeemDigest: string | null;
  status: VoucherStatus;
  /** Source chain chosen at creation (default 'sui'). */
  sourceChain?: VoucherSourceChain;
}

export type NewVoucher = Omit<SponsorVoucher, 'usdcPaidMicro' | 'paymentRail' | 'paymentRef' | 'fundedAt' | 'redeemedAt' | 'redeemDigest' | 'status'>;

export interface VoucherCaps {
  suiTotal: bigint; suiPerSponsor: bigint; suiPerRecipient: bigint;
  ikaTotal: bigint; ikaPerSponsor: bigint; ikaPerRecipient: bigint;
}

export type StoreResult =
  | { ok: true; voucher: SponsorVoucher }
  | { ok: false; code: 'not_found' | 'expired' | 'bad_state' | 'wrong_recipient' | 'wrong_curve' | 'underpaid' | 'payment_reused' | 'budget' | 'duplicate'; error: string };

/** 1 cent in micro-USDC. Voucher prices are whole cents (1.60, 1.61, ...). */
export const VOUCHER_CENT_MICRO = 10_000;

/** Round a micro-USDC amount UP to the nearest cent: 1_597_448 → 1_600_000. */
export function roundUpToCentMicro(micro: number): number {
  if (!Number.isFinite(micro) || micro <= 0) return 0;
  return Math.ceil(micro / VOUCHER_CENT_MICRO) * VOUCHER_CENT_MICRO;
}

/** True for cent-priced vouchers; vouchers issued before cent pricing carry a 9xxxx identifying tail instead. */
export const isCentPriced = (priceMicro: number) => priceMicro % VOUCHER_CENT_MICRO === 0;

/** Legacy (pre-cent) payment tails are 9xxxx: chain tag 9 is unused by the Aggron sub-cent intent scheme. */
export const VOUCHER_TAIL_MOD = 100_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

export class IkaVoucherStore {
  private ready = false;
  constructor(private readonly sql: SqlStorageLike) {}

  private init() {
    if (this.ready) return;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS ika_vouchers (
      voucher_id TEXT PRIMARY KEY,
      sponsor_address TEXT,
      recipient_address TEXT NOT NULL,
      curve TEXT NOT NULL,
      usdc_price_micro INTEGER NOT NULL,
      usdc_paid_micro INTEGER NOT NULL DEFAULT 0,
      payment_rail TEXT,
      payment_ref TEXT,
      pay_to TEXT NOT NULL,
      max_ika_mist TEXT NOT NULL,
      max_sui_mist TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      pay_by INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      funded_at INTEGER,
      redeemed_at INTEGER,
      redeem_digest TEXT,
      status TEXT NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS ika_vouchers_pending ON ika_vouchers (status, usdc_price_micro)');
    // Additive column on the existing table (no DO migration). Throws "duplicate column" once it exists.
    try { this.sql.exec("ALTER TABLE ika_vouchers ADD COLUMN source_chain TEXT NOT NULL DEFAULT 'sui'"); } catch { /* already added */ }
    this.sql.exec('CREATE TABLE IF NOT EXISTS ika_voucher_payments (payment_ref TEXT PRIMARY KEY, voucher_id TEXT NOT NULL, created_at INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS ika_voucher_budget (day TEXT NOT NULL, key TEXT NOT NULL, sui_mist TEXT NOT NULL, ika_mist TEXT NOT NULL, PRIMARY KEY (day, key))');
    this.ready = true;
  }

  private row(id: string): SponsorVoucher | null {
    this.init();
    const r = this.sql.exec('SELECT * FROM ika_vouchers WHERE voucher_id = ?', id).toArray()[0];
    if (!r) return null;
    return {
      voucherId: String(r.voucher_id),
      sponsorAddress: (r.sponsor_address as string | null) ?? null,
      recipientAddress: String(r.recipient_address),
      curve: r.curve as IkaVoucherCurve,
      usdcPriceMicro: Number(r.usdc_price_micro),
      usdcPaidMicro: Number(r.usdc_paid_micro),
      paymentRail: (r.payment_rail as PaymentRail | null) ?? null,
      paymentRef: (r.payment_ref as string | null) ?? null,
      payTo: String(r.pay_to),
      maxIkaMist: String(r.max_ika_mist),
      maxSuiMist: String(r.max_sui_mist),
      createdAt: Number(r.created_at),
      payBy: Number(r.pay_by),
      expiresAt: Number(r.expires_at),
      fundedAt: r.funded_at == null ? null : Number(r.funded_at),
      redeemedAt: r.redeemed_at == null ? null : Number(r.redeemed_at),
      redeemDigest: (r.redeem_digest as string | null) ?? null,
      status: r.status as VoucherStatus,
      sourceChain: SOURCE_CHAINS.includes(r.source_chain as VoucherSourceChain) ? (r.source_chain as VoucherSourceChain) : 'sui',
    };
  }

  /** Voucher with its effective status (pending/funded past their deadline read as expired). */
  get(id: string, now: number): SponsorVoucher | null {
    const v = this.row(id);
    if (!v) return null;
    if (v.status === 'pending' && now > v.payBy) return { ...v, status: 'expired' };
    if (v.status === 'funded' && now > v.expiresAt) return { ...v, status: 'expired' };
    return v;
  }

  /** True if an unexpired pending voucher already owns this payment amount (exact cent amount, or legacy 9xxxx tail). */
  tailInUse(priceMicro: number, now: number): boolean {
    this.init();
    const cent = isCentPriced(priceMicro);
    const tail = priceMicro % VOUCHER_TAIL_MOD;
    const rows = this.sql.exec("SELECT usdc_price_micro FROM ika_vouchers WHERE status = 'pending' AND pay_by >= ?", now).toArray();
    return rows.some((r) => {
      const p = Number(r.usdc_price_micro);
      return cent ? p === priceMicro : !isCentPriced(p) && p % VOUCHER_TAIL_MOD === tail;
    });
  }

  create(v: NewVoucher, now: number): StoreResult {
    this.init();
    if (this.row(v.voucherId)) return { ok: false, code: 'duplicate', error: 'Voucher id already exists' };
    if (this.tailInUse(v.usdcPriceMicro, now)) return { ok: false, code: 'duplicate', error: 'Payment amount collides with another pending voucher' };
    this.sql.exec(
      `INSERT INTO ika_vouchers (voucher_id, sponsor_address, recipient_address, curve, usdc_price_micro, pay_to, max_ika_mist, max_sui_mist, created_at, pay_by, expires_at, status, source_chain)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      v.voucherId, v.sponsorAddress, v.recipientAddress, v.curve, v.usdcPriceMicro, v.payTo,
      v.maxIkaMist, v.maxSuiMist, v.createdAt, v.payBy, v.expiresAt,
      v.sourceChain && SOURCE_CHAINS.includes(v.sourceChain) ? v.sourceChain : 'sui',
    );
    return { ok: true, voucher: this.row(v.voucherId)! };
  }

  /**
   * Mark a pending voucher funded. Payment refs (Sui digest, Base nonce,
   * operator id) are globally single-use. Payments must cover the price (>=);
   * legacy Sui vouchers also match their 5-digit tail (the route attributes cent-priced ones).
   */
  fund(id: string, p: { rail: PaymentRail; ref: string; paidMicro: number }, now: number): StoreResult {
    const v = this.get(id, now);
    if (!v) return { ok: false, code: 'not_found', error: 'Voucher not found' };
    if (v.status === 'funded' && v.paymentRef === p.ref) return { ok: true, voucher: v };
    if (v.status === 'expired') return { ok: false, code: 'expired', error: 'Voucher payment window has expired' };
    if (v.status !== 'pending') return { ok: false, code: 'bad_state', error: `Voucher is ${v.status}` };
    if (p.rail !== 'operator') {
      if (!Number.isSafeInteger(p.paidMicro) || p.paidMicro < v.usdcPriceMicro) return { ok: false, code: 'underpaid', error: 'Payment does not cover the voucher price' };
      if (p.rail === 'sui' && !isCentPriced(v.usdcPriceMicro) && p.paidMicro % VOUCHER_TAIL_MOD !== v.usdcPriceMicro % VOUCHER_TAIL_MOD) return { ok: false, code: 'underpaid', error: 'Payment amount does not match this voucher' };
    }
    if (this.sql.exec('SELECT 1 FROM ika_voucher_payments WHERE payment_ref = ?', p.ref).toArray().length) {
      return { ok: false, code: 'payment_reused', error: 'Payment already used for another voucher' };
    }
    this.sql.exec('INSERT INTO ika_voucher_payments (payment_ref, voucher_id, created_at) VALUES (?, ?, ?)', p.ref, id, now);
    this.sql.exec(
      "UPDATE ika_vouchers SET status = 'funded', payment_rail = ?, payment_ref = ?, usdc_paid_micro = ?, funded_at = ? WHERE voucher_id = ? AND status = 'pending'",
      p.rail, p.ref, p.paidMicro, now, id,
    );
    return { ok: true, voucher: this.row(id)! };
  }

  private budgetKeys(v: SponsorVoucher): Array<{ key: string; sui: bigint; ika: bigint; kind: 'total' | 'sponsor' | 'recipient' }> {
    return [
      { key: 'global', sui: 0n, ika: 0n, kind: 'total' },
      ...(v.paymentRail === 'operator' ? [] : [{ key: `sponsor:${v.sponsorAddress ?? v.paymentRef ?? v.recipientAddress}`, sui: 0n, ika: 0n, kind: 'sponsor' as const }]),
      { key: `recipient:${v.recipientAddress}`, sui: 0n, ika: 0n, kind: 'recipient' },
    ];
  }

  private spent(day: string, key: string): { sui: bigint; ika: bigint } {
    const r = this.sql.exec('SELECT sui_mist, ika_mist FROM ika_voucher_budget WHERE day = ? AND key = ?', day, key).toArray()[0];
    return r ? { sui: BigInt(String(r.sui_mist)), ika: BigInt(String(r.ika_mist)) } : { sui: 0n, ika: 0n };
  }

  private addSpent(day: string, key: string, sui: bigint, ika: bigint) {
    const cur = this.spent(day, key);
    const ns = cur.sui + sui, ni = cur.ika + ika;
    this.sql.exec(
      'INSERT OR REPLACE INTO ika_voucher_budget (day, key, sui_mist, ika_mist) VALUES (?, ?, ?, ?)',
      day, key, (ns < 0n ? 0n : ns).toString(), (ni < 0n ? 0n : ni).toString(),
    );
  }

  /** Atomically claim a funded voucher for redemption and reserve its SUI + IKA against the daily caps. */
  beginRedeem(id: string, a: { recipient: string; curve: IkaVoucherCurve }, caps: VoucherCaps, now: number): StoreResult {
    const v = this.get(id, now);
    if (!v) return { ok: false, code: 'not_found', error: 'Voucher not found' };
    if (v.status === 'expired') return { ok: false, code: 'expired', error: 'Voucher has expired' };
    if (v.status !== 'funded') return { ok: false, code: 'bad_state', error: v.status === 'pending' ? 'Voucher is not paid yet' : `Voucher already ${v.status}` };
    if (v.recipientAddress !== a.recipient.toLowerCase()) return { ok: false, code: 'wrong_recipient', error: 'Signer is not the voucher recipient' };
    if (v.curve !== a.curve) return { ok: false, code: 'wrong_curve', error: 'Curve does not match the voucher' };

    const day = utcDay(now);
    const sui = BigInt(v.maxSuiMist), ika = BigInt(v.maxIkaMist);
    const capOf = (kind: 'total' | 'sponsor' | 'recipient') => kind === 'total'
      ? { sui: caps.suiTotal, ika: caps.ikaTotal }
      : kind === 'sponsor' ? { sui: caps.suiPerSponsor, ika: caps.ikaPerSponsor } : { sui: caps.suiPerRecipient, ika: caps.ikaPerRecipient };
    const keys = this.budgetKeys(v);
    for (const k of keys) {
      const s = this.spent(day, k.key), cap = capOf(k.kind);
      if (s.sui + sui > cap.sui || s.ika + ika > cap.ika) {
        return { ok: false, code: 'budget', error: `Daily sponsored dWallet budget reached (${k.kind}) — try again tomorrow` };
      }
    }
    for (const k of keys) this.addSpent(day, k.key, sui, ika);
    this.sql.exec("UPDATE ika_vouchers SET status = 'redeeming', redeemed_at = ? WHERE voucher_id = ? AND status = 'funded'", now, id);
    return { ok: true, voucher: this.row(id)! };
  }

  finishRedeem(id: string, digest: string): StoreResult {
    const v = this.row(id);
    if (!v) return { ok: false, code: 'not_found', error: 'Voucher not found' };
    if (v.status !== 'redeeming') return { ok: false, code: 'bad_state', error: `Voucher is ${v.status}` };
    this.sql.exec("UPDATE ika_vouchers SET status = 'redeemed', redeem_digest = ? WHERE voucher_id = ?", digest, id);
    return { ok: true, voucher: this.row(id)! };
  }

  /**
   * Return a redeeming voucher to funded so the recipient can retry. `refund`
   * gives back today's budget reservation (only when nothing reached the chain).
   */
  abortRedeem(id: string, now: number, refund = true): StoreResult {
    const v = this.row(id);
    if (!v) return { ok: false, code: 'not_found', error: 'Voucher not found' };
    if (v.status !== 'redeeming') return { ok: false, code: 'bad_state', error: `Voucher is ${v.status}` };
    if (refund && v.redeemedAt != null && utcDay(v.redeemedAt) === utcDay(now)) {
      for (const k of this.budgetKeys(v)) this.addSpent(utcDay(now), k.key, -BigInt(v.maxSuiMist), -BigInt(v.maxIkaMist));
    }
    this.sql.exec("UPDATE ika_vouchers SET status = 'funded', redeemed_at = NULL WHERE voucher_id = ?", id);
    return { ok: true, voucher: this.row(id)! };
  }
}

export const VOUCHER_DAY_MS = DAY_MS;
