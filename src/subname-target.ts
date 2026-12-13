import { isValidSuiAddress, normalizeSuiAddress } from '@mysten/sui/utils';

/** Address a minted subname points at: the typed send-to address, or the card's own address when empty. */
export function subnameTargetFrom(raw: string | undefined, fallback: string): string {
  const typed = (raw ?? '').trim();
  if (!typed) return fallback;
  const candidate = typed.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(candidate) || !isValidSuiAddress(candidate)) {
    throw new Error('Send-to must be a full 0x… Sui address');
  }
  return normalizeSuiAddress(candidate);
}
