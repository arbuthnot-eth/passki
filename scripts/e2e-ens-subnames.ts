#!/usr/bin/env bun
/**
 * Live, READ-ONLY end-to-end check of `{name}.passki.eth` resolution on
 * Ethereum mainnet: viem -> ENS Universal Resolver -> OffchainResolver
 * (OffchainLookup / EIP-3668) -> production passki.xyz gateway ->
 * OffchainResolver.resolveWithProof (signature check) -> answer.
 *
 * No transactions, no signing, no secrets. Usage:
 *   bun scripts/e2e-ens-subnames.ts [name ...]          # labels or full names
 *   ENS_E2E_NAMES=brando,plankton ENS_E2E_RPC=https://... bun scripts/e2e-ens-subnames.ts
 * Exit code 1 if any REQUIRED check fails (see `runE2e`).
 */
import {
  createPublicClient, http, type PublicClient,
  concat, decodeAbiParameters, encodeAbiParameters, encodeFunctionData, hexToBytes, keccak256, namehash, pad, toHex, bytesToHex, parseAbi,
} from 'viem';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';

export const DEFAULT_RPC = 'https://ethereum-rpc.publicnode.com';
export const DEFAULT_NAMES = ['brando', 'superteam', 'atlas']; // live SuiNS names
export const NEGATIVE_NAME = 'xyzzyqq9-not-a-name.passki.eth'; // must resolve empty, with no error
export const PASSKI_RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5' as const; // on-chain OffchainResolver for passki.eth
export const GATEWAY = 'https://passki.xyz/ens-resolver';
// ENSIP-9 / ENSIP-11 coin types the gateway answers.
export const COINS: Array<{ label: string; coinType: bigint }> = [
  { label: 'ETH(60)', coinType: 60n },
  { label: 'BTC(0)', coinType: 0n },
  { label: 'SOL(501)', coinType: 501n },
  { label: 'SUI(784)', coinType: 784n },
  { label: 'Base(0x80002105)', coinType: 0x80000000n | 8453n },
];
export const TEXTS = ['url', 'name', 'passki.pq', 'eip5564.stealth'];

export interface Cell { ok: boolean; value: string | null; error?: string }
export interface NameResult {
  name: string;
  addr: Cell;
  coins: Record<string, Cell>;
  texts: Record<string, Cell>;
}

const short = (e: unknown): string => {
  const x = e as { shortMessage?: string; message?: string; details?: string; cause?: { shortMessage?: string } };
  return (x?.shortMessage ?? x?.message ?? String(e)).split('\n')[0].slice(0, 240)
    + (x?.details ? ` | ${String(x.details).slice(0, 160)}` : '')
    + (x?.cause?.shortMessage ? ` | cause: ${x.cause.shortMessage.slice(0, 160)}` : '');
};

async function cell<T>(fn: () => Promise<T | null>): Promise<Cell> {
  try {
    const v = await fn();
    return { ok: true, value: v == null || v === '' ? null : String(v) };
  } catch (e) {
    return { ok: false, value: null, error: short(e) };
  }
}

export function makeClient(rpc = DEFAULT_RPC): PublicClient {
  // ccipRead defaults to enabled in viem; pass it explicitly so intent is visible.
  return createPublicClient({ chain: mainnet, transport: http(rpc), ccipRead: undefined }) as PublicClient;
}

export async function resolveName(client: PublicClient, name: string): Promise<NameResult> {
  const n = normalize(name);
  const res: NameResult = { name: n, addr: { ok: false, value: null }, coins: {}, texts: {} };
  res.addr = await cell(() => client.getEnsAddress({ name: n }));
  for (const c of COINS) {
    res.coins[c.label] = await cell(async () => {
      const a = await client.getEnsAddress({ name: n, coinType: c.coinType });
      return a;
    });
  }
  for (const k of TEXTS) res.texts[k] = await cell(() => client.getEnsText({ name: n, key: k }));
  return res;
}

export function dnsEncode(name: string): `0x${string}` {
  const out: number[] = [];
  for (const l of name.split('.')) { const b = new TextEncoder().encode(l); out.push(b.length, ...b); }
  out.push(0);
  return bytesToHex(Uint8Array.from(out));
}

/**
 * Direct gateway probe: send ENSIP-10 resolve(name, multicall([...])) to the
 * production gateway exactly as the OffchainResolver would, then check on
 * mainnet (eth_call, no state change) that the signer is allow-listed and that
 * the response verifies. Returns the decoded multicall answers.
 */
