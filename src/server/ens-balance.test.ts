import { describe, expect, test } from 'bun:test';
import { aggregateMultiChainBalances } from './ens-balance.js';

describe('Multi-chain .eth portfolio & stables aggregator', () => {
  test('sums SUI, ETH, Base, SOL, BTC and stables across all records', async () => {
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('coins.llama.fi')) {
        return new Response(JSON.stringify({
          coins: {
            'coingecko:sui': { price: 2 },
            'coingecko:ethereum': { price: 2000 },
            'coingecko:solana': { price: 100 },
            'coingecko:bitcoin': { price: 50000 },
          },
        }));
      }
      if (u.includes('graphql.mainnet.sui.io')) {
        return new Response(JSON.stringify({
          data: {
            address: {
              balances: {
                nodes: [
                  { coinType: { repr: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI' }, totalBalance: '10000000000' }, // 10 SUI = $20
                  { coinType: { repr: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC' }, totalBalance: '25000000' }, // $25 USDC
                  { coinType: { repr: '0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9::iusd::IUSD' }, totalBalance: '15000000000' }, // $15 iUSD (must be excluded)
                ],
              },
            },
          },
        }));
      }
      if (u.includes('ethereum-rpc.publicnode.com')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'eth_getBalance') {
          return new Response(JSON.stringify({ result: '0x' + (10n ** 16n).toString(16) })); // 0.01 ETH = $20
        }
        const to = String(body.params?.[0]?.to || '').toLowerCase();
        if (to === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') {
          return new Response(JSON.stringify({ result: '0x' + (30_000_000n).toString(16).padStart(64, '0') })); // $30 USDC
        }
        return new Response(JSON.stringify({ result: '0x' + '0'.repeat(64) }));
      }
      if (u.includes('mainnet.base.org')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'eth_getBalance') {
          return new Response(JSON.stringify({ result: '0x0' }));
        }
        return new Response(JSON.stringify({ result: '0x' + (12_500_000n).toString(16).padStart(64, '0') })); // $12.50 Base USDC
      }
      if (u.includes('solana.com')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.method === 'getBalance') {
          return new Response(JSON.stringify({ result: { value: 500_000_000 } })); // 0.5 SOL = $50
        }
        if (body.params?.[1]?.mint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') {
          return new Response(JSON.stringify({
            result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: 20 } } } } } }] },
          })); // $20 SOL USDC
        }
        return new Response(JSON.stringify({ result: { value: [] } }));
      }
      if (u.includes('mempool.space')) {
        return new Response(JSON.stringify({
          chain_stats: { funded_txo_sum: 200_000, spent_txo_sum: 0 }, // 0.002 BTC = $100
          mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0 },
        }));
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const res = await aggregateMultiChainBalances({
      ensName: 'brando-sui.passki.eth',
      sui: '0x' + '11'.repeat(32),
      eth: '0x9e825c8db5758a7b888d281b83e28792233a3314',
      sol: 'So11111111111111111111111111111111111111112',
      btc: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(res.ensName).toBe('brando-sui.passki.eth');
    // Stables (excluding iUSD): $25 Sui USDC + $30 ETH USDC + $12.50 Base USDC + $20 SOL USDC = $87.50
    expect(res.stablesUsd).toBe(87.5);
    // Native: $20 SUI + $20 ETH + $50 SOL + $100 BTC = $190
    expect(res.nativeUsd).toBe(190);
    // Total: $277.50
    expect(res.totalUsd).toBe(277.5);
    expect(res.chains.sui?.totalUsd).toBe(45);
    expect(res.chains.eth?.totalUsd).toBe(50);
    expect(res.chains.base?.totalUsd).toBe(12.5);
    expect(res.chains.sol?.totalUsd).toBe(70);
    expect(res.chains.btc?.totalUsd).toBe(100);
  });
});
