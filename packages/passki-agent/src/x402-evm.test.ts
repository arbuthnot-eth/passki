import { afterEach, describe, expect, test } from 'bun:test';
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverTypedDataAddress, hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  BASE_NETWORKS, MAX_AUTHORIZATION_WINDOW_SECONDS, bytesToHex, chooseX402Rail, encodeBasePaymentHeaders, eip3009Digest,
  evmAccountFromPrivateKey, generateEvmPrivateKey, normalizeBaseNetwork, recoverEip3009Signer, selectBasePayment,
  signBaseAuthorization, x402FetchMultiChain, type Eip3009Authorization,
} from './x402-evm.js';
import { SUI_USDC_COIN, decodeX402Header, readPaymentRequired, type X402Accept } from './x402.js';
import { PasskiAgent, receiptFromPaidFetch, signAgentReceipt, verifyAgentReceipt } from './index.js';

// Well-known throwaway test key (not a real wallet).
const PK = '0x' + '11'.repeat(32);
const account = evmAccountFromPrivateKey(PK);
const viemAcct = privateKeyToAccount(PK);
const PAY_TO = '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d';
const SUI_PAY_TO = '0x' + 'ab'.repeat(32);
const b64 = (o: unknown) => btoa(JSON.stringify(o));
const TYPES = { TransferWithAuthorization: [
  { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
  { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
] } as const;

const baseOpt = (o: Partial<X402Accept> & { network?: string } = {}): X402Accept => ({
  scheme: 'exact', network: 'eip155:8453', amount: '25000', asset: BASE_NETWORKS['eip155:8453'].usdc, payTo: PAY_TO, ...o,
});
const sepoliaOpt = (o: Partial<X402Accept> = {}): X402Accept => baseOpt({ network: 'eip155:84532', asset: BASE_NETWORKS['eip155:84532'].usdc, ...o });
const suiOpt = (amount = '25000'): X402Accept => ({ scheme: 'exact', network: 'sui:mainnet', amount, asset: SUI_USDC_COIN['sui:mainnet'], payTo: SUI_PAY_TO });

/** Fake x402 server: 402 until a payment header arrives. Records requests. */
function server(accepts: X402Accept[], o: { v?: 1 | 2; settleTx?: string; reject?: boolean } = {}) {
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
    if (o.reject) return new Response(JSON.stringify({ error: 'invalid payment' }), { status: 402 });
    return new Response(JSON.stringify({ item: 'secret' }), {
      status: 200, headers: { 'payment-response': b64({ success: true, network: 'base', ...(o.settleTx ? { transaction: o.settleTx } : {}) }) },
    });
  }) as typeof fetch;
  return { calls, f };
}

async function viemRecover(network: 'eip155:8453' | 'eip155:84532', auth: Eip3009Authorization, signature: string, domainName?: string) {
  const info = BASE_NETWORKS[network];
  return recoverTypedDataAddress({
    domain: { name: domainName ?? info.domainName, version: info.domainVersion, chainId: info.chainId, verifyingContract: info.usdc as `0x${string}` },
    types: TYPES, primaryType: 'TransferWithAuthorization',
    message: { from: auth.from as any, to: auth.to as any, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore), nonce: auth.nonce as any },
    signature: signature as any,
  });
}

const savedEnv = process.env.PASSKI_EVM_PRIVATE_KEY;
afterEach(() => { if (savedEnv === undefined) delete process.env.PASSKI_EVM_PRIVATE_KEY; else process.env.PASSKI_EVM_PRIVATE_KEY = savedEnv; });

