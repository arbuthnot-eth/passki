/**
 * Sui Mainnet Post-Quantum Cryptography — ML-DSA-65 (NIST FIPS 204, Protocol 145).
 *
 * Wire-compatible bit-for-bit with Sui Mainnet Protocol 145 (Epoch 1336, Dec 9 2026)
 * and `@mysten/sui` 3.x `MLDSA65Keypair` / `MLDSA65PublicKey`:
 *   - Signature scheme flag: `0x07` (`SignatureScheme::MLDSA65`)
 *   - Secret key / seed:     32 bytes
 *   - Public key:            1,952 bytes
 *   - Signature:             3,309 bytes (hedged ML-DSA-65, empty FIPS 204 context)
 *   - Sui address:           `0x` + hex(BLAKE2b-256(0x07 || pubkey1952))
 *   - Signing digest:        BLAKE2b-256(messageWithIntent(intent, bytes))
 *   - Serialized signature:  base64(0x07 || sig3309 || pubkey1952) = 5,262 bytes
 */

import { bcs, fromBase64, toBase64 } from '@mysten/bcs';
import { messageWithIntent, type IntentScope } from '@mysten/sui/cryptography';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { blake2b } from '@noble/hashes/blake2.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { bech32 } from '@scure/base';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist as englishWordlist } from '@scure/bip39/wordlists/english.js';

export const MLDSA65_FLAG = 0x07;
export const MLDSA65_SEED_SIZE = 32;
export const MLDSA65_PUBLIC_KEY_SIZE = 1952;
export const MLDSA65_SIGNATURE_SIZE = 3309;
export const MLDSA65_SERIALIZED_SIGNATURE_SIZE =
  1 + MLDSA65_SIGNATURE_SIZE + MLDSA65_PUBLIC_KEY_SIZE; // 5262 bytes
export const SUI_PRIVATE_KEY_PREFIX = 'suiprivkey';

/** Encode a 32-byte FIPS 204 ML-DSA-65 seed as a standard Sui Bech32 `suiprivkey1...` string (flag 0x07). */
export function encodeMlDsa65PrivateKey(seed32: Uint8Array): string {
  if (seed32.length !== MLDSA65_SEED_SIZE) {
    throw new Error(`Expected ${MLDSA65_SEED_SIZE}-byte ML-DSA-65 seed, got ${seed32.length}`);
  }
  const flagged = new Uint8Array(1 + MLDSA65_SEED_SIZE);
  flagged[0] = MLDSA65_FLAG;
  flagged.set(seed32, 1);
  try {
    return bech32.encode(SUI_PRIVATE_KEY_PREFIX, bech32.toWords(flagged));
  } finally {
    flagged.fill(0);
  }
}

/** Encode a 32-byte ML-DSA-65 seed into a 24-word English BIP-39 backup phrase. */
export function mlDsa65SeedToMnemonic(seed32: Uint8Array): string {
  if (seed32.length !== MLDSA65_SEED_SIZE) {
    throw new Error(`Expected ${MLDSA65_SEED_SIZE}-byte seed for 24-word mnemonic`);
  }
  return entropyToMnemonic(seed32, englishWordlist);
}

/** Decode a Sui `suiprivkey1...` Bech32 key (Ed25519 0x00, Secp256k1 0x01, Secp256r1 0x02, or PQ ML-DSA-65 0x07). */
export function decodeSuiPrivateKeyPQ(bech32Key: string): {
  scheme: 'ED25519' | 'Secp256k1' | 'Secp256r1' | 'MLDSA65';
  flag: number;
  secretKey: Uint8Array;
} {
  const trimmed = bech32Key.trim();
  const { prefix, words } = bech32.decode(trimmed as `${string}1${string}`);
  if (prefix !== SUI_PRIVATE_KEY_PREFIX) {
    throw new Error(`Invalid Sui private key prefix "${prefix}" (expected "${SUI_PRIVATE_KEY_PREFIX}")`);
  }
  const bytes = new Uint8Array(bech32.fromWords(words));
  if (bytes.length !== 33) {
    throw new Error(`Invalid decoded Sui private key length: expected 33, got ${bytes.length}`);
  }
  const flag = bytes[0];
  const secretKey = bytes.slice(1);
  if (flag === 0x00) return { scheme: 'ED25519', flag, secretKey };
  if (flag === 0x01) return { scheme: 'Secp256k1', flag, secretKey };
  if (flag === 0x02) return { scheme: 'Secp256r1', flag, secretKey };
  if (flag === MLDSA65_FLAG) return { scheme: 'MLDSA65', flag, secretKey };
  throw new Error(`Unsupported Sui key scheme flag: 0x${flag.toString(16)}`);
}

