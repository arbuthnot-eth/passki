/**
 * Ultron's ed25519 dWallet constants + the deterministic encryption-seed derivation the UltronSigningAgent still
 * needs (re-encrypt / stealth signing). The sol@ultron USDC recovery tooling is offline-only (see the scripts
 * directory) and is deliberately not importable from the Worker tree.
 */

/** Ultron's ed25519 dWallet (sol@ultron) and the encrypted user share that unlocks it. */
export const ULTRON_ED25519_DWALLET = {
  dwalletId: '0x1a5e6b22b81cd644e15314b451212d9cadb6cd1446c466754760cc5a65ac82a9',
  encryptedShareId: '0x960914d549e3511d552d15930ac03c9d6c073bf61fb9291b1bc8b2e3d6231252',
} as const;

// Public salt suffixes for deterministic seed derivation. MUST match src/server/index.ts /api/cache/rumble-ultron-seed
// exactly, otherwise the keys derived here won't decrypt the share that was encrypted with the browser-side seed.
const SEED_PREFIX_ED25519 = 'ultron-dkg:ed25519:';
const SEED_PREFIX_SECP256K1 = 'ultron-dkg:secp256k1:';

/** The deterministic 32-byte encryption seed for ultron's dWallet of the given curve: sha256(secret || prefix || address). */
export async function deriveUltronSeed(keeperPrivateKey: string, ultronAddress: string, curve: 'ed25519' | 'secp256k1'): Promise<Uint8Array> {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const prefix = curve === 'ed25519' ? SEED_PREFIX_ED25519 : SEED_PREFIX_SECP256K1;
  const keeperBytes = new TextEncoder().encode(keeperPrivateKey);
  const saltBytes = new TextEncoder().encode(prefix + ultronAddress);
  const seedInput = new Uint8Array(keeperBytes.length + saltBytes.length);
  seedInput.set(keeperBytes, 0);
  seedInput.set(saltBytes, keeperBytes.length);
  return sha256(seedInput);
}
