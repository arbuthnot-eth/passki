import { afterAll, describe, expect, test } from 'bun:test';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { createDWalletEvmX402Signer, evmAddressFromPublicKey, setAgentDWalletBackendFactory, type DWalletPolicyApproval } from '../dwallet-sign.js';
import {
  BASE_NETWORKS, X402PaymentUnsettledError, evmAccountFromPrivateKey, x402FetchMultiChain, type MultiChainX402Options,
} from '../x402-evm.js';
import type { DWalletSignBackend } from '../../../../src/client/dwallet-sign.js';

// Throwaway test key, never a real wallet.
const PK = '0x' + '42'.repeat(32);
const KEY = Uint8Array.from(Buffer.from(PK.slice(2), 'hex'));
const account = evmAccountFromPrivateKey(PK);
const URL_ = 'https://api.example/paid?q=1';
const TX = '0x' + 'ab'.repeat(32);
const accepts = [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', asset: BASE_NETWORKS['eip155:8453'].usdc, payTo: '0x' + 'cc'.repeat(20), maxTimeoutSeconds: 60 }];
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');

type Step = number | 'network' | { status: number; receipt: unknown };
/** Answers 402 to unpaid requests; paid ones follow `steps`, then 200. */
function seller(steps: Step[]) {
  const signatures: string[] = [];
  let hits = 0;
  const f = (async (_u: string, init: RequestInit = {}) => {
    hits++;
    const sig = new Headers(init.headers).get('payment-signature');
    if (!sig) return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, accepts }) } });
    signatures.push(sig);
    const s = steps.shift() ?? 200;
    if (s === 'network') throw new TypeError('connection reset');
    if (typeof s === 'object') return new Response('{}', { status: s.status, headers: { 'payment-response': b64(s.receipt) } });
    return new Response('{"ok":1}', { status: s });
  }) as unknown as typeof fetch;
  return { f, signatures, hits: () => hits };
}
const opts = (f: typeof fetch, more: Partial<MultiChainX402Options> = {}): MultiChainX402Options =>
  ({ pay: async () => { throw new Error('no Sui payment'); }, fetch: f, evmAccount: account, ...more });

describe('a payment the seller got but did not confirm is never signed twice', () => {
  for (const status of [500, 503, 402]) {
    test(`HTTP ${status}: returns retryPayment, and the retry sends the same signature`, async () => {
      const s = seller([status]);
      const r = await x402FetchMultiChain(URL_, {}, opts(s.f));
      expect(r.status).toBe(status);
      expect(r.paid).toBeNull();
      expect(typeof r.retryPayment).toBe('string');
      const again = await x402FetchMultiChain(URL_, {}, opts(s.f, { retryPayment: r.retryPayment }));
      expect(again.status).toBe(200);
      expect(again.paid).toMatchObject({ amount: '5000', payer: account.address });
      expect(again.retryPayment).toBeUndefined();
      expect(s.signatures).toHaveLength(2);
      expect(s.signatures[1]).toBe(s.signatures[0]);
    });
  }

  test('a dropped connection throws an error that carries retryPayment', async () => {
    const s = seller(['network']);
    const e = await x402FetchMultiChain(URL_, {}, opts(s.f)).catch((x) => x);
    expect(e).toBeInstanceOf(X402PaymentUnsettledError);
    expect((await x402FetchMultiChain(URL_, {}, opts(s.f, { retryPayment: e.retryPayment }))).ok).toBe(true);
    expect(s.signatures[1]).toBe(s.signatures[0]);
  });

  test('an error response whose receipt shows settlement is reported as paid', async () => {
    const s = seller([{ status: 500, receipt: { success: true, transaction: TX } }]);
    const r = await x402FetchMultiChain(URL_, {}, opts(s.f));
    expect(r.ok).toBe(false);
    expect(r.paid).toMatchObject({ digest: TX, amount: '5000' });
    expect(r.retryPayment).toBeDefined();
  });

  test('retryPayment is refused for another url, method or body, after expiry, or when malformed, before any request', async () => {
    const s = seller([500]);
    const init = { method: 'POST', body: 'a' };
    const { retryPayment } = await x402FetchMultiChain(URL_, init, opts(s.f));
    const before = s.hits();
    const go = (u: string, i: RequestInit, token = retryPayment, now = Date.now()) => x402FetchMultiChain(u, i, opts(s.f, { retryPayment: token, now: () => now }));
    await expect(go('https://evil.example/paid?q=1', init)).rejects.toThrow(/different request/);
    await expect(go(URL_, { method: 'PUT', body: 'a' })).rejects.toThrow(/different request/);
    await expect(go(URL_, { method: 'POST', body: 'b' })).rejects.toThrow(/different request/);
    await expect(go(URL_, init, retryPayment, Date.now() + 3_600_000)).rejects.toThrow(/expired/);
    await expect(go(URL_, init, 'nonsense')).rejects.toThrow(/not valid/);
    expect(s.hits()).toBe(before);
  });
});

