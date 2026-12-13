import { describe, expect, test } from 'bun:test';
import { TOOLS, handleJsonRpc } from './index.mjs';

function recorder(reply: unknown, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, f };
}
const call = (name: string, args: Record<string, unknown>, f: typeof fetch) =>
  handleJsonRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }, f) as Promise<any>;
const text = (res: any) => JSON.parse(res.result.content[0].text);

describe('@passki/mcp USDC bridge tools', () => {
  test('advertises passki_usdc_bridge_quote and passki_usdc_bridge_status', () => {
    const names = TOOLS.map((t: { name: string }) => t.name);
    expect(names).toContain('passki_usdc_bridge_quote');
    expect(names).toContain('passki_usdc_bridge_status');
  });
  test('quote converts amountUsdc to micro and posts to /api/bridge/usdc/quote', async () => {
    const r = recorder({ ok: true, quote: { mode: 'fast' }, burn: {} });
    const res = await call('passki_usdc_bridge_quote', { fromChain: 'base', toChain: 'sui', amountUsdc: '2.5', recipient: '0x' + '98'.repeat(32) }, r.f);
    expect(res.result.isError).toBeFalsy();
    expect(r.calls[0].url).toBe('https://passki.xyz/api/bridge/usdc/quote');
    expect(JSON.parse(String(r.calls[0].init!.body))).toMatchObject({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: '2500000' });
    expect(text(res).quote.mode).toBe('fast');
  });
  test('quote validates chains and amount', async () => {
    const r = recorder({});
    for (const args of [
      { fromChain: 'noble', toChain: 'sui', amountUsdc: '1', recipient: 'x' },
      { fromChain: 'sui', toChain: 'sui', amountUsdc: '1', recipient: 'x' },
      { fromChain: 'base', toChain: 'sui', amountUsdc: '1.1234567', recipient: 'x' },
      { fromChain: 'base', toChain: 'sui', amountUsdc: '0', recipient: 'x' },
    ]) expect((await call('passki_usdc_bridge_quote', args, r.f)).result.isError).toBe(true);
    expect(r.calls).toHaveLength(0);
  });
  test('status proxies Iris status', async () => {
    const r = recorder({ ok: true, status: 'pending', suiMintReady: false });
    const res = await call('passki_usdc_bridge_status', { sourceChain: 'solana', txHash: '5'.repeat(87) }, r.f);
    expect(text(res).status).toBe('pending');
    expect(r.calls[0].url).toBe('https://passki.xyz/api/bridge/usdc/status/solana/' + '5'.repeat(87));
    expect((await call('passki_usdc_bridge_status', { sourceChain: 'moon', txHash: 'x' }, r.f)).result.isError).toBe(true);
  });
  test('dwallet sponsor forwards sourceChain', async () => {
    const r = recorder({ ok: true, voucherId: 'iv_' + '1'.repeat(32), status: 'pending' }, 402);
    await call('passki_dwallet_sponsor', { recipient: '0x' + 'cc'.repeat(32), sourceChain: 'solana' }, r.f);
    expect(JSON.parse(String(r.calls[0].init!.body)).sourceChain).toBe('solana');
    expect((await call('passki_dwallet_sponsor', { recipient: '0x' + 'cc'.repeat(32), sourceChain: 'tron' }, r.f)).result.isError).toBe(true);
  });
});
