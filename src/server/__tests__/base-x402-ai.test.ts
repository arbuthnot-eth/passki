import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { encodeAbiParameters, getAddress, keccak256, pad, toBytes, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CallPasses } from '../call-passes.js';
import { PaymentTries } from '../payment-tries.js';
import {
  BASE_USDC_ADDRESS,
  BASE_USDC_EIP712_DOMAIN,
  CAIP2_BASE_MAINNET,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  HEADER_PAYMENT_SIGNATURE,
  HEADER_X_PAYMENT_V1,
  decodePaymentRequiredHeader,
  decodePaymentResponse,
} from '../mint/x402-v2-stealth.js';
import {
  ERC20_TRANSFER_TOPIC,
  EIP3009_AUTH_USED_TOPIC,
  type BaseTxReceiptFacts,
} from '../base-x402-verify.js';
import {
  OPENROUTER_PRICE_USDC_MICROS,
  OPENROUTER_ROUTE_PATH,
  PASS_CALLS,
  PASS_PRICE_USDC_MICROS,
  handleBuyPass,
  handleOpenRouterDeepSeek,
} from '../openrouter-suipay.js';
import { handleChatCompletionsRequest } from '../web4-open-models.js';

const SUI_PAYTO = '0x' + 'c1'.repeat(32);
const BASE_PAYTO: Address = getAddress('0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d');
const FAKE_USDC: Address = getAddress('0x000000000000000000000000000000000000dead');
const TX_HASH: Hex = ('0x' + 'a1'.repeat(32)) as Hex;
const NOW = Date.UTC(2026, 11, 23, 10, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const CALL_URL = `https://passki.xyz${OPENROUTER_ROUTE_PATH}`;
const SECRET = 'cd'.repeat(32);
const PASS_HASH = new Bun.CryptoHasher('sha256').update(SECRET).digest('hex');
const BUY_PASS_URL = `${CALL_URL}/pass/${PASS_HASH}`;
const ATTACKER_PASS_URL = `${CALL_URL}/pass/${'ef'.repeat(32)}`;

const BUYER_KEY = generatePrivateKey();
const BUYER = privateKeyToAccount(BUYER_KEY);

const TRANSFER_WITH_AUTH_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

function b64Json(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function boundNonce(resource: string, salt: string): Hex {
  return keccak256(toBytes(`passki:x402:${resource}:${salt}`));
}

function bindingMessage(resource: string, txHash: Hex): string {
  return `passki:x402:claim\n${resource}\n${txHash.toLowerCase()}`;
}

async function signBaseX402Header(opts: {
  to?: Address;
  value?: bigint;
  nonce?: Hex;
  validAfter?: number;
  validBefore?: number;
  v1?: boolean;
  extraTopLevel?: Record<string, unknown>;
  extraPayload?: Record<string, unknown>;
} = {}): Promise<{ header: string; nonce: Hex; value: bigint; signature: Hex }> {
  const to = opts.to ?? BASE_PAYTO;
  const value = opts.value ?? BigInt(OPENROUTER_PRICE_USDC_MICROS);
  const nonce = opts.nonce ?? (('0x' + '12'.repeat(32)) as Hex);
  const validAfter = opts.validAfter ?? NOW_SEC - 60;
  const validBefore = opts.validBefore ?? NOW_SEC + 60;
  const signature = await BUYER.signTypedData({
    domain: BASE_USDC_EIP712_DOMAIN,
    types: TRANSFER_WITH_AUTH_TYPES,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: BUYER.address,
      to,
      value,
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce,
    },
  });
  const payload = {
    signature,
    authorization: {
      from: BUYER.address,
      to,
      value: value.toString(),
      validAfter: String(validAfter),
      validBefore: String(validBefore),
      nonce,
    },
    ...(opts.extraPayload ?? {}),
  };
  const header = opts.v1
    ? b64Json({ x402Version: 1, scheme: 'exact', network: 'base', payload, ...(opts.extraTopLevel ?? {}) })
    : b64Json({
        x402Version: 2,
        accepted: { scheme: 'exact', network: CAIP2_BASE_MAINNET },
        payload,
        ...(opts.extraTopLevel ?? {}),
      });
  return { header, nonce, value, signature };
}

function makeBaseReceipt(opts: {
  txHash?: Hex;
  status?: '0x1' | '0x0';
  blockTimestampMs?: number;
  from?: Address;
  to?: Address;
  value?: bigint;
  token?: Address;
  authNonce?: Hex | null;
  rawLogs?: BaseTxReceiptFacts['logs'];
} = {}): BaseTxReceiptFacts {
  const from = opts.from ?? BUYER.address;
  const to = opts.to ?? BASE_PAYTO;
  const value = opts.value ?? BigInt(OPENROUTER_PRICE_USDC_MICROS);
  const token = opts.token ?? BASE_USDC_ADDRESS;
  const logs: BaseTxReceiptFacts['logs'] = opts.rawLogs ?? [
    {
      address: token,
      topics: [ERC20_TRANSFER_TOPIC, pad(from, { size: 32 }), pad(to, { size: 32 })],
      data: encodeAbiParameters([{ type: 'uint256' }], [value]),
    },
    ...(opts.authNonce !== null
      ? [
          {
            address: token,
            topics: [EIP3009_AUTH_USED_TOPIC, pad(from, { size: 32 }), opts.authNonce ?? (('0x' + '12'.repeat(32)) as Hex)],
            data: '0x',
          },
        ]
      : []),
  ];
  return {
    txHash: opts.txHash ?? TX_HASH,
    status: opts.status ?? '0x1',
    blockNumber: 25_000_000n,
    blockTimestampMs: opts.blockTimestampMs ?? NOW - 30_000,
    logs,
  };
}

function makeLedger() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const sql = ((q: TemplateStringsArray, ...v: (string | number)[]) => {
    const s = db.query(q.join('?'));
    return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []);
  }) as never;
  const tries = new PaymentTries(sql);
  const passes = new CallPasses(sql);
  const ledger = {
    begin: async (d: string, n: number) => tries.begin(d, n),
    finish: async (x: any, k: string) => tries.finish(x, k),
    giveBack: async (d: string, k: string) => tries.giveBack(d, k),
    hasTry: async (d: string) => (tries as any).has?.(d) ?? false,
    buyPass: async (...a: Parameters<CallPasses['buy']>) => passes.buy(...a),
    hasPassBuy: async (d: string, h: string) => (passes as any).hasBuy?.(d, h) ?? false,
    passBalance: async (h: string) => passes.balance(h),
    takeCall: async (h: string, n: number) => passes.take(h, n),
    callDone: async (t: string) => passes.done(t),
    giveCallBack: async (t: string) => passes.giveBack(t),
  };
  return {
    db,
    tries,
    passes,
    sold: () => db.query('SELECT digest FROM licenses').all().length,
    getLedger: async () => ledger as never,
  };
}

