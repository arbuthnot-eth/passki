import { beforeEach, describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { toBase64 } from '@mysten/sui/utils';
import {
  clearUserEncryptionSeed,
  deriveUserEncryptionSeed,
  ikaPrfSalt,
  NonDeterministicWalletError,
  resolveUserEncryptionSeed,
  seedFromLocalSecret,
  seedFromPrf,
} from '../ika-user-seed.js';
import { deriveMlDsa65Keypair, mlDsa65PublicKeyToSuiAddress, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

const kp = Ed25519Keypair.generate();
const addr = kp.toSuiAddress();
const deterministic = async (m: Uint8Array) => ({ signature: (await kp.signPersonalMessage(m)).signature });
const prf = new Uint8Array(32).fill(0x42);

describe('IKA user seed — PRF and local-secret sources', () => {
  beforeEach(() => clearUserEncryptionSeed());

  test('PRF seed is deterministic, 32 bytes, address-bound', () => {
    const a = seedFromPrf(addr, prf);
    expect(a.length).toBe(32);
    expect(Array.from(seedFromPrf(addr.toUpperCase().replace('0X', '0x'), prf))).toEqual(Array.from(a));
    expect(Array.from(seedFromPrf('0x' + '1'.repeat(64), prf))).not.toEqual(Array.from(a));
    expect(Array.from(seedFromPrf(addr, new Uint8Array(32).fill(0x43)))).not.toEqual(Array.from(a));
  });

  test('PRF and local-secret derivations are domain separated', () => {
    expect(Array.from(seedFromPrf(addr, prf))).not.toEqual(Array.from(seedFromLocalSecret(addr, prf)));
  });

  test('rejects short seed material', () => {
    expect(() => seedFromPrf(addr, new Uint8Array(16))).toThrow();
    expect(() => seedFromLocalSecret(addr, new Uint8Array(0))).toThrow();
  });

  test('PRF eval input is fixed per address', () => {
    expect(Array.from(ikaPrfSalt(addr))).toEqual(Array.from(ikaPrfSalt(addr.toUpperCase().replace('0X', '0x'))));
    expect(ikaPrfSalt(addr).length).toBe(32);
  });

  test('ML-DSA-65 agent: hedged signatures fail the signature path, local secret re-derives the same seed', async () => {
    const seed32 = new Uint8Array(32).fill(9);
    const m = deriveMlDsa65Keypair(seed32);
    const agentAddr = mlDsa65PublicKeyToSuiAddress(m.publicKey);
    const hedged = async (msg: Uint8Array) => ({ signature: signSuiPersonalMessageMlDsa65(msg, m.secretKey, m.publicKey).signature });
    const s1 = await hedged(new Uint8Array([1])), s2 = await hedged(new Uint8Array([1]));
    if (s1.signature !== s2.signature) {
      await expect(deriveUserEncryptionSeed(agentAddr, hedged, { verify: true })).rejects.toBeInstanceOf(NonDeterministicWalletError);
    }
    clearUserEncryptionSeed();
    const a = await resolveUserEncryptionSeed(agentAddr, { kind: 'local-secret', secret: seed32 });
    clearUserEncryptionSeed();
    const b = await resolveUserEncryptionSeed(agentAddr, { kind: 'local-secret', secret: seed32 });
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  test('passkey wallet: non-deterministic signatures fall back to the PRF seed', async () => {
    let n = 0;
    const random = async () => ({ signature: toBase64(new Uint8Array(97).fill(++n)) });
    const seed = await deriveUserEncryptionSeed(addr, random, { verify: true, fallback: { kind: 'prf', prfOutput: prf } });
    expect(Array.from(seed)).toEqual(Array.from(seedFromPrf(addr, prf)));
  });

  test('signature source stays byte-for-byte backward compatible', async () => {
    const legacy = await deriveUserEncryptionSeed(addr, deterministic, { verify: true });
    clearUserEncryptionSeed();
    const viaSource = await resolveUserEncryptionSeed(addr, { kind: 'signature', signPersonalMessage: deterministic });
    expect(Array.from(viaSource)).toEqual(Array.from(legacy));
    // A deterministic wallet ignores the fallback.
    clearUserEncryptionSeed();
    const withFallback = await deriveUserEncryptionSeed(addr, deterministic, { verify: true, fallback: { kind: 'prf', prfOutput: prf } });
    expect(Array.from(withFallback)).toEqual(Array.from(legacy));
  });
});
