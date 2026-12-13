import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_MAX_PRICE, SUI_USDC_COIN, decodeX402Header, encodePaymentSignature, readPaymentRequired, readPaymentResponse,
  selectSuiPayment, suiAssetKind, x402Fetch, type X402Accept, type X402Choice,
} from './x402.js';
import { PasskiAgent } from './index.js';

const PAY_TO = '0x' + 'ab'.repeat(32);
const USDC = SUI_USDC_COIN['sui:mainnet'];
const b64 = (o: unknown) => btoa(JSON.stringify(o));
const usdcOpt = (amount = '25000', network = 'sui:mainnet'): X402Accept => ({ scheme: 'exact', network, amount, asset: network === 'sui:mainnet' ? USDC : SUI_USDC_COIN['sui:testnet'], payTo: PAY_TO });
const suiOpt = (amount = '1000000', network = 'sui:mainnet'): X402Accept => ({ scheme: 'exact', network, amount, asset: '0x2::sui::SUI', payTo: PAY_TO });

/** A tiny x402 server: 402 with PAYMENT-REQUIRED until a PAYMENT-SIGNATURE arrives; optional "not found yet" lag. */
function server(accepts: X402Accept[], o: { lag?: number; via?: 'header' | 'body' } = {}) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];
  let lag = o.lag ?? 0;
  const f = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ url, method: init.method ?? 'GET', headers, body: (init.body as string) ?? null });
    const sig = headers.get('payment-signature');
    if (!sig) {
      const req = { x402Version: 2, error: 'Payment required', accepts };
      return o.via === 'body'
        ? new Response(JSON.stringify(req), { status: 402, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 402, headers: { 'payment-required': b64(req) } });
    }
    if (lag-- > 0) return new Response(JSON.stringify({ error: 'Payment tx not found yet' }), { status: 402 });
    const p = decodeX402Header(sig)!;
    return new Response(JSON.stringify({ item: 'secret', paidWith: (p.payload as { digest: string }).digest }), {
      status: 200, headers: { 'payment-response': b64({ success: true, transaction: (p.payload as { digest: string }).digest, network: p.network }) },
    });
  }) as typeof fetch;
  return { calls, f };
}

describe('x402 parsing', () => {
  test('decodes base64 and base64url JSON headers, rejects junk', () => {
    expect(decodeX402Header(b64({ a: 1 }))).toEqual({ a: 1 });
    const url = btoa(JSON.stringify({ k: '??>>' })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodeX402Header(url)).toEqual({ k: '??>>' });
    expect(decodeX402Header('not base64 json')).toBeNull();
    expect(decodeX402Header(b64([1, 2]))).toBeNull();
    expect(decodeX402Header(null)).toBeNull();
  });

  test('reads requirements from the v2 PAYMENT-REQUIRED header, a JSON body, and v1 maxAmountRequired', async () => {
    const h = await readPaymentRequired(new Response('', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, accepts: [usdcOpt()] }) } }));
    expect(h).toMatchObject({ x402Version: 2, source: 'header', accepts: [{ amount: '25000', payTo: PAY_TO }] });
    const body = await readPaymentRequired(new Response(JSON.stringify({ accepts: [suiOpt()] }), { status: 402 }));
    expect(body).toMatchObject({ x402Version: 1, source: 'body' });
    const v1 = await readPaymentRequired(new Response(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'sui:mainnet', maxAmountRequired: '7', asset: USDC, payTo: PAY_TO }] }), { status: 402 }));
    expect(v1!.accepts[0].amount).toBe('7');
    expect(await readPaymentRequired(new Response('{}', { status: 200 }))).toBeNull();
    expect(await readPaymentRequired(new Response('nope', { status: 402 }))).toBeNull();
  });

  test('classifies Sui assets per network', () => {
    expect(suiAssetKind(USDC, 'sui:mainnet')).toBe('USDC');
    expect(suiAssetKind(USDC, 'sui:testnet')).toBeNull(); // mainnet coin offered on testnet: refuse
    expect(suiAssetKind('0x2::sui::SUI', 'sui:testnet')).toBe('SUI');
    expect(suiAssetKind('0x' + '0'.repeat(63) + '2::sui::SUI', 'sui:mainnet')).toBe('SUI');
    expect(suiAssetKind(USDC, 'eip155:8453')).toBeNull();
  });

  test('selects mainnet first, then USDC (or the preferred asset); ignores foreign chains and bad payTo', () => {
    const base: X402Accept = { scheme: 'exact', network: 'eip155:8453', amount: '1', asset: '0xusdc', payTo: '0x' + '1'.repeat(40) };
    const all = [base, suiOpt('5', 'sui:testnet'), suiOpt('9'), usdcOpt('3')];
    expect(selectSuiPayment(all)).toMatchObject({ kind: 'USDC', network: 'sui:mainnet', amount: 3n, coinType: USDC });
    expect(selectSuiPayment(all, { prefer: 'SUI' })).toMatchObject({ kind: 'SUI', amount: 9n, coinType: '0x2::sui::SUI' });
    expect(selectSuiPayment([suiOpt('5', 'sui:testnet'), usdcOpt('4', 'sui:testnet')])).toMatchObject({ kind: 'USDC', network: 'sui:testnet' });
    expect(selectSuiPayment([base, { ...usdcOpt(), payTo: 'brando' }, { ...usdcOpt(), scheme: 'upto' }])).toBeNull();
  });

  test('payment signature is the x402 v2 {digest} payload the Passki servers read', () => {
    expect(decodeX402Header(encodePaymentSignature({ network: 'sui:mainnet', digest: 'D1g' }))).toEqual({ x402Version: 2, scheme: 'exact', network: 'sui:mainnet', payload: { digest: 'D1g' } });
    expect(readPaymentResponse(new Response('', { headers: { 'x-payment-response': b64({ success: true }) } }))).toEqual({ success: true });
  });
});

