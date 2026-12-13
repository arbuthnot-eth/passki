/**
 * Which chain tabs sit beside the receive QR. BTC/SOL/ETH only appear once the wallet
 * has that IKA dWallet address (from Rumble); until then a single 🦑 squid tab offers
 * Rumble. A tab must never show the Sui address under another chain's logo.
 */
export type ChainKey = 'sui' | 'btc' | 'sol' | 'eth';
export type ChainTab = ChainKey | 'squid';
export interface IkaAddrs { btc: string; eth: string; sol: string }

export function chainTabsFor(a: IkaAddrs): ChainTab[] {
  const tabs: ChainTab[] = ['sui'];
  if (a.btc) tabs.push('btc');
  if (a.sol) tabs.push('sol');
  if (a.eth) tabs.push('eth');
  if (!a.btc || !a.sol || !a.eth) tabs.push('squid');
  return tabs;
}

/** The tab actually shown: a saved BTC/SOL/ETH choice falls back to Sui if that address doesn't exist. */
export function effectiveNetworkView(pref: ChainKey, a: IkaAddrs): ChainKey {
  if (pref === 'sui') return 'sui';
  return a[pref] ? pref : 'sui';
}
