import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SUI_USD_PRICE_TTL_MS, enforceUsdCap, fetchSuiUsdPrice, formatPaymentAmountUsd, formatSuiAmount, formatUsd,
  formatUsdcAmount, normalizeMaxPriceUsd, resetSuiUsdPriceCache, suiMistToUsd, usdAmountInfo, usdAssetKind,
  usdToSuiMist, usdToUsdcBaseUnits, usdcBaseUnitsToUsd,
} from './usd.js';
import { SUI_USDC_COIN, x402Fetch, type X402Accept } from './x402.js';
import { BASE_NETWORKS, evmAccountFromPrivateKey, x402FetchMultiChain } from './x402-evm.js';
import { PasskiAgent } from './index.js';
import { createAgentMcpServer } from './mcp.js';

const PAY_TO = '0x' + 'ab'.repeat(32);
const b64 = (o: unknown) => btoa(JSON.stringify(o));
const usdcOpt = (amount: string): X402Accept => ({ scheme: 'exact', network: 'sui:mainnet', amount, asset: SUI_USDC_COIN['sui:mainnet'], payTo: PAY_TO });
const suiOpt = (amount: string): X402Accept => ({ scheme: 'exact', network: 'sui:mainnet', amount, asset: '0x2::sui::SUI', payTo: PAY_TO });
const baseOpt = (amount: string): X402Accept => ({ scheme: 'exact', network: 'eip155:8453', amount, asset: BASE_NETWORKS['eip155:8453'].usdc, payTo: '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d' });

function server(accepts: X402Accept[]) {
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!(headers.get('payment-signature') ?? headers.get('x-payment'))) {
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, error: 'Payment required', accepts }) } });
    }
    return new Response(JSON.stringify({ item: 'secret' }), { status: 200 });
  }) as typeof fetch;
  return f;
}

const priceFetch = (amount: string, counter = { n: 0 }) => (async () => { counter.n++; return new Response(JSON.stringify({ data: { amount, base: 'SUI', currency: 'USD' } }), { status: 200 }); }) as typeof fetch;

beforeEach(() => resetSuiUsdPriceCache());
afterEach(() => resetSuiUsdPriceCache());

describe('formatUsd', () => {
  test('formats zero, cents and whole dollars with two decimals', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.25)).toBe('$0.25');
    expect(formatUsd(1)).toBe('$1.00');
    expect(formatUsd(0.01)).toBe('$0.01');
    expect(formatUsd(12.5)).toBe('$12.50');
    expect(formatUsd(1234.5)).toBe('$1,234.50');
  });
  test('keeps significant decimals of sub-cent micropayments without scientific notation or noise', () => {
    expect(formatUsd(0.00065)).toBe('$0.00065');
    expect(formatUsd(0.003)).toBe('$0.003');
    expect(formatUsd(0.005)).toBe('$0.005');
    expect(formatUsd(0.0029785)).toBe('$0.0029785');
    expect(formatUsd(1e-7)).toBe('$0.0000001');
    expect(formatUsd(5e-7)).toBe('$0.0000005');
    expect(formatUsd(0.1 + 0.2)).toBe('$0.30');
    expect(formatUsd(0.005 * 0.5957)).toBe('$0.0029785');
    expect(formatUsd(1e-7)).not.toContain('e');
  });
  test('negative amounts and invalid input', () => {
    expect(formatUsd(-0.003)).toBe('-$0.003');
    expect(() => formatUsd(NaN)).toThrow();
    expect(() => formatUsd(Infinity)).toThrow();
  });
});

