import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Transaction } from '@mysten/sui/transactions';
import { CETUS_IKA_SUI_POOL } from '../cetus.js';
import { IKA_NEED, addIkaFee, pickIkaFee, type FeeWallet } from './ika-fee.js';
import { IKA_USDC_POOL } from './ika-buy.js';

const ME = '0x' + '2b'.repeat(32);
const coin = (n: string, balance: string) => ({ coinObjectId: '0x' + n.repeat(32), balance });
const wallet = (o: Partial<FeeWallet> = {}): FeeWallet => ({ ika: [], usdc: [], suiMist: 0n, ...o });
const PRICE = (1n << 64n) / 32n; // about 0.00098 SUI per IKA
const add = async (w: FeeWallet, needMist: bigint = IKA_NEED.sign, price = PRICE) => {
  const tx = new Transaction();
  const fee = await addIkaFee(tx, { owner: ME, needMist, wallet: w, price: async () => price, asks: async () => [['0.0005', '100000']] });
  fee.finish();
  const d = tx.getData();
  return { fee, text: JSON.stringify(d.inputs), u64s: d.inputs.flatMap((i: any) => (i.Pure && Buffer.from(i.Pure.bytes, 'base64').length === 8 ? [Buffer.from(i.Pure.bytes, 'base64').readBigUInt64LE(0)] : [])) };
};

describe('nobody needs IKA: the fee comes from SUI or USDC', () => {
  test('which one pays', () => {
    const usdc = [coin('11', '1000000')];
    expect(pickIkaFee(IKA_NEED.sign, wallet({ ika: [coin('22', '500000000')] }))).toBe('own');
    expect(pickIkaFee(IKA_NEED.sign, wallet({ suiMist: 1_000_000_000n, usdc }))).toBe('sui');
    expect(pickIkaFee(IKA_NEED.sign, wallet({ suiMist: 100_000_000n, usdc }))).toBe('usdc');
    expect(pickIkaFee(IKA_NEED.sign, wallet({ suiMist: 200_000_000n }))).toBe('sui');
    expect(() => pickIkaFee(IKA_NEED.sign, wallet({ suiMist: 50_000_000n }))).toThrow('SUI');
  });
  test('with SUI it buys 50 IKA and caps what that may cost', async () => {
    const r = await add(wallet({ suiMist: 1_000_000_000n }));
    expect(r.text).toContain(CETUS_IKA_SUI_POOL.slice(2));
    expect(r.u64s).toContain(50_000_000_000n);
    expect(r.u64s).toContain(50_292_969n); // 50 × 0.000977 SUI + 3%
  });
  test('a crazy price stops before anyone signs', async () => {
    await expect(add(wallet({ suiMist: 9_000_000_000n }), IKA_NEED.sign, 1n << 64n)).rejects.toThrow('unusually high');
  });
  test('with USDC it uses DeepBook, and asks for at least what the fee needs', async () => {
    const r = await add(wallet({ usdc: [coin('11', '1000000')] }), 24_000_000_000n);
    expect(r.text).toContain(IKA_USDC_POOL.slice(2));
    expect(r.u64s).toContain(30_000_000_000n); // whole 10-IKA lots
    expect(r.fee.usdcSpentMicro).toBe(31_250n); // so a new dWallet can't count this USDC twice
  });
  test('IKA left from last time is used first', async () => {
    const r = await add(wallet({ ika: [coin('22', '100000000'), coin('33', '450000000')], suiMist: 1_000_000_000n }));
    expect(r.fee.paidWith).toBe('own');
    expect(r.text).toContain('22'.repeat(32));
    expect(r.text).toContain('33'.repeat(32)); // both small coins, merged
    expect(r.text).not.toContain(CETUS_IKA_SUI_POOL.slice(2));
  });
  test('no Ika transaction in the app looks for IKA on its own', () => {
    const ika = readFileSync(new URL('./ika.ts', import.meta.url), 'utf8');
    expect(ika).toContain('usdcSpareMicro: usdcHeld - ikaFee.usdcSpentMicro');
    expect(ika).not.toContain('holds no IKA');
    expect(ika.match(/ikaCoin: (?!ikaFee\.coin|fee\.coin)/g)).toBeNull();
  });
});
