// Multichain MVR (Move Registry) + ENS Universal Name contract registry.
//
// Extends Sui's official MVR developer UX (`@org/package`, `@org/package/2`,
// `org.sui/package`) across the main chains, anchored to ENS universal
// names (`pkg.org.eth`). Resolution is isomorphic (browser + Worker):
//
//   • Sui Move (SLIP-44 784) — official MVR REST
//     (`https://mainnet.mvr.mystenlabs.com/v1/resolution/...` and the
//     `/v1/resolution/bulk` POST) with ENSIP-9 coin type 784 + `mvr.sui`
//     text-record fallback.
//   • EVM (60) + ENSIP-11 L2 coin types (`0x80000000 | chainId`) for
//     Base, Arbitrum One, Optimism, and Polygon.
//   • Solana (501) program IDs and Bitcoin (0) treasury / Taproot /
//     P2WPKH addresses.
//   • MVR text records: `mvr.version`, `mvr.abi`, `mvr.idl`, `mvr.git`,
//     `mvr.walrus`.
//
// The register builder emits a single Public Resolver `multicall`
// (`setAddr` + `setText`) so a team can bind every chain under one
// ENS name in one transaction.
//
// MVR name format: https://docs.sui.io/sui-stack/mvr/move-registry
// ENSIP-9 / ENSIP-11 / ERC-3668 / ENSIP-10 Universal Resolver.

import { sha256 } from '@noble/hashes/sha2.js';
import { base58, bech32, bech32m } from '@scure/base';
import {
  concat,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddress,
  toHex,
  type Hex,
} from 'viem';
import { namehash as viemNamehash, normalize, packetToBytes } from 'viem/ens';

// ─── Well-known addresses & endpoints ────────────────────────────────

/** ENS Universal Resolver (mainnet vanity). Handles ENSIP-10 + CCIP-Read. */
export const ENS_UNIVERSAL_RESOLVER = '0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe' as const;

/** ENS Public Resolver (mainnet) — target of the register multicall. */
export const ENS_PUBLIC_RESOLVER = '0x231b0Ee14048e9dCcD1d247744d114a4EB5E8E63' as const;

/** Official Mysten public-good MVR resolvers. */
export const MVR_ENDPOINTS = {
  mainnet: 'https://mainnet.mvr.mystenlabs.com',
  testnet: 'https://testnet.mvr.mystenlabs.com',
} as const;

export type MvrNetwork = keyof typeof MVR_ENDPOINTS;

export const DEFAULT_ETH_RPCS = [
  'https://ethereum-rpc.publicnode.com',
  'https://rpc.ankr.com/eth',
] as const;

/**
 * Live Sui Testnet `personal_vault` package used as the worked example
 * in the register form (from arbuthnot-eth/brave-sui-usdc).
 */
export const EXAMPLE_SUI_PACKAGE_ID =
  '0xd101170585c7b0499365b55fbcad806365b86dcaee14692a9d704abd12bb454f';

export const EXAMPLE_ENS_NAME = 'personal-vault.whelm.eth';

// ─── Coin types ──────────────────────────────────────────────────────

/** SLIP-44 coin types used as ENSIP-9 record keys. */
export const SLIP44 = {
  BTC: 0,
  ETH: 60,
  SOL: 501,
  SUI: 784,
} as const;

/** ENSIP-11: coin types with the MSB set are EVM chain IDs. */
export const ENSIP11_MSB = 0x80000000;

/** Common EVM L2s we resolve by default (CAIP-2 chain id → name). */
export const EVM_L2_CHAINS = {
  optimism: 10,
  polygon: 137,
  base: 8453,
  arbitrum: 42161,
} as const;

export type EvmL2Name = keyof typeof EVM_L2_CHAINS;

export function evmChainIdToCoinType(chainId: number): number {
  if (!Number.isInteger(chainId) || chainId < 0 || chainId > 0x7fffffff) {
    throw new Error(`invalid EVM chain id: ${chainId}`);
  }
  return (ENSIP11_MSB | chainId) >>> 0;
}

export function coinTypeToEvmChainId(coinType: number): number {
  if (!isEnsip11CoinType(coinType)) {
    throw new Error(`coin type ${coinType} is not an ENSIP-11 EVM chain`);
  }
  return (0x7fffffff & coinType) >>> 0;
}

export function isEnsip11CoinType(coinType: number): boolean {
  return coinType >= ENSIP11_MSB && coinType <= 0xffffffff;
}

export const ENSIP11_COIN = {
  optimism: evmChainIdToCoinType(EVM_L2_CHAINS.optimism),
  polygon: evmChainIdToCoinType(EVM_L2_CHAINS.polygon),
  base: evmChainIdToCoinType(EVM_L2_CHAINS.base),
  arbitrum: evmChainIdToCoinType(EVM_L2_CHAINS.arbitrum),
} as const;

