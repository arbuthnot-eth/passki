import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SUI_TYPE, USDC_TYPE, canSwap, runSwap, swapAmount } from './swap-button.js';

const funds = { sui: 134.67, usdc: 0.509452, suiPrice: 0.56 };

describe('SWAP button', () => {
  test('turns dollars into the exact amount to sell', () => {
    expect(Number(swapAmount(SUI_TYPE, 5.6, funds)) / 1e9).toBeCloseTo(10, 6);
    expect(swapAmount(USDC_TYPE, 0.29, funds)).toBe(290_000n);
  });
  test('never sells more than the wallet has, and says what it could', () => {
    expect(swapAmount(USDC_TYPE, 0.51, funds)).toBe(509_452n);
    expect(() => swapAmount(USDC_TYPE, 6, funds)).toThrow('up to $0.50 of USDC');
    expect(() => swapAmount(SUI_TYPE, 80, funds)).toThrow('up to $75.41 of SUI');
    expect(() => swapAmount(SUI_TYPE, 1, { ...funds, suiPrice: 0 })).toThrow('loading');
    for (const bad of [0, -1, NaN]) expect(() => swapAmount(SUI_TYPE, bad, funds)).toThrow('Enter an amount');
  });
  test('only SUI and USDC', () => {
    expect(canSwap(SUI_TYPE, USDC_TYPE)).toBe(true);
    expect(canSwap(USDC_TYPE, SUI_TYPE)).toBe(true);
    expect(canSwap(SUI_TYPE, SUI_TYPE)).toBe(false);
    expect(canSwap('0x1::ika::IKA', USDC_TYPE)).toBe(false);
  });

  const go = (over: Record<string, unknown> = {}) => {
    const seen = { built: [] as bigint[], asked: '', signed: 0 };
    const done = runSwap({
      from: SUI_TYPE, to: USDC_TYPE, usd: 5.61, funds,
      build: async (a) => { seen.built.push(a); return { txBytes: new Uint8Array([1]), minOut: 5_469_999n }; },
      confirm: (q) => { seen.asked = q; return true; },
      signAndExecute: async () => { seen.signed++; return { digest: 'D' }; },
      lookup: async () => 'success', ...over,
    });
    return { seen, done };
  };
  test('asks with the real numbers, signs once', async () => {
    const r = go();
    expect(await r.done).toBe('Converted 10.0178 SUI to USDC \u2713');
    expect(r.seen.asked).toContain('Convert up to 10.0178 SUI?');
    expect(r.seen.asked).toContain('at least 5.46 USDC');
    expect(r.seen.signed).toBe(1);
  });
  test('saying no signs nothing', async () => {
    const r = go({ confirm: () => false });
    expect(await r.done).toBeNull();
    expect(r.seen.signed).toBe(0);
  });
  test('a swap that failed on Sui is not reported as done', async () => {
    await expect(go({ lookup: async () => 'failed' }).done).rejects.toThrow('failed on Sui');
  });
  test('the button is connected, before the check that refuses your own address', () => {
    const ui = readFileSync(new URL('../ui.ts', import.meta.url), 'utf8');
    const swap = ui.indexOf("if (_btnText === 'SWAP')");
    expect(swap).toBeGreaterThan(0);
    expect(swap).toBeLessThan(ui.indexOf('s your own address'));
  });
});
