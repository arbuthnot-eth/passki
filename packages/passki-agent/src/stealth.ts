/**
 * Per-agent / per-app unlinkable addresses, built on Passki's existing primitives (no new crypto):
 *   - Sui: an app-scoped ML-DSA-65 key, HKDF-SHA256(agent seed, app) → its own post-quantum Sui address. Each app
 *     (or login domain) sees a different address; without the agent's seed nobody can link them to each other or to
 *     the agent's main address. The agent can always re-derive (and sign / spend from) any of them.
 *   - EVM: an ERC-5564 stealth meta-address for the agent (src/stealth-eip5564.ts) and, per app, a stealth address
 *     generated from it with an app-scoped ephemeral key: deterministic for the agent, recoverable with the standard
 *     ERC-5564 scan, unlinkable for everyone else. `fresh` makes a one-time address instead.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  SECP256K1_ORDER,
  deriveStealthMetaAddress,
  generateStealthAddress,
  type GeneratedStealthAddress,
} from '../../../src/stealth-eip5564.js';

export const APP_STEALTH_SALT = 'passki/agent/app-stealth/v1';
const enc = new TextEncoder();

/**
 * Canonical app scope: a URL or bare host becomes its lowercase host (https://Example.com/x → example.com), anything
 * else must already be a short id (claude-code, cursor, grok-bot, api.example.com:8443).
 */
export function normalizeAppScope(app: string): string {
  const raw = String(app ?? '').trim();
  if (!raw) throw new Error('app is required (a domain like example.com or an id like claude-code)');
  let scope = raw.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(scope)) {
    try { scope = new URL(scope).host; } catch { throw new Error('Invalid app URL "' + app + '"'); }
  }
  if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(scope)) throw new Error('Invalid app "' + app + '" (use a domain or an id of letters, digits, . _ : -)');
  return scope;
}

function derive(rootSeed: Uint8Array, info: string, length = 32): Uint8Array {
  if (rootSeed.length !== 32) throw new Error('Expected a 32-byte agent seed');
  return hkdf(sha256, rootSeed, enc.encode(APP_STEALTH_SALT), enc.encode(info), length);
}

/** Uniform secp256k1 scalar in [1, n-1] from 48 HKDF bytes (bias < 2^-128). */
function scalar(rootSeed: Uint8Array, info: string): Uint8Array {
  let v = 0n;
  for (const b of derive(rootSeed, info, 48)) v = (v << 8n) | BigInt(b);
  v = (v % (SECP256K1_ORDER - 1n)) + 1n;
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}

/** 32-byte ML-DSA-65 seed for the agent's identity at `app` (feed to PasskiAgent internals / deriveMlDsa65Keypair). */
export function deriveAppSeed(rootSeed: Uint8Array, app: string): Uint8Array {
  return derive(rootSeed, 'sui-mldsa65:' + normalizeAppScope(app));
}

/** The agent's ERC-5564 spend/view keys and public meta-address (st:eth:0x…). Keep the private halves local. */
export function deriveAgentStealthKeys(rootSeed: Uint8Array): { spendPriv32: Uint8Array; viewPriv32: Uint8Array; metaAddress: string } {
  const spendPriv32 = scalar(rootSeed, 'eip5564:spend');
  const viewPriv32 = scalar(rootSeed, 'eip5564:view');
  return { spendPriv32, viewPriv32, metaAddress: deriveStealthMetaAddress(spendPriv32, viewPriv32, 'eth').metaAddress };
}

export interface AppEvmStealth extends GeneratedStealthAddress { app: string; fresh: boolean }

/**
 * ERC-5564 stealth address for `app`, paid to the agent's own meta-address. Deterministic per app unless `fresh`
 * (then a random one-time ephemeral key). Publish `ephemeralPubKey` + `viewTag` as the announcement if a
 * scanner should find it; the agent can always recompute it.
 */
export function deriveAppEvmStealthAddress(rootSeed: Uint8Array, app: string, opts: { fresh?: boolean } = {}): AppEvmStealth {
  const scope = normalizeAppScope(app);
  const { metaAddress } = deriveAgentStealthKeys(rootSeed);
  const eph = opts.fresh ? secp256k1.utils.randomSecretKey() : scalar(rootSeed, 'eip5564:ephemeral:' + scope);
  try {
    return { ...generateStealthAddress(metaAddress, eph), app: scope, fresh: !!opts.fresh };
  } finally {
    eph.fill(0);
  }
}

/** Sender side: a one-time stealth address for someone else's ERC-5564 meta-address (st:eth:0x…). */
export function generateStealthAddressFor(metaAddress: string): GeneratedStealthAddress {
  return generateStealthAddress(metaAddress);
}