export async function probeGateway(client: PublicClient, name: string, gateway = GATEWAY, resolver = PASSKI_RESOLVER) {
  const node = namehash(name);
  const abi = parseAbi([
    'function addr(bytes32) view returns (address)',
    'function addr(bytes32,uint256) view returns (bytes)',
    'function text(bytes32,string) view returns (string)',
    'function multicall(bytes[]) view returns (bytes[])',
    'function resolve(bytes,bytes) view returns (bytes)',
    'function resolveWithProof(bytes,bytes) view returns (bytes)',
    'function signers(address) view returns (bool)',
  ]);
  const inner = [
    encodeFunctionData({ abi, functionName: 'addr', args: [node] }),
    encodeFunctionData({ abi, functionName: 'addr', args: [node, 784n] }),
    encodeFunctionData({ abi, functionName: 'text', args: [node, 'passki.pq'] }),
  ];
  const multicall = encodeFunctionData({ abi, functionName: 'multicall', args: [inner] });
  const callData = encodeFunctionData({ abi, functionName: 'resolve', args: [dnsEncode(name), multicall] });
  const extraData = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [dnsEncode(name), multicall]);
  const r = await fetch(`${gateway}/${resolver}/${callData}.json`);
  if (!r.ok) throw new Error(`gateway HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const { data } = (await r.json()) as { data: `0x${string}` };
  const [result, expires, sig] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], data);
  // Re-derive the digest exactly like OffchainResolver.sol / SignatureVerifier.
  const digest = keccak256(concat(['0x1900', resolver, pad(toHex(expires), { size: 8 }), keccak256(extraData), keccak256(result)]));
  const sb = hexToBytes(sig);
  const pub = secp256k1.recoverPublicKey(concat([new Uint8Array([sb[64] - 27]), sb.slice(0, 64)]), hexToBytes(digest), { prehash: false });
  const { keccak_256 } = await import('@noble/hashes/sha3.js');
  const addr = bytesToHex(keccak_256(secp256k1.Point.fromBytes(pub).toBytes(false).slice(1)).slice(-20));
  const allowed = await client.readContract({ address: resolver, abi, functionName: 'signers', args: [addr as `0x${string}`] });
  // The contract itself: resolveWithProof is a view; a valid proof returns the result bytes.
  const onchain = await client.readContract({ address: resolver, abi, functionName: 'resolveWithProof', args: [data, extraData] });
  const [answers] = decodeAbiParameters([{ type: 'bytes[]' }], onchain) as unknown as [readonly `0x${string}`[]];
  return { signer: addr, signerAllowed: allowed, expires, answers };
}

export function fullName(s: string): string {
  const t = s.trim().toLowerCase();
  return t.includes('.') ? t : `${t}.passki.eth`;
}

export async function runE2e(names: string[], rpc = DEFAULT_RPC, log: (s: string) => void = console.log) {
  const client = makeClient(rpc);
  const results: NameResult[] = [];
  const allCells = (r: NameResult) => [['addr', r.addr] as const, ...Object.entries(r.coins), ...Object.entries(r.texts)];
  const problems: string[] = [];
  for (const raw of [...names, NEGATIVE_NAME]) {
    const negative = raw === NEGATIVE_NAME;
    const r = await resolveName(client, fullName(raw));
    results.push(r);
    log(`\n${r.name}${negative ? '  (negative control: must be empty)' : ''}`);
    for (const [k, c] of allCells(r)) log(`  ${k.padEnd(20)} ${c.ok ? (c.value ?? '(empty)') : `ERROR ${c.error}`}`);
    for (const [k, c] of allCells(r)) if (!c.ok) problems.push(`${r.name} ${k}: ${c.error}`);
    const nonEmpty = allCells(r).some(([, c]) => c.value);
    if (negative && nonEmpty) problems.push(`${r.name}: negative control resolved to something`);
    if (!negative && !nonEmpty) problems.push(`${r.name}: resolved to nothing`);
  }
  try {
    const g = await probeGateway(client, fullName(names[0]));
    log(`\ngateway multicall probe ${fullName(names[0])}: signer ${g.signer} allow-listed=${g.signerAllowed}, on-chain resolveWithProof OK, ${g.answers.length} answers`);
    if (!g.signerAllowed) problems.push(`gateway signer ${g.signer} is not allow-listed on ${PASSKI_RESOLVER}`);
  } catch (e) {
    problems.push(`gateway probe: ${short(e)}`);
  }
  return { results, problems };
}

if (import.meta.main) {
  const argNames = process.argv.slice(2);
  const envNames = (process.env.ENS_E2E_NAMES ?? '').split(',').filter(Boolean);
  const names = argNames.length ? argNames : envNames.length ? envNames : DEFAULT_NAMES;
  const { problems } = await runE2e(names, process.env.ENS_E2E_RPC || DEFAULT_RPC);
  console.log(`\n${problems.length} problem(s)`);
  for (const f of problems) console.log(`  FAIL ${f}`);
  process.exit(problems.length ? 1 : 0);
}