// ─── MVR text-record keys ────────────────────────────────────────────

export const MVR_TEXT_KEYS = [
  'mvr.version',
  'mvr.abi',
  'mvr.idl',
  'mvr.git',
  'mvr.walrus',
  'mvr.sui',
] as const;

export type MvrTextKey = (typeof MVR_TEXT_KEYS)[number];

// ─── Identifier parsing ──────────────────────────────────────────────

const MVR_AT = /^@([a-z0-9-]+)\/([a-z0-9_-]+)(?:\/v?(\d+))?$/i;
const MVR_SUI = /^([a-z0-9-]+)\.sui\/([a-z0-9_-]+)(?:\/v?(\d+))?$/i;
export type ParsedContractId = {
  kind: 'mvr' | 'ens';
  input: string;
  /** SuiNS / ENS org label (no `@`, no `.sui` / `.eth`). */
  org: string | null;
  /** Package / contract label. */
  package: string | null;
  /** Explicit on-chain version, or null for "latest". */
  version: number | null;
  /** Canonical MVR name (`@org/pkg` or `@org/pkg/2`), if derivable. */
  mvrName: string | null;
  /** Alternate MVR name (`org.sui/pkg`). */
  mvrAltName: string | null;
  /** ENS universal name (`pkg.org.eth` or `org.eth`). */
  ensName: string | null;
};

function canonicalMvr(org: string, pkg: string, version: number | null): {
  mvrName: string;
  mvrAltName: string;
  ensName: string;
} {
  const o = org.toLowerCase();
  const p = pkg.toLowerCase().replace(/_/g, '-');
  const suffix = version != null ? `/${version}` : '';
  return {
    mvrName: `@${o}/${pkg.toLowerCase()}${suffix}`,
    mvrAltName: `${o}.sui/${pkg.toLowerCase()}${suffix}`,
    ensName: `${p}.${o}.eth`,
  };
}

/**
 * Parse a canonical contract identifier.
 *
 * Accepts `@org/pkg`, `@org/pkg/2`, `@org/pkg/v2`, `org.sui/pkg`,
 * `pkg.org.eth`, and `org.eth`.
 */
export function parseContractIdentifier(raw: string): ParsedContractId {
  const input = raw.trim();
  if (!input) throw new Error('empty contract identifier');

  const at = input.match(MVR_AT);
  if (at) {
    const org = at[1].toLowerCase();
    const pkg = at[2].toLowerCase();
    const version = at[3] != null ? Number(at[3]) : null;
    const names = canonicalMvr(org, pkg, version);
    return { kind: 'mvr', input, org, package: pkg, version, ...names };
  }

  const sui = input.match(MVR_SUI);
  if (sui) {
    const org = sui[1].toLowerCase();
    const pkg = sui[2].toLowerCase();
    const version = sui[3] != null ? Number(sui[3]) : null;
    const names = canonicalMvr(org, pkg, version);
    return { kind: 'mvr', input, org, package: pkg, version, ...names };
  }

  // ENS — normalize ASCII / UTS-46 (viem throws on illegal names).
  let ensName: string;
  try {
    ensName = normalize(input.toLowerCase());
  } catch {
    throw new Error(`unrecognized contract identifier: ${input}`);
  }
  if (!ensName.includes('.') || ensName.startsWith('.') || ensName.endsWith('.')) {
    throw new Error(`unrecognized contract identifier: ${input}`);
  }
  const labels = ensName.split('.');
  for (const label of labels) {
    if (!label || label.length > 63) throw new Error(`invalid ENS label in ${input}`);
  }

  let org: string | null = null;
  let pkg: string | null = null;
  if (labels.length >= 2) {
    org = labels[labels.length - 2];
    if (labels.length >= 3) pkg = labels[labels.length - 3];
  }
  const names = org && pkg ? canonicalMvr(org, pkg, null) : { mvrName: null, mvrAltName: null };
  return {
    kind: 'ens',
    input,
    org,
    package: pkg,
    version: null,
    mvrName: names.mvrName,
    mvrAltName: names.mvrAltName,
    ensName,
  };
}

export function isLikelyContractIdentifier(raw: string): boolean {
  try {
    parseContractIdentifier(raw);
    return true;
  } catch {
    return false;
  }
}

// ─── ENS namehash / DNS wire encoding ────────────────────────────────

export function ensNamehash(name: string): Hex {
  return viemNamehash(normalize(name));
}

/** RFC-1035 / ENSIP-10 DNS wire encoding of an ENS name. */
export function dnsEncode(name: string): Hex {
  return toHex(packetToBytes(normalize(name)));
}

/** EIP-137 namehash, exported under the conventional name. */
export { ensNamehash as namehash };

// ─── Address encode / decode per coin type ───────────────────────────

