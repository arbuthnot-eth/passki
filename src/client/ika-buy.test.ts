import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import { planIkaBuy, addUsdcToIkaSwap, mergeUsdcCoins, IKA_FOR_DKG_MIST, IKA_USDC_POOL } from './ika-buy.js';

// Live-shaped order book (DeepBook IKA_USDC, 2026-12-13): [USDC per IKA, IKA available]
const ASKS: Array<[string, string]> = [['0.000486', '15160'], ['0.000599', '355980']];

describe('planIkaBuy (USDC → IKA for a dWallet, in the same tx)', () => {
  test('already holds 4+ IKA: no swap', () => {
    expect(planIkaBuy({ ikaHeldMist: IKA_FOR_DKG_MIST, usdcHeldMicro: 0n, asks: ASKS })).toBeNull();
  });
  test('no IKA: buys 50 IKA at the asks with 25% slack, minimum out one 10-IKA lot', () => {
    // 50 IKA × 0.000486 = 0.0243 USDC → ×1.25 = 0.030375 → 30_375 micro
    expect(planIkaBuy({ ikaHeldMist: 0n, usdcHeldMicro: 1_000_000n, asks: ASKS })).toEqual({ usdcInMicro: 30_375n, minIkaOutMist: 10_000_000_000n });
  });
  test('walks deeper levels when the best ask is thin', () => {
    const p = planIkaBuy({ ikaHeldMist: 0n, usdcHeldMicro: 1_000_000n, asks: [['0.0005', '20'], ['0.001', '1000']] });
    // 20×0.0005 + 30×0.001 = 0.04 → ×1.25 = 0.05
    expect(p?.usdcInMicro).toBe(50_000n);
  });
  test('not enough USDC: clear error before anything is signed', () => {
    expect(() => planIkaBuy({ ikaHeldMist: 0n, usdcHeldMicro: 10_000n, asks: ASKS })).toThrow(/USDC/);
  });
  test('order book too thin for 50 IKA: refused', () => {
    expect(() => planIkaBuy({ ikaHeldMist: 0n, usdcHeldMicro: 1_000_000n, asks: [['0.0005', '20']] })).toThrow(/IKA/);
  });
});

describe('addUsdcToIkaSwap', () => {
  test('splits exactly the planned USDC, swaps on the IKA_USDC pool with a min out, returns leftovers to the owner', () => {
    const tx = new Transaction();
    const owner = '0x' + '2b'.repeat(32);
    addUsdcToIkaSwap(tx, { usdcCoin: mergeUsdcCoins(tx, ['0x' + '11'.repeat(32), '0x' + '22'.repeat(32)]), usdcInMicro: 30_375n, minIkaOutMist: 10_000_000_000n, owner });
    const d = tx.getData();
    const calls = d.commands.filter((c: any) => c.MoveCall).map((c: any) => `${c.MoveCall.module}::${c.MoveCall.function}`);
    expect(calls).toContain('pool::swap_exact_quote_for_base');
    expect(d.commands.some((c: any) => c.MergeCoins)).toBe(true);
    const inputs = JSON.stringify(d.inputs);
    expect(inputs).toContain(IKA_USDC_POOL.slice(2));
    const pure = d.inputs.filter((i: any) => i.Pure).map((i: any) => Buffer.from(i.Pure.bytes, 'base64').readBigUInt64LE(0));
    expect(pure).toContain(30_375n);
    expect(pure).toContain(10_000_000_000n);
    expect(d.commands.some((c: any) => c.TransferObjects)).toBe(true);
  });
});

import { planSuiBuy, addUsdcToSuiSwap, SUI_USDC_POOL, DKG_SUI_FEE_MIST, GAS_ONLY_SUI_MIST } from './ika-buy.js';
const SUI_ASKS: Array<[string, string]> = [['0.58142', '400'], ['0.5820', '10000']];

describe('planSuiBuy (USDC → the DKG\'s SUI fee, same tx; gas itself must already be in the wallet)', () => {
  test('enough SUI for fee + gas: no swap', () => {
    expect(planSuiBuy({ suiHeldMist: GAS_ONLY_SUI_MIST + DKG_SUI_FEE_MIST, usdcSpareMicro: 5_000_000n, asks: SUI_ASKS })).toBeNull();
  });
  test('only gas money: buys DeepBook\'s minimum 1 SUI with USDC (25% slack), min out 1 SUI', () => {
    // 1 × 0.58142 = 0.58142 → ×1.25 = 0.726775 → 726_775 micro
    expect(planSuiBuy({ suiHeldMist: GAS_ONLY_SUI_MIST, usdcSpareMicro: 5_000_000n, asks: SUI_ASKS })).toEqual({ usdcInMicro: 726_775n, minSuiOutMist: 1_000_000_000n });
  });
  test('not even gas money: says one small SUI top-up is needed (Sui charges gas in SUI up front)', () => {
    expect(() => planSuiBuy({ suiHeldMist: 10_000_000n, usdcSpareMicro: 5_000_000n, asks: SUI_ASKS })).toThrow(/gas/);
  });
  test('short on USDC for the SUI fee: clear error', () => {
    expect(() => planSuiBuy({ suiHeldMist: GAS_ONLY_SUI_MIST, usdcSpareMicro: 100_000n, asks: SUI_ASKS })).toThrow(/USDC/);
  });
  test('addUsdcToSuiSwap swaps on the SUI_USDC pool with the min out', () => {
    const tx = new Transaction();
    addUsdcToSuiSwap(tx, { usdcCoin: tx.object('0x' + '11'.repeat(32)), usdcInMicro: 726_775n, minSuiOutMist: 1_000_000_000n, owner: '0x' + '2b'.repeat(32) });
    expect(JSON.stringify(tx.getData().inputs)).toContain(SUI_USDC_POOL.slice(2));
    const pure = tx.getData().inputs.filter((i: any) => i.Pure).map((i: any) => Buffer.from(i.Pure.bytes, 'base64').readBigUInt64LE(0));
    expect(pure).toEqual(expect.arrayContaining([726_775n, 1_000_000_000n]));
  });
});

import { pickIkaCoins } from './ika-buy.js';
describe('pickIkaCoins (use IKA the wallet already holds, even split across coins)', () => {
  test('3 + 2 IKA in two coins counts as 5: no swap needed, both coins used', () => {
    const r = pickIkaCoins([{ coinObjectId: 'a', balance: '3000000000' }, { coinObjectId: 'b', balance: '2000000000' }]);
    expect(r).toEqual({ heldMist: 5_000_000_000n, coinIds: ['a', 'b'] });
    expect(planIkaBuy({ ikaHeldMist: r.heldMist, usdcHeldMicro: 0n, asks: [] })).toBeNull();
  });
  test('largest coins first, stops once 4 IKA is covered', () => {
    expect(pickIkaCoins([{ coinObjectId: 's', balance: '1' }, { coinObjectId: 'big', balance: '9000000000' }]).coinIds).toEqual(['big']);
  });
  test('under 4 IKA in total: reports the total, a swap is needed', () => {
    expect(pickIkaCoins([{ coinObjectId: 'a', balance: '1000000000' }]).heldMist).toBe(1_000_000_000n);
  });
});