describe('USDC <-> USD conversions', () => {
  test('exact 6-decimal conversion both ways', () => {
    expect(usdcBaseUnitsToUsd(250000n)).toBe(0.25);
    expect(usdcBaseUnitsToUsd('5000')).toBe(0.005);
    expect(usdcBaseUnitsToUsd(1n)).toBe(0.000001);
    expect(usdcBaseUnitsToUsd(0n)).toBe(0);
    expect(usdToUsdcBaseUnits(0.25)).toBe(250000n);
    expect(usdToUsdcBaseUnits('0.005')).toBe(5000n);
    expect(usdToUsdcBaseUnits(0.000001)).toBe(1n);
    expect(usdToUsdcBaseUnits('$1.00')).toBe(1000000n);
    expect(usdToUsdcBaseUnits(0.1 + 0.2)).toBe(300000n);
    expect(usdToUsdcBaseUnits(0)).toBe(0n);
    expect(formatUsdcAmount(250000n)).toBe('0.25');
  });
  test('rejects negative, NaN, Infinity, junk and sub-micro precision', () => {
    for (const bad of [-1, -0.01, NaN, Infinity, -Infinity]) expect(() => usdToUsdcBaseUnits(bad)).toThrow();
    for (const bad of ['-1', 'abc', '', '1e-3', '0x10']) expect(() => usdToUsdcBaseUnits(bad)).toThrow();
    expect(() => usdToUsdcBaseUnits(0.0000001)).toThrow(/decimal/);
    expect(() => usdcBaseUnitsToUsd(-1n)).toThrow();
    expect(() => usdcBaseUnitsToUsd('1.5')).toThrow();
  });
});

describe('SUI <-> USD conversions', () => {
  test('MIST to USD and back (floor)', () => {
    expect(suiMistToUsd(5_000_000n, 0.6)).toBeCloseTo(0.003, 12);
    expect(suiMistToUsd('1000000000', 0.5949)).toBeCloseTo(0.5949, 12);
    expect(usdToSuiMist(0.003, 0.6)).toBe(5_000_000n);
    expect(usdToSuiMist('0.6', 0.6)).toBe(1_000_000_000n);
    expect(usdToSuiMist(0.001, 0.3)).toBe(3_333_333n); // floor
    expect(formatSuiAmount(5_000_000n)).toBe('0.005');
  });
  test('rejects bad inputs and prices', () => {
    expect(() => suiMistToUsd(-1n, 0.6)).toThrow();
    expect(() => suiMistToUsd(1n, 0)).toThrow();
    expect(() => suiMistToUsd(1n, NaN)).toThrow();
    expect(() => usdToSuiMist(-1, 0.6)).toThrow();
    expect(() => usdToSuiMist(NaN, 0.6)).toThrow();
    expect(() => usdToSuiMist(1, Infinity)).toThrow();
    expect(() => usdToSuiMist(1, -0.5)).toThrow();
  });
});

describe('formatPaymentAmountUsd', () => {
  test('USDC is exact $, SUI shows ~$ when the price is known, native otherwise', () => {
    expect(formatPaymentAmountUsd({ asset: 'USDC', amount: 5000n })).toBe('$0.005 USDC');
    expect(formatPaymentAmountUsd({ asset: SUI_USDC_COIN['sui:mainnet'], amount: '250000' })).toBe('$0.25 USDC');
    expect(formatPaymentAmountUsd({ asset: BASE_NETWORKS['eip155:8453'].usdc, amount: '10000' })).toBe('$0.01 USDC');
    expect(formatPaymentAmountUsd({ asset: 'SUI', amount: 5_000_000n, suiUsdPrice: 0.6 })).toBe('~$0.003 (0.005 SUI)');
    expect(formatPaymentAmountUsd({ asset: '0x2::sui::SUI', amount: '5000000', suiUsdPrice: 0.5949 })).toBe('~$0.0029745 (0.005 SUI)');
    expect(formatPaymentAmountUsd({ asset: 'SUI', amount: 5_000_000n })).toBe('0.005 SUI');
    expect(formatPaymentAmountUsd({ asset: 'SUI', amount: 5_000_000n, suiUsdPrice: null })).toBe('0.005 SUI');
  });
  test('classifies assets', () => {
    expect(usdAssetKind('USDC')).toBe('USDC');
    expect(usdAssetKind('SUI')).toBe('SUI');
    expect(usdAssetKind('0x2::sui::SUI')).toBe('SUI');
    expect(usdAssetKind(SUI_USDC_COIN['sui:testnet'])).toBe('USDC');
    expect(usdAssetKind('0xabc::foo::BAR')).toBeNull();
  });
});

