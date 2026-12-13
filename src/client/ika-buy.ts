/**
 * Buy the IKA a dWallet needs with the user's own USDC, inside the same Sui transaction that creates the dWallet
 * (DeepBook IKA_USDC pool, no BalanceManager, no DEEP fee). Replaces the server-funded /api/ika/fund.
 * Mainnet simulation 2026-12-13: 0.029 USDC → 60 IKA, no DEEP needed.
 */
import type { Transaction, TransactionObjectArgument } from '@mysten/sui/transactions';

export const IKA_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
export const SUI_USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
export const IKA_USDC_POOL = '0xfa732993af2b60d04d7049511f801e79426b2b6a5103e22769c0cead982b0f47';
const DEEPBOOK_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
const DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

/** One DKG costs 4 IKA on mainnet (5 recent request_dwallet_dkg txs). */
export const IKA_FOR_DKG_MIST = 4_000_000_000n;
/** Buy 50 IKA: the DKG plus room for later presign/sign fees. */
export const IKA_BUY_TARGET_MIST = 50_000_000_000n;
/** IKA_USDC lot size: the pool only fills whole 10-IKA lots. */
export const IKA_LOT_MIST = 10_000_000_000n;

const scaled = (s: string, decimals: number): bigint => {
  const [i, f = ''] = s.split('.');
  return BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
};

/** Micro-USDC to buy `qtyMist` (9-decimals base) walking the asks, +25% slack, rounded up; null if the book is too thin. */
function costWithSlack(asks: Array<[string, string]>, qtyMist: bigint): bigint | null {
  let left = qtyMist;
  let num = 0n; // Σ takeMist × pricePico ; micro = num / 1e15
  for (const [price, qty] of asks) {
    if (left <= 0n) break;
    const avail = scaled(qty, 9);
    const take = avail < left ? avail : left;
    num += take * scaled(price, 12);
    left -= take;
  }
  if (left > 0n) return null;
  const D = 10n ** 15n;
  return (num * 125n + 100n * D - 1n) / (100n * D);
}

/** The IKA the wallet already holds, largest coins first, stopping once a DKG's 4 IKA is covered. */
export function pickIkaCoins(coins: Array<{ coinObjectId: string; balance: string }>): { heldMist: bigint; coinIds: string[] } {
  const sorted = [...coins].sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : BigInt(b.balance) < BigInt(a.balance) ? -1 : 0));
  let heldMist = 0n;
  const coinIds: string[] = [];
  for (const c of sorted) {
    if (heldMist >= IKA_FOR_DKG_MIST) break;
    heldMist += BigInt(c.balance);
    coinIds.push(c.coinObjectId);
  }
  return { heldMist, coinIds };
}

/** null = already holds enough IKA. `asks` = [USDC per IKA, IKA available], best first (DeepBook indexer level 2). */
export function planIkaBuy(p: { ikaHeldMist: bigint; usdcHeldMicro: bigint; asks: Array<[string, string]> }): { usdcInMicro: bigint; minIkaOutMist: bigint } | null {
  if (p.ikaHeldMist >= IKA_FOR_DKG_MIST) return null;
  const usdcInMicro = costWithSlack(p.asks, IKA_BUY_TARGET_MIST);
  if (usdcInMicro === null) throw new Error('Not enough IKA for sale on DeepBook right now to create a dWallet; try again later');
  if (p.usdcHeldMicro < usdcInMicro) throw new Error(`Creating a dWallet needs about $${(Number(usdcInMicro) / 1e6).toFixed(2)} USDC on Sui for the IKA fee (or 4 IKA); this wallet has $${(Number(p.usdcHeldMicro) / 1e6).toFixed(2)}`);
  return { usdcInMicro, minIkaOutMist: IKA_LOT_MIST };
}

/** The DKG's SUI fee coin (part is refunded). */
export const DKG_SUI_FEE_MIST = 100_000_000n;
/** SUI that must already be in the wallet: Sui takes the gas budget up front, so a swap inside the tx can't pay for gas. */
export const GAS_ONLY_SUI_MIST = 60_000_000n;
/** DeepBook SUI_USDC minimum order: 1 SUI. */
export const SUI_MIN_BUY_MIST = 1_000_000_000n;
export const SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';

