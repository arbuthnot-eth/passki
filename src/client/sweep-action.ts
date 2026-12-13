/**
 * The one "sweep" button on the main screen: shows the next step toward having the user's USDC on Sui, or nothing.
 *   1. (admin only) ultron's legacy Solana key still holds USDC → move it to the admin's own Solana dWallet.
 *   2. the user's Solana dWallet holds USDC → Circle it over to their Sui address (sweepSolToSui).
 */
import { MIN_SWEEP_USDC_MICRO } from '../evm-sweep.js';

/** ultron's legacy raw-key Solana address (being retired: the server key that controls it is going away). */
export const ULTRON_LEGACY_SOL = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';

export type SweepAction =
  | { kind: 'drain-ultron'; recipient: string; label: string }
  | { kind: 'sol-to-sui'; label: string };

const usd = (micro: bigint) => `$${(Number(micro / 10_000n) / 100).toFixed(2)}`;

export function nextSweepAction(s: { isAdmin: boolean; solDWallet: string; ultronUsdcMicro: bigint; dwalletUsdcMicro: bigint }): SweepAction | null {
  if (!s.solDWallet) return null;
  if (s.isAdmin && s.ultronUsdcMicro >= MIN_SWEEP_USDC_MICRO) return { kind: 'drain-ultron', recipient: s.solDWallet, label: `Move ${usd(s.ultronUsdcMicro)} from ultron` };
  if (s.dwalletUsdcMicro >= MIN_SWEEP_USDC_MICRO) return { kind: 'sol-to-sui', label: `Sweep ${usd(s.dwalletUsdcMicro)} to Sui` };
  return null;
}
