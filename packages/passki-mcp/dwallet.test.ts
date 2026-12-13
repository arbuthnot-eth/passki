import { afterEach, describe, expect, test } from 'bun:test';
import { TOOLS, handleJsonRpc } from './index.mjs';

const RECIPIENT = '0x' + 'cc'.repeat(32);

function recorder(reply: unknown, status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, f };
}

const saved = process.env.PASSKI_OPERATOR_TOKEN;
afterEach(() => { if (saved === undefined) delete process.env.PASSKI_OPERATOR_TOKEN; else process.env.PASSKI_OPERATOR_TOKEN = saved; });

const call = (name: string, args: Record<string, unknown>, f: typeof fetch) =>
  handleJsonRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }, f) as Promise<any>;

describe('@passki/mcp dWallet tools', () => {
  test('advertises passki_dwallet_sponsor and passki_dwallet_voucher_status', () => {
    const names = TOOLS.map((t: { name: string }) => t.name);
    expect(names).toContain('passki_dwallet_sponsor');
    expect(names).toContain('passki_dwallet_voucher_status');
  });

  test('sponsor without operator token → pending voucher (HTTP 402 is success) with pay instructions', async () => {
    delete process.env.PASSKI_OPERATOR_TOKEN;
    const r = recorder({ ok: true, voucherId: 'iv_' + '1'.repeat(32), status: 'pending', usdcAmount: '1.594201', payTo: '0x' + '98'.repeat(32), payUrl: 'https://passki.xyz/?ikaPay=x' }, 402);
    const res = await call('passki_dwallet_sponsor', { recipient: RECIPIENT, curve: 'ed25519' }, r.f);
    expect(res.result.isError).toBeFalsy();
    const body = JSON.parse(res.result.content[0].text);
    expect(body.next).toContain('1.594201 USDC');
    expect(r.calls[0].url).toBe('https://passki.xyz/api/ika/voucher');
    expect(JSON.parse(String(r.calls[0].init!.body))).toEqual({ recipient: RECIPIENT, curve: 'ed25519' });
    expect((r.calls[0].init!.headers as Record<string, string>)['x-passki-operator']).toBeUndefined();
  });

  test('sponsor with operator token sends it; bad curve / address rejected', async () => {
    process.env.PASSKI_OPERATOR_TOKEN = 'tok'.padEnd(40, 't');
    const r = recorder({ ok: true, voucherId: 'iv_' + '2'.repeat(32), status: 'funded' }, 201);
    await call('passki_dwallet_sponsor', { recipient: RECIPIENT }, r.f);
    expect((r.calls[0].init!.headers as Record<string, string>)['x-passki-operator']).toBe('tok'.padEnd(40, 't'));
    expect((await call('passki_dwallet_sponsor', { recipient: RECIPIENT, curve: 'p256' }, r.f)).result.isError).toBe(true);
    expect((await call('passki_dwallet_sponsor', { recipient: '0x12' }, r.f)).result.isError).toBe(true);
  });

  test('quote: read-only GET with the curve, no voucher created', async () => {
    expect(TOOLS.map((t: { name: string }) => t.name)).toContain('passki_dwallet_quote');
    const r = recorder({ ok: true, curve: 'ed25519', usdcAmount: '1.60', usdcAmountMicro: 1_600_000, chains: {} });
    const res = await call('passki_dwallet_quote', { curve: 'ed25519' }, r.f);
    expect(res.result.isError).toBeFalsy();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].url).toBe('https://passki.xyz/api/ika/quote?curve=ed25519');
    expect(r.calls[0].init?.method).toBeUndefined();
    expect(res.result.content[0].text).toContain('1.60');
    await call('passki_dwallet_quote', {}, r.f);
    expect(r.calls[1].url).toBe('https://passki.xyz/api/ika/quote?curve=secp256k1');
    expect((await call('passki_dwallet_quote', { curve: 'p256' }, r.f)).result.isError).toBe(true);
    expect(r.calls).toHaveLength(2);
  });

  test('voucher status', async () => {
    const id = 'iv_' + 'a'.repeat(32);
    const r = recorder({ ok: true, voucherId: id, status: 'redeemed', redeemDigest: 'D' });
    const res = await call('passki_dwallet_voucher_status', { voucherId: id }, r.f);
    expect(JSON.parse(res.result.content[0].text).status).toBe('redeemed');
    expect(r.calls[0].url).toBe(`https://passki.xyz/api/ika/voucher/${id}`);
    expect((await call('passki_dwallet_voucher_status', { voucherId: 'nope' }, r.f)).result.isError).toBe(true);
  });
});