function hexToBytes(hex: string): Uint8Array {
  const s = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) throw new Error(`invalid hex: ${hex}`);
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  return toHex(bytes);
}

function isZeroBytes(data: Uint8Array): boolean {
  return data.length === 0 || data.every((b) => b === 0);
}

export function normalizeSuiAddress(address: string): Hex {
  const hex = address.trim().toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{1,64}$/.test(hex)) throw new Error(`invalid Sui address: ${address}`);
  return `0x${hex.padStart(64, '0')}`;
}

export function encodeAddressForCoinType(coinType: number, address: string): Hex {
  return bytesToHex(addressBytesForCoinType(coinType, address));
}

export function addressBytesForCoinType(coinType: number, address: string): Uint8Array {
  if (coinType === SLIP44.ETH || isEnsip11CoinType(coinType)) {
    if (!isAddress(address, { strict: false })) throw new Error(`invalid EVM address: ${address}`);
    return hexToBytes(getAddress(address).toLowerCase());
  }
  if (coinType === SLIP44.SUI) {
    return hexToBytes(normalizeSuiAddress(address));
  }
  if (coinType === SLIP44.SOL) {
    const bytes = base58.decode(address.trim());
    if (bytes.length !== 32) throw new Error('Solana program IDs must be 32 bytes');
    return bytes;
  }
  if (coinType === SLIP44.BTC) {
    return encodeBtcScriptPubKey(address);
  }
  throw new Error(`unsupported coin type ${coinType}`);
}

export function decodeAddressForCoinType(coinType: number, data: Hex | Uint8Array): string | null {
  const bytes = typeof data === 'string' ? hexToBytes(data) : data;
  if (isZeroBytes(bytes)) return null;
  if (coinType === SLIP44.ETH || isEnsip11CoinType(coinType)) {
    const evm = bytes.length === 20 ? bytes
      : bytes.length === 32 && bytes.slice(0, 12).every((b) => b === 0) ? bytes.slice(12)
      : bytes;
    if (evm.length !== 20) throw new Error('EVM coin type expects 20 bytes');
    if (isZeroBytes(evm)) return null;
    return getAddress(bytesToHex(evm));
  }
  if (coinType === SLIP44.SUI) {
    const sui = bytes.length === 32 ? bytes
      : bytes.length === 64 && bytes.slice(0, 32).every((b) => b === 0) ? bytes.slice(32)
      : bytes;
    if (sui.length !== 32) throw new Error('Sui coin type 784 expects 32 bytes');
    if (isZeroBytes(sui)) return null;
    return normalizeSuiAddress(bytesToHex(sui));
  }
  if (coinType === SLIP44.SOL) {
    if (bytes.length !== 32) throw new Error('Solana coin type 501 expects 32 bytes');
    return base58.encode(bytes);
  }
  if (coinType === SLIP44.BTC) {
    return decodeBtcScriptPubKey(bytes);
  }
  throw new Error(`unsupported coin type ${coinType}`);
}

function base58CheckDecode(address: string): Uint8Array {
  const full = base58.decode(address);
  if (full.length < 5) throw new Error('invalid base58check address');
  const payload = full.slice(0, -4);
  const checksum = full.slice(-4);
  const expect = sha256(sha256(payload)).slice(0, 4);
  if (!checksum.every((b, i) => b === expect[i])) throw new Error('bad base58check checksum');
  return payload;
}

function base58CheckEncode(payload: Uint8Array): string {
  const checksum = sha256(sha256(payload)).slice(0, 4);
  const full = new Uint8Array(payload.length + 4);
  full.set(payload);
  full.set(checksum, payload.length);
  return base58.encode(full);
}

function decodeWitness(address: string): { version: number; program: Uint8Array } {
  const lower = address.toLowerCase();
  const decoder = lower.startsWith('bc1p') || lower.startsWith('tb1p') ? bech32m : bech32;
  const { prefix, words } = decoder.decode(address as `${string}1${string}`);
  if (prefix !== 'bc' && prefix !== 'tb') throw new Error(`unexpected bech32 prefix: ${prefix}`);
  const version = words[0];
  const program = decoder.fromWords(words.slice(1));
  return { version, program };
}

/** ENSIP-9 coin type 0 stores a Bitcoin scriptPubKey. */
export function encodeBtcScriptPubKey(address: string): Uint8Array {
  const trimmed = address.trim();
  if (trimmed.toLowerCase().startsWith('bc1') || trimmed.toLowerCase().startsWith('tb1')) {
    const { version, program } = decodeWitness(trimmed);
    if (version === 0 && program.length === 20) return Uint8Array.of(0x00, 0x14, ...program);
    if (version === 0 && program.length === 32) return Uint8Array.of(0x00, 0x20, ...program);
    if (version === 1 && program.length === 32) return Uint8Array.of(0x51, 0x20, ...program);
    throw new Error('unsupported Bitcoin witness program');
  }
  if (/^[13]/.test(trimmed)) {
    const payload = base58CheckDecode(trimmed);
    if (payload[0] === 0x00 && payload.length === 21) {
      return Uint8Array.of(0x76, 0xa9, 0x14, ...payload.slice(1), 0x88, 0xac);
    }
    if (payload[0] === 0x05 && payload.length === 21) {
      return Uint8Array.of(0xa9, 0x14, ...payload.slice(1), 0x87);
    }
  }
  throw new Error(`unrecognized Bitcoin address: ${address}`);
}

