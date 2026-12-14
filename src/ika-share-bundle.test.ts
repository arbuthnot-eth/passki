import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { bytesToHex, verifyEncryptionKeyBundle } from './ika-share-bundle.js';

async function bundle(kp = Ed25519Keypair.generate()) {
  const encryptionKey = crypto.getRandomValues(new Uint8Array(96));
  return {
    curve: 'secp256k1' as const,
    encryptionKeyAddress: kp.getPublicKey().toSuiAddress(),
    encryptionKey: bytesToHex(encryptionKey),
    encryptionKeySignature: bytesToHex(await kp.sign(encryptionKey)),
    signerPublicKey: bytesToHex(kp.getPublicKey().toRawBytes()),
  };
}

describe('verifyEncryptionKeyBundle (public half of a linked login\'s Ika key)', () => {
  test('accepts a self-consistent bundle and normalizes it', async () => {
    const b = await bundle();
    const v = await verifyEncryptionKeyBundle({ ...b, encryptionKeyAddress: b.encryptionKeyAddress.toUpperCase().replace('0X', '0x') });
    expect(v.encryptionKeyAddress).toBe(b.encryptionKeyAddress);
    expect(v.encryptionKey).toBe(b.encryptionKey);
  });
  test('rejects a signature that does not cover the encryption key', async () => {
    const b = await bundle();
    const flipped = b.encryptionKey.slice(0, -2) + (b.encryptionKey.endsWith('00') ? '01' : '00');
    await expect(verifyEncryptionKeyBundle({ ...b, encryptionKey: flipped })).rejects.toThrow(/signature is not valid/);
  });
  test('rejects an address that is not derived from the signer key (Ika files the key under ed25519_address)', async () => {
    const b = await bundle();
    await expect(verifyEncryptionKeyBundle({ ...b, encryptionKeyAddress: Ed25519Keypair.generate().toSuiAddress() })).rejects.toThrow(/does not match/);
  });
  test('rejects unknown curves and malformed input', async () => {
    const b = await bundle();
    await expect(verifyEncryptionKeyBundle({ ...b, curve: 'secp256r1' as never })).rejects.toThrow(/curve/);
    await expect(verifyEncryptionKeyBundle({ ...b, signerPublicKey: 'zz' })).rejects.toThrow();
    await expect(verifyEncryptionKeyBundle(null)).rejects.toThrow();
  });
});
