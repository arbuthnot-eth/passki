import { describe, expect, it } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { createPasskiMcpApp, PASSKI_MCP_PROTOCOL_VERSION } from '../mcp.js';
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
    expect(listJson.result.tools.length).toBe(5);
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
