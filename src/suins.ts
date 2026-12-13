/**
 * SuiNS helpers — domain/cap ownership lookup and subname minting.
 *
 * Contract reference: arbuthnot-eth/suins-contracts feature/subname-cap branch
 *
 * Supports:
 *   - new_leaf / new         — parent holds SuinsRegistration NFT
 *   - new_leaf_with_cap / new_with_cap — parent holds SubnameCap
 */

import { coinWithBalance, Transaction } from '@mysten/sui/transactions';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { normalizeSuiAddress, normalizeStructTag, fromHex } from '@mysten/sui/utils';
import { SuinsClient, SuinsTransaction, mainPackage } from '@mysten/suins';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { grpcClient, GQL_URL, gqlClient } from './rpc.js';
import { buildGaslessStableSendTx, isGaslessStableSend } from './gasless-send.js';
import { detectNetwork, isMainnet } from './network.js';

// ─── SuiNS network selection ─────────────────────────────────────────
/**
 * Determine which SuiNS network to target. Re-exported from
 * `./network.js` so existing call sites and the regression test suite
 * keep importing `getSuinsNetwork` from `./suins.js`.
 */
export function getSuinsNetwork(): 'mainnet' | 'testnet' {
  return detectNetwork();
}

/** Return the active SuiNS config (mainnet or testnet) at call time. */
export function suinsCfg(): (typeof mainPackage)['mainnet'] {
  return mainPackage[getSuinsNetwork()];
}

/**
 * Return the NS Pyth feed object ID, asserting it is a real NS price feed.
 * On testnet the SDK fills `coins.NS.feed` with the HFT placeholder feed
 * (NS has no real testnet oracle). Using that as the NS price source would
 * produce wildly wrong swap rates — detect + throw instead of silently
 * building a bad PTB.
 */
function requireNsFeed(): string {
  const feed = suinsCfg().coins.NS.feed;
  if (!feed || getSuinsNetwork() !== 'mainnet') {
    throw new Error('NS Pyth feed unavailable on this network — NS-pay PTBs are mainnet-only until testnet feed exists');
  }
  return feed;
}

/** Build tx bytes with the unbuilt Transaction attached for WaaP compatibility.
 *
 *  Also the lazy-SUIAMI chokepoint: every PTB that runs through
 *  buildWithTx piggybacks a `set_identity` call via `maybeAppendRoster`
 *  (debounced per-address), and — when that debounce fires or we're
 *  writing roster anyway — attaches a CF-history chunk via
 *  `maybeAttachCfHistoryToTx` (also debounced, by CF-fingerprint
 *  localStorage). Both paths are best-effort; never fail the host PTB. */
async function buildWithTx(tx: InstanceType<typeof Transaction>, client: unknown): Promise<Uint8Array> {
  const rosterAppended = maybeAppendRoster(tx);
  if (rosterAppended && isMainnet()) {
    // Piggyback CF history on the same PTB. Lazy — fires only when the
    // fingerprint differs from the last local write.
    try {
      const addr = (() => {
        try { const s = localStorage.getItem('ski:session'); return s ? (JSON.parse(s).address as string) : ''; } catch { return ''; }
      })();
      if (addr) {
        const { maybeAttachCfHistoryToTx } = await import('./client/cf-history.js');
        await maybeAttachCfHistoryToTx(tx, addr);
      }
    } catch (cfErr) {
      console.warn('[cf-history] buildWithTx attach skipped:', cfErr instanceof Error ? cfErr.message : cfErr);
    }
  }
  let bytes: Uint8Array & { tx?: unknown };
  try {
    // Prefer gRPC for tx.build(): Sui mainnet GraphQL resolveTransaction now emits
    // TransactionExpiration variant 3 (ValidDuring) which older @mysten/sui BCS
    // decoders reject when resolving via SuiGraphQLClient.
    bytes = await tx.build({ client: grpcClient as never }) as Uint8Array & { tx?: unknown };
  } catch (grpcErr) {
    if (client && client !== grpcClient) {
      bytes = await tx.build({ client: client as never }) as Uint8Array & { tx?: unknown };
    } else {
      throw grpcErr;
    }
  }
  bytes.tx = tx;
  return bytes;
}

/**
 * WaaP signs with deterministic ECDSA (Silence Labs MPC, RFC-6979 secp256k1).
 * Same input bytes always produce the same signature, so when we hit the 1/256
 * case where r or s loses its leading zero (63-byte raw sig → Sui rejects with
 * "Invalid signature length: expected 64 bytes, got 63"), retrying the same tx
 * is hopeless — the signature is deterministic and the tx will fail forever.
 *
 * Fix: append a real Move op to the PTB whose argument varies per build, so
 * each attempt produces fresh tx bytes → fresh signature → ~255/256 odds of
 * dodging the short-sig case per click. Splitting a tiny amount of MIST off
 * gas and transferring it back to the sender does the job: it survives v1↔v2
 * BCS round-trips (because it lives in the command list, not gasData), and
 * the dust comes right back so cost is just the gas for the extra commands.
 *
 * Only meaningful for WaaP wallets, but harmless on every other wallet — we
 * apply it unconditionally so we don't have to know the wallet at build time.
 */
function appendWaapDeterministicEcdsaJitter(
  tx: InstanceType<typeof Transaction>,
  senderAddress: string,
): void {
  // 1..1024 MIST — well below any meaningful threshold but > 256 (the size of
  // the rejection space we need to step out of).
  const dustAmount = 1n + BigInt(Math.floor(Math.random() * 1024));
  const [dust] = tx.splitCoins(tx.gas, [tx.pure.u64(dustAmount)]);
  tx.transferObjects([dust], tx.pure.address(senderAddress));
}

// ─── iUSD Treasury Fee ─────────────────────────────────────────────────

/** iUSD treasury address — receives protocol fees. Developed as t2000.sui.
 *  Will be updated to IKA dWallet-controlled multisig. */
const IUSD_TREASURY = '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57'; // TODO: update to multisig

/** Swap spread fee: 0.1% (10 bps) of swap output → iUSD treasury.
 *  Splits from the output coin in the PTB before transferring to user. */
const SWAP_FEE_BPS = 10; // 0.1%

// ─── iUSD constants ───────────────────────────────────────────────────
const IUSD_PKG = '0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9'; // v2: 9 decimals
const IUSD_TYPE = `${IUSD_PKG}::iusd::IUSD`;

/**
 * Encode a USD amount with steganographic sub-cent identifier.
 * iUSD has 9 decimals: the last 3 digits after cents carry a hidden ID.
 *
 * @param usdAmount - Dollar amount (e.g. 7.50)
 * @param signalId - Identifier to encode (truncated to 0-999)
 * @returns Raw 9-decimal iUSD amount as bigint
 */
export function encodeIusdAmount(usdAmount: number, signalId: number): bigint {
  const cents = Math.round(usdAmount * 100);
  const tag = Math.abs(signalId) % 1000;
  return BigInt(cents) * 10_000_000n + BigInt(tag) * 10_000n;
}

// ─── SUIAMI Roster piggyback ──────────────────────────────────────────
// These Move packages are mainnet-only — no testnet deployment exists, so
// every code path that touches ROSTER_* or IUSD_* must early-exit on testnet
// hosts. The `isMainnet()` gates below enforce that.
const ROSTER_PKG = '0x7bf4438feaf953e94b98dfc2aab0cf1aaad2250ee4e0fe87c9cc251965987de8'; // v3: +walrus_blob_id, seal_nonce, verified
const ROSTER_OBJ = '0x30b45c51a34b20b5ab99e8c493a82c332e9502e5f4380d1be6cc79e712eaab1d';

/**
 * Append a Roster set_identity call to an existing Transaction — only if
 * chain addresses have changed since the last on-chain write.
 * Call this from any PTB builder before building. Zero cost if unchanged.
 *
 * @param tx - Transaction to append to
 * @param tx - Transaction to append to
 * @param address - User's Sui address (optional — reads from localStorage)
 * @param name - SuiNS name, bare no .sui (optional — reads from localStorage)
 * @param crossChain - { btc?, eth?, sol? } addresses (optional — reads from localStorage)
 * @returns true if roster call was appended
 */
export function maybeAppendRoster(
  tx: InstanceType<typeof Transaction>,
  address?: string,
  name?: string | null,
  crossChain?: { btc?: string; eth?: string; sol?: string },
  walrusBlobId?: string,
  sealNonce?: number[],
  dwalletCaps?: string[],
): boolean {
  // Roster is a mainnet-only Move package — silently skip on testnet hosts
  // so testnet PTBs don't reference nonexistent package IDs.
  if (!isMainnet()) return false;
  // Auto-detect address and name if not provided
  const addr = address || (() => { try { const s = localStorage.getItem('ski:session'); return s ? JSON.parse(s).address : ''; } catch { return ''; } })();
  const nm = ((name || (() => { try { return localStorage.getItem(`ski:suins:${addr}`) || ''; } catch { return ''; } })()) as string).replace(/\.sui$/, '');
  if (!nm || !addr) return false;

  // Only SUI address goes on-chain; cross-chain addresses live in the Walrus blob
  const chains: [string, string][] = [['sui', addr]];

  // Caps drive the on-chain `verified` flag (non-empty → true). The debounce
  // below keys on both the chain list AND the caps so a cap-population
  // write isn't suppressed just because the chain list is unchanged.
  const caps = (dwalletCaps ?? []).filter(c => typeof c === 'string' && c.startsWith('0x'));

  // Skip if unchanged since last write (address list + cap list together)
  const rosterKey = `ski:roster:${addr}`;
  const currentRoster = JSON.stringify({ chains, caps });
  try { if (localStorage.getItem(rosterKey) === currentRoster) return false; } catch {}

  // keccak256(bare_name_bytes) — same hash as Thunder nameHash
  const bareBytes = new TextEncoder().encode(nm.toLowerCase());
  const nh = Array.from(keccak_256(bareBytes));

  tx.moveCall({
    package: ROSTER_PKG,
    module: 'roster',
    function: 'set_identity',
    arguments: [
      tx.object(ROSTER_OBJ),
      tx.pure.string(nm),
      tx.pure.vector('u8', nh),
      tx.pure.vector('string', chains.map(c => c[0])),
      tx.pure.vector('string', chains.map(c => c[1])),
      tx.pure.vector('address', caps),
      tx.pure.string(walrusBlobId || ''),
      tx.pure.vector('u8', sealNonce || []),
      tx.object('0x6'),
    ],
  });

  // Mark as written (will be confirmed after tx succeeds)
  try { localStorage.setItem(rosterKey, currentRoster); } catch {}
  return true;
}

/**
 * Read chain addresses from the SUIAMI Roster for any SuiNS name.
 * Returns { sui?, btc?, eth?, sol? } or null if not found.
 */
export async function readRoster(name: string): Promise<Record<string, string> | null> {
  // Roster lives on mainnet only; a testnet lookup would hit mainnet state,
  // which is confusing and costs a real network round-trip for nothing.
  if (!isMainnet()) return null;
  const bare = name.replace(/\.sui$/i, '').toLowerCase();
  const nh = keccak_256(new TextEncoder().encode(bare));
  // GraphQL `dynamicField(name: { type: "vector<u8>", bcs: … })` expects
  // the BCS-encoded vector<u8> — ULEB128 length prefix + raw bytes. The
  // hash is 32 bytes so the prefix fits in one byte (0x20).
  const prefixed = new Uint8Array(nh.length + 1);
  prefixed[0] = nh.length;
  prefixed.set(nh, 1);
  const nhB64 = btoa(String.fromCharCode(...prefixed));
  try {
    const res = await fetch('https://graphql.mainnet.sui.io/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address: "${ROSTER_OBJ}") { dynamicField(name: { type: "vector<u8>", bcs: "${nhB64}" }) { value { ... on MoveValue { json } } } } }`,
      }),
    });
    const gql = await res.json() as any;
    const record = gql?.data?.object?.dynamicField?.value?.json;
    if (!record?.chains?.contents) return null;
    const result: Record<string, string> = {};
    for (const { key, value } of record.chains.contents) {
      result[key] = value;
    }
    return Object.keys(result).length > 0 ? result : null;
  } catch { return null; }
}

/** Full identity record returned by address-based roster lookup. */
export interface RosterRecord {
  name: string;
  sui_address: string;
  chains: Record<string, string>;
  walrus_blob_id: string;
  seal_nonce: number[];
  verified: boolean;
  dwallet_caps: string[];
  updated_ms: string;
}

/**
 * Read the full identity record from the SUIAMI Roster by Sui address.
 * Uses the address-keyed dynamic field (second index).
 * Returns null if no record exists for this address.
 */
export async function readRosterByAddress(address: string): Promise<RosterRecord | null> {
  // Roster lives on mainnet only; testnet hosts get no record.
  if (!isMainnet()) return null;
  // Normalize to 0x-prefixed 64-hex-char address, then convert to 32 raw bytes
  const norm = normalizeSuiAddress(address);
  const hex = norm.replace(/^0x/, '');
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const addrB64 = btoa(String.fromCharCode(...raw));
  try {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address: "${ROSTER_OBJ}") { dynamicField(name: { type: "address", bcs: "${addrB64}" }) { value { ... on MoveValue { json } } } } }`,
      }),
    });
    const gql = await res.json() as any;
    const record = gql?.data?.object?.dynamicField?.value?.json;
    if (!record) return null;
    const chains: Record<string, string> = {};
    if (record.chains?.contents) {
      for (const { key, value } of record.chains.contents) {
        chains[key] = value;
      }
    }
    return {
      name: record.name ?? '',
      sui_address: record.sui_address ?? '',
      chains,
      walrus_blob_id: record.walrus_blob_id ?? '',
      seal_nonce: record.seal_nonce ?? [],
      verified: record.verified ?? false,
      dwallet_caps: record.dwallet_caps ?? [],
      updated_ms: record.updated_ms ?? '0',
    };
  } catch { return null; }
}

/**
 * Reverse-lookup the SUIAMI Roster by a chain:address key.
 *
 * Key format matches the Move contract's third index: `"<chain>:<addr>"`
 * — e.g. `"sui:0xa84c…"`, `"btc:bc1q…"`, `"eth:0x…"`. The Sui-chain key
 * works for every roster entry today because the default `set_identity`
 * call always writes the sender's Sui address under the `sui` key. Other
 * chains are only reverse-resolvable if the owner opted to write them
 * plaintext on-chain (BTC/ETH/SOL normally live Seal-encrypted in the
 * Walrus blob and are *not* indexed here).
 *
 * Returns the full IdentityRecord, or null if the key isn't registered.
 */
export async function readRosterByChain(chainKey: string): Promise<RosterRecord | null> {
  if (!isMainnet()) return null;
  const key = (chainKey || '').trim();
  if (!key.includes(':')) return null;
  // GraphQL dynamic_field(name: { type: "0x1::string::String", bcs: <utf-8 len-prefixed> })
  // needs ULEB128 length prefix + raw UTF-8 bytes, BCS-encoded.
  const utf8 = new TextEncoder().encode(key);
  const lenPrefix: number[] = [];
  let n = utf8.length;
  while (n >= 0x80) { lenPrefix.push((n & 0x7f) | 0x80); n >>>= 7; }
  lenPrefix.push(n & 0x7f);
  const bcs = new Uint8Array(lenPrefix.length + utf8.length);
  bcs.set(lenPrefix, 0);
  bcs.set(utf8, lenPrefix.length);
  const b64 = btoa(String.fromCharCode(...bcs));
  try {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address: "${ROSTER_OBJ}") { dynamicField(name: { type: "0x1::string::String", bcs: "${b64}" }) { value { ... on MoveValue { json } } } } }`,
      }),
    });
    const gql = await res.json() as any;
    const record = gql?.data?.object?.dynamicField?.value?.json;
    if (!record) return null;
    const chains: Record<string, string> = {};
    if (record.chains?.contents) {
      for (const { key: ck, value } of record.chains.contents) chains[ck] = value;
    }
    return {
      name: record.name ?? '',
      sui_address: record.sui_address ?? '',
      chains,
      walrus_blob_id: record.walrus_blob_id ?? '',
      seal_nonce: record.seal_nonce ?? [],
      verified: record.verified ?? false,
      dwallet_caps: record.dwallet_caps ?? [],
      updated_ms: record.updated_ms ?? '0',
    };
  } catch { return null; }
}

/** SUIAMI package original ID — used to type the EnsHashKey wrapper. */
const SUIAMI_ORIGINAL_ID = '0x2c1d63b3b314f9b6e96c33e9a3bca4faaa79a69a5729e5d2e8ac09d70e1052fa';

/**
 * Read the SUIAMI Roster record bound to an ENS name (e.g. "waap.whelm.eth").
 * Returns null if no record exists. Used by the key-detail UI to surface
 * a `<name>.whelm.eth` subname when the user has whelmed their SuiNS name.
 */
