import { describe, expect, test } from 'bun:test';
import { pollUsdcBridgeComplete } from './ika-voucher.js';

const TX = '0x' + 'ab'.repeat(32);
function server(seq: Array<Record<string, unknown>>) {
  const calls: unknown[] = [];
  const f = (async (_u: string, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? '{}')));
    const next = seq.length > 1 ? seq.shift()! : seq[0];
    return new Response(JSON.stringify(next), { status: 200 });
  }) as typeof fetch;
  return { f, calls };
}

describe('USDC bridge claim on Sui is signed by the user\'s own wallet', () => {
  test('ready_to_mint → the wallet mints once → polling sees minted', async () => {
    const s = server([
      { ok: true, status: 'pending' },
      { ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' },
      { ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' },
      { ok: true, status: 'minted' },
    ]);
    const mints: string[] = [];
    await pollUsdcBridgeComplete('base', TX, 'iv_' + '1'.repeat(32), { fetch: s.f, intervalMs: 0, mint: async (m, a) => { mints.push(m + a); } });
    expect(mints).toEqual(['0xm0xa']);
  });
  test('ready_to_mint without a connected Sui wallet → clear error, nothing signed', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    await expect(pollUsdcBridgeComplete('base', TX, 'iv_' + '1'.repeat(32), { fetch: s.f, intervalMs: 0 })).rejects.toThrow(/Sui wallet/);
  });
  test('a failed wallet signature surfaces (not retried silently)', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    await expect(pollUsdcBridgeComplete('base', TX, 'iv_' + '1'.repeat(32), { fetch: s.f, intervalMs: 0, mint: async () => { throw new Error('User rejected'); } })).rejects.toThrow('User rejected');
  });
});

describe('claim not seen on chain', () => {
  test('wallet "succeeded" but Sui never received it → stops with a clear error instead of polling forever', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    let n = 0;
    await expect(pollUsdcBridgeComplete('base', TX, 'iv_' + '1'.repeat(32), { fetch: s.f, intervalMs: 0, mint: async () => { n++; } })).rejects.toThrow(/not seen on Sui/);
    expect(n).toBe(1);
  });
});