export function decodeBtcScriptPubKey(data: Uint8Array): string | null {
  if (isZeroBytes(data)) return null;
  if (data.length === 22 && data[0] === 0x00 && data[1] === 0x14) {
    return bech32.encode('bc', [0, ...bech32.toWords(data.slice(2))]);
  }
  if (data.length === 34 && data[0] === 0x00 && data[1] === 0x20) {
    return bech32.encode('bc', [0, ...bech32.toWords(data.slice(2))]);
  }
  if (data.length === 34 && data[0] === 0x51 && data[1] === 0x20) {
    return bech32m.encode('bc', [1, ...bech32m.toWords(data.slice(2))]);
  }
  if (data.length === 25 && data[0] === 0x76 && data[1] === 0xa9 && data[2] === 0x14 && data[23] === 0x88 && data[24] === 0xac) {
    return base58CheckEncode(Uint8Array.of(0x00, ...data.slice(3, 23)));
  }
  if (data.length === 23 && data[0] === 0xa9 && data[1] === 0x14 && data[22] === 0x87) {
    return base58CheckEncode(Uint8Array.of(0x05, ...data.slice(2, 22)));
  }
  if (data.length === 20) {
    return bech32.encode('bc', [0, ...bech32.toWords(data)]);
  }
  throw new Error('unrecognized Bitcoin coin-type encoding');
}

// ─── Public Resolver multicall builder ───────────────────────────────

const PUBLIC_RESOLVER_ABI = [
  {
    name: 'setAddr',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'coinType', type: 'uint256' },
      { name: 'a', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    name: 'setText',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'key', type: 'string' },
      { name: 'value', type: 'string' },
    ],
    outputs: [],
  },
  {
    name: 'multicall',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'data', type: 'bytes[]' }],
    outputs: [{ name: 'results', type: 'bytes[]' }],
  },
] as const;

export function encodeSetAddr(node: Hex, coinType: number, addressBytes: Hex | Uint8Array): Hex {
  const a = typeof addressBytes === 'string' ? addressBytes : bytesToHex(addressBytes);
  return encodeFunctionData({
    abi: PUBLIC_RESOLVER_ABI,
    functionName: 'setAddr',
    args: [node, BigInt(coinType), a],
  });
}

export function encodeSetText(node: Hex, key: string, value: string): Hex {
  return encodeFunctionData({
    abi: PUBLIC_RESOLVER_ABI,
    functionName: 'setText',
    args: [node, key, value],
  });
}

export function encodeMulticall(calls: Hex[]): Hex {
  if (calls.length === 0) throw new Error('multicall requires at least one inner call');
  return encodeFunctionData({
    abi: PUBLIC_RESOLVER_ABI,
    functionName: 'multicall',
    args: [calls],
  });
}

export interface RegisterContractInput {
  ensName: string;
  suiPackageId?: string;
  evm?: Partial<Record<'eth' | EvmL2Name, string>>;
  solanaProgramId?: string;
  btcAddress?: string;
  texts?: {
    version?: string;
    abi?: string;
    idl?: string;
    git?: string;
    walrus?: string;
  };
}

export interface RegisterCall {
  method: 'setAddr' | 'setText';
  coinType?: number;
  key?: string;
  value?: string;
  calldata: Hex;
}

export interface RegisterContractPayload {
  ensName: string;
  node: Hex;
  to: typeof ENS_PUBLIC_RESOLVER;
  data: Hex;
  calls: RegisterCall[];
  description: string;
}

/**
 * Build the exact Public Resolver `multicall(setAddr + setText)` payload
 * that binds a contract team's Sui Move package, EVM addresses, Solana
 * program ID, version, and Walrus ABI/IDL blob under one ENS name.
 */