export async function readRosterByEns(ensName: string): Promise<{ name: string; sui_address: string } | null> {
  if (!isMainnet()) return null;
  const name = (ensName || '').trim().toLowerCase();
  if (!name) return null;
  try {
    const ensHash = keccak_256(new TextEncoder().encode(name));
    const bcs = String.fromCharCode(32, ...ensHash); // 32-byte length prefix + hash bytes
    const b64 = btoa(bcs);
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address:"${ROSTER_OBJ}"){ dynamicField(name:{ type:"${SUIAMI_ORIGINAL_ID}::roster::EnsHashKey", bcs:"${b64}" }){ value{ ...on MoveValue{ json } } } } }`,
      }),
    });
    const gql = await res.json() as any;
    const record = gql?.data?.object?.dynamicField?.value?.json;
    if (!record) return null;
    return { name: record.name ?? '', sui_address: record.sui_address ?? '' };
  } catch { return null; }
}

/** Split a swap fee from an output coin and send to treasury.
 *  @param tx - the Transaction
 *  @param outputCoin - the coin result to skim from
 *  @param amount - the amount being swapped (used to calculate fee)
 *  @param coinType - type argument for the split
 */
function addSwapFee(tx: InstanceType<typeof Transaction>, outputCoin: any, amount: bigint, coinType: string) {
  // iUSD treasury is a mainnet-only address — skip fee collection on testnet.
  if (!isMainnet()) return;
  const feeAmount = amount * BigInt(SWAP_FEE_BPS) / 10000n;
  if (feeAmount <= 0n) return;
  const [feeCoin] = tx.splitCoins(outputCoin, [tx.pure.u64(feeAmount)]);
  tx.transferObjects([feeCoin], tx.pure.address(IUSD_TREASURY));
}

/** Add a 5% treasury fee to a registration PTB. Splits from gas coin.
 *  @param tx - the Transaction to modify
 *  @param priceUsd - the full USD price of the name (not discounted)
 *  @param suiPrice - current SUI/USD price for conversion
 */
function addRegistrationFee(tx: InstanceType<typeof Transaction>, priceUsd: number, suiPrice?: number) {
  // Same reason as addSwapFee — treasury is mainnet-only.
  if (!isMainnet()) return;
  if (!suiPrice || suiPrice <= 0 || priceUsd <= 0) return;
  const feePct = 0.05; // 5%
  const feeUsd = priceUsd * feePct;
  const feeSui = feeUsd / suiPrice;
  const feeMist = BigInt(Math.ceil(feeSui * 1e9));
  if (feeMist <= 0n) return;
  const [feeCoin] = tx.splitCoins(tx.gas, [tx.pure.u64(feeMist)]);
  tx.transferObjects([feeCoin], tx.pure.address(IUSD_TREASURY));
}

// ─── Contract constants ────────────────────────────────────────────────

/** Original mainnet subdomains package (new_leaf / new). */
const SUBDOMAINS_PACKAGE =
  '0xe177697e191327901637f8d2c5ffbbde8b1aaac27ec1024c4b62d1ebd1cd7430';

/** subname-cap branch package (new_leaf_with_cap / new_with_cap / create_subname_cap). */
const SUBDOMAINS_CAP_PACKAGE =
  '0xd96a273f5f7ac23c7f4c2ce3d52138aae0e9a8f783cfb9f4c62fb4bfa2f9341c';

const SUINS_OBJECT_ID =
  '0x6e0ddefc0ad98889c04bab9639e512c21766c5e6366f89e696956d9be6952871';

const SUI_CLOCK_ID = '0x6';

/** One year in ms — default node subdomain duration. */
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const SUINS_REG_TYPE =
  '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration';

const SUBNAME_CAP_TYPE =
  `${SUBDOMAINS_CAP_PACKAGE}::subdomains::SubnameCap`;

// ─── Types ────────────────────────────────────────────────────────────

export interface OwnedDomain {
  /** Full domain name, e.g. "atlas.sui" or "sub.atlas.sui" */
  name: string;
  /** Object ID of the SuinsRegistration NFT or SubnameCap */
  objectId: string;
  /** Whether this object is a parent NFT or a SubnameCap */
  kind: 'nft' | 'cap';
  /** Cap: allow_leaf_creation; NFT: always true */
  allowLeaf: boolean;
  /** Cap: allow_node_creation; NFT: always true */
  allowNode: boolean;
  /** Expiration timestamp in ms (undefined = no expiry, e.g. caps) */
  expirationMs?: number;
  /** True if expirationMs is in the past (expired SuinsRegistration NFT still in wallet or history) */
  expired?: boolean;
  /** True if the NFT is held inside a user-owned kiosk (marketplace listing) */
  inKiosk?: boolean;
}

// ─── fetchOwnedDomains ────────────────────────────────────────────────

export async function fetchOwnedDomains(address: string): Promise<OwnedDomain[]> {
  const [nfts, caps, kioskDomains] = await Promise.all([
    fetchNftDomains(address),
    fetchSubnameCaps(address),
    fetchKioskDomains(address),
  ]);
  // Deduplicate: if an objectId appears in both nfts and kiosk results, keep kiosk version
  const kioskIds = new Set(kioskDomains.map(d => d.objectId));
  const dedupedNfts = nfts.filter(d => !kioskIds.has(d.objectId));
  return [...dedupedNfts, ...caps, ...kioskDomains];
}

/** Burn an expired SuinsRegistration NFT on-chain to reclaim its SUI storage rebate. */
export async function buildBurnExpiredDomainTx(
  rawAddress: string,
  nftObjectId: string,
  isSubname = false,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  const tx = new Transaction();
  tx.setSender(walletAddress);
  const suinsTx = new SuinsTransaction(suinsClient, tx);
  suinsTx.burnExpired({ nft: nftObjectId, isSubname });
  return buildWithTx(tx, transport);
}

/** Fetch SuinsRegistration NFTs (top-level domains + node subdomains owned). */
async function fetchNftDomains(address: string): Promise<OwnedDomain[]> {
  try {
    const domains: OwnedDomain[] = [];
    const now = Date.now();
    let cursor: string | null = null;
    do {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `
            query($owner: SuiAddress!, $after: String) {
              address(address: $owner) {
                objects(filter: { type: "${SUINS_REG_TYPE}" }, first: 50, after: $after) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    address
                    contents { json }
                  }
                }
              }
            }
          `,
          variables: { owner: address, after: cursor },
        }),
      });
      const json = await res.json() as {
        data?: { address?: { objects?: {
          pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          nodes?: Array<{
            address: string;
            contents?: { json?: Record<string, unknown> };
          }>;
        } } };
      };
      const objects = json?.data?.address?.objects;
      const nodes = objects?.nodes ?? [];
      for (const node of nodes) {
        const data = node.contents?.json;
        if (!data) continue;
        const expiry = Number(data['expiration_timestamp_ms'] ?? 0);
        const isExpired = expiry > 0 && expiry < now;
        const domainName = data['domain_name'] as string | undefined;
        if (!domainName) continue;
        domains.push({
          name: domainName.endsWith('.sui') ? domainName : `${domainName}.sui`,
          objectId: node.address,
          kind: 'nft',
          allowLeaf: true,
          allowNode: true,
          expirationMs: expiry > 0 ? expiry : undefined,
          expired: isExpired,
        });
      }
      cursor = objects?.pageInfo?.hasNextPage ? (objects.pageInfo.endCursor ?? null) : null;
    } while (cursor);
    return domains;
  } catch { return []; }
}

/** Fetch SubnameCap objects owned by the address. */
async function fetchSubnameCaps(address: string): Promise<OwnedDomain[]> {
  try {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `
          query($owner: SuiAddress!) {
            address(address: $owner) {
              objects(filter: { type: "${SUBNAME_CAP_TYPE}" }) {
                nodes {
                  address
                  contents { json }
                }
              }
            }
          }
        `,
        variables: { owner: address },
      }),
    });
    const json = await res.json() as {
      data?: { address?: { objects?: { nodes?: Array<{
        address: string;
        contents?: { json?: Record<string, unknown> };
      }> } } };
    };
    const nodes = json?.data?.address?.objects?.nodes ?? [];
    const caps: OwnedDomain[] = [];
    for (const node of nodes) {
      const data = node.contents?.json;
      if (!data) continue;
      const allowLeaf = !!data['allow_leaf_creation'];
      const allowNode = !!data['allow_node_creation'];
      const name = extractDomainName(data['parent_domain']);
      if (!name) continue;
      caps.push({
        name,
        objectId: node.address,
        kind: 'cap',
        allowLeaf,
        allowNode,
      });
    }
    return caps;
  } catch { return []; }
}

/** Fetch SuiNS NFTs held inside user-owned kiosks (marketplace listings). */
async function fetchKioskDomains(address: string): Promise<OwnedDomain[]> {
  try {
    // Step 1: find KioskOwnerCap objects → extract kiosk IDs
    const capRes = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `
          query($owner: SuiAddress!) {
            address(address: $owner) {
              objects(filter: { type: "0x2::kiosk::KioskOwnerCap" }) {
                nodes { contents { json } }
              }
            }
          }
        `,
        variables: { owner: address },
      }),
    });
    const capJson = await capRes.json() as {
      data?: { address?: { objects?: { nodes?: Array<{ contents?: { json?: Record<string, unknown> } }> } } };
    };
    const capNodes = capJson?.data?.address?.objects?.nodes ?? [];
    if (capNodes.length === 0) return [];

    const kioskIds: string[] = [];
    for (const n of capNodes) {
      const forId = n.contents?.json?.['for'] as string | undefined;
      if (forId) kioskIds.push(forId);
    }
    if (kioskIds.length === 0) return [];

    // Step 2: for each kiosk, query dynamic fields for SuinsRegistration items
    const domains: OwnedDomain[] = [];
    for (const kioskId of kioskIds) {
      const dfRes = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `
            query($id: SuiAddress!) {
              object(address: $id) {
                dynamicFields {
                  nodes {
                    value {
                      ... on MoveObject {
                        address
                        contents { type { repr } json }
                      }
                    }
                  }
                }
              }
            }
          `,
          variables: { id: kioskId },
        }),
      });
      const dfJson = await dfRes.json() as {
        data?: { object?: { dynamicFields?: { nodes?: Array<{
          value?: { address?: string; contents?: { type?: { repr?: string }; json?: Record<string, unknown> } };
        }> } } };
      };
      const dfNodes = dfJson?.data?.object?.dynamicFields?.nodes ?? [];
      const now = Date.now();
      for (const df of dfNodes) {
        const typeRepr = df.value?.contents?.type?.repr ?? '';
        if (!typeRepr.includes('suins_registration::SuinsRegistration')) continue;
        const data = df.value?.contents?.json;
        if (!data) continue;
        const expiry = Number(data['expiration_timestamp_ms'] ?? 0);
        if (expiry > 0 && expiry < now) continue;
        const domainName = data['domain_name'] as string | undefined;
        if (!domainName) continue;
        domains.push({
          name: domainName.endsWith('.sui') ? domainName : `${domainName}.sui`,
          objectId: df.value?.address ?? '',
          kind: 'nft',
          allowLeaf: false,
          allowNode: false,
          expirationMs: expiry > 0 ? expiry : undefined,
          inKiosk: true,
        });
      }
    }
    return domains;
  } catch { return []; }
}

/**
 * Extract a display name from a Move Domain value as serialized by GraphQL.
 * Domain.labels is a vector<String> stored as ["atlas", "sui"] → "atlas.sui".
 */
function extractDomainName(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  // GraphQL may serialize labels as an array
  const labels = obj['labels'];
  if (Array.isArray(labels) && labels.length > 0) {
    const joined = (labels as string[]).join('.');
    return joined.endsWith('.sui') ? joined : `${joined}.sui`;
  }
  return null;
}

// ─── PTB builders ─────────────────────────────────────────────────────

/**
 * Build a PTB to mint a subname under a parent NFT or SubnameCap.
 *
 * @param parent         OwnedDomain with kind, objectId, and permissions
 * @param subdomainLabel The new label (e.g. "brando" → "brando.atlas.sui")
 * @param targetAddress  Sui address the leaf subname resolves to (leaf only)
 * @param type           "leaf" (no expiry, points to address) or "node" (owned NFT, can parent more)
 * @param nodeExpiryMs   Expiration for node subnames (default: 1 year from now)
 */
/** 1 SUI — the crown coin Duke Shelby flips (5 shillings, 1928). */
const SUBNAME_FEE_MIST = 1_000_000_000n;

export function buildSubnameTx(
  parent: OwnedDomain,
  subdomainLabel: string,
  targetAddress: string,
  type: 'leaf' | 'node' = 'leaf',
  nodeExpiryMs?: number,
  /** Address that receives the 1 SUI subname fee. Omit to skip fee (e.g. self-minting). */
  feeRecipient?: string,
): Transaction {
  const tx = new Transaction();
  const parentName = parent.name.endsWith('.sui') ? parent.name : `${parent.name}.sui`;
  const fullName = `${subdomainLabel}.${parentName}`;
  const expiry = BigInt(nodeExpiryMs ?? Date.now() + ONE_YEAR_MS);

  // Crown fee — split 1 SUI from gas and send to the parent domain owner
  if (feeRecipient) {
    const [crown] = tx.splitCoins(tx.gas, [tx.pure.u64(SUBNAME_FEE_MIST)]);
    tx.transferObjects([crown], tx.pure.address(feeRecipient));
  }

  if (parent.kind === 'cap') {
    if (type === 'leaf') {
      tx.moveCall({
        target: `${SUBDOMAINS_CAP_PACKAGE}::subdomains::new_leaf_with_cap`,
        arguments: [
          tx.object(SUINS_OBJECT_ID),
          tx.object(parent.objectId),
          tx.object(SUI_CLOCK_ID),
          tx.pure.string(fullName),
          tx.pure.address(targetAddress),
        ],
      });
    } else {
      const nft = tx.moveCall({
        target: `${SUBDOMAINS_CAP_PACKAGE}::subdomains::new_with_cap`,
        arguments: [
          tx.object(SUINS_OBJECT_ID),
          tx.object(parent.objectId),
          tx.object(SUI_CLOCK_ID),
          tx.pure.string(fullName),
          tx.pure.u64(expiry),
          tx.pure.bool(true),   // allow_creation
          tx.pure.bool(false),  // allow_time_extension
        ],
      });
      tx.transferObjects([nft], tx.pure.address(targetAddress));
    }
  } else {
    if (type === 'leaf') {
      tx.moveCall({
        target: `${SUBDOMAINS_PACKAGE}::subdomains::new_leaf`,
        arguments: [
          tx.object(SUINS_OBJECT_ID),
          tx.object(parent.objectId),
          tx.object(SUI_CLOCK_ID),
          tx.pure.string(fullName),
          tx.pure.address(targetAddress),
        ],
      });
    } else {
      const nft = tx.moveCall({
        target: `${SUBDOMAINS_PACKAGE}::subdomains::new`,
        arguments: [
          tx.object(SUINS_OBJECT_ID),
          tx.object(parent.objectId),
          tx.object(SUI_CLOCK_ID),
          tx.pure.string(fullName),
          tx.pure.u64(expiry),
          tx.pure.bool(true),   // allow_creation
          tx.pure.bool(false),  // allow_time_extension
        ],
      });
      tx.transferObjects([nft], tx.pure.address(targetAddress));
    }
  }

  return tx;
}

/** @deprecated Use buildSubnameTx instead. */
export function buildCreateLeafSubnameTx(
  parentNftId: string,
  subdomainLabel: string,
  targetAddress: string,
): Transaction {
  return buildSubnameTx(
    { name: '', objectId: parentNftId, kind: 'nft', allowLeaf: true, allowNode: true },
    subdomainLabel,
    targetAddress,
    'leaf',
  );
}

// ─── Register splash.sui via NS payment ──────────────────────────────
//
// Builds a PTB that:
//   1. Looks up NS coins owned by the wallet (gRPC → GraphQL fallback)
//   2. Adds Pyth price-oracle update for the NS/USD feed
//   3. Registers "splash.sui" for 1 year, paying with NS
//   4. Points the name at the wallet address
//   5. Sets splash.sui as the default reverse-lookup name
//   6. Transfers the SuinsRegistration NFT to the wallet
//
// Transport: tries SuiGrpcClient first; if that throws, retries the
// coin lookup on SuiGraphQLClient and uses that client for the rest
// of the PTB build so the two transports are never mixed mid-flow.

type AnyTransportClient = SuiGrpcClient | SuiGraphQLClient;


type CoinRef = { objectId: string; version: string; digest: string; balance: bigint };

async function listCoinsOfType(
  client: AnyTransportClient,
  owner: string,
  coinType: string,
): Promise<CoinRef[]> {
  const all: CoinRef[] = [];
  let cursor: string | null | undefined;
  do {
    const result = await client.listCoins({ owner, coinType, ...(cursor ? { cursor } : {}) });
    all.push(...result.objects.map((c) => ({
      objectId: c.objectId, version: c.version, digest: c.digest,
      balance: BigInt((c as Record<string, unknown>).balance ?? '0'),
    })));
    if (!result.hasNextPage) break;
    cursor = result.cursor;
  } while (cursor);
  return all;
}


/**
 * Check whether a .sui label is available, taken, or owned by the given wallet.
 * Returns 'available' | 'taken' | 'owned'.
 * Falls back to 'available' on network error so the UI stays usable.
 */
export type DomainStatusResult = {
  avail: 'available' | 'taken' | 'owned' | 'grace';
  targetAddress: string | null;
  graceEndMs?: number;
  expirationMs?: number;
  /** On-chain owner address of the NFT (may differ from wallet address for WaaP wallets). */
  nftOwner?: string;
  /** Seller's kiosk object ID (when NFT is listed in a marketplace kiosk). */
  kioskId?: string;
  /** NFT object ID inside the kiosk. */
  kioskNftId?: string;
  /** Listing price in MIST as string (serialized bigint). */
  kioskListingPriceMist?: string;
};

export async function checkDomainStatus(
  label: string,
  walletAddress?: string,
  /** Extra addresses to treat as "owned" (e.g. discovered on-chain owner for WaaP wallets). */
  additionalOwnerAddresses?: string[],
): Promise<DomainStatusResult> {
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  try {
    const record = await suinsClient.getNameRecord(`${label}.sui`);
    if (!record) return { avail: 'available', targetAddress: null };
    const now = Date.now();
    if (record.expirationTimestampMs && record.expirationTimestampMs < now) {
      // Expired — check 30-day grace period (during which only the previous owner can renew)
      const GRACE_MS = 30 * 24 * 60 * 60 * 1000;
      const graceEnd = record.expirationTimestampMs + GRACE_MS;
      if (now < graceEnd) {
        return { avail: 'grace', targetAddress: record.targetAddress ?? null, graceEndMs: graceEnd };
      }
      return { avail: 'available', targetAddress: null };
    }
    const targetAddress = record.targetAddress ?? null;
    const expirationMs = record.expirationTimestampMs ?? undefined;
    // Check ownership via the nftId on the record — one targeted query, no pagination issues
    if (walletAddress && record.nftId) {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($id: SuiAddress!) {
            object(address: $id) {
              owner {
                __typename
                ... on AddressOwner { address { address } }
                ... on ObjectOwner {
                  address {
                    address
                    asObject {
                      asMoveObject { contents { type { repr } } }
                      owner {
                        ... on ObjectOwner { address { address } }
                        ... on AddressOwner { address { address } }
                      }
                    }
                  }
                }
              }
            }
          }`,
          variables: { id: record.nftId },
        }),
      });
      type OwnerResult = {
        data?: { object?: { owner?: {
          __typename?: string;
          address?: {
            address?: string;
            asObject?: {
              asMoveObject?: { contents?: { type?: { repr?: string } } };
              owner?: { address?: { address?: string } };
            };
          };
        } } };
      };
      const json = await res.json() as OwnerResult;
      const ownerData = json?.data?.object?.owner;
      // AddressOwner — NFT owned directly by an address
      if (ownerData?.__typename === 'AddressOwner') {
        const ownerAddr = ownerData.address?.address;
        if (ownerAddr) {
          const normalizedOwner = ownerAddr.toLowerCase();
          const candidates = [normalizeSuiAddress(walletAddress).toLowerCase()];
          if (additionalOwnerAddresses) {
            for (const a of additionalOwnerAddresses) candidates.push(normalizeSuiAddress(a).toLowerCase());
          }
          if (candidates.includes(normalizedOwner)) {
            return { avail: 'owned', targetAddress, expirationMs, nftOwner: ownerAddr };
          }
          return { avail: 'taken', targetAddress, expirationMs, nftOwner: ownerAddr };
        }
      }
      // ObjectOwner — NFT is inside a kiosk (dynamic field wrapper)
      if (ownerData?.__typename === 'ObjectOwner') {
        const parentObj = ownerData.address?.asObject;
        const parentType = parentObj?.asMoveObject?.contents?.type?.repr ?? '';
        if (parentType.includes('dynamic_field') || parentType.includes('kiosk')) {
          const kioskId = parentObj?.owner?.address?.address ?? ownerData.address?.address;
          if (kioskId && record.nftId) {
            const listingPrice = await _fetchKioskListingPrice(kioskId, record.nftId);
            if (listingPrice) {
              return { avail: 'taken', targetAddress, expirationMs, kioskId, kioskNftId: record.nftId, kioskListingPriceMist: listingPrice };
            }
          }
        }
      }
    }
    return { avail: 'taken', targetAddress, expirationMs };
  } catch {
    return { avail: 'available', targetAddress: null };
  }
}

