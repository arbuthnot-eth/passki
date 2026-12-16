import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Transaction } from '@mysten/sui/transactions';
import { addUsdcToIkaSwap } from './client/ika-buy.js';
import { DEEPBOOK_PACKAGE, addDeepbookSwap, quoteDeepbook } from './deepbook.js';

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
    expect(suins).toContain("plan('IKA', IKA_USDC_POOL");
    expect(suins).toContain('pool: IKA_USDC_POOL');
  });
});

describe('quoting a swap before anyone signs', () => {
  const u64s = (...n: bigint[]) => ({ returnValues: n.map((v) => ({ bcs: new Uint8Array(new BigUint64Array([v]).buffer) })) });
  const client = (baseOut: bigint, quoteOut: bigint, mid: bigint) => ({ core: { simulateTransaction: async () => ({ commandResults: [u64s(baseOut, quoteOut, 0n), u64s(mid)] }) } }) as never;
  const p = { pool: '0x6', baseType: '0x2::sui::SUI', quoteType: '0x3::usdc::USDC' };
  // Numbers from the live SUI/USDC pool on 2026-12-16: 5 SUI for 2.597980 USDC, mid price 0.530595.
  test('a fair price gives a floor 2% below the quote', async () => {
    const q = await quoteDeepbook(client(98_775_000n, 2_597_980n, 530_595n), { ...p, sell: true, amount: 5_000_000_000n });
    expect(q.out).toBe(2_597_980n);
    expect(q.minOut).toBe(2_546_020n);
    const b = await quoteDeepbook(client(9_400_000_000n, 9_327n, 530_500n), { ...p, sell: false, amount: 5_000_000n });
    expect(b.out).toBe(9_400_000_000n);
  });
  test('an amount the market will not fill is refused', async () => {
    await expect(quoteDeepbook(client(500_000_000n, 0n, 530_500n), { ...p, sell: true, amount: 500_000_000n })).rejects.toThrow('too small');
  });
  test('a swap that would lose more than 10% is refused, both ways', async () => {
    await expect(quoteDeepbook(client(0n, 2_300_000n, 530_595n), { ...p, sell: true, amount: 5_000_000_000n })).rejects.toThrow('13%');
    await expect(quoteDeepbook(client(8_000_000_000n, 0n, 530_500n), { ...p, sell: false, amount: 5_000_000n })).rejects.toThrow('lose');
  });
  test('losing 5% to 10% is refused only when it costs more than $5', async () => {
    // IKA on 2026-12-16: a thin market where 90 IKA (4 cents) sells 8% under the middle price.
    expect((await quoteDeepbook(client(9_900_000_000n, 33_440n, 452n), { ...p, sell: true, amount: 90_000_000_000n })).out).toBe(33_440n);
    await expect(quoteDeepbook(client(0n, 927_000_000n, 1_000_000_000n), { ...p, sell: true, amount: 1_000_000_000n })).rejects.toThrow('7%');
  });
  test('every swap a person signs has a real floor', () => {
    const convert = readFileSync(`${root}src/suins.ts`, 'utf8').split('export async function buildConsolidateToUsdcTx')[1].split('// ─── Multi-DEX NS Quote Racing')[0];
    expect(convert).not.toMatch(/DEEPBOOK_PACKAGE|minOut: [01]n/);
    const sweep = readFileSync(`${root}src/ski.ts`, 'utf8').split('sweepNsToCache: async')[1].split('Path 1')[0];
    expect(sweep).toContain('quoteDeepbook');
    expect(sweep).not.toContain('DEEPBOOK_PACKAGE');
  });
  test('converting SUI is never sent to the sponsor, who refuses it', () => {
    const convert = readFileSync(`${root}src/suins.ts`, 'utf8').split('export async function buildConsolidateToUsdcTx')[1];
    expect(convert).toContain('const sponsor = sui ? null : sponsorInfo');
  });
});