export function buildRegisterContractRecord(input: RegisterContractInput): RegisterContractPayload {
  const ensName = normalize(input.ensName.trim().toLowerCase());
  const node = ensNamehash(ensName);
  const calls: RegisterCall[] = [];

  const pushAddr = (coinType: number, addr: string | undefined, label: string) => {
    if (!addr || !addr.trim()) return;
    const bytes = addressBytesForCoinType(coinType, addr.trim());
    const calldata = encodeSetAddr(node, coinType, bytes);
    calls.push({ method: 'setAddr', coinType, value: addr.trim(), calldata });
  };

  pushAddr(SLIP44.SUI, input.suiPackageId, 'sui');
  pushAddr(SLIP44.ETH, input.evm?.eth, 'eth');
  pushAddr(ENSIP11_COIN.base, input.evm?.base, 'base');
  pushAddr(ENSIP11_COIN.arbitrum, input.evm?.arbitrum, 'arbitrum');
  pushAddr(ENSIP11_COIN.optimism, input.evm?.optimism, 'optimism');
  pushAddr(ENSIP11_COIN.polygon, input.evm?.polygon, 'polygon');
  pushAddr(SLIP44.SOL, input.solanaProgramId, 'sol');
  pushAddr(SLIP44.BTC, input.btcAddress, 'btc');

  const textMap: Array<[MvrTextKey, string | undefined]> = [
    ['mvr.version', input.texts?.version],
    ['mvr.abi', input.texts?.abi],
    ['mvr.idl', input.texts?.idl],
    ['mvr.git', input.texts?.git],
    ['mvr.walrus', input.texts?.walrus],
  ];
  if (input.suiPackageId?.trim()) {
    textMap.push(['mvr.sui', normalizeSuiAddress(input.suiPackageId)]);
  }
  for (const [key, value] of textMap) {
    if (!value || !value.trim()) continue;
    const calldata = encodeSetText(node, key, value.trim());
    calls.push({ method: 'setText', key, value: value.trim(), calldata });
  }

  if (calls.length === 0) throw new Error('no records to publish');

  return {
    ensName,
    node,
    to: ENS_PUBLIC_RESOLVER,
    data: encodeMulticall(calls.map((c) => c.calldata)),
    calls,
    description:
      `Set ${calls.length} record${calls.length === 1 ? '' : 's'} on ${ensName} ` +
      `via Public Resolver multicall (setAddr + setText).`,
  };
}

export const EXAMPLE_REGISTER_INPUT: RegisterContractInput = {
  ensName: EXAMPLE_ENS_NAME,
  suiPackageId: EXAMPLE_SUI_PACKAGE_ID,
  texts: {
    version: '1',
    git: 'https://github.com/arbuthnot-eth/brave-sui-usdc',
  },
};

// ─── MVR REST resolution ─────────────────────────────────────────────

export type FetchLike = typeof fetch;

export interface ResolveMvrResult {
  name: string;
  packageId: Hex;
  network: MvrNetwork;
}

function mvrPathName(name: string): string {
  // Official GET is `/v1/resolution/@org/pkg` (or versioned `@org/pkg/2`).
  // Canonicalize through the parser so caller-supplied `..` / extra
  // slashes cannot path-traverse the MVR endpoint.
  const parsed = parseContractIdentifier(name);
  if (!parsed.mvrName) throw new Error(`not an MVR package name: ${name}`);
  return parsed.mvrName.replace(/^@/, '%40');
}

export async function resolveMvrName(
  name: string,
  opts?: { network?: MvrNetwork; fetch?: FetchLike },
): Promise<ResolveMvrResult | null> {
  const network = opts?.network ?? 'mainnet';
  const fetcher = opts?.fetch ?? fetch;
  const base = MVR_ENDPOINTS[network];
  const url = `${base}/v1/resolution/${mvrPathName(name)}`;
  const res = await fetcher(url, { method: 'GET', headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MVR ${network} ${res.status} for ${name}`);
  const body = await res.json() as { package_id?: string };
  if (!body?.package_id) return null;
  return { name, packageId: normalizeSuiAddress(body.package_id), network };
}

export async function resolveMvrNamesBulk(
  names: string[],
  opts?: { network?: MvrNetwork; fetch?: FetchLike },
): Promise<Map<string, Hex>> {
  const out = new Map<string, Hex>();
  if (names.length === 0) return out;
  const network = opts?.network ?? 'mainnet';
  const fetcher = opts?.fetch ?? fetch;
  const canonical = names.map((n) => {
    const parsed = parseContractIdentifier(n);
    if (!parsed.mvrName) throw new Error(`not an MVR package name: ${n}`);
    return parsed.mvrName;
  });
  const res = await fetcher(`${MVR_ENDPOINTS[network]}/v1/resolution/bulk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ names: canonical }),
  });
  if (!res.ok) throw new Error(`MVR bulk ${network} ${res.status}`);
  const body = await res.json() as { resolution?: Record<string, { package_id?: string }> };
  for (const [key, value] of Object.entries(body.resolution ?? {})) {
    if (value?.package_id) out.set(key, normalizeSuiAddress(value.package_id));
  }
  // Also index the caller's original aliases (e.g. org.sui/pkg → @org/pkg).
  for (let i = 0; i < names.length; i++) {
    const id = out.get(canonical[i]);
    if (id && names[i] !== canonical[i]) out.set(names[i], id);
  }
  return out;
}

