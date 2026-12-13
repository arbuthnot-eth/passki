import { describe, expect, test } from 'bun:test';
import { legendIdxForDisplayed } from './legend-select.js';

const A = '0x' + '2b'.repeat(32);
const P = '0x' + 'b4'.repeat(32);
const rows = [
  { idx: 0, wallet: 'Passki', addr: P },
  { idx: 1, wallet: 'WaaP', addr: A },
  { idx: 2, wallet: 'WaaP', addr: '0x' + 'cc'.repeat(32) },
  { idx: 3, wallet: 'WaaP' },
];

describe('legend row selected = the wallet the card shows', () => {
  test('matches by displayed address, not the first row', () => {
    expect(legendIdxForDisplayed(rows, A, 'WaaP')).toBe(1);
  });
  test('address match ignores case and zero-padding', () => {
    expect(legendIdxForDisplayed(rows, '0x' + '2B'.repeat(32), 'WaaP')).toBe(1);
  });
  test('falls back to an address-less row of the same wallet', () => {
    expect(legendIdxForDisplayed(rows, '0x' + 'dd'.repeat(32), 'WaaP')).toBe(3);
  });
  test('no match → -1 (leave selection alone)', () => {
    expect(legendIdxForDisplayed(rows, '0x' + 'dd'.repeat(32), 'Slush')).toBe(-1);
  });
});
