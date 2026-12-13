/**
 * Canonical messages for sponsored IKA dWallets (USDC-paid vouchers).
 *
 * Shared by the server (verification), the browser client and the
 * passki-agent SDK (signing), so all three always agree byte-for-byte.
 */

export type IkaVoucherCurve = 'secp256k1' | 'ed25519';
export const IKA_VOUCHER_CURVES: readonly IkaVoucherCurve[] = ['secp256k1', 'ed25519'];

/** Signed messages older/newer than this are refused. */
export const IKA_SIG_MAX_AGE_MS = 5 * 60 * 1000;

const SUI_ADDR = /^0x[0-9a-f]{64}$/;

export function normalizeSuiAddr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  return SUI_ADDR.test(a) ? a : null;
}

export function normalizeCurve(raw: unknown, fallback: IkaVoucherCurve | null = 'secp256k1'): IkaVoucherCurve | null {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toLowerCase();
  return (IKA_VOUCHER_CURVES as readonly string[]).includes(c) ? (c as IkaVoucherCurve) : null;
}

/** IKA's numeric curve ids (Curve.SECP256K1 = 0, Curve.ED25519 = 2). */
export const IKA_CURVE_NUMBER: Record<IkaVoucherCurve, number> = { secp256k1: 0, ed25519: 2 };

export function isIkaVoucherId(id: unknown): id is string {
  return typeof id === 'string' && /^iv_[0-9a-f]{32}$/.test(id);
}

/** What the recipient signs to redeem a voucher (proves consent + address ownership). */
export function buildIkaRedeemMessage(p: { voucherId: string; recipient: string; curve: IkaVoucherCurve; timestamp: number }): string {
  return [
    'Passki Sponsored dWallet Redeem',
    `Voucher: ${p.voucherId}`,
    `Recipient: ${p.recipient.toLowerCase()}`,
    `Curve: ${p.curve}`,
    `Timestamp: ${p.timestamp}`,
  ].join('\n');
}

/** What a WaaP user signs for /api/ika/create (ultron-submitted DKG). */
export function buildIkaCreateMessage(p: { address: string; curve: number; dkgHash: string; timestamp: number }): string {
  return [
    'Passki IKA dWallet Create',
    `Address: ${p.address.toLowerCase()}`,
    `Curve: ${p.curve}`,
    `DKG: ${p.dkgHash}`,
    `Timestamp: ${p.timestamp}`,
  ].join('\n');
}

/** sha256 hex of the DKG user public output — binds a create signature to one DKG. */
export async function ikaDkgHash(userPublicOutput: Uint8Array | number[]): Promise<string> {
  const bytes = userPublicOutput instanceof Uint8Array ? userPublicOutput : Uint8Array.from(userPublicOutput);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function isFreshTimestamp(ts: unknown, now: number, maxAgeMs = IKA_SIG_MAX_AGE_MS): ts is number {
  return typeof ts === 'number' && Number.isSafeInteger(ts) && Math.abs(now - ts) <= maxAgeMs;
}
