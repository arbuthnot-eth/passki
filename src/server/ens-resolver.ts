// ENS CCIP-read gateway — Beldum Iron Defense (#167).
//
// Responds to ENSIP-10 wildcard lookups for subnames under any parent in
// ACCEPTED_PARENTS (whelm.eth, waap.eth). The on-chain
// `OffchainResolver` contract on mainnet reverts `OffchainLookup` when
// a wallet queries e.g. `alice.waap.eth`; the wallet follows the
// EIP-3668 redirect to `/ens-resolver/{sender}/{data}.json` on this
// worker, we decode the inner `resolve(name, data)` call, pull the
// label's chain addresses from the SUIAMI roster + on-chain IKA
// dWallets, ABI-encode the answer, sign it with the gateway signer,
// and return `{data: 0x…}`. The resolver contract verifies the
// signature against its constructor-registered signer list and
// returns the decoded answer to the wallet.
//
// Signer secret: `ENS_SIGNER_PRIVATE_KEY` (32-byte hex, no 0x needed,
// 0x tolerated). Generate with `openssl rand -hex 32`; its derived
// address goes into the resolver contract's `signers` array at deploy
// time. Rotating = redeploy + new signer address + `setResolver`.

import type { Context } from 'hono';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { deriveHandleStealthKeys } from '../stealth-eip5564.js';
import { senderDeriveSuiStealth } from './agents/weavile-stealth-derive.js';
import { lookupSuinsName, isSuinsHolder, type SuinsName } from './suins-lookup.js';
import { IMBIBED_PARENT, resolveImbibed, doClient } from './imbibed-subnames.js';

// Inlined meta-address parser — mirrors `parseMetaAddress` in
// `src/client/weavile-meta.ts` but avoids the transitive `@noble/curves`
// import (which the client file references without a `.js` suffix, a
// bundler-only convention that bun:test / Workers runtime don't honour).
// Keeping a local copy here is cheap and insulates the gateway path
// from client-side churn. Format: `ska:<id>:<chain>=<hex>(|<chain>=<hex>)*`.
interface MetaAddressParts {
  ikaDwalletId: string;
  viewPubkeysByChain: Record<string, string>;
}
function parseMetaAddressLocal(metaStr: string): MetaAddressParts {
  if (!metaStr.startsWith('ska:')) throw new Error('missing ska: prefix');
  const rest = metaStr.slice(4);
  const firstColon = rest.indexOf(':');
  if (firstColon < 0) throw new Error('missing view-keys segment');
  const idPart = rest.slice(0, firstColon);
  const viewPart = rest.slice(firstColon + 1);
  if (!/^0x[0-9a-fA-F]+$/.test(idPart)) throw new Error('bad ika_dwallet_id');
  const viewPubkeysByChain: Record<string, string> = {};
  if (viewPart.length > 0) {
    for (const segment of viewPart.split('|')) {
      const eq = segment.indexOf('=');
      if (eq < 0) throw new Error(`bad segment "${segment.slice(0, 20)}"`);
      const chain = segment.slice(0, eq);
      const pk = segment.slice(eq + 1);
      if (!/^[a-z0-9]+$/.test(chain)) throw new Error(`bad chain "${chain}"`);
      if (!/^0x[0-9a-fA-F]+$/.test(pk)) throw new Error(`bad pubkey for "${chain}"`);
      viewPubkeysByChain[chain] = pk;
    }
  }
  return { ikaDwalletId: idPart, viewPubkeysByChain };
}
import {
  bytesToHex,
  hexToBytes,
  concat,
  encodeAbiParameters,
  decodeAbiParameters,
  toHex,
  pad,
} from 'viem';

// ENSIP-10 + inner resolver selectors we serve (ENSv1 + ENSv2 UniversalResolver compatible).
const SEL_RESOLVE         = '0x9061b923'; // resolve(bytes,bytes)
const SEL_ADDR            = '0x3b3b57de'; // addr(bytes32)
const SEL_ADDR_COINTYPE   = '0xf1cb7e06'; // addr(bytes32,uint256)
const SEL_TEXT            = '0x59d1d43c'; // text(bytes32,string)
const SEL_CONTENTHASH     = '0xbc1c58d1'; // contenthash(bytes32)
const SEL_MULTICALL       = '0xac9650d8'; // multicall(bytes[])

// SLIP-44 + ENSIP-11 / ENSIP-19 coin types.
const COIN_BTC  = 0n;
const COIN_ETH  = 60n;
const COIN_TRON = 195n;
const COIN_SOL  = 501n;
const COIN_SUI  = 784n;
// Legacy SLIP-44 EVM-compatible coin types still queried by some wallets
// alongside ENSIP-11/ENSIP-19 `0x80000000 | chainId` and default EVM `0x80000000`.
const LEGACY_EVM_COINTYPES: ReadonlySet<bigint> = new Set([
  60n,    // Ethereum
  61n,    // Ethereum Classic
  714n,   // BNB
  966n,   // Polygon (MATIC/POL)
  9000n,  // Avalanche C-Chain
  9006n,  // BNB Smart Chain
  52752n, // Celo
]);

// ─── ENSIP-9 Binary Multicoin Encoders ──────────────────────────────
// ENSv2 UniversalResolver, viem, ethers, app.ens.domains, and all wallets
// decode `addr(bytes32, uint256)` using ENSIP-9 binary coin formats (NOT
// UTF-8 ASCII strings!).

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

export function decodeBase58(input: string): Uint8Array | null {
  const s = input.trim();
  if (!s) return null;
  let num = 0n;
  for (const ch of s) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    num = num * 58n + BigInt(idx);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of s) {
    if (ch === '1') leadingZeros += 1;
    else break;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

function convertBits(data: number[], fromBits: number, toBits: number, padBits: boolean): Uint8Array | null {
  let acc = 0;
  let bits = 0;
  const maxv = (1 << toBits) - 1;
  const out: number[] = [];
  for (const value of data) {
    if (value < 0 || (value >> fromBits) !== 0) return null;
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >> bits) & maxv);
    }
  }
  if (padBits) {
    if (bits > 0) out.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return new Uint8Array(out);
}

