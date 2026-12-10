import { describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  checkStealthAnnouncement,
  computeStealthPrivateKey,
  deriveStealthMetaAddress,
  generateStealthAddress,
  parseStealthMetaAddress,
  runEip5564RoundTripProof,
  scanStealthAnnouncements,
} from './stealth-eip5564.js';

describe('Passki ERC-5564 Stealth Library (src/stealth-eip5564.ts)', () => {
  test('derives and round-trips canonical st:eth:0x... 66-byte stealth meta-addresses', () => {
    const spendPriv = secp256k1.utils.randomSecretKey();
    const viewPriv = secp256k1.utils.randomSecretKey();
    const meta = deriveStealthMetaAddress(spendPriv, viewPriv);
    expect(meta.metaAddress).toMatch(/^st:eth:0x[0-9a-f]{132}$/);

    const parsed = parseStealthMetaAddress(meta.metaAddress);
    expect(parsed.spendingPubKeyHex).toBe(meta.spendingPubKeyHex);
    expect(parsed.viewingPubKeyHex).toBe(meta.viewingPubKeyHex);
    expect(() => parseStealthMetaAddress('st:eth:0x1234')).toThrow();
  });

  test('runs 10 randomized Sender -> Scan -> Private Key Recovery proofs with 100% key match', () => {
    const spendPriv = secp256k1.utils.randomSecretKey();
    const viewPriv = secp256k1.utils.randomSecretKey();
    const meta = deriveStealthMetaAddress(spendPriv, viewPriv);
    const seen = new Set<string>();

    for (let i = 0; i < 10; i++) {
      const sent = generateStealthAddress(meta.metaAddress);
      expect(sent.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
      expect(seen.has(sent.stealthAddress)).toBe(false);
      seen.add(sent.stealthAddress);

      const scan = checkStealthAnnouncement({
        announcement: sent,
        viewPriv32: viewPriv,
        spendPub33: meta.spendingPubKey,
      });
      expect(scan.viewTagMatched).toBe(true);
      expect(scan.matched).toBe(true);

      const rec = computeStealthPrivateKey({
        ephemeralPubKey: sent.ephemeralPubKey,
        viewPriv32: viewPriv,
        spendPriv32: spendPriv,
      });
      expect(rec.stealthAddress).toBe(sent.stealthAddress);
      rec.stealthPrivKey32.fill(0);
    }
  });

  test('fast-rejects announcements belonging to another recipient and scans mixed batches cleanly', () => {
    const aliceSpend = secp256k1.utils.randomSecretKey();
    const aliceView = secp256k1.utils.randomSecretKey();
    const aliceMeta = deriveStealthMetaAddress(aliceSpend, aliceView);

    const bobSpend = secp256k1.utils.randomSecretKey();
    const bobView = secp256k1.utils.randomSecretKey();
    const bobMeta = deriveStealthMetaAddress(bobSpend, bobView);

    const forAlice1 = generateStealthAddress(aliceMeta.metaAddress);
    const forBob = generateStealthAddress(bobMeta.metaAddress);
    const forAlice2 = generateStealthAddress(aliceMeta.metaAddress);

    const hits = scanStealthAnnouncements({
      announcements: [forAlice1, forBob, forAlice2],
      viewPriv32: aliceView,
      spendPub33: aliceMeta.spendingPubKey,
    });
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.stealthAddress)).toEqual([forAlice1.stealthAddress, forAlice2.stealthAddress]);
  });

  test('runEip5564RoundTripProof proves full mathematical match for brando.passki.eth', () => {
    const proof = runEip5564RoundTripProof('brando', '0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(proof.cryptographicallyMatched).toBe(true);
    expect(proof.receiverViewTagMatched).toBe(true);
    expect(proof.receiverRecoveredAddress).toBe(proof.stealthAddress);
    expect(proof.handle).toBe('brando.passki.eth');
  });
});