/** Look up the on-chain owner address for a SuiNS domain's NFT. */
export async function lookupNftOwner(domain: string): Promise<string | null> {
  try {
    const transport = gqlClient;
    const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
    const fullDomain = domain.endsWith('.sui') ? domain : `${domain}.sui`;
    const record = await suinsClient.getNameRecord(fullDomain);
    if (!record?.nftId) return null;
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($id: SuiAddress!) { object(address: $id) { owner { ... on AddressOwner { address { address } } ... on ObjectOwner { address { address asObject { owner { ... on AddressOwner { address { address } } } } } } } } }`,
        variables: { id: record.nftId },
      }),
    });
    const json = await res.json() as {
      data?: { object?: { owner?: { address?: { address?: string; asObject?: { owner?: { address?: { address?: string } } } } } } };
    };
    // For ObjectOwner (kiosk), walk up to find the human owner
    const addr = json?.data?.object?.owner?.address;
    return addr?.asObject?.owner?.address?.address ?? addr?.address ?? null;
  } catch {
    return null;
  }
}

/** Build a PTB that sets `domain` as the wallet's default reverse-lookup name.
 *  Returns { bytes, tx } — pass `tx` (unbuilt Transaction) to WaaP so it
 *  builds server-side with its own v1 SDK. Non-WaaP wallets use `bytes`. */
export async function buildSetDefaultNsTx(rawAddress: string, domain: string): Promise<{ bytes: Uint8Array; tx: InstanceType<typeof Transaction> }> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const fullDomain = domain.endsWith('.sui') ? domain : `${domain}.sui`;
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  // Find the NFT so we can set target address first
  const owned = await fetchOwnedDomains(walletAddress);
  const nft = owned.find(d => d.name === fullDomain && d.kind === 'nft');

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Set target address to our wallet first (required before set_reverse_lookup)
  if (nft) {
    const suinsTx = new SuinsTransaction(suinsClient, tx);
    suinsTx.setTargetAddress({ nft: tx.object(nft.objectId), address: walletAddress });
  }

  // Then set as default (reverse lookup)
  tx.moveCall({
    target: '0x71af035413ed499710980ed8adb010bbf2cc5cacf4ab37c7710a4bb87eb58ba5::controller::set_reverse_lookup',
    arguments: [
      tx.object(SUINS_OBJECT_ID),
      tx.pure.string(fullDomain),
    ],
  });
  maybeAppendRoster(tx);
  appendWaapDeterministicEcdsaJitter(tx, walletAddress);
  const bytes = await buildWithTx(tx, transport);
  return { bytes, tx };
}

/** Execute a pre-signed transaction via our own gRPC transport (bypasses WaaP execution bugs). */
export async function executeSignedTx(bytesB64: string, signature: string): Promise<string> {
  const txBytes = Uint8Array.from(atob(bytesB64), c => c.charCodeAt(0));
  const result = await grpcClient.executeTransaction({ transaction: txBytes, signatures: [signature] });
  return (result as { digest?: string }).digest ?? '';
}

/** Resolve a SuiNS name to its target address. Returns null if not found or no target set. */
export async function resolveSuiNSName(name: string): Promise<string | null> {
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  const fullName = name.endsWith('.sui') ? name : `${name}.sui`;
  try {
    const record = await suinsClient.getNameRecord(fullName);
    return record?.targetAddress ?? null;
  } catch {
    return null;
  }
}

/** Build a PTB that changes the target address a domain resolves to. */
export async function buildSetTargetAddressTx(
  rawAddress: string,
  domain: string,
  newTargetAddress: string,
  /** Real on-chain owner address (for WaaP wallets where wallet addr ≠ object owner). */
  ownerAddress?: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const target = normalizeSuiAddress(newTargetAddress);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  const fetchAddr = ownerAddress ? normalizeSuiAddress(ownerAddress) : walletAddress;
  const owned = await fetchOwnedDomains(fetchAddr);
  const domainFull = domain.endsWith('.sui') ? domain : `${domain}.sui`;
  const nftDomain = owned.find(d => d.name === domainFull && d.kind === 'nft');
  if (!nftDomain) throw new Error(`No NFT found for ${domainFull}`);
  const tx = new Transaction();
  tx.setSender(walletAddress);
  const suinsTx = new SuinsTransaction(suinsClient, tx);
  suinsTx.setTargetAddress({ nft: tx.object(nftDomain.objectId), address: target });
  return buildWithTx(tx, transport);
}

/** Build a subname PTB and return bytes ready for WaaP signing. */
export async function buildSubnameTxBytes(
  rawAddress: string,
  parent: OwnedDomain,
  subLabel: string,
  targetAddress: string,
  type: 'leaf' | 'node' = 'leaf',
  feeRecipient?: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = buildSubnameTx(parent, subLabel, normalizeSuiAddress(targetAddress), type, undefined, feeRecipient);
  tx.setSender(walletAddress);
  return buildWithTx(tx, transport);
}

/** Returns the NS-discounted registration price in USD for a `.sui` label (1 year). */
export async function fetchDomainPriceUsd(label: string): Promise<number> {
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  const [rawPrice, discountMap] = await Promise.all([
    suinsClient.calculatePrice({ name: `${label}.sui`, years: 1 }),
    suinsClient.getCoinTypeDiscount(),
  ]);
  const nsKey = suinsCfg().coins.NS.type.replace(/^0x/, '');
  const discountPct = discountMap.get(nsKey) ?? 0;
  return (rawPrice * (1 - discountPct / 100)) / 1e6;
}

// ─── Hardcoded shared object refs (initialSharedVersion verified on-chain) ──────
// Pyth NS/USD PriceInfoObject — updated in-place by Pyth every ~400ms
const NS_PYTH_PRICE_INFO_OBJECT = '0xc6352e1ea55d7b5acc3ed690cc3cdf8007978071d7bfd6a189445018cfb366e0';
const NS_PYTH_PRICE_INFO_INITIAL_SHARED_VERSION = 417086474;

// ─── DeepBook v3 mainnet constants ────────────────────────────────────
const DB_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
const DB_NS_USDC_POOL = '0x0c0fdd4008740d81a8a7d4281322aee71a1b62c449eb5b142656753d89ebc060';
const DB_NS_USDC_POOL_INITIAL_SHARED_VERSION = 414947421;
const DB_SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
const DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION = 389750322;
const DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';
const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
// DeepBook v3 WAL/USDC pool (different package deployment than NS pools)
const DB2_PACKAGE = '0x2c8d603bc51326b8c13cef9dd07031a408a48dddb541963357661df5d3204809';
const DB_WAL_USDC_POOL = '0x56a1c985c1f1123181d6b881714793689321ba24301b3585eec427436eb1c76d';
const DB_WAL_USDC_POOL_INITIAL_SHARED_VERSION = 414947427;

// DeepBook iUSD/USDC pool — created by TreasuryAgents keeper (1:1 stable pair)
const DB_IUSD_USDC_POOL = '0x38df72f5d07607321d684ed98c9a6c411c0b8968e100a1cd90a996f912cd6ce1';
const DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION = 832866334;

// ─── Bluefin CLMM mainnet constants ──────────────────────────────────
// Note: 0x3492... is the original package (defines types), 0xd075... is the latest upgrade (has executable code)
const BF_PACKAGE = '0xd075338d105482f1527cbfd363d6413558f184dec36d9138a70261e87f486e9c';
const BF_GLOBAL_CONFIG = '0x03db251ba509a8d5d8777b6338836082335d93eecbdd09a11e190a1cff51c352';
const BF_WAL_USDC_POOL = '0xa8479545ff8a71659a7a3b5a2149cab68c5468a67aab8b18f62e4b42623e341e';
const WAL_TYPE = '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL';

export interface SponsoredTxResult {
  txBytes: Uint8Array;
  /** If set, gas is sponsored — client must fetch sponsor sig from /api/sponsor-gas */
  sponsorAddress?: string;
}

/** Fetch sponsor info (keeper address + gas coins) from the Worker. */
async function fetchSponsorInfo(): Promise<{ sponsorAddress: string; gasCoins: { objectId: string; version: string; digest: string }[] } | null> {
  try {
    const res = await fetch('/api/sponsor-info');
    if (!res.ok) return null;
    const data = await res.json() as { sponsorAddress?: string; gasCoins?: { objectId: string; version: string; digest: string }[] };
    if (!data.sponsorAddress || !data.gasCoins?.length) return null;
    return { sponsorAddress: data.sponsorAddress, gasCoins: data.gasCoins };
  } catch { return null; }
}

export async function buildRegisterSplashNsTx(rawAddress: string, domain = 'splash.sui', suiPrice?: number, setAsDefault = false, preferredCoin?: string): Promise<SponsoredTxResult> {
  const walletAddress = normalizeSuiAddress(rawAddress);

  // Use GraphQL directly — skip gRPC trial which adds a full extra round-trip on failure.
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  const [usdcCoins, nsCoins, iusdCoins, rawPrice, discountMap, sponsorInfo] = await Promise.all([
    listCoinsOfType(transport, walletAddress, suinsCfg().coins.USDC.type),
    listCoinsOfType(transport, walletAddress, suinsCfg().coins.NS.type),
    listCoinsOfType(transport, walletAddress, IUSD_TYPE),
    suinsClient.calculatePrice({ name: domain, years: 1 }),
    suinsClient.getCoinTypeDiscount(),
    fetchSponsorInfo(),
  ]);

  const nsKey = suinsCfg().coins.NS.type.replace(/^0x/, '');
  const discountPct = discountMap.get(nsKey) ?? 0;
  const discountedUsd = (rawPrice * (1 - discountPct / 100)) / 1e6;
  const basePriceUsd = rawPrice / 1e6;
  // 1.5% buffer + round up to nearest cent (covers DeepBook slippage)
  const usdcNeeded = BigInt(Math.ceil(discountedUsd * 1.015 * 100) * 10000);

  // Calculate total balances
  const totalUsdc = usdcCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalNs = nsCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalIusd = iusdCoins.reduce((sum, c) => sum + c.balance, 0n);

  const pref = preferredCoin?.toUpperCase();
  const sponsored = !!sponsorInfo;

  // Configure gas sponsorship on a transaction
  const setupGas = (tx: Transaction) => {
    if (sponsorInfo) {
      tx.setGasOwner(sponsorInfo.sponsorAddress);
      tx.setGasPayment(sponsorInfo.gasCoins.map(c => ({
        objectId: c.objectId,
        version: c.version,
        digest: c.digest,
      })));
    }
  };

  // ── Path builders ──

  const buildNsDirect = async (): Promise<Uint8Array | null> => {
    if (nsCoins.length === 0 || totalNs === 0n) return null;
    const tx = new Transaction();
    tx.setSender(walletAddress);
    setupGas(tx);

    // Pyth price feed for NS/USD — pay oracle update fee from gas
    const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
      tx, requireNsFeed(), tx.gas,
    );

    // Merge all NS coins into one, then pass to register — contract takes what it needs via Pyth
    const nsCoin = tx.objectRef(nsCoins[0]);
    if (nsCoins.length > 1) {
      tx.mergeCoins(nsCoin, nsCoins.slice(1).map((c) => tx.objectRef(c)));
    }

    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({ domain, years: 1, coinConfig: suinsCfg().coins.NS, coin: nsCoin, priceInfoObjectId });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);
    tx.transferObjects([nft], tx.pure.address(walletAddress));

    // Return NS remainder to wallet
    tx.transferObjects([nsCoin], tx.pure.address(walletAddress));

    // 5% of full price → iUSD treasury
    addRegistrationFee(tx, basePriceUsd, suiPrice);

    return buildWithTx(tx, transport);
  };

  const buildUsdcSwap = async (): Promise<Uint8Array | null> => {
    if (usdcCoins.length === 0 || totalUsdc < usdcNeeded) return null;
    const tx = new Transaction();
    tx.setSender(walletAddress);
    setupGas(tx);

    // Pyth price feed for NS/USD — pay oracle update fee from gas
    const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
      tx, requireNsFeed(), tx.gas,
    );
    const dbPool = tx.sharedObjectRef({
      objectId: DB_NS_USDC_POOL,
      initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION,
      mutable: true,
    });

    const usdcCoin = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) {
      tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map((c) => tx.objectRef(c)));
    }
    const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(usdcNeeded)]);

    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [nsCoin, usdcSwapChange, deepChange] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [suinsCfg().coins.NS.type, suinsCfg().coins.USDC.type],
      arguments: [dbPool, usdcForSwap, zeroDEEP, tx.pure.u64(0), tx.object.clock()],
    });

    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({ domain, years: 1, coinConfig: suinsCfg().coins.NS, coin: nsCoin, priceInfoObjectId });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);
    tx.transferObjects([nft], tx.pure.address(walletAddress));

    tx.transferObjects([nsCoin], tx.pure.address('0x0'));
    tx.transferObjects([usdcSwapChange, usdcCoin, deepChange], tx.pure.address(walletAddress));

    // 5% of full price → iUSD treasury
    addRegistrationFee(tx, basePriceUsd, suiPrice);

    return buildWithTx(tx, transport);
  };

  // ── iUSD path: swap user iUSD → USDC → NS → register ──
  // Routes through two DeepBook pools (iUSD/USDC we just seeded, then
  // NS/USDC). Over-specifies the iUSD input so the intermediate USDC
  // is guaranteed to cover the NS-discounted registration price.
  // Completes fresh registration for a wallet that holds only stables.
  const buildIusdSwap = async (): Promise<Uint8Array | null> => {
    if (iusdCoins.length === 0 || totalIusd === 0n) return null;

    // iUSD needed to yield ≥ usdcNeeded at the worst realistic BID
    // (we seeded at 0.99; price 1:1 — be conservative and reserve
    // 10% headroom).
    // usdcNeeded is already in USDC mist (6 decimals, see line 969).
    // iUSD mist is 9 decimals. Worst-case conversion: USDC_mist * 1000 ÷ 0.9 ≈ USDC_mist * 1112
    const iusdNeededMist = (usdcNeeded * 1112n);
    if (totalIusd < iusdNeededMist) return null;

    const tx = new Transaction();
    tx.setSender(walletAddress);
    setupGas(tx);

    const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
      tx, requireNsFeed(), tx.gas,
    );

    // Step 1: merge all iUSD, split the input amount
    const iusdCoin = tx.objectRef(iusdCoins[0]);
    if (iusdCoins.length > 1) {
      tx.mergeCoins(iusdCoin, iusdCoins.slice(1).map(c => tx.objectRef(c)));
    }
    const [iusdForSwap] = tx.splitCoins(iusdCoin, [tx.pure.u64(iusdNeededMist)]);

    // Step 2: iUSD → USDC via the seeded iUSD/USDC pool
    const [zeroDeepIusd] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [iusdChange, usdcFromIusd, deepChangeIusd] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [IUSD_TYPE, suinsCfg().coins.USDC.type],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_IUSD_USDC_POOL, initialSharedVersion: DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        iusdForSwap, zeroDeepIusd, tx.pure.u64(1), tx.object.clock(),
      ],
    });

    // Step 3: merge with any existing USDC so the NS swap has the
    // full balance to draw from (just in case the iUSD→USDC price
    // shifts between build and execution).
    let usdcForNs: any = usdcFromIusd;
    if (usdcCoins.length > 0 && totalUsdc > 0n) {
      const existingUsdc = tx.objectRef(usdcCoins[0]);
      if (usdcCoins.length > 1) tx.mergeCoins(existingUsdc, usdcCoins.slice(1).map(c => tx.objectRef(c)));
      tx.mergeCoins(usdcForNs, [existingUsdc]);
    }

    // Step 4: USDC → NS via the NS/USDC pool
    const nsPool = tx.sharedObjectRef({
      objectId: DB_NS_USDC_POOL,
      initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION,
      mutable: true,
    });
    const [zeroDeepNs] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [nsCoinOut, usdcChange, deepChangeNs] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [suinsCfg().coins.NS.type, suinsCfg().coins.USDC.type],
      arguments: [nsPool, usdcForNs, zeroDeepNs, tx.pure.u64(0), tx.object.clock()],
    });

    // Merge any pre-existing NS coins so `register` can draw on
    // everything if the Pyth-priced NS charge overshoots the swap.
    let finalNsCoin: any = nsCoinOut;
    const hadExistingNs = nsCoins.length > 0;
    if (hadExistingNs) {
      tx.mergeCoins(finalNsCoin, nsCoins.map(c => tx.objectRef(c)));
    }

    // Step 5: register with NS (25% discount)
    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({
      domain, years: 1,
      coinConfig: suinsCfg().coins.NS,
      coin: finalNsCoin,
      priceInfoObjectId,
    });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);
    tx.transferObjects([nft], tx.pure.address(walletAddress));

    // NS remainder: burn swap dust, return if user's pre-existing NS was merged in
    tx.transferObjects([finalNsCoin], tx.pure.address(hadExistingNs ? walletAddress : '0x0'));
    // Return other leftover coins to the user
    tx.transferObjects([iusdChange, iusdCoin, usdcChange, deepChangeIusd, deepChangeNs], tx.pure.address(walletAddress));

    // 5% of full price → iUSD treasury
    addRegistrationFee(tx, basePriceUsd, suiPrice);

    return buildWithTx(tx, transport);
  };

  const buildSuiDirect = async (): Promise<Uint8Array | null> => {
    if (!suiPrice || suiPrice <= 0) return null;
    const tx = new Transaction();
    tx.setSender(walletAddress);

    // Pyth oracle fee from gas
    const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
      tx, suinsCfg().coins.SUI.feed, tx.gas,
    );

    // Split registration coin from gas — use discounted price when possible
    const regPriceUsd = discountedUsd < basePriceUsd ? discountedUsd : basePriceUsd;
    const regMist = BigInt(Math.ceil(regPriceUsd / suiPrice * 1.05 * 1e9));
    const [regCoin] = tx.splitCoins(tx.gas, [tx.pure.u64(regMist)]);

    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({
      domain, years: 1,
      coinConfig: suinsCfg().coins.SUI,
      coin: regCoin,
      priceInfoObjectId,
    });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);
    // Transfer NFT + return SUI remainder to wallet
    tx.transferObjects([nft], tx.pure.address(walletAddress));
    tx.transferObjects([regCoin], tx.pure.address(walletAddress));

    return buildWithTx(tx, transport);
  };

  // ── Rumble: consolidate ALL tokens → USDC → NS → register ──
  // Accepts any combo of SUI + USDC + IKA to reach the target.
  // Gate check: if user owns a SuiNS name, they get the 25% NS discount.
  // If not, Sibyl routes through NS and taxes the discount spread to cache.
  const buildAutoRoute = async (): Promise<Uint8Array | null> => {
    if (!suiPrice || suiPrice <= 0) { console.warn('[Rumble] no suiPrice'); return null; }

    // Always use discounted price — we route through NS for the 25% discount regardless
    const targetUsd = discountedUsd * 1.05; // 5% buffer over NS-discounted price

    // Fetch actual SUI balance from chain (don't rely on app.sui which may be stale)
    let suiBalanceMist = 0n;
    try {
      const balRes = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getBalance', params: [walletAddress, '0x2::sui::SUI'] }),
      });
      const balData = await balRes.json() as any;
      suiBalanceMist = BigInt(balData?.result?.totalBalance ?? '0');
    } catch {}
    const suiValueUsd = Number(suiBalanceMist) / 1e9 * suiPrice;
    const usdcValueUsd = Number(totalUsdc) / 1e6;
    const availableUsd = suiValueUsd + usdcValueUsd;

    if (availableUsd < targetUsd * 0.80) return null; // truly can't afford

    const tx = new Transaction();
    tx.setSender(walletAddress);

    // Step 1: Get USDC — subtract existing NS value, only swap the gap
    // NS price is ~$0.018/token. Existing NS covers part of the registration.
    const nsValueUsd = Number(totalNs) / 1e6 * 0.018;
    const gapUsd = Math.max(0, targetUsd - nsValueUsd); // what we still need after existing NS

    let usdcForSwap: any = null;
    if (gapUsd < 0.01) {
      // Existing NS covers the full cost — no USDC needed, skip to step 3
      usdcForSwap = null;
    } else if (usdcCoins.length > 0 && totalUsdc >= usdcNeeded) {
      // Have enough USDC already — merge then split only the needed amount
      const usdcMerged = tx.objectRef(usdcCoins[0]);
      if (usdcCoins.length > 1) {
        tx.mergeCoins(usdcMerged, usdcCoins.slice(1).map(c => tx.objectRef(c)));
      }
      const gapMicro = BigInt(Math.ceil(gapUsd * 1.05 * 1e6)); // gap + 5% buffer in USDC decimals
      const splitAmount = gapMicro < usdcNeeded ? usdcNeeded : gapMicro;
      [usdcForSwap] = tx.splitCoins(usdcMerged, [tx.pure.u64(splitAmount)]);
      tx.transferObjects([usdcMerged], tx.pure.address(walletAddress)); // return remainder
    } else {
      // Swap only the gap worth of SUI → USDC (not the full amount)
      const gapWithBuffer = gapUsd * 1.05; // 5% slippage buffer on the gap
      const suiNeededMist = BigInt(Math.ceil(gapWithBuffer / suiPrice * 1e9));
      const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(suiNeededMist)]);
      const [zeroDEEP_sui] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const [suiChange, usdcFromSui, deepChange_sui] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
        typeArguments: ['0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI', suinsCfg().coins.USDC.type],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
          suiPayment, zeroDEEP_sui, tx.pure.u64(1), tx.object.clock(),
        ],
      });
      // Merge any existing USDC with swapped USDC
      if (usdcCoins.length > 0 && totalUsdc > 0n) {
        const existingUsdc = tx.objectRef(usdcCoins[0]);
        if (usdcCoins.length > 1) tx.mergeCoins(existingUsdc, usdcCoins.slice(1).map(c => tx.objectRef(c)));
        tx.mergeCoins(usdcFromSui, [existingUsdc]);
      }
      usdcForSwap = usdcFromSui;
      tx.transferObjects([suiChange, deepChange_sui], tx.pure.address(walletAddress));
    }

    // Step 3: Swap USDC → NS via DeepBook (usdcForSwap may come from SUI→USDC swap)
    let nsCoinFromSwap: any = null;
    if (usdcForSwap) {
      const dbPool = tx.sharedObjectRef({
        objectId: DB_NS_USDC_POOL,
        initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION,
        mutable: true,
      });
      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const [nsOut, usdcChange, deepChange] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
        typeArguments: [suinsCfg().coins.NS.type, suinsCfg().coins.USDC.type],
        arguments: [dbPool, usdcForSwap, zeroDEEP, tx.pure.u64(0), tx.object.clock()],
      });
      nsCoinFromSwap = nsOut;
      tx.transferObjects([usdcChange, deepChange], tx.pure.address(walletAddress));
    }

    // Step 4: Merge any existing NS coins with swapped NS
    // Track whether user had pre-existing NS so we know if the post-register
    // remainder is pure swap dust (burnable) or includes user funds (must return).
    let finalNsCoin: any = null;
    let hadExistingNs = false;
    if (nsCoins.length > 0 && nsCoinFromSwap) {
      finalNsCoin = nsCoinFromSwap;
      tx.mergeCoins(finalNsCoin, nsCoins.map(c => tx.objectRef(c)));
      hadExistingNs = true;
    } else if (nsCoinFromSwap) {
      finalNsCoin = nsCoinFromSwap;
    } else if (nsCoins.length > 0) {
      finalNsCoin = tx.objectRef(nsCoins[0]);
      if (nsCoins.length > 1) {
        tx.mergeCoins(finalNsCoin, nsCoins.slice(1).map(c => tx.objectRef(c)));
      }
      hadExistingNs = true;
    }

    // If we have NS (from swap or existing), register with NS (25% discount)
    if (finalNsCoin) {
      const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
        tx, requireNsFeed(), tx.gas,
      );
      const suinsTx = new SuinsTransaction(suinsClient, tx);
      const nft = suinsTx.register({
        domain, years: 1,
        coinConfig: suinsCfg().coins.NS,
        coin: finalNsCoin,
        priceInfoObjectId,
      });
      suinsTx.setTargetAddress({ nft, address: walletAddress });
      if (setAsDefault) suinsTx.setDefault(domain);
      tx.transferObjects([nft], tx.pure.address(walletAddress));
      // Remainder handling: burn pure swap dust, return merged coin if it includes user's pre-existing NS
      tx.transferObjects([finalNsCoin], tx.pure.address(hadExistingNs ? walletAddress : '0x0'));
      return buildWithTx(tx, transport);
    }

    // Fallback: no NS available, try SUI direct
    return null;
  };

  // ── (legacy) Rumble combo: swap IKA→SUI to top up gas, then register with SUI ──
  // ── Combo: swap USDC→SUI, merge into gas, then register with SUI ──
  const buildUsdcSuiCombo = async (): Promise<Uint8Array | null> => {
    if (usdcCoins.length === 0 || totalUsdc === 0n) return null;
    if (!suiPrice || suiPrice <= 0) return null;
    // Only use this if we have SOME USDC but not enough for full USDC path
    if (totalUsdc >= usdcNeeded) return null;

    // Check if USDC + SUI together cover the registration cost
    const regCostUsd = discountedUsd * 1.10; // 10% buffer over discounted price
    const suiValueUsd = 4.29 * suiPrice; // approximate SUI value
    const usdcValueUsd = Number(totalUsdc) / 1e6;
    if (suiValueUsd + usdcValueUsd < regCostUsd) return null; // truly insufficient

    const tx = new Transaction();
    tx.setSender(walletAddress);

    // Step 1: Swap ALL USDC → SUI via DeepBook (SUI/USDC pool)
    const DB_SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
    const DB_SUI_USDC_POOL_ISV = 389750322;
    const usdcCoin = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) {
      tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c => tx.objectRef(c)));
    }
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    // swap_exact_quote_for_base: USDC (quote) → SUI (base)
    const [suiFromSwap, usdcChange, deepChange] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: ['0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI', suinsCfg().coins.USDC.type],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_ISV, mutable: true }),
        usdcCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });

    // Step 2: Merge swapped SUI into gas coin — now gas has original SUI + swapped SUI
    tx.mergeCoins(tx.gas, [suiFromSwap]);

    // Step 3: Pyth price feed + register with beefed-up gas coin
    const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
      tx, suinsCfg().coins.SUI.feed, tx.gas,
    );

    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({
      domain, years: 1,
      coinConfig: suinsCfg().coins.SUI,
      coin: tx.gas,
      priceInfoObjectId,
    });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);
    tx.transferObjects([nft], tx.pure.address(walletAddress));

    // Return USDC/DEEP dust
    tx.transferObjects([usdcChange, deepChange], tx.pure.address(walletAddress));

    // 5% of full price → iUSD treasury
    addRegistrationFee(tx, basePriceUsd, suiPrice);

    return buildWithTx(tx, transport);
  };

  // ── Zero-Pyth USDC Base Direct (SUI → USDC on DeepBook if needed, then register in USDC) ──
  // Pyth Hermes (`hermes.pyth.network`) requires an API key and returns 401/Network Error
  // in browsers, breaking NS and SUI oracle-priced registration paths. USDC is SuiNS's
  // base denomination (`coinConfig.feed === ""` → `handleBasePayment`), which executes
  // 100% on-chain with ZERO Pyth / Hermes dependency.
  const buildUsdcBaseDirect = async (): Promise<Uint8Array | null> => {
    const baseUsdcNeeded = BigInt(rawPrice); // 6-decimal USDC base price (e.g. $10 = 10_000_000n)
    if (baseUsdcNeeded <= 0n) return null;

    const tx = new Transaction();
    tx.setSender(walletAddress);

    let usdcCoinArg: any = null;
    let swappedSuiChange: any = null;
    let swappedDeepChange: any = null;

    if (usdcCoins.length > 0 && totalUsdc >= baseUsdcNeeded) {
      // User already holds enough USDC — register directly with zero Pyth & zero swap
      usdcCoinArg = tx.objectRef(usdcCoins[0]);
      if (usdcCoins.length > 1) {
        tx.mergeCoins(usdcCoinArg, usdcCoins.slice(1).map(c => tx.objectRef(c)));
      }
    } else {
      if (!suiPrice || suiPrice <= 0) return null;
      const suiCoins = await listCoinsOfType(transport, walletAddress, '0x2::sui::SUI').catch(() => []);
      const suiBalanceMist = suiCoins.reduce((sum, c) => sum + c.balance, 0n);
      const suiValueUsd = (Number(suiBalanceMist) / 1e9) * suiPrice;
      const usdcValueUsd = Number(totalUsdc) / 1e6;
      const usdcGapUsd = Math.max(0, basePriceUsd - usdcValueUsd);
      if (suiValueUsd < usdcGapUsd * 1.05 + 0.08) return null;

      // Swap SUI → USDC on DeepBook (8% slippage buffer; leftover USDC & SUI return to sender)
      const suiNeededMist = BigInt(Math.ceil(((usdcGapUsd * 1.08) / suiPrice) * 1e9));
      if (suiNeededMist + 30_000_000n > suiBalanceMist) return null;

      const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(suiNeededMist)]);
      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const [suiChange, usdcFromSui, deepChange] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
        typeArguments: ['0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI', suinsCfg().coins.USDC.type],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
          suiPayment, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
        ],
      });
      if (usdcCoins.length > 0 && totalUsdc > 0n) {
        const existingUsdc = tx.objectRef(usdcCoins[0]);
        if (usdcCoins.length > 1) {
          tx.mergeCoins(existingUsdc, usdcCoins.slice(1).map(c => tx.objectRef(c)));
        }
        tx.mergeCoins(usdcFromSui, [existingUsdc]);
      }
      usdcCoinArg = usdcFromSui;
      swappedSuiChange = suiChange;
      swappedDeepChange = deepChange;
    }

    const suinsTx = new SuinsTransaction(suinsClient, tx);
    const nft = suinsTx.register({
      domain,
      years: 1,
      coinConfig: suinsCfg().coins.USDC,
      coin: usdcCoinArg,
    });
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    if (setAsDefault) suinsTx.setDefault(domain);

    const returns = [nft, usdcCoinArg];
    if (swappedSuiChange) returns.push(swappedSuiChange);
    if (swappedDeepChange) returns.push(swappedDeepChange);
    tx.transferObjects(returns, tx.pure.address(walletAddress));

    return buildWithTx(tx, transport);
  };

  // ── Try paths in preferred order ──
  // Priority: NS direct → USDC full → AutoRoute → Zero-Pyth USDC base direct → Combo → SUI direct
  type PathEntry = { fn: () => Promise<Uint8Array | null>; canSponsor: boolean };
  let paths: PathEntry[];
  const nsPath: PathEntry = { fn: buildNsDirect, canSponsor: true };
  const usdcPath: PathEntry = { fn: buildUsdcSwap, canSponsor: true };
  const iusdPath: PathEntry = { fn: buildIusdSwap, canSponsor: true };
  const autoPath: PathEntry = { fn: buildAutoRoute, canSponsor: false };
  const usdcBasePath: PathEntry = { fn: buildUsdcBaseDirect, canSponsor: false };
  const comboPath: PathEntry = { fn: buildUsdcSuiCombo, canSponsor: false };
  const suiPath: PathEntry = { fn: buildSuiDirect, canSponsor: false };

  // Always prefer NS-discounted paths when Pyth Hermes is reachable, with Zero-Pyth
  // USDC base direct (`usdcBasePath`) as a guaranteed on-chain fallback whenever Pyth fails.
  if (pref === 'SUI') {
    paths = [nsPath, autoPath, usdcBasePath, usdcPath, iusdPath, comboPath, suiPath];
  } else if (pref === 'USDC' || pref === 'USD') {
    paths = [usdcPath, usdcBasePath, nsPath, iusdPath, autoPath, comboPath, suiPath];
  } else if (pref === 'IUSD' || pref === 'iUSD') {
    // Explicit iUSD preference — try it before NS-direct (still
    // cheaper because iUSD swap lands at the NS-discounted path).
    paths = [iusdPath, nsPath, usdcPath, usdcBasePath, autoPath, comboPath, suiPath];
  } else {
    // Default priority: NS direct → USDC swap → iUSD swap → AutoRoute → Zero-Pyth USDC base → rest.
    paths = [nsPath, usdcPath, iusdPath, autoPath, usdcBasePath, comboPath, suiPath];
  }

  const pathNames = paths.map(p => p === nsPath ? 'NS' : p === usdcPath ? 'USDC' : p === iusdPath ? 'iUSD' : p === autoPath ? 'AutoRoute' : p === usdcBasePath ? 'USDCBase' : p === comboPath ? 'Combo' : p === suiPath ? 'SUI' : '?');
  for (let i = 0; i < paths.length; i++) {
    const { fn, canSponsor } = paths[i];
    try {
      const result = await fn();
      if (result) {
        console.log(`[SKI-NS] Path ${pathNames[i]} succeeded for ${domain}`);
        return {
          txBytes: result,
          sponsorAddress: canSponsor && sponsored ? sponsorInfo!.sponsorAddress : undefined,
        };
      }
      console.log(`[SKI-NS] Path ${pathNames[i]} returned null (skipped)`);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[SKI-NS] Path ${pathNames[i]} failed:`, errMsg);
      if (!(window as any).__skiNsFirstError) (window as any).__skiNsFirstError = `${pathNames[i]}: ${errMsg}`;
    }
  }

  // ── No path viable — show what actually failed ──
  const firstErr = (window as any).__skiNsFirstError || 'unknown';
  delete (window as any).__skiNsFirstError;
  // Fetch real SUI balance for error message
  let suiBalMist = 0n;
  try {
    const suiCoins = await listCoinsOfType(transport, walletAddress, '0x2::sui::SUI');
    suiBalMist = suiCoins.reduce((s, c) => s + c.balance, 0n);
  } catch {}
  const suiBalUsd = suiPrice ? (Number(suiBalMist) / 1e9) * suiPrice : 0;
  const usdcBalUsd = Number(totalUsdc) / 1e6;
  const nsBalUsd = Number(totalNs) / 1e6 * 0.03; // rough NS→USD
  const rumbleUsd = suiBalUsd + usdcBalUsd + nsBalUsd;
  throw new Error(
    `Rumble Balance (~$${rumbleUsd.toFixed(2)}) for ${domain} (~$${discountedUsd.toFixed(2)} with NS discount).\n\n` +
    `Path error: ${firstErr}`,
  );
}

// ─── Tradeport marketplace API ───────────────────────────────────────

export type TradeportListing = {
  listingId: string;
  priceMist: string;
  seller: string;
  nftTokenId: string;
  marketName: string;
};

/** Query Tradeport for an active listing of a SuiNS domain via server proxy. Returns null if not listed. */
export async function fetchTradeportListing(label: string): Promise<TradeportListing | null> {
  try {
    const res = await fetch(`/api/tradeport/listing/${encodeURIComponent(label)}`);
    const json = await res.json() as { listing: TradeportListing | null };
    return json.listing;
  } catch { return null; }
}

// ─── Kiosk marketplace helpers ───────────────────────────────────────

