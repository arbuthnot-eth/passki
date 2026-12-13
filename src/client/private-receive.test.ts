import { describe, expect, test } from 'bun:test';
import { enablePrivateReceiving, loadPool, planPrivateSend } from './private-receive.js';
import { buildReceivePoolMessage, receiveAddressesFromPrf } from '../receive-pool.js';
import { deriveMlDsa65Keypair, verifySuiPersonalMessageMlDsa65 } from '../sui-pq.js';

function mem() { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; }
const prf = new Uint8Array(32).fill(5);
const main = deriveMlDsa65Keypair(new Uint8Array(32).fill(6));
const withSecret = async <T,>(fn: (s: { prf: Uint8Array; main: typeof main }) => Promise<T>) => fn({ prf: Uint8Array.from(prf), main });

describe('private receiving (client)', () => {
  test('turn on: one fingerprint derives 20 addresses, owner-signed upload, pool remembered locally', async () => {
    const storage = mem();
    let sent: any = null;
    const fetchFn = (async (_url: string, init: any) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true, nextIndex: 20, unused: 20, total: 20 })); }) as unknown as typeof fetch;
    let prompts = 0;
    const r = await enablePrivateReceiving({ owner: main.address, ensName: 'alice.passki.eth', withSecret: (fn) => { prompts++; return withSecret(fn); }, fetch: fetchFn, storage, now: () => 1000 });
    expect(prompts).toBe(1);
    expect(r.unused).toBe(20);
    expect(sent.label).toBe('alice');
    expect(sent.entries).toHaveLength(20);
    expect(sent.entries).toEqual(await receiveAddressesFromPrf(prf, 0, 20));
    const msg = await buildReceivePoolMessage({ fullName: 'alice.passki.eth', ownerSui: main.address, entries: sent.entries, timestamp: 1000 });
    expect(() => verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), sent.signature, main.address)).not.toThrow();
    expect(loadPool(storage, main.address)?.entries).toHaveLength(20);
  });

  test('refill continues at the next index', async () => {
    const storage = mem();
    const ok = (n: number) => (async () => new Response(JSON.stringify({ ok: true, nextIndex: n, unused: 20, total: n }))) as unknown as typeof fetch;
    await enablePrivateReceiving({ owner: main.address, ensName: 'alice.passki.eth', withSecret, fetch: ok(20), storage, now: () => 1 });
    let body: any;
    const spy = (async (_u: string, init: any) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ ok: true, nextIndex: 40, unused: 25, total: 40 })); }) as unknown as typeof fetch;
    await enablePrivateReceiving({ owner: main.address, ensName: 'alice.passki.eth', withSecret, fetch: spy, storage, now: () => 2 });
    expect(body.entries[0].index).toBe(20);
    expect(loadPool(storage, main.address)?.entries).toHaveLength(40);
  });

  test('server refusal surfaces its message and stores nothing', async () => {
    const storage = mem();
    const no = (async () => new Response(JSON.stringify({ error: 'Only the name owner can publish receive addresses' }), { status: 403 })) as unknown as typeof fetch;
    await expect(enablePrivateReceiving({ owner: main.address, ensName: 'alice.passki.eth', withSecret, fetch: no, storage, now: () => 1 })).rejects.toThrow(/name owner/);
    expect(loadPool(storage, main.address)).toBeNull();
  });

  test('send plan: USDC from pool addresses, fee-free minimum respected, index carried for signing', () => {
    const pool = { ensName: 'a.passki.eth', entries: [{ index: 0, address: '0xa' }, { index: 1, address: '0xb' }] };
    const plan = planPrivateSend(pool, [{ address: '0xa', amount: 5_000n }, { address: '0xb', amount: 2_000_000n }], 1_500_000n);
    expect(plan).toEqual([{ index: 1, address: '0xb', amount: 1_500_000n }]);
    expect(planPrivateSend(pool, [{ address: '0xa', amount: 5_000n }], 1_000_000n)).toBeNull();
  });
});
