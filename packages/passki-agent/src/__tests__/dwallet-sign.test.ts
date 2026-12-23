
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { hashTypedData, recoverTypedDataAddress } from 'viem';
import {
  assembleEvmSignature, buildEip3009SigningDigest, createDWalletEvmX402Signer, evmAddressFromPublicKey,
  normalizeDWalletCurve, parseAgentDWalletMetadata, parseSignMessageHex, signWithAgentDWallet,
  DEFAULT_POLICY_FUNCTION, DEFAULT_POLICY_MODULE, DWalletSignError,
} from '../dwallet-sign.js';
import { BASE_NETWORKS, bytesToHex, recoverEip3009Signer, selectBasePayment, type BaseX402Choice } from '../x402-evm.js';
import type { X402Accept } from '../x402.js';
import { PasskiAgent } from '../index.js';
import { createAgentMcpServer } from '../mcp.js';
import type { DWalletSignBackend } from '../../../../src/client/dwallet-sign.js';

type Hex = `0x${string}`;
// Throwaway test key standing in for the dWallet's secp256k1 key (never a real wallet).
const PK = Uint8Array.from(Buffer.from('42'.repeat(32), 'hex'));
const PUB = secp256k1.getPublicKey(PK, false);
const ETH = evmAddressFromPublicKey(PUB);
const PAY_TO = '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d';
const DWALLET_ID = '0x' + 'd1'.repeat(32);
const META = { digest: 'abc', dwalletId: DWALLET_ID, addresses: { ethereum: ETH, bitcoin: 'bc1qtest' } };

const TYPES = { TransferWithAuthorization: [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
] } as const;

function choice(amount = '3000', network: 'eip155:8453' | 'eip155:84532' = 'eip155:8453'): BaseX402Choice {
  const info = BASE_NETWORKS[network];
  const accept: X402Accept = { scheme: 'exact', network, amount, asset: info.usdc, payTo: PAY_TO };
  return selectBasePayment([accept])!;
}

/** Fake Ika network: signs keccak256(message) with the test key and returns 64-byte r||s. */
function fakeIka(opts: { highS?: boolean; key?: Uint8Array; calls?: Uint8Array[] } = {}): DWalletSignBackend {
  const key = opts.key ?? PK;
  return {
    async requestPresigns(n) { return Array.from({ length: n }, (_, i) => ({ presignId: 'p' + i, capId: 'c' + i })); },
    async waitPresigns(refs) { return refs.map((r) => ({ ...r, presign: {} })); },
    async requestSigns(items) { return items.map((it) => { opts.calls?.push(it.message); return 'sig-' + Buffer.from(it.message).toString('hex'); }); },
    async waitSignatures(ids) {
      return ids.map((id) => {
        const message = Uint8Array.from(Buffer.from(id.slice(4), 'hex'));
        const rs = secp256k1.sign(keccak_256(message), key, { prehash: false, format: 'compact', lowS: true } as never) as Uint8Array;
        if (!opts.highS) return rs;
        const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
        const s = BigInt('0x' + Buffer.from(rs.slice(32)).toString('hex'));
        return Uint8Array.from([...rs.slice(0, 32), ...Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]);
      });
    },
  };
}

const agent = { address: '0x' + 'aa'.repeat(32), ikaEncryptionSeed: () => new Uint8Array(32), executeTransaction: async () => 'x' };

const b64 = (o: unknown) => btoa(JSON.stringify(o));
function server(accepts: X402Accept[], o: { v?: 1 | 2 } = {}) {
  const v = o.v ?? 2;
  const calls: Array<{ headers: Headers }> = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ headers });
    const pay = headers.get('payment-signature') ?? headers.get('x-payment');
    if (!pay) {
      const req = { x402Version: v, error: 'Payment required', accepts };
      return v === 2
        ? new Response('{}', { status: 402, headers: { 'payment-required': b64(req) } })
        : new Response(JSON.stringify(req), { status: 402, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ item: 'secret' }), { status: 200, headers: { 'payment-response': b64({ success: true, network: 'base', transaction: '0x' + 'ef'.repeat(32) }) } });
  }) as typeof fetch;
  return { calls, f };
}
function decodePayment(h: Headers) {
  const raw = h.get('payment-signature') ?? h.get('x-payment');
  return raw ? JSON.parse(atob(raw)) : null;
}
async function recoverAddr(digest: Uint8Array, sig: string): Promise<string> {
  const b = Uint8Array.from(Buffer.from(sig.slice(2), 'hex'));
  const pub = secp256k1.Signature.fromBytes(b.slice(0, 64), 'compact').addRecoveryBit(b[64] - 27).recoverPublicKey(digest).toBytes(false);
  return evmAddressFromPublicKey(pub);
}
const td = (domain: { name: string; version: string; chainId: number; verifyingContract: string }, a: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string }) => ({
  domain: { name: domain.name, version: domain.version, chainId: domain.chainId, verifyingContract: domain.verifyingContract as Hex },
  types: TYPES, primaryType: 'TransferWithAuthorization' as const,
  message: { from: a.from as Hex, to: a.to as Hex, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex },
});