// ─── ENS Universal Resolver + ERC-3668 CCIP-Read ─────────────────────

const RESOLVE_ABI = [
  {
    name: 'resolve',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'name', type: 'bytes' },
      { name: 'data', type: 'bytes' },
    ],
    outputs: [
      { name: 'result', type: 'bytes' },
      { name: 'resolver', type: 'address' },
    ],
  },
] as const;

const ADDR_COIN_ABI = [
  {
    name: 'addr',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'coinType', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bytes' }],
  },
] as const;

const TEXT_ABI = [
  {
    name: 'text',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'key', type: 'string' },
    ],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

const OFFCHAIN_LOOKUP_ABI = [
  {
    type: 'error',
    name: 'OffchainLookup',
    inputs: [
      { name: 'sender', type: 'address' },
      { name: 'urls', type: 'string[]' },
      { name: 'callData', type: 'bytes' },
      { name: 'callbackFunction', type: 'bytes4' },
      { name: 'extraData', type: 'bytes' },
    ],
  },
] as const;

export type EthCallFn = (to: string, data: Hex) => Promise<Hex>;

export interface EnsResolveDeps {
  ethCall?: EthCallFn;
  fetch?: FetchLike;
  rpcUrls?: readonly string[];
  universalResolver?: `0x${string}`;
}

