// imbibed.eth universal usernames: `<name>.imbibed.eth` for passki users.
//
// Architecture (see docs/imbibed-subnames.md for the full write-up):
//
//   ENSv2 Universal Resolver
//     → finds imbibed.eth's resolver (no subregistry ⇒ wildcard, ENSIP-10)
//     → OffchainResolver 0x82a75f7b… reverts OffchainLookup (EIP-3668)
//     → wallet GETs passki.xyz/ens-resolver/{sender}/{data}.json
//     → this module answers from the ImbibedSubnames Durable Object
//     → ens-resolver.ts signs the answer with ENS_SIGNER_PRIVATE_KEY
//     → OffchainResolver.resolveWithProof checks the signer allowlist.
//
// Claims are free and need no Ethereum transaction: a signed-in passki user
// proves control of their Sui address with the existing `.SKI` owner proof,
// and the claim lands in the Durable Object. Brandon's one-time on-chain
// setup is two cheap calls (setUrl + setResolver); there is no per-name tx.
//
// Address records use ENSIP-9 binary encodings (what ENS clients and
// @ensdomains/address-encoder expect):
//   60  ETH → 20 raw bytes            0  BTC → scriptPubkey
//   501 SOL → 32 raw bytes (base58)   784 SUI → 32 raw bytes
//   0x80000000|chainId (ENSIP-11/19 EVM chains) → same 20 bytes as ETH.

import { base58, bech32, bech32m, createBase58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { bytesToHex, decodeAbiParameters, encodeAbiParameters, hexToBytes } from 'viem';

export const IMBIBED_PARENT = 'imbibed.eth';

/** The deployed OffchainResolver this namespace binds to (admin: invalid.eth). */
export const OFFCHAIN_RESOLVER = '0x82a75f7bf6a92207dc15b52fc266855382d8334d';
export const GATEWAY_URL = 'https://passki.xyz/ens-resolver/{sender}/{data}.json';
/** Default Atlas agent endpoint offered in the claim form. */
export const DEFAULT_ATLAS_ENDPOINT = 'https://atlas.imbibed.workers.dev';

/** Max names one Sui address may hold under imbibed.eth. */
export const MAX_NAMES_PER_OWNER = 3;

// Records imbibed.eth itself serves once its resolver moves to the gateway.
// They mirror what its ENSv2 PermissionedResolver returns today (read on
// mainnet 2026-12-02), so the parent's ETH/SOL addresses and its primary-name
// forward check keep working after `setResolver`.
export const IMBIBED_PARENT_RECORDS: Readonly<SubnameRecords> = Object.freeze({
  eth: '0x9e825c8db5758a7b888d281b83e28792233a3314',
  sol: 'GcSoPa7phzocVtZYy7NrWJVxnnbo6p8KTrztghKusNQr',
  text: Object.freeze({}) as Record<string, string>,
});

// Labels nobody can claim: protocol words, brand names, and look-alikes of
// the people and services behind the namespace.
const RESERVED = new Set([
  'admin', 'api', 'app', 'atlas', 'brave', 'brando', 'brandon', 'eth', 'ens',
  'guest', 'help', 'imbibed', 'ika', 'mail', 'official', 'passki', 'pay',
  'root', 'security', 'ski', 'sui', 'support', 'team', 'wallet', 'walrus', 'www',
]);

// ─── Labels ─────────────────────────────────────────────────────────

/**
 * Normalize a requested label, or return null if it can't be claimed.
 * ASCII-only on purpose: no IDNA/homoglyph surface (UTS-46 mixed scripts are
 * the classic ENS phishing vector), no punycode (`xn--`), 3–63 chars.
 */
export function normalizeLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase().replace(/\.imbibed\.eth$/, '');
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(s)) return null;
  if (s.slice(2, 4) === '--') return null;
  if (RESERVED.has(s)) return null;
  return s;
}

