/**
 * Passki ERC-5564 / EIP-5564 Stealth Addresses (secp256k1, Scheme ID 1).
 *
 * Pure TypeScript, zero-server-trust implementation usable identically in
 * browsers (Brave, Safari, Chrome), Node/Bun, and Cloudflare Workers:
 *   - Canonical meta-address format: `st:eth:0x<33B spendingPubKey><33B viewingPubKey>`
 *   - Sender derives a fresh one-time unlinkable stealth address using ONLY the public meta-address
 *   - Recipient scans announcements with O(1) 1-byte `viewTag` fast-reject (filters 255/256 misses)
 *   - Recipient computes the exact stealth private key locally:
 *       `p_stealth = (p_spend + keccak256(p_view * R)) mod n`
 */

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

export const SECP256K1_ORDER =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export const EIP5564_SCHEME_ID = 1;

export interface ParsedStealthMetaAddress {
  chainPrefix: string;
  spendingPubKey: Uint8Array; // 33-byte compressed secp256k1 pubkey
  viewingPubKey: Uint8Array;  // 33-byte compressed secp256k1 pubkey
  spendingPubKeyHex: string;
  viewingPubKeyHex: string;
  metaAddress: string;
}

export interface GeneratedStealthAddress {
  scheme: 'eip-5564-secp256k1';
  schemeId: number;
  metaAddress: string;
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: string;
  spendingPubKey: string;
  viewingPubKey: string;
}

export interface StealthAnnouncement {
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: string;
  metadata?: string;
}

export interface StealthScanMatch {
  matched: boolean;
  viewTagMatched: boolean;
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: string;
  sharedSecretHashHex?: string;
}

export interface Eip5564RoundTripProof extends GeneratedStealthAddress {
  handle: string;
  chain: 'ethereum/base/l2s';
  receiverViewTagMatched: boolean;
  receiverRecoveredAddress: string;
  cryptographicallyMatched: boolean;
  stealthPrivKeyFingerprint: string;
  deriveMs: number;
  scanAndRecoverMs: number;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, '');
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let v = 0n;
  for (let i = 0; i < bytes.length; i++) {
    v = (v << 8n) | BigInt(bytes[i]);
  }
  return v;
}

function bigIntToBytes32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function uncompressedPubToEthAddress(uncompressed65: Uint8Array): string {
  if (uncompressed65.length !== 65 || uncompressed65[0] !== 0x04) {
    throw new Error('Expected 65-byte uncompressed secp256k1 public key');
  }
  const hash = keccak_256(uncompressed65.subarray(1));
  return `0x${bytesToHex(hash.subarray(12))}`;
}

/** Build canonical ERC-5564 stealth meta-address (`st:eth:0x<66B>`) from 32-byte spend & view keys. */
export function deriveStealthMetaAddress(
  spendPriv32: Uint8Array,
  viewPriv32: Uint8Array,
  chainPrefix = 'eth',
): ParsedStealthMetaAddress {
  if (spendPriv32.length !== 32 || viewPriv32.length !== 32) {
    throw new Error('Expected 32-byte spending and viewing private keys');
  }
  const spendingPubKey = secp256k1.getPublicKey(spendPriv32, true);
  const viewingPubKey = secp256k1.getPublicKey(viewPriv32, true);
  const spendingPubKeyHex = `0x${bytesToHex(spendingPubKey)}`;
  const viewingPubKeyHex = `0x${bytesToHex(viewingPubKey)}`;
  const metaAddress = `st:${chainPrefix}:0x${bytesToHex(spendingPubKey)}${bytesToHex(viewingPubKey)}`;
  return {
    chainPrefix,
    spendingPubKey,
    viewingPubKey,
    spendingPubKeyHex,
    viewingPubKeyHex,
    metaAddress,
  };
}

/** Parse a canonical ERC-5564 stealth meta-address (`st:eth:0x<132 hex chars>`). */
export function parseStealthMetaAddress(metaAddress: string): ParsedStealthMetaAddress {
  const m = /^st:([a-z0-9-]+):0x([0-9a-fA-F]{132})$/.exec(metaAddress.trim());
  if (!m) {
    throw new Error('Invalid ERC-5564 stealth meta-address format (expected st:<chain>:0x<66 bytes>)');
  }
  const chainPrefix = m[1];
  const hex = m[2].toLowerCase();
  const spendingPubKey = hexToBytes(hex.slice(0, 66));
  const viewingPubKey = hexToBytes(hex.slice(66, 132));
  // Validate both are valid points on secp256k1
  secp256k1.Point.fromBytes(spendingPubKey);
  secp256k1.Point.fromBytes(viewingPubKey);
  return {
    chainPrefix,
    spendingPubKey,
    viewingPubKey,
    spendingPubKeyHex: `0x${bytesToHex(spendingPubKey)}`,
    viewingPubKeyHex: `0x${bytesToHex(viewingPubKey)}`,
    metaAddress: `st:${chainPrefix}:0x${hex}`,
  };
}

