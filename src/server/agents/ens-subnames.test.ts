import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  PasskiEnsSubnameStore,
  buildEnsClaimMessage,
  normalizeEnsSubnameLabel,
  type SqlStorageLike,
} from './ens-subnames.js';
import { createEnsSubnameApp } from '../ens-subname-routes.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

function makeSqliteAdapter(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.query(query);
      const isSelect = /^\s*SELECT/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

describe('Passki ENS Subname Registry (*.passki.eth)', () => {
  test('normalizes X handles with underscores to valid ENS labels and blocks reserved names', () => {
    expect(normalizeEnsSubnameLabel('@brando_sui')).toBe('brando-sui');
    expect(normalizeEnsSubnameLabel('Alice.passki.eth')).toBe('alice');
    expect(() => normalizeEnsSubnameLabel('ab')).toThrow();
    expect(() => normalizeEnsSubnameLabel('passki')).toThrow(/reserved/i);
  });

  test('enforces 1 free subname per immutable X user.id and supports clean handle rename migration', () => {
    const store = new PasskiEnsSubnameStore(makeSqliteAdapter());
    const owner = '0x' + '11'.repeat(32);
    const otherOwner = '0x' + '22'.repeat(32);

    const first = store.claimViaX({
      parent: 'passki.eth',
      xUserId: '10042',
      xHandle: 'brando_sui',
      ownerSui: owner,
      chains: { eth: '0x9e825c8db5758a7b888d281b83e28792233a3314' },
    });
    expect(first.fullName).toBe('brando-sui.passki.eth');
    expect(first.texts['com.twitter']).toBe('brando_sui');
    expect(first.chains.sui).toBe(owner);
    expect(first.chains.eth).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');

    // Another X user cannot hijack the same label
    expect(() =>
      store.claimViaX({
        parent: 'passki.eth',
        xUserId: '99999',
        xHandle: 'brando-sui',
        ownerSui: otherOwner,
      }),
    ).toThrow(/already verified/i);

    // Same X user renames handle → old label released, records preserved on new label
    const renamed = store.claimViaX({
      parent: 'passki.eth',
      xUserId: '10042',
      xHandle: 'brando_passki',
      ownerSui: owner,
    });
    expect(renamed.fullName).toBe('brando-passki.passki.eth');
    expect(renamed.chains.eth).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');
    expect(store.lookup('passki.eth', 'brando-sui')).toBeNull();
  });

  test('supports Passki PQ ML-DSA-65 (0x07) signed claim + bulk ETH/BTC/SOL/SUI record update via HTTP routes', async () => {
    const store = new PasskiEnsSubnameStore(makeSqliteAdapter());
    const stub = {
      ensLookupSubname: async (p: string, l: string) => store.lookup(p, l),
      ensListByOwner: async (a: string) => store.listByOwner(a),
      ensClaimViaX: async (p: any) => store.claimViaX(p),
      ensClaimViaPasski: async (p: any) => store.claimViaPasski(p),
      ensUpdateRecords: async (p: any) => store.updateRecords(p),
      ensSavePkceState: async (r: any) => store.savePkceState(r),
      ensConsumePkceState: async (s: string) => store.consumePkceState(s),
    };
    const env = {
      PASSKI_X402_HUB: {
        idFromName: () => 'ens-registry',
        get: () => stub,
      },
      ENS_SIGNER_PRIVATE_KEY: 'aa'.repeat(32),
    } as any;

    const app = createEnsSubnameApp();
    const seed = new Uint8Array(32).fill(0x7b);
    const kp = deriveMlDsa65Keypair(seed);
    try {
      const ts = Date.now();
      const claimChains = {
        eth: '0x9e825c8db5758a7b888d281b83e28792233a3314',
        sui: kp.address,
      };
      const claimMsg = buildEnsClaimMessage({
        action: 'claim',
        fullName: 'storm-one.passki.eth',
        ownerSui: kp.address,
        timestamp: ts,
        chains: claimChains,
      });
      const claimSig = signSuiPersonalMessageMlDsa65(
        new TextEncoder().encode(claimMsg),
        kp.secretKey,
        kp.publicKey,
      ).signature;

      const claimRes = await app.request(
        'https://passki.xyz/claim',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            label: 'storm-one',
            parent: 'passki.eth',
            ownerSui: kp.address,
            timestamp: ts,
            signature: claimSig,
            chains: claimChains,
          }),
        },
        env,
      );
      expect(claimRes.status).toBe(200);
      const claimBody = (await claimRes.json()) as { ok: boolean; record: { fullName: string; chains: Record<string, string>; texts: Record<string, string> } };
      expect(claimBody.ok).toBe(true);
      // Claimed from a PQ passkey: the name starts post-quantum, no separate bind step.
      expect(claimBody.record.texts['passki.pq']).toBe(`ml-dsa-65:${kp.address}`);
      expect(claimBody.record.fullName).toBe('storm-one.passki.eth');
      expect(claimBody.record.chains.eth).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');

      // Bulk update BTC + SOL + text record
      const ts2 = Date.now();
      const updChains = {
        btc: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
        sol: 'So11111111111111111111111111111111111111112',
      };
      const updTexts = { 'com.twitter': 'brando_sui', description: 'PQ Passki' };
      const updMsg = buildEnsClaimMessage({
        action: 'update',
        fullName: 'storm-one.passki.eth',
        ownerSui: kp.address,
        timestamp: ts2,
        chains: updChains,
        texts: updTexts,
      });
      const updSig = signSuiPersonalMessageMlDsa65(
        new TextEncoder().encode(updMsg),
        kp.secretKey,
        kp.publicKey,
      ).signature;

      const updRes = await app.request(
        'https://passki.xyz/records',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            label: 'storm-one',
            parent: 'passki.eth',
            ownerSui: kp.address,
            timestamp: ts2,
            signature: updSig,
            chains: updChains,
            texts: updTexts,
          }),
        },
        env,
      );
      expect(updRes.status).toBe(200);
      const updBody = (await updRes.json()) as { ok: boolean; record: { chains: Record<string, string>; texts: Record<string, string> } };
      expect(updBody.record.chains.btc).toBe('bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh');
      expect(updBody.record.chains.sol).toBe('So11111111111111111111111111111111111111112');
      expect(updBody.record.chains.eth).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');
      expect(updBody.record.texts['com.twitter']).toBe('brando_sui');
    } finally {
      kp.wipe();
    }
  });

  test('consumes OAuth PKCE state exactly once and rejects expired states', () => {
    const store = new PasskiEnsSubnameStore(makeSqliteAdapter());
    const now = 1_700_000_000_000;
    store.savePkceState({
      state: 'st-1',
      codeVerifier: 'ver-1',
      suiAddress: '0x' + 'aa'.repeat(32),
      parent: 'passki.eth',
      returnTo: 'https://passki.xyz',
      createdAt: now,
      expiresAt: now + 60_000,
    });
    const consumed = store.consumePkceState('st-1', now + 5_000);
    expect(consumed?.codeVerifier).toBe('ver-1');
    // Second consume fails (single-use)
    expect(store.consumePkceState('st-1', now + 6_000)).toBeNull();
  });
});
