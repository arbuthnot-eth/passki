import { describe, expect, test } from 'bun:test';
import { SEND_COIN_TYPES, sendBaseUnits } from './send-units.js';

describe('Send sheet amounts', () => {
  test('5 USDC is 5 USDC, not 5,000 (USDC has 6 decimals)', () => {
    expect(sendBaseUnits(SEND_COIN_TYPES.USDC, 5)).toBe(5_000_000n);
    expect(sendBaseUnits(SEND_COIN_TYPES.USDC, '0.01')).toBe(10_000n);
  });
  test('SUI and WAL have 9 decimals; the short and long SUI types match', () => {
    for (const c of ['SUI', 'WAL'] as const) expect(sendBaseUnits(SEND_COIN_TYPES[c], 5)).toBe(5_000_000_000n);
    expect(sendBaseUnits('0x' + '2'.padStart(64, '0') + '::sui::SUI', 1)).toBe(1_000_000_000n);
  });
  test('amounts are exact, with no floating-point loss', () => {
    expect(sendBaseUnits(SEND_COIN_TYPES.USDC, 1.005)).toBe(1_005_000n); // 1.005 * 1e6 floors to 1004999
    expect(sendBaseUnits(SEND_COIN_TYPES.SUI, 0.000000001)).toBe(1n);
  });
  test('amounts people really type, like .5 and 5., are accepted', () => {
    expect(sendBaseUnits(SEND_COIN_TYPES.USDC, '.5')).toBe(500_000n);
    expect(sendBaseUnits(SEND_COIN_TYPES.USDC, '5.')).toBe(5_000_000n);
    for (const a of ['.', '', '1.2.3', '1e3']) expect(() => sendBaseUnits(SEND_COIN_TYPES.USDC, a)).toThrow();
  });
  test('an unknown coin is refused unless its decimals are given', () => {
    expect(() => sendBaseUnits('0xabc::x::X', 5)).toThrow(/decimals/);
    expect(sendBaseUnits('0xabc::x::X', 5, 2)).toBe(500n);
  });
  test('zero, negative and too-precise amounts are refused', () => {
    for (const a of [0, -1, NaN, Infinity, '0.0000001']) expect(() => sendBaseUnits(SEND_COIN_TYPES.USDC, a)).toThrow();
  });
  test('iUSD is not offered: it cannot reliably be cashed out', async () => {
    expect(Object.keys(SEND_COIN_TYPES)).toEqual(['SUI', 'WAL', 'USDC']);
    expect(await Bun.file(new URL('../ui.ts', import.meta.url)).text()).not.toContain('data-coin="IUSD"');
  });
});