/**
 * Sender-side ERC-5564 stealth address generation (uses ONLY public `metaAddress`).
 * Produces a fresh unlinkable one-time stealth address + ephemeral pubkey + 1-byte viewTag.
 */
export function generateStealthAddress(
  metaAddress: string,
  ephemeralPrivKey32?: Uint8Array,
): GeneratedStealthAddress {
  const parsed = parseStealthMetaAddress(metaAddress);
  const ephPriv = ephemeralPrivKey32 ?? secp256k1.utils.randomSecretKey();
  const ephPub = secp256k1.getPublicKey(ephPriv, true);
  const sharedCompressed = secp256k1.getSharedSecret(ephPriv, parsed.viewingPubKey, true);
  const hashedSecret = keccak_256(sharedCompressed);
  const viewTag = `0x${hashedSecret[0].toString(16).padStart(2, '0')}`;

  const spendPoint = secp256k1.Point.fromBytes(parsed.spendingPubKey);
  const offsetPoint = secp256k1.Point.fromBytes(secp256k1.getPublicKey(hashedSecret, false));
  const stealthUncompressed = spendPoint.add(offsetPoint).toBytes(false);
  const stealthAddress = uncompressedPubToEthAddress(stealthUncompressed);

  return {
    scheme: 'eip-5564-secp256k1',
    schemeId: EIP5564_SCHEME_ID,
    metaAddress: parsed.metaAddress,
    stealthAddress,
    ephemeralPubKey: `0x${bytesToHex(ephPub)}`,
    viewTag,
    spendingPubKey: parsed.spendingPubKeyHex,
    viewingPubKey: parsed.viewingPubKeyHex,
  };
}

/**
 * Recipient-side fast announcement check (O(1) 1-byte viewTag filter rejects 255/256 misses
 * before doing any elliptic-curve point addition). Uses ONLY `viewPriv32` + public `spendPub33`.
 */
export function checkStealthAnnouncement(params: {
  announcement: StealthAnnouncement;
  viewPriv32: Uint8Array;
  spendPub33: Uint8Array;
}): StealthScanMatch {
  const { announcement, viewPriv32, spendPub33 } = params;
  const ephPubBytes = hexToBytes(announcement.ephemeralPubKey);
  const sharedCompressed = secp256k1.getSharedSecret(viewPriv32, ephPubBytes, true);
  const hashedSecret = keccak_256(sharedCompressed);
  const expectedTag = `0x${hashedSecret[0].toString(16).padStart(2, '0')}`;
  const viewTagMatched = expectedTag === announcement.viewTag.trim().toLowerCase();
  if (!viewTagMatched) {
    return {
      matched: false,
      viewTagMatched: false,
      stealthAddress: announcement.stealthAddress,
      ephemeralPubKey: announcement.ephemeralPubKey,
      viewTag: announcement.viewTag,
    };
  }
  const spendPoint = secp256k1.Point.fromBytes(spendPub33);
  const offsetPoint = secp256k1.Point.fromBytes(secp256k1.getPublicKey(hashedSecret, false));
  const derivedAddress = uncompressedPubToEthAddress(spendPoint.add(offsetPoint).toBytes(false));
  const matched = derivedAddress.toLowerCase() === announcement.stealthAddress.trim().toLowerCase();
  return {
    matched,
    viewTagMatched: true,
    stealthAddress: derivedAddress,
    ephemeralPubKey: announcement.ephemeralPubKey,
    viewTag: expectedTag,
    sharedSecretHashHex: matched ? `0x${bytesToHex(hashedSecret)}` : undefined,
  };
}