/** Resolve the kiosk ID for an NFT by its object ID (e.g. from Tradeport nftTokenId). */
export async function resolveKioskIdForNft(nftId: string): Promise<string | null> {
  try {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($id: SuiAddress!) {
          object(address: $id) {
            owner {
              ... on ObjectOwner {
                address {
                  address
                  asObject {
                    owner {
                      ... on ObjectOwner { address { address } }
                      ... on AddressOwner { address { address } }
                    }
                  }
                }
              }
            }
          }
        }`,
        variables: { id: nftId },
      }),
    });
    type R = { data?: { object?: { owner?: { address?: { address?: string; asObject?: { owner?: { address?: { address?: string } } } } } } } };
    const json = await res.json() as R;
    const parent = json?.data?.object?.owner?.address;
    // Grandparent is the kiosk ID (NFT → dynamic_field wrapper → kiosk)
    return parent?.asObject?.owner?.address?.address ?? parent?.address ?? null;
  } catch { return null; }
}

/** Fetch the listing price (in MIST) for an NFT inside a kiosk, or null if not listed. */
async function _fetchKioskListingPrice(kioskId: string, nftId: string): Promise<string | null> {
  try {
    const { kiosk } = await import('@mysten/kiosk');
    const transport = gqlClient;
    const client = transport.$extend(kiosk());
    const data = await client.kiosk.getKiosk({ id: kioskId, options: { withListingPrices: true } });
    const item = data.items?.find(i => i.objectId === nftId && i.listing);
    return item?.listing?.price ?? null;
  } catch { return null; }
}

/**
 * Build a PTB to purchase a SuiNS NFT from a seller's kiosk.
 *
 * Uses raw Move calls: kiosk::purchase → transfer_policy::confirm_request.
 * SuinsRegistration has a shared TransferPolicy with zero rules, so we call
 * confirm_request directly (no rule resolution needed). The NFT is transferred
 * to the buyer's wallet so SuiNS name resolution works.
 */
const SUINS_TRANSFER_POLICY = '0x38c967a9974ba7d6f94e66320a1bd04c90592e916ee8271b9ab943f8e4592723';

export async function buildKioskPurchaseTx(
  rawAddress: string,
  sellerKioskId: string,
  nftId: string,
  priceMist: string,
  domainName?: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Split exact payment from gas
  const payment = tx.splitCoins(tx.gas, [tx.pure.u64(priceMist)]);

  // kiosk::purchase<SuinsRegistration> → returns (NFT, TransferRequest)
  const [nft, transferRequest] = tx.moveCall({
    target: '0x2::kiosk::purchase',
    typeArguments: [SUINS_REG_TYPE],
    arguments: [
      tx.object(sellerKioskId),
      tx.pure.id(nftId),
      payment,
    ],
  });

  // Confirm the (empty-rules) transfer request against the shared policy
  tx.moveCall({
    target: '0x2::transfer_policy::confirm_request',
    typeArguments: [SUINS_REG_TYPE],
    arguments: [
      tx.object(SUINS_TRANSFER_POLICY),
      transferRequest,
    ],
  });

  // Set target address + default in the same PTB (single sign)
  if (domainName) {
    const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
    const suinsTx = new SuinsTransaction(suinsClient, tx);
    suinsTx.setTargetAddress({ nft, address: walletAddress });
    suinsTx.setDefault(domainName.endsWith('.sui') ? domainName : `${domainName}.sui`);
  }

  // Transfer NFT directly to buyer (SuiNS needs AddressOwner, not kiosk)
  tx.transferObjects([nft], tx.pure.address(walletAddress));

  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to purchase a SuiNS NFT listed on Tradeport (SimpleListing).
 *
 * Tradeport uses its own listing contract, not kiosks. Calls
 * tradeport_listings::buy_listing_without_transfer_policy which transfers
 * the NFT directly to the buyer.
 */
// Tradeport deployments:
//   V1 (0xff22…) — original regular listings. Upgraded in-place to 0xc99c…
//     which adds the OB (order-book) variant. OB listings live in both the
//     original listings Store AND the orderbook Store at 0x3af0… and must
//     be bought via `buy_ob_listing_without_transfer_policy` (not the
//     regular buy). The non-OB buy aborts with code 4 on OB listings.
//   V2 (0xb42d…) — newer listings contract with `listings::buy`.
const TRADEPORT_V1_PKG = '0xff2251ea99230ed1cbe3a347a209352711c6723fcdcd9286e16636e65bb55cab';
const TRADEPORT_V1_STORE = '0xf96f9363ac5a64c058bf7140723226804d74c0dab2dd27516fb441a180cd763b';
const TRADEPORT_V1_STORE_ISV = 670935706;
const TRADEPORT_OB_PKG = '0xc99caf110751c3c615c64a27c81bf5c829e39b21a32613b9e4f87ca69cb8ec38';
const TRADEPORT_OB_STORE = '0x3af0a94360253c80fbabe73f6832be0a49ddfc0b8772ccd5335f568cbc356da1';
const TRADEPORT_OB_STORE_ISV = 766744204;
const TRADEPORT_V2_PKG = '0xb42dbb7413b79394e1a0175af6ae22b69a5c7cc5df259cd78072b6818217c027';
const TRADEPORT_V2_STORE = '0x47cba0b6309a12ce39f9306e28b899ed4b3698bce4f4911fd0c58ff2329a2ff6';
// Keep old aliases for existing code
const TRADEPORT_PKG = TRADEPORT_V1_PKG;
const TRADEPORT_STORE = TRADEPORT_V1_STORE;

/**
 * Resolve the on-chain SimpleListing object ID from the NFT token ID.
 * Chain: NFT → dynamic_field wrapper → SimpleListing
 */
export async function resolveTradeportListingId(nftTokenId: string): Promise<string | null> {
  // Primary: GraphQL owner-chain traversal (NFT → wrapper → SimpleListing)
  try {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address: "${nftTokenId}") { owner { ... on ObjectOwner { address { address asObject { owner { ... on ObjectOwner { address { address } } } } } } } } }`,
      }),
    });
    type R = { data?: { object?: { owner?: { address?: { address?: string; asObject?: { owner?: { address?: { address?: string } } } } } } } };
    const json = await res.json() as R;
    const gqlResult = json?.data?.object?.owner?.address?.asObject?.owner?.address?.address ?? null;
    if (gqlResult) return gqlResult;
  } catch { /* fall through to JSON-RPC backup */ }

  // Backup: JSON-RPC two-hop owner traversal when GraphQL schema drifts.
  // NFT owned by dynamic_field wrapper, wrapper owned by SimpleListing.
  try {
    const getOwner = async (objectId: string): Promise<string | null> => {
      const res = await fetch('https://sui-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_getObject', params: [objectId, { showOwner: true }] }),
      });
      const json = await res.json() as { result?: { data?: { owner?: Record<string, string> } } };
      return json?.result?.data?.owner?.ObjectOwner ?? null;
    };
    const wrapperId = await getOwner(nftTokenId);
    if (!wrapperId) return null;
    return await getOwner(wrapperId);
  } catch { return null; }
}

/**
 * Resolve the Tradeport listing AND which buy flavor applies.
 *
 * Three flavors, three different move calls:
 *   - `v1`   — `buy_listing_without_transfer_policy(store, nft_id, coin)`
 *   - `v1ob` — `buy_ob_listing_without_transfer_policy(store, ob_store, nft_id, coin)`
 *              OB (order-book) listings live in both the listings Store AND the
 *              orderbook Store; the regular buy aborts on them with code 4.
 *   - `v2`   — `listings::buy(store, listing_id, coin)` — V2 store is keyed by
 *              Listing object ID, not NFT ID.
 */
