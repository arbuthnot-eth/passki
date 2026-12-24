/**
 * Hand-written proto3 codec for `encrypt.v1.EncryptService`.
 *
 * Schema vendored from dwallet-labs/encrypt-pre-alpha `proto/encrypt_service.proto`.
 * Pre-alpha mock ciphertexts use the executor's 17-byte layout:
 * `[fhe_type(1) || value_le(16)]`.
 */

import {
  decodeFields,
  encodeBytesField,
  encodeMessage,
  encodeVarintField,
  firstBytes,
  firstVarint,
  allBytes,
} from './proto-codec.js';

export const ENCRYPT_CHAIN_SOLANA = 0;

export interface EncryptEncryptedInput {
  ciphertextBytes: Uint8Array;
  fheType: number;
}

export interface EncryptCreateInputRequest {
  chain: number;
  inputs: EncryptEncryptedInput[];
  proof: Uint8Array;
  authorized: Uint8Array;
  networkEncryptionPublicKey: Uint8Array;
}

function encodeEncryptedInput(input: EncryptEncryptedInput): Uint8Array {
  const parts: Uint8Array[] = [];
  if (input.ciphertextBytes.byteLength > 0) {
    parts.push(encodeBytesField(1, input.ciphertextBytes));
  }
  if (input.fheType !== 0) parts.push(encodeVarintField(2, input.fheType));
  return encodeMessage(parts);
}

export function encodeCreateInputRequest(req: EncryptCreateInputRequest): Uint8Array {
  const parts: Uint8Array[] = [];
  if (req.chain !== 0) parts.push(encodeVarintField(1, req.chain));
  for (const input of req.inputs) {
    parts.push(encodeBytesField(2, encodeEncryptedInput(input)));
  }
  if (req.proof.byteLength > 0) parts.push(encodeBytesField(3, req.proof));
  if (req.authorized.byteLength > 0) parts.push(encodeBytesField(4, req.authorized));
  if (req.networkEncryptionPublicKey.byteLength > 0) {
    parts.push(encodeBytesField(5, req.networkEncryptionPublicKey));
  }
  return encodeMessage(parts);
}

export function encodeCreateInputResponse(ids: Uint8Array[]): Uint8Array {
  return encodeMessage(ids.map((id) => encodeBytesField(1, id)));
}

export function decodeCreateInputResponse(buf: Uint8Array): Uint8Array[] {
  return allBytes(decodeFields(buf), 1);
}

export function encodeReadCiphertextRequest(req: {
  message: Uint8Array;
  signature: Uint8Array;
  signer: Uint8Array;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (req.message.byteLength > 0) parts.push(encodeBytesField(1, req.message));
  if (req.signature.byteLength > 0) parts.push(encodeBytesField(2, req.signature));
  if (req.signer.byteLength > 0) parts.push(encodeBytesField(3, req.signer));
  return encodeMessage(parts);
}

export function decodeReadCiphertextResponse(buf: Uint8Array): {
  value: Uint8Array;
  fheType: number;
  digest: Uint8Array;
} {
  const fields = decodeFields(buf);
  return {
    value: firstBytes(fields, 1) ?? new Uint8Array(),
    fheType: Number(firstVarint(fields, 2) ?? 0n),
    digest: firstBytes(fields, 3) ?? new Uint8Array(),
  };
}

/**
 * Pre-alpha mock encryption used by the official TypeScript client.
 * Layout: `[fhe_type(1) || value_le(16)]`.
 */
export function mockEncryptCiphertextBytes(fheType: number, valueLe: Uint8Array): Uint8Array {
  const buf = new Uint8Array(17);
  buf[0] = fheType & 0xff;
  buf.set(valueLe.subarray(0, 16), 1);
  return buf;
}
