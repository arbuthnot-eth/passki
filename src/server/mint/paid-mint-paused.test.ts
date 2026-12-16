import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import mintRoutes from './routes.js';
import { createPasskiMcpApp } from '../mcp.js';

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

test('the real MCP tool refuses too, and says it is paused', async () => {
  const mcp = createPasskiMcpApp();
  const call = async (body: unknown) => (await mcp.request('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).text();
  const out = await call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'passki_mint_quote', arguments: { name: 'zzqqxxtest123' } } });
  expect(out).toContain('paused');
  expect(out).not.toContain('payTo');
  expect(await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).toContain('PAUSED: paid SuiNS minting');
  expect(await (await mintRoutes.request('/x402-spec', {}, {} as never)).json()).toMatchObject({ paused: true });
});
