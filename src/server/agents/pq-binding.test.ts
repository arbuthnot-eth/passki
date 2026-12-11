import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  PasskiEnsSubnameStore,
  buildEnsClaimMessage,
  buildPqBindMessage,
  type SqlStorageLike,
} from './ens-subnames.js';
import { createEnsSubnameApp } from '../ens-subname-routes.js';
import { parsePqRecord, verifyNameSignature } from '../pq-names.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

function makeSqliteAdapter(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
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
}

const enc = (s: string) => new TextEncoder().encode(s);

function setup() {
  const store = new PasskiEnsSubnameStore(makeSqliteAdapter());
  const stub = {
    ensLookupSubname: async (parent: string, label: string) => store.lookup(parent, label),
    ensClaimViaPasski: async (p: Parameters<PasskiEnsSubnameStore['claimViaPasski']>[0]) => store.claimViaPasski(p),
    ensUpdateRecords: async (p: Parameters<PasskiEnsSubnameStore['updateRecords']>[0]) => store.updateRecords(p),
    ensSetPqKey: async (p: Parameters<PasskiEnsSubnameStore['setPqKey']>[0]) => store.setPqKey(p),
  };
  const env = {
    PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub },
    ENS_SIGNER_PRIVATE_KEY: 'aa'.repeat(32),
  } as any;
  return { store, env, app: createEnsSubnameApp() };
}

describe('Post-quantum username binding (passki.pq)', () => {
  test('binds a per-name ML-DSA-65 key only with owner + PQ proof-of-possession, and unbinds', async () => {
    const { store, env, app } = setup();
    const owner = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x7b));
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x5a));
    const other = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x33));
    try {
      store.claimViaPasski({ label: 'quantum', ownerSui: owner.address });
      const post = (body: unknown) =>
        app.request('https://passki.xyz/pq-bind', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);

      const ts = Date.now();
      const msg = buildPqBindMessage({ fullName: 'quantum.passki.eth', ownerSui: owner.address, pqAddress: pq.address, timestamp: ts });
      expect(msg).toContain(`PQ: ml-dsa-65:${pq.address}`);
      const ownerSig = signSuiPersonalMessageMlDsa65(enc(msg), owner.secretKey, owner.publicKey).signature;
      const pqSig = signSuiPersonalMessageMlDsa65(enc(msg), pq.secretKey, pq.publicKey).signature;
      const base = { label: 'quantum', parent: 'passki.eth', ownerSui: owner.address, pqAddress: pq.address, timestamp: ts };

      // PQ signature from a key that isn't the one being bound → rejected
      const wrongPq = signSuiPersonalMessageMlDsa65(enc(msg), other.secretKey, other.publicKey).signature;
      expect((await post({ ...base, ownerSignature: ownerSig, pqSignature: wrongPq })).status).toBe(403);
      // Owner signature from a non-owner → rejected
      const wrongOwner = signSuiPersonalMessageMlDsa65(enc(msg), other.secretKey, other.publicKey).signature;
      expect((await post({ ...base, ownerSignature: wrongOwner, pqSignature: pqSig })).status).toBe(403);
      expect(store.lookup('passki.eth', 'quantum')?.texts['passki.pq']).toBeUndefined();

      const ok = await post({ ...base, ownerSignature: ownerSig, pqSignature: pqSig });
      expect(ok.status).toBe(200);
      expect(store.lookup('passki.eth', 'quantum')?.texts['passki.pq']).toBe(`ml-dsa-65:${pq.address}`);

      // The generic /records route cannot overwrite the PQ binding
      const ts2 = Date.now();
      const texts = { 'passki.pq': `ml-dsa-65:${other.address}`, description: 'hi' } as any;
      const updMsg = buildEnsClaimMessage({ action: 'update', fullName: 'quantum.passki.eth', ownerSui: owner.address, timestamp: ts2, texts: { description: 'hi' } });
      const updSig = signSuiPersonalMessageMlDsa65(enc(updMsg), owner.secretKey, owner.publicKey).signature;
      await app.request('https://passki.xyz/records', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'quantum', parent: 'passki.eth', ownerSui: owner.address, timestamp: ts2, signature: updSig, texts }) }, env);
      expect(store.lookup('passki.eth', 'quantum')?.texts['passki.pq']).toBe(`ml-dsa-65:${pq.address}`);

      // Unbind: owner signature alone, pqAddress null
      const ts3 = Date.now();
      const unMsg = buildPqBindMessage({ fullName: 'quantum.passki.eth', ownerSui: owner.address, pqAddress: null, timestamp: ts3 });
      expect(unMsg).toContain('PQ: none');
      const unSig = signSuiPersonalMessageMlDsa65(enc(unMsg), owner.secretKey, owner.publicKey).signature;
      const un = await post({ label: 'quantum', parent: 'passki.eth', ownerSui: owner.address, pqAddress: null, timestamp: ts3, ownerSignature: unSig });
      expect(un.status).toBe(200);
      expect(store.lookup('passki.eth', 'quantum')?.texts['passki.pq']).toBeUndefined();
    } finally {
      owner.wipe(); pq.wipe(); other.wipe();
    }
  });

  test('verifies a signature against a username, not just an address', () => {
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x5a));
    const other = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x33));
    try {
      const rec = `ml-dsa-65:${pq.address}`;
      expect(parsePqRecord(rec)).toEqual({ scheme: 'ml-dsa-65', address: pq.address });
      expect(parsePqRecord('ml-dsa-65:0x07')).toBeNull(); // old placeholder is not a key
      expect(parsePqRecord('')).toBeNull();

      const m = 'login to example.com nonce 42';
      const good = signSuiPersonalMessageMlDsa65(enc(m), pq.secretKey, pq.publicKey).signature;
      const bad = signSuiPersonalMessageMlDsa65(enc(m), other.secretKey, other.publicKey).signature;
      expect(verifyNameSignature(rec, m, good).ok).toBe(true);
      expect(verifyNameSignature(rec, m, bad).ok).toBe(false);
      expect(verifyNameSignature(rec, m + '!', good).ok).toBe(false);
      expect(verifyNameSignature(null, m, good)).toEqual({ ok: false, error: 'No post-quantum key is bound to this name' });
    } finally {
      pq.wipe(); other.wipe();
    }
  });
});
