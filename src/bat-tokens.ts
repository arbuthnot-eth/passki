/**
 * Canonical Basic Attention Token (BAT) metadata, formatting, and send helpers
 * across Ethereum (ERC-20) and Solana (Wormhole SPL-BAT, Brave Rewards self-custody payout mint).
 *
 * Shared between Passki server routes and the multichain wallet client.
 */

export const BAT_SOLANA_MINT = 'EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz' as const;
export const BAT_SOLANA_DECIMALS = 8 as const;

export const BAT_ETH_CONTRACT = '0x0D8775F648430679A709E98d2b0Cb6250d2887EF' as const;
export const BAT_ETH_DECIMALS = 18 as const;

/** Brave Leo BYOM / Passki AI prepaid pass priced in Solana SPL-BAT. */
export const BAT_PASS_AMOUNT = 10 as const;
export const BAT_PASS_RAW_AMOUNT = 1_000_000_000n; // 10 BAT * 10^8
export const BAT_PASS_CALLS = 100 as const;
export const BAT_PASS_DAYS = 90 as const;

/** BAT holder tier threshold and free-tier daily token quota boost. */
export const BAT_HOLDER_MIN_BAT = 10 as const;
export const BAT_HOLDER_MIN_ETH_RAW = 10_000_000_000_000_000_000n; // 10 BAT * 10^18
export const BAT_HOLDER_MIN_SOL_RAW = 1_000_000_000n; // 10 BAT * 10^8
export const BAT_HOLDER_QUOTA_MULTIPLIER = 3 as const;

export interface BatTokenMetadata {
  symbol: 'BAT';
  name: 'Basic Attention Token';
  chain: 'ethereum' | 'solana';
  standard: 'ERC-20' | 'SPL';
  address: string;
  decimals: number;
  coingeckoId: 'basic-attention-token';
  brandColor: '#FF5000';
  explorerUrl: string;
}

export const BAT_TOKENS: Record<'ethereum' | 'solana', BatTokenMetadata> = {
  ethereum: {
    symbol: 'BAT',
    name: 'Basic Attention Token',
    chain: 'ethereum',
    standard: 'ERC-20',
    address: BAT_ETH_CONTRACT,
    decimals: BAT_ETH_DECIMALS,
    coingeckoId: 'basic-attention-token',
    brandColor: '#FF5000',
    explorerUrl: `https://etherscan.io/token/${BAT_ETH_CONTRACT}`,
  },
  solana: {
    symbol: 'BAT',
    name: 'Basic Attention Token',
    chain: 'solana',
    standard: 'SPL',
    address: BAT_SOLANA_MINT,
    decimals: BAT_SOLANA_DECIMALS,
    coingeckoId: 'basic-attention-token',
    brandColor: '#FF5000',
    explorerUrl: `https://solscan.io/token/${BAT_SOLANA_MINT}`,
  },
};

export function isValidEthAddress(addr: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function isValidSolanaAddress(addr: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim());
}

/** Exact decimal-string parser (no floating-point precision loss). */
export function parseBatAmount(amountText: string, decimals: number): bigint | null {
  const s = amountText.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return null;
  const [wholePart = '0', fracPart = ''] = s.split('.');
  if (fracPart.length > decimals) return null;
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const raw = BigInt(`${wholePart || '0'}${paddedFrac}`);
  return raw > 0n ? raw : null;
}

/** Format raw base units as a clean human-readable BAT string. */
export function formatBatAmount(raw: bigint, decimals: number, maxFractionDigits = 4): string {
  if (raw <= 0n) return '0';
  const factor = 10n ** BigInt(decimals);
  const whole = raw / factor;
  const rem = raw % factor;
  if (rem === 0n || maxFractionDigits <= 0) return whole.toString();
  const fracFull = rem.toString().padStart(decimals, '0');
  const fracCut = fracFull.slice(0, Math.min(maxFractionDigits, decimals)).replace(/0+$/, '');
  return fracCut ? `${whole.toString()}.${fracCut}` : whole.toString();
}

/** Convert raw base units to a JS number for UI USD math. */
export function batRawToNumber(raw: bigint, decimals: number): number {
  if (raw <= 0n) return 0;
  return Number(formatBatAmount(raw, decimals, Math.min(decimals, 8)));
}

/**
 * Encode ERC-20 `transfer(address,uint256)` calldata (selector `0xa9059cbb`)
 * for sending Ethereum mainnet BAT.
 */
export function encodeErc20BatTransferData(recipient: string, rawAmount: bigint): string {
  const to = recipient.trim();
  if (!isValidEthAddress(to)) throw new Error('Invalid Ethereum recipient address');
  if (rawAmount <= 0n) throw new Error('BAT transfer amount must be positive');
  const addrPadded = to.slice(2).toLowerCase().padStart(64, '0');
  const amtPadded = rawAmount.toString(16).padStart(64, '0');
  return `0xa9059cbb${addrPadded}${amtPadded}`;
}

/** Build a Solana Pay URI for SPL-BAT (compatible with Brave Wallet, Phantom, Solflare). */
export function buildSolanaBatPayUri(
  recipient: string,
  batAmount?: number | string,
  label = 'Passki AI BAT Pass',
  /** Solana Pay `reference`: a key the wallet adds to the transfer so it can be tied to one purchase. */
  reference?: string,
): string {
  const to = recipient.trim();
  if (!isValidSolanaAddress(to)) throw new Error('Invalid Solana recipient address');
  const params = new URLSearchParams();
  if (batAmount !== undefined && batAmount !== '') {
    params.set('amount', String(batAmount));
  }
  params.set('spl-token', BAT_SOLANA_MINT);
  if (reference) {
    if (!isValidSolanaAddress(reference)) throw new Error('Invalid Solana Pay reference');
    params.set('reference', reference);
  }
  if (label) params.set('label', label);
  return `solana:${to}?${params.toString()}`;
}

/** Build an EIP-681 URI for Ethereum ERC-20 BAT transfer. */
export function buildEthereumBatEip681Uri(recipient: string, rawAmount?: bigint): string {
  const to = recipient.trim();
  if (!isValidEthAddress(to)) throw new Error('Invalid Ethereum recipient address');
  const params = new URLSearchParams();
  params.set('address', to);
  if (rawAmount !== undefined && rawAmount > 0n) {
    params.set('uint256', rawAmount.toString());
  }
  return `ethereum:${BAT_ETH_CONTRACT}@1/transfer?${params.toString()}`;
}