/** null = the wallet's SUI covers fee + gas. Otherwise buy DeepBook's minimum 1 SUI with USDC for the fee (the rest stays as future gas). */
export function planSuiBuy(p: { suiHeldMist: bigint; usdcSpareMicro: bigint; asks: Array<[string, string]> }): { usdcInMicro: bigint; minSuiOutMist: bigint } | null {
  if (p.suiHeldMist >= GAS_ONLY_SUI_MIST + DKG_SUI_FEE_MIST) return null;
  if (p.suiHeldMist < GAS_ONLY_SUI_MIST) throw new Error(`This wallet needs about ${(Number(GAS_ONLY_SUI_MIST) / 1e9).toFixed(2)} SUI for gas first (it has ${(Number(p.suiHeldMist) / 1e9).toFixed(3)}): Sui charges gas in SUI up front, so USDC can't cover it inside the same transaction`);
  const usdcInMicro = costWithSlack(p.asks, SUI_MIN_BUY_MIST);
  if (usdcInMicro === null) throw new Error('Not enough SUI for sale on DeepBook right now; try again later');
  if (p.usdcSpareMicro < usdcInMicro) throw new Error(`The dWallet's 0.1 SUI network fee needs about $${(Number(usdcInMicro) / 1e6).toFixed(2)} more USDC on Sui (DeepBook sells at least 1 SUI), or top up 0.1 SUI`);
  return { usdcInMicro, minSuiOutMist: SUI_MIN_BUY_MIST };
}

/** Merge the user's USDC coins into one (both swaps split from it). */
export function mergeUsdcCoins(tx: Transaction, ids: string[]): TransactionObjectArgument {
  if (!ids.length) throw new Error('No USDC coins');
  const usdc = tx.object(ids[0]);
  if (ids.length > 1) tx.mergeCoins(usdc, ids.slice(1).map((id) => tx.object(id)));
  return usdc;
}

function swapQuoteForBase(tx: Transaction, p: { pool: string; baseType: string; usdcCoin: TransactionObjectArgument; usdcInMicro: bigint; minOut: bigint; owner: string }): TransactionObjectArgument {
  const [pay] = tx.splitCoins(p.usdcCoin, [tx.pure.u64(p.usdcInMicro)]);
  const [zeroDeep] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DEEP_TYPE] });
  const [base, usdcLeft, deepLeft] = tx.moveCall({
    target: `${DEEPBOOK_PACKAGE}::pool::swap_exact_quote_for_base`,
    typeArguments: [p.baseType, SUI_USDC_TYPE],
    arguments: [tx.object(p.pool), pay, zeroDeep, tx.pure.u64(p.minOut), tx.object.clock()],
  });
  tx.transferObjects([usdcLeft, deepLeft], tx.pure.address(p.owner));
  return base;
}

/** Adds the swap to `tx`; returns the bought IKA coin (the caller spends it and sends what's left to the owner). */
export function addUsdcToIkaSwap(tx: Transaction, p: { usdcCoin: TransactionObjectArgument; usdcInMicro: bigint; minIkaOutMist: bigint; owner: string }): TransactionObjectArgument {
  return swapQuoteForBase(tx, { pool: IKA_USDC_POOL, baseType: IKA_TYPE, usdcCoin: p.usdcCoin, usdcInMicro: p.usdcInMicro, minOut: p.minIkaOutMist, owner: p.owner });
}

/** Adds the swap to `tx`; returns the bought SUI coin (use it as the DKG fee coin, then send it back to the owner). */
export function addUsdcToSuiSwap(tx: Transaction, p: { usdcCoin: TransactionObjectArgument; usdcInMicro: bigint; minSuiOutMist: bigint; owner: string }): TransactionObjectArgument {
  return swapQuoteForBase(tx, { pool: SUI_USDC_POOL, baseType: '0x2::sui::SUI', usdcCoin: p.usdcCoin, usdcInMicro: p.usdcInMicro, minOut: p.minSuiOutMist, owner: p.owner });
}

/** Live asks from Mysten's DeepBook indexer. */
export async function fetchAsks(pair: 'IKA_USDC' | 'SUI_USDC', f: typeof fetch = fetch): Promise<Array<[string, string]>> {
  const r = await f(`https://deepbook-indexer.mainnet.mystenlabs.com/orderbook/${pair}?level=2&depth=20`);
  if (!r.ok) throw new Error(`DeepBook order book: HTTP ${r.status}`);
  return ((await r.json()) as { asks: Array<[string, string]> }).asks;
}