export interface MlDsa65KeypairMaterial {
  seed: Uint8Array;
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  address: string;
  /** Zeroes seed and expanded secretKey in memory. */
  wipe: () => void;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** Derive the canonical 32-byte Sui address from a 1,952-byte ML-DSA-65 public key. */
export function mlDsa65PublicKeyToSuiAddress(publicKey: Uint8Array): string {
  if (publicKey.length !== MLDSA65_PUBLIC_KEY_SIZE) {
    throw new Error(
      `Invalid ML-DSA-65 public key length: expected ${MLDSA65_PUBLIC_KEY_SIZE}, got ${publicKey.length}`,
    );
  }
  const flagged = new Uint8Array(1 + MLDSA65_PUBLIC_KEY_SIZE);
  flagged[0] = MLDSA65_FLAG;
  flagged.set(publicKey, 1);
  return normalizeSuiAddress('0x' + bytesToHex(blake2b(flagged, { dkLen: 32 })));
}

/** Expand a 32-byte FIPS 204 seed into an ML-DSA-65 keypair and Sui address. */
export function deriveMlDsa65Keypair(seed32: Uint8Array): MlDsa65KeypairMaterial {
  if (seed32.length !== MLDSA65_SEED_SIZE) {
    throw new Error(
      `Invalid ML-DSA-65 seed length: expected ${MLDSA65_SEED_SIZE}, got ${seed32.length}`,
    );
  }
  const seed = Uint8Array.from(seed32);
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  const address = mlDsa65PublicKeyToSuiAddress(publicKey);
  return {
    seed,
    publicKey,
    secretKey,
    address,
    wipe() {
      seed.fill(0);
      secretKey.fill(0);
    },
  };
}

/** Compute the Sui BLAKE2b-256 intent digest for TransactionData or PersonalMessage. */
export function suiIntentDigest(bytes: Uint8Array, intent: IntentScope): Uint8Array {
  const payload =
    intent === 'PersonalMessage'
      ? bcs.byteVector().serialize(bytes).toBytes()
      : bytes;
  const intentMessage = messageWithIntent(intent, payload);
  return blake2b(intentMessage, { dkLen: 32 });
}

/** Serialize flag (0x07) || sig (3309) || pubkey (1952) as Base64 Sui signature. */
export function serializeMlDsa65Signature(
  signature: Uint8Array,
  publicKey: Uint8Array,
): string {
  if (signature.length !== MLDSA65_SIGNATURE_SIZE) {
    throw new Error(
      `Invalid ML-DSA-65 signature length: expected ${MLDSA65_SIGNATURE_SIZE}, got ${signature.length}`,
    );
  }
  if (publicKey.length !== MLDSA65_PUBLIC_KEY_SIZE) {
    throw new Error(
      `Invalid ML-DSA-65 public key length: expected ${MLDSA65_PUBLIC_KEY_SIZE}, got ${publicKey.length}`,
    );
  }
  const out = new Uint8Array(MLDSA65_SERIALIZED_SIGNATURE_SIZE);
  out[0] = MLDSA65_FLAG;
  out.set(signature, 1);
  out.set(publicKey, 1 + MLDSA65_SIGNATURE_SIZE);
  return toBase64(out);
}

/** Parse a Base64-encoded serialized Sui ML-DSA-65 signature, or null if not ML-DSA-65. */
export function parseMlDsa65SerializedSignature(signatureB64: string): {
  scheme: 'MLDSA65';
  flag: typeof MLDSA65_FLAG;
  signature: Uint8Array;
  publicKey: Uint8Array;
  address: string;
} | null {
  try {
    const raw = fromBase64(signatureB64);
    if (raw.length !== MLDSA65_SERIALIZED_SIGNATURE_SIZE || raw[0] !== MLDSA65_FLAG) {
      return null;
    }
    const signature = raw.subarray(1, 1 + MLDSA65_SIGNATURE_SIZE);
    const publicKey = raw.subarray(1 + MLDSA65_SIGNATURE_SIZE);
    return {
      scheme: 'MLDSA65',
      flag: MLDSA65_FLAG,
      signature,
      publicKey,
      address: mlDsa65PublicKeyToSuiAddress(publicKey),
    };
  } catch {
    return null;
  }
}

export function isMlDsa65SerializedSignature(signatureB64: string): boolean {
  return parseMlDsa65SerializedSignature(signatureB64) !== null;
}

/** Sign a Sui PersonalMessage using ML-DSA-65 (Protocol 145, flag 0x07). */
export function signSuiPersonalMessageMlDsa65(
  message: Uint8Array,
  secretKey: Uint8Array,
  publicKey: Uint8Array,
): { bytes: string; signature: string } {
  const digest = suiIntentDigest(message, 'PersonalMessage');
  const sig = ml_dsa65.sign(digest, secretKey);
  return {
    bytes: toBase64(message),
    signature: serializeMlDsa65Signature(sig, publicKey),
  };
}

/** Sign a Sui TransactionData payload using ML-DSA-65 (Protocol 145, flag 0x07). */
export function signSuiTransactionMlDsa65(
  txBytes: Uint8Array,
  secretKey: Uint8Array,
  publicKey: Uint8Array,
): { bytes: string; signature: string } {
  const digest = suiIntentDigest(txBytes, 'TransactionData');
  const sig = ml_dsa65.sign(digest, secretKey);
  return {
    bytes: toBase64(txBytes),
    signature: serializeMlDsa65Signature(sig, publicKey),
  };
}

/** Verify a Sui ML-DSA-65 PersonalMessage signature (throws on failure). */
export function verifySuiPersonalMessageMlDsa65(
  message: Uint8Array,
  signatureB64: string,
  expectedAddress?: string,
): { address: string; publicKey: Uint8Array; scheme: 'MLDSA65' } {
  const parsed = parseMlDsa65SerializedSignature(signatureB64);
  if (!parsed) {
    throw new Error('Signature is not a valid Sui ML-DSA-65 (0x07) signature');
  }
  if (expectedAddress && normalizeSuiAddress(expectedAddress) !== parsed.address) {
    throw new Error('ML-DSA-65 signature address mismatch');
  }
  const digest = suiIntentDigest(message, 'PersonalMessage');
  const ok = ml_dsa65.verify(parsed.signature, digest, parsed.publicKey);
  if (!ok) {
    throw new Error('Invalid ML-DSA-65 personal message signature');
  }
  return { address: parsed.address, publicKey: parsed.publicKey, scheme: 'MLDSA65' };
}

/** Verify a Sui ML-DSA-65 TransactionData signature (throws on failure). */
export function verifySuiTransactionMlDsa65(
  txBytes: Uint8Array,
  signatureB64: string,
  expectedAddress?: string,
): { address: string; publicKey: Uint8Array; scheme: 'MLDSA65' } {
  const parsed = parseMlDsa65SerializedSignature(signatureB64);
  if (!parsed) {
    throw new Error('Signature is not a valid Sui ML-DSA-65 (0x07) signature');
  }
  if (expectedAddress && normalizeSuiAddress(expectedAddress) !== parsed.address) {
    throw new Error('ML-DSA-65 signature address mismatch');
  }
  const digest = suiIntentDigest(txBytes, 'TransactionData');
  const ok = ml_dsa65.verify(parsed.signature, digest, parsed.publicKey);
  if (!ok) {
    throw new Error('Invalid ML-DSA-65 transaction signature');
  }
  return { address: parsed.address, publicKey: parsed.publicKey, scheme: 'MLDSA65' };
}

/**
 * Drop-in replacement for `@mysten/sui/verify`'s `verifyPersonalMessageSignature`
 * that supports Sui Mainnet Protocol 145 ML-DSA-65 (`0x07`) in addition to all
 * classical / zkLogin / SIP-9 Passkey schemes (`0x00`..`0x06`).
 */
export async function verifyPersonalMessageSignaturePQ(
  message: Uint8Array,
  signature: string,
  options?: { address?: string; client?: unknown },
): Promise<{ toSuiAddress(): string; flag(): number }> {
  if (isMlDsa65SerializedSignature(signature)) {
    const verified = verifySuiPersonalMessageMlDsa65(message, signature, options?.address);
    return {
      toSuiAddress: () => verified.address,
      flag: () => MLDSA65_FLAG,
    };
  }
  const { verifyPersonalMessageSignature } = await import('@mysten/sui/verify');
  return (await verifyPersonalMessageSignature(
    message,
    signature,
    options as Parameters<typeof verifyPersonalMessageSignature>[2],
  )) as { toSuiAddress(): string; flag(): number };
}

/**
 * Drop-in replacement for `@mysten/sui/verify`'s `verifyTransactionSignature`
 * that supports Sui Mainnet Protocol 145 ML-DSA-65 (`0x07`) in addition to all
 * classical / zkLogin / SIP-9 Passkey schemes (`0x00`..`0x06`).
 */
export async function verifyTransactionSignaturePQ(
  txBytes: Uint8Array,
  signature: string,
  options?: { address?: string; client?: unknown },
): Promise<{ toSuiAddress(): string; flag(): number }> {
  if (isMlDsa65SerializedSignature(signature)) {
    const verified = verifySuiTransactionMlDsa65(txBytes, signature, options?.address);
    return {
      toSuiAddress: () => verified.address,
      flag: () => MLDSA65_FLAG,
    };
  }
  const { verifyTransactionSignature } = await import('@mysten/sui/verify');
  return (await verifyTransactionSignature(
    txBytes,
    signature,
    options as Parameters<typeof verifyTransactionSignature>[2],
  )) as { toSuiAddress(): string; flag(): number };
}
