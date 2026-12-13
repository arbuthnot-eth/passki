/**
 * The one "sweep" button on the main screen: shows the next step toward having the user's USDC on Sui, or nothing.
 * It only ever acts on the user's OWN Passki-owned Solana dWallet (owner-paid Ika dWallet, signed by their passkey):
 * USDC there goes straight to their Sui address over Circle CCTP V2 (sweepSolToSui). No server-held key is involved.
 */
import { MIN_SWEEP_USDC_MICRO } from '../evm-sweep.js';

export type SweepAction = { kind: 'sol-to-sui'; label: string };

const usd = (micro: bigint) => `$${(Number(micro / 10_000n) / 100).toFixed(2)}`;

export function nextSweepAction(s: { solDWallet: string; dwalletUsdcMicro: bigint }): SweepAction | null {
  if (!s.solDWallet) return null;
  if (s.dwalletUsdcMicro >= MIN_SWEEP_USDC_MICRO) return { kind: 'sol-to-sui', label: `Sweep ${usd(s.dwalletUsdcMicro)} to Sui` };
  return null;
}
