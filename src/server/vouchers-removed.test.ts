import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

const read = (p: string) => Bun.file(new URL(p, import.meta.url)).text();

describe('dWallet vouchers and the treasury that funded them are gone (owners pay for their own dWallets)', () => {
  test('server modules removed', () => {
    for (const f of ['./ika-voucher-routes.ts', './ika-treasury.ts']) expect(existsSync(new URL(f, import.meta.url))).toBe(false);
  });
  test('no /api/ika voucher, quote, redeem, fund, provision or create routes', async () => {
    const idx = await read('./index.ts');
    expect(idx).not.toContain('createIkaVoucherApp');
    for (const r of ["'/api/ika/fund'", "'/api/ika/provision'", "'/api/ika/create'"]) expect(idx).not.toContain(r);
  });
  test('gas sponsorship no longer has a voucher branch', async () => {
    const idx = await read('./index.ts');
    expect(idx).not.toContain('durableVoucherBackend');
    expect(idx).not.toContain('isIkaVoucherId');
  });
  test('the CCTP bridge never funds vouchers and Solana burns are paid by their owner', async () => {
    const b = await read('./cctp-v2.ts');
    expect(b).not.toMatch(/voucher/i);
    expect(b).not.toContain('SOLANA_SPONSOR_KEY');
  });
  test('no client, MCP or agent code calls the removed routes', async () => {
    const glob = new Bun.Glob('{src,packages}/**/*.{ts,mjs}');
    const bad: string[] = [];
    for await (const f of glob.scan('.')) {
      if (f.includes('node_modules') || f.endsWith('.test.ts') || f.includes('__tests__') || f.startsWith('src/server/')) continue;
      const t = await Bun.file(f).text();
      if (/\/api\/ika\/(voucher|quote|redeem|fund|provision|create)\b/.test(t) || /ikaPay=/.test(t)) bad.push(f);
    }
    expect(bad).toEqual([]);
  });
});
