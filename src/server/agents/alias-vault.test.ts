import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PasskiAliasVaultStore, type SqlStorageLike } from './alias-vault.js';

function makeSqliteStorage(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isSelect = /^\s*SELECT\b/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

describe('PasskiAliasVaultStore (Multi-Login Key Aliasing & Relinquish)', () => {
  const WAAP_X = '0x' + 'a1'.repeat(32);
  const BRAVE_PQ = '0x' + 'b2'.repeat(32);
  const FRESH_KEY = '0x' + 'c3'.repeat(32);

  test('links multiple logins into one canonical vault, revokes old alias, and relinquishes cleanly', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());

    const linked = store.linkAlias({
      actorAddress: WAAP_X,
      actorProvider: 'waap-x',
      actorLabel: 'WaaP X',
      newAliasAddress: BRAVE_PQ,
      provider: 'brave-pq',
      label: 'Brave PQ Passkey',
      ensName: 'waap.passki.eth',
      ikaAddresses: {
        eth: '0xc78c000000000000000000000000000000adc327',
        sol: '8faqZQ111111111111111111111111111111115P7yz7',
      },
      now: 1000,
    });

    expect(linked.aliases).toHaveLength(2);
    expect(linked.ensName).toBe('waap.passki.eth');
    expect(linked.ikaAddresses.eth).toBe('0xc78c000000000000000000000000000000adc327');

    // Resolving via the linked Brave PQ Passkey returns the exact same vault!
    const fromBrave = store.resolveByAddress(BRAVE_PQ);
    expect(fromBrave?.vaultId).toBe(linked.vaultId);
    expect(fromBrave?.ikaAddresses.sol).toBe('8faqZQ111111111111111111111111111111115P7yz7');

    // Brave PQ Passkey relinquishes the entire vault to a fresh Sui key
    const relinquished = store.relinquishVault({
      actorAddress: BRAVE_PQ,
      newOwnerAddress: FRESH_KEY,
      newOwnerProvider: 'passkey-pq',
      newOwnerLabel: 'Fresh PQ Passkey',
      sweepDigest: '5xSweepDigest123',
      now: 2000,
    });

    expect(relinquished.aliases).toHaveLength(1);
    expect(relinquished.aliases[0].address).toBe(FRESH_KEY);
    expect(relinquished.primaryAddress).toBe(FRESH_KEY);
    expect(relinquished.epoch).toBe(2);
    expect(relinquished.lastRelinquishDigest).toBe('5xSweepDigest123');
    // Public IKA addresses NEVER changed!
    expect(relinquished.ikaAddresses.eth).toBe('0xc78c000000000000000000000000000000adc327');
    expect(relinquished.ikaAddresses.sol).toBe('8faqZQ111111111111111111111111111111115P7yz7');

    // Old keys no longer resolve to the vault
    expect(store.resolveByAddress(WAAP_X)).toBeNull();
    expect(store.resolveByAddress(BRAVE_PQ)).toBeNull();
    expect(store.resolveByAddress(FRESH_KEY)?.vaultId).toBe(linked.vaultId);

    // Cannot revoke last remaining alias
    expect(() =>
      store.revokeAlias({ actorAddress: FRESH_KEY, targetAddress: FRESH_KEY, now: 3000 }),
    ).toThrow(/last remaining alias/i);
  });
});