describe('fetchSuiUsdPrice', () => {
  test('reads Coinbase spot and caches for 60 s', async () => {
    const c = { n: 0 };
    const f = priceFetch('0.5949', c);
    let t = 1_000_000;
    expect(await fetchSuiUsdPrice(f, { now: () => t })).toBe(0.5949);
    t += SUI_USD_PRICE_TTL_MS - 1;
    expect(await fetchSuiUsdPrice(f, { now: () => t })).toBe(0.5949);
    expect(c.n).toBe(1);
    t += 2;
    expect(await fetchSuiUsdPrice(priceFetch('0.61', c), { now: () => t })).toBe(0.61);
    expect(c.n).toBe(2);
  });
  test('returns null (never throws) on network error, HTTP error, junk or bad price', async () => {
    expect(await fetchSuiUsdPrice((async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
    expect(await fetchSuiUsdPrice((async () => new Response('nope', { status: 503 })) as unknown as typeof fetch)).toBeNull();
    expect(await fetchSuiUsdPrice((async () => new Response('not json', { status: 200 })) as unknown as typeof fetch)).toBeNull();
    expect(await fetchSuiUsdPrice((async () => new Response(JSON.stringify({ data: { amount: '0' } }), { status: 200 })) as unknown as typeof fetch)).toBeNull();
    expect(await fetchSuiUsdPrice((async () => new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch)).toBeNull();
  });
  test('times out a hanging feed', async () => {
    const hang = ((_u: string, init?: RequestInit) => new Promise((_res, rej) => { init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))); })) as unknown as typeof fetch;
    const start = Date.now();
    expect(await fetchSuiUsdPrice(hang, { timeoutMs: 30 })).toBeNull();
    expect(Date.now() - start).toBeLessThan(2000);
  });
  test('failures are not cached', async () => {
    expect(await fetchSuiUsdPrice((async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
    expect(await fetchSuiUsdPrice(priceFetch('0.5'))).toBe(0.5);
  });
});

describe('enforceUsdCap', () => {
  test('USDC exact $ cap: pass and reject', async () => {
    await enforceUsdCap({ asset: 'USDC', amount: 5000n, maxPriceUsd: 0.005 });
    await enforceUsdCap({ asset: 'USDC', amount: 4999n, maxPriceUsd: 0.005 });
    await expect(enforceUsdCap({ asset: 'USDC', amount: 5001n, maxPriceUsd: 0.005 })).rejects.toThrow(/over the USD ceiling of \$0\.005/);
    await enforceUsdCap({ asset: 'USDC', amount: 10n ** 12n, maxPriceUsd: undefined });
  });
  test('SUI $ cap with live price: pass and reject', async () => {
    // 0.005 SUI at $0.60 = $0.003
    expect(await enforceUsdCap({ asset: 'SUI', amount: 5_000_000n, maxPriceUsd: 0.003, getSuiUsdPrice: async () => 0.6 })).toBe(0.6);
    await expect(enforceUsdCap({ asset: 'SUI', amount: 5_000_000n, maxPriceUsd: 0.0029, getSuiUsdPrice: async () => 0.6 })).rejects.toThrow(/over the USD ceiling/);
    await expect(enforceUsdCap({ asset: '0x2::sui::SUI', amount: 5_000_001n, maxPriceUsd: 0.003, suiUsdPrice: 0.6 })).rejects.toThrow(/over the USD ceiling/);
  });
  test('SUI $ cap fails closed when the price feed is unreachable', async () => {
    await expect(enforceUsdCap({ asset: 'SUI', amount: 1n, maxPriceUsd: 1, getSuiUsdPrice: async () => null })).rejects.toMatchObject({ code: 'usd_price_unavailable' });
    await expect(enforceUsdCap({ asset: 'SUI', amount: 1n, maxPriceUsd: 1, getSuiUsdPrice: async () => { throw new Error('x'); } })).rejects.toThrow();
  });
  test('validates maxPriceUsd', () => {
    expect(normalizeMaxPriceUsd(undefined)).toBeUndefined();
    expect(normalizeMaxPriceUsd(0.01)).toBe(0.01);
    expect(normalizeMaxPriceUsd('0.01')).toBe(0.01);
    for (const bad of [-1, NaN, Infinity, 'abc']) expect(() => normalizeMaxPriceUsd(bad)).toThrow();
  });
});

describe('usdAmountInfo', () => {
  test('USDC exact, SUI approximate, missing price omitted', async () => {
    expect(await usdAmountInfo('USDC', '5000')).toEqual({ amountUsd: 0.005, amountUsdFormatted: '$0.005' });
    expect(await usdAmountInfo('SUI', '5000000', { suiUsdPrice: 0.6 })).toEqual({ amountUsd: 0.003, amountUsdFormatted: '~$0.003' });
    expect(await usdAmountInfo('SUI', '5000000', { getSuiUsdPrice: async () => null })).toEqual({});
    expect(await usdAmountInfo('weird', '1')).toEqual({});
  });
});

describe('x402 USD ceilings and $ results', () => {
  const pay = async () => 'DIGEST';
  test('Sui USDC x402 enforces maxPriceUsd exactly', async () => {
    const ok = await x402Fetch('https://x.test/a', {}, { fetch: server([usdcOpt('5000')]), pay, maxPriceUsd: 0.005 });
    expect(ok.status).toBe(200);
    await expect(x402Fetch('https://x.test/a', {}, { fetch: server([usdcOpt('5001')]), pay, maxPriceUsd: 0.005 })).rejects.toThrow(/USD ceiling/);
  });
  test('SUI x402 enforces maxPriceUsd via the SUI/USD price and fails closed without it', async () => {
    let paid = 0;
    const countingPay = async () => { paid++; return 'D'; };
    const ok = await x402Fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: countingPay, maxPriceUsd: 0.003, getSuiUsdPrice: async () => 0.6 });
    expect(ok.status).toBe(200);
    await expect(x402Fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: countingPay, maxPriceUsd: 0.002, getSuiUsdPrice: async () => 0.6 })).rejects.toThrow(/USD ceiling/);
    await expect(x402Fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: countingPay, maxPriceUsd: 0.002, getSuiUsdPrice: async () => null })).rejects.toThrow(/could not be fetched/);
    expect(paid).toBe(1);
  });
  test('without maxPriceUsd a SUI payment never consults the price feed for the ceiling', async () => {
    let lookups = 0;
    const r = await x402Fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay, getSuiUsdPrice: async () => { lookups++; return null; } });
    expect(r.status).toBe(200);
    expect(lookups).toBe(0);
  });
  test('Base EIP-3009 x402 enforces maxPriceUsd exactly', async () => {
    const evmAccount = evmAccountFromPrivateKey('0x' + '11'.repeat(32));
    const ok = await x402FetchMultiChain('https://x.test/a', {}, { fetch: server([baseOpt('5000')]), pay, evmAccount, preferNetwork: 'base', maxPriceUsd: 0.005 });
    expect(ok.status).toBe(200);
    expect(ok.paid).toMatchObject({ rail: 'base-eip3009', amount: '5000' });
    await expect(x402FetchMultiChain('https://x.test/a', {}, { fetch: server([baseOpt('6000')]), pay, evmAccount, preferNetwork: 'base', maxPriceUsd: 0.005 })).rejects.toThrow(/USD ceiling/);
  });
  test('Base payments report progress through onPaying when onPayingBase is absent', async () => {
    const evmAccount = evmAccountFromPrivateKey('0x' + '11'.repeat(32));
    const seen: string[] = [];
    await x402FetchMultiChain('https://x.test/a', {}, { fetch: server([baseOpt('5000')]), pay, evmAccount, preferNetwork: 'base', onPaying: (c) => { seen.push(c.kind + ':' + c.network); } });
    expect(seen).toEqual(['USDC:eip155:8453']);
  });
});

