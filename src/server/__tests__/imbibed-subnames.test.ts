// imbibed.eth universal usernames: validation, ENSIP-9 encodings, the claim
// store, the owner-proof-gated HTTP handlers, and the CCIP-Read gateway's
// signed answers (checked against the exact hash OffchainResolver.sol
// verifies on-chain).

import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { toBase64 } from '@mysten/sui/utils';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58 } from '@scure/base';
import {
  bytesToHex, concat, decodeAbiParameters, encodeAbiParameters, encodeFunctionData,
  hexToBytes, namehash, pad, recoverAddress, toHex,
} from 'viem';
import {
  IMBIBED_PARENT_RECORDS, ImbibedSubnames, MAX_NAMES_PER_OWNER, SubnameStore, StoreError,
  addrBytesForCoin, answerInnerCall, btcScriptPubkey, doClient, handleGetName, handleGetOwner,
  handleWrite, isSafeHttpsUrl, normalizeLabel, resolveImbibed, setupPlan, validateRecords,
  type KvStorage,
} from '../imbibed-subnames.js';
import { handleEnsCcipRead, resolverExtraData } from '../ens-resolver.js';
import { verifyOwnerProof, ownerProofFromHeader } from '../owner-proof.js';

// ─── fixtures ───────────────────────────────────────────────────────

class MemKv implements KvStorage {
  m = new Map<string, unknown>();
  async get<T>(k: string) { return structuredClone(this.m.get(k)) as T | undefined; }
  async put(e: Record<string, unknown>) { for (const [k, v] of Object.entries(e)) this.m.set(k, structuredClone(v)); }
  async delete(k: string) { return this.m.delete(k); }
}

/** A DurableObjectNamespace stand-in backed by one in-memory ImbibedSubnames. */
function fakeNamespace() {
  const obj = new ImbibedSubnames({ storage: new MemKv() }, {});
  return {
    idFromName: (n: string) => n,
    get: () => ({ fetch: (input: string, init?: RequestInit) => obj.fetch(new Request(input, init)) }),
  };
}

const json = (b: unknown, s = 200) => Response.json(b, { status: s });

const ETH = '0x1111111111111111111111111111111111111111';
const SOL = 'GcSoPa7phzocVtZYy7NrWJVxnnbo6p8KTrztghKusNQr';
const BLOB = 'RAR7he1dK58i1Jv6g6peBTCrQrXQZIF4ZCkAhclPdGI';
const ALICE = '0x' + 'ab'.repeat(32);

async function skiProof(kp: Ed25519Keypair) {
  const message = `.SKI Once, Everywhere\n\n${kp.toSuiAddress()}\n\nExpires At: ${new Date(Date.now() + 3_600_000).toISOString()}\n`;
  const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(message));
  return toBase64(new TextEncoder().encode(JSON.stringify({ message, signature })));
}
const realVerify = async (h: string | null, owner: string) => (await verifyOwnerProof(ownerProofFromHeader(h), owner)) !== null;

// ─── labels ─────────────────────────────────────────────────────────

describe('normalizeLabel', () => {
  test('accepts and lowercases plain ASCII labels', () => {
    expect(normalizeLabel('Alice')).toBe('alice');
    expect(normalizeLabel(' bob-42 ')).toBe('bob-42');
    expect(normalizeLabel('carol.imbibed.eth')).toBe('carol');
    expect(normalizeLabel('a'.repeat(63))).toBe('a'.repeat(63));
  });
  test('rejects short, long, hyphen-edged, punycode, unicode and nested labels', () => {
    for (const bad of ['ab', 'a'.repeat(64), '-abc', 'abc-', 'xn--abc', 'ab--c', 'аlice', 'al ice', 'a.b', 'a_b', '', 42, null]) {
      expect(normalizeLabel(bad as any)).toBeNull();
    }
  });
  test('rejects reserved names', () => {
    for (const r of ['admin', 'brave', 'passki', 'imbibed', 'brando', 'atlas', 'www']) expect(normalizeLabel(r)).toBeNull();
  });
});

// ─── records ────────────────────────────────────────────────────────

