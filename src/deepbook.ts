import type { Transaction, TransactionObjectArgument } from '@mysten/sui/transactions';

/**
 * DeepBook v3's current mainnet package. The only place Passki names it.
 * When DeepBook upgrades it switches old versions off, and every swap through them aborts with code 11
 * (package version disabled). Latest address: https://mainnet.mvr.mystenlabs.com/v1/resolution/%40deepbook%2Fcore
 */
export const DEEPBOOK_PACKAGE = '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8';
export const DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

/** Adds one market swap to `tx`. `sell` sells the pool's base coin; otherwise `coin` is the quote coin. Returns [base, quote, DEEP]: all three need an owner. */
export function addDeepbookSwap(tx: Transaction, p: { pool: string; baseType: string; quoteType: string; sell: boolean; coin: TransactionObjectArgument; minOut: bigint }) {
  const [noDeep] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DEEP_TYPE] });
  const out = tx.moveCall({
    target: p.sell ? `${DEEPBOOK_PACKAGE}::pool::swap_exact_base_for_quote` : `${DEEPBOOK_PACKAGE}::pool::swap_exact_quote_for_base`,
    typeArguments: [p.baseType, p.quoteType],
    arguments: [tx.object(p.pool), p.coin, noDeep, tx.pure.u64(p.minOut), tx.object.clock()],
  });
  return [out[0], out[1], out[2]] as const;
}