/** Encode a Bitcoin address (bc1q… / bc1p… / 1… / 3…) as ENSIP-9 scriptPubKey bytes. */
export function encodeBtcEnsip9(addr: string): `0x${string}` | null {
  const s = addr.trim();
  const lower = s.toLowerCase();
  if (lower.startsWith('bc1') || lower.startsWith('tb1')) {
    const sep = lower.lastIndexOf('1');
    if (sep < 1 || sep + 7 > lower.length) return null;
    const dataPart = lower.slice(sep + 1);
    const vals: number[] = [];
    for (const ch of dataPart) {
      const idx = BECH32_CHARSET.indexOf(ch);
      if (idx < 0) return null;
      vals.push(idx);
    }
    const witnessVersion = vals[0];
    if (witnessVersion > 16) return null;
    // Strip witness version (first 5-bit word) and 6-char checksum (last 6 words)
    const program = convertBits(vals.slice(1, -6), 5, 8, false);
    if (!program || program.length < 2 || program.length > 40) return null;
    const op = witnessVersion === 0 ? 0x00 : 0x50 + witnessVersion;
    const script = new Uint8Array(2 + program.length);
    script[0] = op;
    script[1] = program.length;
    script.set(program, 2);
    return bytesToHex(script);
  }
  // Legacy Base58Check P2PKH (0x00) or P2SH (0x05): 1-byte version + 20-byte hash + 4-byte checksum
  const raw = decodeBase58(s);
  if (!raw || raw.length !== 25) return null;
  const ver = raw[0];
  const hash20 = raw.slice(1, 21);
  if (ver === 0x00) {
    // OP_DUP OP_HASH160 0x14 <20B> OP_EQUALVERIFY OP_CHECKSIG
    return bytesToHex(concat([new Uint8Array([0x76, 0xa9, 0x14]), hash20, new Uint8Array([0x88, 0xac])]));
  }
  if (ver === 0x05) {
    // OP_HASH160 0x14 <20B> OP_EQUAL
    return bytesToHex(concat([new Uint8Array([0xa9, 0x14]), hash20, new Uint8Array([0x87])]));
  }
  return null;
}

/** Encode a Solana Base58 pubkey as ENSIP-9 32-byte raw public key. */
export function encodeSolEnsip9(addr: string): `0x${string}` | null {
  const raw = decodeBase58(addr.trim());
  if (!raw || raw.length !== 32) return null;
  return bytesToHex(raw);
}

/** Encode a Sui 0x… address as ENSIP-9 32-byte raw address. */
export function encodeSuiEnsip9(addr: string): `0x${string}` | null {
  const clean = addr.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{1,64}$/.test(clean)) return null;
  return `0x${clean.padStart(64, '0')}`;
}

/** Encode a 20-byte EVM address (validates 40 hex chars). */
export function encodeEvmEnsip9(addr: string): `0x${string}` | null {
  const clean = addr.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(clean)) return null;
  return `0x${clean}`;
}

/** Encode a TRON address (either T… Base58Check or derived from 20-byte EVM address as 0x41 || 20B). */
export function encodeTronEnsip9(tronOrEth: string): `0x${string}` | null {
  const s = tronOrEth.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) {
    return `0x41${s.slice(2).toLowerCase()}`;
  }
  const raw = decodeBase58(s);
  if (raw && raw.length === 25 && raw[0] === 0x41) {
    return bytesToHex(raw.slice(0, 21));
  }
  return null;
}

// Parents this gateway serves subnames under. New entries go live the
// moment L1 binds `ENS.setResolver(namehash(<parent>), gatewayAddr)`.
// passki.eth is the flagship parent (active through 2030 on 0x9e82…3314),
// alongside waap.eth and legacy whelm.eth.
const ACCEPTED_PARENTS: ReadonlySet<string> = new Set([
  'passki.eth',
  'waap.eth',
  'whelm.eth',
]);

// Response TTL — how far in the future we sign the expiry. 5 min
// matches cb.id / Namestone conventions; long enough to ride through
// one confirmation cycle without being so long that signer rotation
// leaves stale answers floating.
const SIG_TTL_SEC = 300n;

// SUIAMI roster on Sui mainnet.
const SUIAMI_ROSTER_OBJ = '0x30b45c51a34b20b5ab99e8c493a82c332e9502e5f4380d1be6cc79e712eaab1d';
const SUI_GQL_URL = 'https://graphql.mainnet.sui.io/graphql';
const SUI_RPC_URL = 'https://sui-rpc.publicnode.com';

// ─── DNS wire-format name decoder ───────────────────────────────────
//
// ENS passes names as length-prefixed labels, e.g.
//   0x05 "alice" 0x04 "waap" 0x03 "eth" 0x00
// Returns labels lowercased.
function decodeDnsName(bytes: Uint8Array): string[] {
  const labels: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const len = bytes[i];
    if (len === 0) break;
    if (i + 1 + len > bytes.length) throw new Error('malformed DNS name');
    labels.push(new TextDecoder().decode(bytes.slice(i + 1, i + 1 + len)).toLowerCase());
    i += 1 + len;
  }
  return labels;
}

// ─── SUIAMI roster lookup ───────────────────────────────────────────
//
// The roster is dual-keyed; both `name_hash` (Sui-side) and `ens_hash`
// (set via `set_ens_identity`, Beldum Take Down) share the same
// vector<u8> dynamic field namespace. We try ens_hash first
// (`keccak256("<label>.waap.eth")`), fall back to the bare name hash
// in case the user has a Sui entry but hasn't called `ensIssue` yet.

type RosterRecord = {
  name: string;
  sui_address: string;
  chains: Record<string, string>;
  dwallet_caps: string[];
};

// SUIAMI original-id; dynamic-field type strings reference the original
// package per Sui's type resolution (upgrades preserve original id for
// type namespacing).
const SUIAMI_ORIGINAL_ID = '0x2c1d63b3b314f9b6e96c33e9a3bca4faaa79a69a5729e5d2e8ac09d70e1052fa';

async function queryDf(typeStr: string, bcs: Uint8Array): Promise<any> {
  const b64 = btoa(String.fromCharCode(...bcs));
  const q = `{ object(address:"${SUIAMI_ROSTER_OBJ}"){ dynamicField(name:{type:"${typeStr}",bcs:"${b64}"}){ value{ ...on MoveValue{ json } } } } }`;
  const r = await fetch(SUI_GQL_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: q }),
  });
  const j = await r.json() as any;
  return j?.data?.object?.dynamicField?.value?.json ?? null;
}