describe('Base networks and selection', () => {
  test('normalizes v1 names and CAIP-2 ids', () => {
    expect(normalizeBaseNetwork('base')).toBe('eip155:8453');
    expect(normalizeBaseNetwork('BASE')).toBe('eip155:8453');
    expect(normalizeBaseNetwork('eip155:8453')).toBe('eip155:8453');
    expect(normalizeBaseNetwork('base-sepolia')).toBe('base-sepolia' && 'eip155:84532');
    expect(normalizeBaseNetwork('eip155:84532')).toBe('eip155:84532');
    expect(normalizeBaseNetwork('eip155:1')).toBeNull();
    expect(normalizeBaseNetwork('sui:mainnet')).toBeNull();
  });

  test('selects Base mainnet USDC before Sepolia, accepts v1 "base" and checksummed asset', () => {
    expect(selectBasePayment([sepoliaOpt(), baseOpt()])!.network).toBe('eip155:8453');
    expect(selectBasePayment([sepoliaOpt()])!.network).toBe('eip155:84532');
    const v1 = selectBasePayment([baseOpt({ network: 'base', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', maxAmountRequired: '5' } as any)])!;
    expect(v1).toMatchObject({ network: 'eip155:8453', chainId: 8453, domainName: 'USD Coin', payTo: PAY_TO.toLowerCase() });
    expect(selectBasePayment([sepoliaOpt()])!.domainName).toBe('USDC');
  });

  test('rejects wrong asset, scheme, recipient, or amount', () => {
    expect(selectBasePayment([baseOpt({ asset: BASE_NETWORKS['eip155:84532'].usdc })])).toBeNull(); // Sepolia USDC on mainnet
    expect(selectBasePayment([baseOpt({ scheme: 'upto' })])).toBeNull();
    expect(selectBasePayment([baseOpt({ payTo: SUI_PAY_TO })])).toBeNull();
    expect(selectBasePayment([baseOpt({ amount: '1.5' })])).toBeNull();
    expect(selectBasePayment([suiOpt()])).toBeNull();
  });

  test('uses extra.name / extra.version and maxTimeoutSeconds from the requirement', () => {
    const c = selectBasePayment([{ ...baseOpt(), extra: { name: 'USD Coin', version: '2' }, maxTimeoutSeconds: 60 } as any])!;
    expect(c).toMatchObject({ domainName: 'USD Coin', domainVersion: '2', maxTimeoutSeconds: 60 });
  });
});

describe('EVM keys and EIP-712', () => {
  test('derives the same address as viem; rejects malformed keys without echoing them', () => {
    expect(account.address).toBe(viemAcct.address.toLowerCase());
    expect(evmAccountFromPrivateKey('11'.repeat(32)).address).toBe(account.address);
    expect(() => evmAccountFromPrivateKey('0xdeadbeef')).toThrow(/32 bytes/);
    expect(() => evmAccountFromPrivateKey('zz'.repeat(32))).toThrow(/32 bytes/);
    expect(() => evmAccountFromPrivateKey('ff'.repeat(32))).toThrow(/out of range/);
    try { evmAccountFromPrivateKey('0x1234secret'); } catch (e) { expect(String(e)).not.toContain('secret'); }
    const g = generateEvmPrivateKey();
    expect(g).toMatch(/^0x[0-9a-f]{64}$/);
    expect(evmAccountFromPrivateKey(g).address).toBe(privateKeyToAccount(g as any).address.toLowerCase());
  });

  test('EIP-712 digest matches viem hashTypedData on Base mainnet and Sepolia', async () => {
    const auth: Eip3009Authorization = { from: account.address, to: PAY_TO.toLowerCase(), value: '25000', validAfter: '0', validBefore: '2000000000', nonce: '0x' + 'ab'.repeat(32) };
    for (const n of ['eip155:8453', 'eip155:84532'] as const) {
      const info = BASE_NETWORKS[n];
      const mine = bytesToHex(eip3009Digest({ name: info.domainName, version: info.domainVersion, chainId: info.chainId, verifyingContract: info.usdc }, auth));
      const theirs = hashTypedData({
        domain: { name: info.domainName, version: info.domainVersion, chainId: info.chainId, verifyingContract: info.usdc as any },
        types: TYPES, primaryType: 'TransferWithAuthorization',
        message: { from: auth.from as any, to: auth.to as any, value: 25000n, validAfter: 0n, validBefore: 2000000000n, nonce: auth.nonce as any },
      });
      expect(mine).toBe(theirs);
    }
  });

  test('signature matches viem signTypedData and recovers to the payer', async () => {
    const choice = selectBasePayment([baseOpt()])!;
    const signed = signBaseAuthorization(choice, account, { now: 1_800_000_000_000, nonce: '0x' + 'cd'.repeat(32) });
    const a = signed.authorization;
    const expected = await viemAcct.signTypedData({
      domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_NETWORKS['eip155:8453'].usdc as any },
      types: TYPES, primaryType: 'TransferWithAuthorization',
      message: { from: a.from as any, to: a.to as any, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as any },
    });
    expect(signed.signature).toBe(expected);
    expect((await viemRecover('eip155:8453', a, signed.signature)).toLowerCase()).toBe(account.address);
    const info = BASE_NETWORKS['eip155:8453'];
    expect(recoverEip3009Signer({ name: info.domainName, version: info.domainVersion, chainId: info.chainId, verifyingContract: info.usdc }, a, signed.signature)).toBe(account.address);
  });

  test('authorization: random 32-byte nonce, bounded validity window, fields bound to the requirement', () => {
    const choice = selectBasePayment([baseOpt({ payTo: PAY_TO })])!;
    const s1 = signBaseAuthorization(choice, account, { now: 1_800_000_000_000 });
    const s2 = signBaseAuthorization(choice, account, { now: 1_800_000_000_000 });
    expect(s1.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s1.authorization.nonce).not.toBe(s2.authorization.nonce);
    expect(s1.authorization).toMatchObject({ from: account.address, to: PAY_TO.toLowerCase(), value: '25000' });
    expect(Number(s1.authorization.validAfter)).toBe(1_800_000_000 - 60);
    expect(Number(s1.authorization.validBefore)).toBe(1_800_000_000 + 300);
    const short = signBaseAuthorization(selectBasePayment([{ ...baseOpt(), maxTimeoutSeconds: 45 } as any])!, account, { now: 1_800_000_000_000 });
    expect(Number(short.authorization.validBefore)).toBe(1_800_000_000 + 45);
    const huge = signBaseAuthorization(selectBasePayment([{ ...baseOpt(), maxTimeoutSeconds: 86400 * 30 } as any])!, account, { now: 1_800_000_000_000 });
    expect(Number(huge.authorization.validBefore)).toBe(1_800_000_000 + MAX_AUTHORIZATION_WINDOW_SECONDS);
  });

  test('header encoding: v1 X-PAYMENT with "base", v2 PAYMENT-SIGNATURE with CAIP-2 + accepted', () => {
    const choice = selectBasePayment([baseOpt({ network: 'base' })])!;
    const signed = signBaseAuthorization(choice, account);
    const v1 = encodeBasePaymentHeaders({ x402Version: 1, choice, signed });
    expect(Object.keys(v1)).toEqual(['x-payment']);
    expect(decodeX402Header(v1['x-payment'])).toMatchObject({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature: signed.signature, authorization: signed.authorization } });
    const v2 = encodeBasePaymentHeaders({ x402Version: 2, choice: selectBasePayment([sepoliaOpt({ network: 'base-sepolia' })])!, signed });
    expect(Object.keys(v2)).toEqual(['payment-signature']);
    expect(decodeX402Header(v2['payment-signature'])).toMatchObject({ x402Version: 2, scheme: 'exact', network: 'eip155:84532', accepted: { scheme: 'exact', network: 'eip155:84532' } });
  });
});

describe('Sui vs Base rail selection', () => {
  const req = (accepts: X402Accept[]) => ({ x402Version: 2, accepts, source: 'header' as const });
  test('Sui first by default; Base fallback when no Sui option; Base first with preferNetwork base', () => {
    expect(chooseX402Rail(req([baseOpt(), suiOpt()]), { evmAccount: account })).toMatchObject({ rail: 'sui' });
    expect(chooseX402Rail(req([baseOpt(), suiOpt()]), { evmAccount: account, preferNetwork: 'base' })).toMatchObject({ rail: 'base' });
    expect(chooseX402Rail(req([baseOpt()]), { evmAccount: account })).toMatchObject({ rail: 'base' });
    expect(chooseX402Rail(req([suiOpt()]), { evmAccount: account, preferNetwork: 'base' })).toMatchObject({ rail: 'sui' });
  });
  test('without an EVM key, Base options are ignored', () => {
    expect(chooseX402Rail(req([baseOpt()]), {})).toBeNull();
    expect(chooseX402Rail(req([baseOpt(), suiOpt()]), { preferNetwork: 'base' })).toMatchObject({ rail: 'sui' });
  });
});

describe('Base x402 fetch', () => {
  test('v2: pays a Base-only 402 with PAYMENT-SIGNATURE and reports the settlement tx', async () => {
    const tx = '0x' + '12'.repeat(32);
    const s = server([baseOpt()], { settleTx: tx });
    const r = await x402FetchMultiChain('https://api.example.com/r', {}, { pay: async () => { throw new Error('sui pay must not run'); }, fetch: s.f, evmAccount: account });
    expect(r.status).toBe(200);
    expect(s.calls).toHaveLength(2);
    const h = decodeX402Header(s.calls[1].headers.get('payment-signature'))!;
    expect(h).toMatchObject({ x402Version: 2, network: 'eip155:8453', scheme: 'exact' });
    const p = h.payload as { signature: string; authorization: Eip3009Authorization };
    expect((await viemRecover('eip155:8453', p.authorization, p.signature)).toLowerCase()).toBe(account.address);
    expect(p.authorization.to).toBe(PAY_TO.toLowerCase());
    expect(r.paid).toMatchObject({ digest: tx, network: 'eip155:8453', asset: 'USDC', amount: '25000', rail: 'base-eip3009', payer: account.address, nonce: p.authorization.nonce });
  });

  test('v1: pays a body 402 on Base Sepolia with X-PAYMENT; digest falls back to the nonce without a tx hash', async () => {
    const s = server([sepoliaOpt({ network: 'base-sepolia' })], { v: 1 });
    const r = await x402FetchMultiChain('https://api.example.com/r', {}, { pay: async () => 'x', fetch: s.f, evmAccount: account });
    expect(r.status).toBe(200);
    expect(s.calls[1].headers.get('payment-signature')).toBeNull();
    const h = decodeX402Header(s.calls[1].headers.get('x-payment'))!;
    expect(h).toMatchObject({ x402Version: 1, network: 'base-sepolia' });
    const p = h.payload as { signature: string; authorization: Eip3009Authorization };
    expect((await viemRecover('eip155:84532', p.authorization, p.signature)).toLowerCase()).toBe(account.address);
    expect(r.paid).toMatchObject({ network: 'eip155:84532', digest: p.authorization.nonce });
  });

  test('price ceiling: refuses Base prices over maxPrice.USDC (default 1 USDC) without signing', async () => {
    const s = server([baseOpt({ amount: '1000001' })]);
    await expect(x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: s.f, evmAccount: account })).rejects.toThrow(/over the ceiling/);
    expect(s.calls).toHaveLength(1);
    const s2 = server([baseOpt({ amount: '5000' })]);
    await expect(x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: s2.f, evmAccount: account, maxPrice: { USDC: 4999n } })).rejects.toThrow(/over the ceiling of 4999/);
    const s3 = server([baseOpt({ amount: '5000' })]);
    expect((await x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: s3.f, evmAccount: account, maxPrice: { USDC: 5000n } })).ok).toBe(true);
  });

  test('no EVM key: Base-only 402 explains that an EVM key is needed', async () => {
    const s = server([baseOpt()]);
    await expect(x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: s.f })).rejects.toThrow(/no EVM key is configured/);
  });

  test('Sui option present: pays on Sui through the unchanged Sui flow', async () => {
    const s = server([baseOpt(), suiOpt()]);
    let paidChoice: unknown = null;
    const r = await x402FetchMultiChain('https://x', {}, { pay: async (c) => { paidChoice = c.network; return 'SuiDigest111'; }, fetch: s.f, evmAccount: account });
    expect(paidChoice).toBe('sui:mainnet');
    expect(r.paid).toMatchObject({ digest: 'SuiDigest111', network: 'sui:mainnet' });
    expect(decodeX402Header(s.calls[1].headers.get('payment-signature'))).toMatchObject({ payload: { digest: 'SuiDigest111' } });
  });

  test('rejected payment (still 402) is not reported as paid', async () => {
    const s = server([baseOpt()], { reject: true });
    const r = await x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: s.f, evmAccount: account });
    expect(r.status).toBe(402);
    expect(r.paid).toBeNull();
  });

  test('free resources pass through', async () => {
    const f = (async () => new Response('{"ok":1}', { status: 200 })) as typeof fetch;
    expect(await x402FetchMultiChain('https://x', {}, { pay: async () => 'x', fetch: f, evmAccount: account })).toMatchObject({ status: 200, paid: null });
  });
});