// ─── Records ────────────────────────────────────────────────────────

export interface SubnameRecords {
  sui?: string;
  eth?: string;
  btc?: string;
  sol?: string;
  text: Record<string, string>;
}

export interface SubnameEntry {
  label: string;
  owner: string; // normalized Sui address
  records: SubnameRecords;
  createdMs: number;
  updatedMs: number;
}

/** Text keys a user may set. `name`/`sui` are derived, not stored. */
export const TEXT_KEYS = {
  walrusBlob: 'xyz.walrus.blob',
  atlasEndpoint: 'xyz.atlas.endpoint',
  url: 'url',
  avatar: 'avatar',
  description: 'description',
} as const;
const ALLOWED_TEXT = new Set<string>(Object.values(TEXT_KEYS));

const btcBase58 = createBase58check(sha256);

/** BTC mainnet address → ENSIP-9 scriptPubkey bytes, or null. */
export function btcScriptPubkey(addr: string): Uint8Array | null {
  try {
    if (/^bc1/i.test(addr)) {
      const lower = addr.toLowerCase();
      if (lower !== addr && addr.toUpperCase() !== addr) return null; // mixed case
      let dec: { prefix: string; words: number[] };
      let version: number;
      try {
        dec = bech32.decode(lower as `${string}1${string}`);
        version = dec.words[0];
        if (version !== 0) return null; // v1+ must be bech32m
      } catch {
        dec = bech32m.decode(lower as `${string}1${string}`);
        version = dec.words[0];
        if (version === 0) return null;
      }
      if (dec.prefix !== 'bc' || version > 16) return null;
      const prog = bech32.fromWords(dec.words.slice(1));
      if (prog.length < 2 || prog.length > 40) return null;
      if (version === 0 && prog.length !== 20 && prog.length !== 32) return null;
      const out = new Uint8Array(2 + prog.length);
      out[0] = version === 0 ? 0x00 : 0x50 + version;
      out[1] = prog.length;
      out.set(prog, 2);
      return out;
    }
    const raw = btcBase58.decode(addr);
    if (raw.length !== 21) return null;
    const h = raw.slice(1);
    if (raw[0] === 0x00) return Uint8Array.from([0x76, 0xa9, 0x14, ...h, 0x88, 0xac]); // P2PKH
    if (raw[0] === 0x05) return Uint8Array.from([0xa9, 0x14, ...h, 0x87]); // P2SH
    return null;
  } catch {
    return null;
  }
}

function solBytes(addr: string): Uint8Array | null {
  try {
    const b = base58.decode(addr);
    return b.length === 32 ? b : null;
  } catch {
    return null;
  }
}

/** HTTPS URL on a DNS hostname: no credentials, no IP literals, no localhost. */
export function isSafeHttpsUrl(value: string, maxLen = 200): boolean {
  if (value.length > maxLen) return false;
  let u: URL;
  try { u = new URL(value); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!host.includes('.') || host.endsWith('.localhost') || host === 'localhost') return false;
  if (/^[0-9.]+$/.test(host) || host.startsWith('[')) return false;
  return true;
}

function cleanText(key: string, value: string): string {
  const v = value.trim();
  if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`${key}: control characters`);
  switch (key) {
    case TEXT_KEYS.walrusBlob:
      // Walrus blob IDs are 32 bytes, URL-safe base64 without padding.
      if (!/^[A-Za-z0-9_-]{43}$/.test(v)) throw new Error(`${key}: not a Walrus blob ID`);
      return v;
    case TEXT_KEYS.atlasEndpoint:
    case TEXT_KEYS.url:
      if (!isSafeHttpsUrl(v)) throw new Error(`${key}: must be an https URL on a DNS hostname`);
      return v;
    case TEXT_KEYS.avatar:
      if (!(isSafeHttpsUrl(v, 300) || /^ipfs:\/\/[A-Za-z0-9]{46,100}(\/[^\s]*)?$/.test(v) || /^eip155:\d+\/(erc721|erc1155):0x[0-9a-fA-F]{40}\/\d{1,78}$/.test(v))) {
        throw new Error(`${key}: must be https, ipfs:// or an eip155 NFT URI`);
      }
      return v;
    case TEXT_KEYS.description:
      if (v.length > 280) throw new Error(`${key}: at most 280 characters`);
      return v;
    default:
      throw new Error(`${key}: unsupported text key`);
  }
}