/** Batch-scan ERC-5564 announcements locally with view-tag acceleration. */
export function scanStealthAnnouncements(params: {
  announcements: StealthAnnouncement[];
  viewPriv32: Uint8Array;
  spendPub33: Uint8Array;
}): StealthScanMatch[] {
  const hits: StealthScanMatch[] = [];
  for (const announcement of params.announcements) {
    try {
      const res = checkStealthAnnouncement({
        announcement,
        viewPriv32: params.viewPriv32,
        spendPub33: params.spendPub33,
      });
      if (res.matched) hits.push(res);
    } catch {
      // Skip malformed announcements cleanly
    }
  }
  return hits;
}

/**
 * Recipient-side stealth private key recovery:
 *   `p_stealth = (p_spend + keccak256(p_view * R)) mod SECP256K1_ORDER`
 * Caller should `.fill(0)` the returned `stealthPrivKey32` after signing.
 */
export function computeStealthPrivateKey(params: {
  ephemeralPubKey: string;
  viewPriv32: Uint8Array;
  spendPriv32: Uint8Array;
}): { stealthPrivKey32: Uint8Array; stealthAddress: string } {
  const ephPubBytes = hexToBytes(params.ephemeralPubKey);
  const sharedCompressed = secp256k1.getSharedSecret(params.viewPriv32, ephPubBytes, true);
  const hashedSecret = keccak_256(sharedCompressed);
  const pSpend = bytesToBigInt(params.spendPriv32) % SECP256K1_ORDER;
  const hScalar = bytesToBigInt(hashedSecret) % SECP256K1_ORDER;
  const pStealth = (pSpend + hScalar) % SECP256K1_ORDER;
  if (pStealth === 0n) {
    throw new Error('Degenerate stealth scalar (zero)');
  }
  const stealthPrivKey32 = bigIntToBytes32(pStealth);
  const stealthAddress = uncompressedPubToEthAddress(secp256k1.getPublicKey(stealthPrivKey32, false));
  return { stealthPrivKey32, stealthAddress };
}

/** Deterministic handle-scoped demo/default meta-address keys for ENSv2 `eip5564.stealth` records. */
export function deriveHandleStealthKeys(label: string, seedAddress: string): {
  spendPriv32: Uint8Array;
  viewPriv32: Uint8Array;
  parsed: ParsedStealthMetaAddress;
} {
  const cleanLabel = label.trim().toLowerCase();
  const cleanSeed = seedAddress.trim().toLowerCase();
  const spendPriv32 = sha256(new TextEncoder().encode(`passki:eip5564:spend:${cleanLabel}:${cleanSeed}`));
  const viewPriv32 = sha256(new TextEncoder().encode(`passki:eip5564:view:${cleanLabel}:${cleanSeed}`));
  const parsed = deriveStealthMetaAddress(spendPriv32, viewPriv32, 'eth');
  return { spendPriv32, viewPriv32, parsed };
}

/** Full verifiable Sender -> Announcement -> View-Tag Scan -> Stealth Private Key Recovery proof. */
export function runEip5564RoundTripProof(label: string, seedAddress: string): Eip5564RoundTripProof {
  const { spendPriv32, viewPriv32, parsed } = deriveHandleStealthKeys(label, seedAddress);
  const t0 = performance.now();
  const sent = generateStealthAddress(parsed.metaAddress);
  const deriveMs = Math.round((performance.now() - t0) * 100) / 100;

  const t1 = performance.now();
  const scan = checkStealthAnnouncement({
    announcement: {
      stealthAddress: sent.stealthAddress,
      ephemeralPubKey: sent.ephemeralPubKey,
      viewTag: sent.viewTag,
    },
    viewPriv32,
    spendPub33: parsed.spendingPubKey,
  });
  const recovered = computeStealthPrivateKey({
    ephemeralPubKey: sent.ephemeralPubKey,
    viewPriv32,
    spendPriv32,
  });
  const stealthPrivKeyFingerprint = `sha256:${bytesToHex(sha256(recovered.stealthPrivKey32)).slice(0, 16)}…`;
  recovered.stealthPrivKey32.fill(0);
  spendPriv32.fill(0);
  viewPriv32.fill(0);
  const scanAndRecoverMs = Math.round((performance.now() - t1) * 100) / 100;

  return {
    ...sent,
    handle: `${label.trim().toLowerCase()}.passki.eth`,
    chain: 'ethereum/base/l2s',
    receiverViewTagMatched: scan.viewTagMatched,
    receiverRecoveredAddress: recovered.stealthAddress,
    cryptographicallyMatched: scan.matched && recovered.stealthAddress === sent.stealthAddress,
    stealthPrivKeyFingerprint,
    deriveMs,
    scanAndRecoverMs,
  };
}
