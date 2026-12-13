import { describe, expect, test } from 'bun:test';
import { deriveUltronSeed, ULTRON_ED25519_DWALLET } from '../ultron-dwallet.js';

describe('ultron dWallet seed', () => {
  test('deriveUltronSeed is sha256(secret || prefix || address) and curve-separated', async () => {
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(await deriveUltronSeed('k', '0xab', 'ed25519')).toEqual(sha256(enc('kultron-dkg:ed25519:0xab')));
    expect(await deriveUltronSeed('k', '0xab', 'secp256k1')).toEqual(sha256(enc('kultron-dkg:secp256k1:0xab')));
  });
  test('ed25519 dWallet ids are 0x-prefixed 32-byte object ids', () => {
    for (const id of Object.values(ULTRON_ED25519_DWALLET)) expect(id).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
