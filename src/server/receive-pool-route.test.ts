import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createEnsSubnameApp } from './ens-subname-routes.js';
import { ReceivePoolStore } from './receive-pool-store.js';
import { buildReceivePoolMessage, receiveAddressesFromPrf } from '../receive-pool.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../sui-pq.js';
import type { SqlStorageLike } from './agents/ens-subnames.js';

function sql(): SqlStorageLike {
  const db = new Database(':memory:');
  return { exec(q: string, ...b: unknown[]) { const s = db.query(q); if (/^\s*SELECT/i.test(q)) { const r = s.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => r }; } s.run(...(b as never[])); return { toArray: () => [] }; } };
}

const owner = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x31));
const stranger = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x32));
const prf = new Uint8Array(32).fill(9);

function setup() {
  const pool = new ReceivePoolStore(sql());
  const stub = {
    ensLookupSubname: async (_p: string, l: string) => (l === 'alice' ? { fullName: 'alice.passki.eth', ownerSui: owner.address.toLowerCase() } : null),
    receivePoolAdd: async (n: string, e: { index: number; address: string }[]) => pool.addAddresses(n, e, Date.now()),
  };
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub } } as any;
  return { pool, env, app: createEnsSubnameApp() };
}

async function upload(app: any, env: any, opts: { signer: typeof owner; ownerSui: string; entries: { index: number; address: string }[]; signedEntries?: { index: number; address: string }[] }) {
  const ts = Date.now();
  const msg = await buildReceivePoolMessage({ fullName: 'alice.passki.eth', ownerSui: opts.ownerSui, entries: opts.signedEntries ?? opts.entries, timestamp: ts });
  const signature = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), opts.signer.secretKey, opts.signer.publicKey).signature;
  return app.request('https://passki.xyz/receive-pool', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'alice', parent: 'passki.eth', ownerSui: opts.ownerSui, entries: opts.entries, timestamp: ts, signature }),
  }, env);
}

describe('POST /api/ens/receive-pool', () => {
  test('name owner publishes a pool; response gives refill position, never echoes other data', async () => {
    const { app, env, pool } = setup();
    const entries = await receiveAddressesFromPrf(prf, 0, 3);
    const res = await upload(app, env, { signer: owner, ownerSui: owner.address, entries });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, nextIndex: 3, unused: 3, total: 3 });
    expect(pool.issue('alice.passki.eth', 's', 1)).toBe(entries[0].address);
  });

  test('someone who does not own the name is refused', async () => {
    const { app, env } = setup();
    const entries = await receiveAddressesFromPrf(prf, 0, 2);
    const res = await upload(app, env, { signer: stranger, ownerSui: stranger.address, entries });
    expect(res.status).toBe(403);
  });

  test('a signature for one pool cannot publish different addresses (no hijacking payments)', async () => {
    const { app, env } = setup();
    const signed = await receiveAddressesFromPrf(prf, 0, 2);
    const attacker = [{ index: 0, address: stranger.address.toLowerCase() }, signed[1]];
    const res = await upload(app, env, { signer: owner, ownerSui: owner.address, entries: attacker, signedEntries: signed });
    expect(res.status).toBe(403);
  });

  test('malformed entries rejected', async () => {
    const { app, env } = setup();
    const res = await upload(app, env, { signer: owner, ownerSui: owner.address, entries: [{ index: -1, address: 'nope' }] });
    expect(res.status).toBe(400);
  });
});