describe('PasskiAgent + MCP maxPriceUsd wiring and $ results', () => {
  const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-usd-bot' });
  test('agent.fetch attaches amountUsd for USDC and SUI, and enforces maxPriceUsd', async () => {
    const usdc = await agent.fetch('https://x.test/a', {}, { fetch: server([usdcOpt('5000')]), pay: async () => 'D' });
    expect(usdc.paid).toMatchObject({ amount: '5000', amountUsd: 0.005, amountUsdFormatted: '$0.005' });
    const sui = await agent.fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: async () => 'D', getSuiUsdPrice: async () => 0.6 });
    expect(sui.paid).toMatchObject({ asset: 'SUI', amountUsd: 0.003, amountUsdFormatted: '~$0.003' });
    const suiNoPrice = await agent.fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: async () => 'D', getSuiUsdPrice: async () => null });
    expect(suiNoPrice.paid?.amountUsd).toBeUndefined();
    expect(suiNoPrice.status).toBe(200);
    await expect(agent.fetch('https://x.test/a', {}, { fetch: server([usdcOpt('20000')]), pay: async () => 'D', maxPriceUsd: 0.01 })).rejects.toThrow(/USD ceiling of \$0\.01/);
    await expect(agent.fetch('https://x.test/a', {}, { fetch: server([suiOpt('5000000')]), pay: async () => 'D', maxPriceUsd: 0.01, getSuiUsdPrice: async () => null })).rejects.toThrow(/could not be fetched/);
    await expect(agent.fetch('https://x.test/a', {}, { fetch: server([usdcOpt('1')]), pay: async () => 'D', maxPriceUsd: -1 })).rejects.toThrow(/maxPriceUsd/);
  });
  test('agent.fetchWithSuiPay passes maxPriceUsd through to the x402 fallback and attaches $', async () => {
    const r = await agent.fetchWithSuiPay('https://x.test/a', {}, { fetch: server([usdcOpt('5000')]), pay: async () => 'D', suipay: {} });
    expect(r.paid).toMatchObject({ amountUsdFormatted: '$0.005' });
    await expect(agent.fetchWithSuiPay('https://x.test/a', {}, { fetch: server([usdcOpt('5000')]), pay: async () => 'D', maxPriceUsd: 0.001 })).rejects.toThrow(/USD ceiling/);
  });
  test('MCP tools advertise and enforce maxPriceUsd', async () => {
    const srv = createAgentMcpServer(agent, { fetch: server([usdcOpt('5000')]), pay: async () => 'D' });
    const list = await srv.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (list!.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> }).tools;
    expect(tools.find((t) => t.name === 'passki_x402_fetch')!.inputSchema.properties.maxPriceUsd).toBeDefined();
    expect(tools.find((t) => t.name === 'passki_suipay_fetch')!.inputSchema.properties.maxPriceUsd).toBeDefined();
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await srv.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
      const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: !!result.isError, text: result.content[0].text };
    };
    const ok = await call('passki_x402_fetch', { url: 'https://x.test/a', maxPriceUsd: 0.005 });
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.text).paid).toMatchObject({ amountUsd: 0.005, amountUsdFormatted: '$0.005' });
    const over = await call('passki_x402_fetch', { url: 'https://x.test/a', maxPriceUsd: 0.004 });
    expect(over.isError).toBe(true);
    expect(over.text).toMatch(/USD ceiling/);
    const bad = await call('passki_x402_fetch', { url: 'https://x.test/a', maxPriceUsd: -1 });
    expect(bad.isError).toBe(true);
    const sp = await call('passki_suipay_fetch', { url: 'https://x.test/a', maxPriceUsd: 0.004 });
    expect(sp.isError).toBe(true);
    expect(sp.text).toMatch(/USD ceiling/);
  });
});

describe('CLI --max-price-usd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'passki-agent-usd-'));
  test('rejects a malformed --max-price-usd and documents the flag in help', () => {
    const cli = join(import.meta.dir, 'cli.ts');
    const env = { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' };
    Bun.spawnSync([process.execPath, cli, 'init', 'zq-usd-cli', '--dev', '--no-claim'], { env });
    const bad = Bun.spawnSync([process.execPath, cli, 'fetch', 'zq-usd-cli', 'http://127.0.0.1:9/x', '--max-price-usd', 'abc'], { env });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toMatch(/--max-price-usd must be a dollar amount/);
    const help = Bun.spawnSync([process.execPath, cli, 'help'], { env });
    expect(help.stdout.toString() + help.stderr.toString()).toContain('--max-price-usd');
    rmSync(dir, { recursive: true, force: true });
  });
});