export async function resolveTradeportListing(
  nftTokenId: string,
): Promise<{ id: string; kind: 'v1' | 'v1ob' | 'v2' } | null> {
  const id = await resolveTradeportListingId(nftTokenId);
  if (!id) return null;
  // Probe the listing object's type to differentiate V1 vs V2
  let type = '';
  try {
    const res = await fetch('https://sui-rpc.publicnode.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_getObject', params: [id, { showType: true }] }),
    });
    const json = await res.json() as { result?: { data?: { type?: string } } };
    type = json?.result?.data?.type ?? '';
  } catch { return null; }
  if (type.startsWith(TRADEPORT_V2_PKG)) return { id, kind: 'v2' };
  if (!type.startsWith(TRADEPORT_V1_PKG)) return null;

  // V1 listing. Check the orderbook Store for a dynamic field keyed by the
  // SimpleListing ID — its presence means this is an OB listing.
  try {
    const bcs = btoa(String.fromCharCode(...new Uint8Array(id.slice(2).match(/.{2}/g)!.map((h) => parseInt(h, 16)))));
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ object(address: "${TRADEPORT_OB_STORE}") { dynamicField(name: { type: "0x2::object::ID", bcs: "${bcs}" }) { value { ... on MoveValue { type { repr } } } } } }`,
      }),
    });
    const json = await res.json() as { data?: { object?: { dynamicField?: unknown | null } } };
    if (json?.data?.object?.dynamicField) return { id, kind: 'v1ob' };
  } catch { /* fall through — treat as regular v1 */ }
  return { id, kind: 'v1' };
}

export async function buildTradeportPurchaseTx(
  rawAddress: string,
  nftTokenId: string,
  priceMist: string,
  /** If provided, setTargetAddress + setDefault in the same PTB */
  domainName?: string,
  /** On-chain listing object ID from Tradeport API — skips on-chain resolution if provided */
  knownListingId?: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;

  // Tradeport charges the buyer a 3% fee on top of the listing price.
  const listingPrice = BigInt(priceMist);
  const price = (listingPrice * 10300n) / 10000n;

  // Resolve listing + kind deterministically. knownListingId may be a UUID
  // from Tradeport's API — those aren't on-chain object IDs and must be ignored.
  const validKnown = knownListingId?.startsWith('0x') ? knownListingId : null;
  const resolved = await resolveTradeportListing(nftTokenId);
  if (!resolved && !validKnown) {
    throw new Error('Tradeport listing not found on-chain for this NFT');
  }
  const kind = resolved?.kind ?? 'v1';

  const tx = new Transaction();
  tx.setSender(walletAddress);
  const payment = tx.splitCoins(tx.gas, [tx.pure.u64(price.toString())]);
  const buyResult = addTradeportBuyCall(tx, kind, resolved?.id ?? validKnown!, nftTokenId, payment);
  tx.moveCall({ target: '0x2::coin::destroy_zero', typeArguments: [SUI_TYPE], arguments: [payment] });

  // Only the regular V1 buy returns an NFT handle usable for in-PTB record
  // setup; OB and V2 auto-transfer the NFT inside the Move call.
  if (kind === 'v1') {
    if (domainName) {
      const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
      const suinsTx = new SuinsTransaction(suinsClient, tx);
      suinsTx.setTargetAddress({ nft: buyResult!, address: walletAddress });
      suinsTx.setDefault(domainName.endsWith('.sui') ? domainName : `${domainName}.sui`);
    }
    tx.transferObjects([buyResult!], tx.pure.address(walletAddress));
  }

  return buildWithTx(tx, transport);
}

/**
 * Emit the correct Tradeport buy call for the listing's kind and return the
 * move-call result (the NFT handle for v1; an empty result for v1ob/v2 since
 * those variants auto-transfer the NFT inside Move).
 */
function addTradeportBuyCall(
  tx: InstanceType<typeof Transaction>,
  kind: 'v1' | 'v1ob' | 'v2',
  listingId: string,
  nftTokenId: string,
  payment: ReturnType<InstanceType<typeof Transaction>['splitCoins']>,
): ReturnType<InstanceType<typeof Transaction>['moveCall']> | null {
  if (kind === 'v2') {
    tx.moveCall({
      target: `${TRADEPORT_V2_PKG}::listings::buy`,
      typeArguments: [SUINS_REG_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: TRADEPORT_V2_STORE, initialSharedVersion: 3377344, mutable: true }),
        tx.pure.id(listingId),
        payment,
      ],
    });
    return null;
  }
  if (kind === 'v1ob') {
    tx.moveCall({
      target: `${TRADEPORT_OB_PKG}::tradeport_listings::buy_ob_listing_without_transfer_policy`,
      typeArguments: [SUINS_REG_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: TRADEPORT_V1_STORE, initialSharedVersion: TRADEPORT_V1_STORE_ISV, mutable: true }),
        tx.sharedObjectRef({ objectId: TRADEPORT_OB_STORE, initialSharedVersion: TRADEPORT_OB_STORE_ISV, mutable: true }),
        tx.pure.id(nftTokenId),
        payment,
      ],
    });
    return null;
  }
  // v1 regular
  return tx.moveCall({
    target: `${TRADEPORT_V1_PKG}::tradeport_listings::buy_listing_without_transfer_policy`,
    typeArguments: [SUINS_REG_TYPE],
    arguments: [
      tx.sharedObjectRef({ objectId: TRADEPORT_V1_STORE, initialSharedVersion: TRADEPORT_V1_STORE_ISV, mutable: true }),
      tx.pure.id(nftTokenId),
      payment,
    ],
  });
}

/**
 * Build a single-PTB transaction that swaps tokens → SUI and purchases a kiosk/Tradeport listing.
 * Composes: (optional) swap selected token → SUI + (optional) swap output token → SUI + purchase.
 * All in one atomic transaction — one signature.
 */
export async function buildSwapAndPurchaseTx(
  rawAddress: string,
  purchase: { type: 'kiosk'; kioskId: string; nftId: string; priceMist: string }
    | { type: 'tradeport'; nftTokenId: string; priceMist: string; listingId?: string },
  selectedCoinType: string | null,  // coin type of selected balance (null = SUI)
  selectedBalance: number,          // USD value of selected coin (hint for estimates)
  outputCoinType: string | null,    // coin type of output selector (null = SUI)
  suiPrice: number,                 // current SUI price in USD
  selectedTokenPrice?: number,      // price per token of selected coin (e.g. XAUM price)
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);

  const SLIPPAGE_BPS = 200n; // 2% slippage tolerance
  // Tradeport charges the buyer a 3% fee on top of the listing price
  // (verified on-chain: Store.fee_bps = 300 and BuySimpleListingEvent.price
  // < actual paid amount by ~3%). Splitting only the listing price aborts
  // with code 4 (EInsufficientPayment).
  const listingPrice = BigInt(purchase.priceMist);
  const priceMist = purchase.type === 'tradeport'
    ? (listingPrice * 10300n) / 10000n
    : listingPrice;
  const totalSuiNeeded = priceMist;

  // Helper: calculate min output with slippage protection
  // expectedOut in MIST, returns min acceptable output (98% of expected)
  const withSlippage = (expected: bigint) => expected * (10000n - SLIPPAGE_BPS) / 10000n;

  // Check how much SUI we already have (from gas coins)
  const suiCoins = await listCoinsOfType(transport, walletAddress, SUI_TYPE);
  const suiBal = suiCoins.reduce((sum, c) => sum + c.balance, 0n);
  const gasBuf = 100_000_000n; // 0.1 SUI gas buffer
  let suiAccumulated = suiBal > gasBuf ? suiBal - gasBuf : 0n;

  // Step 1: Swap ALL of selected token → SUI (if selected ≠ SUI)
  // Always check on-chain balance — don't trust UI cache
  if (selectedCoinType && selectedCoinType !== SUI_TYPE) {
    const selCoins = await listCoinsOfType(transport, walletAddress, selectedCoinType);
    const onChainBal = selCoins.reduce((sum, c) => sum + c.balance, 0n);
    if (selCoins.length > 0 && onChainBal > 0n) {
      const isUsdc = selectedCoinType.includes('::usdc::');
      const isXaum = selectedCoinType === XAUM_TYPE;
      // Use on-chain balance for USD estimate
      const selDecimals = isUsdc ? 6 : 9;
      const actualBalance = Number(onChainBal) / (10 ** selDecimals);

      if (isUsdc) {
        // USDC → SUI via DeepBook
        const expectedSui = BigInt(Math.floor(actualBalance / suiPrice * 1e9));
        const minSuiOut = withSlippage(expectedSui);
        const usdcCoin = tx.objectRef(selCoins[0]);
        if (selCoins.length > 1) tx.mergeCoins(usdcCoin, selCoins.slice(1).map(c => tx.objectRef(c)));
        const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(onChainBal)]);
        const [zeroDEEP1] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
        const dbResult1 = tx.moveCall({
          target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
          typeArguments: [SUI_TYPE, suinsCfg().coins.USDC.type],
          arguments: [
            tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
            usdcForSwap, zeroDEEP1, tx.pure.u64(minSuiOut), tx.object.clock(),
          ],
        });
        tx.mergeCoins(tx.gas, [dbResult1[0]]);
        tx.transferObjects([dbResult1[1], dbResult1[2], usdcCoin], tx.pure.address(walletAddress));
        suiAccumulated += withSlippage(expectedSui);
      } else if (isXaum) {
        // XAUM → USDC (Bluefin) → SUI (DeepBook) — two-hop in same PTB
        // Get XAUM price for slippage calc
        const xaumCoin = tx.objectRef(selCoins[0]);
        if (selCoins.length > 1) tx.mergeCoins(xaumCoin, selCoins.slice(1).map(c => tx.objectRef(c)));

        // Bluefin XAUM→USDC: min_out from token price with 2% slippage
        const xaumUsdValue = selectedTokenPrice && selectedTokenPrice > 0
          ? actualBalance * selectedTokenPrice
          : selectedBalance; // fallback to UI's USD hint
        const expectedUsdc = BigInt(Math.floor(Math.max(xaumUsdValue, 0) * 1e6));
        const minUsdcOut = withSlippage(expectedUsdc);

        // Bluefin: XAUM → USDC (balance-based)
        const [xaumBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [XAUM_TYPE], arguments: [xaumCoin] });
        const [xaumBalVal] = tx.moveCall({ target: '0x2::balance::value', typeArguments: [XAUM_TYPE], arguments: [xaumBal] });
        const [zeroUsdcBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [suinsCfg().coins.USDC.type] });
        const [xaumDust, usdcBalOut] = tx.moveCall({
          target: `${BF_PACKAGE}::pool::swap`,
          typeArguments: [XAUM_TYPE, suinsCfg().coins.USDC.type],
          arguments: [
            tx.object('0x6'), tx.object(BF_GLOBAL_CONFIG), tx.object(BF_XAUM_USDC_POOL),
            xaumBal, zeroUsdcBal,
            tx.pure.bool(true), tx.pure.bool(true), xaumBalVal, tx.pure.u64(minUsdcOut),
            tx.pure.u128(BF_MIN_SQRT_PRICE),
          ],
        });
        const [xaumDustCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [xaumDust] });
        const [usdcFromXaum] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [suinsCfg().coins.USDC.type], arguments: [usdcBalOut] });

        // DeepBook: USDC → SUI — use expected USDC value to set min SUI out
        const expectedSuiFromXaum = suiPrice > 0
          ? BigInt(Math.floor(Number(withSlippage(expectedUsdc)) / 1e6 / suiPrice * 1e9))
          : 0n;
        const minSuiFromXaum = withSlippage(expectedSuiFromXaum);
        const [zeroDEEP2] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
        const dbResult2 = tx.moveCall({
          target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
          typeArguments: [SUI_TYPE, suinsCfg().coins.USDC.type],
          arguments: [
            tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
            usdcFromXaum, zeroDEEP2, tx.pure.u64(minSuiFromXaum), tx.object.clock(),
          ],
        });
        tx.mergeCoins(tx.gas, [dbResult2[0]]);
        tx.transferObjects([dbResult2[1], dbResult2[2], xaumDustCoin], tx.pure.address(walletAddress));
        suiAccumulated += minSuiFromXaum;
      }
    }
  }

  // Step 2: If still short, swap from output token (USDC) → SUI
  // Over-estimate input by slippage% to ensure enough SUI output.
  // (iUSD sourcing lives at the caller layer — Volcarodon PSM
  // burn is pre-signed before this tx so USDC is already on-chain
  // by the time we get here. The iUSD/USDC DeepBook pool is too
  // thin for in-PTB composition at the current trade sizes.)
  if (suiAccumulated < totalSuiNeeded && outputCoinType && outputCoinType !== SUI_TYPE) {
    const shortfall = totalSuiNeeded - suiAccumulated;
    const shortfallWithBuffer = shortfall + (shortfall * SLIPPAGE_BPS / 10000n);
    const shortfallUsd = (Number(shortfallWithBuffer) / 1e9) * suiPrice;
    const minSuiFromBackup = withSlippage(shortfall);
    const isOutUsdc = outputCoinType.includes('::usdc::');

    if (isOutUsdc) {
      const usdcCoins = await listCoinsOfType(transport, walletAddress, outputCoinType);
      if (usdcCoins.length > 0) {
        const usdcCoin = tx.objectRef(usdcCoins[0]);
        if (usdcCoins.length > 1) tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c => tx.objectRef(c)));
        const usdcAmount = BigInt(Math.ceil(shortfallUsd * 1e6));
        const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(usdcAmount)]);
        const [zeroDEEP3] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
        const dbResult3 = tx.moveCall({
          target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
          typeArguments: [SUI_TYPE, suinsCfg().coins.USDC.type],
          arguments: [
            tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
            usdcForSwap, zeroDEEP3, tx.pure.u64(minSuiFromBackup), tx.object.clock(),
          ],
        });
        tx.mergeCoins(tx.gas, [dbResult3[0]]);
        tx.transferObjects([dbResult3[1], dbResult3[2], usdcCoin], tx.pure.address(walletAddress));
      }
    }
  }

  // Step 3: Purchase — split exact price from gas (now includes merged swap SUI)
  if (purchase.type === 'kiosk') {
    const payment = tx.splitCoins(tx.gas, [tx.pure.u64(priceMist.toString())]);
    const [nft, transferRequest] = tx.moveCall({
      target: '0x2::kiosk::purchase',
      typeArguments: [SUINS_REG_TYPE],
      arguments: [tx.object(purchase.kioskId), tx.pure.id(purchase.nftId), payment],
    });
    tx.moveCall({
      target: '0x2::transfer_policy::confirm_request',
      typeArguments: [SUINS_REG_TYPE],
      arguments: [tx.object(SUINS_TRANSFER_POLICY), transferRequest],
    });
    tx.transferObjects([nft], tx.pure.address(walletAddress));
  } else {
    const knownLid = 'listingId' in purchase && purchase.listingId?.startsWith('0x') ? purchase.listingId : null;
    const resolved = await resolveTradeportListing(purchase.nftTokenId);
    if (!resolved && !knownLid) {
      throw new Error('Tradeport listing not found on-chain for this NFT');
    }
    const kind = resolved?.kind ?? 'v1';
    // priceMist above already includes the 3% Tradeport buyer fee
    const payment = tx.splitCoins(tx.gas, [tx.pure.u64(priceMist.toString())]);
    addTradeportBuyCall(tx, kind, resolved?.id ?? knownLid!, purchase.nftTokenId, payment);
    // buy consumes entire coin — destroy zero remainder
    tx.moveCall({ target: '0x2::coin::destroy_zero', typeArguments: [SUI_TYPE], arguments: [payment] });
  }

  return await buildWithTx(tx, transport);
}

// ─── Volcarodon PSM + Tradeport chain ────────────────────────────────
//
// Single-PTB path for wallets holding mostly iUSD. Burns iUSD via the
// Volcarodon PSM (returns Coin<USDC> inside the PTB thanks to the v2
// `burn_for_usdc_coin` variant), merges the resulting USDC into any
// on-chain USDC, swaps enough USDC → SUI via DeepBook, and uses the
// result to buy a Tradeport or kiosk listing. One signature, no
// two-step cascade. Caller must have pre-computed `iusdBurnMist` so
// the reserve capacity + slippage are respected.
const VOLCARODON_PKG = '0xc8c79518a709e8d5a9656f033bea3679c4e064ad59ccb56cb8c106253884a410';
const VOLCARODON_PSM_RESERVE = '0x62fcd184ef68d7267e4cf45f8af5ff7f23511c4741f26674875e691389ca264c';
const VOLCARODON_PSM_RESERVE_INITIAL_SHARED_VERSION = 843442664;

export async function buildIusdBurnAndPurchaseTx(
  rawAddress: string,
  purchase: { type: 'kiosk'; kioskId: string; nftId: string; priceMist: string }
    | { type: 'tradeport'; nftTokenId: string; priceMist: string },
  suiPrice: number,
  iusdBurnMist: bigint,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);

  const USDC_TYPE = suinsCfg().coins.USDC.type;
  const SLIPPAGE_BPS = 200n;
  const withSlippage = (expected: bigint) => expected * (10000n - SLIPPAGE_BPS) / 10000n;
  // Tradeport (both regular and OB variants) charges the buyer a 3% fee on
  // top of the listing price — verified against the on-chain Store (fee_bps
  // = 300) and recent successful buy events. Splitting just `priceMist`
  // aborts with code 4 (EInsufficientPayment). Kiosk listings handle their
  // royalty via TransferPolicy inside the purchase call, so we only add the
  // fee for Tradeport.
  const listingPrice = BigInt(purchase.priceMist);
  const priceMist = purchase.type === 'tradeport'
    ? (listingPrice * 10300n) / 10000n
    : listingPrice;

  // Fetch all the balances we need for routing.
  const [suiCoins, usdcCoins, iusdCoins] = await Promise.all([
    listCoinsOfType(transport, walletAddress, SUI_TYPE),
    listCoinsOfType(transport, walletAddress, USDC_TYPE),
    listCoinsOfType(transport, walletAddress, IUSD_TYPE),
  ]);
  const suiBal = suiCoins.reduce((s, c) => s + c.balance, 0n);
  const gasBuf = 100_000_000n; // 0.1 SUI gas buffer
  const suiAccumulated = suiBal > gasBuf ? suiBal - gasBuf : 0n;

  // Step 1: if the caller asked for a PSM burn, execute it inside this PTB.
  // burn_for_usdc_coin is the composable v2 variant — returns Coin<USDC>
  // directly instead of transferring to sender. The resulting coin goes
  // into the same USDC pool that on-chain USDC was merged into.
  let usdcPool: any = null;
  if (usdcCoins.length > 0) {
    usdcPool = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) {
      tx.mergeCoins(usdcPool, usdcCoins.slice(1).map(c => tx.objectRef(c)));
    }
  }
  if (iusdBurnMist > 0n && iusdCoins.length > 0) {
    const available = iusdCoins.reduce((s, c) => s + c.balance, 0n);
    const burn = iusdBurnMist < available ? iusdBurnMist : available;
    if (burn > 0n) {
      const iusdPrimary = tx.objectRef(iusdCoins[0]);
      if (iusdCoins.length > 1) {
        tx.mergeCoins(iusdPrimary, iusdCoins.slice(1).map(c => tx.objectRef(c)));
      }
      const [iusdForBurn] = tx.splitCoins(iusdPrimary, [tx.pure.u64(burn)]);
      const [usdcFromPsm] = tx.moveCall({
        target: `${VOLCARODON_PKG}::psm::burn_for_usdc_coin`,
        typeArguments: [IUSD_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({
            objectId: VOLCARODON_PSM_RESERVE,
            initialSharedVersion: VOLCARODON_PSM_RESERVE_INITIAL_SHARED_VERSION,
            mutable: true,
          }),
          iusdForBurn,
          tx.pure.u64(1), // min_s_out = 1, we set tight bounds via iusdBurnMist
        ],
      });
      if (usdcPool) {
        tx.mergeCoins(usdcPool, [usdcFromPsm]);
      } else {
        usdcPool = usdcFromPsm;
      }
      // Return any iUSD remainder (we may have more iUSD than we burned).
      tx.transferObjects([iusdPrimary], tx.pure.address(walletAddress));
    }
  }

  // Step 2: swap USDC → SUI via DeepBook for the SUI shortfall.
  if (suiAccumulated < priceMist) {
    if (!usdcPool) {
      throw new Error('Insufficient balance: need USDC (either on-chain or via iUSD burn) to cover SUI shortfall');
    }
    const shortfall = priceMist - suiAccumulated;
    const shortfallWithBuffer = shortfall + (shortfall * SLIPPAGE_BPS / 10000n);
    const shortfallUsd = (Number(shortfallWithBuffer) / 1e9) * suiPrice;
    const usdcAmount = BigInt(Math.ceil(shortfallUsd * 1e6));
    const minSuiFromBackup = withSlippage(shortfall);

    const [usdcForSwap] = tx.splitCoins(usdcPool, [tx.pure.u64(usdcAmount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [suiOut, usdcChange, deepChange] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        usdcForSwap, zeroDEEP, tx.pure.u64(minSuiFromBackup), tx.object.clock(),
      ],
    });
    tx.mergeCoins(tx.gas, [suiOut]);
    tx.transferObjects([usdcChange, deepChange, usdcPool], tx.pure.address(walletAddress));
  } else if (usdcPool) {
    // Already have enough SUI — just return the USDC pool untouched.
    tx.transferObjects([usdcPool], tx.pure.address(walletAddress));
  }

  // Step 3: split listing price from gas and execute the purchase.
  if (purchase.type === 'kiosk') {
    const payment = tx.splitCoins(tx.gas, [tx.pure.u64(priceMist.toString())]);
    const [nft, transferRequest] = tx.moveCall({
      target: '0x2::kiosk::purchase',
      typeArguments: [SUINS_REG_TYPE],
      arguments: [tx.object(purchase.kioskId), tx.pure.id(purchase.nftId), payment],
    });
    tx.moveCall({
      target: '0x2::transfer_policy::confirm_request',
      typeArguments: [SUINS_REG_TYPE],
      arguments: [tx.object(SUINS_TRANSFER_POLICY), transferRequest],
    });
    tx.transferObjects([nft], tx.pure.address(walletAddress));
  } else {
    const resolved = await resolveTradeportListing(purchase.nftTokenId);
    if (!resolved) {
      throw new Error('Tradeport listing not found on-chain for this NFT');
    }
    const payment = tx.splitCoins(tx.gas, [tx.pure.u64(priceMist.toString())]);
    addTradeportBuyCall(tx, resolved.kind, resolved.id, purchase.nftTokenId, payment);
    tx.moveCall({ target: '0x2::coin::destroy_zero', typeArguments: [SUI_TYPE], arguments: [payment] });
  }

  return await buildWithTx(tx, transport);
}

// ─── Cold-start SUI → iUSD via DeepBook + Volcarodon PSM ────────────
//
// Single-PTB path for a user who holds SUI but zero USDC and zero
// iUSD on Sui. Swaps SUI → USDC via the DeepBook SUI/USDC pool (the
// only liquid stable pool on Sui right now), then mints USDC → iUSD
// via Volcarodon PSM at 1:1 minus 50 bps. Both legs execute in one
// signature, so the user never has to manage intermediate USDC.
//
// Crucially: `mint_from_usdc` is an `entry` function (not a
// composable returns-Coin variant), so its output can't be chained
// further in the same PTB. That's fine for this flow — mint is the
// terminal step and the iUSD auto-transfers to the sender.
//
// Every successful call grows the Volcarodon reserve's `s_balance`
// by the full USDC amount (not just the fee), so this path also
// acts as permissionless self-funding for the reserve. A user
// cold-starting from SUI with no bridging simultaneously unlocks
// more PSM burn capacity for future trades.
//
// Slippage budget:
//   - DeepBook SUI/USDC: 2% min floor on USDC output
//   - PSM mint: 10 bps on top of the contract's own 50 bps fee
//                (gives a tiny rounding-tolerance buffer)
export async function buildSuiToIusdTx(opts: {
  sender: string;
  suiAmountMist: bigint;
  suiPriceUsd: number;
}): Promise<Uint8Array & { tx?: InstanceType<typeof Transaction> }> {
  if (opts.suiAmountMist <= 0n) throw new Error('buildSuiToIusdTx: amount must be > 0');
  if (!opts.suiPriceUsd || opts.suiPriceUsd <= 0) throw new Error('buildSuiToIusdTx: invalid SUI price');

  const walletAddress = normalizeSuiAddress(opts.sender);
  const transport = gqlClient;

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Step 1 — split the requested SUI amount off the gas coin. gas
  // keeps whatever's left over to pay for the tx itself.
  const [suiForSwap] = tx.splitCoins(tx.gas, [tx.pure.u64(opts.suiAmountMist)]);

  // Step 2 — DeepBook SUI/USDC swap. swap_exact_base_for_quote
  // returns (base_change=SUI, quote_out=USDC, deep_change=DEEP) —
  // base_change is whatever SUI the pool couldn't consume and
  // deep_change is unused DEEP gas (we passed zero so it'll be zero).
  //
  // DeepBook SUI/USDC constraints (verified on-chain 2026-04-14):
  //   lot_size : 0.1 SUI  (100_000_000 mist)
  //   min_size : 1.0 SUI  (1_000_000_000 mist)
  //   asks len : 1127 / bids len : 1218 — deeply liquid
  //
  // Slippage floor is intentionally min_quote_out = 1 mist (accept
  // any positive output). Reasons:
  //   1. The caller's suiPriceUsd is an oracle hint, not a book
  //      midpoint. Applying a 2% floor against a stale hint can
  //      abort with DeepBook error 12 even when the pool would
  //      happily serve a slightly-wider spread. We saw exactly
  //      that in the pre-deploy dry-run.
  //   2. The downstream PSM mint enforces its own min_iusd_out,
  //      so slippage protection isn't actually missing — it's
  //      just moved to the terminal op where the numbers we're
  //      comparing are on the same scale.
  //   3. Cold-start UX prioritizes "works on the first try" over
  //      "catches exotic MEV sandwich attacks" — a user running
  //      this path is converting ~$1-50 of SUI, not ripping whales.
  const USDC_TYPE = suinsCfg().coins.USDC.type;

  const [zeroDeep] = tx.moveCall({
    target: '0x2::coin::zero',
    typeArguments: [DB_DEEP_TYPE],
  });
  const [suiChange, usdcOut, deepChange] = tx.moveCall({
    target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
    typeArguments: [SUI_TYPE, USDC_TYPE],
    arguments: [
      tx.sharedObjectRef({
        objectId: DB_SUI_USDC_POOL,
        initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION,
        mutable: true,
      }),
      suiForSwap,
      zeroDeep,
      tx.pure.u64(1),
      tx.object.clock(),
    ],
  });

  // Step 3 — return any SUI change + DEEP dust to the sender.
  tx.transferObjects([suiChange, deepChange], tx.pure.address(walletAddress));

  // Step 4 — Volcarodon PSM mint_from_usdc. Consumes the usdcOut
  // by value, grows reserve.s_balance by the full USDC amount, and
  // auto-transfers freshly-minted iUSD to the sender. No further
  // PTB commands needed after this — it's the terminal op.
  //
  // We use the v1 mint_from_usdc (entry, self-transferring) because
  // v2 does not ship a composable mint_from_usdc_coin variant; only
  // burn was upgraded to return Coin<S>.
  //
  // Slippage floor uses the contract's convert_s_to_t math minus
  // 10 bps to tolerate any u64 rounding on tiny amounts.
  const PSM_PKG = '0xe0e0113e44c38ef5cfbbac826cfff0cf0438109b0358b0039aca8d183065f5af';
  const PSM_RESERVE = '0x62fcd184ef68d7267e4cf45f8af5ff7f23511c4741f26674875e691389ca264c';
  const PSM_RESERVE_INITIAL_SHARED_VERSION = 843442664;
  const IUSD_TYPE = '0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9::iusd::IUSD';

  // PSM mint slippage floor is 1 mist — accept whatever iUSD the
  // contract produces from the actual post-swap USDC balance. The
  // Move function enforces `s_out >= min_s_out` against its own
  // convert_t_to_s math, so even with a 1-mist floor the output
  // is always 1:1 minus the contract's fee_bps. Reusing a
  // pre-computed floor here would be double-accounting: the DeepBook
  // swap's real USDC output is unknown at PTB build time, so any
  // derived iUSD floor would be an oracle-based guess against an
  // already-unknown quantity.
  tx.moveCall({
    target: `${PSM_PKG}::psm::mint_from_usdc`,
    typeArguments: [IUSD_TYPE, USDC_TYPE],
    arguments: [
      tx.sharedObjectRef({
        objectId: PSM_RESERVE,
        initialSharedVersion: PSM_RESERVE_INITIAL_SHARED_VERSION,
        mutable: true,
      }),
      usdcOut,
      tx.pure.u64(1),
    ],
  });

  const bytes = await buildWithTx(tx, transport);
  const out = bytes as Uint8Array & { tx?: InstanceType<typeof Transaction> };
  out.tx = tx;
  return out;
}

// ─── Post-trade configure — privacy-preserving records for a newly acquired name ─────
//
// After a Tradeport buy lands, the purchased SuinsRegistration NFT sits in
// the buyer's wallet but its `target_address` still points wherever the
// seller last set it. Anyone resolving the name via SuiNS would hit the
// seller's wallet, not the buyer's — a live footgun.
//
// Tradeport v2's `listings::buy` is non-entry but `return: []` — the NFT
// is transferred internally inside the Move call, so the PTB that runs the
// buy never gets an NFT handle to chain setTargetAddress onto. This is a
// structural constraint, not a bug. Fix: a second transaction after the
// trade, which reads the new NFT's object id from the trade tx's object
// changes, then configures it.
//
// Privacy model — the SUIAMI Roster already provides a private-by-default
// scheme: on-chain stores (name, Sui address, walrus_blob_id, seal_nonce)
// and the cross-chain addresses (BTC / ETH / SOL) live encrypted in a
// Walrus blob keyed by the user's Seal session. We reuse the buyer's
// existing walrus_blob_id so no additional data is uploaded — the new
// entry just references the same encrypted payload. This keeps:
//
//   - Cross-chain addresses: encrypted, decryptable only by the owner
//   - Roster → Sui address link: public (same as SuiNS NameRecord which
//     was going to be set anyway; no additional leakage)
//   - Default primary: unchanged — setDefault is deliberately skipped so
//     the buyer's existing primary (superteam, brando, etc.) stays put
//
// If the buyer has no prior roster entry at all (first name ever), the
// caller may pass `walrusBlobId = ''` and `sealNonce = []`; the roster
// entry is still written and remains operable, just without Walrus
// cross-chain resolution until the buyer runs the rumble/SUIAMI flow.
export async function buildPostTradeConfigureTx(opts: {
  sender: string;
  nftId: string;            // newly acquired SuinsRegistration object id
  domain: string;           // 'great.sui' or 'great' (either accepted)
  walrusBlobId?: string;    // reuse existing encrypted squid blob if available
  sealNonce?: number[];     // matching nonce for the blob
  writeRoster?: boolean;    // default true; set false to skip roster entry
  /** DWalletCap object IDs owned by the buyer. Flips the roster
   *  `verified` flag to true when non-empty. */
  dwalletCaps?: string[];
}): Promise<Uint8Array & { tx?: InstanceType<typeof Transaction> }> {
  const walletAddress = normalizeSuiAddress(opts.sender);
  const bareName = opts.domain.replace(/\.sui$/i, '').toLowerCase();

  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Step 1 — point the name at the buyer. This is the essential call:
  // without it, any wallet resolving `${bareName}.sui` still hits the
  // seller's address even though ownership of the NFT moved.
  const suinsTx = new SuinsTransaction(suinsClient, tx);
  suinsTx.setTargetAddress({ nft: tx.object(opts.nftId), address: walletAddress });

  // Step 2 — SUIAMI Roster entry. Privacy-preserving: on-chain payload
  // is just (name, sui_addr, walrus_blob_id, seal_nonce). The cross-chain
  // squid addresses themselves live in the referenced Walrus blob,
  // encrypted with Seal; only the owner's decrypt capability can open it.
  //
  // We deliberately don't touch the debounce in `maybeAppendRoster` here —
  // that helper key is `ski:roster:${addr}` which collapses all of a
  // user's names into a single debounce slot. We want this specific name
  // to be written unconditionally even if the user already has a roster
  // entry for their primary, so we inline the call.
  const shouldWriteRoster = opts.writeRoster !== false && isMainnet();
  if (shouldWriteRoster) {
    const nameHash = Array.from(keccak_256(new TextEncoder().encode(bareName)));
    const caps = (opts.dwalletCaps ?? []).filter(c => typeof c === 'string' && c.startsWith('0x'));
    tx.moveCall({
      package: ROSTER_PKG,
      module: 'roster',
      function: 'set_identity',
      arguments: [
        tx.object(ROSTER_OBJ),
        tx.pure.string(bareName),
        tx.pure.vector('u8', nameHash),
        // chains: only 'sui' → buyer address goes plaintext on-chain.
        // BTC / ETH / SOL are in the Walrus blob, not here.
        tx.pure.vector('string', ['sui']),
        tx.pure.vector('string', [walletAddress]),
        tx.pure.vector('address', caps),
        tx.pure.string(opts.walrusBlobId ?? ''),
        tx.pure.vector('u8', opts.sealNonce ?? []),
        tx.object('0x6'),
      ],
    });
  }

  // Deliberately NOT calling `suinsTx.setDefault(domain)` — the buyer
  // may already have a primary they want to keep (e.g. superteam.sui).
  // Making great.sui the new default is an explicit, separate action.

  appendWaapDeterministicEcdsaJitter(tx, walletAddress);
  const bytes = await buildWithTx(tx, transport);
  const out = bytes as Uint8Array & { tx?: InstanceType<typeof Transaction> };
  out.tx = tx;
  return out;
}

/** Read the buyer's existing SUIAMI Roster entry (by Sui address) and
 *  return the walrus_blob_id + seal_nonce so a new entry for a freshly
 *  acquired name can reference the same encrypted squid payload.
 *  Returns null if no prior entry exists. */
export async function fetchExistingSquidConfig(
  address: string,
): Promise<{ walrusBlobId: string; sealNonce: number[] } | null> {
  try {
    const record = await readRosterByAddress(address);
    if (!record) return null;
    return {
      walrusBlobId: record.walrus_blob_id || '',
      sealNonce: record.seal_nonce || [],
    };
  } catch {
    return null;
  }
}

// ─── Claydol — SUIAMI multi-name roster writer (#156) ───────────────
//
// `buildFullSuiamiWriteTx` writes one or more SUIAMI Roster entries in a
// single PTB, with optional `setTargetAddress` for names the caller wants
// to repoint at the sender simultaneously. Purpose-built for the upgrade
// flow that seeds `superteam.sui` with an encrypted Walrus blob AND
// retroactively configures `great.sui` (or any owned name) to reference
// that same blob in one atomic signature.
//
// Why this exists separately from `maybeAppendRoster`:
//
//   - `maybeAppendRoster` debounces on `ski:roster:${addr}` (address-only
//     cache key) — calling it N times for N names in the same tx returns
//     true once and short-circuits the rest. That helper is correct for
//     "write the roster entry for whichever name the user is currently
//     acting as" during normal flows; it is wrong for "write entries for
//     N names in one atomic tx." We inline here instead.
//   - This helper always writes. It's the caller's job to decide when.
//
// Privacy model is identical to `buildPostTradeConfigureTx`:
//
//   - Only (name, sui_address) is public on-chain.
//   - dwallet_caps is empty — IKA squid caps are not linked on-chain.
//   - walrus_blob_id references an AES-256-GCM encrypted payload; the
//     12-byte AES IV lives in `seal_nonce` on-chain (field name kept for
//     contract compatibility). Decryption requires the raw AES key,
//     which the caller is responsible for persisting locally — only
//     the owner should ever have it.
//   - setDefault is deliberately NOT called; the existing primary stays.
export async function buildFullSuiamiWriteTx(opts: {
  sender: string;
  entries: Array<{ domain: string; nftId?: string }>;
  walrusBlobId: string;
  sealNonce: number[];
  /** DWalletCap object IDs owned by the sender. Non-empty flips the
   *  roster's `verified` flag to true on-chain, which is what every
   *  verified-tier gate (Chronicom, decrypt-as-a-service, agent
   *  provisioning) reads from. Passed as `vector<address>` — Move
   *  treats object IDs as addresses. */
  dwalletCaps?: string[];
  /** If true and `nftId` is provided on an entry, chains a
   *  `setTargetAddress` call to repoint that name at the sender. */
  setTargetForNfts?: boolean;
}): Promise<Uint8Array & { tx?: InstanceType<typeof Transaction> }> {
  if (!isMainnet()) throw new Error('buildFullSuiamiWriteTx: mainnet only');
  if (!opts.entries.length) throw new Error('buildFullSuiamiWriteTx: no entries');

  const walletAddress = normalizeSuiAddress(opts.sender);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  const tx = new Transaction();
  tx.setSender(walletAddress);
  const suinsTx = new SuinsTransaction(suinsClient, tx);

  const caps = (opts.dwalletCaps ?? []).filter(c => typeof c === 'string' && c.startsWith('0x'));

  for (const entry of opts.entries) {
    const bareName = entry.domain.replace(/\.sui$/i, '').toLowerCase();
    if (!bareName) continue;

    // Optional setTargetAddress — skipped unless caller supplies an NFT
    // id and flips the flag. For a fresh upgrade on a long-standing
    // primary the target is probably already correct; flipping it for
    // `great.sui` is the actual reason this lives here.
    if (opts.setTargetForNfts && entry.nftId) {
      suinsTx.setTargetAddress({ nft: tx.object(entry.nftId), address: walletAddress });
    }

    const nameHash = Array.from(keccak_256(new TextEncoder().encode(bareName)));
    tx.moveCall({
      package: ROSTER_PKG,
      module: 'roster',
      function: 'set_identity',
      arguments: [
        tx.object(ROSTER_OBJ),
        tx.pure.string(bareName),
        tx.pure.vector('u8', nameHash),
        tx.pure.vector('string', ['sui']),
        tx.pure.vector('string', [walletAddress]),
        tx.pure.vector('address', caps),
        tx.pure.string(opts.walrusBlobId),
        tx.pure.vector('u8', opts.sealNonce),
        tx.object('0x6'),
      ],
    });
  }

  // Piggyback CF enrichment on the bulk write (buildWithTx's
  // maybeAppendRoster won't fire here because we already called
  // set_identity directly above, so the debounce skips it).
  try {
    const { maybeAttachCfHistoryToTx } = await import('./client/cf-history.js');
    await maybeAttachCfHistoryToTx(tx, walletAddress);
  } catch {}

  const bytes = await buildWithTx(tx, transport);
  const out = bytes as Uint8Array & { tx?: InstanceType<typeof Transaction> };
  out.tx = tx;
  return out;
}

// ─── Shade — privacy-preserving grace-period escrow ──────────────────
//
// Uses a commitment-reveal pattern + Seal encryption so that on-chain
// observers cannot see which domain is being targeted or when execution
// will occur. Only the order owner can decrypt the sealed payload.
//
// On-chain, a ShadeOrder stores:
//   - owner, deposit (Balance<SUI>), commitment (keccak256 hash), sealed_payload
// Hidden until execution: domain, execute_after_ms, target_address, salt

/** Shade package on mainnet (published by plankton.sui). */
const SHADE_PACKAGE = '0xb9227899ff439591c6d51a37bca2a9bde03cea3e28f12866c0d207034d1c9203';

/** Shade v5 — coin-generic StableShadeOrder<T>. Used with iUSD for stable shades. */
const SHADE_V5_PACKAGE = '0x9978db0aa0283b4f9fee41a0b98bff91cfed548693766e2036317f9ee77e3837';


export interface ShadeOrderInfo {
  objectId: string;
  domain: string;
  owner: string;
  depositMist: bigint;
  executeAfterMs: number;
  targetAddress: string;
  salt: string; // hex-encoded
}

// ─── Commitment helpers ──────────────────────────────────────────────

/** Generate a random 32-byte salt as hex string. */
function generateSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}



/** BCS-encode a u64 as 8 little-endian bytes (matches Move's bcs::to_bytes). */
function bcsU64(value: number | bigint): Uint8Array {
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  view.setBigUint64(0, BigInt(value), true); // little-endian
  return new Uint8Array(buf);
}

/** BCS-encode a Sui address as 32 bytes (matches Move's bcs::to_bytes for address). */
function bcsAddress(addr: string): Uint8Array {
  return fromHex(normalizeSuiAddress(addr));
}

/**
 * Build the commitment preimage matching the Move contract:
 *   keccak256(domain_bytes || bcs(execute_after_ms) || bcs(target_address) || salt_bytes)
 */
async function buildCommitment(
  domain: string,
  executeAfterMs: number,
  targetAddress: string,
  saltHex: string,
): Promise<Uint8Array> {
  const domainBytes = new TextEncoder().encode(domain);
  const msBytes = bcsU64(executeAfterMs);
  const addrBytes = bcsAddress(targetAddress);
  const saltBytes = fromHex(saltHex);

  // Concatenate: domain || execute_after_ms || target_address || salt
  const preimage = new Uint8Array(domainBytes.length + msBytes.length + addrBytes.length + saltBytes.length);
  let offset = 0;
  preimage.set(domainBytes, offset); offset += domainBytes.length;
  preimage.set(msBytes, offset); offset += msBytes.length;
  preimage.set(addrBytes, offset); offset += addrBytes.length;
  preimage.set(saltBytes, offset);

  // keccak256 — use SubtleCrypto SHA-256 as a standin until we wire keccak.
  // The Move contract uses sui::hash::keccak256, so we need to match.
  // We import keccak from @noble/hashes which @mysten/sui bundles.
  const { keccak_256 } = await import('@noble/hashes/sha3.js');
  return keccak_256(preimage);
}

// ─── Seal encrypt/decrypt — REMOVED ──────────────────────────────────
// Seal encryption was dropped: on-chain seal_approve uses uid_to_bytes(order.id)
// as namespace but encryption used the commitment hash → mismatch → decrypt
// always fails. Domain info lives in localStorage only.

// ─── PTB builders ────────────────────────────────────────────────────

/**
 * Build a PTB to create a new Shade order.
 *
 * 1. Calculates deposit: basePriceUsd / suiPrice * 1.20 * 1e9 MIST (20% buffer)
 * 2. Builds commitment hash from (domain, graceEndMs, targetAddress, salt)
 * 3. Encrypts payload via Seal
 * 4. Calls shade::create(coin, commitment, sealed_payload)
 *
 * Returns { txBytes, orderInfo } — txBytes for signing, orderInfo for localStorage.
 */
export async function buildCreateShadeOrderTx(
  rawAddress: string,
  domain: string,
  graceEndMs: number,
  suiPrice: number,
): Promise<{ txBytes: Uint8Array; orderInfo: Omit<ShadeOrderInfo, 'objectId'> }> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  // Calculate deposit: NS-discounted price / SUI price * 1.10 buffer
  // Executor does SUI→USDC→NS two-hop swap via DeepBook for 25% NS discount.
  // Buffer covers two-hop slippage + gas.
  const [rawPrice, discountMap] = await Promise.all([
    suinsClient.calculatePrice({ name: `${domain}.sui`, years: 1 }),
    suinsClient.getCoinTypeDiscount(),
  ]);
  const nsKey = suinsCfg().coins.NS.type.replace(/^0x/, '');
  const discountPct = discountMap.get(nsKey) ?? 0;
  const discountedUsd = (rawPrice * (1 - discountPct / 100)) / 1e6;
  const depositMist = BigInt(Math.ceil(discountedUsd / suiPrice * 1.10 * 1e9));

  // Generate salt and build commitment
  const salt = generateSalt();
  const commitment = await buildCommitment(domain, graceEndMs, walletAddress, salt);

  // Seal encryption removed — domain info lives in localStorage only.
  // On-chain sealed_payload is empty (Seal's seal_approve namespace mismatch
  // made decrypt impossible anyway).
  const sealedPayload = new Uint8Array(0);

  // Build PTB
  const tx = new Transaction();
  tx.setSender(walletAddress);
  const [depositCoin] = tx.splitCoins(tx.gas, [tx.pure.u64(depositMist)]);
  tx.moveCall({
    target: `${SHADE_PACKAGE}::shade::create`,
    arguments: [
      depositCoin,
      tx.pure.vector('u8', Array.from(commitment)),
      tx.pure.vector('u8', Array.from(sealedPayload)),
    ],
  });

  const txBytes = await buildWithTx(tx, transport);

  const orderInfo: Omit<ShadeOrderInfo, 'objectId'> = {
    domain,
    owner: walletAddress,
    depositMist,
    executeAfterMs: graceEndMs,
    targetAddress: walletAddress,
    salt,
  };

  return { txBytes, orderInfo };
}

/**
 * Build a user-signed PTB to create a StableShadeOrder<T> for any
 * supported stable coin type. Default T = IUSD.
 *
 * The underlying Move function `shade::create_stable<T>(coin, commitment,
 * sealed_payload)` is already generic — Aqua Tail (move under #140) just
 * surfaces that flexibility to the client so users can fund shade orders
 * from USDC/USDT directly without first swapping to iUSD.
 *
 * Deposit sizing: discounted NS price in USD scaled to the stable's
 * decimals + 10% slippage buffer. Both iUSD (9 decimals) and USDC
 * (6 decimals on Sui) are handled via the `decimals` per-type constant.
 */
type StableShadeCoinType = typeof IUSD_TYPE | string;

interface StableCoinSpec {
  type: string;
  decimals: number;
  label: string;
}

function getStableCoinSpec(coinType?: StableShadeCoinType): StableCoinSpec {
  const type = coinType ?? IUSD_TYPE;
  if (type === IUSD_TYPE) return { type: IUSD_TYPE, decimals: 9, label: 'iUSD' };
  const usdcType = suinsCfg().coins.USDC.type;
  if (type === usdcType) return { type: usdcType, decimals: 6, label: 'USDC' };
  // Default fallback — treat unknown stables as 9-decimal iUSD-style.
  return { type, decimals: 9, label: type.split('::').pop() ?? 'STABLE' };
}

export async function buildCreateStableShadeOrderTx(
  rawAddress: string,
  domain: string,
  graceEndMs: number,
  coinType?: StableShadeCoinType,
): Promise<{ txBytes: Uint8Array; orderInfo: Omit<ShadeOrderInfo, 'objectId'> & { coinType: string } }> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });
  const stable = getStableCoinSpec(coinType);

  // Calculate deposit in USD (NS-discounted) with 10% slippage buffer.
  const [rawPrice, discountMap] = await Promise.all([
    suinsClient.calculatePrice({ name: `${domain}.sui`, years: 1 }),
    suinsClient.getCoinTypeDiscount(),
  ]);
  const nsKey = suinsCfg().coins.NS.type.replace(/^0x/, '');
  const discountPct = discountMap.get(nsKey) ?? 0;
  const discountedUsd = (rawPrice * (1 - discountPct / 100)) / 1e6;
  // Deposit amount in the stable's own mist/µ-units.
  const unit = BigInt(10 ** stable.decimals);
  const depositMist = BigInt(Math.ceil(discountedUsd * 1.10 * Number(unit)));

  // List caller's coins of this stable type — must have enough to cover.
  const coins = (await listCoinsOfType(transport, walletAddress, stable.type))
    .filter(c => c.balance > 0n)
    .sort((a, b) => (a.balance > b.balance ? -1 : 1));
  const total = coins.reduce((s, c) => s + c.balance, 0n);
  if (total < depositMist) {
    const have = (Number(total) / Number(unit)).toFixed(2);
    const need = (Number(depositMist) / Number(unit)).toFixed(2);
    throw new Error(`Insufficient ${stable.label}: need ${need}, have ${have}`);
  }

  // Salt + commitment — identical keccak256 preimage to legacy create path.
  const salt = generateSalt();
  const commitment = await buildCommitment(domain, graceEndMs, walletAddress, salt);

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Merge all of the user's coins of this type into the first, then split
  // the deposit amount off. Same pattern the iUSD-only path used; now
  // parameterized over the type argument for `shade::create_stable<T>`.
  const primary = tx.objectRef({
    objectId: coins[0].objectId,
    version: coins[0].version,
    digest: coins[0].digest,
  });
  if (coins.length > 1) {
    tx.mergeCoins(
      primary,
      coins.slice(1).map(c => tx.objectRef({ objectId: c.objectId, version: c.version, digest: c.digest })),
    );
  }
  const [depositCoin] = tx.splitCoins(primary, [tx.pure.u64(depositMist)]);
  tx.moveCall({
    target: `${SHADE_V5_PACKAGE}::shade::create_stable`,
    typeArguments: [stable.type],
    arguments: [
      depositCoin,
      tx.pure.vector('u8', Array.from(commitment)),
      tx.pure.vector('u8', []),
    ],
  });
  // Return leftover stable coin to the caller.
  tx.transferObjects([primary], tx.pure.address(walletAddress));

  const txBytes = await buildWithTx(tx, transport);

  const orderInfo = {
    domain,
    owner: walletAddress,
    depositMist,
    executeAfterMs: graceEndMs,
    targetAddress: walletAddress,
    salt,
    coinType: stable.type,
  };

  return { txBytes, orderInfo };
}

/**
 * Build a user-signed PTB to create a StableShadeOrder<IUSD>, funded from
 * native SUI. Swaps SUI → iUSD inside the same PTB before depositing,
 * so users who hold only SUI can open a stable shade order without first
 * swapping manually.
 *
 * Routing strategy:
 *   1. Try Aftermath aggregator with `getCompleteTradeRouteGivenAmountOut`
 *      (exact iUSD output → computed SUI input). Composes the trade via
 *      `addTransactionForCompleteTradeRoute`.
 *   2. On failure, fall back to a direct two-hop DeepBook path:
 *      SUI → USDC (SUI/USDC pool) then USDC → iUSD (iUSD/USDC pool).
 *      Over-specifies the SUI input relative to a caller-supplied
 *      `suiPriceUsd` with a 15% slippage buffer.
 *
 * After the swap, any pre-existing iUSD from the user's wallet is merged
 * with the swapped iUSD, exactly `targetStableMist` is split off as the
 * deposit coin for `shade::create_stable<IUSD>`, and any leftover iUSD is
 * returned to the caller. Leftover SUI change is refunded to the gas coin.
 *
 * @param rawAddress         User wallet address (sender)
 * @param domain             Bare domain name (no `.sui`) for the order
 * @param graceEndMs         SuiNS grace-period expiry timestamp (ms)
 * @param targetStableMist   Exact iUSD deposit amount (9 decimals mist)
 * @param suiPriceUsd        Optional SUI/USD price used to size the
 *                           DeepBook fallback. Ignored when Aftermath
 *                           routing succeeds. Default: $2.00.
 */
export async function buildCreateStableShadeOrderFromSuiTx(
  rawAddress: string,
  domain: string,
  graceEndMs: number,
  targetStableMist: bigint,
  suiPriceUsd: number = 2.0,
): Promise<{ txBytes: Uint8Array; orderInfo: Omit<ShadeOrderInfo, 'objectId'> & { coinType: string } }> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const USDC_TYPE = suinsCfg().coins.USDC.type;

  if (targetStableMist <= 0n) {
    throw new Error('targetStableMist must be > 0');
  }

  // Pre-existing iUSD the user may already hold — merged into the swap output
  // so we don't waste dust from prior balances.
  const existingIusdCoins = (await listCoinsOfType(transport, walletAddress, IUSD_TYPE))
    .filter(c => c.balance > 0n);
  const existingIusdTotal = existingIusdCoins.reduce((s, c) => s + c.balance, 0n);

  // How much iUSD still needs to come from the SUI swap to reach target.
  const iusdGapMist = existingIusdTotal >= targetStableMist
    ? 0n
    : targetStableMist - existingIusdTotal;

  // Salt + commitment — identical keccak256 preimage to stable create path.
  const salt = generateSalt();
  const commitment = await buildCommitment(domain, graceEndMs, walletAddress, salt);

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Compose the SUI → iUSD swap. Produces an `iusdFromSwap` move-call result
  // referencing a `Coin<IUSD>` we can merge with pre-existing iUSD below.
  // If the user already has enough iUSD (iusdGapMist === 0n) we skip the swap.
  let iusdFromSwap: any = null;

  if (iusdGapMist > 0n) {
    // ── Aftermath aggregator path (preferred) ──
    let aftermathComposed = false;
    try {
      const { Aftermath } = await import('aftermath-ts-sdk');
      const af = new Aftermath('MAINNET');
      await af.init();
      const router = af.Router();

      const route = await router.getCompleteTradeRouteGivenAmountOut({
        coinInType: SUI_TYPE,
        coinOutType: IUSD_TYPE,
        // 2% slippage buffer baked into the requested amountOut so the
        // resulting swap overshoots the gap slightly.
        coinOutAmount: (iusdGapMist * 102n) / 100n,
        slippage: 0.02,
      });

      if (route && route.coinIn?.amount && BigInt(route.coinIn.amount) > 0n) {
        // Split the required SUI from gas for the aggregator input.
        const suiInMist = BigInt(route.coinIn.amount);
        // Extra 2% on the input side to absorb price movement between
        // route fetch and execution.
        const suiInBuffered = (suiInMist * 102n) / 100n;
        const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(suiInBuffered)]);
        const { coinOutId } = await router.addTransactionForCompleteTradeRoute({
          tx,
          walletAddress,
          completeRoute: route,
          slippage: 0.02,
          coinInId: suiPayment,
        });
        if (coinOutId) {
          iusdFromSwap = coinOutId;
          aftermathComposed = true;
        }
      }
    } catch {
      // Aftermath failed — fall through to DeepBook
    }

    // ── DeepBook fallback: SUI → USDC → iUSD ──
    if (!aftermathComposed) {
      // Size SUI input from suiPriceUsd with a 15% buffer.
      // iusdGapMist is 9-decimal iUSD mist; 1 iUSD ≈ $1.
      const gapUsd = Number(iusdGapMist) / 1e9;
      const suiNeededFloat = (gapUsd * 1.15) / suiPriceUsd;
      const suiNeededMist = BigInt(Math.ceil(suiNeededFloat * 1e9));
      if (suiNeededMist <= 0n) {
        throw new Error('Computed SUI input is zero — check suiPriceUsd and targetStableMist');
      }
      const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(suiNeededMist)]);

      // Hop 1: SUI → USDC via DeepBook SUI/USDC pool
      const [zeroDeepSui] = tx.moveCall({
        target: '0x2::coin::zero',
        typeArguments: [DB_DEEP_TYPE],
      });
      const [suiChange, usdcFromSui, deepChangeSui] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
        typeArguments: [SUI_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({
            objectId: DB_SUI_USDC_POOL,
            initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION,
            mutable: true,
          }),
          suiPayment,
          zeroDeepSui,
          tx.pure.u64(1), // min out — DeepBook reverts on 0, so 1
          tx.object.clock(),
        ],
      });

      // Hop 2: USDC → iUSD via DeepBook iUSD/USDC pool
      // iUSD is the *base* side of this pool; USDC is the quote. To go
      // quote → base we use swap_exact_quote_for_base.
      const [zeroDeepIusd] = tx.moveCall({
        target: '0x2::coin::zero',
        typeArguments: [DB_DEEP_TYPE],
      });
      const [iusdOut, usdcChange, deepChangeIusd] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
        typeArguments: [IUSD_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({
            objectId: DB_IUSD_USDC_POOL,
            initialSharedVersion: DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION,
            mutable: true,
          }),
          usdcFromSui,
          zeroDeepIusd,
          tx.pure.u64(1), // min out
          tx.object.clock(),
        ],
      });

      iusdFromSwap = iusdOut;

      // Return DeepBook dust & change to the user. SUI change is merged
      // back into gas. USDC change goes to the wallet as a coin object.
      tx.mergeCoins(tx.gas, [suiChange]);
      tx.transferObjects(
        [usdcChange, deepChangeSui, deepChangeIusd],
        tx.pure.address(walletAddress),
      );
    }
  }

  // Merge any pre-existing iUSD into the swapped iUSD (or use them
  // directly when the swap was skipped entirely).
  let mergedIusd: any;
  if (iusdFromSwap) {
    mergedIusd = iusdFromSwap;
    if (existingIusdCoins.length > 0) {
      tx.mergeCoins(
        mergedIusd,
        existingIusdCoins.map(c => tx.objectRef({
          objectId: c.objectId, version: c.version, digest: c.digest,
        })),
      );
    }
  } else {
    // Swap skipped — user already held enough iUSD. Mirror the behaviour
    // of buildCreateStableShadeOrderTx and merge the existing coins.
    if (existingIusdCoins.length === 0) {
      throw new Error('No iUSD to fund deposit and SUI swap was not composed');
    }
    const primary = tx.objectRef({
      objectId: existingIusdCoins[0].objectId,
      version: existingIusdCoins[0].version,
      digest: existingIusdCoins[0].digest,
    });
    if (existingIusdCoins.length > 1) {
      tx.mergeCoins(
        primary,
        existingIusdCoins.slice(1).map(c => tx.objectRef({
          objectId: c.objectId, version: c.version, digest: c.digest,
        })),
      );
    }
    mergedIusd = primary;
  }

  // Split the exact deposit amount and hand it to shade::create_stable.
  const [depositCoin] = tx.splitCoins(mergedIusd, [tx.pure.u64(targetStableMist)]);
  tx.moveCall({
    target: `${SHADE_V5_PACKAGE}::shade::create_stable`,
    typeArguments: [IUSD_TYPE],
    arguments: [
      depositCoin,
      tx.pure.vector('u8', Array.from(commitment)),
      tx.pure.vector('u8', []),
    ],
  });

  // Any leftover iUSD (swap overshoot + pre-existing) → back to caller.
  tx.transferObjects([mergedIusd], tx.pure.address(walletAddress));

  const txBytes = await buildWithTx(tx, transport);

  const orderInfo = {
    domain,
    owner: walletAddress,
    depositMist: targetStableMist,
    executeAfterMs: graceEndMs,
    targetAddress: walletAddress,
    salt,
    coinType: IUSD_TYPE,
  };

  return { txBytes, orderInfo };
}

/**
 * Smart dispatcher: picks the cheapest builder to open a StableShadeOrder
 * based on the caller's on-chain balances.
 *
 *   1. If user's Sui iUSD ≥ targetStableMist → use buildCreateStableShadeOrderTx
 *      (no swap, direct deposit).
 *   2. Else if user has any SUI balance → use buildCreateStableShadeOrderFromSuiTx
 *      (SUI → iUSD in-PTB, deposits target amount).
 *   3. Else throw — user must fund the wallet. Error mentions Agility as the
 *      recommended route (fund from Solana → Sui via Agility bridge).
 *
 * Note: case (1) computes its own deposit amount from SuiNS pricing and
 * ignores the caller-supplied `targetStableMist`, matching existing
 * buildCreateStableShadeOrderTx semantics. Case (2) honours
 * `targetStableMist` exactly.
 */
export async function buildCreateStableShadeOrderAutoTx(
  rawAddress: string,
  domain: string,
  graceEndMs: number,
  targetStableMist: bigint,
  suiPriceUsd: number = 2.0,
): Promise<{ txBytes: Uint8Array; orderInfo: Omit<ShadeOrderInfo, 'objectId'> & { coinType: string } }> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;

  const [iusdCoins, suiCoins] = await Promise.all([
    listCoinsOfType(transport, walletAddress, IUSD_TYPE),
    listCoinsOfType(transport, walletAddress, SUI_TYPE),
  ]);
  const iusdTotal = iusdCoins.reduce((s, c) => s + (c.balance > 0n ? c.balance : 0n), 0n);
  const suiTotal = suiCoins.reduce((s, c) => s + (c.balance > 0n ? c.balance : 0n), 0n);

  if (iusdTotal >= targetStableMist) {
    return buildCreateStableShadeOrderTx(rawAddress, domain, graceEndMs);
  }

  if (suiTotal > 0n) {
    return buildCreateStableShadeOrderFromSuiTx(
      rawAddress, domain, graceEndMs, targetStableMist, suiPriceUsd,
    );
  }

  throw new Error(
    `No iUSD or SUI on Sui side for ${walletAddress.slice(0, 8)}… ` +
    `Need ${(Number(targetStableMist) / 1e9).toFixed(2)} iUSD (or SUI to swap). ` +
    `Fund via Agility (Solana → Sui bridge) first.`,
  );
}

/**
 * Build a PTB to execute a Shade order (reveal + register).
 *
 * PTB composition:
 *   shade::execute(order, domain, execute_after_ms, target, salt, clock) → Coin<SUI>
 *   → suins::register(coin=releasedCoin) → nft
 *   → setTargetAddress + setDefault + transferObjects
 *   → transferObjects(releasedCoin change → owner)
 */
export async function buildExecuteShadeOrderTx(
  rawAddress: string,
  order: ShadeOrderInfo,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const suinsClient = new SuinsClient({ client: transport as never, network: getSuinsNetwork() });

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Step 1: Execute shade order → returns released Coin<SUI>
  const domainBytes = Array.from(new TextEncoder().encode(order.domain));
  const saltBytes = Array.from(fromHex(order.salt));
  const [releasedCoin] = tx.moveCall({
    target: `${SHADE_PACKAGE}::shade::execute`,
    arguments: [
      tx.object(order.objectId),
      tx.pure.vector('u8', domainBytes),
      tx.pure.u64(order.executeAfterMs),
      tx.pure.address(normalizeSuiAddress(order.targetAddress)),
      tx.pure.vector('u8', saltBytes),
      tx.object.clock(),
    ],
  });

  // Step 2: Get Pyth SUI/USD price info for SuiNS registration
  const [priceInfoObjectId] = await suinsClient.getPriceInfoObject(
    tx, suinsCfg().coins.SUI.feed, tx.gas,
  );

  // Step 3: Register the domain with released SUI
  const fullDomain = `${order.domain}.sui`;
  const suinsTx = new SuinsTransaction(suinsClient, tx);
  const nft = suinsTx.register({
    domain: fullDomain,
    years: 1,
    coinConfig: suinsCfg().coins.SUI,
    coin: releasedCoin,
    priceInfoObjectId,
  });

  // Step 4: Point name at target + set default + transfer NFT
  suinsTx.setTargetAddress({ nft, address: normalizeSuiAddress(order.targetAddress) });
  suinsTx.setDefault(fullDomain);
  tx.transferObjects([nft], tx.pure.address(normalizeSuiAddress(order.targetAddress)));

  // Step 5: Merge remaining SUI back into gas (matches existing SUI registration pattern)
  tx.mergeCoins(tx.gas, [releasedCoin]);

  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to cancel a Shade order (owner-only refund).
 */
export async function buildCancelShadeOrderTx(
  rawAddress: string,
  orderObjectId: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);
  tx.moveCall({
    target: `${SHADE_PACKAGE}::shade::cancel`,
    arguments: [tx.object(orderObjectId)],
  });
  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to refund a Shade order using &mut shared access (WaaP-safe path).
 * Object deletion is handled separately by shade::reap_cancelled.
 */
export async function buildCancelRefundShadeOrderTx(
  rawAddress: string,
  orderObjectId: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);
  tx.moveCall({
    target: `${SHADE_PACKAGE}::shade::cancel_refund`,
    arguments: [tx.object(orderObjectId)],
  });
  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to cancel a StableShadeOrder<iUSD> (owner-only).
 * Consumes the order object and returns the iUSD deposit to the owner.
 */
export async function buildCancelStableShadeOrderTx(
  rawAddress: string,
  orderObjectId: string,
  coinType: string = IUSD_TYPE,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);
  tx.moveCall({
    target: `${SHADE_V5_PACKAGE}::shade::cancel_stable`,
    typeArguments: [coinType],
    arguments: [tx.object(orderObjectId)],
  });
  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to refund a StableShadeOrder<iUSD> via &mut shared access
 * (WaaP-safe path). Order object is left empty and can be reaped later.
 */
export async function buildCancelRefundStableShadeOrderTx(
  rawAddress: string,
  orderObjectId: string,
  coinType: string = IUSD_TYPE,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);
  tx.moveCall({
    target: `${SHADE_V5_PACKAGE}::shade::cancel_refund_stable`,
    typeArguments: [coinType],
    arguments: [tx.object(orderObjectId)],
  });
  return buildWithTx(tx, transport);
}

/**
 * Build a PTB to delete a cancelled (already refunded) Shade order.
 * Intended for keeper/server execution.
 */
export async function buildReapCancelledShadeOrderTx(
  rawAddress: string,
  orderObjectId: string,
): Promise<Uint8Array> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);
  tx.moveCall({
    target: `${SHADE_PACKAGE}::shade::reap_cancelled`,
    arguments: [tx.object(orderObjectId)],
  });
  return buildWithTx(tx, transport);
}

/**
 * Extract ShadeOrder object ID from transaction effects (instant — no indexer lag).
 * Effects shape varies by wallet/transport, so we check multiple known layouts.
 */
export function extractShadeOrderIdFromEffects(effects: unknown): string | null {
  if (!effects || typeof effects !== 'object') return null;
  const eff = effects as Record<string, unknown>;
  // Sui effects v1 JSON: { created: [{ owner: { Shared: ... }, reference: { objectId } }] }
  const created = (eff.created ?? eff.createdObjects) as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(created)) {
    for (const obj of created) {
      const owner = obj.owner as Record<string, unknown> | undefined;
      if (owner && ('Shared' in owner || 'shared' in owner)) {
        const ref = (obj.reference ?? obj) as Record<string, unknown>;
        const id = ref.objectId ?? ref.object_id;
        if (typeof id === 'string') return id;
      }
    }
  }
  // gRPC V2 effects: { changedObjects: [{ objectId, outputState: { objectWrite: { owner: { shared } } } }] }
  const changed = eff.changedObjects as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(changed)) {
    for (const ch of changed) {
      const out = (ch.outputState ?? ch.output_state) as Record<string, unknown> | undefined;
      const write = (out?.objectWrite ?? out?.object_write) as Record<string, unknown> | undefined;
      const owner = write?.owner as Record<string, unknown> | undefined;
      if (owner && ('shared' in owner || 'Shared' in owner)) {
        const id = ch.objectId ?? ch.object_id;
        if (typeof id === 'string') return id;
      }
    }
  }
  return null;
}

/**
 * Query a transaction digest to find the created StableShadeOrder<T> ref
 * (objectId + initialSharedVersion + coinType). The executor DO needs the
 * ISV to build a sharedObjectRef at alarm time.
 */
export async function findCreatedStableShadeOrderRef(
  digest: string,
): Promise<{ objectId: string; initialSharedVersion: number; coinType: string } | null> {
  const query = `query($digest: String!) {
    transactionBlock(digest: $digest) {
      effects {
        objectChanges {
          nodes {
            outputState {
              ... on MoveObject {
                address
                contents { type { repr } }
                owner { __typename ... on Shared { initialSharedVersion } }
              }
            }
          }
        }
      }
    }
  }`;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, attempt * 1500));
    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables: { digest } }),
      });
      const json = await res.json() as {
        data?: { transactionBlock?: { effects?: { objectChanges?: { nodes?: Array<{
          outputState?: {
            address?: string;
            contents?: { type?: { repr?: string } };
            owner?: { __typename?: string; initialSharedVersion?: number | string };
          };
        }> } } } };
      };
      const nodes = json?.data?.transactionBlock?.effects?.objectChanges?.nodes ?? [];
      for (const node of nodes) {
        const out = node.outputState;
        if (!out) continue;
        const typeRepr = out.contents?.type?.repr ?? '';
        if (!typeRepr.includes('shade::StableShadeOrder')) continue;
        const objectId = out.address;
        const isv = out.owner?.initialSharedVersion;
        if (!objectId || isv === undefined) continue;
        // Extract coin type from StableShadeOrder<T> repr
        const m = typeRepr.match(/shade::StableShadeOrder<([^>]+)>/);
        const coinType = m?.[1] ?? '';
        return { objectId, initialSharedVersion: Number(isv), coinType };
      }
      if (json?.data?.transactionBlock) return null;
    } catch { /* retry */ }
  }
  return null;
}

/**
 * Query a transaction digest to find the created ShadeOrder object ID.
 * Fallback when effects parsing didn't yield a result (indexer may lag).
 */
export async function findCreatedShadeOrderId(digest: string): Promise<string | null> {
  const query = `query($digest: String!) {
    transactionBlock(digest: $digest) {
      effects {
        objectChanges {
          nodes {
            outputState { ... on MoveObject { address contents { type { repr } } } }
          }
        }
      }
    }
  }`;
  // Retry up to 4 times with increasing delays — indexer may lag behind execution
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, attempt * 1500));
    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables: { digest } }),
      });
      const json = await res.json() as {
        data?: { transactionBlock?: { effects?: { objectChanges?: { nodes?: Array<{
          outputState?: { address?: string; contents?: { type?: { repr?: string } } };
        }> } } } };
      };
      const nodes = json?.data?.transactionBlock?.effects?.objectChanges?.nodes ?? [];
      for (const node of nodes) {
        const typeRepr = node.outputState?.contents?.type?.repr ?? '';
        if (typeRepr.includes('shade::ShadeOrder')) {
          return node.outputState?.address ?? null;
        }
      }
      // If tx block was found but no ShadeOrder in it, don't retry — it won't appear
      if (json?.data?.transactionBlock) return null;
    } catch { /* retry */ }
  }
  return null;
}

// ─── Shade order localStorage tracking ───────────────────────────────

const SHADE_STORAGE_PREFIX = 'ski:shade-orders:';

export function getShadeOrders(address: string): ShadeOrderInfo[] {
  try {
    const raw = localStorage.getItem(`${SHADE_STORAGE_PREFIX}${address}`);
    if (!raw) return [];
    // depositMist is stored as string (BigInt can't be JSON-serialized) — restore to bigint
    return (JSON.parse(raw) as Array<Record<string, unknown>>).map(o => ({
      ...o,
      depositMist: BigInt(o.depositMist as string | number ?? 0),
    })) as ShadeOrderInfo[];
  } catch { return []; }
}

/** Serialize a ShadeOrderInfo for JSON storage (BigInt → string). */
function shadeOrderToJson(order: ShadeOrderInfo): Record<string, unknown> {
  return { ...order, depositMist: String(order.depositMist) };
}

export function addShadeOrder(address: string, order: ShadeOrderInfo): void {
  const orders = getShadeOrders(address);
  // Avoid duplicates by objectId
  if (orders.some(o => o.objectId === order.objectId)) return;
  orders.push(order);
  try { localStorage.setItem(`${SHADE_STORAGE_PREFIX}${address}`, JSON.stringify(orders.map(shadeOrderToJson))); } catch {}
}

export function removeShadeOrder(address: string, objectId: string): void {
  const orders = getShadeOrders(address).filter(o => o.objectId !== objectId);
  try { localStorage.setItem(`${SHADE_STORAGE_PREFIX}${address}`, JSON.stringify(orders.map(shadeOrderToJson))); } catch {}
}

export function removeShadeOrderByDomain(address: string, domain: string): void {
  const orders = getShadeOrders(address).filter(o => o.domain !== domain);
  try { localStorage.setItem(`${SHADE_STORAGE_PREFIX}${address}`, JSON.stringify(orders.map(shadeOrderToJson))); } catch {}
}

/** Find a shade order for a specific domain owned by this address. */
export function findShadeOrder(address: string, domain: string): ShadeOrderInfo | null {
  return getShadeOrders(address).find(o => o.domain === domain) ?? null;
}

/**
 * Query on-chain ShadeOrders owned by an address.
 * Returns minimal info (objectId + depositMist) for orders not tracked in localStorage.
 * This is the fallback when findCreatedShadeOrderId failed to extract the ID after creation.
 */
export async function fetchOnChainShadeOrders(rawAddress: string): Promise<Array<{ objectId: string; depositMist: string; sealedPayload?: string; commitment?: string; stable?: boolean; coinType?: string }>> {
  const address = normalizeSuiAddress(rawAddress);
  const queryType = async (type: string) => {
    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($type: String!) {
            objects(filter: { type: $type }) {
              nodes { address asMoveObject { contents { json type { repr } } } }
            }
          }`,
          variables: { type },
        }),
      });
      const json = await res.json() as {
        data?: { objects?: { nodes?: Array<{
          address: string;
          asMoveObject?: { contents?: { json?: { owner?: string; deposit?: string; sealed_payload?: string; commitment?: string }; type?: { repr?: string } } };
        }> } };
      };
      return json?.data?.objects?.nodes ?? [];
    } catch { return []; }
  };
  try {
    // Query both legacy ShadeOrder and new StableShadeOrder<iUSD> in parallel.
    const [legacyNodes, stableNodes] = await Promise.all([
      queryType(`${SHADE_PACKAGE}::shade::ShadeOrder`),
      queryType(`${SHADE_V5_PACKAGE}::shade::StableShadeOrder<${IUSD_TYPE}>`),
    ]);
    const legacy = legacyNodes
      .filter(n => normalizeSuiAddress(n.asMoveObject?.contents?.json?.owner ?? '') === address)
      .map(n => ({
        objectId: n.address,
        depositMist: n.asMoveObject?.contents?.json?.deposit ?? '0',
        sealedPayload: n.asMoveObject?.contents?.json?.sealed_payload,
        commitment: n.asMoveObject?.contents?.json?.commitment,
        stable: false,
      }));
    const stable = stableNodes
      .filter(n => normalizeSuiAddress(n.asMoveObject?.contents?.json?.owner ?? '') === address)
      .map(n => {
        const repr = n.asMoveObject?.contents?.type?.repr ?? '';
        const m = repr.match(/shade::StableShadeOrder<([^>]+)>/);
        return {
          objectId: n.address,
          depositMist: n.asMoveObject?.contents?.json?.deposit ?? '0',
          sealedPayload: n.asMoveObject?.contents?.json?.sealed_payload,
          commitment: n.asMoveObject?.contents?.json?.commitment,
          stable: true,
          coinType: m?.[1] ?? IUSD_TYPE,
        };
      });
    return [...legacy, ...stable];
  } catch { return []; }
}

