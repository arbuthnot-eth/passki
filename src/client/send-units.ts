/**
 * Coins the Send sheet offers, and the one place that turns a typed amount into base units.
 * Unknown coins are refused: guessing 9 decimals once made 5 USDC (6 decimals) a 5,000 USDC send.
 */
import { normalizeStructTag } from '@mysten/sui/utils';
import { toBaseUnits } from './send-intent.js';

export const SEND_COIN_TYPES = {
  SUI: '0x2::sui::SUI',
  WAL: '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL',
  USDC: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
} as const;

const DECIMALS = new Map<string, number>([
  [normalizeStructTag(SEND_COIN_TYPES.SUI), 9],
  [normalizeStructTag(SEND_COIN_TYPES.WAL), 9],
  [normalizeStructTag(SEND_COIN_TYPES.USDC), 6],
]);

/** Exact: works on the decimal text, never on floats. `decimals` is only for coins not listed above. */
export function sendBaseUnits(coinType: string, amount: number | string, decimals?: number): bigint {
  const d = DECIMALS.get(normalizeStructTag(coinType)) ?? decimals;
  if (d === undefined) throw new Error(`Unknown decimals for ${coinType}; pass { decimals }`);
  let text = String(amount);
  // Small numbers print as 1e-9; toFixed writes them out.
  if (typeof amount === 'number' && /e-/.test(text)) text = amount.toFixed(Math.min(100, d + 3)).replace(/\.?0+$/, '');
  const units = toBaseUnits(text, d);
  if (units === null || units <= 0n) throw new Error(`Enter an amount above 0 with at most ${d} decimal places`);
  return units;
}
