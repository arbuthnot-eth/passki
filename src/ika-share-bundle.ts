/**
 * Public half of an Ika user-share encryption key, as a linked Passki login publishes it.
 *
 * Every field here is public on-chain once registered (coordinator \`register_encryption_key\`
 * stores exactly these bytes). Nothing secret: no seed, no decryption key, no share.
 *
 *   encryptionKeyAddress = ed25519_address(signerPublicKey)       (Move: address::ed25519_address)
 *   encryptionKeySignature = Ed25519(signer, encryptionKey)       (Move: ed25519_verify on register)
 *
 * Shared by the Worker registry (to reject garbage before storing it) and the browser
 * (to re-check before paying for a re-encryption). Mirrors the guard the Ika SDK runs in
 * \`requestReEncryptUserShareFor\` against the on-chain key.
 */
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519';

export type IkaCurveName = 'secp256k1' | 'ed25519';

export interface EncryptionKeyBundle {
  curve: IkaCurveName;
  /** Sui address of the share-signing Ed25519 key (where Ika files the encryption key). */
  encryptionKeyAddress: string;
  /** Class-groups encryption key, hex. */
  encryptionKey: string;
  /** Ed25519 signature over encryptionKey, hex. */
  encryptionKeySignature: string;
  /** Raw 32-byte Ed25519 public key, hex. */
  signerPublicKey: string;
}

/** Ika's numeric curve ids (Curve enum in @ika.xyz/sdk hash-signature-validation). */
export const IKA_CURVE_NUMBER: Record<IkaCurveName, number> = { secp256k1: 0, ed25519: 2 };

export function sanitizeCurve(raw: unknown): IkaCurveName {
  const c = String(raw ?? '').trim().toLowerCase();
  if (c === 'secp256k1' || c === 'ed25519') return c;
  throw new Error('curve must be secp256k1 or ed25519');
}

const HEX_RE = /^(0x)?[0-9a-f]*$/i;

export function hexToBytes(hex: string): Uint8Array {
  const h = (hex || '').trim();
  if (!HEX_RE.test(h)) throw new Error('Invalid hex');
  const s = h.startsWith('0x') || h.startsWith('0X') ? h.slice(2) : h;
  if (s.length % 2) throw new Error('Invalid hex length');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array | number[]): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const MAX_ENCRYPTION_KEY_BYTES = 8192;

/**
 * Throws unless the bundle is self-consistent: signature verifies over the encryption key and the
 * address is the one Ika will derive from the signer key. Returns a normalized copy.
 */
export async function verifyEncryptionKeyBundle(raw: Partial<EncryptionKeyBundle> | null | undefined): Promise<EncryptionKeyBundle> {
  if (!raw || typeof raw !== 'object') throw new Error('Encryption key bundle required');
  const curve = sanitizeCurve(raw.curve);
  const encryptionKey = hexToBytes(String(raw.encryptionKey ?? ''));
  const signature = hexToBytes(String(raw.encryptionKeySignature ?? ''));
  const signer = hexToBytes(String(raw.signerPublicKey ?? ''));
  if (encryptionKey.length === 0 || encryptionKey.length > MAX_ENCRYPTION_KEY_BYTES) throw new Error('Encryption key has an invalid size');
  if (signature.length !== 64) throw new Error('Encryption key signature must be 64 bytes');
  if (signer.length !== 32) throw new Error('Signer public key must be 32 bytes');
  const pk = new Ed25519PublicKey(signer);
  if (!(await pk.verify(encryptionKey, signature))) throw new Error('Encryption key signature is not valid');
  const derived = pk.toSuiAddress().toLowerCase();
  const claimed = String(raw.encryptionKeyAddress ?? '').trim().toLowerCase();
  if (claimed !== derived) throw new Error('Encryption key address does not match its signer key');
  return {
    curve,
    encryptionKeyAddress: derived,
    encryptionKey: bytesToHex(encryptionKey),
    encryptionKeySignature: bytesToHex(signature),
    signerPublicKey: bytesToHex(signer),
  };
}