describe('PasskiAgent.fetch with Base + Walrus receipts', () => {
  test('agent without an EVM key stays Sui-only; with a key it pays Base', async () => {
    delete process.env.PASSKI_EVM_PRIVATE_KEY;
    const agent = PasskiAgent.generate();
    await expect(agent.fetch('https://x', {}, { fetch: server([baseOpt()]).f })).rejects.toThrow(/No Sui USDC\/SUI payment option/);
    expect(agent.evmAddress).toBeNull();
    agent.setEvmKey(PK);
    expect(agent.evmAddress).toBe(account.address);
    const r = await agent.fetch('https://x', {}, { fetch: server([baseOpt()]).f });
    expect(r.paid).toMatchObject({ rail: 'base-eip3009', network: 'eip155:8453' });
    expect(JSON.stringify(agent.toKeyFile())).not.toContain('11'.repeat(32));
    await expect(agent.fetch('https://x', {}, { fetch: server([baseOpt()]).f, evmKey: null })).rejects.toThrow(/No Sui USDC\/SUI payment option/);
  });

  test('per-call evmKey and PASSKI_EVM_PRIVATE_KEY env enable Base', async () => {
    delete process.env.PASSKI_EVM_PRIVATE_KEY;
    const agent = PasskiAgent.generate();
    expect((await agent.fetch('https://x', {}, { fetch: server([sepoliaOpt()]).f, evmKey: PK })).paid).toMatchObject({ network: 'eip155:84532' });
    process.env.PASSKI_EVM_PRIVATE_KEY = PK;
    expect((await agent.fetch('https://x', {}, { fetch: server([baseOpt()]).f })).paid).toMatchObject({ network: 'eip155:8453' });
  });

  test('Walrus receipt envelope for a Base payment: signed by the agent ML-DSA-65 key, records Base USDC + tx', async () => {
    const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-base-bot' });
    agent.setEvmKey(PK);
    const tx = '0x' + '34'.repeat(32);
    const uploads: string[] = [];
    const walrusFetch = (async (_u: string, init: RequestInit = {}) => {
      uploads.push(String(init.body));
      return new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde' } } }), { status: 200 });
    }) as typeof fetch;
    const s = server([baseOpt()], { settleTx: tx });
    const r = await agent.fetch('https://api.example.com/paid', {}, { fetch: s.f, walrusReceipt: { publisherUrl: 'https://pub.example' }, walrusFetch });
    expect(r.paid).toMatchObject({ digest: tx, rail: 'base-eip3009' });
    if (!r.walrusReceipt?.ok) console.log(r.walrusReceipt);
    expect(r.walrusReceipt?.ok).toBe(true);
    const env = r.walrusReceipt!.envelope;
    expect(env.receipt).toMatchObject({ protocol: 'x402', palias: 'zq-base-bot.passki.eth', agentAddress: agent.address, txDigest: tx, amount: '25000', asset: BASE_NETWORKS['eip155:8453'].usdc, recipient: PAY_TO.toLowerCase() });
    expect(JSON.stringify(env)).not.toContain(PK.slice(2));
    const v = await verifyAgentReceipt(env);
    expect(v.valid ?? (v as any).ok).toBe(true);
    expect(uploads).toHaveLength(1);

    // Same envelope built directly from the paid result.
    const receipt = receiptFromPaidFetch({ protocol: 'x402', palias: agent.fullName, agentAddress: agent.address, url: 'https://api.example.com/paid', method: 'GET', challenge: null, result: r });
    const signed = await signAgentReceipt(receipt, agent);
    expect((await verifyAgentReceipt(signed)).receiptHash ?? signed.receiptHash).toBe(signed.receiptHash);
  });

  test('fetchWithSuiPay falls back to Base x402 when no SuiPay challenge applies', async () => {
    const agent = PasskiAgent.generate();
    agent.setEvmKey(PK);
    const r = await agent.fetchWithSuiPay('https://x', {}, { suipay: { grantId: '0x' + '01'.repeat(32) }, fetch: server([baseOpt()]).f });
    expect(r.paid).toMatchObject({ rail: 'base-eip3009' });
  });
});