const aiReply = (content = 'Base USDC answer') => ({
  id: 'cmpl-1',
  model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  choices: [{ message: { content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

const baseEnv = (over: Record<string, unknown> = {}) => ({
  AI: { run: async () => aiReply() },
  PASSKI_LICENSE_LEDGER: {} as never,
  ...over,
});

const postCall = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(CALL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('Step 2: Base mainnet USDC x402 on paid DeepSeek & passes', () => {
  test('unpaid Brave Leo BYOM request (including standard OpenAI fields) returns 402 with Base USDC PAYMENT-REQUIRED and SuiPay WWW-Authenticate', async () => {
    const l = makeLedger();
    const res = await handleOpenRouterDeepSeek(
      postCall({
        model: 'deepseek-v4.1-flash-1214',
        stream: true,
        temperature: 0.7,
        max_tokens: 512,
        top_p: 0.9,
        stream_options: { include_usage: true },
        tool_choice: 'auto',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize this page' }] }],
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        ...l,
      },
    );

    expect(res.status).toBe(402);
    expect(res.headers.get('www-authenticate')).toContain('Payment');
    const prRaw = res.headers.get(HEADER_PAYMENT_REQUIRED);
    expect(prRaw).toBeTruthy();
    const pr = decodePaymentRequiredHeader(prRaw!);
    expect(pr.x402Version).toBe(2);
    expect(pr.resource.url).toBe(CALL_URL);
    expect(pr.accepts[0]).toMatchObject({
      scheme: 'exact',
      network: CAIP2_BASE_MAINNET,
      amount: '5000',
      asset: BASE_USDC_ADDRESS,
      payTo: BASE_PAYTO,
    });

    // Oversized raw body (>128 KiB) is rejected with 413 before parsing
    const huge = JSON.stringify({ prompt: 'a'.repeat(140_000) });
    const tooBig = await handleOpenRouterDeepSeek(postCall(huge), baseEnv(), {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => BASE_PAYTO,
      now: () => NOW,
      health: { ok: true, until: Infinity },
      ...l,
    });
    expect(tooBig.status).toBe(413);

    // Declared KYA agent gets $0.004 (4000) in PAYMENT-REQUIRED too
    const discRes = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        declaredAgent: 'juno.passki.eth',
        now: () => NOW,
        health: { ok: true, until: Infinity },
        ...l,
      },
    );
    expect(discRes.status).toBe(402);
    expect(decodePaymentRequiredHeader(discRes.headers.get(HEADER_PAYMENT_REQUIRED)!).accepts[0]?.amount).toBe('4000');
  });

  test('paid POST with Base EIP-3009 (v2 or v1 X-PAYMENT) sends canonical v2 payload to facilitator, verifies on-chain receipt, returns PAYMENT-RESPONSE, and blocks replay', async () => {
    const l = makeLedger();
    const { header, nonce } = await signBaseX402Header({
      v1: true,
      extraTopLevel: { evil: 'injected' },
      extraPayload: { extraField: 'drop-me' },
    });
    const sentBodies: Array<Record<string, unknown>> = [];
    const facilitatorFetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/settle')) {
        expect(init?.redirect).toBe('error');
        sentBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ success: true, transaction: TX_HASH, network: CAIP2_BASE_MAINNET, payer: BUYER.address });
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch;

    const deps = {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => BASE_PAYTO,
      now: () => NOW,
      health: { ok: true, until: Infinity },
      fetch: facilitatorFetch,
      fetchBaseTx: async () => makeBaseReceipt({ authNonce: nonce }),
      ...l,
    };
    const env = baseEnv({ X402_FACILITATOR_URL: 'https://facilitator.example' });

    const res = await handleOpenRouterDeepSeek(postCall({ prompt: 'hi' }, { [HEADER_X_PAYMENT_V1]: header }), env, deps);
    expect(res.status).toBe(200);
    expect(sentBodies).toHaveLength(1);
    const forwarded = sentBodies[0]!.paymentPayload as Record<string, unknown>;
    expect(forwarded.x402Version).toBe(2);
    expect(forwarded.evil).toBeUndefined();
    expect((forwarded.payload as Record<string, unknown>).extraField).toBeUndefined();

    const pr = decodePaymentResponse(res.headers.get(HEADER_PAYMENT_RESPONSE)!);
    expect(pr).toMatchObject({ success: true, network: CAIP2_BASE_MAINNET, transaction: TX_HASH, payer: BUYER.address });
    const body = await res.json() as any;
    expect(body.completion).toBe('Base USDC answer');
    expect(body.paid).toMatchObject({
      rail: 'x402-base-eip3009',
      network: CAIP2_BASE_MAINNET,
      txHash: TX_HASH,
      payer: BUYER.address,
      amount: '5000',
      explorer: `https://basescan.org/tx/${TX_HASH}`,
    });

    // Replay of the exact same Base tx fails with 409
    const replay = await handleOpenRouterDeepSeek(postCall({ prompt: 'hi' }, { [HEADER_X_PAYMENT_V1]: header }), env, deps);
    expect(replay.status).toBe(409);
  });

  test('Blocker 1: unsigned direct-tx is rejected and buyer-submitted EIP-3009 requires resource binding to prevent front-running / cross-endpoint replay', async () => {
    const l = makeLedger();

    // 1. Unsigned direct-tx payload MUST be rejected on both pass and single-call
    const unsignedDirect = b64Json({
      x402Version: 2,
      accepted: { scheme: 'exact', network: CAIP2_BASE_MAINNET },
      payload: { txHash: TX_HASH },
    });
    const rPassDirect = await handleBuyPass(
      new Request(BUY_PASS_URL, { method: 'POST', headers: { [HEADER_PAYMENT_SIGNATURE]: unsignedDirect } }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => makeBaseReceipt({ value: BigInt(PASS_PRICE_USDC_MICROS), authNonce: null }),
        ...l,
      },
    );
    expect(rPassDirect.status).toBe(402);

    // 2. Unbound buyer-submitted EIP-3009 (no X-PAYMENT-SALT and no X-PAYMENT-BINDING) MUST be rejected
    const unbound = await signBaseX402Header({ value: BigInt(PASS_PRICE_USDC_MICROS) });
    const rUnbound = await handleBuyPass(
      new Request(BUY_PASS_URL, {
        method: 'POST',
        headers: { [HEADER_PAYMENT_SIGNATURE]: unbound.header, 'x-payment-tx-hash': TX_HASH },
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => makeBaseReceipt({ value: BigInt(PASS_PRICE_USDC_MICROS), authNonce: unbound.nonce }),
        ...l,
      },
    );
    expect(rUnbound.status).toBe(402);

    // 3. Salt-bound EIP-3009 prevents front-running /pass/<attacker_hash> or cross-endpoint replay on CALL_URL
    const salt = 'buyer-salt-01';
    const passNonce = boundNonce(BUY_PASS_URL, salt);
    const bound = await signBaseX402Header({ value: BigInt(PASS_PRICE_USDC_MICROS), nonce: passNonce });
    const receipt = makeBaseReceipt({ value: BigInt(PASS_PRICE_USDC_MICROS), authNonce: passNonce });

    // Attacker tries to front-run with scraped calldata + salt on ATTACKER_PASS_URL -> 402
    const frontRun = await handleBuyPass(
      new Request(ATTACKER_PASS_URL, {
        method: 'POST',
        headers: {
          [HEADER_PAYMENT_SIGNATURE]: bound.header,
          'x-payment-tx-hash': TX_HASH,
          'x-payment-salt': salt,
        },
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => receipt,
        ...l,
      },
    );
    expect(frontRun.status).toBe(402);

    // Cross-endpoint replay on single-call CALL_URL -> 402
    const crossEndpoint = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, {
        [HEADER_PAYMENT_SIGNATURE]: bound.header,
        'x-payment-tx-hash': TX_HASH,
        'x-payment-salt': salt,
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => receipt,
        ...l,
      },
    );
    expect(crossEndpoint.status).toBe(402);

    // Legitimate buyer claiming BUY_PASS_URL succeeds and loads 100 calls usable in Leo BYOM
    const buyDeps = {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => BASE_PAYTO,
      now: () => NOW,
      health: { ok: true, until: Infinity },
      fetchBaseTx: async () => receipt,
      ...l,
    };
    const bought = await handleBuyPass(
      new Request(BUY_PASS_URL, {
        method: 'POST',
        headers: {
          [HEADER_PAYMENT_SIGNATURE]: bound.header,
          'x-payment-tx-hash': TX_HASH,
          'x-payment-salt': salt,
        },
      }),
      baseEnv(),
      buyDeps,
    );
    expect(bought.status).toBe(200);
    expect((await bought.json() as any).pass.callsLeft).toBe(PASS_CALLS);

    // Idempotent retry on BUY_PASS_URL succeeds
    const again = await handleBuyPass(
      new Request(BUY_PASS_URL, {
        method: 'POST',
        headers: {
          [HEADER_PAYMENT_SIGNATURE]: bound.header,
          'x-payment-tx-hash': TX_HASH,
          'x-payment-salt': salt,
        },
      }),
      baseEnv(),
      buyDeps,
    );
    expect(again.status).toBe(200);

    // Immediately use the pass secret in Brave Leo BYOM (Authorization: Bearer + stream: true)
    const chatRes = await handleChatCompletionsRequest(
      new Request('https://passki.xyz/api/ai/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash-1214',
          stream: true,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello from Leo on Base pass' }] }],
        }),
      }),
      baseEnv(),
      async () => [],
      undefined,
      { getPassLedger: l.getLedger, now: () => NOW },
    );
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get('x-passki-pass-calls-left')).toBe('99');
    expect(await chatRes.text()).toContain('data: [DONE]');

    // 4. EIP-191 X-PAYMENT-BINDING also works for buyer-submitted txs with arbitrary nonces
    const txHash2 = ('0x' + 'b2'.repeat(32)) as Hex;
    const arbitrary = await signBaseX402Header({ value: BigInt(PASS_PRICE_USDC_MICROS), nonce: ('0x' + '99'.repeat(32)) as Hex });
    const bindingSig = await BUYER.signMessage({ message: bindingMessage(BUY_PASS_URL, txHash2) });
    // Binding signature for BUY_PASS_URL must NOT work on ATTACKER_PASS_URL
    const badTarget = await handleBuyPass(
      new Request(ATTACKER_PASS_URL, {
        method: 'POST',
        headers: {
          [HEADER_PAYMENT_SIGNATURE]: arbitrary.header,
          'x-payment-tx-hash': txHash2,
          'x-payment-binding': bindingSig,
        },
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => makeBaseReceipt({ txHash: txHash2, value: BigInt(PASS_PRICE_USDC_MICROS), authNonce: arbitrary.nonce }),
        ...l,
      },
    );
    expect(badTarget.status).toBe(402);

    const topUp = await handleBuyPass(
      new Request(BUY_PASS_URL, {
        method: 'POST',
        headers: {
          [HEADER_PAYMENT_SIGNATURE]: arbitrary.header,
          'x-payment-tx-hash': txHash2,
          'x-payment-binding': bindingSig,
        },
      }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => makeBaseReceipt({ txHash: txHash2, value: BigInt(PASS_PRICE_USDC_MICROS), authNonce: arbitrary.nonce }),
        ...l,
      },
    );
    expect(topUp.status).toBe(200);
    expect((await topUp.json() as any).pass.callsLeft).toBe(199);
  });

  test('Blocker 2: digest reserved in PaymentTries cannot be double-spent in CallPasses.buy', async () => {
    const l = makeLedger();
    const first = l.tries.begin('base:0xabc', NOW);
    expect(first.state).toBe('go');
    // While in-flight in tries, CallPasses.buy must refuse
    const r1 = l.passes.buy({ digest: 'base:0xabc', createdAt: NOW } as never, PASS_HASH, PASS_CALLS, NOW + 86_400_000);
    expect(r1).toBeNull();
    // Even after giveBack, tries row still exists so pass purchase must still refuse
    l.tries.giveBack('base:0xabc', (first as { token: string }).token);
    const r2 = l.passes.buy({ digest: 'base:0xabc', createdAt: NOW } as never, PASS_HASH, PASS_CALLS, NOW + 86_400_000);
    expect(r2).toBeNull();
  });

  test('Blocker 3: Base payout DO lookup error fails closed with 503; unconfigured Base omits PAYMENT-REQUIRED instead of falling back to ULTRON_EVM_RECEIVER', async () => {
    const l = makeLedger();
    // 1. DO throws -> 503 fail closed
    const errRes = await handleOpenRouterDeepSeek(postCall({ prompt: 'hi' }), baseEnv(), {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => { throw new Error('DO unavailable'); },
      now: () => NOW,
      health: { ok: true, until: Infinity },
      ...l,
    });
    expect(errRes.status).toBe(503);

    // 2. resolveBasePayTo returns null (no Base address configured) -> unpaid 402 has SuiPay only, no PAYMENT-REQUIRED
    const noBaseRes = await handleOpenRouterDeepSeek(postCall({ prompt: 'hi' }), baseEnv(), {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => null,
      now: () => NOW,
      health: { ok: true, until: Infinity },
      ...l,
    });
    expect(noBaseRes.status).toBe(402);
    expect(noBaseRes.headers.get('www-authenticate')).toContain('Payment');
    expect(noBaseRes.headers.get(HEADER_PAYMENT_REQUIRED)).toBeNull();

    // Explicit Base payment attempt when unconfigured -> 503
    const { header } = await signBaseX402Header();
    const baseAttempt = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: header }),
      baseEnv(),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => null,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        ...l,
      },
    );
    expect(baseAttempt.status).toBe(503);
  });

  test('Should-Fix 4: confirmed Base payment recovers after 502 even past validBefore (within 24h), and facilitator RPC lag returns 503 with txHash', async () => {
    const l = makeLedger();
    let now = NOW;
    const { header, nonce } = await signBaseX402Header({ validBefore: NOW_SEC + 60 });
    let aiShouldFail = true;
    let settleCalls = 0;

    const facilitatorFetch = (async (url: string | URL) => {
      if (String(url).endsWith('/settle')) {
        settleCalls++;
        return Response.json({ success: true, transaction: TX_HASH, network: CAIP2_BASE_MAINNET, payer: BUYER.address });
      }
      throw new Error(`unexpected ${String(url)}`);
    }) as typeof fetch;

    const env = baseEnv({
      X402_FACILITATOR_URL: 'https://facilitator.example',
      AI: {
        run: async () => {
          if (aiShouldFail) throw new Error('upstream down');
          return aiReply('recovered after 65s');
        },
      },
    });
    const deps = {
      resolveName: async () => [SUI_PAYTO],
      resolveBasePayTo: async () => BASE_PAYTO,
      now: () => now,
      health: { ok: true, until: Infinity },
      fetch: facilitatorFetch,
      fetchBaseTx: async () => makeBaseReceipt({ authNonce: nonce, blockTimestampMs: NOW - 10_000 }),
      ...l,
    };

    // 1. First call settles via facilitator, then upstream 502s
    const r1 = await handleOpenRouterDeepSeek(postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: header }), env, deps);
    expect(r1.status).toBe(502);
    expect(settleCalls).toBe(1);
    const j1 = await r1.json() as any;
    expect(j1.payment).toMatchObject({ txHash: TX_HASH, network: CAIP2_BASE_MAINNET, reusable: true });
    expect(j1.error.message).toContain('X-PAYMENT-TX-HASH');

    // 2. 120 seconds later (past validBefore = NOW_SEC + 60!), buyer retries with X-PAYMENT-TX-HASH -> 200 OK without calling /settle again!
    now = NOW + 120_000;
    aiShouldFail = false;
    const r2 = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: header, 'x-payment-tx-hash': TX_HASH }),
      env,
      deps,
    );
    expect(r2.status).toBe(200);
    expect(settleCalls).toBe(1);
    expect((await r2.json() as any).completion).toBe('recovered after 65s');

    // 3. Facilitator settles, but Base RPC hasn't indexed tx yet -> returns 503 including txHash (not 402!)
    const txHashLag = ('0x' + 'c3'.repeat(32)) as Hex;
    const h2 = await signBaseX402Header({ nonce: ('0x' + '44'.repeat(32)) as Hex, validBefore: Math.floor(now / 1000) + 60 });
    const lagRes = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: h2.header }),
      env,
      {
        ...deps,
        fetch: (async () => Response.json({ success: true, transaction: txHashLag })) as unknown as typeof fetch,
        fetchBaseTx: async () => null,
      },
    );
    expect(lagRes.status).toBe(503);
    expect((await lagRes.json() as any).payment?.txHash).toBe(txHashLag);
  });

  test('Should-Fix 6 & 7 + Nits: header caps, conflicting txHash, malformed facilitator 200 -> 502, strict EVM log checks, SSE streaming, and malformed pass payment while down -> 503', async () => {
    const l = makeLedger();
    const salt = 's1';
    const nonce = boundNonce(CALL_URL, salt);
    const { header } = await signBaseX402Header({ nonce });

    // 1. Oversized PAYMENT-SIGNATURE (>16 KB) -> 402
    const bigHeader = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: 'A'.repeat(20_000) }),
      baseEnv(),
      { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: true, until: Infinity }, ...l },
    );
    expect(bigHeader.status).toBe(402);

    // 2. Conflicting X-PAYMENT-TX-HASH vs payload.txHash -> 402
    const conflictSig = await signBaseX402Header({ nonce, extraPayload: { txHash: ('0x' + '22'.repeat(32)) as Hex } });
    const conflictRes = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: conflictSig.header, 'x-payment-tx-hash': TX_HASH, 'x-payment-salt': salt }),
      baseEnv(),
      { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: true, until: Infinity }, fetchBaseTx: async () => makeBaseReceipt({ authNonce: nonce }), ...l },
    );
    expect(conflictRes.status).toBe(402);

    // 3. Malformed facilitator 200 OK (missing transaction) -> 502 (not 402)
    const badFac = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: header }),
      baseEnv({ X402_FACILITATOR_URL: 'https://facilitator.example' }),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetch: (async () => Response.json({ success: true })) as unknown as typeof fetch,
        ...l,
      },
    );
    expect(badFac.status).toBe(502);

    // 4. Strict EVM receipt validation: reverted, fake token, wrong payTo, underpaid, stale, future >2m, non-zero-padded topic, extra topic, short data, self-transfer
    const badCases: BaseTxReceiptFacts[] = [
      makeBaseReceipt({ status: '0x0', authNonce: nonce }),
      makeBaseReceipt({ token: FAKE_USDC, authNonce: nonce }),
      makeBaseReceipt({ to: BUYER.address, authNonce: nonce }),
      makeBaseReceipt({ value: 4_999n, authNonce: nonce }),
      makeBaseReceipt({ blockTimestampMs: NOW - 25 * 3_600_000, authNonce: nonce }),
      makeBaseReceipt({ blockTimestampMs: NOW + 3 * 60_000, authNonce: nonce }), // >2 min future skew
      makeBaseReceipt({ authNonce: ('0x' + 'ff'.repeat(32)) as Hex }),
      // Non-zero-padded topic address
      makeBaseReceipt({
        rawLogs: [
          {
            address: BASE_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC, `0x${'ff'.repeat(12)}${BUYER.address.slice(2)}`, pad(BASE_PAYTO, { size: 32 })],
            data: encodeAbiParameters([{ type: 'uint256' }], [5000n]),
          },
          { address: BASE_USDC_ADDRESS, topics: [EIP3009_AUTH_USED_TOPIC, pad(BUYER.address, { size: 32 }), nonce], data: '0x' },
        ],
      }),
      // Extra topic on Transfer (topics.length !== 3)
      makeBaseReceipt({
        rawLogs: [
          {
            address: BASE_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC, pad(BUYER.address, { size: 32 }), pad(BASE_PAYTO, { size: 32 }), '0x' + '00'.repeat(32)],
            data: encodeAbiParameters([{ type: 'uint256' }], [5000n]),
          },
          { address: BASE_USDC_ADDRESS, topics: [EIP3009_AUTH_USED_TOPIC, pad(BUYER.address, { size: 32 }), nonce], data: '0x' },
        ],
      }),
      // Non-32-byte data on Transfer
      makeBaseReceipt({
        rawLogs: [
          {
            address: BASE_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC, pad(BUYER.address, { size: 32 }), pad(BASE_PAYTO, { size: 32 })],
            data: '0x1388',
          },
          { address: BASE_USDC_ADDRESS, topics: [EIP3009_AUTH_USED_TOPIC, pad(BUYER.address, { size: 32 }), nonce], data: '0x' },
        ],
      }),
    ];
    let aiCalls = 0;
    for (const bad of badCases) {
      const r = await handleOpenRouterDeepSeek(
        postCall({ prompt: 'hi' }, { [HEADER_PAYMENT_SIGNATURE]: header, 'x-payment-tx-hash': TX_HASH, 'x-payment-salt': salt }),
        baseEnv({ AI: { run: async () => { aiCalls++; return aiReply(); } } }),
        { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: true, until: Infinity }, fetchBaseTx: async () => bad, ...l },
      );
      expect(r.status).toBe(402);
    }
    expect(aiCalls).toBe(0);

    // 5. Valid salt-bound buyer-submitted tx with Leo stream: true returns SSE + deterministic created timestamp
    const ok = await handleOpenRouterDeepSeek(
      postCall(
        { model: 'deepseek-v4.1-flash-1214', stream: true, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi Leo' }] }] },
        { [HEADER_PAYMENT_SIGNATURE]: header, 'x-payment-tx-hash': TX_HASH, 'x-payment-salt': salt },
      ),
      baseEnv(),
      { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: true, until: Infinity }, fetchBaseTx: async () => makeBaseReceipt({ authNonce: nonce }), ...l },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/event-stream');
    expect(decodePaymentResponse(ok.headers.get(HEADER_PAYMENT_RESPONSE)!).transaction).toBe(TX_HASH);
    const sseText = await ok.text();
    expect(sseText).toContain(`"created":${NOW_SEC}`);
    expect(sseText).toContain('Base USDC answer');
    expect(sseText).toContain('data: [DONE]');

    // 6. Malformed PAYMENT-SIGNATURE on handleBuyPass while DeepSeek is down -> 503 (no payable challenge)
    const downMalformed = await handleBuyPass(
      new Request(BUY_PASS_URL, { method: 'POST', headers: { [HEADER_PAYMENT_SIGNATURE]: 'not-valid-base64!!!' } }),
      baseEnv(),
      { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: false, until: Infinity }, ...l },
    );
    expect(downMalformed.status).toBe(503);
    expect(downMalformed.headers.get(HEADER_PAYMENT_REQUIRED)).toBeNull();
  });

  test('paid DeepSeek counts tools bytes against MAX_PROMPT_BYTES and streams delta.tool_calls on SSE', async () => {
    const l = makeLedger();
    // 1. Oversized tools schema array cannot bypass MAX_PROMPT_BYTES (16,000 bytes)
    const hugeTools = [{ type: 'function', function: { name: 'big', description: 'x'.repeat(16_500) } }];
    const rejected = await handleOpenRouterDeepSeek(
      postCall({ prompt: 'hi', tools: hugeTools }),
      baseEnv(),
      { resolveName: async () => [SUI_PAYTO], resolveBasePayTo: async () => BASE_PAYTO, now: () => NOW, health: { ok: true, until: Infinity }, ...l },
    );
    expect(rejected.status).toBe(400);
    expect((await rejected.json() as { error: { message: string } }).error.message).toContain('Prompt is too long');

    // 2. stream: true with upstream tool_calls emits delta.tool_calls and finish_reason: tool_calls
    const salt = 'sse-tool-calls';
    const nonce = boundNonce(CALL_URL, salt);
    const { header } = await signBaseX402Header({ nonce });
    const txHash = ('0x' + 'de'.repeat(32)) as `0x${string}`;
    const sseToolRes = await handleOpenRouterDeepSeek(
      postCall(
        {
          prompt: 'look up weather',
          stream: true,
          tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
        },
        { [HEADER_PAYMENT_SIGNATURE]: header, 'x-payment-tx-hash': txHash, 'x-payment-salt': salt },
      ),
      baseEnv({
        AI: {
          run: async () => ({
            id: 'cf-tool-sse',
            model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
            choices: [{
              message: {
                content: '',
                reasoning_content: 'calling weather tool',
                tool_calls: [{ id: 'call_w1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"NYC"}' } }],
              },
              finish_reason: 'tool_calls',
            }],
          }),
        },
      }),
      {
        resolveName: async () => [SUI_PAYTO],
        resolveBasePayTo: async () => BASE_PAYTO,
        now: () => NOW,
        health: { ok: true, until: Infinity },
        fetchBaseTx: async () => makeBaseReceipt({ txHash, authNonce: nonce }),
        ...l,
      },
    );
    expect(sseToolRes.status).toBe(200);
    const body = await sseToolRes.text();
    expect(body).toContain('"reasoning_content":"calling weather tool"');
    expect(body).toContain('"tool_calls":[{"index":0,"id":"call_w1"');
    expect(body).toContain('"finish_reason":"tool_calls"');
    expect(body).toContain('data: [DONE]');
  });
});