function decodeRecord(rec: any): RosterRecord | null {
  if (!rec) return null;
  const chains: Record<string, string> = {};
  for (const { key, value } of rec.chains?.contents ?? []) chains[key] = value;
  return {
    name: rec.name ?? '',
    sui_address: rec.sui_address ?? '',
    chains,
    dwallet_caps: rec.dwallet_caps ?? [],
  };
}

// Edge-cache TTL for roster lookups. Records change rarely (register,
// revoke, mutate), so 60s absorbs the hot path for fintech resolvers
// hitting the same label thousands of times without staling so long
// that revocations linger.
const ROSTER_CACHE_TTL_SEC = 60;

async function lookupRosterUncached(bareLabel: string, parent: string): Promise<RosterRecord | null> {
  const ensName = `${bareLabel}.${parent}`;
  const ensHash = keccak_256(new TextEncoder().encode(ensName));
  const nameHash = keccak_256(new TextEncoder().encode(bareLabel));

  // ENS namespace first — typed EnsHashKey wrapper, disjoint from
  // Sui-name namespace, overwrite-protected. BCS: struct with single
  // `hash: vector<u8>` field → `ULEB128(len) || hash_bytes`. For a
  // 32-byte hash: 0x20 prefix + 32 bytes = 33 bytes total.
  const ensBcs = new Uint8Array(33);
  ensBcs[0] = 32;
  ensBcs.set(ensHash, 1);
  const ensType = `${SUIAMI_ORIGINAL_ID}::roster::EnsHashKey`;
  const fromEns = decodeRecord(await queryDf(ensType, ensBcs));
  if (fromEns) return fromEns;

  // Fallback: raw vector<u8> name_hash (Sui-name side, gated by SuiNS
  // NFT ownership via set_identity — can't be hijacked).
  return decodeRecord(await queryDf('vector<u8>', nameHash));
}

// Cache wrapper for lookupRoster. Uses caches.default so every CF
// colo serves a fresh copy; coordinating across colos via KV isn't
// worth the latency hit for a 60s window.
// v6 PublicChains whitelist — per-address dynamic field under
// `PublicChainsKey { addr }`. If the key exists, the record's ENS
// exposure is intersected with `visible`; chains outside the
// whitelist return null. If absent, v5 fallback applies and the full
// `record.chains` is exposed.
async function lookupPublicChains(suiAddress: string): Promise<Record<string, string> | null> {
  // BCS for PublicChainsKey { addr: address } = 32-byte address only
  const addrBytes = new Uint8Array(32);
  const hex = suiAddress.replace(/^0x/, '').padStart(64, '0');
  for (let i = 0; i < 32; i++) addrBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const typeStr = `${SUIAMI_ORIGINAL_ID}::roster::PublicChainsKey`;
  const raw = await queryDf(typeStr, addrBytes);
  if (!raw) return null;
  const out: Record<string, string> = {};
  for (const { key, value } of raw.visible?.contents ?? []) out[key] = value;
  return out;
}

// Per-address SUIAMI record (keyed by the Sui address itself) — used to
// fill other chains for the SuiNS fallback.
async function lookupRosterByAddress(suiAddress: string): Promise<RosterRecord | null> {
  const addrBytes = new Uint8Array(32);
  const hex = suiAddress.replace(/^0x/, '').padStart(64, '0');
  for (let i = 0; i < 32; i++) addrBytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return decodeRecord(await queryDf('address', addrBytes));
}

// v6 Guest lookup. BCS for GuestKey { parent_hash: vector<u8>, label: vector<u8> } =
// ULEB128(parent_len) || parent_bytes || ULEB128(label_len) || label_bytes.
// Both parent_hash and label are caller-defined byte vectors.
async function lookupGuest(parentHash: Uint8Array, label: string): Promise<{ target: string; chain: string; expires_ms: number } | null> {
  const labelBytes = new TextEncoder().encode(label);
  // ULEB128 encode length (our values are always small — single byte)
  const bcs = new Uint8Array(1 + parentHash.length + 1 + labelBytes.length);
  bcs[0] = parentHash.length;
  bcs.set(parentHash, 1);
  bcs[1 + parentHash.length] = labelBytes.length;
  bcs.set(labelBytes, 1 + parentHash.length + 1);
  const typeStr = `${SUIAMI_ORIGINAL_ID}::roster::GuestKey`;
  const raw = await queryDf(typeStr, bcs);
  if (!raw) return null;
  const expires_ms = Number(raw.expires_ms);
  if (Date.now() >= expires_ms) return null; // TTL enforced at read
  return {
    target: raw.target ?? '',
    chain: raw.chain ?? '',
    expires_ms,
  };
}

// Sneasel Metal Claw — stealth-guest hot-addr lookup. BCS for
// `GuestStealthKey { parent_hash: vector<u8>, label: vector<u8> }` is
// identical to `GuestKey` (two vector<u8> fields, ULEB128 length
// prefixes). When present + live this takes precedence over the
// plaintext `GuestKey` path so `hermes.guest.whelm.eth` (and its
// SuiNS mirror `hermes.guest.sui`) resolves to
// the rotating `hot_addr` and never exposes the sealed cold
// destination on-chain.
async function lookupGuestStealth(parentHash: Uint8Array, label: string): Promise<{ hotAddr: string; chain: string; expiresMs: number; sweepDelegate: string } | null> {
  const labelBytes = new TextEncoder().encode(label);
  const bcs = new Uint8Array(1 + parentHash.length + 1 + labelBytes.length);
  bcs[0] = parentHash.length;
  bcs.set(parentHash, 1);
  bcs[1 + parentHash.length] = labelBytes.length;
  bcs.set(labelBytes, 1 + parentHash.length + 1);
  const typeStr = `${SUIAMI_ORIGINAL_ID}::roster::GuestStealthKey`;
  const raw = await queryDf(typeStr, bcs);
  if (!raw) return null;
  const expiresMs = Number(raw.expires_ms);
  if (Date.now() >= expiresMs) return null; // ms-based TTL matches Move side
  return {
    hotAddr: raw.hot_addr ?? '',
    chain: raw.chain ?? '',
    expiresMs,
    sweepDelegate: raw.sweep_delegate ?? '',
  };
}

