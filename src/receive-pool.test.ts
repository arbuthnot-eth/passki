import { describe, expect, test } from 'bun:test';
import {
  POOL_BATCH,
  buildReceivePoolMessage,
  deriveReceiveSeed,
  pickPoolSources,
  poolDigest,
  receiveAddressesFromPrf,
} from './receive-pool.js';
import { derivePqSeedFromPrf } from './brave-passkey.js';
import { deriveMlDsa65Keypair } from './sui-pq.js';

const prf = new Uint8Array(32).map((_, i) => i * 7 + 1);

describe('PQ receive-address pool: derivation', () => {
  test('deterministic per index, distinct across indices', async () => {
    const a = await deriveReceiveSeed(prf, 0);
    const b = await deriveReceiveSeed(prf, 0);
    const c = await deriveReceiveSeed(prf, 1);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a.length).toBe(32);
  });

  test('receive addresses never equal the main wallet address', async () => {
    const main = deriveMlDsa65Keypair(await derivePqSeedFromPrf(prf)).address;
    const pool = await receiveAddressesFromPrf(prf, 0, 5);
    expect(pool.map((p) => p.index)).toEqual([0, 1, 2, 3, 4]);
    for (const p of pool) {
      expect(p.address).toMatch(/^0x[0-9a-f]{64}$/);
      expect(p.address).not.toBe(main);
    }
    expect(new Set(pool.map((p) => p.address)).size).toBe(5);
  });

  test('ranges continue the same sequence (refill = next indices)', async () => {
    const all = await receiveAddressesFromPrf(prf, 0, 4);
    const tail = await receiveAddressesFromPrf(prf, 2, 2);
    expect(tail).toEqual(all.slice(2));
  });

  test('default batch is 20', () => expect(POOL_BATCH).toBe(20));
});

describe('PQ receive-address pool: upload message', () => {
  test('message commits to name, owner, range and every address', async () => {
    const pool = await receiveAddressesFromPrf(prf, 0, 3);
    const m1 = await buildReceivePoolMessage({ fullName: 'Alice.passki.eth', ownerSui: '0xABC', entries: pool, timestamp: 1 });
    expect(m1).toContain('Passki Private Receiving');
    expect(m1).toContain('Name: alice.passki.eth');
    expect(m1).toContain('Owner: 0xabc');
    expect(m1).toContain('Range: 0-2');
    const swapped = [pool[0], pool[2], { ...pool[1], address: pool[0].address }];
    expect(await poolDigest(swapped)).not.toBe(await poolDigest(pool));
  });
});

describe('PQ receive-address pool: spending sources', () => {
  const bal = (address: string, amount: bigint) => ({ address, amount });
  test('one address covers it → single source, smallest that fits', () => {
    expect(pickPoolSources([bal('a', 5n), bal('b', 50n), bal('c', 20n)], 15n)).toEqual([{ address: 'c', amount: 15n }]);
  });
  test('splits across fewest addresses, largest first', () => {
    expect(pickPoolSources([bal('a', 5n), bal('b', 50n), bal('c', 20n)], 60n)).toEqual([
      { address: 'b', amount: 50n },
      { address: 'c', amount: 10n },
    ]);
  });
  test('insufficient → null', () => {
    expect(pickPoolSources([bal('a', 5n)], 6n)).toBeNull();
  });
  test('never leaves a fee-free-ineligible dust part (< min) when avoidable', () => {
    // 50 + 10_005 with min 10_000: taking 50 first is impossible to send; must skip it.
    const r = pickPoolSources([bal('dust', 9_000n), bal('big', 15_000n)], 15_000n, 10_000n);
    expect(r).toEqual([{ address: 'big', amount: 15_000n }]);
  });
});

describe('pickPoolSources — no stranded dust (review minor)', () => {
  test('prefers a source that is emptied exactly or keeps a sendable remainder', () => {
    // a: 15_005 would leave 5 base units (< min, unsendable fee-free); b: 40_000 leaves 25_000.
    const r = pickPoolSources([{ address: 'a', amount: 15_005n }, { address: 'b', amount: 40_000n }], 15_000n, 10_000n);
    expect(r).toEqual([{ address: 'b', amount: 15_000n }]);
  });
  test('exact match is best', () => {
    expect(pickPoolSources([{ address: 'a', amount: 15_000n }, { address: 'b', amount: 40_000n }], 15_000n, 10_000n)).toEqual([{ address: 'a', amount: 15_000n }]);
  });
});
