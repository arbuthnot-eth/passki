import { normalizeSuiAddress } from '@mysten/sui/utils';

export interface LegendRowRef { idx: number; wallet?: string; addr?: string }

/** The legend row for the login the detail card is showing: same address and wallet (a passkey alias shares its address with the old login), then same address, then an address-less row of that wallet; -1 if none. */
export function legendIdxForDisplayed(rows: LegendRowRef[], displayedAddr: string, walletName: string): number {
  const norm = (a: string) => { try { return normalizeSuiAddress(a.toLowerCase()); } catch { return ''; } };
  const target = displayedAddr ? norm(displayedAddr) : '';
  if (target) {
    const same = rows.filter((r) => r.addr && norm(r.addr) === target);
    const hit = same.find((r) => r.wallet === walletName) ?? same[0];
    if (hit) return hit.idx;
  }
  return rows.find((r) => !r.addr && r.wallet === walletName)?.idx ?? -1;
}
