/**
 * Ika charges its network fees in IKA. Nobody using Passki should have to know that, so every Ika transaction gets its
 * fee coin here: the IKA already in the wallet, or about 50 IKA (3 cents) bought with the user's own SUI or USDC inside
 * the transaction they are signing anyway. What isn't used stays in the wallet and pays for later sends.
 */
import type { Transaction, TransactionObjectArgument } from '@mysten/sui/transactions';
import { CETUS_GLOBAL_CONFIG, CETUS_IKA_SUI_POOL, CETUS_ROUTER } from '../cetus.js';
import { IKA_BUY_TARGET_MIST, IKA_TYPE, SUI_USDC_TYPE, addUsdcToIkaSwap, fetchAsks, mergeUsdcCoins, planIkaBuy } from './ika-buy.js';

/** Safe upper bounds. Seen on mainnet 2026-12-16: new dWallet 4, presign 6 to 12.5, signature 0.1, sharing a key 1. */
export const IKA_NEED = { dkg: 4_000_000_000n, presign: 15_000_000_000n, sign: 500_000_000n, reEncrypt: 2_000_000_000n } as const;

const SUI_TYPE = '0x2::sui::SUI';
/** With this much SUI the purchase still leaves enough for gas and Ika's own SUI fee. */
const SUI_MINIMUM_MIST = 200_000_000n;
/** 50 IKA cost about 0.05 SUI. Ten times that means something is wrong. */
const MAX_SUI_MIST = 500_000_000n;
const USDC_WORTH_TRYING_MICRO = 50_000n;

type Coin = { coinObjectId: string; balance: string };
export interface FeeWallet { ika: Coin[]; usdc: Coin[]; suiMist: bigint }
const total = (coins: Coin[]) => coins.reduce((n, c) => n + BigInt(c.balance), 0n);

export function pickIkaFee(needMist: bigint, w: FeeWallet): 'own' | 'sui' | 'usdc' {
  if (total(w.ika) >= needMist) return 'own';
  if (w.suiMist >= SUI_MINIMUM_MIST) return 'sui';
  if (total(w.usdc) >= USDC_WORTH_TRYING_MICRO) return 'usdc';
  throw new Error('This needs about $0.10 of SUI in your wallet for network fees');
}

async function ikaPriceSqrt(): Promise<bigint> {
  const { poolPrice } = await import('../suins.js');
  return (await poolPrice(CETUS_IKA_SUI_POOL)).sqrt;
}

/** Buys exactly `ikaMist` and returns the unspent SUI to the owner. Fails if the price moves more than about 3%. */
function buyWithSui(tx: Transaction, owner: string, ikaMist: bigint, sqrt: bigint): TransactionObjectArgument {
  const maxSui = (((ikaMist * sqrt * sqrt) >> 128n) * 103n) / 100n + 1n;
  if (maxSui > MAX_SUI_MIST) throw new Error('Network fees are unusually high right now. Try again later.');
  const [pay] = tx.splitCoins(tx.gas, [tx.pure.u64(maxSui)]);
  const [none] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [IKA_TYPE] });
  const [ika, suiLeft] = tx.moveCall({
    target: `${CETUS_ROUTER}::router::swap`,
    typeArguments: [IKA_TYPE, SUI_TYPE],
    arguments: [
      tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL), none, pay,
      tx.pure.bool(false), // SUI in, IKA out
      tx.pure.bool(false), // `ikaMist` is the amount to receive
      tx.pure.u64(ikaMist), tx.pure.u128((sqrt * 102n) / 100n), tx.pure.bool(false), tx.object.clock(),
    ],
  });
  tx.transferObjects([suiLeft], tx.pure.address(owner));
  return ika;
}

export interface IkaFee {
  coin: TransactionObjectArgument;
  /** Call last: sends bought IKA that wasn't used back to the owner. */
  finish: () => void;
  /** The USDC coin the purchase split from, so the caller can split from it too. */
  usdcCoin: TransactionObjectArgument | null;
  /** USDC already taken from it. */
  usdcSpentMicro: bigint;
  paidWith: 'own' | 'sui' | 'usdc';
}

export async function addIkaFee(tx: Transaction, p: { owner: string; needMist: bigint; wallet: FeeWallet; asks?: typeof fetchAsks; price?: () => Promise<bigint> }): Promise<IkaFee> {
  const paidWith = pickIkaFee(p.needMist, p.wallet);
  if (paidWith === 'own') {
    const sorted = [...p.wallet.ika].sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
    const ids: string[] = [];
    for (let held = 0n, i = 0; held < p.needMist; i++) { held += BigInt(sorted[i].balance); ids.push(sorted[i].coinObjectId); }
    const [coin, ...rest] = ids.map((id) => tx.object(id));
    if (rest.length) tx.mergeCoins(coin, rest);
    return { coin, finish: () => {}, usdcCoin: null, usdcSpentMicro: 0n, paidWith };
  }
  const buyMist = p.needMist > IKA_BUY_TARGET_MIST ? p.needMist : IKA_BUY_TARGET_MIST;
  let coin: TransactionObjectArgument;
  let usdcCoin: TransactionObjectArgument | null = null;
  let usdcSpentMicro = 0n;
  if (paidWith === 'sui') coin = buyWithSui(tx, p.owner, buyMist, await (p.price ?? ikaPriceSqrt)());
  else {
    const buy = planIkaBuy({ usdcHeldMicro: total(p.wallet.usdc), asks: await (p.asks ?? fetchAsks)('IKA_USDC'), needMist: p.needMist, ikaHeldMist: 0n })!;
    usdcSpentMicro = buy.usdcInMicro;
    usdcCoin = mergeUsdcCoins(tx, p.wallet.usdc.map((c) => c.coinObjectId));
    coin = addUsdcToIkaSwap(tx, { usdcCoin, usdcInMicro: buy.usdcInMicro, minIkaOutMist: buy.minIkaOutMist, owner: p.owner });
  }
  if (p.wallet.ika.length) tx.mergeCoins(coin, p.wallet.ika.slice(0, 50).map((c) => tx.object(c.coinObjectId)));
  return { coin, finish: () => { tx.transferObjects([coin], tx.pure.address(p.owner)); }, usdcCoin, usdcSpentMicro, paidWith };
}

/** What the owner holds that can pay a fee. */
export async function readFeeWallet(owner: string, rpc: { getCoins: (p: { owner: string; coinType: string }) => Promise<unknown>; getBalance: (p: { owner: string }) => Promise<unknown> }): Promise<FeeWallet> {
  const coins = async (coinType: string) => (((await rpc.getCoins({ owner, coinType })) as { data?: Coin[] } | null)?.data ?? []).filter((c) => BigInt(c.balance) > 0n);
  const [ika, usdc, sui] = await Promise.all([coins(IKA_TYPE), coins(SUI_USDC_TYPE), rpc.getBalance({ owner })]);
  return { ika, usdc, suiMist: BigInt((sui as { totalBalance?: string } | null)?.totalBalance ?? 0) };
}