/**
 * Validate user-supplied records. The Sui record is always the claiming
 * account (coin type 784 = "who signed in"); chain addresses are the user's
 * Ika dWallet addresses, supplied by the client and format-checked here.
 * Throws with a user-readable message.
 */
export function validateRecords(owner: string, input: unknown): SubnameRecords {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out: SubnameRecords = { sui: normalizeSuiAddress(owner), text: {} };
  const str = (k: string): string | undefined => {
    const v = i[k];
    if (v === undefined || v === null || v === '') return undefined;
    if (typeof v !== 'string') throw new Error(`${k}: must be a string`);
    return v.trim();
  };
  const eth = str('eth');
  if (eth !== undefined) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(eth) || /^0x0{40}$/.test(eth)) throw new Error('eth: not an EVM address');
    out.eth = eth.toLowerCase();
  }
  const btc = str('btc');
  if (btc !== undefined) {
    if (!btcScriptPubkey(btc)) throw new Error('btc: not a Bitcoin mainnet address');
    out.btc = btc;
  }
  const sol = str('sol');
  if (sol !== undefined) {
    if (!solBytes(sol)) throw new Error('sol: not a Solana address');
    out.sol = sol;
  }
  const text = i.text;
  if (text !== undefined && text !== null) {
    if (typeof text !== 'object' || Array.isArray(text)) throw new Error('text: must be an object');
    for (const [k, v] of Object.entries(text as Record<string, unknown>)) {
      if (!ALLOWED_TEXT.has(k)) throw new Error(`${k}: unsupported text key`);
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string') throw new Error(`${k}: must be a string`);
      out.text[k] = cleanText(k, v);
    }
  }
  return out;
}

// ─── ENSIP-9 encoding ───────────────────────────────────────────────

export const COIN = { BTC: 0n, ETH: 60n, SOL: 501n, SUI: 784n } as const;

/** Raw address bytes for `coinType`, or null if the record is unset. */
export function addrBytesForCoin(r: SubnameRecords, coinType: bigint): Uint8Array | null {
  if (coinType === COIN.ETH || (coinType >= 0x80000000n && coinType <= 0xffffffffn)) {
    return r.eth ? hexToBytes(r.eth as `0x${string}`) : null;
  }
  if (coinType === COIN.BTC) return r.btc ? btcScriptPubkey(r.btc) : null;
  if (coinType === COIN.SOL) return r.sol ? solBytes(r.sol) : null;
  if (coinType === COIN.SUI) return r.sui ? hexToBytes(normalizeSuiAddress(r.sui) as `0x${string}`) : null;
  return null;
}

const SEL_ADDR = '0x3b3b57de';
const SEL_ADDR_COINTYPE = '0xf1cb7e06';
const SEL_TEXT = '0x59d1d43c';
const SEL_CONTENTHASH = '0xbc1c58d1';

/**
 * Answer one inner resolver call for a record set. `fullName` is used for the
 * `name` text key. Returns the ABI-encoded return value, or null for an
 * unsupported selector.
 */
