import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ReceivePoolStore, SESSION_HOLD_MS } from './receive-pool-store.js';
import type { SqlStorageLike } from './agents/ens-subnames.js';

function sql(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...b: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) { const rows = stmt.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; }
      stmt.run(...(b as never[]));
      return { toArray: () => [] };
    },
  };
}
const A = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const entries = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ index: from + i, address: A(from + i + 1) }));

describe('receive pool store', () => {
  test('each new payer gets a different, never-reused address', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0);
    const got = [s.issue('alice.passki.eth', 'p1', 1), s.issue('alice.passki.eth', 'p2', 2), s.issue('alice.passki.eth', 'p3', 3)];
    expect(new Set(got).size).toBe(3);
  });

  test('same payer session within the hold window gets the same address (retries do not burn the pool)', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0);
    const a = s.issue('alice.passki.eth', 'p1', 1000);
    expect(s.issue('alice.passki.eth', 'p1', 1000 + SESSION_HOLD_MS - 1)).toBe(a);
    expect(s.issue('alice.passki.eth', 'p1', 1000 + SESSION_HOLD_MS + 1)).not.toBe(a);
  });

  test('no pool → null (caller falls back to the main address)', () => {
    expect(new ReceivePoolStore(sql()).issue('bob.passki.eth', 'p', 0)).toBeNull();
  });

  test('exhausted pool recycles the least-recently issued address, not the public main one', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0);
    const first = s.issue('alice.passki.eth', 'p1', 1);
    s.issue('alice.passki.eth', 'p2', 2);
    expect(s.issue('alice.passki.eth', 'p3', SESSION_HOLD_MS * 10)).toBe(first);
  });

  test('re-uploading (second device) dedupes and keeps issued state; nextIndex continues', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0);
    const first = s.issue('alice.passki.eth', 'p1', 1);
    const r = s.addAddresses('alice.passki.eth', entries(0, 4), 5);
    expect(r.nextIndex).toBe(4);
    expect(r.unused).toBe(3);
    expect(s.issue('alice.passki.eth', 'p2', 6)).not.toBe(first);
  });

  test('pools are per name', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 1), 0);
    expect(s.issue('carol.passki.eth', 'p', 1)).toBeNull();
  });
});