function extractRevertData(error: unknown): Hex | null {
  const walk = (value: unknown, depth = 0): Hex | null => {
    if (depth > 6 || value == null) return null;
    if (typeof value === 'string') {
      const m = value.match(/0x[0-9a-fA-F]{8,}/);
      return m ? (m[0] as Hex) : null;
    }
    if (typeof value === 'object') {
      const rec = value as Record<string, unknown>;
      for (const key of ['data', 'message', 'cause', 'error']) {
        const found = walk(rec[key], depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(error);
}

async function defaultEthCall(to: string, data: Hex, rpcUrls: readonly string[]): Promise<Hex> {
  let lastErr: unknown;
  for (const url of rpcUrls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
      });
      const body = await res.json() as { result?: string; error?: { data?: unknown; message?: string } };
      if (body.result && body.result !== '0x') return body.result as Hex;
      if (body.error) {
        const revert = extractRevertData(body.error);
        if (revert) {
          const err = new Error(body.error.message ?? 'eth_call reverted');
          (err as Error & { data: Hex }).data = revert;
          throw err;
        }
        throw new Error(body.error.message ?? `eth_call failed at ${url}`);
      }
      if (body.result === '0x') return '0x';
    } catch (err) {
      lastErr = err;
      if ((err as Error & { data?: Hex }).data) throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('all Ethereum RPCs failed');
}

function isOffchainLookup(data: Hex | null): boolean {
  return !!data && data.slice(0, 10).toLowerCase() === '0x556f1830';
}

/**
 * ERC-3668 gateways must be HTTPS with a DNS hostname. Credentials,
 * localhost, and bare IP literals are rejected so a malicious
 * OffchainLookup cannot steer the Worker resolver at an internal
 * address (SSRF). Placeholders `{sender}` / `{data}` are stubbed
 * before parsing so templates can be checked before substitution.
 */
export function isSafeCcipGatewayUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const stubbed = trimmed
      .replaceAll('{sender}', `0x${'11'.repeat(20)}`)
      .replaceAll('{data}', '0x00');
    const parsed = new URL(stubbed);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    // Reject IPv4 / IPv6 literals (hostname IPv6 is reported without brackets).
    if (host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function ccipLookup(
  revertData: Hex,
  expectedSender: string,
  fetcher: FetchLike,
  ethCall: EthCallFn,
  hops = 0,
): Promise<Hex> {
  if (hops > 2) throw new Error('CCIP-Read hop limit exceeded');
  const decoded = decodeErrorResult({ abi: OFFCHAIN_LOOKUP_ABI, data: revertData });
  const [sender, urls, callData, callbackFunction, extraData] = decoded.args;
  if (sender.toLowerCase() !== expectedSender.toLowerCase()) {
    throw new Error('OffchainLookup sender does not match the called contract');
  }
  let lastErr: unknown;
  for (const template of urls) {
    if (!isSafeCcipGatewayUrl(template)) continue;
    try {
      const usesPath = template.includes('{data}');
      const url = template
        .replaceAll('{sender}', sender)
        .replaceAll('{data}', callData);
      if (!isSafeCcipGatewayUrl(url)) continue;
      const res = usesPath
        ? await fetcher(url, { method: 'GET', headers: { accept: 'application/json' } })
        : await fetcher(template, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sender, data: callData }),
          });
      if (!res.ok) throw new Error(`CCIP gateway ${res.status}`);
      const body = await res.json() as { data?: string };
      if (!body?.data || !body.data.startsWith('0x')) throw new Error('CCIP gateway missing data');
      const callbackData = concat([callbackFunction, encodeAbiParameters(
        [{ type: 'bytes' }, { type: 'bytes' }],
        [body.data as Hex, extraData],
      )]);
      try {
        return await ethCall(sender, callbackData);
      } catch (err) {
        const nested = (err as Error & { data?: Hex }).data ?? extractRevertData(err);
        if (nested && isOffchainLookup(nested)) {
          return await ccipLookup(nested, sender, fetcher, ethCall, hops + 1);
        }
        throw err;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('all CCIP-Read gateways failed');
}

async function universalResolve(
  ensName: string,
  innerData: Hex,
  deps: EnsResolveDeps,
): Promise<{ result: Hex; resolver: string }> {
  const resolverAddr = deps.universalResolver ?? ENS_UNIVERSAL_RESOLVER;
  const callData = encodeFunctionData({
    abi: RESOLVE_ABI,
    functionName: 'resolve',
    args: [dnsEncode(ensName), innerData],
  });
  const rpcUrls = deps.rpcUrls ?? DEFAULT_ETH_RPCS;
  const ethCall: EthCallFn = deps.ethCall ?? ((to, data) => defaultEthCall(to, data, rpcUrls));
  const fetcher = deps.fetch ?? fetch;

  let raw: Hex;
  try {
    raw = await ethCall(resolverAddr, callData);
  } catch (err) {
    const revert = (err as Error & { data?: Hex }).data ?? extractRevertData(err);
    if (revert && isOffchainLookup(revert)) {
      raw = await ccipLookup(revert, resolverAddr, fetcher, ethCall);
    } else {
      throw err;
    }
  }
  if (!raw || raw === '0x') return { result: '0x', resolver: '0x0000000000000000000000000000000000000000' };
  const [result, resolver] = decodeAbiParameters(
    [{ type: 'bytes' }, { type: 'address' }],
    raw,
  );
  return { result: result as Hex, resolver };
}

export async function resolveEnsAddr(
  ensName: string,
  coinType: number,
  deps: EnsResolveDeps = {},
): Promise<{ address: string | null; resolver: string }> {
  const node = ensNamehash(ensName);
  const inner = encodeFunctionData({
    abi: ADDR_COIN_ABI,
    functionName: 'addr',
    args: [node, BigInt(coinType)],
  });
  try {
    const { result, resolver } = await universalResolve(ensName, inner, deps);
    if (!result || result === '0x') return { address: null, resolver };
    const [raw] = decodeAbiParameters([{ type: 'bytes' }], result);
    const address = decodeAddressForCoinType(coinType, raw as Hex);
    return { address, resolver };
  } catch {
    return { address: null, resolver: ENS_UNIVERSAL_RESOLVER };
  }
}

export async function resolveEnsText(
  ensName: string,
  key: string,
  deps: EnsResolveDeps = {},
): Promise<{ value: string | null; resolver: string }> {
  const node = ensNamehash(ensName);
  const inner = encodeFunctionData({
    abi: TEXT_ABI,
    functionName: 'text',
    args: [node, key],
  });
  try {
    const { result, resolver } = await universalResolve(ensName, inner, deps);
    if (!result || result === '0x') return { value: null, resolver };
    const [value] = decodeAbiParameters([{ type: 'string' }], result);
    return { value: value && value.length > 0 ? value : null, resolver };
  } catch {
    return { value: null, resolver: ENS_UNIVERSAL_RESOLVER };
  }
}

// ─── Combined multichain resolution ──────────────────────────────────

export interface ResolvedAddress {
  address: string;
  coinType: number;
  source: 'mvr' | 'ens' | 'ens-text';
  network?: MvrNetwork;
}

export interface MultichainResolution {
  query: string;
  parsed: ParsedContractId;
  ensName: string | null;
  mvrName: string | null;
  version: string | null;
  addresses: {
    sui?: ResolvedAddress;
    eth?: ResolvedAddress;
    base?: ResolvedAddress;
    arbitrum?: ResolvedAddress;
    optimism?: ResolvedAddress;
    polygon?: ResolvedAddress;
    sol?: ResolvedAddress;
    btc?: ResolvedAddress;
  };
  /** Alternate Sui IDs when MVR and ENS disagree. */
  suiAlternates: ResolvedAddress[];
  texts: Partial<Record<MvrTextKey, string>>;
  resolver: string | null;
  errors: string[];
}

export interface ResolveContractOptions extends EnsResolveDeps {
  network?: MvrNetwork;
  /** Also try the opposite network when MVR mainnet misses. Default true. */
  tryBothMvrNetworks?: boolean;
}

const CHAIN_COINS: Array<{ key: keyof MultichainResolution['addresses']; coinType: number }> = [
  { key: 'eth', coinType: SLIP44.ETH },
  { key: 'base', coinType: ENSIP11_COIN.base },
  { key: 'arbitrum', coinType: ENSIP11_COIN.arbitrum },
  { key: 'optimism', coinType: ENSIP11_COIN.optimism },
  { key: 'polygon', coinType: ENSIP11_COIN.polygon },
  { key: 'sol', coinType: SLIP44.SOL },
  { key: 'btc', coinType: SLIP44.BTC },
  { key: 'sui', coinType: SLIP44.SUI },
];

export async function resolveMultichainContract(
  query: string,
  opts: ResolveContractOptions = {},
): Promise<MultichainResolution> {
  const parsed = parseContractIdentifier(query);
  const errors: string[] = [];
  const texts: Partial<Record<MvrTextKey, string>> = {};
  const addresses: MultichainResolution['addresses'] = {};
  const suiAlternates: ResolvedAddress[] = [];
  let resolver: string | null = null;
  let version: string | null = parsed.version != null ? String(parsed.version) : null;

  const mvrNames = [parsed.mvrName, parsed.mvrAltName].filter((n, i, a): n is string => !!n && a.indexOf(n) === i);
  const networks: MvrNetwork[] = opts.network
    ? [opts.network]
    : opts.tryBothMvrNetworks === false
      ? ['mainnet']
      : ['mainnet', 'testnet'];

  const mvrJobs = mvrNames.flatMap((name) => networks.map(async (network) => {
    try {
      return await resolveMvrName(name, { network, fetch: opts.fetch });
    } catch (err) {
      errors.push(`MVR ${network} ${name}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }));

  const ensJobs = parsed.ensName
    ? [
        ...CHAIN_COINS.map(async ({ key, coinType }) => {
          const r = await resolveEnsAddr(parsed.ensName!, coinType, opts);
          if (r.resolver && r.resolver !== '0x0000000000000000000000000000000000000000') resolver = r.resolver;
          return { key, coinType, address: r.address };
        }),
        ...MVR_TEXT_KEYS.map(async (key) => {
          const r = await resolveEnsText(parsed.ensName!, key, opts);
          if (r.resolver && r.resolver !== '0x0000000000000000000000000000000000000000') resolver = r.resolver;
          return { key, value: r.value };
        }),
      ]
    : [];

  const [mvrResults, ensSettled] = await Promise.all([
    Promise.all(mvrJobs),
    Promise.all(ensJobs),
  ]);

  for (const item of ensSettled) {
    if (!item) continue;
    if ('key' in item && 'value' in item) {
      if (item.value) texts[item.key as MvrTextKey] = item.value;
    } else if ('address' in item && item.address) {
      const rec: ResolvedAddress = { address: item.address, coinType: item.coinType, source: 'ens' };
      if (item.key === 'sui') suiAlternates.push(rec);
      else addresses[item.key] = rec;
    }
  }

  // Prefer official MVR for the Sui package ID; keep ENS 784 / mvr.sui as fallbacks.
  const mvrHits = mvrResults.filter((r): r is ResolveMvrResult => !!r);
  if (mvrHits.length > 0) {
    const preferred = mvrHits.find((h) => h.network === (opts.network ?? 'mainnet')) ?? mvrHits[0];
    addresses.sui = {
      address: preferred.packageId,
      coinType: SLIP44.SUI,
      source: 'mvr',
      network: preferred.network,
    };
    for (const hit of mvrHits) {
      if (hit.packageId !== preferred.packageId || hit.network !== preferred.network) {
        suiAlternates.push({
          address: hit.packageId,
          coinType: SLIP44.SUI,
          source: 'mvr',
          network: hit.network,
        });
      }
    }
  }

  const ensSui = suiAlternates.find((a) => a.source === 'ens');
  if (!addresses.sui && ensSui) {
    addresses.sui = ensSui;
  } else if (addresses.sui && ensSui && ensSui.address !== addresses.sui.address) {
    // keep as alternate
  } else if (ensSui && addresses.sui && ensSui.address === addresses.sui.address) {
    const idx = suiAlternates.indexOf(ensSui);
    if (idx >= 0) suiAlternates.splice(idx, 1);
  }

  if (!addresses.sui && texts['mvr.sui']) {
    try {
      addresses.sui = {
        address: normalizeSuiAddress(texts['mvr.sui']),
        coinType: SLIP44.SUI,
        source: 'ens-text',
      };
    } catch (err) {
      errors.push(`mvr.sui text: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (texts['mvr.version'] && !version) version = texts['mvr.version'];

  return {
    query,
    parsed,
    ensName: parsed.ensName,
    mvrName: parsed.mvrName,
    version,
    addresses,
    suiAlternates: suiAlternates.filter((a) => a.address !== addresses.sui?.address),
    texts,
    resolver,
    errors,
  };
}

