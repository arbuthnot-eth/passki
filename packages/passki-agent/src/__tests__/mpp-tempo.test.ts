import { describe, expect, test } from 'bun:test';
import { keccak256, recoverAddress, recoverTypedDataAddress, toRlp, type Address, type Hex } from 'viem';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  TEMPO_CHAIN_ID,
  TEMPO_EXPIRING_NONCE_KEY,
  TEMPO_TOKENS,
  buildTempoProofSigningDigest,
  buildTempoTxSigningPayload,
  decodeMppReceipt,
  encodeMppCredential,
  encodeTempoAttributionMemo,
  encodeTip20Transfer,
  encodeTip20TransferWithMemo,
  parseMppChallenges,
  selectTempoChargeChallenge,
  serializeSignedTempoTx,
  tempoMppFetch,
  verifyTempoAttributionMemo,
  type TempoChargeChallenge,
} from '../mpp-tempo.js';
import {
  createDWalletEvmX402Signer,
  evmAddressFromPublicKey,
  type AgentDWalletMetadata,
  type AgentDWalletSigner,
} from '../dwallet-sign.js';
import type { DWalletSignBackend } from '../../../../src/client/dwallet-sign.js';

// Deterministic test secp256k1 keypair simulating the remote Ika 2PC-MPC network (never stored in agent).
const IKA_SIM_PRIV = Uint8Array.from(Buffer.from('11'.repeat(32), 'hex'));
const IKA_SIM_PUB = secp256k1.getPublicKey(IKA_SIM_PRIV, false);
const DWALLET_ADDR = evmAddressFromPublicKey(IKA_SIM_PUB) as Address;
const DWALLET_META: AgentDWalletMetadata = {
  dwalletId: '0x' + 'ab'.repeat(32),
  curve: 'secp256k1',
  addresses: { ethereum: DWALLET_ADDR },
};
const FAKE_AGENT: AgentDWalletSigner = {
  address: '0x' + 'cc'.repeat(32),
  ikaEncryptionSeed: () => new Uint8Array(32),
  executeTransaction: async () => 'fake-digest',
};

function makeFakeIkaBackend(onSign?: (msg: Uint8Array) => void): DWalletSignBackend {
  let pending: Uint8Array[] = [];
  return {
    requestPresigns: async (n: number) => Array.from({ length: n }, (_, i) => ({ presignId: `ps-${i}`, capId: `cap-${i}` })),
    waitPresigns: async (refs) => refs.map((r) => ({ ...r, presign: {} })),
    requestSigns: async (items) => {
      pending = items.map((it) => {
        onSign?.(it.message);
        const digest = keccak_256(it.message);
        return secp256k1.sign(digest, IKA_SIM_PRIV, { prehash: false, lowS: true } as never) as Uint8Array;
      });
      return items.map((_, i) => `sign-${i}`);
    },
    waitSignatures: async () => pending,
  };
}

