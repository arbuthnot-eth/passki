/** SuiNS price for one year, in dollars. Used until the live price has loaded. */
export function standardNamePriceUsd(label: string): number {
  const n = label.replace(/\.sui$/, '').length;
  return n <= 3 ? 500 : n === 4 ? 100 : 10;
}

/** SUI kept back for the transaction fee. Paying straight from USDC costs about 0.008; a swap needs more. */
const GAS_SUI = 0.012;
const GAS_SUI_WITH_SWAP = 0.03;

/** SUI to sell for the USDC a mint is missing. Includes 8% spare. DeepBook fills whole steps of 0.1 SUI, at least 1, after its fee. What isn't needed comes back. */
export function suiToSwapForMint(gapUsd: number, suiPrice: number): number {
  const steps = Math.ceil((gapUsd * 10.8) / suiPrice - 1e-9);
  return Math.max(steps, 10) / 10 + 0.05;
}

/** True when a wallet can mint: USDC pays, and SUI is swapped for whatever USDC is missing. */
export function canAffordMint(w: { sui: number; suiPrice: number | null | undefined; usdc: number; priceUsd: number }): boolean {
  const gapUsd = Math.max(0, w.priceUsd - w.usdc);
  if (gapUsd === 0) return w.sui >= GAS_SUI;
  if (!w.suiPrice || w.suiPrice <= 0) return false;
  return w.sui >= suiToSwapForMint(gapUsd, w.suiPrice) + GAS_SUI_WITH_SWAP;
}
