import { describe, expect, test } from 'bun:test';
import { bridgeSolanaUsdcToSui, pendingSolBurn, pollUsdcBridgeComplete } from './usdc-bridge.js';
import { base58, base64 } from '@scure/base';
import { buildSolanaCctpBurnTx, ephemeralKeypair, parseTransaction, signMessage, withSignature } from '../solana-cctp.js';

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
    await pollUsdcBridgeComplete('base', TX, { fetch: s.f, intervalMs: 0, mint: async (m, a) => { mints.push(m + a); } });
    expect(mints).toEqual(['0xm0xa']);
  });
  test('ready_to_mint without a connected Sui wallet → clear error, nothing signed', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    await expect(pollUsdcBridgeComplete('base', TX, { fetch: s.f, intervalMs: 0 })).rejects.toThrow(/Sui wallet/);
  });
  test('a failed wallet signature surfaces (not retried silently)', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    await expect(pollUsdcBridgeComplete('base', TX, { fetch: s.f, intervalMs: 0, mint: async () => { throw new Error('User rejected'); } })).rejects.toThrow('User rejected');
  });
});

describe('claim not seen on chain', () => {
  test('wallet "succeeded" but Sui never received it → stops with a clear error instead of polling forever', async () => {
    const s = server([{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }]);
    let n = 0;
    await expect(pollUsdcBridgeComplete('base', TX, { fetch: s.f, intervalMs: 0, mint: async () => { n++; } })).rejects.toThrow(/not seen on Sui/);
    expect(n).toBe(1);
  });
});

describe('Solana USDC to the user\'s own Sui address (their Solana wallet signs and pays; no voucher, no treasury)', () => {
  const ME = '0x' + '2b'.repeat(32);
  test('prepare (owner, amount, my Sui address) → wallet signs → submit → my Sui wallet claims', async () => {
    const owner = ephemeralKeypair();
    const urls: string[] = [], bodies: Array<Record<string, unknown>> = [];
    const prepTx = buildSolanaCctpBurnTx({
      owner: owner.publicKey, feePayer: owner.publicKey, eventRentPayer: owner.publicKey, recentBlockhash: base58.encode(new Uint8Array(32).fill(3)),
      amountMicro: 2_000_000n, mintRecipient: new Uint8Array(32).fill(0x2b), maxFeeMicro: 400n, minFinalityThreshold: 1000,
    }).txBase64;
    const seq = [{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }, { ok: true, status: 'minted' }];
    const f = (async (u: string, init?: RequestInit) => {
      urls.push(u); const b = JSON.parse(String(init?.body ?? '{}')); bodies.push(b);
      const reply = u.endsWith('/solana/prepare') ? { ok: true, txBase64: prepTx, usdcAmount: '2.000000' }
        : u.endsWith('/solana/submit') ? { ok: true, signature: 'Sig111' }
        : seq.length > 1 ? seq.shift() : seq[0];
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
    const signer = { owner: owner.publicKey, sign: async (tx: Uint8Array) => withSignature(tx, owner.publicKey, signMessage(owner.seed, parseTransaction(tx).message)) };
    const mints: string[] = [];
    const sig = await bridgeSolanaUsdcToSui({ recipientSui: ME, amountMicro: 2_000_000n, signer, fetch: f, intervalMs: 0, mint: async (m, a) => { mints.push(m + a); } });
    expect(sig).toBe('Sig111');
    expect(urls.slice(0, 2)).toEqual(['/api/bridge/usdc/solana/prepare', '/api/bridge/usdc/solana/submit']);
    expect(bodies[0]).toEqual({ owner: owner.publicKey, amountMicro: '2000000', recipientSui: ME });
    const submitted = parseTransaction(base64.decode(bodies[1].signedTxBase64 as string));
    expect(submitted.accountKeys[0]).toBe(owner.publicKey);
    expect(bodies.some((b) => 'voucherId' in b)).toBe(false);
    expect(mints).toEqual(['0xm0xa']);
  });
  test('refuses a non-Sui recipient before touching the wallet', async () => {
    let asked = false;
    await expect(bridgeSolanaUsdcToSui({ recipientSui: '0x12', amountMicro: 1_000_000n, signer: { owner: 'x', sign: async (t) => { asked = true; return t; } }, mint: async () => {} })).rejects.toThrow(/Sui address/);
    expect(asked).toBe(false);
  });
});

describe('a Solana burn whose Sui claim failed is resumed, never burned twice', () => {
  const ME = '0x' + '2b'.repeat(32);
  const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
  test('the burn signature is saved before claiming, kept when the claim fails, cleared once minted', async () => {
    const store = mem();
    const f = (async (u: string) => new Response(JSON.stringify(
      u.endsWith('/solana/prepare') ? { ok: true, txBase64: base64.encode(new Uint8Array([1])) }
        : u.endsWith('/solana/submit') ? { ok: true, signature: 'Sig222' }
        : { ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }), { status: 200 })) as typeof fetch;
    const signer = { owner: 'Own', sign: async (t: Uint8Array) => t };
    await expect(bridgeSolanaUsdcToSui({ recipientSui: ME, amountMicro: 1_000_000n, signer, fetch: f, intervalMs: 0, storage: store, mint: async () => { throw new Error('User rejected'); } })).rejects.toThrow(/rejected/);
    expect(pendingSolBurn(ME, store)).toBe('Sig222');
  });
  test('with a saved burn: no prepare, no new burn, just claim; then it is cleared', async () => {
    const store = mem();
    store.setItem('passki:sol-burn:' + ME, 'Sig333');
    const urls: string[] = [];
    const seq = [{ ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' }, { ok: true, status: 'minted' }];
    const f = (async (u: string, init?: RequestInit) => { urls.push(u + ' ' + String(init?.body ?? '')); return new Response(JSON.stringify(seq.length > 1 ? seq.shift() : seq[0]), { status: 200 }); }) as typeof fetch;
    let signed = false;
    const sig = await bridgeSolanaUsdcToSui({ recipientSui: ME, amountMicro: 1_000_000n, signer: { owner: 'Own', sign: async (t) => { signed = true; return t; } }, fetch: f, intervalMs: 0, storage: store, mint: async () => {} });
    expect(sig).toBe('Sig333');
    expect(signed).toBe(false);
    expect(urls.every((u) => u.startsWith('/api/bridge/usdc/complete') && u.includes('Sig333'))).toBe(true);
    expect(pendingSolBurn(ME, store)).toBeNull();
  });
});