describe('dWallet signer: the policy records the real origin and amount', () => {
  const eth = evmAddressFromPublicKey(secp256k1.getPublicKey(KEY, false));
  const META = { dwalletId: '0x' + 'd1'.repeat(32), addresses: { ethereum: eth } };
  const agent = { address: '0x' + 'aa'.repeat(32), ikaEncryptionSeed: () => new Uint8Array(32), executeTransaction: async () => 'x' };
  const policy = (p: Partial<DWalletPolicyApproval>): DWalletPolicyApproval => ({ policyId: '0x' + 'e1'.repeat(32), cardId: 1, ...p });
  afterAll(() => setAgentDWalletBackendFactory(null));
  function ika() {
    let signed = 0;
    const backend: DWalletSignBackend = {
      async requestPresigns(n) { return Array.from({ length: n }, (_, i) => ({ presignId: 'p' + i, capId: 'c' + i })); },
      async waitPresigns(refs) { return refs.map((r) => ({ ...r, presign: {} })); },
      async requestSigns(items) { signed += items.length; return items.map((i) => Buffer.from(i.message).toString('hex')); },
      async waitSignatures(ids) { return ids.map((id) => secp256k1.sign(keccak_256(Uint8Array.from(Buffer.from(id, 'hex'))), KEY, { prehash: false, format: 'compact', lowS: true } as never) as Uint8Array); },
    };
    setAgentDWalletBackendFactory(async () => backend); // never load the real Ika SDK
    return { signed: () => signed };
  }

  test('another origin or a different amount is refused before signing', async () => {
    for (const p of [{ origin: 'https://cheap.example' }, { origin: new TextEncoder().encode('https://cheap.example') }, { origin: 'https://api.example', amountMicroUsd: 1 }]) {
      const k = ika();
      const signer = createDWalletEvmX402Signer({ agent, metadata: META, policy: policy(p) });
      await expect(signer.fetch(URL_, {}, { fetch: seller([]).f })).rejects.toThrow(/policy (origin|amount)/i);
      expect(k.signed()).toBe(0);
    }
  });

  test('the matching origin, or none, pays', async () => {
    for (const p of [{ origin: 'https://api.example' }, {}]) {
      const k = ika();
      const signer = createDWalletEvmX402Signer({ agent, metadata: META, policy: policy(p) });
      expect((await signer.fetch(URL_, {}, { fetch: seller([]).f })).ok).toBe(true);
      expect(k.signed()).toBe(1);
    }
  });

  describe('Tempo MPP', () => {
    const challenge = (mode: 'pull' | 'push', amount = '5000') => 'Payment id="c1", realm="api.example", method="tempo", intent="charge", expires="' + new Date(Date.now() + 200_000).toISOString() + '", request="'
      + Buffer.from(JSON.stringify({ amount, currency: '0x20c000000000000000000000b9537d11c60e8b50', recipient: '0x' + 'cc'.repeat(20), methodDetails: { chainId: 4217, supportedModes: [mode] } })).toString('base64url') + '"';
    /** Tempo seller plus its RPC. `broadcasts` holds every raw transaction the RPC was given. */
    function tempo(mode: 'pull' | 'push', steps: Array<number | 'network'>, rpcFails = 0, amount?: string) {
      const credentials: string[] = [];
      const broadcasts: string[] = [];
      const f = (async (u: string | URL, init: RequestInit = {}) => {
        if (new URL(String(u)).host === 'rpc.tempo.xyz') {
          const { method, params } = JSON.parse(String(init.body));
          if (method !== 'eth_sendRawTransaction') return Response.json({ result: '0x1' });
          broadcasts.push(params[0]);
          if (rpcFails-- > 0) throw new TypeError('timeout');
          return Response.json({ result: '0x' + Buffer.from(keccak_256(Uint8Array.from(Buffer.from(params[0].slice(2), 'hex')))).toString('hex') });
        }
        const c = new Headers(init.headers).get('authorization');
        if (!c) return new Response('{}', { status: 402, headers: { 'www-authenticate': challenge(mode, amount) } });
        credentials.push(c);
        const s = steps.shift() ?? 200;
        if (s === 'network') throw new TypeError('connection reset');
        return new Response('{"ok":1}', { status: s });
      }) as unknown as typeof fetch;
      return { f, credentials, broadcasts };
    }

    for (const mode of ['pull', 'push'] as const) for (const step of [500, 402, 'network'] as const) {
      test(`${mode}, ${step}: the retry sends the same payment and signs nothing`, async () => {
        const k = ika();
        const signer = createDWalletEvmX402Signer({ agent, metadata: META });
        const s = tempo(mode, [step]);
        const r = await signer.fetch(URL_, {}, { fetch: s.f }).catch((e) => e);
        if (step === 'network') expect(r).toBeInstanceOf(X402PaymentUnsettledError); else expect(r.paid).toBeNull();
        const again = await signer.fetch(URL_, {}, { fetch: s.f, retryPayment: r.retryPayment });
        expect(again.paid).toMatchObject({ rail: 'tempo-mpp', amount: '5000' });
        expect(k.signed()).toBe(1);
        expect(new Set(s.credentials).size).toBe(1);
        expect(new Set(s.broadcasts).size).toBe(mode === 'push' ? 1 : 0);
      });
    }

    test('push: when the broadcast times out, the retry broadcasts the same transaction', async () => {
      const k = ika();
      const signer = createDWalletEvmX402Signer({ agent, metadata: META });
      const s = tempo('push', [], 1);
      const e = await signer.fetch(URL_, {}, { fetch: s.f }).catch((x) => x);
      expect(e).toBeInstanceOf(X402PaymentUnsettledError);
      expect((await signer.fetch(URL_, {}, { fetch: s.f, retryPayment: e.retryPayment })).ok).toBe(true);
      expect(k.signed()).toBe(1);
      expect(s.broadcasts).toHaveLength(2);
      expect(s.broadcasts[1]).toBe(s.broadcasts[0]);
    });

    test('a pull payment is refused after it expires, and for another request', async () => {
      ika();
      const signer = createDWalletEvmX402Signer({ agent, metadata: META });
      const s = tempo('pull', [500]);
      const { retryPayment } = await signer.fetch(URL_, {}, { fetch: s.f });
      await expect(signer.fetch(URL_, {}, { fetch: s.f, retryPayment, now: () => Date.now() + 600_000 })).rejects.toThrow(/expired/);
      await expect(signer.fetch('https://evil.example/', {}, { fetch: s.f, retryPayment })).rejects.toThrow(/different request/);
      expect(s.credentials).toHaveLength(1);
    });

    test('a policy with a different amount is refused before signing', async () => {
      const k = ika();
      const signer = createDWalletEvmX402Signer({ agent, metadata: META, policy: policy({ amountMicroUsd: 1 }) });
      await expect(signer.fetch(URL_, {}, { fetch: tempo('pull', []).f })).rejects.toThrow(/policy amount/i);
      expect(k.signed()).toBe(0);
    });
  });

  test('retrying with retryPayment asks Ika for no second signature', async () => {
    const k = ika();
    const signer = createDWalletEvmX402Signer({ agent, metadata: META });
    const s = seller([503]);
    const r = await signer.fetch(URL_, {}, { fetch: s.f });
    expect((await signer.fetch(URL_, {}, { fetch: s.f, retryPayment: r.retryPayment })).ok).toBe(true);
    expect(k.signed()).toBe(1);
  });
});
