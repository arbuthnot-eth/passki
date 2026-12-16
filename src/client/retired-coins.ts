/**
 * Coins Passki no longer supports. Some wallets still hold them, so balances and asset lists must skip them
 * rather than show a price. This is the only place in the app that names them.
 */
const RETIRED_SYMBOLS = new Set(['IUSD']);

/** True for any version of a retired coin, e.g. `0x…::iusd::IUSD`. */
export function isRetiredCoin(coinType: string): boolean {
  return RETIRED_SYMBOLS.has((coinType || '').split('::').pop()!.toUpperCase());
}
