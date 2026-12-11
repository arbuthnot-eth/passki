import { afterEach, describe, expect, test } from 'bun:test';
import {
  deriveMlDsa65Keypair,
  setAliasLookupForTesting,
  signSuiPersonalMessageMlDsa65,
  signSuiTransactionMlDsa65,
  verifyPersonalMessageSignaturePQ,
  verifyTransactionSignaturePQ,
} from './sui-pq.js';

const OWNER = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const enc = (s: string) => new TextEncoder().encode(s);

describe('alias-aware verification (Sui address aliases)', () => {
  afterEach(() => setAliasLookupForTesting(null));

  test('a PQ key on the owner alias list verifies AS the owner; others do not', async () => {
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x41));
    const stranger = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x42));
    try {
      setAliasLookupForTesting(async (owner) => (owner === OWNER ? [OWNER, pq.address] : null));
      const m = enc('Passki ENS Record Update');
      const good = signSuiPersonalMessageMlDsa65(m, pq.secretKey, pq.publicKey).signature;
      const bad = signSuiPersonalMessageMlDsa65(m, stranger.secretKey, stranger.publicKey).signature;

      // aliasOf: non-throwing — returns the owner only when the signer is listed
      expect((await verifyPersonalMessageSignaturePQ(m, good, { aliasOf: OWNER })).toSuiAddress()).toBe(OWNER);
      expect((await verifyPersonalMessageSignaturePQ(m, bad, { aliasOf: OWNER })).toSuiAddress()).toBe(stranger.address);
      // address: strict — throws unless signer is the owner or one of its aliases
      expect((await verifyPersonalMessageSignaturePQ(m, good, { address: OWNER })).toSuiAddress()).toBe(OWNER);
      await expect(verifyPersonalMessageSignaturePQ(m, bad, { address: OWNER })).rejects.toThrow();
      // tampered message still fails regardless of aliases
      await expect(verifyPersonalMessageSignaturePQ(enc('other'), good, { address: OWNER })).rejects.toThrow();

      const tx = new Uint8Array([1, 2, 3, 4]);
      const txSig = signSuiTransactionMlDsa65(tx, pq.secretKey, pq.publicKey).signature;
      expect((await verifyTransactionSignaturePQ(tx, txSig, { address: OWNER })).toSuiAddress()).toBe(OWNER);
    } finally {
      pq.wipe(); stranger.wipe();
    }
  });

  test('no alias object → plain behaviour', async () => {
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x41));
    try {
      setAliasLookupForTesting(async () => null);
      const m = enc('x');
      const sig = signSuiPersonalMessageMlDsa65(m, pq.secretKey, pq.publicKey).signature;
      expect((await verifyPersonalMessageSignaturePQ(m, sig)).toSuiAddress()).toBe(pq.address);
      expect((await verifyPersonalMessageSignaturePQ(m, sig, { aliasOf: OWNER })).toSuiAddress()).toBe(pq.address);
      await expect(verifyPersonalMessageSignaturePQ(m, sig, { address: OWNER })).rejects.toThrow();
    } finally {
      pq.wipe();
    }
  });
});

describe('owner that removed its own key from the alias list', () => {
  afterEach(() => setAliasLookupForTesting(null));
  test("the removed key is rejected, the remaining PQ alias is accepted", async () => {
    const classical = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x51)); // stands in for the old key
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x52));
    try {
      setAliasLookupForTesting(async (owner) => (owner === classical.address ? [pq.address] : null));
      const m = enc('m');
      const oldSig = signSuiPersonalMessageMlDsa65(m, classical.secretKey, classical.publicKey).signature;
      const pqSig = signSuiPersonalMessageMlDsa65(m, pq.secretKey, pq.publicKey).signature;
      await expect(verifyPersonalMessageSignaturePQ(m, oldSig, { address: classical.address })).rejects.toThrow(/removed/);
      await expect(verifyPersonalMessageSignaturePQ(m, oldSig, { aliasOf: classical.address })).rejects.toThrow(/removed/);
      expect((await verifyPersonalMessageSignaturePQ(m, pqSig, { address: classical.address })).toSuiAddress()).toBe(classical.address);
    } finally {
      classical.wipe(); pq.wipe();
    }
  });
});

describe('classical key removed from its own alias list', () => {
  afterEach(() => setAliasLookupForTesting(null));
  test('an Ed25519 key that was removed can no longer sign as its address', async () => {
    const { Ed25519Keypair } = await import('@mysten/sui/keypairs/ed25519');
    const kp = new Ed25519Keypair();
    const addr = kp.toSuiAddress();
    const pq = deriveMlDsa65Keypair(new Uint8Array(32).fill(0x71));
    try {
      const m = enc('hello');
      const { signature } = await kp.signPersonalMessage(m);
      setAliasLookupForTesting(async () => null);
      expect((await verifyPersonalMessageSignaturePQ(m, signature, { address: addr })).toSuiAddress()).toBe(addr);
      setAliasLookupForTesting(async (o) => (o === addr ? [pq.address] : null));
      await expect(verifyPersonalMessageSignaturePQ(m, signature, { address: addr })).rejects.toThrow(/removed/);
    } finally {
      pq.wipe();
    }
  });
});
