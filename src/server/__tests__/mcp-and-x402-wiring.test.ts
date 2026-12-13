import { describe, expect, it } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { createPasskiMcpApp, PASSKI_MCP_PROTOCOL_VERSION } from '../mcp.js';
import { createBraveSearchRouteApp } from '../brave-search-route.js';
import { formatStealthMetaAddress, CAIP2_BASE_MAINNET, CAIP2_SUI_MAINNET } from '../mint/x402-v2-stealth.js';
import mintRoutes from '../mint/routes.js';

function makeTestStealthMeta(): string {
  const spendPub = secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true);
  const viewPub = secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true);
  return formatStealthMetaAddress(spendPub, viewPub);
}

describe('Passki Streamable HTTP MCP (/mcp)', () => {
  const mcp = createPasskiMcpApp({
    resolveSuins: async (name) =>
      name === 'waap.sui'
        ? '0x2b3500000000000000000000000000000000000000000000000000000000ee28'
        : null,
    quoteMintFn: async (bareName, years = 1) => ({
      name: bareName,
      years,
      price_ns: '100',
      price_usdc: '5000000',
      buffer_usdc: '500000',
      total_usdc: '5500000',
      minimum_usdc: '5000000',
      display: {
        total: '$5.50',
        minimum_required: '$5.00',
      },
    }) as any,
  });

  it('serves GET / discovery metadata', async () => {
    const res = await mcp.request('https://passki.xyz/', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { protocolVersion: string; tools: Array<{ name: string }> };
    expect(body.protocolVersion).toBe(PASSKI_MCP_PROTOCOL_VERSION);
    expect(body.tools.map((t) => t.name)).toContain('brave_search_x402');
    expect(body.tools.map((t) => t.name)).toContain('passki_plan_brave_pay_sweep');
  });

  it('handles initialize and tools/list over JSON-RPC 2.0', async () => {
    const initRes = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe('passki-x402-mcp');

    const listRes = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.length).toBe(8);
    expect(listJson.result.tools.map((t) => t.name)).toContain('passki_mvr_resolve');
    expect(listJson.result.tools.map((t) => t.name)).toContain('passki_dwallet_quote');
  });

  it('passki_dwallet_quote returns the read-only cent-rounded price for all four chains', async () => {
    const call = async (args: Record<string, unknown>) => {
      const res = await mcp.request('https://passki.xyz/', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'passki_dwallet_quote', arguments: args } }),
      });
      return (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    };
    const ok = await call({ curve: 'ed25519' });
    const q = JSON.parse(ok.result.content[0].text);
    expect(q).toMatchObject({ ok: true, curve: 'ed25519', usdcAmount: '1.60', usdcAmountMicro: 1_600_000 });
    expect(Object.keys(q.chains)).toEqual(['sui', 'solana', 'base', 'ethereum']);
    expect((await call({ curve: 'p256' })).result.isError).toBe(true);
    expect(JSON.parse((await call({})).result.content[0].text).curve).toBe('secp256k1');
  });

  it('resolves SuiNS identity and parses Passki email identity', async () => {
    const res = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'passki_resolve_suins', arguments: { name: 'waap.sui' } },
      }),
    });
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(json.result.content[0].text);
    expect(parsed.resolved).toBe(true);
    expect(parsed.profileUrl).toBe('https://waap.passki.xyz/');
    expect(parsed.paidInbox).toBe('waap@passki.xyz');

    const emailRes = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'passki_email_identity', arguments: { email: 'alice+billing@passki.xyz' } },
      }),
    });
    const emailJson = (await emailRes.json()) as { result: { content: Array<{ text: string }> } };
    const idParsed = JSON.parse(emailJson.result.content[0].text);
    expect(idParsed.handle).toBe('alice');
    expect(idParsed.tag).toBe('billing');
    expect(idParsed.suiName).toBe('alice.sui');
  });

  it('plans an EIP-5564 stealth Brave Pay sweep and returns dual-rail mint quote', async () => {
    const stealthMeta = makeTestStealthMeta();
    const sweepRes = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'passki_plan_brave_pay_sweep',
          arguments: {
            availableUsdc: '5000000',
            destination: stealthMeta,
            network: CAIP2_BASE_MAINNET,
            resolvedFromName: 'brandon.brave',
          },
        },
      }),
    });
    const sweepJson = (await sweepRes.json()) as { result: { content: Array<{ text: string }> } };
    const plan = JSON.parse(sweepJson.result.content[0].text);
    expect(plan.shouldSweep).toBe(true);
    expect(plan.requiresServerPrivateKey).toBe(false);
    expect(plan.stealth?.schemeId).toBe(1);

    const quoteRes = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'passki_mint_quote', arguments: { name: 'passki', years: 1 } },
      }),
    });
    const quoteJson = (await quoteRes.json()) as { result: { content: Array<{ text: string }> } };
    const q = JSON.parse(quoteJson.result.content[0].text);
    expect(q.x402V2.x402Version).toBe(2);
    expect(q.x402V2.accepts.map((a: { network: string }) => a.network)).toEqual([
      CAIP2_BASE_MAINNET,
      CAIP2_SUI_MAINNET,
    ]);
  });

  it('returns keyless x402 Brave Search guidance when no server signer is attached', async () => {
    const res = await mcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'brave_search_x402', arguments: { query: 'SuiNS passkey SIP-9' } },
      }),
    });
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const out = JSON.parse(json.result.content[0].text);
    expect(out.status).toBe('x402_payer_required');
    expect(out.endpointUrl).toContain('https://search.agent.s.brave.app');
  });

  it('resolves MVR contract identifiers via passki_mvr_resolve', async () => {
    const mvrMcp = createPasskiMcpApp({
      resolveMvr: async (query, network) => ({
        query,
        network: network ?? 'mainnet',
        suiPackageId: '0x0000000000000000000000000000000000000000000000000000000000000002',
      }),
    });
    const res = await mvrMcp.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'passki_mvr_resolve', arguments: { query: '@suins/core', network: 'mainnet' } },
      }),
    });
    const json = (await res.json()) as { result: { content: Array<{ text: string }> } };
    const out = JSON.parse(json.result.content[0].text);
    expect(out.query).toBe('@suins/core');
    expect(out.suiPackageId).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('Keyless Brave Search x402 Gateway (/api/search/brave)', () => {
  const sampleChallenge = {
    x402Version: 2,
    error: 'Payment required',
    resource: { url: 'https://search.agent.s.brave.app/res/v1/llm/context?q=passki' },
    accepts: [
      {
        scheme: 'exact',
        network: CAIP2_BASE_MAINNET,
        amount: '5000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0xFFa76529d7e733C7671190b374819d8eDA2b9D04',
        maxTimeoutSeconds: 300,
      },
    ],
  };

  it('returns discovery metadata on GET / without query', async () => {
    const route = createBraveSearchRouteApp();
    const res = await route.request('https://passki.xyz/', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { keyless: boolean; upstream: string };
    expect(body.keyless).toBe(true);
    expect(body.upstream).toBe('https://search.agent.s.brave.app');
  });

  it('passes through live HTTP 402 PAYMENT-REQUIRED and decodes challenge JSON', async () => {
    const encoded = btoa(JSON.stringify(sampleChallenge));
    const mockFetch = (async () =>
      new Response(null, {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': encoded },
      })) as unknown as typeof fetch;

    const route = createBraveSearchRouteApp({ fetchFn: mockFetch });
    const res = await route.request('https://passki.xyz/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'passki', mode: 'llm-context', count: 3 }),
    });
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBe(encoded);
    const body = (await res.json()) as {
      status: number;
      challenge: { x402Version: number; accepts: Array<{ amount: string; payTo: string }> };
    };
    expect(body.status).toBe(402);
    expect(body.challenge.x402Version).toBe(2);
    expect(body.challenge.accepts[0].amount).toBe('5000');
    expect(body.challenge.accepts[0].payTo).toBe('0xFFa76529d7e733C7671190b374819d8eDA2b9D04');
  });

  it('forwards caller PAYMENT-SIGNATURE and returns normalized results + receipt', async () => {
    let seenSig = '';
    const receipt = btoa(
      JSON.stringify({
        success: true,
        network: CAIP2_BASE_MAINNET,
        transaction: '0xabc123',
        payer: '0x1111111111111111111111111111111111111111',
      }),
    );
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenSig = (init?.headers as Record<string, string>)['PAYMENT-SIGNATURE'] || '';
      return new Response(
        JSON.stringify({
          grounding: {
            generic: [
              {
                title: 'Passki — Sui Key-In',
                url: 'https://passki.xyz/',
                snippets: ['Keyless IKA 2PC-MPC and SIP-9 passkeys on Sui.'],
              },
            ],
          },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'PAYMENT-RESPONSE': receipt,
          },
        },
      );
    }) as unknown as typeof fetch;

    const route = createBraveSearchRouteApp({ fetchFn: mockFetch });
    const res = await route.request('https://passki.xyz/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'PAYMENT-SIGNATURE': 'signed-x402-v2-token',
      },
      body: JSON.stringify({ query: 'passki', mode: 'llm-context' }),
    });
    expect(seenSig).toBe('signed-x402-v2-token');
    expect(res.status).toBe(200);
    expect(res.headers.get('PAYMENT-RESPONSE')).toBe(receipt);
    const body = (await res.json()) as {
      ok: boolean;
      resultCount: number;
      results: Array<{ title: string; url: string }>;
      paymentReceipt: { success: boolean; transaction: string };
    };
    expect(body.ok).toBe(true);
    expect(body.resultCount).toBe(1);
    expect(body.results[0].url).toBe('https://passki.xyz/');
    expect(body.paymentReceipt.transaction).toBe('0xabc123');
  });
});

describe('Mint x402 v2 discovery routes', () => {
  it('exposes dual-rail x402 v2 spec on GET /x402-spec', async () => {
    const res = await mintRoutes.request('https://passki.xyz/x402-spec', { method: 'GET' }, {} as any);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      x402Version: number;
      v1FallbackSupported: boolean;
      rails: Array<{ network: string }>;
    };
    expect(body.x402Version).toBe(2);
    expect(body.v1FallbackSupported).toBe(true);
    expect(body.rails.map((r) => r.network)).toEqual([CAIP2_BASE_MAINNET, CAIP2_SUI_MAINNET]);
  });
});
