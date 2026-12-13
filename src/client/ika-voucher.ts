/**
 * Browser client for USDC-paid sponsored dWallets (no IKA SDK import — cheap to load).
 *
 *   createIkaVoucher   → payment intent (exact USDC amount, pay URL for the QR)
 *   pollIkaVoucher     → resolves once the USDC lands (pending → funded)
 *   payIkaVoucherFromWallet → 1-tap fee-free USDC send from the connected wallet
 */

export type IkaVoucherCurve = 'secp256k1' | 'ed25519';

export interface IkaVoucherView {
  voucherId: string;
  status: 'pending' | 'funded' | 'redeeming' | 'redeemed' | 'expired';
  recipient: string;
  curve: IkaVoucherCurve;
  usdcAmountMicro: number;
  usdcAmount: string;
  payTo: string;
  coinType: string;
  payUrl: string;
  qrPayload: string;
  statusUrl: string;
  payBy: number;
  expiresAt: number;
  redeemDigest: string | null;
}

async function json<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
  // 402 is the normal "here is what to pay" answer for a new intent.
  if (!data.ok && res.status !== 402) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

export async function createIkaVoucher(recipient: string, curve: IkaVoucherCurve, f: typeof fetch = fetch): Promise<IkaVoucherView> {
  const res = await f('/api/ika/voucher', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient, curve }) });
  return json<IkaVoucherView>(res);
}

export async function getIkaVoucher(id: string, f: typeof fetch = fetch): Promise<IkaVoucherView> {
  return json<IkaVoucherView>(await f(`/api/ika/voucher/${encodeURIComponent(id)}`));
}

export async function reportIkaVoucherPayment(id: string, digest: string, f: typeof fetch = fetch): Promise<IkaVoucherView> {
  const res = await f(`/api/ika/voucher/${encodeURIComponent(id)}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ digest }) });
  return json<IkaVoucherView>(res);
}

/** Poll until funded (or a terminal state). `signal` cancels; `onTick` sees every status. */
export async function pollIkaVoucher(
  id: string,
  opts: { intervalMs?: number; signal?: AbortSignal; onTick?: (v: IkaVoucherView) => void; fetch?: typeof fetch } = {},
): Promise<IkaVoucherView> {
  const interval = opts.intervalMs ?? 4_000;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const v = await getIkaVoucher(id, opts.fetch).catch(() => null);
    if (v) {
      opts.onTick?.(v);
      if (v.status !== 'pending') return v;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** USDC (micro) the address holds on Sui (coins + address balance). */
export async function usdcBalanceMicro(address: string, coinType: string, f: typeof fetch = fetch): Promise<bigint> {
  const res = await f('/api/sui-rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getBalance', params: [address, coinType] }),
  });
  const j = (await res.json().catch(() => ({}))) as { result?: { totalBalance?: string } };
  try { return BigInt(j.result?.totalBalance ?? '0'); } catch { return 0n; }
}

/**
 * 1-tap pay: fee-free (gasless) USDC send of the voucher's exact amount from
 * the connected wallet, then report the digest so the voucher funds instantly.
 */
export async function payIkaVoucherFromWallet(
  v: IkaVoucherView,
  payer: string,
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>,
): Promise<IkaVoucherView> {
  const [{ buildGaslessStableSendTx }, { grpcClient }] = await Promise.all([import('../gasless-send.js'), import('../rpc.js')]);
  const bytes = await buildGaslessStableSendTx(payer, v.payTo, v.coinType, BigInt(v.usdcAmountMicro), grpcClient);
  const { digest } = await signAndExecute(bytes);
  if (!digest) throw new Error('Payment returned no digest');
  return reportIkaVoucherPayment(v.voucherId, digest).catch(() => getIkaVoucher(v.voucherId));
}
