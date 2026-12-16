/** SuiNS price for one year, in dollars. Used until the live price has loaded. */
export function standardNamePriceUsd(label: string): number {
  const n = label.replace(/\.sui$/, '').length;
  return n <= 3 ? 500 : n === 4 ? 100 : 10;
}

/** SUI kept back for the transaction fee. */
const GAS_SUI = 0.03;

/** Extra SUI sold when swapping for a name's price. What isn't needed comes back. */
export const MINT_SWAP_BUFFER = 1.08;

/** True when a wallet can mint: USDC pays, and SUI is swapped for whatever USDC is missing. */
export function canAffordMint(w: { sui: number; suiPrice: number | null | undefined; usdc: number; priceUsd: number }): boolean {
  const gapUsd = Math.max(0, w.priceUsd - w.usdc);
  if (gapUsd === 0) return w.sui >= GAS_SUI;
  if (!w.suiPrice || w.suiPrice <= 0) return false;
  return w.sui >= (gapUsd * MINT_SWAP_BUFFER) / w.suiPrice + GAS_SUI;
}
