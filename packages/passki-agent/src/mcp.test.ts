import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { AGENT_MCP_TOOLS, createAgentMcpServer } from './mcp.js';
import { SUI_USDC_COIN, decodeX402Header, type X402Choice } from './x402.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-mcp-bot', parent: 'whelm.eth' });

async function call(server: ReturnType<typeof createAgentMcpServer>, name: string, args: Record<string, unknown> = {}) {
  const res = await server.handleJsonRpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
  const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: !!result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
}

describe('passki-agent MCP server', () => {
  test('initialize + tools/list advertise the agent tools', async () => {
    const s = createAgentMcpServer(agent);
    const init = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect((init!.result as { serverInfo: { name: string } }).serverInfo.name).toBe('@passki/agent');
    const list = await s.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = (list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toEqual(['passki_memory_key', 'passki_remember', 'passki_recall', 'passki_agent_whoami', 'passki_sign_in', 'passki_sign_in_challenge', 'passki_verify_sign_in', 'passki_inbox_pay', 'passki_x402_fetch', 'passki_suipay_fetch', 'passki_suipay_stealth_address', 'passki_suipay_create_grant', 'passki_suipay_grant_status', 'passki_agent_vault_status', 'passki_verify_receipt', 'passki_receipt_batch_status', 'passki_flush_receipt_batch', 'passki_doctor', 'passki_kya_sign_request', 'passki_dwallet_sign', 'passki_dwallet_fetch', 'passki_human_request', 'passki_human_status', 'passki_agent_card_status', 'passki_dispute_open', 'passki_dispute_status', 'passki_stealth_address', 'passki_anchor_stealth_receipts', 'passki_stealth_receipt_reveal', 'passki_verify_stealth_disclosure', 'passki_search_capabilities', 'passki_execute_capability']);
    expect(AGENT_MCP_TOOLS.find((t) => t.name === 'passki_sign_in')!.inputSchema.required).toEqual(['domain', 'nonce']);
    expect(await s.handleJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect((await s.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'nope' }))!.error).toMatchObject({ code: -32601 });
  });

  test('whoami, challenge → sign_in → verify_sign_in (local), stealth sign-in', async () => {
    const s = createAgentMcpServer(agent);
    expect((await call(s, 'passki_agent_whoami')).json()).toMatchObject({ name: 'zq-mcp-bot.whelm.eth', address: agent.address, parent: 'whelm.eth', stealthMetaAddress: agent.stealthMetaAddress() });
    const ch = (await call(s, 'passki_sign_in_challenge', { domain: 'api.example.com' })).json();
    const login = (await call(s, 'passki_sign_in', { domain: ch.domain, nonce: ch.nonce })).json();
    expect(login.name).toBe('zq-mcp-bot.whelm.eth');
    const v = (await call(s, 'passki_verify_sign_in', { ...login, domain: ch.domain, nonce: ch.nonce, local: true })).json();
    expect(v).toMatchObject({ ok: true, address: agent.address, postQuantum: true });
    const anon = (await call(s, 'passki_sign_in', { domain: ch.domain, nonce: ch.nonce, stealth: true })).json();
    expect(anon.address).toBe(agent.forApp('api.example.com').address);
    const va = (await call(s, 'passki_verify_sign_in', { ...anon, domain: ch.domain, nonce: ch.nonce, allowPseudonymous: true })).json();
    expect(va).toMatchObject({ ok: true, pseudonymous: true, name: null });
  });

  test('verify_sign_in without local asks passki.xyz /api/auth/verify', async () => {
    const urls: string[] = [];
    const f = (async (url: string) => { urls.push(url); return new Response(JSON.stringify({ ok: true, name: 'x.passki.eth' })); }) as unknown as typeof fetch;
    const s = createAgentMcpServer(agent, { api: 'https://passki.test', fetch: f });
    const r = (await call(s, 'passki_verify_sign_in', { message: 'm', signature: 's', domain: 'a.com', nonce: 'n0nce12345' })).json();
    expect(r.ok).toBe(true);
    expect(urls).toEqual(['https://passki.test/api/auth/verify']);
  });

  test('x402_fetch pays a 402 in Sui USDC and returns the paid response', async () => {
    const payTo = '0x' + 'cd'.repeat(32);
    const sent: Headers[] = [];
    const f = (async (_url: string, init: RequestInit = {}) => {
      const h = new Headers(init.headers);
      sent.push(h);
      if (!h.get('payment-signature')) {
        return new Response('{}', { status: 402, headers: { 'payment-required': btoa(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'sui:mainnet', amount: '10000', asset: SUI_USDC_COIN['sui:mainnet'], payTo }] })) } });
      }
      return new Response(JSON.stringify({ answer: 42 }), { status: 200 });
    }) as unknown as typeof fetch;
    const paid: X402Choice[] = [];
    const s = createAgentMcpServer(agent, { fetch: f, pay: async (c) => { paid.push(c); return 'MCPDIGEST'; } });
    const r = (await call(s, 'passki_x402_fetch', { url: 'https://api.test/q', method: 'post', body: 'hi', headers: { 'x-a': '1' } })).json();
    expect(r).toMatchObject({ status: 200, ok: true, data: { answer: 42 }, paid: { digest: 'MCPDIGEST', asset: 'USDC', amount: '10000', payTo } });
    expect(paid[0].kind).toBe('USDC');
    expect(decodeX402Header(sent[1].get('payment-signature'))).toMatchObject({ payload: { digest: 'MCPDIGEST' } });
    expect(sent[1].get('x-a')).toBe('1');
    const over = await call(s, 'passki_x402_fetch', { url: 'https://api.test/q', maxPrice: '9999' });
    expect(over.isError).toBe(true);
    expect(over.text).toMatch(/ceiling/);
    expect((await call(s, 'passki_x402_fetch', { url: 'https://api.test/q', maxPrice: '1.5' })).text).toMatch(/base units/);
  });

  test('stealth_address: per-app addresses for this agent, or a one-time address for another meta-address', async () => {
    const s = createAgentMcpServer(agent);
    const mine = (await call(s, 'passki_stealth_address', { app: 'https://shop.example' })).json();
    expect(mine).toMatchObject({ app: 'shop.example', sui: agent.forApp('shop.example').address });
    expect(mine.sui).not.toBe(agent.address);
    const theirs = (await call(s, 'passki_stealth_address', { metaAddress: PasskiAgent.generate().stealthMetaAddress() })).json();
    expect(theirs.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
    const missing = await call(s, 'passki_stealth_address', {});
    expect(missing.isError).toBe(true);
    expect((await call(s, 'passki_nope')).text).toMatch(/Unknown tool/);
  });
});