describe('buildEip3009SigningDigest', () => {
  test('digest matches viem hashTypedData and keccak256(ikaMessage) is the digest', () => {
    for (const network of ['eip155:8453', 'eip155:84532'] as const) {
      const c = choice('3000', network);
      const built = buildEip3009SigningDigest({ choice: c, from: ETH, now: 1_800_000_000_000, nonce: '0x' + '77'.repeat(32) });
      expect(built.digestHex).toBe(hashTypedData(td(built.domain, built.authorization)));
      expect(bytesToHex(keccak_256(built.ikaMessage))).toBe(built.digestHex);
      expect(built.ikaMessage.length).toBe(66);
      expect(Array.from(built.ikaMessage.slice(0, 2))).toEqual([0x19, 0x01]);
      expect(built.authorization).toMatchObject({ from: ETH, to: PAY_TO.toLowerCase(), value: '3000' });
    }
  });

  test('explicit domain + authorization form, and bad inputs fail closed', () => {
    const c = choice();
    const built = buildEip3009SigningDigest({ choice: c, from: ETH, nonce: '0x' + '01'.repeat(32) });
    const again = buildEip3009SigningDigest({ domain: built.domain, authorization: built.authorization });
    expect(again.digestHex).toBe(built.digestHex);
    expect(() => buildEip3009SigningDigest({ choice: c, from: '0x1234' })).toThrow(/payer/);
    expect(() => buildEip3009SigningDigest({ choice: c, from: ETH, nonce: '0x12' })).toThrow(/nonce/);
  });
});