export function answerInnerCall(r: SubnameRecords | null, fullName: string, inner: Uint8Array): Uint8Array | null {
  const sel = bytesToHex(inner.slice(0, 4)).toLowerCase();
  const args = bytesToHex(inner.slice(4));
  if (sel === SEL_ADDR) {
    const a = r?.eth ?? '0x0000000000000000000000000000000000000000';
    return hexToBytes(encodeAbiParameters([{ type: 'address' }], [a as `0x${string}`]));
  }
  if (sel === SEL_ADDR_COINTYPE) {
    const [, coinType] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], args) as [`0x${string}`, bigint];
    const b = r ? addrBytesForCoin(r, coinType) : null;
    return hexToBytes(encodeAbiParameters([{ type: 'bytes' }], [b ? bytesToHex(b) : '0x']));
  }
  if (sel === SEL_TEXT) {
    const [, key] = decodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }], args) as [`0x${string}`, string];
    let v = '';
    if (r) {
      if (key === 'name') v = fullName;
      else if (key === 'sui') v = r.sui ?? '';
      else v = r.text[key] ?? '';
    }
    return hexToBytes(encodeAbiParameters([{ type: 'string' }], [v]));
  }
  if (sel === SEL_CONTENTHASH) {
    return hexToBytes(encodeAbiParameters([{ type: 'bytes' }], ['0x']));
  }
  return null;
}

/** Minimal lookup surface the gateway needs (the Durable Object in prod). */
export interface SubnameLookup {
  get(label: string): Promise<SubnameEntry | null>;
}

/**
 * Resolve a name under imbibed.eth. `labels` is the decoded DNS name, e.g.
 * ['alice','imbibed','eth']. Returns the inner-call answer, or an error.
 */
export async function resolveImbibed(
  labels: string[],
  inner: Uint8Array,
  lookup: SubnameLookup,
): Promise<{ result: Uint8Array } | { error: string; status: number }> {
  const parent = labels.slice(-2).join('.');
  if (parent !== IMBIBED_PARENT) return { error: 'not under imbibed.eth', status: 400 };
  let records: SubnameRecords | null = null;
  if (labels.length === 2) {
    records = IMBIBED_PARENT_RECORDS as SubnameRecords;
  } else if (labels.length === 3) {
    const label = labels[0];
    const entry = /^[a-z0-9-]{1,63}$/.test(label) ? await lookup.get(label) : null;
    records = entry?.records ?? null;
  }
  // Deeper names (a.b.imbibed.eth) are not issued: answer "no record".
  const result = answerInnerCall(records, labels.join('.'), inner);
  if (!result) return { error: `unsupported inner selector ${bytesToHex(inner.slice(0, 4))}`, status: 400 };
  return { result };
}

// ─── Storage ────────────────────────────────────────────────────────

/** The slice of DurableObjectStorage the store uses (KV API). */
export interface KvStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export class SubnameStore {
  constructor(private readonly kv: KvStorage, private readonly now: () => number = Date.now) {}

  get(label: string): Promise<SubnameEntry | null> {
    return this.kv.get<SubnameEntry>(`label:${label}`).then((e) => e ?? null);
  }

  async byOwner(owner: string): Promise<SubnameEntry[]> {
    const labels = (await this.kv.get<string[]>(`owner:${normalizeSuiAddress(owner)}`)) ?? [];
    const out: SubnameEntry[] = [];
    for (const l of labels) {
      const e = await this.get(l);
      if (e) out.push(e);
    }
    return out;
  }

  /** Claim a free label, or update one the caller already owns. */
  async claim(label: string, owner: string, records: SubnameRecords): Promise<SubnameEntry> {
    const o = normalizeSuiAddress(owner);
    const existing = await this.get(label);
    if (existing && existing.owner !== o) throw new StoreError(409, 'name already claimed');
    const ownerKey = `owner:${o}`;
    const owned = (await this.kv.get<string[]>(ownerKey)) ?? [];
    if (!existing && owned.length >= MAX_NAMES_PER_OWNER) {
      throw new StoreError(403, `at most ${MAX_NAMES_PER_OWNER} names per account`);
    }
    const t = this.now();
    const entry: SubnameEntry = {
      label,
      owner: o,
      records: { ...records, sui: o },
      createdMs: existing?.createdMs ?? t,
      updatedMs: t,
    };
    await this.kv.put({
      [`label:${label}`]: entry,
      [ownerKey]: owned.includes(label) ? owned : [...owned, label],
    });
    return entry;
  }