async function lookupRoster(bareLabel: string, parent: string): Promise<RosterRecord | null> {
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = cache ? new Request(`https://cache.internal/ens-resolver/roster/${parent}/${bareLabel}`) : null;
  if (cache && key) {
    const hit = await cache.match(key);
    if (hit) {
      const body = await hit.text();
      return body === 'null' ? null : (JSON.parse(body) as RosterRecord);
    }
  }
  const fresh = await lookupRosterUncached(bareLabel, parent).catch(() => null);
  if (cache && key) {
    await cache.put(
      key,
      new Response(fresh ? JSON.stringify(fresh) : 'null', {
        headers: { 'cache-control': `public, max-age=${ROSTER_CACHE_TTL_SEC}` },
      }),
    );
  }
  return fresh;
}

// ─── IKA dWallet pubkey → Solana base58 address ─────────────────────
//
// For chains the roster doesn't store plaintext (SOL / BTC / ETH all
// live encrypted in the Walrus blob normally), derive from the
// IKA-custodied DWallet object: curve tag + public_output bytes. We
// follow the same path used to pull `superteam.sui`'s SOL address
// (2026-04-17): dWalletCap → dwallet_id → DWallet.state.public_output
// → parse BCS `Option<vector<u8>>` header → raw 32 bytes = ed25519
// pubkey for curve=2 / compressed secp256k1 for curve=0.

async function fetchDwalletPubkey(dwalletId: string): Promise<{ curve: number; pubkey: Uint8Array } | null> {
  const r = await fetch(SUI_RPC_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_getObject',
      params: [dwalletId, { showContent: true }] }),
  });
  const j = await r.json() as any;
  const f = j?.result?.data?.content?.fields;
  if (!f) return null;
  const curve = Number(f.curve);
  const po: any[] = f?.state?.fields?.public_output ?? [];
  if (po.length < 34 || po[0] !== 1 || po[1] !== 32) return null;
  const pubkey = Uint8Array.from(po.slice(2, 34).map(Number));
  return { curve, pubkey };
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) { out = BASE58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}

// dWallet pubkeys are immutable post-DKG — cache aggressively.
// 1h TTL is plenty; the only "change" would be a user rumbling a new
// dWallet which creates a *new* cap id, so stale entries are harmless.
const DWALLET_CACHE_TTL_SEC = 3600;

async function resolveSolFromCaps(caps: string[]): Promise<string | null> {
  if (caps.length === 0) return null;
  const cache = caches.default;
  // Deterministic key across caps set (order-insensitive).
  const keyStr = [...caps].sort().join('|');
  const cacheKey = new Request(`https://cache.internal/ens-resolver/sol-caps/${encodeURIComponent(keyStr)}`);
  const hit = await cache.match(cacheKey);
  if (hit) {
    const body = await hit.text();
    return body === 'null' ? null : body;
  }

  // dWalletCap points at a DWallet; curve=2 is ed25519 (Solana). Race
  // caps in parallel; first curve=2 wins.
  const results = await Promise.all(caps.map(async (capId) => {
    const r = await fetch(SUI_RPC_URL, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_getObject',
        params: [capId, { showContent: true }] }),
    });
    const j = await r.json() as any;
    const dwalletId = j?.result?.data?.content?.fields?.dwallet_id;
    if (!dwalletId) return null;
    const dw = await fetchDwalletPubkey(dwalletId);
    if (!dw || dw.curve !== 2) return null;
    return base58(dw.pubkey);
  }));
  const sol = results.find(Boolean) ?? null;
  await cache.put(
    cacheKey,
    new Response(sol ?? 'null', {
      headers: { 'cache-control': `public, max-age=${DWALLET_CACHE_TTL_SEC}` },
    }),
  );
  return sol;
}

// ─── Personal-mode stealth resolution (Beldum Double Hit, #167) ────
//
// A SUIAMI record is "personal mode" for stealth purposes when its
// `chains` map carries an `ska` entry whose value parses as a Weavile
// meta-address (format `ska:<id>:<chain>=<hex>(|<chain>=<hex>)*`). If
// no `ska` key is present, the identity is "service mode" and the
// gateway returns the stable `sui_address` as before.
//
// When personal-mode resolution lands for a `addr(node, 784)` query,
// the gateway:
//   1. Spins a fresh ephemeral ed25519 keypair (no persistence).
//   2. ECDH-derives the shared secret with the recipient's viewPub.
//   3. Computes stealthPub = spendPub + h·G where h = sha256(shared).
//   4. Blake2b-hashes the stealthPub into a one-time Sui address.
//   5. Logs the ephemeralPub so the downstream sendWhelm flow (or a
//      follow-up announcement channel) can publish it for the
//      recipient's scanner.
//
// NOTE: the meta-address encoding carries ONE pubkey per chain. Per
// EIP-5564 / Umbra stealth semantics, that pubkey serves as both the
// view key AND the spend key for the v1 scaffold — a fully separated
// key pair ships in a later Weavile move. For the gateway path, we
// treat it as the viewPub AND spendPub; the math still yields a fresh
// stealth addr per call.

export type IdentityMode = 'personal' | 'service';

/** Return 'personal' when the record carries a parseable `ska:` meta. */
export function identityMode(record: RosterRecord | null): IdentityMode {
  if (!record) return 'service';
  const ska = record.chains?.ska;
  if (!ska || !ska.startsWith('ska:')) return 'service';
  try {
    parseMetaAddressLocal(ska);
    return 'personal';
  } catch {
    return 'service';
  }
}

/** Seam for injecting a deterministic ephemeral key source under test.
 *  Production returns a 32-byte random ed25519 seed per call. */
export interface EphemeralKeySource {
  freshEd25519Seed(): Uint8Array;
}

const defaultEphemeralSource: EphemeralKeySource = {
  freshEd25519Seed(): Uint8Array {
    return ed25519.utils.randomPrivateKey();
  },
};

let ephemeralSource: EphemeralKeySource = defaultEphemeralSource;

/** Test-only: override the ephemeral key source. Callers must restore
 *  with `setEphemeralKeySource(null)` after the test. */
export function setEphemeralKeySource(src: EphemeralKeySource | null): void {
  ephemeralSource = src ?? defaultEphemeralSource;
}

/**
 * Resolve the Sui address to return for `addr(node, 784)` given an
 * identity record and desired mode. Personal mode derives a one-time
 * stealth address via sender-side ECDH; service mode falls back to the
 * record's stable sui_address (or explicit chains['sui']).
 *
 * Returns `{ addr, ephemeralPubHex? }` — ephemeralPubHex is only set
 * when a stealth derivation ran, so callers can publish it.
 */
