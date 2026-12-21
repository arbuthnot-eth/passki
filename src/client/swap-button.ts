/**
 * The SWAP button: converts a dollar amount between SUI and USDC in the person's own wallet.
 * It asks first, with the numbers that are in the transaction itself.
 */
import { signAndConfirm, type ConfirmOptions } from './sign-once.js';

export const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
export const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

export const canSwap = (from: string, to: string): boolean => (from === SUI_TYPE && to === USDC_TYPE) || (from === USDC_TYPE && to === SUI_TYPE);

/** What the wallet can spend. `sui` already leaves the network fee out. */
export interface SwapFunds { sui: number; usdc: number; suiPrice: number }

/** Dollars → the exact amount to sell. Throws a message for the person when it can't be done. */
export function swapAmount(from: string, usd: number, f: SwapFunds): bigint {
  if (!(usd > 0)) throw new Error('Enter an amount');
  const sellsSui = from === SUI_TYPE;
  if (sellsSui && !(f.suiPrice > 0)) throw new Error('SUI price still loading \u2014 one moment');
  const max = sellsSui ? f.sui * f.suiPrice : f.usdc;
  // "All" rounds, so a cent over still means everything. More than that is a mistake.
  if (usd > max + 0.01) throw new Error(`You can convert up to $${(Math.floor(max * 100) / 100).toFixed(2)} of ${sellsSui ? 'SUI' : 'USDC'}`);
  const spend = Math.min(usd, max);
  return sellsSui ? BigInt(Math.floor((spend / f.suiPrice) * 1e9)) : BigInt(Math.floor(spend * 1e6 + 1e-3));
}

/** Rounded down, so "at least" is never more than the real floor. */
const show = (v: bigint, coinType: string) => (coinType === SUI_TYPE ? (Number(v / 100_000n) / 1e4).toFixed(4) : (Number(v / 10_000n) / 100).toFixed(2));
const symbol = (coinType: string) => (coinType === SUI_TYPE ? 'SUI' : 'USDC');

/** Returns the message to show, or null when the person said no before signing. */
export async function runSwap(p: {
  from: string; to: string; usd: number; funds: SwapFunds;
  build: (amount: bigint) => Promise<{ txBytes: Uint8Array; minOut: bigint }>;
  confirm: (question: string) => boolean;
  signAndExecute: (bytes: Uint8Array) => Promise<{ digest: string }>;
  lookup?: ConfirmOptions['lookup'];
}): Promise<string | null> {
  if (!canSwap(p.from, p.to)) throw new Error('Passki can only convert between SUI and USDC here');
  const amount = swapAmount(p.from, p.usd, p.funds);
  const { txBytes, minOut } = await p.build(amount);
  const deal = `${show(amount, p.from)} ${symbol(p.from)}`;
  if (!p.confirm(`Convert up to ${deal}?\n\nYou get at least ${show(minOut, p.to)} ${symbol(p.to)}, or nothing is converted.`)) return null;
  await signAndConfirm(txBytes, p.signAndExecute, { lookup: p.lookup });
  return `Converted ${deal} to ${symbol(p.to)} \u2713`;
}
