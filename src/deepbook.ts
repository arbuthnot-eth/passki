import { Transaction, type TransactionObjectArgument } from '@mysten/sui/transactions';

/**
 * DeepBook v3's current mainnet package. The only place Passki names it.
 * When DeepBook upgrades it switches old versions off, and every swap through them aborts with code 11
 * (package version disabled). Latest address: https://mainnet.mvr.mystenlabs.com/v1/resolution/%40deepbook%2Fcore
 */
export const DEEPBOOK_PACKAGE = '0xbca0cefe720330e7bb4f2283438b68de6a0e656688db4ac90d61e71fe6151fe8';
export const DEEPBOOK_SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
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

/** A swap may pay this much less than the quote if the market moves before it lands. */
const SLIPPAGE_PCT = 2n;
/** Loss against the market's middle price. Over the first is refused; over the second is refused if it costs more than $5. */
const MAX_LOSS_PCT = 10;
const MAX_LOSS_PCT_OVER_5_USD = 5;

type Simulator = { core: { simulateTransaction: (o: never) => Promise<unknown> } };

/**
 * Asks DeepBook what a swap would pay right now. Throws when the market won't fill it or the price is bad.
 * Call this before addDeepbookSwap and pass its `minOut`.
 */
export async function quoteDeepbook(client: unknown, p: { pool: string; baseType: string; quoteType: string; sell: boolean; amount: bigint }): Promise<{ out: bigint; minOut: bigint }> {
  const tx = new Transaction();
  tx.setSender('0x0');
  const typeArguments = [p.baseType, p.quoteType];
  const fn = p.sell ? 'get_quote_quantity_out_input_fee' : 'get_base_quantity_out_input_fee';
  tx.moveCall({ target: `${DEEPBOOK_PACKAGE}::pool::${fn}`, typeArguments, arguments: [tx.object(p.pool), tx.pure.u64(p.amount), tx.object.clock()] });
  tx.moveCall({ target: `${DEEPBOOK_PACKAGE}::pool::mid_price`, typeArguments, arguments: [tx.object(p.pool), tx.object.clock()] });
  const sim = await (client as Simulator).core.simulateTransaction({ transaction: tx, include: { commandResults: true }, checksEnabled: false } as never) as { commandResults?: Array<{ returnValues: Array<{ bcs: Uint8Array }> }> };
  const u64 = (cmd: number, i: number) => {
    const b = sim.commandResults?.[cmd]?.returnValues[i]?.bcs;
    if (!b) throw new Error('Could not get a price for this swap. Try again in a moment.');
    return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(0, true);
  };
  const [base, quote, mid] = [u64(0, 0), u64(0, 1), u64(1, 0)];
  const [out, left] = p.sell ? [quote, base] : [base, quote];
  if (out === 0n) throw new Error('That amount is too small to swap');
  // mid is quote units per base unit, scaled by 1e9.
  const sold = p.amount - left;
  const fair = p.sell ? (sold * mid) / 1_000_000_000n : (sold * 1_000_000_000n) / mid;
  const lossPct = fair > 0n ? Number(((fair - out) * 10_000n) / fair) / 100 : 0;
  const lostUsdc = p.sell ? fair - out : ((fair - out) * mid) / 1_000_000_000n; // every pool here is priced in USDC
  if (lossPct > MAX_LOSS_PCT || (lossPct > MAX_LOSS_PCT_OVER_5_USD && lostUsdc > 5_000_000n)) throw new Error(`This swap would lose about ${Math.round(lossPct)}% of its value. Try a smaller amount.`);
  return { out, minOut: (out * (100n - SLIPPAGE_PCT)) / 100n };
}