export function resolveSuiAddr(
  record: RosterRecord | null,
  mode: IdentityMode,
): { addr: string | null; ephemeralPubHex?: string } {
  if (!record) return { addr: null };
  const stable = record.chains?.sui ?? record.sui_address ?? null;
  if (mode === 'service') return { addr: stable };

  // Personal mode: parse ska, require a `sui=` segment, derive.
  const ska = record.chains?.ska;
  if (!ska) return { addr: stable };
  let parts;
  try {
    parts = parseMetaAddressLocal(ska);
  } catch {
    return { addr: stable };
  }
  const suiPubHex = parts.viewPubkeysByChain['sui'];
  if (!suiPubHex) return { addr: stable };

  try {
    const seed = ephemeralSource.freshEd25519Seed();
    // Meta-address carries one pubkey per chain; v1 scaffold treats
    // it as both view + spend. A later move splits them.
    const out = senderDeriveSuiStealth({
      ephemeralPriv: seed,
      viewPub: suiPubHex,
      spendPub: suiPubHex,
    });
    const ephemeralPubHex = Array.from(out.ephemeralPub, (b) => b.toString(16).padStart(2, '0')).join('');
    return { addr: out.suiAddress, ephemeralPubHex };
  } catch (err) {
    // Derivation failed (malformed pubkey etc.) — fall back to stable.
    console.error('[ens-resolver] stealth derivation failed:', err);
    return { addr: stable };
  }
}

// ─── Gateway signature ──────────────────────────────────────────────
//
// Matches ensdomains/offchain-resolver's SignatureVerifier.sol:
//   message = 0x1900 || resolver || uint64(expires) || keccak(callData) || keccak(result)
//   sig = eth_sign(keccak(message))   // EIP-191 prefix-less, raw keccak
// 65 bytes (r ‖ s ‖ v).

function privateKeyBytes(hex: string): Uint8Array {
  const stripped = hex.replace(/^0x/, '');
  if (stripped.length !== 64) throw new Error('ENS_SIGNER_PRIVATE_KEY must be 32 bytes hex');
  return hexToBytes(`0x${stripped}`);
}

export function signResolverMessage(
  privKey: Uint8Array,
  resolver: `0x${string}`,
  expires: bigint,
  extraData: Uint8Array,
  result: Uint8Array,
): Uint8Array {
  const msg = concat([
    hexToBytes('0x1900'),
    hexToBytes(resolver),
    hexToBytes(pad(toHex(expires), { size: 8 })),
    keccak_256(extraData),
    keccak_256(result),
  ]);
  const digest = keccak_256(msg);
  // @noble/curves v2: `prehash: false` (digest is already keccak256) and
  // `format: 'recovered'` returns 65 bytes: [recovery(1B), r(32B), s(32B)].
  // Ethereum ecrecover expects 65 bytes: [r(32B), s(32B), v = recovery + 27].
  const recSig = secp256k1.sign(digest, privKey, { prehash: false, format: 'recovered' }) as Uint8Array;
  const recovery = recSig[0];
  const r = recSig.slice(1, 33);
  const s = recSig.slice(33, 65);
  return concat([r, s, new Uint8Array([recovery + 27])]);
}

function encodeContenthashResult(hexBytes: `0x${string}` = '0x'): Uint8Array {
  return hexToBytes(encodeAbiParameters([{ type: 'bytes' }], [hexBytes]));
}

function setEnsCors(c: Context): void {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type');
}

// ─── ABI encoders per inner selector ────────────────────────────────

function encodeAddrResult(addr: string | null): Uint8Array {
  return hexToBytes(
    encodeAbiParameters(
      [{ type: 'address' }],
      [(addr ?? '0x0000000000000000000000000000000000000000') as `0x${string}`],
    ),
  );
}

function encodeAddrCoinTypeResult(bytesAddr: string | null): Uint8Array {
  return hexToBytes(
    encodeAbiParameters(
      [{ type: 'bytes' }],
      [(bytesAddr ?? '0x') as `0x${string}`],
    ),
  );
}

function encodeTextResult(value: string): Uint8Array {
  return hexToBytes(encodeAbiParameters([{ type: 'string' }], [value]));
}

// ─── Signer-address helper — derives the public ETH address that the
// Worker signs CCIP-read responses from. Called by deployOffchainResolver
// to stamp the correct signer into the contract's constructor.

