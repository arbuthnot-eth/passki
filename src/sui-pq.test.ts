import { describe, expect, test } from 'bun:test';
import {
  MLDSA65_FLAG,
  MLDSA65_PUBLIC_KEY_SIZE,
  MLDSA65_SERIALIZED_SIGNATURE_SIZE,
  MLDSA65_SIGNATURE_SIZE,
  decodeSuiPrivateKeyPQ,
  deriveMlDsa65Keypair,
  encodeMlDsa65PrivateKey,
  isMlDsa65SerializedSignature,
  mlDsa65SeedToMnemonic,
  parseMlDsa65SerializedSignature,
  signSuiPersonalMessageMlDsa65,
  signSuiTransactionMlDsa65,
  verifyPersonalMessageSignaturePQ,
  verifySuiPersonalMessageMlDsa65,
  verifySuiTransactionMlDsa65,
} from './sui-pq.js';

describe('Sui Protocol 145 Post-Quantum ML-DSA-65 (0x07)', () => {
  const seed = new Uint8Array(32);
  for (let i = 0; i < 32; i++) seed[i] = (i * 11 + 7) & 0xff;

  test('derives deterministic 1952-byte ML-DSA-65 pubkey and 0x07 Sui address', () => {
    const kp1 = deriveMlDsa65Keypair(seed);
    const kp2 = deriveMlDsa65Keypair(seed);
    expect(kp1.publicKey.length).toBe(MLDSA65_PUBLIC_KEY_SIZE);
    expect(kp1.address).toMatch(/^0x[0-9a-f]{64}$/);
    expect(kp1.address).toBe(kp2.address);
    kp1.wipe();
    kp2.wipe();
    expect(kp1.seed.every((b) => b === 0)).toBe(true);
    expect(kp1.secretKey.every((b) => b === 0)).toBe(true);
  });

  test('signs and verifies PersonalMessage with 5262-byte 0x07 serialized signature', async () => {
    const kp = deriveMlDsa65Keypair(seed);
    const msg = new TextEncoder().encode('.SKI Sign-In\n' + kp.address);
    const signed = signSuiPersonalMessageMlDsa65(msg, kp.secretKey, kp.publicKey);
    expect(isMlDsa65SerializedSignature(signed.signature)).toBe(true);

    const parsed = parseMlDsa65SerializedSignature(signed.signature);
    expect(parsed?.flag).toBe(MLDSA65_FLAG);
    expect(parsed?.signature.length).toBe(MLDSA65_SIGNATURE_SIZE);
    expect(parsed?.publicKey.length).toBe(MLDSA65_PUBLIC_KEY_SIZE);
    expect(Buffer.from(signed.signature, 'base64').length).toBe(MLDSA65_SERIALIZED_SIGNATURE_SIZE);
    expect(parsed?.address).toBe(kp.address);

    const verified = verifySuiPersonalMessageMlDsa65(msg, signed.signature, kp.address);
    expect(verified.address).toBe(kp.address);
    expect(verified.scheme).toBe('MLDSA65');

    // Unified drop-in verifier also accepts ML-DSA-65
    const pk = await verifyPersonalMessageSignaturePQ(msg, signed.signature, { address: kp.address });
    expect(pk.toSuiAddress()).toBe(kp.address);
    expect(pk.flag()).toBe(0x07);

    // Tampered message or wrong address fails
    const badMsg = new TextEncoder().encode('.SKI Sign-In\n0xdead');
    expect(() => verifySuiPersonalMessageMlDsa65(badMsg, signed.signature, kp.address)).toThrow();
    expect(() =>
      verifySuiPersonalMessageMlDsa65(
        msg,
        signed.signature,
        '0x0000000000000000000000000000000000000000000000000000000000000001',
      ),
    ).toThrow();
    kp.wipe();
  });

  test('signs and verifies TransactionData with ML-DSA-65 (0x07)', () => {
    const kp = deriveMlDsa65Keypair(seed);
    const txBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const signed = signSuiTransactionMlDsa65(txBytes, kp.secretKey, kp.publicKey);
    const verified = verifySuiTransactionMlDsa65(txBytes, signed.signature, kp.address);
    expect(verified.address).toBe(kp.address);
    expect(() => verifySuiTransactionMlDsa65(new Uint8Array([9, 9, 9]), signed.signature, kp.address)).toThrow();
    kp.wipe();
  });

  test('round-trips suiprivkey1... Bech32 (0x07) and 24-word BIP-39 backup phrase', () => {
    const encoded = encodeMlDsa65PrivateKey(seed);
    expect(encoded.startsWith('suiprivkey1')).toBe(true);
    const decoded = decodeSuiPrivateKeyPQ(encoded);
    expect(decoded.scheme).toBe('MLDSA65');
    expect(decoded.flag).toBe(0x07);
    expect(Buffer.from(decoded.secretKey).toString('hex')).toBe(Buffer.from(seed).toString('hex'));

    const phrase = mlDsa65SeedToMnemonic(seed);
    expect(phrase.split(' ').length).toBe(24);
  });
});