describe('x402Fetch auto-pay', () => {
  test('402 → pays the USDC option once → retries with PAYMENT-SIGNATURE and returns the item + receipt', async () => {
    const { calls, f } = server([suiOpt(), usdcOpt('25000')]);
    const paid: X402Choice[] = [];
    const r = await x402Fetch('https://api.test/report', { method: 'POST', body: '{"q":1}', headers: { 'x-app': 'a' } }, {
      fetch: f, pay: async (c) => { paid.push(c); return 'DIGEST1'; },
    });
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ kind: 'USDC', amount: 25000n, payTo: PAY_TO });
    expect(r).toMatchObject({ status: 200, ok: true, data: { item: 'secret', paidWith: 'DIGEST1' }, paid: { digest: 'DIGEST1', asset: 'USDC', amount: '25000' }, receipt: { success: true, transaction: 'DIGEST1' } });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ method: 'POST', body: '{"q":1}' });
    expect(calls[1].headers.get('x-app')).toBe('a');
    expect(decodeX402Header(calls[1].headers.get('payment-signature'))).toMatchObject({ network: 'sui:mainnet', payload: { digest: 'DIGEST1' } });
  });

  test('retries while the server has not indexed the payment, without paying twice', async () => {
    const { calls, f } = server([usdcOpt()], { lag: 2, via: 'body' });
    let pays = 0;
    const r = await x402Fetch('https://api.test/x', {}, { fetch: f, pay: async () => { pays++; return 'D'; }, retryDelayMs: 1 });
    expect(r.status).toBe(200);
    expect(pays).toBe(1);
    expect(calls).toHaveLength(4);
  });

  test('free resources and non-x402 402s pass through without paying', async () => {
    let pays = 0;
    const pay = async () => { pays++; return 'D'; };
    const free = await x402Fetch('https://api.test/free', {}, { fetch: (async () => new Response('hello', { status: 200 })) as unknown as typeof fetch, pay });
    expect(free).toMatchObject({ status: 200, data: 'hello', paid: null });
    const odd = await x402Fetch('https://api.test/odd', {}, { fetch: (async () => new Response('{"msg":"pay me"}', { status: 402 })) as unknown as typeof fetch, pay });
    expect(odd).toMatchObject({ status: 402, paid: null });
    expect(pays).toBe(0);
  });

  test('refuses quotes over the per-request ceiling and non-Sui-only offers, before paying', async () => {
    let pays = 0;
    const pay = async () => { pays++; return 'D'; };
    const big = server([usdcOpt(String(DEFAULT_MAX_PRICE.USDC + 1n))]);
    await expect(x402Fetch('https://api.test/x', {}, { fetch: big.f, pay })).rejects.toThrow(/ceiling/);
    const ok = await x402Fetch('https://api.test/x', {}, { fetch: big.f, pay, maxPrice: { USDC: 5_000_000n } });
    expect(ok.status).toBe(200);
    const evm = server([{ scheme: 'exact', network: 'eip155:8453', amount: '1', asset: '0xusdc', payTo: '0x' + '1'.repeat(40) }]);
    await expect(x402Fetch('https://api.test/x', {}, { fetch: evm.f, pay })).rejects.toThrow(/No Sui USDC\/SUI payment option/);
    expect(pays).toBe(1);
  });
});

describe('PasskiAgent.fetch / payPerUse', () => {
  test('a named agent signs the payment header with X-Passki-* headers', async () => {
    const { calls, f } = server([usdcOpt()]);
    const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-x402-bot', parent: 'whelm.eth' });
    const r = await agent.fetch('https://api.test/x', {}, { fetch: f, pay: async () => 'DG' });
    expect(r.paid?.digest).toBe('DG');
    expect(calls[1].headers.get('x-passki-name')).toBe('zq-x402-bot');
    expect(calls[1].headers.get('x-passki-address')).toBe(agent.address);
    expect(calls[1].headers.get('x-passki-signature')).toBeTruthy();
  });

  test('payPerUse keeps its {status, data, digest} shape, prefers SUI and honors maxMist', async () => {
    const { f } = server([usdcOpt(), suiOpt('2000')]);
    const agent = PasskiAgent.generate();
    const seen: X402Choice[] = [];
    const r = await agent.payPerUse('https://api.test/lic', { fetch: f, pay: async (c) => { seen.push(c); return 'DS'; } });
    expect(r).toEqual({ status: 200, data: { item: 'secret', paidWith: 'DS' }, digest: 'DS' });
    expect(seen[0].kind).toBe('SUI');
    await expect(agent.payPerUse('https://api.test/lic', { fetch: f, maxMist: 1000n, pay: async () => 'X' })).rejects.toThrow(/ceiling/);
  });
});
