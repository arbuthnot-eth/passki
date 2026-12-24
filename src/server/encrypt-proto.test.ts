import { describe, expect, test } from 'bun:test';
import {
  decodeCreateInputResponse,
  encodeCreateInputRequest,
  mockEncryptCiphertextBytes,
} from './encrypt-proto.js';

describe('encrypt.v1 protobuf', () => {
  test('encodes CreateInput with chain, inputs, authorized, and network key', () => {
    const authorized = new Uint8Array(32).fill(1);
    const networkKey = new Uint8Array(32).fill(0x55);
    const ciphertext = mockEncryptCiphertextBytes(4, new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0]));
    const encoded = encodeCreateInputRequest({
      chain: 0,
      inputs: [{ ciphertextBytes: ciphertext, fheType: 4 }],
      proof: new Uint8Array(),
      authorized,
      networkEncryptionPublicKey: networkKey,
    });
    expect(encoded.byteLength).toBeGreaterThan(32);
    // field 4 (authorized) tag = 0x22
    expect([...encoded]).toContain(0x22);
    // field 5 (network key) tag = 0x2a
    expect([...encoded]).toContain(0x2a);
  });

  test('decodes repeated ciphertext identifiers from CreateInputResponse', () => {
    const id = new Uint8Array(32).fill(3);
    // manually: field 1, length-delimited, 32 bytes
    const payload = new Uint8Array(2 + 32);
    payload[0] = 0x0a;
    payload[1] = 32;
    payload.set(id, 2);
    expect(decodeCreateInputResponse(payload)).toEqual([id]);
  });
});