describe('CLI evm-key', () => {
  test('generates a 0600 EVM key file and prints only the address', () => {
    const d = mkdtempSync(join(tmpdir(), 'passki-evm-'));
    try {
      const cli = join(import.meta.dir, 'cli.ts');
      const run = (a: string[]) => Bun.spawnSync([process.execPath, cli, ...a], { env: { ...process.env, PASSKI_AGENT_DIR: d, PASSKI_EVM_PRIVATE_KEY: '' } });
      const g = run(['evm-key', 'zq-evm', '--generate']);
      expect(g.exitCode).toBe(0);
      const out = JSON.parse(g.stdout.toString());
      const file = join(d, 'zq-evm.evm.key');
      // One open file descriptor: check permissions and read the key from the same fd.
      const fd = openSync(file, 'r');
      let key = '';
      try {
        expect(fstatSync(fd).mode & 0o777).toBe(0o600);
        key = readFileSync(fd, 'utf8').trim();
      } finally { closeSync(fd); }
      expect(key).toMatch(/^0x[0-9a-f]{64}$/);
      expect(out.evmAddress).toBe(evmAccountFromPrivateKey(key).address);
      expect(g.stdout.toString()).not.toContain(key.slice(2));
      const again = run(['evm-key', 'zq-evm', '--generate']);
      expect(JSON.parse(again.stdout.toString()).evmAddress).toBe(out.evmAddress);
      writeFileSync(join(d, 'other.evm.key'), 'nope');
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});
