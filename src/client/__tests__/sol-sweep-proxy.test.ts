import { test, expect } from 'bun:test';
import { createSolSweepReader } from '../sol-sweep.js';

// api.mainnet-beta.solana.com answers browsers with 403; the Worker's /api/sol-rpc proxy (Helius) does not.
test('the sweep reader talks to the same-origin Solana proxy by default', async () => {
  const urls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (u: string) => { urls.push(String(u)); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: 5 } })); }) as never;
  try { expect(await createSolSweepReader().lamports('GcSoPa7phzocVtZYy7NrWJVxnnbo6p8KTrztghKusNQr')).toBe(5n); }
  finally { globalThis.fetch = orig; }
  expect(urls).toEqual(['/api/sol-rpc']);
});
