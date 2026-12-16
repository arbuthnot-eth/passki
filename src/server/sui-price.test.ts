import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fetchSuiPriceUsd } from './sui-price.js';

const reply = (body: unknown, ok = true) => new Response(JSON.stringify(body), { status: ok ? 200 : 500 });
const fake = (f: (url: string) => Response) => (async (u: RequestInfo | URL) => f(String(u))) as typeof fetch;

describe('SUI price on the server', () => {
  test('uses any source that answers', async () => {
    expect(await fetchSuiPriceUsd(fake(u => new URL(u).hostname === 'api.coinbase.com' ? reply({ data: { amount: '0.53' } }) : reply({}, false)))).toBe(0.53);
    expect(await fetchSuiPriceUsd(fake(u => new URL(u).hostname === 'api.coingecko.com' ? reply({ sui: { usd: 0.52 } }) : reply({}, false)))).toBe(0.52);
  });
  test('says it does not know instead of guessing', async () => {
    expect(await fetchSuiPriceUsd(fake(() => reply({}, false)))).toBeNull();
    expect(await fetchSuiPriceUsd(fake(() => reply({ data: { amount: '0' }, sui: { usd: 'x' } })))).toBeNull();
  });
  test('no hardcoded price or refused Pyth feed on the server', () => {
    for (const f of ['./index.ts', './agents/treasury-agents.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toContain('0.87');
      expect(src).not.toContain('hermes.pyth.network');
    }
  });
});