describe('assembleEvmSignature', () => {
  const digest = keccak_256(new TextEncoder().encode('passki dWallet test'));

  test('recovers v matching a real secp256k1 keypair (both recovery ids, high-s normalized)', async () => {
    const seen = new Set<number>();
    for (let i = 0; i < 16; i++) {
      const d = keccak_256(new Uint8Array([i, 9, 9]));
      const rec = secp256k1.sign(d, PK, { prehash: false, format: 'recovered', lowS: true } as never) as Uint8Array;
      const out = assembleEvmSignature(rec.slice(1), d, { address: ETH });
      seen.add(out.v);
      expect(out.v).toBe((27 + rec[0]) as 27 | 28);
      expect(await recoverAddr(d, out.signature)).toBe(ETH);
    }
    expect(seen.size).toBe(2);
    const rec = secp256k1.sign(digest, PK, { prehash: false, format: 'compact', lowS: true } as never) as Uint8Array;
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const s = BigInt('0x' + Buffer.from(rec.slice(32)).toString('hex'));
    const high = Uint8Array.from([...rec.slice(0, 32), ...Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]);
    const a = assembleEvmSignature(rec, digest, { publicKey: PUB });
    const b = assembleEvmSignature(high, digest, { publicKey: Buffer.from(PUB).toString('hex') });
    expect(b.signature).toBe(a.signature);
    expect(a.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(assembleEvmSignature(bytesToHex(rec), digest, { address: ETH }).signature).toBe(a.signature);
  });

  test('fails closed on a foreign key, malformed signature, or missing expectation', () => {
    const other = secp256k1.getPublicKey(Uint8Array.from(Buffer.from('24'.repeat(32), 'hex')), false);
    const rs = secp256k1.sign(digest, PK, { prehash: false, format: 'compact' } as never) as Uint8Array;
    expect(() => assembleEvmSignature(rs, digest, { publicKey: other })).toThrow(/does not recover/);
    expect(() => assembleEvmSignature(rs, digest, { address: evmAddressFromPublicKey(other) })).toThrow(DWalletSignError);
    expect(() => assembleEvmSignature(rs.slice(0, 63), digest, { address: ETH })).toThrow(/64 bytes/);
    expect(() => assembleEvmSignature(rs, digest.slice(0, 31), { address: ETH })).toThrow(/32 bytes/);
    expect(() => assembleEvmSignature(rs, digest, {})).toThrow(/needs the dWallet/);
    expect(() => assembleEvmSignature(rs, digest, { address: 'nope' })).toThrow(/EVM address/);
    expect(() => assembleEvmSignature(new Uint8Array(64), digest, { address: ETH })).toThrow(/out of range/);
  });
});

describe('signWithAgentDWallet', () => {
  test('secp256k1: returns raw r||s and an EVM signature recovering to the dWallet address', async () => {
    const calls: Uint8Array[] = [];
    const msg = new TextEncoder().encode('hello ika');
    const r = await signWithAgentDWallet(agent, { metadata: META, message: msg, backend: fakeIka({ calls }) });
    expect(calls.length).toBe(1);
    expect(r).toMatchObject({ curve: 'secp256k1', dwalletId: DWALLET_ID, approval: 'dwallet-cap', signer: ETH });
    expect(r.signedDigestHex).toBe(bytesToHex(keccak_256(msg)));
    expect(r.rawSignature).toMatch(/^0x[0-9a-f]{128}$/);
    expect(await recoverAddr(keccak_256(msg), r.evmSignature!)).toBe(ETH);
  });

  test('high-s Ika output is normalized to low-s', async () => {
    const msg = new TextEncoder().encode('high s');
    const r = await signWithAgentDWallet(agent, { metadata: META, message: msg, backend: fakeIka({ highS: true }) });
    expect(await recoverAddr(keccak_256(msg), r.evmSignature!)).toBe(ETH);
  });

  test('policy mode is reported with the policy id', async () => {
    const pid = '0x' + 'ee'.repeat(32);
    const r = await signWithAgentDWallet(agent, { metadata: META, message: new Uint8Array([1]), backend: fakeIka(), policy: { policyId: pid, cardId: 1, origin: 'https://x.example', amountMicroUsd: 3000 } });
    expect(r).toMatchObject({ approval: 'policy', policyId: pid });
  });

  test('ed25519: returns the raw signature and no EVM fields', async () => {
    const backend: DWalletSignBackend = { ...fakeIka(), async waitSignatures() { return [new Uint8Array(64).fill(7)]; } };
    const r = await signWithAgentDWallet(agent, { curve: 'ed25519', metadata: { dwalletId: DWALLET_ID, addresses: { solana: 'So1' } }, message: new Uint8Array([1, 2]), backend });
    expect(r.curve).toBe('ed25519');
    expect(r.evmSignature).toBeUndefined();
    expect(r.signedDigestHex).toBe('0x0102');
  });

  test('a signature from another key fails closed', async () => {
    const other = Uint8Array.from(Buffer.from('24'.repeat(32), 'hex'));
    await expect(signWithAgentDWallet(agent, { metadata: META, message: new Uint8Array([1]), backend: fakeIka({ key: other }) })).rejects.toThrow(/does not recover/);
  });

  test('input validation: bad curve, bad hex, missing/invalid metadata, empty message, bad policy id', async () => {
    expect(() => normalizeDWalletCurve('secp256r1')).toThrow(/curve/);
    expect(normalizeDWalletCurve(undefined)).toBe('secp256k1');
    expect(() => parseSignMessageHex('')).toThrow(/required/);
    expect(() => parseSignMessageHex('0x123')).toThrow(/hex/);
    expect(() => parseSignMessageHex('0xzz')).toThrow(/hex/);
    expect(parseSignMessageHex('0x00ff')).toEqual(new Uint8Array([0, 255]));
    expect(() => parseAgentDWalletMetadata(null, 'secp256k1')).toThrow(/missing/);
    expect(() => parseAgentDWalletMetadata({ addresses: {} }, 'secp256k1')).toThrow(/dwalletId/);
    expect(() => parseAgentDWalletMetadata({ dwalletId: DWALLET_ID, addresses: {} }, 'secp256k1')).toThrow(/Ethereum address/);
    expect(() => parseAgentDWalletMetadata({ dwalletId: '0x12', addresses: { ethereum: ETH } }, 'secp256k1')).toThrow(/object id/);
    await expect(signWithAgentDWallet(agent, { metadata: undefined, message: new Uint8Array([1]), backend: fakeIka() })).rejects.toThrow(/missing/);
    await expect(signWithAgentDWallet(agent, { curve: 'rsa', metadata: META, message: new Uint8Array([1]), backend: fakeIka() })).rejects.toThrow(/curve/);
    await expect(signWithAgentDWallet(agent, { metadata: META, message: new Uint8Array(0), backend: fakeIka() })).rejects.toThrow(/non-empty/);
    await expect(signWithAgentDWallet(agent, { metadata: META, message: new Uint8Array([1]), backend: fakeIka(), policy: { policyId: '0xnope' } })).rejects.toThrow(/policyId/);
    await expect(signWithAgentDWallet(agent, { curve: 'ed25519', metadata: { dwalletId: DWALLET_ID }, message: new Uint8Array([1]), backend: fakeIka(), policy: { policyId: DWALLET_ID } })).rejects.toThrow(/secp256k1/);
  });
});

describe('createDWalletEvmX402Signer (zero local EVM key)', () => {
  test('signs an EIP-3009 authorization that viem recovers to the dWallet address', async () => {
    const signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka() });
    expect(signer.address).toBe('');
    await signer.ready();
    expect(signer.address).toBe(ETH);
    expect(signer.dwalletId).toBe(DWALLET_ID);
    const c = choice('3000');
    const signed = await signer.signEip3009(c, { nonce: '0x' + '33'.repeat(32) });
    expect(signed.payer).toBe(ETH);
    expect(signed.signature).toMatch(/^0x[0-9a-f]{130}$/);
    const who = await recoverTypedDataAddress({ ...td({ name: c.domainName, version: c.domainVersion, chainId: c.chainId, verifyingContract: c.asset }, signed.authorization), signature: signed.signature as Hex });
    expect(who.toLowerCase()).toBe(ETH);
  });

  test('metadata loader function + missing metadata fails closed', async () => {
    const ok = createDWalletEvmX402Signer({ agent, metadata: async () => META, backend: fakeIka() });
    expect((await ok.ready()).dwalletId).toBe(DWALLET_ID);
    const bad = createDWalletEvmX402Signer({ agent, metadata: () => null, backend: fakeIka() });
    await expect(bad.signEip3009(choice())).rejects.toThrow(/missing/);
  });

  test('end-to-end mock x402 v2 flow on Base: pays with a dWallet-signed PAYMENT-SIGNATURE', async () => {
    const calls: Uint8Array[] = [];
    const signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka({ calls }), maxPriceUsd: 0.01 });
    const srv = server([{ scheme: 'exact', network: 'eip155:8453', amount: '3000', asset: BASE_NETWORKS['eip155:8453'].usdc, payTo: PAY_TO }]);
    const r = await signer.fetch('https://api.example/paid', {}, { fetch: srv.f });
    expect(r.status).toBe(200);
    expect(r.paid).toMatchObject({ rail: 'base-eip3009', payer: ETH, amount: '3000', network: 'eip155:8453' });
    expect(calls.length).toBe(1);
    const p = decodePayment(srv.calls[1].headers);
    expect(p.x402Version).toBe(2);
    expect(recoverEip3009Signer({ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_NETWORKS['eip155:8453'].usdc }, p.payload.authorization, p.payload.signature)).toBe(ETH);
  });

  test('v1 Base Sepolia flow', async () => {
    const signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka() });
    const srv = server([{ scheme: 'exact', network: 'base-sepolia', amount: '1000', asset: BASE_NETWORKS['eip155:84532'].usdc, payTo: PAY_TO }], { v: 1 });
    const r = await signer.fetch('https://api.example/paid', {}, { fetch: srv.f });
    expect(r.paid).toMatchObject({ rail: 'base-eip3009', payer: ETH, network: 'eip155:84532' });
  });

  test('USD cap: over --max-price-usd fails closed before any signing; equal is allowed', async () => {
    const accepts: X402Accept[] = [{ scheme: 'exact', network: 'eip155:8453', amount: '3000', asset: BASE_NETWORKS['eip155:8453'].usdc, payTo: PAY_TO }];
    let calls: Uint8Array[] = [];
    let signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka({ calls }), maxPriceUsd: '$0.002' });
    let srv = server(accepts);
    await expect(signer.fetch('https://api.example/paid', {}, { fetch: srv.f })).rejects.toThrow(/USD ceiling of \$0.002/);
    expect(calls.length).toBe(0);
    expect(srv.calls.length).toBe(1);
    calls = [];
    signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka({ calls }) });
    srv = server(accepts);
    await expect(signer.fetch('https://api.example/paid', {}, { fetch: srv.f, maxPriceUsd: 0.0029 })).rejects.toThrow(/over the USD ceiling/);
    expect(calls.length).toBe(0);
    signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka(), maxPriceUsd: 1 });
    await expect(signer.fetch('https://api.example/paid', {}, { fetch: server(accepts).f, maxPriceUsd: 0.001 })).rejects.toThrow(/\$0.001/);
    signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka(), maxPriceUsd: 0.003 });
    expect((await signer.fetch('https://api.example/paid', {}, { fetch: server(accepts).f })).ok).toBe(true);
    signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka(), maxPriceUsd: 0.002 });
    await expect(signer.signEip3009(choice('3000'))).rejects.toThrow(/over the USD ceiling/);
    expect(() => createDWalletEvmX402Signer({ agent, metadata: META, maxPriceUsd: -1 })).toThrow();
  });

  test('signDigest refuses a foreign digest (fail closed)', async () => {
    const signer = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka() });
    await expect(signer.signDigest(new Uint8Array(32).fill(5))).rejects.toThrow(/built itself/);
    const built = buildEip3009SigningDigest({ choice: choice('1000'), from: ETH });
    signer.registerDigest(built);
    const sig = await signer.signDigest(built.digest);
    expect(await recoverAddr(built.digest, sig)).toBe(ETH);
    const capped = createDWalletEvmX402Signer({ agent, metadata: META, backend: fakeIka(), maxPriceUsd: 0.0005 });
    capped.registerDigest(built);
    await expect(capped.signDigest(built.digest)).rejects.toThrow(/over the USD ceiling/);
  });

  test('policy defaults target ski::x402_dwallet_policy::approve_x402_spend', () => {
    expect(DEFAULT_POLICY_MODULE).toBe('x402_dwallet_policy');
    expect(DEFAULT_POLICY_FUNCTION).toBe('approve_x402_spend');
  });
});

