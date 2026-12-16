import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Transaction } from '@mysten/sui/transactions';
import { addUsdcToIkaSwap } from './client/ika-buy.js';
import { DEEPBOOK_PACKAGE, addDeepbookSwap } from './deepbook.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['src', 'packages', 'scripts'].flatMap((d) => readdirSync(root + d, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && /\.(ts|mjs)$/.test(e.name) && !e.name.endsWith('.test.ts') && !/node_modules|\/dist/.test(e.parentPath))
  .map((e) => `${e.parentPath}/${e.name}`));
// Versions DeepBook has switched off. Add the outgoing address here at each upgrade.
const SWITCHED_OFF = ['0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497', '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809'];

describe('DeepBook address', () => {
  test('no code calls a version DeepBook has switched off', () => {
    const hits = files.filter((f) => SWITCHED_OFF.some((a) => readFileSync(f, 'utf8').includes(a)));
    expect(hits.map((f) => f.slice(root.length))).toEqual([]);
  });
  test('the current address is written down exactly once', () => {
    const hits = files.filter((f) => readFileSync(f, 'utf8').includes(DEEPBOOK_PACKAGE));
    expect(hits.map((f) => f.slice(root.length))).toEqual(['src/deepbook.ts']);
  });
  test('every swap goes to it', () => {
    const targets = files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/`\$\{([\w.]+)\}::pool::swap_exact_(?:base_for_quote|quote_for_base)`/g)].map((m) => m[1]));
    expect(targets.length).toBeGreaterThan(5);
    expect([...new Set(targets)]).toEqual(['DEEPBOOK_PACKAGE']);
  });
  test('a built swap really calls it', () => {
    const tx = new Transaction();
    addUsdcToIkaSwap(tx, { usdcCoin: tx.object('0x5'), usdcInMicro: 1_000_000n, minIkaOutMist: 1n, owner: '0x1' });
    const pkgs = tx.getData().commands.flatMap((c) => (c.MoveCall?.module === 'pool' ? [c.MoveCall.package] : []));
    expect(pkgs).toEqual([DEEPBOOK_PACKAGE]);
  });
  test('selling and buying pick the right DeepBook function', () => {
    const tx = new Transaction();
    const p = { pool: '0x6', baseType: '0x2::sui::SUI', quoteType: '0x3::usdc::USDC', coin: tx.object('0x5'), minOut: 1n };
    addDeepbookSwap(tx, { ...p, sell: true });
    addDeepbookSwap(tx, { ...p, sell: false });
    expect(tx.getData().commands.flatMap((c) => (c.MoveCall?.module === 'pool' ? [c.MoveCall.function] : []))).toEqual(['swap_exact_base_for_quote', 'swap_exact_quote_for_base']);
  });
  test('IKA swaps in the wallet use DeepBook, not the Cetus version that was switched off', () => {
    const suins = readFileSync(`${root}src/suins.ts`, 'utf8');
    expect(suins.match(/CETUS_ROUTER/g)?.length).toBe(2); // the import and the fallback for less common coins
    expect(suins.match(/pool: IKA_USDC_POOL/g)?.length).toBe(2);
  });
});