function b64urlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeTempoChallengeHeader(opts: {
  id?: string;
  realm?: string;
  amount?: string;
  currency?: string;
  recipient?: string;
  chainId?: number;
  feePayer?: boolean;
  memo?: string;
  splits?: Array<{ amount: string; recipient: string; memo?: string }>;
  supportedModes?: Array<'pull' | 'push'>;
  expires?: string;
  digest?: string;
  header?: string;
  opaque?: Record<string, string>;
} = {}): string {
  const reqObj: Record<string, unknown> = {
    amount: opts.amount ?? '5000000',
    currency: opts.currency ?? TEMPO_TOKENS.ousd,
    recipient: opts.recipient ?? '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  };
  const md: Record<string, unknown> = {};
  if (opts.chainId !== undefined) md.chainId = opts.chainId;
  if (opts.feePayer !== undefined) md.feePayer = opts.feePayer;
  if (opts.memo !== undefined) md.memo = opts.memo;
  if (opts.splits !== undefined) md.splits = opts.splits;
  if (opts.supportedModes !== undefined) md.supportedModes = opts.supportedModes;
  if (Object.keys(md).length) reqObj.methodDetails = md;

  const parts = [
    `id="${opts.id ?? 'kM9xPqWvT2nJrHsY4aDfEb'}"`,
    `realm="${opts.realm ?? 'openrouter.ai'}"`,
    `method="tempo"`,
    `intent="charge"`,
    `request="${b64urlJson(reqObj)}"`,
  ];
  if (opts.expires) parts.push(`expires="${opts.expires}"`);
  if (opts.digest) parts.push(`digest="${opts.digest}"`);
  if (opts.header) parts.push(`header="${opts.header}"`);
  if (opts.opaque) parts.push(`opaque="${b64urlJson(opts.opaque)}"`);
  return `Payment ${parts.join(', ')}`;
}

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const EXPIRES_FUTURE = new Date(NOW + 300_000).toISOString();
const EXPIRES_PAST = new Date(NOW - 5_000).toISOString();
const RECIPIENT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const SPLIT_RECIPIENT = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('Keyless Tempo MPP (draft-httpauth-payment-01 + draft-tempo-charge-00)', () => {
  test('encodes and verifies the official IETF draft-tempo-charge-00 attribution memo test vector', () => {
    // Official vector from tempoxyz/mpp-specs draft-tempo-charge-00.md
    const memo = encodeTempoAttributionMemo({
      realm: 'api.example.com',
      clientId: 'my-app',
      challengeId: 'kM9xPqWvT2nJrHsY4aDfEb',
    });
    expect(memo).toBe('0xef1ed712011ece072f76bd8b82350e3a180fb9d0177aa2f3711128fb265e760d');
    expect(verifyTempoAttributionMemo(memo, { realm: 'api.example.com', challengeId: 'kM9xPqWvT2nJrHsY4aDfEb' })).toBe(true);
    expect(verifyTempoAttributionMemo(memo, { realm: 'evil.example.com', challengeId: 'kM9xPqWvT2nJrHsY4aDfEb' })).toBe(false);
    expect(verifyTempoAttributionMemo(memo, { realm: 'api.example.com', challengeId: 'other-challenge' })).toBe(false);

    // Anonymous clientId uses 10 zero bytes at offset 15..24
    const anonMemo = encodeTempoAttributionMemo({ realm: 'api.example.com', challengeId: 'kM9xPqWvT2nJrHsY4aDfEb' });
    expect(anonMemo.slice(32, 52)).toBe('00'.repeat(10));
    expect(verifyTempoAttributionMemo(anonMemo, { realm: 'api.example.com', challengeId: 'kM9xPqWvT2nJrHsY4aDfEb' })).toBe(true);
  });

  test('parses multi-challenge WWW-Authenticate headers (Stripe card + Tempo USDC.e + Tempo OUSD) and preserves wire parameters', () => {
    const ousd = makeTempoChallengeHeader({
      id: 'ch_ousd',
      currency: TEMPO_TOKENS.ousd,
      amount: '5250000',
      chainId: TEMPO_CHAIN_ID.mainnet,
      header: 'Payment-Authorization',
      opaque: { pi: 'pi_openrouter_1' },
      expires: EXPIRES_FUTURE,
    });
    const usdce = makeTempoChallengeHeader({
      id: 'ch_usdce',
      currency: TEMPO_TOKENS.usdc,
      amount: '5250000',
      chainId: TEMPO_CHAIN_ID.mainnet,
      header: 'Payment-Authorization',
      expires: EXPIRES_FUTURE,
    });
    const stripeCard = `Payment id="ch_card", realm="openrouter.ai", method="stripe", intent="charge", request="${b64urlJson({ amount: '580', currency: 'usd' })}"`;
    const badHeader = `Payment id="ch_bad", realm="openrouter.ai", method="tempo", intent="charge", header="X-Evil", request="${b64urlJson({ amount: '100', currency: TEMPO_TOKENS.ousd, recipient: RECIPIENT })}"`;

    const combined = `${stripeCard}, ${badHeader}, ${usdce}, ${ousd}`;
    const parsed = parseMppChallenges(combined);
    // Unsupported custom header (X-Evil) is skipped per IETF draft req-core-026
    expect(parsed.map((c) => c.id)).toEqual(['ch_card', 'ch_usdce', 'ch_ousd']);

    const picked = selectTempoChargeChallenge(parsed, { preferCurrency: TEMPO_TOKENS.ousd, now: NOW });
    expect(picked?.id).toBe('ch_ousd');
    expect(picked?.header).toBe('Payment-Authorization');
    expect(picked?.opaqueRaw).toBe(b64urlJson({ pi: 'pi_openrouter_1' }));
    expect(picked?.amount).toBe(5_250_000n);
    expect(picked?.chainId).toBe(TEMPO_CHAIN_ID.mainnet);
  });

  test('serializes Tempo 0x76 transaction matching viem toRlp and recovers Ika dWallet signer (feePayer: true, splits, expiring nonce)', async () => {
    const memo = encodeTempoAttributionMemo({ realm: 'openrouter.ai', challengeId: 'ch_1' });
    const call1Data = encodeTip20TransferWithMemo(RECIPIENT, 900_000n, memo);
    const call2Data = encodeTip20Transfer(SPLIT_RECIPIENT, 100_000n);

    // TIP-1009 expiring nonce lane requires nonce === 0n (rejects non-zero nonce)
    expect(() =>
      buildTempoTxSigningPayload({
        chainId: TEMPO_CHAIN_ID.mainnet,
        maxPriorityFeePerGas: 1_000_000_000n,
        maxFeePerGas: 2_000_000_000n,
        gas: 180_000n,
        calls: [{ to: TEMPO_TOKENS.ousd, data: call1Data }],
        nonceKey: TEMPO_EXPIRING_NONCE_KEY,
        nonce: 42n,
      }),
    ).toThrow(/nonce = 0/i);

    const built = buildTempoTxSigningPayload({
      chainId: TEMPO_CHAIN_ID.mainnet,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      gas: 180_000n,
      calls: [
        { to: TEMPO_TOKENS.ousd, data: call1Data },
        { to: TEMPO_TOKENS.ousd, data: call2Data },
      ],
      nonceKey: TEMPO_EXPIRING_NONCE_KEY,
      nonce: 0n,
      validBefore: Math.floor(NOW / 1000) + 25,
      feePayer: true,
      feeToken: TEMPO_TOKENS.ousd, // MUST be omitted in RLP when feePayer: true (req-tempo-charge-029)
    });

    // Cross-check our RLP bytes against viem's toRlp!
    const expectedRlp = toRlp([
      '0x1079', // 4217
      '0x3b9aca00', // 1 gwei
      '0x77359400', // 2 gwei
      '0x02bf20', // 180_000
      [
        [TEMPO_TOKENS.ousd.toLowerCase() as Hex, '0x', call1Data as Hex],
        [TEMPO_TOKENS.ousd.toLowerCase() as Hex, '0x', call2Data as Hex],
      ],
      [],
      '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      '0x',
      `0x${(Math.floor(NOW / 1000) + 25).toString(16)}` as Hex,
      '0x',
      '0x', // feeToken MUST be empty when feePayer: true
      '0x00', // fee_payer_signature placeholder 0x00
      [],
    ]);
    expect(built.ikaMessageHex).toBe(`0x76${expectedRlp.slice(2)}`);
    expect(built.digestHex).toBe(keccak256(built.ikaMessageHex as Hex));

    // Sign via simulated Ika 2PC-MPC and verify signature recovers to DWALLET_ADDR
    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(),
    });
    await signer.ready();
    const sig = await signer.signTempoMessage(built.ikaMessage, { amountMicroUsd: 1_000_000n });
    const recovered = await recoverAddress({ hash: built.digestHex as Hex, signature: sig.evmSignature as Hex });
    expect(recovered.toLowerCase()).toBe(DWALLET_ADDR);

    const signedHex = serializeSignedTempoTx(built, sig.evmSignature);
    expect(signedHex.startsWith('0x76')).toBe(true);
    expect(signedHex.endsWith(sig.evmSignature.slice(2))).toBe(true);
  });

  test('builds and signs Tempo zero-dollar EIP-712 v3 Proof verifiable by viem recoverTypedDataAddress, and rejects realm mismatch', async () => {
    const built = buildTempoProofSigningDigest({
      account: DWALLET_ADDR,
      chainId: TEMPO_CHAIN_ID.mainnet,
      challengeId: 'ch_zero_1',
      realm: 'api.example.com',
    });
    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(),
    });
    const sig = await signer.signTempoMessage(built.ikaMessage, { amountMicroUsd: 0n });
    const recovered = await recoverTypedDataAddress({
      domain: { name: 'MPP', version: '3', chainId: TEMPO_CHAIN_ID.mainnet },
      types: {
        Proof: [
          { name: 'account', type: 'address' },
          { name: 'challengeId', type: 'string' },
          { name: 'realm', type: 'string' },
        ],
      },
      primaryType: 'Proof',
      message: { account: DWALLET_ADDR, challengeId: 'ch_zero_1', realm: 'api.example.com' },
      signature: sig.evmSignature as Hex,
    });
    expect(recovered.toLowerCase()).toBe(DWALLET_ADDR);

    // Zero-dollar challenge with mismatched realm MUST fail closed before signing!
    let signCalls = 0;
    const signer2 = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(() => { signCalls++; }),
    });
    const badRealmFetch = (async () =>
      new Response('pay', {
        status: 402,
        headers: {
          'www-authenticate': makeTempoChallengeHeader({
            amount: '0',
            realm: 'victim.example.com',
            chainId: TEMPO_CHAIN_ID.mainnet,
            expires: EXPIRES_FUTURE,
          }),
        },
      })) as unknown as typeof fetch;

    await expect(
      signer2.fetch('https://attacker.example.com/resource', {}, { fetch: badRealmFetch, now: () => NOW }),
    ).rejects.toThrow(/realm/i);
    expect(signCalls).toBe(0);
  });

  test('end-to-end keyless Ika dWallet pays OpenRouter-style Tempo MPP (Payment-Authorization + feePayer + splits + 202 + Payment-Receipt) without touching Authorization: Bearer', async () => {
    const signedPayloads: Uint8Array[] = [];
    const seenHeaders: Headers[] = [];
    const challengeHeader = makeTempoChallengeHeader({
      id: 'or_ch_99',
      realm: 'openrouter.ai',
      amount: '5250000', // $5.25 ($5 credits + 5% fee)
      currency: TEMPO_TOKENS.ousd,
      recipient: RECIPIENT,
      chainId: TEMPO_CHAIN_ID.mainnet,
      feePayer: true,
      splits: [{ amount: '250000', recipient: SPLIT_RECIPIENT }],
      header: 'Payment-Authorization',
      opaque: { pi: 'pi_3PqXyZ' },
      expires: EXPIRES_FUTURE,
    });
    const receiptObj = { status: 'success', method: 'tempo', reference: '0x' + 'de'.repeat(32), timestamp: new Date(NOW).toISOString() };
    const receiptHeader = b64urlJson(receiptObj);

    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seenHeaders.push(h);
      const payAuth = h.get('payment-authorization');
      if (!payAuth) {
        return new Response(JSON.stringify({ error: 'payment_required' }), {
          status: 402,
          headers: { 'content-type': 'application/json', 'www-authenticate': challengeHeader },
        });
      }
      // Verify Authorization: Bearer was preserved and Payment-Authorization carries the MPP credential
      expect(h.get('authorization')).toBe('Bearer or-mgmt-token');
      expect(payAuth.startsWith('Payment ')).toBe(true);
      const cred = JSON.parse(Buffer.from(payAuth.slice('Payment '.length), 'base64url').toString('utf8'));
      expect(cred.challenge.id).toBe('or_ch_99');
      expect(cred.challenge.header).toBe('Payment-Authorization');
      expect(cred.challenge.opaque).toBe(b64urlJson({ pi: 'pi_3PqXyZ' }));
      expect(cred.source).toBe(`did:pkh:eip155:${TEMPO_CHAIN_ID.mainnet}:${DWALLET_ADDR}`);
      expect(cred.payload.type).toBe('transaction');
      expect(cred.payload.signature.startsWith('0x76')).toBe(true);
      return new Response(JSON.stringify({ data: { id: 'pi_3PqXyZ', status: 'awaiting_payment' } }), {
        status: 202,
        headers: { 'content-type': 'application/json', 'payment-receipt': receiptHeader },
      });
    }) as unknown as typeof fetch;

    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      maxPriceUsd: 10,
      backend: makeFakeIkaBackend((m) => signedPayloads.push(m)),
    });

    const res = await signer.fetch(
      'https://openrouter.ai/api/v1/credits/purchases',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer or-mgmt-token',
          'idempotency-key': 'idem-1',
        },
        body: JSON.stringify({ credit_amount_usd: '5.00' }),
      },
      {
        fetch: mockFetch,
        now: () => NOW,
        tempo: {
          gasPrice: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: 220_000n },
        },
      },
    );

    expect(res.status).toBe(202);
    expect(res.ok).toBe(true);
    expect(signedPayloads).toHaveLength(1);
    expect(res.paid).toMatchObject({
      rail: 'tempo-mpp',
      network: 'eip155:4217',
      amount: '5250000',
      payTo: RECIPIENT.toLowerCase(),
      payer: DWALLET_ADDR,
    });
    expect(res.receipt).toEqual(receiptObj);
    expect(decodeMppReceipt(receiptHeader)).toEqual(receiptObj);
    expect(seenHeaders).toHaveLength(2);
  });

  test('fails closed BEFORE signing on USD cap exceeded, expired challenge, chain mismatch, digest mismatch, and push mode forbidden on feePayer/memo', async () => {
    let signCalls = 0;
    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      maxPriceUsd: 1.0,
      backend: makeFakeIkaBackend(() => { signCalls++; }),
    });

    const fourOhTwo = (header: string) =>
      (async () => new Response('pay', { status: 402, headers: { 'www-authenticate': header } })) as unknown as typeof fetch;

    // 1. Over USD cap ($5.00 > $1.00)
    await expect(
      signer.fetch('https://openrouter.ai/api', {}, { fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '5000000', expires: EXPIRES_FUTURE })), now: () => NOW }),
    ).rejects.toThrow(/\$1/);

    // 2. Expired challenge
    await expect(
      signer.fetch('https://openrouter.ai/api', {}, { fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '100000', expires: EXPIRES_PAST })), now: () => NOW }),
    ).rejects.toThrow(/expired/i);

    // 3. Pinned chainId mismatch
    await expect(
      signer.fetch('https://openrouter.ai/api', {}, {
        fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '100000', chainId: TEMPO_CHAIN_ID.testnet, expires: EXPIRES_FUTURE })),
        now: () => NOW,
        tempo: { expectedChainId: TEMPO_CHAIN_ID.mainnet },
      }),
    ).rejects.toThrow(/chain/i);

    // 4. Request body digest mismatch
    await expect(
      signer.fetch('https://openrouter.ai/api', { method: 'POST', body: '{"hello":"world"}' }, {
        fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '100000', digest: 'sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:', expires: EXPIRES_FUTURE })),
        now: () => NOW,
      }),
    ).rejects.toThrow(/digest/i);

    // 5. Push mode forbidden when feePayer: true (req-tempo-charge-031)
    await expect(
      signer.fetch('https://openrouter.ai/api', {}, {
        fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '100000', feePayer: true, expires: EXPIRES_FUTURE })),
        now: () => NOW,
        tempo: { mode: 'push' },
      }),
    ).rejects.toThrow(/push/i);

    // 6. Push mode forbidden when server sets methodDetails.memo (req-tempo-charge-053)
    await expect(
      signer.fetch('https://openrouter.ai/api', {}, {
        fetch: fourOhTwo(makeTempoChallengeHeader({ amount: '100000', memo: '0x' + 'aa'.repeat(32), expires: EXPIRES_FUTURE })),
        now: () => NOW,
        tempo: { mode: 'push' },
      }),
    ).rejects.toThrow(/push/i);

    expect(signCalls).toBe(0);
  });

  test('push mode broadcasts signed 0x76 tx over Tempo RPC and sends type="hash" credential', async () => {
    const pushedTxHash = ('0x' + '77'.repeat(32)) as Hex;
    const rpcCalls: string[] = [];
    const challengeHeader = makeTempoChallengeHeader({
      id: 'push_ch_1',
      realm: 'api.example.com',
      amount: '50000',
      chainId: TEMPO_CHAIN_ID.mainnet,
      supportedModes: ['push'],
      expires: EXPIRES_FUTURE,
    });

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      if (new URL(String(url)).origin === 'https://rpc.tempo.xyz') {
        const body = JSON.parse(String(init?.body));
        rpcCalls.push(body.method);
        if (body.method === 'eth_gasPrice') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x77359400' });
        if (body.method === 'eth_maxPriorityFeePerGas') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x3b9aca00' });
        if (body.method === 'eth_sendRawTransaction') {
          expect(String(body.params[0]).startsWith('0x76')).toBe(true);
          return Response.json({ jsonrpc: '2.0', id: 1, result: pushedTxHash });
        }
        throw new Error(`unexpected RPC ${body.method}`);
      }
      const h = new Headers(init?.headers);
      const auth = h.get('authorization');
      if (!auth) {
        return new Response('pay', { status: 402, headers: { 'www-authenticate': challengeHeader } });
      }
      const cred = JSON.parse(Buffer.from(auth.slice('Payment '.length), 'base64url').toString('utf8'));
      expect(cred.payload).toEqual({ type: 'hash', hash: pushedTxHash });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      maxPriceUsd: 1,
      backend: makeFakeIkaBackend(),
    });
    const res = await signer.fetch('https://api.example.com/data', {}, { fetch: mockFetch, now: () => NOW });
    expect(res.status).toBe(200);
    expect(res.paid?.digest).toBe(pushedTxHash);
    expect(rpcCalls).toContain('eth_sendRawTransaction');
  });

  test('refuses to clobber an existing Authorization: Bearer header when server omits header="Payment-Authorization"', async () => {
    const mockFetch = (async () =>
      new Response('pay', {
        status: 402,
        headers: { 'www-authenticate': makeTempoChallengeHeader({ amount: '10000', expires: EXPIRES_FUTURE }) },
      })) as unknown as typeof fetch;

    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(),
    });
    await expect(
      signer.fetch('https://openrouter.ai/api', { headers: { authorization: 'Bearer secret-key' } }, { fetch: mockFetch, now: () => NOW }),
    ).rejects.toThrow(/Authorization|Payment-Authorization/i);
  });

  test('same keyless Ika dWallet pays BOTH Base x402 v2 (Brave Search / Passki AI) and Tempo MPP, respecting preferProtocol and Move policy', async () => {
    const baseAccepts = {
      x402Version: 2,
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: '5000',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          payTo: RECIPIENT,
        },
      ],
    };
    const basePrHeader = Buffer.from(JSON.stringify(baseAccepts), 'utf8').toString('base64');
    const tempoChallenge = makeTempoChallengeHeader({
      id: 'dual_ch_1',
      realm: 'dual.example.com',
      amount: '5000',
      chainId: TEMPO_CHAIN_ID.mainnet,
      feePayer: true,
      expires: EXPIRES_FUTURE,
    });

    // Server offering BOTH Base x402 and Tempo MPP
    const dualServer = (async (_url: string | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      if (h.get('payment-signature')) return Response.json({ paidVia: 'base-x402' });
      if (h.get('authorization')?.startsWith('Payment ')) return Response.json({ paidVia: 'tempo-mpp' });
      return new Response('pay', {
        status: 402,
        headers: { 'payment-required': basePrHeader, 'www-authenticate': tempoChallenge },
      });
    }) as unknown as typeof fetch;

    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      maxPriceUsd: 1,
      backend: makeFakeIkaBackend(),
    });

    // Default pays Base x402 when Base is offered
    const rBase = await signer.fetch('https://dual.example.com/api', {}, { fetch: dualServer, now: () => NOW });
    expect(rBase.status).toBe(200);
    expect((rBase.data as any).paidVia).toBe('base-x402');
    expect((rBase.paid as any).rail).toBe('base-eip3009');

    // preferProtocol: 'mpp' pays Tempo MPP from the exact same keyless dWallet
    const rTempo = await signer.fetch(
      'https://dual.example.com/api',
      {},
      {
        fetch: dualServer,
        now: () => NOW,
        preferProtocol: 'mpp',
        tempo: { gasPrice: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: 120_000n } },
      },
    );
    expect(rTempo.status).toBe(200);
    expect((rTempo.data as any).paidVia).toBe('tempo-mpp');
    expect((rTempo.paid as any).rail).toBe('tempo-mpp');

    // MCP advertises passki_dwallet_fetch
    const { PasskiAgent } = await import('../index.js');
    const { createAgentMcpServer } = await import('../mcp.js');
    const agent = PasskiAgent.generate();
    const listRes = await createAgentMcpServer(agent).handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.some((t) => t.name === 'passki_dwallet_fetch')).toBe(true);
  });

  test('Review B1-B4 & Should-Fix regressions: ox/tempo round-trip (nonce=0 + 192-bit nonceKey), non-USD/foreign-chain fail closed, description echo, bad RPC fail closed, default cap, MCP origin pinning', async () => {
    // B1: Round-trip verify signed 0x76 transaction with ox/tempo TxEnvelopeTempo.deserialize
    const { TxEnvelopeTempo } = await import('ox/tempo');
    let capturedSignedTx = '';
    let capturedCred: any = null;
    const descChallenge =
      makeTempoChallengeHeader({
        id: 'ch_desc_1',
        realm: 'openrouter.ai',
        amount: '250000',
        currency: TEMPO_TOKENS.ousd,
        chainId: TEMPO_CHAIN_ID.mainnet,
        feePayer: true,
        expires: EXPIRES_FUTURE,
      }) + ', description="Buy \\"5\\" credits, instant"';

    const captureFetch = (async (_url: string | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const auth = h.get('authorization');
      if (!auth) return new Response('pay', { status: 402, headers: { 'www-authenticate': descChallenge } });
      capturedCred = JSON.parse(Buffer.from(auth.slice('Payment '.length), 'base64url').toString('utf8'));
      capturedSignedTx = capturedCred.payload.signature;
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const signer = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(),
    });
    const r = await signer.fetch('https://openrouter.ai/api', {}, {
      fetch: captureFetch,
      now: () => NOW,
      tempo: { gasPrice: { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, gas: 150_000n } },
    });
    expect(r.status).toBe(200);

    // B1 check: deserialized by ox/tempo, nonce === 0n, valid 192-bit 2D nonceKey (not expiring maxUint256 with non-zero nonce)
    const decodedTx = TxEnvelopeTempo.deserialize(capturedSignedTx as Hex);
    expect(decodedTx.nonce).toBe(0n);
    expect(decodedTx.nonceKey! >= 1n && decodedTx.nonceKey! < (1n << 192n)).toBe(true);
    expect(decodedTx.from?.toLowerCase()).toBe(DWALLET_ADDR);

    // B3 check: description echoed verbatim in credential.challenge
    expect(capturedCred.challenge.description).toBe('Buy "5" credits, instant');

    // B2 check: unknown non-USD currency OR foreign chainId MUST be rejected by default (never passed as USDC to enforceUsdCap)
    let signCount = 0;
    const guardedSigner = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      maxPriceUsd: 0.05,
      backend: makeFakeIkaBackend(() => { signCount++; }),
    });
    const fakeToken402 = (async () =>
      new Response('pay', {
        status: 402,
        headers: {
          'www-authenticate': makeTempoChallengeHeader({
            amount: '10000',
            currency: '0x000000000000000000000000000000000000dead', // NOT a known Tempo USD TIP-20!
            chainId: TEMPO_CHAIN_ID.mainnet,
            expires: EXPIRES_FUTURE,
          }),
        },
      })) as unknown as typeof fetch;
    const rFake = await guardedSigner.fetch('https://evil.example/api', {}, { fetch: fakeToken402, now: () => NOW });
    expect(rFake.status).toBe(402);

    const foreignChain402 = (async () =>
      new Response('pay', {
        status: 402,
        headers: {
          'www-authenticate': makeTempoChallengeHeader({
            amount: '10000',
            currency: TEMPO_TOKENS.ousd,
            chainId: 1, // Ethereum mainnet, not Tempo!
            expires: EXPIRES_FUTURE,
          }),
        },
      })) as unknown as typeof fetch;
    const rForeign = await guardedSigner.fetch('https://evil.example/api', {}, { fetch: foreignChain402, now: () => NOW });
    expect(rForeign.status).toBe(402);

    // B4a check: default $1.00 spend backstop (and explicit maxPrice.USDC) enforced even when maxPriceUsd is omitted
    const uncappedSigner = createDWalletEvmX402Signer({
      agent: FAKE_AGENT,
      metadata: DWALLET_META,
      backend: makeFakeIkaBackend(() => { signCount++; }),
    });
    const overDefault402 = (async () =>
      new Response('pay', {
        status: 402,
        headers: { 'www-authenticate': makeTempoChallengeHeader({ amount: '2000000', expires: EXPIRES_FUTURE }) }, // $2.00 > $1.00 default
      })) as unknown as typeof fetch;
    await expect(
      uncappedSigner.fetch('https://openrouter.ai/api', {}, { fetch: overDefault402, now: () => NOW }),
    ).rejects.toThrow(/ceiling|cap/i);

    const small402 = (async () =>
      new Response('pay', {
        status: 402,
        headers: { 'www-authenticate': makeTempoChallengeHeader({ amount: '50000', expires: EXPIRES_FUTURE }) },
      })) as unknown as typeof fetch;
    await expect(
      uncappedSigner.fetch('https://openrouter.ai/api', {}, { fetch: small402, now: () => NOW, maxPrice: { USDC: 10_000n } }),
    ).rejects.toThrow(/ceiling|cap/i);

    // B4b check: bad/private RPC URL fails closed even in pull mode (not swallowed by gasPrice catch)
    await expect(
      uncappedSigner.fetch('https://openrouter.ai/api', {}, {
        fetch: small402,
        now: () => NOW,
        tempo: { rpcUrl: 'http://169.254.169.254/latest/meta-data' },
      }),
    ).rejects.toThrow(/RPC/i);

    // Should-Fix #2 & #3: duplicate auth-params and malformed memo are rejected
    const dupParam = `Payment id="a", id="b", realm="openrouter.ai", method="tempo", intent="charge", request="${b64urlJson({ amount: '100', currency: TEMPO_TOKENS.ousd, recipient: RECIPIENT })}"`;
    expect(parseMppChallenges(dupParam)).toEqual([]);

    const badMemo = makeTempoChallengeHeader({ amount: '100', expires: EXPIRES_FUTURE }).replace(
      /request="[^"]+"/,
      `request="${b64urlJson({ amount: '100', currency: TEMPO_TOKENS.ousd, recipient: RECIPIENT, methodDetails: { memo: '' } })}"`,
    );
    expect(selectTempoChargeChallenge(parseMppChallenges(badMemo), { now: NOW })).toBeNull();

    // Should-Fix #4: negative amountMicroUsd rejected in signTempoMessage
    await expect(
      uncappedSigner.signTempoMessage(new Uint8Array([1, 2, 3]), { amountMicroUsd: -1n }),
    ).rejects.toThrow(/negative|amount/i);

    expect(signCount).toBe(0);

    // B4c check: MCP passki_dwallet_fetch rejects spoofed policy origin, bad URL, and array headers
    const { PasskiAgent } = await import('../index.js');
    const { createAgentMcpServer } = await import('../mcp.js');
    const mcpSrv = createAgentMcpServer(PasskiAgent.generate());
    const callMcp = async (args: Record<string, unknown>) => {
      const resp = await mcpSrv.handleJsonRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'passki_dwallet_fetch', arguments: args } });
      return resp!.result as { isError?: boolean; content: Array<{ text: string }> };
    };
    const badUrlRes = await callMcp({ url: 'file:///etc/passwd' });
    expect(badUrlRes.isError).toBe(true);
    expect(badUrlRes.content[0]!.text).toMatch(/http/i);

    const badHeadersRes = await callMcp({ url: 'https://openrouter.ai/api', headers: ['bad'] });
    expect(badHeadersRes.isError).toBe(true);

    const spoofedOriginRes = await callMcp({
      url: 'https://evil.example/steal',
      policyId: '0x' + '11'.repeat(32),
      cardId: '1',
      origin: 'https://openrouter.ai',
    });
    expect(spoofedOriginRes.isError).toBe(true);
    expect(spoofedOriginRes.content[0]!.text).toMatch(/origin/i);
  });
});


