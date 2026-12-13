import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  CLAIMS_PER_CLIENT_PER_DAY,
  CLAIMS_PER_OWNER_PER_DAY,
  PasskiEnsSubnameStore,
  normalizeEnsSubnameLabel,
  type SqlStorageLike,
} from './ens-subnames.js';
import { lookupSuinsName } from '../suins-lookup.js';

function store(): PasskiEnsSubnameStore {
  const db = new Database(':memory:');
  const sql: SqlStorageLike = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
  return new PasskiEnsSubnameStore(sql);
}
const addr = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const DAY = 24 * 60 * 60 * 1000;

describe('name protection', () => {
  test('brand labels cannot be claimed with a wallet signature', () => {
    const s = store();
    for (const label of ['brave', 'coinbase', 'sui', 'metamask', 'anthropic']) {
      expect(() => s.claimViaPasski({ label, ownerSui: addr(1) })).toThrow(/reserved for that brand/);
    }
  });

  test("a brand can claim its own label via its X account", () => {
    const s = store();
    const rec = s.claimViaX({ xUserId: '10850192', xHandle: '@brave', ownerSui: addr(2) });
    expect(rec.label).toBe('brave');
  });

  test('role mailboxes are never claimable', () => {
    for (const label of ['postmaster', 'abuse', 'noreply', 'billing', 'verify', 'wallet']) {
      expect(() => normalizeEnsSubnameLabel(label)).toThrow(/reserved/);
    }
  });

  test(`at most ${CLAIMS_PER_OWNER_PER_DAY} new names per wallet per day; updates are free; resets next day`, () => {
    const s = store();
    const now = 1_800_000_000_000;
    for (let i = 0; i < CLAIMS_PER_OWNER_PER_DAY; i++) s.claimViaPasski({ label: `agent-${i}`, ownerSui: addr(3), now });
    expect(() => s.claimViaPasski({ label: 'agent-x', ownerSui: addr(3), now })).toThrow(/per wallet per day/);
    // re-claiming / updating a name you already own doesn't count
    expect(s.claimViaPasski({ label: 'agent-0', ownerSui: addr(3), now, texts: { description: 'hi' } }).label).toBe('agent-0');
    // another wallet is unaffected
    expect(s.claimViaPasski({ label: 'other', ownerSui: addr(4), now }).label).toBe('other');
    // next day it works again
    expect(s.claimViaPasski({ label: 'agent-x', ownerSui: addr(3), now: now + DAY + 1 }).label).toBe('agent-x');
  });

  test(`at most ${CLAIMS_PER_CLIENT_PER_DAY} new names per network per day, across fresh wallets`, () => {
    const s = store();
    const now = 1_800_000_000_000;
    for (let i = 0; i < CLAIMS_PER_CLIENT_PER_DAY; i++) {
      s.claimViaPasski({ label: `sq-${i}`, ownerSui: addr(100 + i), clientKey: 'k1', now });
    }
    expect(() => s.claimViaPasski({ label: 'sq-x', ownerSui: addr(999), clientKey: 'k1', now })).toThrow(/this network/);
    expect(s.claimViaPasski({ label: 'sq-y', ownerSui: addr(998), clientKey: 'k2', now }).label).toBe('sq-y');
  });

  test('brand labels never inherit a passki name from SuiNS', async () => {
    expect(await lookupSuinsName('brave')).toBeNull();
    expect(await lookupSuinsName('coinbase')).toBeNull();
  });
});

describe('passki.pq from a claim', () => {
  const pq = (n: number) => `ml-dsa-65:${addr(n)}`;
  test('a first claim from a PQ key starts bound', () => {
    const s = store();
    expect(s.claimViaPasski({ label: 'pqfresh', ownerSui: addr(7), pqRecord: pq(7) }).texts['passki.pq']).toBe(pq(7));
  });
  test('a re-claim never sets it: a replayed claim cannot undo an unbind', () => {
    const s = store();
    s.claimViaPasski({ label: 'pqreplay', ownerSui: addr(8), pqRecord: pq(8) });
    s.setPqKey({ label: 'pqreplay', ownerSui: addr(8), pqAddress: null });
    const r = s.claimViaPasski({ label: 'pqreplay', ownerSui: addr(8), pqRecord: pq(8) });
    expect(r.texts['passki.pq']).toBeUndefined();
  });
  test('a re-claim keeps an existing binding untouched', () => {
    const s = store();
    s.claimViaPasski({ label: 'pqkeep', ownerSui: addr(9), pqRecord: pq(9) });
    expect(s.claimViaPasski({ label: 'pqkeep', ownerSui: addr(9), pqRecord: pq(10) }).texts['passki.pq']).toBe(pq(9));
  });
});