/**
 * Validate shade orders against on-chain state — remove consumed/cancelled ones.
 * Called lazily when the menu opens.
 */
export async function pruneShadeOrders(address: string): Promise<void> {
  const orders = getShadeOrders(address);
  if (orders.length === 0) return;

  const validOrders: ShadeOrderInfo[] = [];
  for (const order of orders) {
    try {
      const res = await fetch(GQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($id: SuiAddress!) { object(address: $id) { address } }`,
          variables: { id: order.objectId },
        }),
      });
      const json = await res.json() as { data?: { object?: { address?: string } } };
      if (json?.data?.object?.address) validOrders.push(order);
    } catch {
      validOrders.push(order); // keep on network error — prune next time
    }
  }
  try { localStorage.setItem(`${SHADE_STORAGE_PREFIX}${address}`, JSON.stringify(validOrders)); } catch {}
}

// ─── Consolidate alt tokens → USDC via DeepBook v3 ──────────────────
//
// Builds a single PTB that swaps all non-stable, non-SUI tokens into USDC.
// Currently supported routes:
//   NS  → USDC  (DeepBook NS/USDC pool, NS is base)
//   WAL → USDC  (Bluefin CLMM WAL/USDC pool)
//   SUI → USDC  (DeepBook SUI/USDC pool) — optional, only excess SUI
//
// All non-SUI, non-stable tokens with a known route are consolidated.

export interface ConsolidateResult {
  txBytes: Uint8Array;
  /** Tokens being swapped */
  swaps: Array<{ symbol: string; amount: number }>;
  sponsorAddress?: string;
}

export interface SelfSwapResult {
  txBytes: Uint8Array;
  fromSymbol: 'SUI' | 'USDC';
  toSymbol: 'SUI' | 'USDC';
}

export async function buildConsolidateToUsdcTx(
  rawAddress: string,
  /** Which tokens to consolidate. If empty, consolidates all eligible. */
  tokens?: string[],
  /** If true, also swap excess SUI (keeping 0.5 SUI for gas). */
  includeSui = false,
): Promise<ConsolidateResult> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const USDC_TYPE = suinsCfg().coins.USDC.type;

  // Fetch all swappable coins + sponsor info in parallel
  const IKA_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
  const [nsCoins, walCoins, suiCoins, xaumCoins, ikaCoins, sponsorInfo] = await Promise.all([
    listCoinsOfType(transport, walletAddress, suinsCfg().coins.NS.type),
    listCoinsOfType(transport, walletAddress, WAL_TYPE),
    includeSui ? listCoinsOfType(transport, walletAddress, SUI_TYPE) : Promise.resolve([]),
    listCoinsOfType(transport, walletAddress, XAUM_TYPE),
    listCoinsOfType(transport, walletAddress, IKA_TYPE),
    fetchSponsorInfo(),
  ]);

  const totalNs = nsCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalWal = walCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalSui = suiCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalXaum = xaumCoins.reduce((sum, c) => sum + c.balance, 0n);
  const totalIka = ikaCoins.reduce((sum, c) => sum + c.balance, 0n);
  const want = (s: string) => !tokens?.length || tokens.includes(s);
  // Minimum swap thresholds — skip dust amounts that would fail or cost more in fees than value
  const shouldSwapNs = totalNs > 1_000_000n && want('NS');     // > 1 NS (~$0.02)
  const shouldSwapWal = totalWal > 100_000_000n && want('WAL'); // > 0.1 WAL
  const shouldSwapSui = includeSui && totalSui > 500_000_000n && want('SUI');
  const shouldSwapXaum = totalXaum > 0n && want('XAUM');
  const shouldSwapIka = totalIka > 100_000_000n && want('IKA'); // > 0.1 IKA

  if (!shouldSwapNs && !shouldSwapWal && !shouldSwapSui && !shouldSwapXaum && !shouldSwapIka) {
    throw new Error('No eligible tokens to consolidate into USDC.');
  }

  const tx = new Transaction();
  tx.setSender(walletAddress);

  // Gas sponsorship
  if (sponsorInfo) {
    tx.setGasOwner(sponsorInfo.sponsorAddress);
    tx.setGasPayment(sponsorInfo.gasCoins.map(c => ({
      objectId: c.objectId, version: c.version, digest: c.digest,
    })));
  }

  const swaps: Array<{ symbol: string; amount: number }> = [];

  // ── NS → USDC (DeepBook: NS is base) ──
  // swap_exact_base_for_quote returns [Coin<Quote>, Coin<Base>, Coin<DEEP>]
  // (the normalized API incorrectly reports 0 returns)
  if (shouldSwapNs) {
    const nsCoin = tx.objectRef(nsCoins[0]);
    if (nsCoins.length > 1) {
      tx.mergeCoins(nsCoin, nsCoins.slice(1).map(c => tx.objectRef(c)));
    }

    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const nsSwapResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [suinsCfg().coins.NS.type, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_NS_USDC_POOL, initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        nsCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    // Transfer all 3 returned coins to wallet (USDC out, NS change, DEEP change)
    tx.transferObjects([nsSwapResult[0], nsSwapResult[1], nsSwapResult[2]], tx.pure.address(walletAddress));
    swaps.push({ symbol: 'NS', amount: Number(totalNs) / 1e6 });
  }

  // ── WAL → USDC (DeepBook v3 — same pattern) ──
  if (shouldSwapWal) {
    const walCoin = tx.objectRef(walCoins[0]);
    if (walCoins.length > 1) {
      tx.mergeCoins(walCoin, walCoins.slice(1).map(c => tx.objectRef(c)));
    }

    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const walSwapResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [WAL_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_WAL_USDC_POOL, initialSharedVersion: DB_WAL_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        walCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    tx.transferObjects([walSwapResult[0], walSwapResult[1], walSwapResult[2]], tx.pure.address(walletAddress));
    swaps.push({ symbol: 'WAL', amount: Number(totalWal) / 1e9 });
  }

  // ── SUI → USDC (DeepBook: SUI is base) — optional ──
  if (shouldSwapSui) {
    // Swap 75% of SUI, keep 25% for gas + reserves
    const swapAmount = (totalSui * 75n) / 100n;
    const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(swapAmount)]);

    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const suiSwapResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        suiPayment, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    tx.transferObjects([suiSwapResult[0], suiSwapResult[1], suiSwapResult[2]], tx.pure.address(walletAddress));
    swaps.push({ symbol: 'SUI', amount: Number(swapAmount) / 1e9 });
  }

  // ── XAUM → USDC (Bluefin CLMM: XAUM is X, USDC is Y → swapXtoY=true) ──
  if (shouldSwapXaum) {
    const xaumCoin = tx.objectRef(xaumCoins[0]);
    if (xaumCoins.length > 1) {
      tx.mergeCoins(xaumCoin, xaumCoins.slice(1).map(c => tx.objectRef(c)));
    }
    const [xaumBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [XAUM_TYPE], arguments: [xaumCoin] });
    const [xaumBalValue] = tx.moveCall({ target: '0x2::balance::value', typeArguments: [XAUM_TYPE], arguments: [xaumBal] });
    const [zeroUsdcBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'), // clock
        tx.object(BF_GLOBAL_CONFIG),
        tx.object(BF_XAUM_USDC_POOL),
        xaumBal,        // coinX balance in (XAUM)
        zeroUsdcBal,    // coinY balance in (zero USDC)
        tx.pure.bool(true),  // swapXtoY = true (XAUM→USDC)
        tx.pure.bool(true),  // by_amount_in
        xaumBalValue,
        tx.pure.u64(0), // min out
        tx.pure.u128(BF_MIN_SQRT_PRICE), // sqrt price limit for X→Y
      ],
    });
    const [xaumDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcOut] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });
    tx.transferObjects([usdcOut, xaumDust], tx.pure.address(walletAddress));
    swaps.push({ symbol: 'XAUM', amount: Number(totalXaum) / 1e9 });
  }

  // ── IKA → SUI (Cetus single hop — SUI gets swept to USDC by the SUI step above) ──
  if (shouldSwapIka) {
    const CETUS_ROUTER = '0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d';
    const CETUS_GLOBAL_CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
    const CETUS_IKA_SUI_POOL = '0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789';
    const CETUS_MIN_SQRT = '4295048016';

    const ikaCoin = tx.objectRef(ikaCoins[0]);
    if (ikaCoins.length > 1) {
      tx.mergeCoins(ikaCoin, ikaCoins.slice(1).map(c => tx.objectRef(c)));
    }
    // IKA → SUI via Cetus (Pool<IKA, SUI>, a_to_b = true)
    const [zeroSui] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [SUI_TYPE] });
    const [ikaValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [IKA_TYPE], arguments: [ikaCoin] });
    const [ikaDust, suiFromIka] = tx.moveCall({
      target: `${CETUS_ROUTER}::router::swap`,
      typeArguments: [IKA_TYPE, SUI_TYPE],
      arguments: [
        tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
        ikaCoin, zeroSui,
        tx.pure.bool(true), tx.pure.bool(true), ikaValue,
        tx.pure.u128(CETUS_MIN_SQRT), tx.pure.bool(false), tx.object('0x6'),
      ],
    });
    // Transfer SUI + IKA dust back to wallet — SUI gets included in the 75% SUI→USDC sweep
    tx.transferObjects([suiFromIka, ikaDust], tx.pure.address(walletAddress));
    swaps.push({ symbol: 'IKA', amount: Number(totalIka) / 1e9 });
  }

  const txBytes = await buildWithTx(tx, transport);
  return {
    txBytes,
    swaps,
    sponsorAddress: sponsorInfo?.sponsorAddress,
  };
}

export async function buildSelfSwapTx(
  rawAddress: string,
  coinType: string,
  amount: bigint,
): Promise<SelfSwapResult> {
  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const USDC_TYPE = suinsCfg().coins.USDC.type;
  const tx = new Transaction();
  tx.setSender(walletAddress);

  if (coinType === SUI_TYPE) {
    const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(amount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const suiSwapResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        suiPayment, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    tx.transferObjects([suiSwapResult[0], suiSwapResult[1], suiSwapResult[2]], tx.pure.address(walletAddress));
    return {
      txBytes: await buildWithTx(tx, transport),
      fromSymbol: 'SUI',
      toSymbol: 'USDC',
    };
  }

  if (coinType === USDC_TYPE) {
    const usdcCoins = await listCoinsOfType(transport, walletAddress, USDC_TYPE);
    if (!usdcCoins.length) throw new Error('No USDC found');
    const totalUsdc = usdcCoins.reduce((sum, c) => sum + c.balance, 0n);
    if (totalUsdc < amount) throw new Error('Insufficient USDC balance');

    const usdcCoin = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) {
      tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c => tx.objectRef(c)));
    }
    const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(amount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [suiOut, usdcSwapChange, deepChange] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        usdcForSwap, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    tx.transferObjects([suiOut, usdcSwapChange, usdcCoin, deepChange], tx.pure.address(walletAddress));
    return {
      txBytes: await buildWithTx(tx, transport),
      fromSymbol: 'USDC',
      toSymbol: 'SUI',
    };
  }

  throw new Error('Self-swap only supports SUI and USDC');
}

// ─── Bluefin CLMM swap (USDC ↔ XAUM) ──────────────────────────────
const BF_XAUM_USDC_POOL = '0x458fc3722cc88babd7cbe78273aa5e4ecbdff75c76a2ad14cd1f75418b569649';
const XAUM_TYPE = '0x9d297676e7a4b771ab023291377b2adfaa4938fb9080b8d12430e4b108b836a9::xaum::XAUM';
// Bluefin CLMM sqrt price limits — use the absolute bounds (tick math min/max)
const BF_MIN_SQRT_PRICE = 4295048017n;   // MIN + 1
const BF_MAX_SQRT_PRICE = 79226673515401279992447579054n; // MAX - 1

export interface SwapResult {
  txBytes: Uint8Array;
  fromSymbol: string;
  toSymbol: string;
  tx?: InstanceType<typeof Transaction>; // unbuilt Transaction for WaaP
}

/**
 * Build a swap PTB: input coinType → output coinType.
 * Supports SUI→USDC, USDC→SUI (DeepBook), and SUI/USDC→XAUM (DeepBook+Bluefin).
 */
export async function buildSwapTx(
  rawAddress: string,
  inputCoinType: string,
  outputCoinType: string,
  amount: bigint,
): Promise<SwapResult> {
  // Same token — no swap needed
  if (inputCoinType === outputCoinType) throw new Error('Input and output are the same token');

  // iUSD is a mainnet-only Move package — reject testnet swaps touching it
  // with a clear error instead of silently building a PTB that references
  // nonexistent objects.
  if ((inputCoinType === IUSD_TYPE || outputCoinType === IUSD_TYPE) && !isMainnet()) {
    throw new Error('iUSD swaps are mainnet-only — the iUSD package is not deployed on testnet');
  }

  const USDC_TYPE = suinsCfg().coins.USDC.type;

  // Slippage protection — 2% tolerance on all swaps
  const SLIPPAGE_BPS = 200n;
  const withSlip = (expected: bigint) => expected * (10000n - SLIPPAGE_BPS) / 10000n;

  // SUI↔USDC: delegate to existing buildSelfSwapTx
  if ((inputCoinType === SUI_TYPE && outputCoinType === USDC_TYPE) ||
      (inputCoinType === USDC_TYPE && outputCoinType === SUI_TYPE)) {
    return buildSelfSwapTx(rawAddress, inputCoinType, amount);
  }

  const walletAddress = normalizeSuiAddress(rawAddress);
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(walletAddress);

  // NS → USDC (DeepBook: NS is base, USDC is quote)
  if (inputCoinType === suinsCfg().coins.NS.type && outputCoinType === USDC_TYPE) {
    const nsCoins = await listCoinsOfType(transport, walletAddress, inputCoinType);
    if (!nsCoins.length) throw new Error('No NS found');
    const nsCoin = tx.objectRef(nsCoins[0]);
    if (nsCoins.length > 1) tx.mergeCoins(nsCoin, nsCoins.slice(1).map(c => tx.objectRef(c)));
    const [nsForSwap] = tx.splitCoins(nsCoin, [tx.pure.u64(amount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [inputCoinType, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_NS_USDC_POOL, initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        nsForSwap, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
      ],
    });
    addSwapFee(tx, dbResult[0], amount, USDC_TYPE);
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], nsCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'NS', toSymbol: 'USDC', tx };
  }

  // USDC → iUSD (DeepBook: iUSD is base, USDC is quote — buy iUSD with USDC)
  // Stable pair: 1 USDC (6 dec) ≈ 1 iUSD (9 dec), min_out = 98% adjusted for decimals
  if (inputCoinType === USDC_TYPE && outputCoinType === IUSD_TYPE) {
    const usdcCoins = await listCoinsOfType(transport, walletAddress, USDC_TYPE);
    if (!usdcCoins.length) throw new Error('No USDC found');
    const usdcCoin = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c => tx.objectRef(c)));
    const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(amount)]);
    const expectedIusd = amount * 1000n; // 6 dec → 9 dec
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [IUSD_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_IUSD_USDC_POOL, initialSharedVersion: DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        usdcForSwap, zeroDEEP, tx.pure.u64(withSlip(expectedIusd)), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], usdcCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'USDC', toSymbol: 'iUSD', tx };
  }

  // iUSD → USDC (DeepBook: iUSD is base, USDC is quote — sell iUSD for USDC)
  // Stable pair: 1 iUSD (9 dec) ≈ 1 USDC (6 dec), min_out = 98% adjusted for decimals
  if (inputCoinType === IUSD_TYPE && outputCoinType === USDC_TYPE) {
    const iusdCoins = await listCoinsOfType(transport, walletAddress, IUSD_TYPE);
    if (!iusdCoins.length) throw new Error('No iUSD found');
    const iusdCoin = tx.objectRef(iusdCoins[0]);
    if (iusdCoins.length > 1) tx.mergeCoins(iusdCoin, iusdCoins.slice(1).map(c => tx.objectRef(c)));
    const [iusdForSwap] = tx.splitCoins(iusdCoin, [tx.pure.u64(amount)]);
    const expectedUsdc = amount / 1000n; // 9 dec → 6 dec
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [IUSD_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_IUSD_USDC_POOL, initialSharedVersion: DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        iusdForSwap, zeroDEEP, tx.pure.u64(withSlip(expectedUsdc)), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], iusdCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'iUSD', toSymbol: 'USDC', tx };
  }

  // WAL → USDC (DeepBook: WAL is base, USDC is quote)
  if (inputCoinType === WAL_TYPE && outputCoinType === USDC_TYPE) {
    const walCoins = await listCoinsOfType(transport, walletAddress, inputCoinType);
    if (!walCoins.length) throw new Error('No WAL found');
    const walCoin = tx.objectRef(walCoins[0]);
    if (walCoins.length > 1) tx.mergeCoins(walCoin, walCoins.slice(1).map(c => tx.objectRef(c)));
    const [walForSwap] = tx.splitCoins(walCoin, [tx.pure.u64(amount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB2_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [WAL_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_WAL_USDC_POOL, initialSharedVersion: DB_WAL_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        walForSwap, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], walCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'WAL', toSymbol: 'USDC', tx };
  }

  // USDC → XAUM (single Bluefin hop)
  if (inputCoinType === USDC_TYPE && outputCoinType === XAUM_TYPE) {
    const usdcCoins = await listCoinsOfType(transport, walletAddress, USDC_TYPE);
    if (!usdcCoins.length) throw new Error('No USDC found');
    const usdcCoin = tx.objectRef(usdcCoins[0]);
    if (usdcCoins.length > 1) tx.mergeCoins(usdcCoin, usdcCoins.slice(1).map(c => tx.objectRef(c)));
    const [usdcForSwap] = tx.splitCoins(usdcCoin, [tx.pure.u64(amount)]);

    // Pool tokens: X=XAUM, Y=USDC. Swapping USDC→XAUM = Y→X = swapXtoY=false
    const [usdcBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [USDC_TYPE], arguments: [usdcForSwap] });
    const [zeroBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [XAUM_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'), // clock
        tx.object(BF_GLOBAL_CONFIG),
        tx.object(BF_XAUM_USDC_POOL),
        zeroBal,   // coinX balance in (zero — we're not providing XAUM)
        usdcBal,   // coinY balance in (USDC)
        tx.pure.bool(false), // swapXtoY = false (Y→X)
        tx.pure.bool(true),  // by_amount_in
        tx.pure.u64(amount),
        tx.pure.u64(0), // min out
        tx.pure.u128(BF_MAX_SQRT_PRICE), // sqrt price limit for Y→X
      ],
    });
    const [xaumCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });
    tx.transferObjects([xaumCoin, usdcDust, usdcCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'USDC', toSymbol: 'XAUM', tx };
  }

  // SUI → XAUM (DeepBook SUI→USDC, then Bluefin USDC→XAUM)
  if (inputCoinType === SUI_TYPE && outputCoinType === XAUM_TYPE) {
    // Step 1: SUI → USDC via DeepBook
    const [suiPayment] = tx.splitCoins(tx.gas, [tx.pure.u64(amount)]);
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        suiPayment, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    const suiChange = dbResult[0];  // Coin<Base=SUI> change
    const usdcFromDb = dbResult[1]; // Coin<Quote=USDC> out
    const deepChange = dbResult[2]; // Coin<DEEP>

    // Get USDC amount for Bluefin swap (use all of it)
    const [usdcBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [USDC_TYPE], arguments: [usdcFromDb] });
    const [usdcBalValue] = tx.moveCall({ target: '0x2::balance::value', typeArguments: [USDC_TYPE], arguments: [usdcBal] });
    const [zeroBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [XAUM_TYPE] });

    // Step 2: USDC → XAUM via Bluefin CLMM
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'),
        tx.object(BF_GLOBAL_CONFIG),
        tx.object(BF_XAUM_USDC_POOL),
        zeroBal,
        usdcBal,
        tx.pure.bool(false),
        tx.pure.bool(true),
        usdcBalValue,
        tx.pure.u64(0),
        tx.pure.u128(BF_MAX_SQRT_PRICE),
      ],
    });
    const [xaumCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });
    tx.transferObjects([xaumCoin, usdcDust, suiChange, deepChange], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'SUI', toSymbol: 'XAUM', tx };
  }

  // XAUM → USDC (single Bluefin hop, X→Y)
  if (inputCoinType === XAUM_TYPE && outputCoinType === USDC_TYPE) {
    const xaumCoins = await listCoinsOfType(transport, walletAddress, XAUM_TYPE);
    if (!xaumCoins.length) throw new Error('No XAUM found');
    const xaumCoin = tx.objectRef(xaumCoins[0]);
    if (xaumCoins.length > 1) tx.mergeCoins(xaumCoin, xaumCoins.slice(1).map(c => tx.objectRef(c)));
    const [xaumForSwap] = tx.splitCoins(xaumCoin, [tx.pure.u64(amount)]);

    const [xaumBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [XAUM_TYPE], arguments: [xaumForSwap] });
    const [zeroUsdcBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'),
        tx.object(BF_GLOBAL_CONFIG),
        tx.object(BF_XAUM_USDC_POOL),
        xaumBal, zeroUsdcBal,
        tx.pure.bool(true), tx.pure.bool(true),
        tx.pure.u64(amount), tx.pure.u64(0),
        tx.pure.u128(BF_MIN_SQRT_PRICE),
      ],
    });
    const [xaumDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcOut] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });
    tx.transferObjects([usdcOut, xaumDust, xaumCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'XAUM', toSymbol: 'USDC', tx };
  }

  // XAUM → SUI (Bluefin XAUM→USDC, then DeepBook USDC→SUI)
  if (inputCoinType === XAUM_TYPE && outputCoinType === SUI_TYPE) {
    const xaumCoins = await listCoinsOfType(transport, walletAddress, XAUM_TYPE);
    if (!xaumCoins.length) throw new Error('No XAUM found');
    const xaumCoin = tx.objectRef(xaumCoins[0]);
    if (xaumCoins.length > 1) tx.mergeCoins(xaumCoin, xaumCoins.slice(1).map(c => tx.objectRef(c)));
    const [xaumForSwap] = tx.splitCoins(xaumCoin, [tx.pure.u64(amount)]);

    // Step 1: XAUM → USDC via Bluefin
    const [xaumBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [XAUM_TYPE], arguments: [xaumForSwap] });
    const [zeroUsdcBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'),
        tx.object(BF_GLOBAL_CONFIG),
        tx.object(BF_XAUM_USDC_POOL),
        xaumBal, zeroUsdcBal,
        tx.pure.bool(true), tx.pure.bool(true),
        tx.pure.u64(amount), tx.pure.u64(0),
        tx.pure.u128(BF_MIN_SQRT_PRICE),
      ],
    });
    const [xaumDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });

    // Step 2: USDC → SUI via DeepBook
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        usdcCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], xaumDust, xaumCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'XAUM', toSymbol: 'SUI', tx };
  }

  // NS → XAUM (DeepBook NS→USDC, then Bluefin USDC→XAUM)
  if (inputCoinType === suinsCfg().coins.NS.type && outputCoinType === XAUM_TYPE) {
    const nsCoins = await listCoinsOfType(transport, walletAddress, inputCoinType);
    if (!nsCoins.length) throw new Error('No NS found');
    const nsCoin = tx.objectRef(nsCoins[0]);
    if (nsCoins.length > 1) tx.mergeCoins(nsCoin, nsCoins.slice(1).map(c => tx.objectRef(c)));
    const [nsForSwap] = tx.splitCoins(nsCoin, [tx.pure.u64(amount)]);

    // Step 1: NS → USDC via DeepBook
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [inputCoinType, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_NS_USDC_POOL, initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        nsForSwap, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
      ],
    });
    const nsChange = dbResult[0];
    const usdcFromDb = dbResult[1];
    const deepChange = dbResult[2];

    // Step 2: USDC → XAUM via Bluefin
    const [usdcBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [USDC_TYPE], arguments: [usdcFromDb] });
    const [usdcBalValue] = tx.moveCall({ target: '0x2::balance::value', typeArguments: [USDC_TYPE], arguments: [usdcBal] });
    const [zeroBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [XAUM_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'), tx.object(BF_GLOBAL_CONFIG), tx.object(BF_XAUM_USDC_POOL),
        zeroBal, usdcBal,
        tx.pure.bool(false), tx.pure.bool(true), usdcBalValue,
        tx.pure.u64(0), tx.pure.u128(BF_MAX_SQRT_PRICE),
      ],
    });
    const [xaumCoin] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });
    tx.transferObjects([xaumCoin, usdcDust, nsChange, deepChange, nsCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'NS', toSymbol: 'XAUM', tx };
  }

  // XAUM → NS (Bluefin XAUM→USDC, then DeepBook USDC→NS)
  if (inputCoinType === XAUM_TYPE && outputCoinType === suinsCfg().coins.NS.type) {
    const xaumCoins = await listCoinsOfType(transport, walletAddress, XAUM_TYPE);
    if (!xaumCoins.length) throw new Error('No XAUM found');
    const xaumCoin = tx.objectRef(xaumCoins[0]);
    if (xaumCoins.length > 1) tx.mergeCoins(xaumCoin, xaumCoins.slice(1).map(c => tx.objectRef(c)));
    const [xaumForSwap] = tx.splitCoins(xaumCoin, [tx.pure.u64(amount)]);

    // Step 1: XAUM → USDC via Bluefin
    const [xaumBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [XAUM_TYPE], arguments: [xaumForSwap] });
    const [zeroUsdcBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [USDC_TYPE] });
    const [balOutX, balOutY] = tx.moveCall({
      target: `${BF_PACKAGE}::pool::swap`,
      typeArguments: [XAUM_TYPE, USDC_TYPE],
      arguments: [
        tx.object('0x6'), tx.object(BF_GLOBAL_CONFIG), tx.object(BF_XAUM_USDC_POOL),
        xaumBal, zeroUsdcBal,
        tx.pure.bool(true), tx.pure.bool(true),
        tx.pure.u64(amount), tx.pure.u64(0), tx.pure.u128(BF_MIN_SQRT_PRICE),
      ],
    });
    const [xaumDust] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [XAUM_TYPE], arguments: [balOutX] });
    const [usdcFromBf] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [USDC_TYPE], arguments: [balOutY] });

    // Step 2: USDC → NS via DeepBook
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
      typeArguments: [suinsCfg().coins.NS.type, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_NS_USDC_POOL, initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        usdcFromBf, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], xaumDust, xaumCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'XAUM', toSymbol: 'NS', tx };
  }

  // IKA ↔ SUI via Cetus CLMM (IKA/SUI pool — SUI is coinX, IKA is coinY)
  const IKA_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
  const CETUS_ROUTER = '0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d';
  const CETUS_GLOBAL_CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
  const CETUS_IKA_SUI_POOL = '0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789';
  const CETUS_MIN_SQRT = '4295048016';
  const CETUS_MAX_SQRT = '79226673515401279992447579055';

  // Pool is Pool<IKA, SUI> — IKA is coinA, SUI is coinB
  // IKA→SUI = a_to_b (selling IKA for SUI)
  // SUI→IKA = !a_to_b (buying IKA with SUI)

  if (inputCoinType === IKA_TYPE && outputCoinType === SUI_TYPE) {
    // IKA → SUI: a_to_b = true
    const ikaCoins = await listCoinsOfType(transport, walletAddress, IKA_TYPE);
    if (!ikaCoins.length) throw new Error('No IKA found');
    const ikaCoin = tx.objectRef(ikaCoins[0]);
    if (ikaCoins.length > 1) tx.mergeCoins(ikaCoin, ikaCoins.slice(1).map(c => tx.objectRef(c)));
    const [ikaForSwap] = tx.splitCoins(ikaCoin, [tx.pure.u64(amount)]);
    const [zeroSui] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [SUI_TYPE] });
    const [ikaValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [IKA_TYPE], arguments: [ikaForSwap] });
    const [receiveA, receiveB] = tx.moveCall({
      target: `${CETUS_ROUTER}::router::swap`,
      typeArguments: [IKA_TYPE, SUI_TYPE],
      arguments: [
        tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
        ikaForSwap, zeroSui,
        tx.pure.bool(true), tx.pure.bool(true), ikaValue,
        tx.pure.u128(CETUS_MIN_SQRT), tx.pure.bool(false), tx.object('0x6'),
      ],
    });
    // receiveA = IKA dust, receiveB = SUI out
    tx.transferObjects([receiveA, receiveB, ikaCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'IKA', toSymbol: 'SUI', tx };
  }

  if (inputCoinType === SUI_TYPE && outputCoinType === IKA_TYPE) {
    // SUI → IKA: a_to_b = false (buying IKA with SUI)
    const [suiForSwap] = tx.splitCoins(tx.gas, [tx.pure.u64(amount)]);
    const [zeroIka] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [IKA_TYPE] });
    const [suiValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [SUI_TYPE], arguments: [suiForSwap] });
    const [receiveA, receiveB] = tx.moveCall({
      target: `${CETUS_ROUTER}::router::swap`,
      typeArguments: [IKA_TYPE, SUI_TYPE],
      arguments: [
        tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
        zeroIka, suiForSwap,
        tx.pure.bool(false), tx.pure.bool(true), suiValue,
        tx.pure.u128(CETUS_MAX_SQRT), tx.pure.bool(false), tx.object('0x6'),
      ],
    });
    // receiveA = IKA out, receiveB = SUI dust
    tx.transferObjects([receiveA, receiveB], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'SUI', toSymbol: 'IKA', tx };
  }

  if (inputCoinType === IKA_TYPE && outputCoinType === USDC_TYPE) {
    // IKA → USDC: two hops — IKA→SUI via Cetus, then SUI→USDC via DeepBook
    const ikaCoins = await listCoinsOfType(transport, walletAddress, IKA_TYPE);
    if (!ikaCoins.length) throw new Error('No IKA found');
    const ikaCoin = tx.objectRef(ikaCoins[0]);
    if (ikaCoins.length > 1) tx.mergeCoins(ikaCoin, ikaCoins.slice(1).map(c => tx.objectRef(c)));
    const [ikaForSwap] = tx.splitCoins(ikaCoin, [tx.pure.u64(amount)]);
    // Step 1: IKA → SUI via Cetus (a_to_b = true)
    const [zeroSui] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [SUI_TYPE] });
    const [ikaValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [IKA_TYPE], arguments: [ikaForSwap] });
    const [ikaDust, suiFromCetus] = tx.moveCall({
      target: `${CETUS_ROUTER}::router::swap`,
      typeArguments: [IKA_TYPE, SUI_TYPE],
      arguments: [
        tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
        ikaForSwap, zeroSui,
        tx.pure.bool(true), tx.pure.bool(true), ikaValue,
        tx.pure.u128(CETUS_MIN_SQRT), tx.pure.bool(false), tx.object('0x6'),
      ],
    });
    // Step 2: SUI → USDC via DeepBook
    const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const dbResult = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        suiFromCetus, zeroDEEP, tx.pure.u64(1), tx.object.clock(),
      ],
    });
    tx.transferObjects([dbResult[0], dbResult[1], dbResult[2], ikaDust, ikaCoin], tx.pure.address(walletAddress));
    return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'IKA', toSymbol: 'USDC', tx };
  }

  // Generic fallback: discover route via Bluefin aggregator, build PTB for single-hop swaps
  const AGG_URL = 'https://aggregator.api.sui-prod.bluefin.io';
  const AGG_SOURCES = 'deepbook_v3,bluefin,cetus,aftermath,flowx,flowx_v3,kriya,kriya_v3,turbos';

  // DEX configs for building PTBs from aggregator routes
  const DEX_CONFIGS: Record<string, { package: string; globalConfig: string; fn: string; coinArgs: 'coin' | 'balance' }> = {
    cetus:   { package: '0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d', globalConfig: '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f', fn: 'router::swap', coinArgs: 'coin' },
    bluefin: { package: BF_PACKAGE, globalConfig: BF_GLOBAL_CONFIG, fn: 'pool::swap', coinArgs: 'balance' },
  };

  try {
    const params = new URLSearchParams({ amount: String(amount), from: inputCoinType, to: outputCoinType, sources: AGG_SOURCES });
    const quoteRes = await fetch(`${AGG_URL}/v2/quote?${params}`);
    if (!quoteRes.ok) throw new Error('No route found');
    const quote = await quoteRes.json() as { routes?: Array<{ hops: Array<{ poolId: string; pool: { type: string; allTokens: Array<{ address: string }> }; tokenIn: string; tokenOut: string }> }> };

    // Use the first single-hop route if available
    const singleHop = quote.routes?.find(r => r.hops.length === 1);
    if (singleHop) {
      const hop = singleHop.hops[0];
      const dexType = hop.pool.type;
      const dex = DEX_CONFIGS[dexType];
      const [coinX, coinY] = hop.pool.allTokens.map(t => t.address);
      const swapXtoY = hop.tokenIn === coinX;

      if (dex) {
        const coins = await listCoinsOfType(transport, walletAddress, inputCoinType);
        if (!coins.length) throw new Error(`No ${inputCoinType.split('::').pop()} found`);
        const coinObj = tx.objectRef(coins[0]);
        if (coins.length > 1) tx.mergeCoins(coinObj, coins.slice(1).map(c => tx.objectRef(c)));
        const [coinForSwap] = tx.splitCoins(coinObj, [tx.pure.u64(amount)]);

        if (dex.coinArgs === 'coin') {
          // Cetus-style: takes Coin objects directly
          const [zeroCoin] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [outputCoinType] });
          const [coinValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [inputCoinType], arguments: [coinForSwap] });
          const [receiveA, receiveB] = tx.moveCall({
            target: `${dex.package}::${dex.fn}`,
            typeArguments: [coinX, coinY],
            arguments: [
              tx.object(dex.globalConfig), tx.object(hop.poolId),
              swapXtoY ? coinForSwap : zeroCoin, swapXtoY ? zeroCoin : coinForSwap,
              tx.pure.bool(swapXtoY), tx.pure.bool(true), coinValue,
              tx.pure.u128(swapXtoY ? BF_MIN_SQRT_PRICE : BF_MAX_SQRT_PRICE),
              tx.pure.bool(false), tx.object('0x6'),
            ],
          });
          tx.transferObjects([receiveA, receiveB, coinObj], tx.pure.address(walletAddress));
        } else {
          // Bluefin-style: takes Balance objects
          const [inBal] = tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: [inputCoinType], arguments: [coinForSwap] });
          const [zeroBal] = tx.moveCall({ target: '0x2::balance::zero', typeArguments: [outputCoinType] });
          const [balOutX, balOutY] = tx.moveCall({
            target: `${dex.package}::${dex.fn}`,
            typeArguments: [coinX, coinY],
            arguments: [
              tx.object('0x6'), tx.object(dex.globalConfig), tx.object(hop.poolId),
              swapXtoY ? inBal : zeroBal, swapXtoY ? zeroBal : inBal,
              tx.pure.bool(swapXtoY), tx.pure.bool(true), tx.pure.u64(amount), tx.pure.u64(0),
              tx.pure.u128(swapXtoY ? BF_MIN_SQRT_PRICE : BF_MAX_SQRT_PRICE),
            ],
          });
          const [coinOutX] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [coinX], arguments: [balOutX] });
          const [coinOutY] = tx.moveCall({ target: '0x2::coin::from_balance', typeArguments: [coinY], arguments: [balOutY] });
          tx.transferObjects([coinOutX, coinOutY, coinObj], tx.pure.address(walletAddress));
        }
        return { txBytes: await buildWithTx(tx, transport), fromSymbol: inputCoinType.split('::').pop()!, toSymbol: outputCoinType.split('::').pop()!, tx };
      }
    }
  } catch (e) {
    // Route discovery failed — fall through to error
    if (e instanceof Error && e.message !== 'No route found') throw e;
  }

  // ── iUSD two-hop: iUSD → USDC → target ──────────────────────────
  // Uses the seeded iUSD/USDC DeepBook pool as the first leg, then
  // routes USDC → SUI (or other target) via the existing pools.
  if (inputCoinType === IUSD_TYPE) {
    const iusdCoins = await listCoinsOfType(transport, walletAddress, IUSD_TYPE);
    if (!iusdCoins.length) throw new Error('No iUSD found');
    const totalIusd = iusdCoins.reduce((sum, c) => sum + c.balance, 0n);
    if (totalIusd < amount) throw new Error('Insufficient iUSD balance');
    const iusdCoin = tx.objectRef(iusdCoins[0]);
    if (iusdCoins.length > 1) tx.mergeCoins(iusdCoin, iusdCoins.slice(1).map(c => tx.objectRef(c)));
    const [iusdForSwap] = tx.splitCoins(iusdCoin, [tx.pure.u64(amount)]);

    // Pre-check iUSD/USDC pool liquidity so the user doesn't
    // send a $60 swap into a $10-deep pool. Query the pool's
    // BID-side USDC balance (rough proxy for available depth).
    let poolUsdcDepth = 0n;
    try {
      const poolBalRes = await transport.query({
        query: `query { object(address: "${DB_IUSD_USDC_POOL}") { asMoveObject { contents { json } } } }`,
      });
      // Pool's USDC vault balance is a rough depth indicator
      const poolJson = (poolBalRes.data as any)?.object?.asMoveObject?.contents?.json;
      if (poolJson) {
        // Deep look into the versioned inner is complex — use
        // a conservative fallback: assume pool depth is the
        // amount we seeded ($10). If it's been traded against,
        // this over-estimates slightly but slippage protection
        // catches the rest.
        poolUsdcDepth = 10_000_000n; // ~$10 USDC
      }
    } catch {}

    // iUSD is 9-dec, USDC is 6-dec. 1 iUSD ≈ 1 USDC at peg.
    // Expected USDC out ≈ iUSD_mist / 1000 (9dec → 6dec).
    const expectedUsdc = amount / 1000n;
    if (poolUsdcDepth > 0n && expectedUsdc > poolUsdcDepth * 2n) {
      throw new Error(`iUSD/USDC pool has ~$${Number(poolUsdcDepth) / 1e6} liquidity. Swap amount $${Number(amount) / 1e9} exceeds it. Send a smaller amount or seed more liquidity.`);
    }

    // Slippage: expect at least 90% of the 1:1 peg conversion
    const minUsdcOut = expectedUsdc * 90n / 100n;

    // Hop 1: iUSD → USDC
    const [zeroDeep1] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [iusdChange, usdcMid, deepChange1] = tx.moveCall({
      target: `${DB_PACKAGE}::pool::swap_exact_base_for_quote`,
      typeArguments: [IUSD_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_IUSD_USDC_POOL, initialSharedVersion: DB_IUSD_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
        iusdForSwap, zeroDeep1, tx.pure.u64(minUsdcOut), tx.object.clock(),
      ],
    });

    if (outputCoinType === USDC_TYPE) {
      tx.transferObjects([usdcMid, iusdChange, iusdCoin, deepChange1], tx.pure.address(walletAddress));
      return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'iUSD', toSymbol: 'USDC', tx };
    }

    // Hop 2: USDC → SUI (with slippage protection)
    if (outputCoinType === SUI_TYPE) {
      const [zeroDeep2] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const [suiOut, usdcChange2, deepChange2] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
        typeArguments: [SUI_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
          usdcMid, zeroDeep2, tx.pure.u64(1), tx.object.clock(),
        ],
      });
      tx.transferObjects([suiOut, iusdChange, iusdCoin, usdcChange2, deepChange1, deepChange2], tx.pure.address(walletAddress));
      return { txBytes: await buildWithTx(tx, transport), fromSymbol: 'iUSD', toSymbol: 'SUI', tx };
    }
  }

  throw new Error(`Swap from ${inputCoinType.split('::').pop()} to ${outputCoinType.split('::').pop()} is not supported`);
}

// ─── Multi-DEX NS Quote Racing ────────────────────────────────────────

interface NsQuoteResult {
  source: 'aftermath' | 'deepbook';
  /** Compose this route's swap into an existing Transaction. Returns the NS Coin result. */
  compose: (tx: InstanceType<typeof Transaction>, usdcCoin: any, walletAddress: string) => any;
}

/**
 * Race Aftermath aggregator vs direct DeepBook for USDC → NS.
 * Returns best route with a compose function to add the swap to a PTB.
 */
async function raceNsQuotes(usdcAmount: bigint): Promise<NsQuoteResult> {
  const NS_TYPE = suinsCfg().coins.NS.type;
  const USDC_TYPE = suinsCfg().coins.USDC.type;

  // DeepBook direct: always available, known-good
  const deepbookQuote: NsQuoteResult = {
    source: 'deepbook',
    compose: (tx, usdcCoin, walletAddress) => {
      const [zeroDEEP] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
      const [nsCoin, usdcChange, deepChange] = tx.moveCall({
        target: `${DB_PACKAGE}::pool::swap_exact_quote_for_base`,
        typeArguments: [NS_TYPE, USDC_TYPE],
        arguments: [
          tx.sharedObjectRef({ objectId: DB_NS_USDC_POOL, initialSharedVersion: DB_NS_USDC_POOL_INITIAL_SHARED_VERSION, mutable: true }),
          usdcCoin, zeroDEEP, tx.pure.u64(0), tx.object.clock(),
        ],
      });
      tx.transferObjects([usdcChange, deepChange], tx.pure.address(walletAddress));
      return nsCoin;
    },
  };

  // Try Aftermath aggregator — it races 15+ DEXes internally
  try {
    const { Aftermath } = await import('aftermath-ts-sdk');
    const af = new Aftermath('MAINNET');
    await af.init();
    const router = af.Router();

    const route = await router.getCompleteTradeRouteGivenAmountIn({
      coinInAmount: usdcAmount,
      coinInType: USDC_TYPE,
      coinOutType: NS_TYPE,
    });

    if (route && route.coinOut?.amount && BigInt(route.coinOut.amount) > 0n) {
      return {
        source: 'aftermath',
        compose: (tx, usdcCoin, walletAddress) => {
          const { coinOutId } = router.addTransactionForCompleteTradeRoute({
            tx,
            walletAddress,
            completeRoute: route,
            slippage: 0.02,
            coinInId: usdcCoin,
          });
          return coinOutId;
        },
      };
    }
  } catch {
    // Aftermath failed — fall back to DeepBook
  }

  return deepbookQuote;
}

// ─── Send tokens to an address ──────────────────────────────────────

export async function buildSendTx(
  senderAddress: string,
  recipientAddress: string,
  coinType: string,
  amount: bigint,
): Promise<Uint8Array & { tx?: InstanceType<typeof Transaction> }> {
  const sender = normalizeSuiAddress(senderAddress);
  const recipient = normalizeSuiAddress(recipientAddress);
  if (sender === recipient) throw new Error('Recipient matches sender');
  // USDC ≥ 0.01: Sui protocol fee-free transfer — no SUI needed (see gasless-send.ts).
  if (isGaslessStableSend(coinType, amount)) {
    return buildGaslessStableSendTx(sender, recipient, coinType, amount, grpcClient);
  }
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(sender);

  // Compare normalized: '0x2::sui::SUI' must take the gas-coin path too. Otherwise
  // the SUI coins become explicit inputs and gas selection finds only dust.
  if (normalizeStructTag(coinType) === SUI_TYPE) {
    // SUI: split from gas coin
    const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(amount)]);
    tx.transferObjects([coin], tx.pure.address(recipient));
  } else {
    // Other tokens: fetch coins, merge, split, transfer
    const coins = await listCoinsOfType(transport, sender, coinType);
    if (!coins.length) throw new Error('No coins found for this token');
    const totalBalance = coins.reduce((s, c) => s + c.balance, 0n);
    if (totalBalance < amount) throw new Error('Insufficient token balance');

    const primaryCoin = tx.objectRef(coins[0]);
    if (coins.length > 1) {
      tx.mergeCoins(primaryCoin, coins.slice(1).map(c => tx.objectRef(c)));
    }
    const [sendCoin] = tx.splitCoins(primaryCoin, [tx.pure.u64(amount)]);
    tx.transferObjects([sendCoin], tx.pure.address(recipient));
  }

  const bytes = await buildWithTx(tx, transport);
  return bytes;
}

/**
 * Send several coins to one recipient in a single transaction — used by the
 * menu's single-balance send (USDC first, then SUI) so liquid funds aren't
 * split into per-coin pots. SUI parts come from the gas coin.
 */
export async function buildSendMultiTx(
  senderAddress: string,
  recipientAddress: string,
  parts: Array<{ coinType: string; amount: bigint }>,
): Promise<Uint8Array & { tx?: InstanceType<typeof Transaction> }> {
  const sender = normalizeSuiAddress(senderAddress);
  const recipient = normalizeSuiAddress(recipientAddress);
  if (sender === recipient) throw new Error('Recipient matches sender');
  const live = parts.filter(p => p.amount > 0n);
  if (!live.length) throw new Error('Nothing to send');
  // A USDC-only send goes fee-free (no SUI needed); mixed USDC+SUI keeps the normal path.
  if (live.length === 1 && isGaslessStableSend(live[0].coinType, live[0].amount)) {
    return buildGaslessStableSendTx(sender, recipient, live[0].coinType, live[0].amount, grpcClient);
  }
  const transport = gqlClient;
  const tx = new Transaction();
  tx.setSender(sender);
  const out: ReturnType<typeof tx.splitCoins>[number][] = [];
  for (const part of live) {
    if (part.coinType === SUI_TYPE) {
      const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(part.amount)]);
      out.push(coin);
      continue;
    }
    const coins = await listCoinsOfType(transport, sender, part.coinType);
    const total = coins.reduce((s, c) => s + c.balance, 0n);
    if (!coins.length || total < part.amount) throw new Error('Insufficient token balance');
    const primary = tx.objectRef(coins[0]);
    if (coins.length > 1) tx.mergeCoins(primary, coins.slice(1).map(c => tx.objectRef(c)));
    const [coin] = tx.splitCoins(primary, [tx.pure.u64(part.amount)]);
    out.push(coin);
  }
  tx.transferObjects(out, tx.pure.address(recipient));
  return buildWithTx(tx, transport);
}

/**
 * Build a transaction that transfers a SuinsRegistration NFT to a recipient.
 * Looks up the NFT object ID from owned domains, then does transferObjects.
 */
export async function buildTransferNftTx(
  senderAddress: string,
  domain: string,
  recipientAddress: string,
): Promise<{ bytes: Uint8Array; tx: InstanceType<typeof Transaction> }> {
  const sender = normalizeSuiAddress(senderAddress);
  const recipient = normalizeSuiAddress(recipientAddress);
  if (sender === recipient) throw new Error('Recipient matches sender — cannot transfer to self');

  // Find the NFT object for this domain
  const owned = await fetchOwnedDomains(sender);
  const fullDomain = domain.endsWith('.sui') ? domain : `${domain}.sui`;
  const nft = owned.find(d => d.name === fullDomain && d.kind === 'nft');
  if (!nft) throw new Error(`No SuinsRegistration NFT found for ${fullDomain}`);
  if (nft.inKiosk) throw new Error(`${fullDomain} is listed in a kiosk — delist first`);

  const tx = new Transaction();
  tx.setSender(sender);
  tx.transferObjects(
    [tx.object(nft.objectId)],
    tx.pure.address(recipient),
  );

  maybeAppendRoster(tx);
  const bytes = await tx.build({ client: grpcClient as never });
  return { bytes, tx };
}
