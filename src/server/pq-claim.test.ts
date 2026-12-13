import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../sui-pq.js';
import { pqRecordFromClaimSignature } from './pq-names.js';

const msg = new TextEncoder().encode('Passki claim brando.passki.eth');

describe('claiming from a PQ passkey binds passki.pq at once', () => {
  test('ML-DSA-65 claim signature → ml-dsa-65:<its address>', () => {
    const seed = new Uint8Array(32).fill(9);
    const kp = deriveMlDsa65Keypair(seed);
    const { signature } = signSuiPersonalMessageMlDsa65(msg, kp.secretKey, kp.publicKey);
    expect(pqRecordFromClaimSignature(msg, signature)).toBe(`ml-dsa-65:${kp.address}`);
  });
  test('classical (Ed25519) claim signature → null, nothing to bind', async () => {
    const { signature } = await Ed25519Keypair.generate().signPersonalMessage(msg);
    expect(pqRecordFromClaimSignature(msg, signature)).toBeNull();
  });
});
