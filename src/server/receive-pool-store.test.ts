import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { MAX_ISSUES_PER_HOUR, ReceivePoolStore, SESSION_HOLD_MS, issueForName } from './receive-pool-store.js';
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
const OWN = '0x' + '01'.repeat(32);
const entries = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ index: from + i, address: A(from + i + 1) }));

describe('receive pool store', () => {
  test('each new payer gets a different, never-reused address', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0, OWN);
    const got = [s.issue('alice.passki.eth', 'p1', 1, OWN), s.issue('alice.passki.eth', 'p2', 2, OWN), s.issue('alice.passki.eth', 'p3', 3, OWN)];
    expect(new Set(got).size).toBe(3);
  });

  test('same payer session within the hold window gets the same address (retries do not burn the pool)', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0, OWN);
    const a = s.issue('alice.passki.eth', 'p1', 1000, OWN);
    expect(s.issue('alice.passki.eth', 'p1', 1000 + SESSION_HOLD_MS - 1, OWN)).toBe(a);
    expect(s.issue('alice.passki.eth', 'p1', 1000 + SESSION_HOLD_MS + 1, OWN)).not.toBe(a);
  });

  test('no pool → null (caller falls back to the main address)', () => {
    expect(new ReceivePoolStore(sql()).issue('bob.passki.eth', 'p', 0, OWN)).toBeNull();
  });

  test('exhausted pool recycles the least-recently issued address, not the public main one', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, OWN);
    const first = s.issue('alice.passki.eth', 'p1', 1, OWN);
    s.issue('alice.passki.eth', 'p2', 2, OWN);
    expect(s.issue('alice.passki.eth', 'p3', SESSION_HOLD_MS * 10, OWN)).toBe(first);
  });

  test('re-uploading (second device) dedupes and keeps issued state; nextIndex continues', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, OWN);
    const first = s.issue('alice.passki.eth', 'p1', 1, OWN);
    const r = s.addAddresses('alice.passki.eth', entries(0, 4), 5, OWN);
    expect(r.nextIndex).toBe(4);
    expect(r.unused).toBe(3);
    expect(s.issue('alice.passki.eth', 'p2', 6, OWN)).not.toBe(first);
  });

  test('pools are per name', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 1), 0, OWN);
    expect(s.issue('carol.passki.eth', 'p', 1, OWN)).toBeNull();
  });
});

describe('receive pool store — review fixes', () => {
  const O1 = '0x' + '01'.repeat(32), O2 = '0x' + '02'.repeat(32);
  test('C1: a pool only serves the owner who published it (name changes hands → old pool never served)', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0, O1);
    expect(s.issue('alice.passki.eth', 'p', 1, O2)).toBeNull();
    expect(s.issue('alice.passki.eth', 'p', 1, O1)).not.toBeNull();
  });
  test('C1: new owner uploading replaces the old owner\'s pool instead of being silently ignored', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 3), 0, O1);
    const mallory = Array.from({ length: 2 }, (_, i) => ({ index: i, address: A(100 + i) }));
    const r = s.addAddresses('alice.passki.eth', mallory, 5, O2);
    expect(r).toEqual({ nextIndex: 2, unused: 2, total: 2 });
    expect(s.issue('alice.passki.eth', 'p', 6, O2)).toBe(A(100));
  });
  test('same owner, same index, different address → conflict error (not silent ok)', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, O1);
    expect(() => s.addAddresses('alice.passki.eth', [{ index: 0, address: A(999) }], 1, O1)).toThrow(/conflict/i);
  });
  test('I4: never recycles an address another payer is holding; exhausted+held → null (main shown)', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 1), 0, O1);
    s.issue('alice.passki.eth', 'p1', 1000, O1);
    expect(s.issue('alice.passki.eth', 'p2', 1001, O1)).toBeNull();
  });
  test('I4: per-name hourly cap on new issues stops enumeration', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 100), 0, O1);
    const got = new Set<string | null>();
    for (let i = 0; i < 100; i++) got.add(s.issue('alice.passki.eth', `p${i}`, 1000 + i, O1));
    got.delete(null);
    expect(got.size).toBe(MAX_ISSUES_PER_HOUR);
  });
});

describe('issueForName — live ownership checks (C1/C2)', () => {
  const O1 = '0x' + '01'.repeat(32), BOB = '0x' + '0b'.repeat(32);
  test('serves the pool when the displayed Sui address is the record owner', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, O1);
    expect(issueForName(s, O1, 'alice.passki.eth', 'p', 1, O1)).toBe(A(1));
  });
  test('C2: SuiNS now points at someone else → the old holder\'s pool is not shown', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, O1);
    expect(issueForName(s, O1, 'alice.passki.eth', 'p', 1, BOB)).toBeNull();
  });
  test('C1: record gone → pool cleared, nothing served', () => {
    const s = new ReceivePoolStore(sql());
    s.addAddresses('alice.passki.eth', entries(0, 2), 0, O1);
    expect(issueForName(s, null, 'alice.passki.eth', 'p', 1, O1)).toBeNull();
    expect(s.status('alice.passki.eth', O1).total).toBe(0);
  });
});
