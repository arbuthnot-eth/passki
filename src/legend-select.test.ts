import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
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
  test('a passkey alias and the old login share an address: the one picked is selected', () => {
    const shared = [{ idx: 0, wallet: 'WaaP', addr: A }, { idx: 1, wallet: 'Passki PQ', addr: A }];
    expect(legendIdxForDisplayed(shared, A, 'Passki PQ')).toBe(1);
    expect(legendIdxForDisplayed(shared, A, 'WaaP')).toBe(0);
  });
  test('reopening the menu picks the last login used: address and wallet, then wallet, then address', () => {
    const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
    expect(ui).toContain('sameAddr.find(r => r.dataset.legendWallet === lastKeyin);');
    expect(ui).toContain('targetRow = byAddr || byName || sameAddr[0] || targetRow;');
  });
  test('a login that loads late and lands above the selected one does not take its highlight', () => {
    const late = [{ idx: 0, wallet: 'Passki PQ', addr: P }, { idx: 1, wallet: 'WaaP', addr: A }];
    expect(legendIdxForDisplayed(late.slice(1).map((r) => ({ ...r, idx: 0 })), A, 'WaaP')).toBe(0);
    expect(legendIdxForDisplayed(late, A, 'WaaP')).toBe(1);
    const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
    expect(ui).not.toContain('[data-legend-idx="${activeLegendIdx}"]'); // restoring by row number was the bug
    expect(ui).not.toContain('rows[activeLegendIdx]');
    expect(ui).toContain('selectedLogin.addr, selectedLogin.wallet');
  });
  test('a passkey picked last is selected again after a refresh', () => {
    const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
    const ski = read('./ski.ts');
    const reg = ski.indexOf('registerBravePasskeyWallet();');
    expect(reg).toBeGreaterThan(0);
    expect(reg).toBeLessThan(ski.indexOf('\ninitUI();')); // before the menu first draws
    expect(read('./ui.ts')).toContain('activateLegendRow(targetIdx, false)'); // the menu's own choice is not remembered
  });
  test('only the selected row looks selected', async () => {
    const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
    expect(css).not.toMatch(/\.ski-legend-row\.active\s*\{[^}]*background/); // .active used to stick to the last row hovered
    expect(css).toMatch(/\.ski-legend-row\[aria-selected="true"\]:focus-visible\s*\{[^}]*background:/);
    const { PASSKEY_WALLET_ICON_SVG } = await import('./brave-passkey.js');
    expect(PASSKEY_WALLET_ICON_SVG).not.toMatch(/<rect[^>]*stroke=/); // a blue frame reads as "selected"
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