export async function handleEnsSignerAddress(c: Context): Promise<Response> {
  const signerHex = (c.env as any).ENS_SIGNER_PRIVATE_KEY as string | undefined;
  if (!signerHex) return c.json({ error: 'ENS_SIGNER_PRIVATE_KEY not configured' }, 500);
  try {
    const priv = privateKeyBytes(signerHex);
    const pub = secp256k1.getPublicKey(priv, false); // uncompressed, 65 bytes (0x04 || X || Y)
    const addrBytes = keccak_256(pub.slice(1)).slice(-20);
    const addr = '0x' + bytesToHex(addrBytes).slice(2);
    return c.json({ address: addr.toLowerCase() });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
}

// ─── Main handler ───────────────────────────────────────────────────

export async function handleEnsCcipRead(c: Context): Promise<Response> {
  setEnsCors(c);
  // Rate limit per source IP. 60 req/min window — a single fintech
  // batch rarely hits this; a DoS burst gets a 429 before we spend
  // signer time or upstream Sui quota.
  const rateLimiter = (c.env as any).ENS_RATE_LIMITER as
    | { limit: (opts: { key: string }) => Promise<{ success: boolean }> }
    | undefined;
  if (rateLimiter) {
    const ip = c.req.header('cf-connecting-ip')
      ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
      ?? 'unknown';
    const { success } = await rateLimiter.limit({ key: ip });
    if (!success) {
      return c.json({ error: 'rate limit exceeded' }, 429);
    }
  }

  let senderParam = c.req.param('sender') ?? '';
  let dataParam = c.req.param('data') ?? '';
  if ((!senderParam || !dataParam) && c.req.method === 'POST') {
    try {
      const body = (await c.req.json()) as { sender?: string; data?: string };
      if (!senderParam && body.sender) senderParam = body.sender;
      if (!dataParam && body.data) dataParam = body.data;
    } catch {}
  }
  const sender = senderParam as `0x${string}`;
  const data = hexToBytes(dataParam.replace(/\.json$/, '') as `0x${string}`);
  const signerHex = (c.env as any).ENS_SIGNER_PRIVATE_KEY as string | undefined;
  if (!signerHex) {
    return c.json({ error: 'ENS_SIGNER_PRIVATE_KEY not configured' }, 500);
  }

  // Outer selector must be resolve(bytes,bytes) (ENSIP-10).
  const outerSel = bytesToHex(data.slice(0, 4));
  if (outerSel.toLowerCase() !== SEL_RESOLVE) {
    return c.json({ error: `unexpected selector ${outerSel}` }, 400);
  }
  // OffchainResolver.sol passes `extraData = abi.encode(name, data)` (= `data.slice(4)`)
  // into `resolveWithProof(response, extraData)`, so the signature MUST hash `extraData`.
  const extraData = data.slice(4);
  const [dnsName, innerCall] = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'bytes' }],
    bytesToHex(extraData),
  ) as [`0x${string}`, `0x${string}`];

  const labels = decodeDnsName(hexToBytes(dnsName));

  // imbibed.eth universal usernames — served from the ImbibedSubnames
  // Durable Object (claims made in the passki UI), not the SUIAMI roster.
  // Handles the bare parent too, since imbibed.eth's own resolver is this
  // gateway once bound (see docs/imbibed-subnames.md).
  if (labels.length >= 2 && labels.slice(-2).join('.') === IMBIBED_PARENT) {
    const ns = (c.env as any).ImbibedSubnames;
    if (!ns) return c.json({ error: 'ImbibedSubnames not bound' }, 500);
    const out = await resolveImbibed(labels, hexToBytes(innerCall), doClient(ns));
    if ('error' in out) return c.json({ error: out.error }, out.status as 400);
    const expires = BigInt(Math.floor(Date.now() / 1000)) + SIG_TTL_SEC;
    const signature = signResolverMessage(privateKeyBytes(signerHex), sender, expires, extraData, out.result);
    return c.json({
      data: encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }],
        [bytesToHex(out.result), expires, bytesToHex(signature)],
      ),
    });
  }
  if (labels.length < 2) {
    return c.json({ error: 'name too short', labels }, 400);
  }
  const activeParent = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (!ACCEPTED_PARENTS.has(activeParent)) {
    let partnerAllowed = false;
    try {
      const hubNs = (c.env as any).PASSKI_X402_HUB as
        | { idFromName(name: string): unknown; get(id: unknown): { partnerGetDomain(d: string): Promise<unknown> } }
        | undefined;
      if (hubNs && /^[a-z0-9-]{2,63}\.eth$/.test(activeParent)) {
        const partner = await hubNs.get(hubNs.idFromName('ens-registry')).partnerGetDomain(activeParent);
        partnerAllowed = Boolean(partner);
      }
    } catch {}
    if (!partnerAllowed) {
      return c.json({ error: `not a subname under an accepted parent (${activeParent})`, labels }, 400);
    }
  }

  const signAndReturn = (result: Uint8Array, extra?: Record<string, unknown>) => {
    const expires = BigInt(Math.floor(Date.now() / 1000)) + SIG_TTL_SEC;
    const privKey = privateKeyBytes(signerHex);
    const signature = signResolverMessage(privKey, sender, expires, extraData, result);
    const encoded = encodeAbiParameters(
      [{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }],
      [bytesToHex(result), expires, bytesToHex(signature)],
    );
    return c.json({ data: encoded, ...(extra ?? {}) });
  };

  // Helper to resolve a single inner call (used directly AND inside ENSv2 multicall(bytes[]))
  const resolveInnerSingle = async (
    callBytes: Uint8Array,
    handlers: {
      addr: () => Promise<Uint8Array> | Uint8Array;
      addrCoinType: (coinType: bigint) => Promise<Uint8Array> | Uint8Array;
      text: (key: string) => Promise<Uint8Array> | Uint8Array;
      contenthash?: () => Promise<Uint8Array> | Uint8Array;
    },
  ): Promise<Uint8Array | null> => {
    const sel = bytesToHex(callBytes.slice(0, 4)).toLowerCase();
    if (sel === SEL_ADDR) {
      return handlers.addr();
    }
    if (sel === SEL_ADDR_COINTYPE) {
      const [, coinType] = decodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'uint256' }],
        bytesToHex(callBytes.slice(4)),
      ) as [`0x${string}`, bigint];
      return handlers.addrCoinType(coinType);
    }
    if (sel === SEL_TEXT) {
      const [, key] = decodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'string' }],
        bytesToHex(callBytes.slice(4)),
      ) as [`0x${string}`, string];
      return handlers.text(key);
    }
    if (sel === SEL_CONTENTHASH) {
      return handlers.contenthash ? handlers.contenthash() : encodeContenthashResult('0x');
    }
    if (sel === SEL_MULTICALL) {
      const [subCalls] = decodeAbiParameters(
        [{ type: 'bytes[]' }],
        bytesToHex(callBytes.slice(4)),
      ) as [readonly `0x${string}`[]];
      const results: `0x${string}`[] = [];
      for (const sub of subCalls) {
        const subRes = await resolveInnerSingle(hexToBytes(sub), handlers);
        results.push(subRes ? bytesToHex(subRes) : '0x');
      }
      return hexToBytes(encodeAbiParameters([{ type: 'bytes[]' }], [results]));
    }
    return null;
  };

  const innerBytes = hexToBytes(innerCall);

  // Apex parent lookup (e.g. `passki.eth` itself on app.ens.domains)
  if (labels.length === 2) {
    const apexRes = await resolveInnerSingle(innerBytes, {
      addr: () => encodeAddrResult(null),
      addrCoinType: () => encodeAddrCoinTypeResult(null),
      text: (key) => {
        if (key === 'url') return encodeTextResult('https://passki.xyz');
        if (key === 'description') return encodeTextResult('Passki — tokenless, transferable multichain Passki Aliases across Sui, Ethereum, Base, Solana & Bitcoin.');
        if (key === 'com.twitter') return encodeTextResult('passki_xyz');
        if (key === 'name') return encodeTextResult(activeParent);
        return encodeTextResult('');
      },
    });
    if (!apexRes) {
      return c.json({ error: `unsupported inner selector ${bytesToHex(innerBytes.slice(0, 4)).toLowerCase()}` }, 400);
    }
    return signAndReturn(apexRes);
  }

  const encodeGuestCoin = (chain: string, addrVal: string, coinType: bigint): Uint8Array => {
    if ((coinType === COIN_ETH || coinType >= 0x80000000n || LEGACY_EVM_COINTYPES.has(coinType)) && chain === 'eth') {
      return encodeAddrCoinTypeResult(encodeEvmEnsip9(addrVal));
    }
    if (coinType === COIN_TRON && (chain === 'tron' || chain === 'eth')) {
      return encodeAddrCoinTypeResult(encodeTronEnsip9(addrVal));
    }
    if (coinType === COIN_BTC && chain === 'btc') {
      return encodeAddrCoinTypeResult(encodeBtcEnsip9(addrVal));
    }
    if (coinType === COIN_SOL && chain === 'sol') {
      return encodeAddrCoinTypeResult(encodeSolEnsip9(addrVal));
    }
    if (coinType === COIN_SUI && chain === 'sui') {
      return encodeAddrCoinTypeResult(encodeSuiEnsip9(addrVal));
    }
    return encodeAddrCoinTypeResult(null);
  };

  // v6 Guest subname branch — if labels.length >= 4 (e.g. pay.brando.passki.eth)
  if (labels.length >= 4) {
    const guestLabel = labels[0];
    const parentFull = labels.slice(1).join('.');
    const parentHash = keccak_256(new TextEncoder().encode(parentFull));

    // 1. Stealth lookup first — if live, return hot_addr and skip guest+parent paths.
    const stealth = await lookupGuestStealth(parentHash, guestLabel);
    if (stealth) {
      const stealthRes = await resolveInnerSingle(innerBytes, {
        addr: () => encodeAddrResult(stealth.chain === 'eth' ? encodeEvmEnsip9(stealth.hotAddr) : null),
        addrCoinType: (coinType) => encodeGuestCoin(stealth.chain, stealth.hotAddr, coinType),
        text: (key) => encodeTextResult(key === 'name' ? `${guestLabel}.${parentFull}` : key === stealth.chain ? stealth.hotAddr : ''),
      });
      if (!stealthRes) {
        return c.json({ error: `unsupported inner selector ${bytesToHex(innerBytes.slice(0, 4)).toLowerCase()}` }, 400);
      }
      return signAndReturn(stealthRes, { stealth: true });
    }

    // 2. Plaintext guest lookup.
    const guest = await lookupGuest(parentHash, guestLabel);
    if (guest) {
      const guestRes = await resolveInnerSingle(innerBytes, {
        addr: () => encodeAddrResult(guest.chain === 'eth' ? encodeEvmEnsip9(guest.target) : null),
        addrCoinType: (coinType) => encodeGuestCoin(guest.chain, guest.target, coinType),
        text: (key) => encodeTextResult(key === 'name' ? `${guestLabel}.${parentFull}` : key === guest.chain ? guest.target : ''),
      });
      if (!guestRes) {
        return c.json({ error: `unsupported inner selector ${bytesToHex(innerBytes.slice(0, 4)).toLowerCase()}` }, 400);
      }
      return signAndReturn(guestRes, { guest: true });
    }
    // Guest not bound or expired → fall through to parent lookup so
    // `pay.brando.passki.eth` still resolves to brando's canonical chains
    // when no guest is active. Deliberate design (graceful fallback).
  }

  const bareLabel = labels[labels.length - 3]; // user label directly under the accepted parent

  // Check PasskiX402Hub SQLite subname registry first (free X OAuth & Passki-signed
  // `.passki.eth` claims + bulk multi-chain records), then merge with on-chain SUIAMI
  // roster / IKA dWallet records so both paths work seamlessly together.
  let hubSubname: {
    ownerSui: string;
    xHandle: string | null;
    chains: Record<string, string | undefined>;
    texts: Record<string, string | undefined>;
  } | null = null;
  try {
    const hubNs = (c.env as any).PASSKI_X402_HUB as
      | { idFromName(name: string): unknown; get(id: unknown): { ensLookupSubname(p: string, l: string): Promise<any> } }
      | undefined;
    if (hubNs) {
      const stub = hubNs.get(hubNs.idFromName('ens-registry'));
      hubSubname = await stub.ensLookupSubname(activeParent, bareLabel);
    }
  } catch (err) {
    console.warn('[ens-resolver] hub subname lookup failed:', err);
  }

  // SuiNS wins: when `{label}.sui` is live, only records held by its owner or
  // target count; a claim by anyone else is ignored. Names not on SuiNS keep
  // the claim-based behaviour.
  const suins: SuinsName | null = activeParent === 'passki.eth'
    ? await lookupSuinsName(bareLabel).catch(() => null)
    : null;
  if (suins && hubSubname && !isSuinsHolder(suins, hubSubname.ownerSui) && !isSuinsHolder(suins, hubSubname.chains.sui)) {
    hubSubname = null;
  }

  const hasHubChains = Boolean(hubSubname && (hubSubname.chains.eth || hubSubname.chains.sol || hubSubname.chains.btc));
  let rosterRecord = hasHubChains ? null : await lookupRoster(bareLabel, activeParent);
  if (suins && rosterRecord && !isSuinsHolder(suins, rosterRecord.sui_address)) rosterRecord = null;

  // SuiNS fallback: every live `{label}.sui` resolves as `{label}.passki.eth`.
  // SUI = the name's target (or owner); other chains come from that
  // address's own SUIAMI record or passki.xyz registration, if any.
  if (suins && !hubSubname && !rosterRecord) {
    const suiAddr = suins.target ?? suins.owner!;
    const byAddr = await lookupRosterByAddress(suiAddr).catch(() => null);
    let hubChains: Record<string, string> = {};
    {
      try {
        const hubNs = (c.env as any).PASSKI_X402_HUB as
          | { idFromName(name: string): unknown; get(id: unknown): { ensListByOwner(o: string): Promise<any[]> } }
          | undefined;
        if (hubNs) {
          const owned = await hubNs.get(hubNs.idFromName('ens-registry')).ensListByOwner(suiAddr);
          const withChains = (owned ?? []).find((r: any) => r?.chains && (r.chains.eth || r.chains.sol || r.chains.btc));
          if (withChains) hubChains = Object.fromEntries(Object.entries(withChains.chains).filter(([, v]) => typeof v === 'string' && (v as string).length > 0)) as Record<string, string>;
        }
      } catch { /* chains stay SUI-only */ }
    }
    rosterRecord = {
      name: `${bareLabel}.${activeParent}`,
      sui_address: suiAddr,
      // SUIAMI record wins per chain; passki.xyz registration fills the rest
      chains: { ...hubChains, ...(byAddr?.chains ?? {}), sui: suiAddr },
      dwallet_caps: byAddr?.dwallet_caps ?? [],
    };
  }
  const record: RosterRecord | null = rosterRecord
    ? {
        ...rosterRecord,
        sui_address: hubSubname?.chains?.sui || hubSubname?.ownerSui || rosterRecord.sui_address,
        chains: {
          ...rosterRecord.chains,
          ...Object.fromEntries(
            Object.entries(hubSubname?.chains ?? {}).filter(([, v]) => typeof v === 'string' && v.length > 0) as Array<[string, string]>,
          ),
        },
      }
    : hubSubname
      ? {
          name: `${bareLabel}.${activeParent}`,
          sui_address: hubSubname.chains.sui || hubSubname.ownerSui,
          chains: Object.fromEntries(
            Object.entries(hubSubname.chains).filter(([, v]) => typeof v === 'string' && v.length > 0) as Array<[string, string]>,
          ),
          dwallet_caps: [],
          walrus_blob_id: '',
          updated_ms: 0,
        }
      : null;

  // v6: intersect chain exposure with PublicChains whitelist when set.
  let publicChainsFilter: Record<string, string> | null = null;
  if (record?.sui_address && !hubSubname) {
    publicChainsFilter = await lookupPublicChains(record.sui_address);
  }
  const chainKey = (key: string): string | null => {
    if (!record) return null;
    if (publicChainsFilter) {
      return publicChainsFilter[key] ?? null;
    }
    return record.chains?.[key] ?? null;
  };

  const result = await resolveInnerSingle(innerBytes, {
    addr: () => encodeAddrResult(chainKey('eth') ? encodeEvmEnsip9(chainKey('eth')!) : null),
    addrCoinType: async (coinType) => {
      if (!record) return encodeAddrCoinTypeResult(null);
      if (coinType === COIN_ETH || LEGACY_EVM_COINTYPES.has(coinType)) {
        const eth = chainKey('eth');
        return encodeAddrCoinTypeResult(eth ? encodeEvmEnsip9(eth) : null);
      }
      if (coinType >= 0x80000000n) {
        // ENSIP-11 / ENSIP-19 EVM chain-specific coinType (`0x80000000 | chainId`)
        // AND default EVM address (`0x80000000`). Works for Base (8453), Arbitrum (42161),
        // Optimism (10), Polygon (137), BNB (56), Avalanche (43114), Linea, Scroll, Zora,
        // Unichain, World Chain, Monad, etc. automatically!
        const isBase = coinType === (0x80000000n | 8453n);
        const eth = (isBase ? chainKey('base') : null) || chainKey('eth');
        return encodeAddrCoinTypeResult(eth ? encodeEvmEnsip9(eth) : null);
      }
      if (coinType === COIN_TRON) {
        const tronOrEth = chainKey('tron') || chainKey('eth');
        return encodeAddrCoinTypeResult(tronOrEth ? encodeTronEnsip9(tronOrEth) : null);
      }
      if (coinType === COIN_BTC) {
        const btc = chainKey('btc');
        return encodeAddrCoinTypeResult(btc ? encodeBtcEnsip9(btc) : null);
      }
      if (coinType === COIN_SOL) {
        let sol = chainKey('sol');
        if (!sol && !publicChainsFilter && record.dwallet_caps.length > 0) {
          sol = await resolveSolFromCaps(record.dwallet_caps);
        }
        return encodeAddrCoinTypeResult(sol ? encodeSolEnsip9(sol) : null);
      }
      if (coinType === COIN_SUI) {
        const explicit = chainKey('sui');
        let sui: string | null;
        let ephemeralPubHex: string | undefined;
        if (explicit) {
          sui = explicit;
        } else {
          const canStealth = !publicChainsFilter || publicChainsFilter['ska'] !== undefined;
          const mode: IdentityMode = canStealth ? identityMode(record) : 'service';
          const resolved = resolveSuiAddr(record, mode);
          sui = resolved.addr;
          ephemeralPubHex = resolved.ephemeralPubHex;
        }
        if (ephemeralPubHex) {
          console.log(`[ens-resolver] stealth addr(${bareLabel}.${activeParent}, 784) eph=${ephemeralPubHex}`);
        }
        return encodeAddrCoinTypeResult(sui ? encodeSuiEnsip9(sui) : null);
      }
      return encodeAddrCoinTypeResult(null);
    },
    text: (key) => {
      let value = '';
      if (hubSubname?.texts && typeof hubSubname.texts[key] === 'string' && hubSubname.texts[key]) {
        value = hubSubname.texts[key]!;
      } else if (key === 'com.twitter' && hubSubname?.xHandle) {
        value = hubSubname.xHandle;
      } else if (record) {
        if (key === 'sui') value = record.sui_address;
        else if (key === 'name') value = record.name || `${bareLabel}.${activeParent}`;
        else if (key === 'email') value = `${bareLabel}@passki.xyz`;
        else if (key === 'url') value = `https://passki.xyz/u/${bareLabel}`;
        else if (key === 'passki.pq') value = 'ml-dsa-65:0x07';
        else if (key === 'passki.capabilities') value = 'ml-dsa-65,eip-5564,seal-2of3,x402-v2,passki-alias,sui-sponsored-usdc';
        else if (key === 'eip5564.stealth' || key === 'stealth') {
          const seedAddr = (chainKey('eth') || record.sui_address || '').toLowerCase();
          if (seedAddr) {
            const { spendPriv32, viewPriv32, parsed } = deriveHandleStealthKeys(bareLabel, seedAddr);
            spendPriv32.fill(0);
            viewPriv32.fill(0);
            value = parsed.metaAddress;
          }
        } else {
          const v = chainKey(key);
          if (v) value = v;
        }
      }
      return encodeTextResult(value);
    },
  });

  if (!result) {
    return c.json({ error: `unsupported inner selector ${bytesToHex(innerBytes.slice(0, 4)).toLowerCase()}` }, 400);
  }
  return signAndReturn(result);
}