describe('validateRecords', () => {
  test('forces the Sui record to the claiming account and keeps valid fields', () => {
    const r = validateRecords('0xAB', {
      sui: '0x' + 'ff'.repeat(32), eth: ETH.toUpperCase().replace('0X', '0x'), sol: SOL,
      btc: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
      text: { 'xyz.walrus.blob': BLOB, 'xyz.atlas.endpoint': 'https://atlas.imbibed.workers.dev', description: 'hi' },
    });
    expect(r.sui).toBe('0x' + '0'.repeat(62) + 'ab');
    expect(r.eth).toBe(ETH);
    expect(r.sol).toBe(SOL);
    expect(r.text['xyz.walrus.blob']).toBe(BLOB);
  });
  test('rejects malformed chain addresses', () => {
    expect(() => validateRecords(ALICE, { eth: '0x1234' })).toThrow('eth');
    expect(() => validateRecords(ALICE, { eth: '0x' + '0'.repeat(40) })).toThrow('eth');
    expect(() => validateRecords(ALICE, { sol: 'notbase58!' })).toThrow('sol');
    expect(() => validateRecords(ALICE, { btc: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx' })).toThrow('btc');
    expect(() => validateRecords(ALICE, { btc: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3' })).toThrow('btc'); // bad checksum
  });
  test('rejects unknown text keys and unsafe values', () => {
    expect(() => validateRecords(ALICE, { text: { 'com.evil': 'x' } })).toThrow('unsupported');
    expect(() => validateRecords(ALICE, { text: { 'xyz.walrus.blob': 'short' } })).toThrow('Walrus');
    expect(() => validateRecords(ALICE, { text: { 'xyz.atlas.endpoint': 'http://atlas.example' } })).toThrow('https');
    expect(() => validateRecords(ALICE, { text: { url: 'https://127.0.0.1/x' } })).toThrow('https');
    expect(() => validateRecords(ALICE, { text: { description: 'x'.repeat(281) } })).toThrow('280');
    expect(() => validateRecords(ALICE, { text: { description: 'a\u0000b' } })).toThrow('control');
  });
  test('isSafeHttpsUrl', () => {
    expect(isSafeHttpsUrl('https://passki.xyz/a')).toBe(true);
    for (const u of ['http://passki.xyz', 'https://user:pw@passki.xyz', 'https://localhost', 'https://10.0.0.1', 'https://[::1]/', 'javascript:alert(1)']) {
      expect(isSafeHttpsUrl(u)).toBe(false);
    }
  });
});

describe('ENSIP-9 address encodings', () => {
  test('BTC addresses become scriptPubkeys (BIP-173/350 vectors)', () => {
    const hex = (a: string) => bytesToHex(btcScriptPubkey(a)!);
    expect(hex('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4')).toBe('0x0014751e76e8199196d454941c45d1b3a323f1433bd6');
    expect(hex('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'))
      .toBe('0x512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
    expect(hex('1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2')).toBe('0x76a91477bff20c60e522dfaa3350c39b030a5d004e839a88ac');
    expect(hex('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy')).toBe('0xa914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87');
    // bech32 (not bech32m) for a v1 program is invalid per BIP-350.
    expect(btcScriptPubkey('bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7k7grplx')).toBeNull();
  });
  test('coin types map to raw bytes', () => {
    const r = validateRecords(ALICE, { eth: ETH, sol: SOL });
    expect(bytesToHex(addrBytesForCoin(r, 60n)!)).toBe(ETH);
    expect(bytesToHex(addrBytesForCoin(r, 0x80000000n | 8453n)!)).toBe(ETH); // ENSIP-11 Base
    expect(bytesToHex(addrBytesForCoin(r, 784n)!)).toBe(ALICE);
    expect(addrBytesForCoin(r, 501n)!.length).toBe(32);
    expect(addrBytesForCoin(r, 0n)).toBeNull(); // no BTC set
    expect(addrBytesForCoin(r, 966n)).toBeNull(); // unsupported coin
  });
  test('the parent keeps the ETH/SOL records imbibed.eth serves on mainnet today', () => {
    expect(IMBIBED_PARENT_RECORDS.eth).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');
    // addr(imbibed.eth, 501) read from the ENSv2 PermissionedResolver, 2026-12-02.
    expect(bytesToHex(base58.decode(IMBIBED_PARENT_RECORDS.sol!))).toBe('0xe7f3cddd11a2c0a94f52622979d0df3080979c91a0c5bb3a7279a93973f3462b');
  });
});

// ─── inner calls ────────────────────────────────────────────────────

const node = namehash('alice.imbibed.eth');
const addrCall = (coin: bigint) => hexToBytes(encodeFunctionData({ abi: [{ type: 'function', name: 'addr', inputs: [{ type: 'bytes32' }, { type: 'uint256' }], outputs: [{ type: 'bytes' }], stateMutability: 'view' }], functionName: 'addr', args: [node, coin] }));
const addr60Call = () => hexToBytes(encodeFunctionData({ abi: [{ type: 'function', name: 'addr', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'address' }], stateMutability: 'view' }], functionName: 'addr', args: [node] }));
const textCall = (key: string) => hexToBytes(encodeFunctionData({ abi: [{ type: 'function', name: 'text', inputs: [{ type: 'bytes32' }, { type: 'string' }], outputs: [{ type: 'string' }], stateMutability: 'view' }], functionName: 'text', args: [node, key] }));
const asBytes = (b: Uint8Array) => (decodeAbiParameters([{ type: 'bytes' }], bytesToHex(b)) as [`0x${string}`])[0];
const asString = (b: Uint8Array) => (decodeAbiParameters([{ type: 'string' }], bytesToHex(b)) as [string])[0];

describe('answerInnerCall', () => {
  const r = validateRecords(ALICE, { eth: ETH, text: { 'xyz.walrus.blob': BLOB } });
  test('addr / addr(coinType) / text / name', () => {
    expect((decodeAbiParameters([{ type: 'address' }], bytesToHex(answerInnerCall(r, 'alice.imbibed.eth', addr60Call())!)) as [string])[0].toLowerCase()).toBe(ETH);
    expect(asBytes(answerInnerCall(r, 'alice.imbibed.eth', addrCall(784n))!)).toBe(ALICE);
    expect(asBytes(answerInnerCall(r, 'alice.imbibed.eth', addrCall(0n))!)).toBe('0x');
    expect(asString(answerInnerCall(r, 'alice.imbibed.eth', textCall('xyz.walrus.blob'))!)).toBe(BLOB);
    expect(asString(answerInnerCall(r, 'alice.imbibed.eth', textCall('name'))!)).toBe('alice.imbibed.eth');
    expect(asString(answerInnerCall(r, 'alice.imbibed.eth', textCall('sui'))!)).toBe(ALICE);
    expect(asString(answerInnerCall(r, 'alice.imbibed.eth', textCall('unset'))!)).toBe('');
  });
  test('unknown names answer empty, unknown selectors are refused', () => {
    expect(asBytes(answerInnerCall(null, 'x', addrCall(60n))!)).toBe('0x');
    expect(answerInnerCall(r, 'x', hexToBytes('0xdeadbeef'))).toBeNull();
  });
});

// ─── store + Durable Object ─────────────────────────────────────────

describe('SubnameStore', () => {
  const recs = validateRecords(ALICE, { eth: ETH });
  test('first claim wins; owner can update; others get 409', async () => {
    const s = new SubnameStore(new MemKv(), () => 1000);
    const e = await s.claim('alice', ALICE, recs);
    expect(e.owner).toBe(ALICE);
    expect(e.createdMs).toBe(1000);
    await expect(s.claim('alice', '0x' + 'cd'.repeat(32), recs)).rejects.toMatchObject({ status: 409 });
    const u = await s.claim('alice', ALICE, validateRecords(ALICE, { sol: SOL }));
    expect(u.records.sol).toBe(SOL);
    expect((await s.byOwner(ALICE)).map((x) => x.label)).toEqual(['alice']);
  });
  test('per-owner cap, release frees the label and the slot', async () => {
    const s = new SubnameStore(new MemKv());
    for (let i = 0; i < MAX_NAMES_PER_OWNER; i++) await s.claim(`name${i}`, ALICE, recs);
    await expect(s.claim('onemore', ALICE, recs)).rejects.toBeInstanceOf(StoreError);
    await expect(s.release('name0', '0x' + 'cd'.repeat(32))).rejects.toMatchObject({ status: 403 });
    await s.release('name0', ALICE);
    expect(await s.get('name0')).toBeNull();
    await s.claim('onemore', ALICE, recs);
    expect((await s.byOwner(ALICE)).length).toBe(MAX_NAMES_PER_OWNER);
  });
  test('the stored Sui record cannot be pointed away from the owner', async () => {
    const s = new SubnameStore(new MemKv());
    const e = await s.claim('alice', ALICE, { sui: '0x' + 'ee'.repeat(32), text: {} });
    expect(e.records.sui).toBe(ALICE);
  });
  test('DO round-trip through doClient', async () => {
    const c = doClient(fakeNamespace() as any);
    expect(await c.get('alice')).toBeNull();
    await c.claim('alice', ALICE, recs);
    expect((await c.get('alice'))!.records.eth).toBe(ETH);
    await expect(c.claim('alice', '0x' + 'cd'.repeat(32), recs)).rejects.toMatchObject({ status: 409 });
    await c.release('alice', ALICE);
    expect(await c.byOwner(ALICE)).toEqual([]);
  });
});

// ─── HTTP handlers (owner proof) ────────────────────────────────────

describe('claim / release handlers', () => {
  test('claim requires a .SKI proof for the same Sui address', async () => {
    const kp = Ed25519Keypair.generate();
    const other = Ed25519Keypair.generate();
    const owner = kp.toSuiAddress();
    const c = doClient(fakeNamespace() as any);
    const body = { owner, label: 'Alice', records: { eth: ETH, text: { 'xyz.walrus.blob': BLOB } } };
    expect((await handleWrite('claim', body, null, c, realVerify, json)).status).toBe(401);
    expect((await handleWrite('claim', body, await skiProof(other), c, realVerify, json)).status).toBe(401);
    const ok = await handleWrite('claim', body, await skiProof(kp), c, realVerify, json);
    expect(ok.status).toBe(200);
    const j: any = await ok.json();
    expect(j.name).toBe('alice.imbibed.eth');
    expect(j.records.sui).toBe(owner);

    const taken: any = await (await handleGetName('alice', c, json)).json();
    expect(taken.available).toBe(false);
    const free: any = await (await handleGetName('nobody', c, json)).json();
    expect(free.available).toBe(true);
    const reserved: any = await (await handleGetName('admin', c, json)).json();
    expect(reserved.available).toBe(false);
    const mine: any = await (await handleGetOwner(owner, c, json)).json();
    expect(mine.names.map((n: any) => n.name)).toEqual(['alice.imbibed.eth']);

    expect((await handleWrite('release', { owner, label: 'alice' }, await skiProof(other), c, realVerify, json)).status).toBe(401);
    expect((await handleWrite('release', { owner, label: 'alice' }, await skiProof(kp), c, realVerify, json)).status).toBe(200);
  });
  test('bad labels and records are 400 before any write', async () => {
    const c = doClient(fakeNamespace() as any);
    const yes = async () => true;
    expect((await handleWrite('claim', { owner: ALICE, label: 'xn--abc' }, 'p', c, yes, json)).status).toBe(400);
    expect((await handleWrite('claim', { label: 'alice' }, 'p', c, yes, json)).status).toBe(400);
    expect((await handleWrite('claim', { owner: ALICE, label: 'alice', records: { eth: 'nope' } }, 'p', c, yes, json)).status).toBe(400);
    expect(await c.get('alice')).toBeNull();
  });
});

// ─── gateway (CCIP-Read) ────────────────────────────────────────────

const RESOLVER = '0x82a75f7bf6a92207dc15b52fc266855382d8334d' as const;
const dns = (n: string) => {
  const out: number[] = [];
  for (const l of n.split('.')) { const b = new TextEncoder().encode(l); out.push(b.length, ...b); }
  out.push(0);
  return bytesToHex(Uint8Array.from(out));
};
function gatewayCall(name: string, inner: Uint8Array) {
  const extra = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [dns(name), bytesToHex(inner)]);
  return { extra, callData: ('0x9061b923' + extra.slice(2)) as `0x${string}` };
}
function ctx(env: Record<string, unknown>, callData: string) {
  return {
    env,
    req: {
      param: (k: string) => (k === 'sender' ? RESOLVER : `${callData}.json`),
      header: () => undefined,
    },
    json: (b: unknown, s = 200) => Response.json(b, { status: s }),
  } as any;
}
/** Exactly OffchainResolver.resolveWithProof's sigHash. */
function contractSigHash(expires: bigint, extraData: `0x${string}`, result: `0x${string}`) {
  return bytesToHex(keccak_256(concat([
    hexToBytes('0x1900'), hexToBytes(RESOLVER), hexToBytes(pad(toHex(expires), { size: 8 })),
    keccak_256(hexToBytes(extraData)), keccak_256(hexToBytes(result)),
  ])));
}

describe('CCIP-Read gateway for imbibed.eth', () => {
  const priv = secp256k1.utils.randomSecretKey();
  const signer = bytesToHex(keccak_256(secp256k1.getPublicKey(priv, false).slice(1)).slice(-20));

  async function query(env: Record<string, unknown>, name: string, inner: Uint8Array) {
    const { extra, callData } = gatewayCall(name, inner);
    const res = await handleEnsCcipRead(ctx(env, callData));
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: `0x${string}` };
    const [result, expires, sig] = decodeAbiParameters([{ type: 'bytes' }, { type: 'uint64' }, { type: 'bytes' }], data) as [`0x${string}`, bigint, `0x${string}`];
    const recovered = await recoverAddress({ hash: contractSigHash(expires, extra, result), signature: sig });
    return { result: hexToBytes(result), recovered: recovered.toLowerCase(), expires };
  }

  test('signs claimed subname records so the deployed resolver accepts them', async () => {
    const ns = fakeNamespace();
    await doClient(ns as any).claim('alice', ALICE, validateRecords(ALICE, { eth: ETH, sol: SOL, text: { 'xyz.walrus.blob': BLOB } }));
    const env = { ENS_SIGNER_PRIVATE_KEY: bytesToHex(priv).slice(2), ImbibedSubnames: ns };

    const sui = await query(env, 'alice.imbibed.eth', addrCall(784n));
    expect(sui.recovered).toBe(signer);
    expect(asBytes(sui.result)).toBe(ALICE);
    expect(Number(sui.expires) * 1000).toBeGreaterThan(Date.now());

    const eth = await query(env, 'alice.imbibed.eth', addrCall(60n));
    expect(asBytes(eth.result)).toBe(ETH);
    const sol = await query(env, 'alice.imbibed.eth', addrCall(501n));
    expect(base58.encode(hexToBytes(asBytes(sol.result)))).toBe(SOL);
    const blob = await query(env, 'alice.imbibed.eth', textCall('xyz.walrus.blob'));
    expect(asString(blob.result)).toBe(BLOB);
  });

  test('the bare parent keeps its current records; unknown labels resolve empty', async () => {
    const env = { ENS_SIGNER_PRIVATE_KEY: bytesToHex(priv).slice(2), ImbibedSubnames: fakeNamespace() };
    const parent = await query(env, 'imbibed.eth', addrCall(60n));
    expect(asBytes(parent.result)).toBe('0x9e825c8db5758a7b888d281b83e28792233a3314');
    const none = await query(env, 'nobody.imbibed.eth', addrCall(60n));
    expect(asBytes(none.result)).toBe('0x');
    const deep = await query(env, 'a.alice.imbibed.eth', addrCall(60n));
    expect(asBytes(deep.result)).toBe('0x');
  });

  test('resolverExtraData strips the resolve() selector only', () => {
    const { extra, callData } = gatewayCall('alice.imbibed.eth', addrCall(60n));
    expect(bytesToHex(resolverExtraData(hexToBytes(callData)))).toBe(extra);
    expect(bytesToHex(resolverExtraData(hexToBytes(extra)))).toBe(extra);
  });

  test('resolveImbibed refuses other parents', async () => {
    const out = await resolveImbibed(['alice', 'whelm', 'eth'], addrCall(60n), { get: async () => null });
    expect('error' in out).toBe(true);
  });
});

describe('setupPlan', () => {
  test('calldata matches the documented functions and args', () => {
    const [s1, s2] = setupPlan().steps;
    expect(s1.calldata).toBe(encodeFunctionData({ abi: [{ type: 'function', name: 'setUrl', inputs: [{ type: 'string' }], outputs: [], stateMutability: 'nonpayable' }], functionName: 'setUrl', args: [s1.args[0] as string] }));
    expect(s2.calldata).toBe(encodeFunctionData({ abi: [{ type: 'function', name: 'setResolver', inputs: [{ type: 'uint256' }, { type: 'address' }], outputs: [], stateMutability: 'nonpayable' }], functionName: 'setResolver', args: [BigInt(s2.args[0] as string), s2.args[1] as `0x${string}`] }));
  });
});

// ─── client claim body ──────────────────────────────────────────────

import { buildClaimBody, looksClaimable } from '../../client/imbibed-username.js';

describe('client claim flow', () => {
  test('the UI body passes server validation and carries Ika addresses + Atlas', () => {
    const b = buildClaimBody(ALICE, ' Alice ', { eth: ETH, sol: SOL, btc: '' }, BLOB);
    expect(b.label).toBe('alice');
    const r = validateRecords(b.owner, b.records);
    expect(r.eth).toBe(ETH);
    expect(r.sol).toBe(SOL);
    expect(r.btc).toBeUndefined();
    expect(r.text['xyz.atlas.endpoint']).toBe('https://atlas.imbibed.workers.dev');
    expect(r.text['xyz.walrus.blob']).toBe(BLOB);
  });
  test('looksClaimable mirrors the server label rule', () => {
    for (const l of ['alice', 'bob-42', 'a'.repeat(63)]) expect(looksClaimable(l)).toBe(normalizeLabel(l) !== null);
    for (const l of ['ab', 'xn--abc', '-abc', 'аlice']) expect(looksClaimable(l)).toBe(false);
  });
});
