import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { PasskiAliasVaultStore, buildAliasActionMessage, type SqlStorageLike } from './alias-vault.js';
import type { EncryptionKeyBundle } from '../../ika-share-bundle.js';

function makeSqliteStorage(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

const OWNER = '0x' + 'a1'.repeat(32);
const PASSKEY = '0x' + 'b2'.repeat(32);
const SLUSH = '0x' + 'c3'.repeat(32);
const KEY_ADDR = '0x' + 'd4'.repeat(32);
const OWNER_KEY_ADDR = '0x' + 'e5'.repeat(32);
const DWALLET = '0x' + '11'.repeat(32);
const SRC_SHARE = '0x' + '22'.repeat(32);
const NEW_SHARE = '0x' + '33'.repeat(32);
const bundle = (addr = KEY_ADDR, curve: 'secp256k1' | 'ed25519' = 'secp256k1'): EncryptionKeyBundle =>
  ({ curve, encryptionKeyAddress: addr, encryptionKey: 'ab'.repeat(48), encryptionKeySignature: 'cd'.repeat(64), signerPublicKey: 'ef'.repeat(32) });
const reenc = (over: Partial<Parameters<PasskiAliasVaultStore['recordShareReEncryption']>[0]> = {}) => ({
  actorAddress: OWNER, aliasAddress: PASSKEY, curve: 'secp256k1' as const, dwalletId: DWALLET, shareId: NEW_SHARE,
  sourceShareId: SRC_SHARE, sourceEncryptionKeyAddress: OWNER_KEY_ADDR, encryptionKeyAddress: KEY_ADDR, digest: 'D1', ...over,
});

describe('alias registry: Ika user-share handoffs (multi-login dWallet access)', () => {
  test('linking a login marks a pending-key handoff per curve; the primary gets none', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());
    const v = store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY, provider: 'brave-pq' });
    expect(v.shareHandoffs!.map((h) => [h.aliasAddress, h.curve, h.status])).toEqual([
      [PASSKEY, 'ed25519', 'pending-key'],
      [PASSKEY, 'secp256k1', 'pending-key'],
    ]);
    expect(v.shareHandoffs!.every((h) => h.encryptionKey === null && h.shareId === null)).toBe(true);
    // relinking is idempotent
    expect(store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY }).shareHandoffs!.length).toBe(2);
  });

  test('pending key → published → re-encrypted → accepted', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());
    store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY });
    expect(store.canReEncryptTo(OWNER, PASSKEY, 'secp256k1')).toBeNull(); // no key yet
    expect(() => store.recordShareReEncryption(reenc())).toThrow(/not published/);

    const pub = store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle() });
    const h = pub.shareHandoffs!.find((x) => x.curve === 'secp256k1')!;
    expect(h.status).toBe('key-published');
    expect(h.encryptionKey!.encryptionKeyAddress).toBe(KEY_ADDR);
    expect(store.canReEncryptTo(OWNER, PASSKEY, 'secp256k1')).not.toBeNull();
    expect(store.canReEncryptTo(PASSKEY, PASSKEY, 'secp256k1')).toBeNull();

    expect(() => store.recordShareReEncryption(reenc({ encryptionKeyAddress: '0x' + 'ff'.repeat(32) }))).toThrow(/different key/);
    const re = store.recordShareReEncryption(reenc());
    const r = re.shareHandoffs!.find((x) => x.curve === 'secp256k1')!;
    expect([r.status, r.shareId, r.sourceShareId, r.sourceEncryptionKeyAddress, r.dwalletId]).toEqual(['re-encrypted', NEW_SHARE, SRC_SHARE, OWNER_KEY_ADDR, DWALLET]);

    expect(() => store.recordShareAccepted({ aliasAddress: PASSKEY, curve: 'secp256k1', shareId: SRC_SHARE })).toThrow(/does not match/);
    const acc = store.recordShareAccepted({ aliasAddress: PASSKEY, curve: 'secp256k1', shareId: NEW_SHARE, digest: 'D2' });
    expect(acc.shareHandoffs!.find((x) => x.curve === 'secp256k1')!.status).toBe('accepted');
    // the other curve is untouched
    expect(acc.shareHandoffs!.find((x) => x.curve === 'ed25519')!.status).toBe('pending-key');
  });

  test('publishing a different key resets the handoff; the same key after a handoff is a no-op', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());
    store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY });
    store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle() });
    store.recordShareReEncryption(reenc());
    const same = store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle() });
    expect(same.shareHandoffs!.find((x) => x.curve === 'secp256k1')!.status).toBe('re-encrypted');
    const other = store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle('0x' + '77'.repeat(32)) });
    const h = other.shareHandoffs!.find((x) => x.curve === 'secp256k1')!;
    expect([h.status, h.shareId]).toEqual(['key-published', null]);
  });

  test('revoking a login blocks every future re-encryption to it', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());
    store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY });
    store.linkAlias({ actorAddress: OWNER, newAliasAddress: SLUSH });
    store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle() });
    const after = store.revokeAlias({ actorAddress: OWNER, targetAddress: PASSKEY });
    expect(after.shareHandoffs!.some((h) => h.aliasAddress === PASSKEY)).toBe(false);
    expect(store.canReEncryptTo(OWNER, PASSKEY, 'secp256k1')).toBeNull();
    expect(() => store.recordShareReEncryption(reenc())).toThrow(/revoked/);
    expect(() => store.publishShareKey({ aliasAddress: PASSKEY, bundle: bundle() })).toThrow(/not linked/);
    // the other linked login is unaffected
    expect(after.shareHandoffs!.filter((h) => h.aliasAddress === SLUSH).length).toBe(2);
  });

  test('relinquish drops every handoff with the old aliases', () => {
    const store = new PasskiAliasVaultStore(makeSqliteStorage());
    store.linkAlias({ actorAddress: OWNER, newAliasAddress: PASSKEY });
    const v = store.relinquishVault({ actorAddress: OWNER, newOwnerAddress: SLUSH });
    expect(v.shareHandoffs).toEqual([]);
  });

  test('share action messages add their fields; old link/revoke messages are byte-identical', () => {
    const base = { actorAddress: OWNER, targetAddress: PASSKEY, timestamp: 1 };
    expect(buildAliasActionMessage({ action: 'link', ...base, provider: 'waap' })).toBe(
      `Passki Alias link\nActor: ${OWNER}\nTarget: ${PASSKEY}\nTimestamp: 1\nProvider: waap`);
    expect(buildAliasActionMessage({ action: 'share-reencrypt', ...base, curve: 'ed25519', dwalletId: DWALLET, shareId: NEW_SHARE })).toBe(
      `Passki Alias share-reencrypt\nActor: ${OWNER}\nTarget: ${PASSKEY}\nTimestamp: 1\nCurve: ed25519\nDWallet: ${DWALLET}\nShare: ${NEW_SHARE}`);
  });
});
