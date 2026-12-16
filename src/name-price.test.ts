import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { canAffordMint, standardNamePriceUsd, suiToSwapForMint } from './name-price.js';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('what a name costs', () => {
  test('matches the SuiNS price list, without a discount we cannot give', () => {
    expect(standardNamePriceUsd('abc')).toBe(500);
    expect(standardNamePriceUsd('abcd')).toBe(100);
    expect(standardNamePriceUsd('abcde')).toBe(10);
    expect(standardNamePriceUsd('abc.sui')).toBe(500);
  });

  test('the discounted prices are gone from the app and server', () => {
    const ui = read('./ui.ts');
    expect(ui).not.toMatch(/\? 375|\? 75 : 7\.50|\?\? 7\.50|requiredUsd = 7\.50|>= 7\.75/);
    expect(ui).not.toContain("'ski:ns5-price'"); // a saved $7.50 would never be refreshed
    expect(read('./server/index.ts')).not.toContain('mintCostUsd = 7.50');
    const fn = read('./suins.ts').split('export async function fetchDomainPriceUsd')[1].split('\n}')[0];
    expect(fn).not.toContain('getCoinTypeDiscount');
  });
});

describe('who can afford to mint', () => {
  const at = (sui: number, usdc: number) => canAffordMint({ sui, usdc, suiPrice: 0.5, priceUsd: 10 });
  test('USDC covers it, with a little SUI for gas', () => {
    expect(at(0.1, 10)).toBe(true);
    expect(at(0.02, 10)).toBe(true); // no swap, so a small fee is enough
    expect(at(0, 10)).toBe(false);
    expect(at(0.04, 9.9)).toBe(false);
  });
  test('SUI covers it only with room for the swap', () => {
    expect(at(20, 0)).toBe(false); // exactly $10 of SUI is not enough
    expect(at(22, 0)).toBe(true);
  });
  test('USDC and SUI together cover it', () => {
    expect(at(11, 5)).toBe(true);
    expect(at(10, 5)).toBe(false);
  });
  test('a few cents short still needs a 1 SUI swap, because DeepBook fills nothing smaller', () => {
    expect(suiToSwapForMint(0.01, 0.5)).toBe(1.05);
    expect(suiToSwapForMint(0.53, 0.5255)).toBeCloseTo(1.15, 9); // 1.089 would fill only 1 SUI and fall short
    expect(at(1, 9.99)).toBe(false);
    expect(at(1.1, 9.99)).toBe(true);
  });
  test('the MINT button is worked out again when balances arrive', () => {
    const ui = read('./ui.ts');
    expect(ui).toContain("if (app.usd != null) window.dispatchEvent(new Event('ski:balance-updated'));");
    expect(ui.split("window.addEventListener('ski:balance-updated'")[1].slice(0, 400)).toContain('_updateIdleStatus()');
  });
  test('an unknown SUI price counts SUI as nothing', () => {
    expect(canAffordMint({ sui: 1000, usdc: 0, suiPrice: null, priceUsd: 10 })).toBe(false);
  });
  test('NS is never counted at the price of a name', () => {
    expect(read('./ui.ts')).not.toContain('(app.nsBalance ?? 0) * (nsPriceUsd ?? 0)');
  });
});
