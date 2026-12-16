import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import mintRoutes from './routes.js';

// Registration pays through a price feed that refuses us, so a buyer would pay and get no name.
describe('paid minting never asks for money it cannot honour', () => {
  for (const [method, path] of [['GET', '/quote/zzqqxxtest123'], ['POST', '/register/zzqqxxtest123?sui_target=0x1']] as const) {
    test(`${method} ${path.split('?')[0]} refuses before any payment`, async () => {
      const res = await mintRoutes.request(path, { method }, {} as never);
      expect(res.status).toBe(503);
      expect(res.headers.get('payment-required')).toBeNull();
      expect(await res.text()).not.toContain('payTo');
    });
  }
  test('the public directory does not list it', () => {
    expect(readFileSync(new URL('../index.ts', import.meta.url), 'utf8')).not.toContain("id: 'suins-mint-x402'");
  });
});