  async release(label: string, owner: string): Promise<void> {
    const o = normalizeSuiAddress(owner);
    const existing = await this.get(label);
    if (!existing) throw new StoreError(404, 'name not claimed');
    if (existing.owner !== o) throw new StoreError(403, 'not your name');
    const ownerKey = `owner:${o}`;
    const owned = ((await this.kv.get<string[]>(ownerKey)) ?? []).filter((l) => l !== label);
    await this.kv.delete(`label:${label}`);
    await this.kv.put({ [ownerKey]: owned });
  }
}

export class StoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Public view of an entry. */
export function publicEntry(e: SubnameEntry) {
  return { name: `${e.label}.${IMBIBED_PARENT}`, label: e.label, owner: e.owner, records: e.records, createdMs: e.createdMs, updatedMs: e.updatedMs };
}

// ─── Durable Object ─────────────────────────────────────────────────
//
// Singleton (idFromName('imbibed.eth')). Internal routes only; the public
// HTTP surface (auth, validation) lives in the Worker handlers below.
//   GET  /get/<label>      GET /owner/<sui>
//   POST /claim {label, owner, records}   POST /release {label, owner}

interface DoState { storage: KvStorage }

export class ImbibedSubnames {
  private readonly store: SubnameStore;
  constructor(state: DoState, _env: unknown) {
    this.store = new SubnameStore(state.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      const g = url.pathname.match(/^\/get\/([a-z0-9-]{1,63})$/);
      if (request.method === 'GET' && g) {
        return Response.json({ entry: await this.store.get(g[1]) });
      }
      const o = url.pathname.match(/^\/owner\/(0x[0-9a-fA-F]{1,64})$/);
      if (request.method === 'GET' && o) {
        return Response.json({ entries: await this.store.byOwner(o[1]) });
      }
      if (request.method === 'POST' && url.pathname === '/claim') {
        const b = (await request.json()) as { label: string; owner: string; records: SubnameRecords };
        return Response.json({ entry: await this.store.claim(b.label, b.owner, b.records) });
      }
      if (request.method === 'POST' && url.pathname === '/release') {
        const b = (await request.json()) as { label: string; owner: string };
        await this.store.release(b.label, b.owner);
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    } catch (err) {
      if (err instanceof StoreError) return Response.json({ error: err.message }, { status: err.status });
      return Response.json({ error: 'internal error' }, { status: 500 });
    }
  }
}

// ─── Worker-side client + HTTP handlers ─────────────────────────────

interface DoNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

export function doClient(ns: DoNamespace) {
  const stub = ns.get(ns.idFromName(IMBIBED_PARENT));
  const call = async (path: string, body?: unknown) => {
    const r = await stub.fetch(`https://imbibed-subnames${path}`, body === undefined
      ? undefined
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await r.json()) as any;
    if (!r.ok) throw new StoreError(r.status, j?.error ?? 'error');
    return j;
  };
  return {
    get: async (label: string): Promise<SubnameEntry | null> => (await call(`/get/${label}`)).entry ?? null,
    byOwner: async (owner: string): Promise<SubnameEntry[]> => (await call(`/owner/${normalizeSuiAddress(owner)}`)).entries ?? [],
    claim: async (label: string, owner: string, records: SubnameRecords): Promise<SubnameEntry> => (await call('/claim', { label, owner, records })).entry,
    release: async (label: string, owner: string): Promise<void> => { await call('/release', { label, owner }); },
  };
}
export type SubnameClient = ReturnType<typeof doClient>;

export type ProofVerifier = (header: string | null, owner: string) => Promise<boolean>;

/** The one-time on-chain setup Brandon signs; served at /api/ens/imbibed/setup. */
export function setupPlan() {
  return {
    parent: IMBIBED_PARENT,
    resolver: OFFCHAIN_RESOLVER,
    gatewayUrl: GATEWAY_URL,
    steps: [
      {
        step: 1,
        chainId: 1,
        from: '0xa964b8b83290b60f27d57a8b9e07862ceb5e1bc1 (invalid.eth, OffchainResolver admin)',
        to: OFFCHAIN_RESOLVER,
        function: 'setUrl(string)',
        args: [GATEWAY_URL],
        value: '0',
        calldata: '0x252498a20000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000003468747470733a2f2f706173736b692e78797a2f656e732d7265736f6c7665722f7b73656e6465727d2f7b646174617d2e6a736f6e000000000000000000000000',
      },
      {
        step: 2,
        chainId: 1,
        from: '0x9e825c8db5758a7b888d281b83e28792233a3314 (imbibed.eth owner)',
        to: '0xf60aba43e1f7f3dab1186ff03b561401c9df85e2',
        contract: 'ENSv2 ETHRegistry',
        function: 'setResolver(uint256,address)',
        args: ['0xa2c356bf2fa87772fdf4c0e45dba530f0448d72bbf9e1af8b0cac19400000000', OFFCHAIN_RESOLVER],
        value: '0',
        calldata: '0xbc7b6d62a2c356bf2fa87772fdf4c0e45dba530f0448d72bbf9e1af8b0cac1940000000000000000000000000000000082a75f7bf6a92207dc15b52fc266855382d8334d',
      },
    ],
  };
}

type Json = (body: unknown, status?: number) => Response;

/** GET /api/ens/imbibed/name/:label — availability + public records. */
export async function handleGetName(rawLabel: string, client: SubnameClient, json: Json): Promise<Response> {
  const label = normalizeLabel(rawLabel);
  if (!label) return json({ name: `${String(rawLabel).toLowerCase()}.${IMBIBED_PARENT}`, available: false, reason: 'invalid or reserved' });
  const e = await client.get(label);
  return json(e ? { ...publicEntry(e), available: false } : { name: `${label}.${IMBIBED_PARENT}`, label, available: true });
}

/** GET /api/ens/imbibed/owner/:sui — names held by a Sui address. */
export async function handleGetOwner(owner: string, client: SubnameClient, json: Json): Promise<Response> {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(owner)) return json({ error: 'bad address' }, 400);
  return json({ owner: normalizeSuiAddress(owner), names: (await client.byOwner(owner)).map(publicEntry) });
}

/**
 * POST /api/ens/imbibed/claim  { owner, label, records }   (claim or update)
 * POST /api/ens/imbibed/release { owner, label }
 * Both need the `.SKI` owner proof for `owner` in x-ski-owner-proof.
 */
export async function handleWrite(
  kind: 'claim' | 'release',
  body: unknown,
  proofHeader: string | null,
  client: SubnameClient,
  verify: ProofVerifier,
  json: Json,
): Promise<Response> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof b.owner !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(b.owner)) return json({ error: 'owner: Sui address required' }, 400);
  const label = normalizeLabel(b.label);
  if (!label) return json({ error: 'label: 3-63 chars of a-z, 0-9 and inner hyphens; not reserved' }, 400);
  if (!(await verify(proofHeader, b.owner))) return json({ error: 'sign in with this Sui account first' }, 401);
  try {
    if (kind === 'release') {
      await client.release(label, b.owner);
      return json({ ok: true, name: `${label}.${IMBIBED_PARENT}` });
    }
    const records = validateRecords(b.owner, b.records);
    const e = await client.claim(label, b.owner, records);
    return json({ ok: true, ...publicEntry(e) });
  } catch (err) {
    if (err instanceof StoreError) return json({ error: err.message }, err.status);
    return json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
}
