/**
 * Honest post-quantum status for the wallet pill. Passki passkey wallets are PQ
 * (ML-DSA-65, Sui 0x07) when the authenticator supports WebAuthn PRF, and fall back
 * to classic P-256 (0x06) when it doesn't — that fallback must be visible.
 */
export type PqBadge = 'pq' | 'classic' | null;

export function pqBadgeFor(
  walletName: string,
  address: string,
  passkeyWalletName: string,
  isPq: (address: string) => boolean,
): PqBadge {
  if (!address || walletName !== passkeyWalletName) return null;
  return isPq(address) ? 'pq' : 'classic';
}