describe('CLI / MCP registration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'passki-dwallet-sign-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const CLI = join(import.meta.dir, '..', 'cli.ts');
  const run = (args: string[]) => {
    const p = Bun.spawnSync([process.execPath, CLI, ...args], { env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  test('help lists dwallet sign and fetch --dwallet', () => {
    const r = run([]);
    expect(r.out + r.err).toContain('dwallet sign <agent> --digest <hex>');
    expect(r.out + r.err).toContain('--dwallet');
  });

  test('dwallet sign validates offline and fails closed without metadata (no network)', () => {
    expect(run(['init', 'zq-dws', '--dev', '--no-claim']).code).toBe(0);
    expect(run(['dwallet', 'sign', 'zq-dws']).err).toMatch(/--digest <hex> is required/);
    expect(run(['dwallet', 'sign', 'zq-dws', '--digest', '0xzz']).err).toMatch(/hex/);
    expect(run(['dwallet', 'sign', 'zq-dws', '--digest', '0x1234', '--curve', 'rsa']).err).toMatch(/--curve must be/);
    expect(run(['dwallet', 'sign', 'zq-dws', '--digest', '0x1234']).err).toMatch(/no secp256k1 dWallet/);
    writeFileSync(join(dir, 'zq-dws.json.dwallet-secp256k1.json'), JSON.stringify(META));
    expect(run(['dwallet', 'sign', 'zq-dws', '--digest', '0x1234', '--policy-id', DWALLET_ID]).err).toMatch(/--card-id/);
    expect(run(['dwallet', 'sign', 'zq-dws', '--digest', '0x1234', '--policy-id', DWALLET_ID, '--card-id', 'x', '--origin', 'o', '--amount-usd', '0.003']).err).toMatch(/--card-id must be/);
    expect(run(['dwallet', 'bogus']).err).toMatch(/dwallet sign/);
    expect(run(['fetch', 'zq-dws', 'http://127.0.0.1:9/x', '--dwallet', '--max-price-usd', 'abc']).err).toMatch(/--max-price-usd/);
  });

  test('MCP advertises passki_dwallet_sign and validates inputs before any network call', async () => {
    const a = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-mcp-dws', parent: 'whelm.eth' });
    const s = createAgentMcpServer(a);
    const list = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name)).toContain('passki_dwallet_sign');
    const call = async (args: Record<string, unknown>) => {
      const r = await s.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'passki_dwallet_sign', arguments: args } }) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      return r.result;
    };
    expect((await call({ digest: '0xzz' })).content[0].text).toMatch(/hex/);
    expect((await call({ digest: '0x1234', curve: 'rsa' })).content[0].text).toMatch(/curve/);
    const prev = process.env.PASSKI_AGENT_DIR;
    process.env.PASSKI_AGENT_DIR = dir;
    try { expect((await call({ digest: '0x1234' })).content[0].text).toMatch(/no secp256k1 dWallet/); }
    finally { if (prev === undefined) delete process.env.PASSKI_AGENT_DIR; else process.env.PASSKI_AGENT_DIR = prev; }
  });
});

