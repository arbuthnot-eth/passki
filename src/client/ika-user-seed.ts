/**
 * Recoverable root seed for a user's IKA share-encryption keys.
 *
 * The user's dWallet secret share is stored on-chain, encrypted to keys
 * derived from a 32-byte root seed (`UserShareEncryptionKeys.fromRootSeedKey`).
 * If that seed is lost, the share can never be decrypted and the dWallet
 * can never sign. So the seed must be re-derivable, without storing it.
 *
 * We derive it from a wallet signature over a fixed, address-bound message:
 *
 *     seed = sha256("passki-ika-user-share-seed:v1" ‖ signatureBytes)
 *
 * This only works if the wallet signs deterministically (Ed25519, or
 * RFC-6979 ECDSA). The first derivation in a session signs twice and
 * refuses to continue if the two signatures differ, before any DKG runs,
 * so a non-deterministic wallet can never produce an unrecoverable dWallet.
 *
 * Exposure: anyone who obtains this exact signature can decrypt the user
 * share. That alone cannot sign: IKA 2PC-MPC also needs the network's
 * share, and the network only signs messages approved via the
 * DWalletCap, which stays in the user's wallet.
 *
 * The seed is cached in memory only (never localStorage).
 *
 * Wallets that can't sign deterministically (WebAuthn passkeys, hedged
 * ML-DSA-65 agent keys) use a seed source instead of a signature:
 *
 *   prf:          seed = HKDF-SHA256(ikm = WebAuthn PRF output,
 *                                    salt = "passki-ika-user-share-seed:prf:v1",
 *                                    info = address)
 *   local-secret: seed = HKDF-SHA256(ikm = local secret / keypair seed,
 *                                    salt = "passki-ika-user-share-seed:local:v1",
 *                                    info = address)
 *
 * Both are re-derivable from material the wallet already holds, so the
 * dWallet stays recoverable without ever storing the seed.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { fromBase64 } from '@mysten/sui/utils';

const SEED_DOMAIN = 'passki-ika-user-share-seed:v1';

export type SignPersonalMessage = (message: Uint8Array) => Promise<{ signature: string }>;

const cache = new Map<string, Uint8Array>();

export function userSeedMessage(address: string): Uint8Array {
  return new TextEncoder().encode(
    `passki.xyz — unlock your cross-chain wallet\n\n` +
    `Signing this re-creates the key that decrypts your IKA dWallet share. ` +
    `It does not move funds or approve a transaction. Only sign this on passki.xyz.\n\n` +
    `${SEED_DOMAIN}\naddress: ${address.toLowerCase()}`,
  );
}

function seedFromSignature(signatureB64: string): Uint8Array {
  const sig = fromBase64(signatureB64);
  const domain = new TextEncoder().encode(SEED_DOMAIN);
  const input = new Uint8Array(domain.length + sig.length);
  input.set(domain, 0);
  input.set(sig, domain.length);
  return sha256(input);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export class NonDeterministicWalletError extends Error {
  constructor(walletHint = 'This wallet') {
    super(
      `${walletHint} produced two different signatures for the same message, ` +
      `so passki can't re-create your dWallet key later. Cross-chain wallets ` +
      `need a wallet that signs deterministically.`,
    );
    this.name = 'NonDeterministicWalletError';
  }
}

/** Fixed WebAuthn PRF eval input (`extensions.prf.eval.first`) for the IKA seed. */
export function ikaPrfSalt(address: string): Uint8Array {
  return sha256(new TextEncoder().encode(`${SEED_DOMAIN}:prf-input\naddress: ${address.toLowerCase()}`));
}

export type UserSeedSource =
  | { kind: 'signature'; signPersonalMessage: SignPersonalMessage }
  | { kind: 'prf'; prfOutput: Uint8Array }
  | { kind: 'local-secret'; secret: Uint8Array };

function hkdfSeed(ikm: Uint8Array, salt: string, address: string): Uint8Array {
  if (!(ikm instanceof Uint8Array) || ikm.length < 32) throw new Error('Seed material must be at least 32 bytes');
  const enc = new TextEncoder();
  return hkdf(sha256, ikm, enc.encode(salt), enc.encode(address.toLowerCase()), 32);
}

/** Seed from a WebAuthn PRF output (passkey wallets). */
export function seedFromPrf(address: string, prfOutput: Uint8Array): Uint8Array {
  return hkdfSeed(prfOutput, `${SEED_DOMAIN}:prf:v1`, address);
}

/** Seed from a local secret, e.g. an ML-DSA-65 agent keypair seed (hedged signatures). */
export function seedFromLocalSecret(address: string, secret: Uint8Array): Uint8Array {
  return hkdfSeed(secret, `${SEED_DOMAIN}:local:v1`, address);
}

/**
 * Root seed from any supported source. `signature` keeps the original
 * deterministic-wallet derivation (byte-for-byte backward compatible).
 */
export async function resolveUserEncryptionSeed(
  address: string,
  source: UserSeedSource,
  opts: { verify: boolean } = { verify: true },
): Promise<Uint8Array> {
  if (source.kind === 'signature') return deriveUserEncryptionSeed(address, source.signPersonalMessage, opts);
  const key = address.toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;
  const seed = source.kind === 'prf' ? seedFromPrf(address, source.prfOutput) : seedFromLocalSecret(address, source.secret);
  cache.set(key, seed);
  return seed;
}

/**
 * Derive (or return the cached) root seed for `address`.
 *
 * @param verify  Sign twice and require identical signatures. Must be true
 *                before creating a new dWallet. Can be false when re-deriving
 *                for an existing dWallet (a wrong seed just fails to decrypt).
 */
export async function deriveUserEncryptionSeed(
  address: string,
  signPersonalMessage: SignPersonalMessage,
  opts: { verify: boolean; fallback?: Exclude<UserSeedSource, { kind: 'signature' }> },
): Promise<Uint8Array> {
  const key = address.toLowerCase();
  const cached = cache.get(key);
  if (cached) return cached;

  const message = userSeedMessage(address);
  const first = seedFromSignature((await signPersonalMessage(message)).signature);
  if (opts.verify) {
    const second = seedFromSignature((await signPersonalMessage(message)).signature);
    if (!equalBytes(first, second)) {
      // Passkey / hedged ML-DSA-65 wallet: use its PRF or local secret instead.
      if (opts.fallback) return resolveUserEncryptionSeed(address, opts.fallback);
      throw new NonDeterministicWalletError();
    }
  }
  cache.set(key, first);
  return first;
}

/** Drop the cached seed (call on disconnect / account switch). */
export function clearUserEncryptionSeed(address?: string): void {
  if (address) cache.delete(address.toLowerCase());
  else cache.clear();
}
