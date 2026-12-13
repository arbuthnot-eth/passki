/** IKA dWallet curves, shared by the browser client, the self-paid DKG builder and the passki-agent SDK. */

export type IkaCurveName = 'secp256k1' | 'ed25519';
export const IKA_CURVES: readonly IkaCurveName[] = ['secp256k1', 'ed25519'];

export function normalizeCurve(raw: unknown, fallback: IkaCurveName | null = 'secp256k1'): IkaCurveName | null {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toLowerCase();
  return (IKA_CURVES as readonly string[]).includes(c) ? (c as IkaCurveName) : null;
}

/** IKA's numeric curve ids (Curve.SECP256K1 = 0, Curve.ED25519 = 2). */
export const IKA_CURVE_NUMBER: Record<IkaCurveName, number> = { secp256k1: 0, ed25519: 2 };
