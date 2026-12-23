import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { encodeAbiParameters, getAddress, pad, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { CallPasses } from '../call-passes.js';
import { PaymentTries } from '../payment-tries.js';
import { BASE_USDC_ADDRESS, BASE_USDC_EIP712_DOMAIN, CAIP2_BASE_MAINNET, HEADER_PAYMENT_SIGNATURE } from '../mint/x402-v2-stealth.js';
import { EIP3009_AUTH_USED_TOPIC, ERC20_TRANSFER_TOPIC, type BaseTxReceiptFacts } from '../base-x402-verify.js';
import { OPENROUTER_PRICE_USDC_MICROS, OPENROUTER_ROUTE_PATH, PASS_CALLS, PASS_PRICE_USDC_MICROS, handleBuyPass, handleOpenRouterDeepSeek } from '../openrouter-suipay.js';

/**
 * A buyer's client only knows how to send the same request again. Once the facilitator has settled a payment, that
 * must finish the request, and must never ask the facilitator to settle again.
 */
const CALL = `https://passki.xyz${OPENROUTER_ROUTE_PATH}`;
const PASS = `${CALL}/pass/${'ab'.repeat(32)}`;
const PAY_TO: Address = getAddress('0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d');
const BUYER = privateKeyToAccount(generatePrivateKey());
const NONCE = ('0x' + '12'.repeat(32)) as Hex;
const TX = ('0x' + 'a1'.repeat(32)) as Hex;
const NOW = Date.UTC(2026, 11, 23, 10, 0, 0);

let now: number, indexed: boolean, aiUp: boolean, settles: number, value: number, deps: any, env: any, db: Database, ledger: any;

beforeEach(() => {
  now = NOW; indexed = false; aiUp = true; settles = 0; value = OPENROUTER_PRICE_USDC_MICROS;
  db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const sql = ((q: TemplateStringsArray, ...v: (string | number)[]) => {
    const s = db.query(q.join('?'));
    return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []);
  }) as never;
  const tries = new PaymentTries(sql), passes = new CallPasses(sql);
  ledger = {
    begin: async (d: string, n: number) => tries.begin(d, n),
    finish: async (r: never, t: string) => tries.finish(r, t),
    giveBack: async (d: string, t: string) => tries.giveBack(d, t),
    hasTry: async (d: string) => tries.has(d),
    saveSettlement: async (a: string, r: string, t: string) => tries.saveSettlement(a, r, t),
    findSettlement: async (a: string, r: string) => tries.findSettlement(a, r),
    buyPass: async (...a: Parameters<CallPasses['buy']>) => passes.buy(...a),
    hasPassBuy: async (d: string, h: string) => passes.hasBuy(d, h),
    passBalance: async (h: string) => passes.balance(h),
  };
  env = {
    PASSKI_LICENSE_LEDGER: {}, X402_FACILITATOR_URL: 'https://facilitator.example',
    AI: { run: async () => { if (!aiUp) throw new Error('down'); return { id: 'c', choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }] }; } },
  };
  const receipt = (): BaseTxReceiptFacts => ({
    txHash: TX, status: '0x1', blockNumber: 1n, blockTimestampMs: NOW - 5_000,
    logs: [
      { address: BASE_USDC_ADDRESS, topics: [ERC20_TRANSFER_TOPIC, pad(BUYER.address, { size: 32 }), pad(PAY_TO, { size: 32 })], data: encodeAbiParameters([{ type: 'uint256' }], [BigInt(value)]) },
      { address: BASE_USDC_ADDRESS, topics: [EIP3009_AUTH_USED_TOPIC, pad(BUYER.address, { size: 32 }), NONCE], data: '0x' },
    ],
  });
  deps = {
    resolveName: async () => ['0x' + 'c1'.repeat(32)], resolveBasePayTo: async () => PAY_TO, now: () => now,
    health: { ok: true, until: Infinity }, getLedger: async () => ledger,
    fetchBaseTx: async () => (indexed ? receipt() : null),
    // Like USDC itself: the same authorization settles once, then fails.
    fetch: async () => (++settles === 1 ? Response.json({ success: true, transaction: TX }) : Response.json({ success: false, errorReason: 'authorization is used' })),
  };
});

async function payment(): Promise<Record<string, string>> {
  const m = { from: BUYER.address, to: PAY_TO, value: BigInt(value), validAfter: BigInt(NOW / 1000 - 60), validBefore: BigInt(NOW / 1000 + 60), nonce: NONCE };
  const u = (name: string) => ({ name, type: 'uint256' });
  const signature = await BUYER.signTypedData({
    domain: BASE_USDC_EIP712_DOMAIN, primaryType: 'TransferWithAuthorization', message: m,
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, u('value'), u('validAfter'), u('validBefore'), { name: 'nonce', type: 'bytes32' }] },
  });
  const authorization = { ...m, value: String(m.value), validAfter: String(m.validAfter), validBefore: String(m.validBefore) };
  return { [HEADER_PAYMENT_SIGNATURE]: btoa(JSON.stringify({ x402Version: 2, accepted: { scheme: 'exact', network: CAIP2_BASE_MAINNET }, payload: { signature, authorization } })) };
}
const call = (headers: Record<string, string>, prompt = 'my private question') =>
  handleOpenRouterDeepSeek(new Request(CALL, { method: 'POST', headers, body: JSON.stringify({ prompt }) }), env, deps);
const buyPass = (headers: Record<string, string>, url = PASS) => handleBuyPass(new Request(url, { method: 'POST', headers }), env, deps);

describe('sending the same paid request again after the facilitator settled it', () => {
  test('503 while Base catches up, then the answer, with one settlement', async () => {
    const h = await payment();
    expect((await call(h)).status).toBe(503);
    expect((await call(h)).status).toBe(503);
    indexed = true; now = NOW + 120_000; // also past validBefore
    const res = await call(h);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).completion).toBe('answer');
    expect(settles).toBe(1);
    expect((await call(h)).status).toBe(409); // delivered once, then used up
    expect(settles).toBe(1);
  });

  test('the same works when DeepSeek failed after payment', async () => {
    indexed = true; aiUp = false;
    const h = await payment();
    expect((await call(h)).status).toBe(502);
    aiUp = true; deps.health = { ok: true, until: Infinity };
    expect((await call(h)).status).toBe(200);
    expect(settles).toBe(1);
  });

  test('a pass loads once', async () => {
    value = PASS_PRICE_USDC_MICROS;
    const h = await payment();
    expect((await buyPass(h)).status).toBe(503);
    indexed = true;
    for (let i = 0; i < 2; i++) {
      const res = await buyPass(h);
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).pass.left ?? ((await ledger.passBalance('ab'.repeat(32))).left)).toBe(PASS_CALLS);
    }
    expect(settles).toBe(1);
  });

  test('someone who copies the signature from the chain cannot use it for their own prompt or pass', async () => {
    const h = await payment();
    expect((await call(h)).status).toBe(503);
    indexed = true;
    expect((await call(h, 'the thief\'s question')).status).toBe(402);
    expect((await call({ ...h, 'x-payment-tx-hash': TX }, 'the thief\'s question')).status).toBe(402);
    expect((await buyPass(h, `${CALL}/pass/${'ef'.repeat(32)}`)).status).toBe(402);
    expect((await call(h)).status).toBe(200); // the buyer still gets theirs
  });

  test('a ledger that cannot be read fails closed before settling', async () => {
    ledger.findSettlement = async () => { throw new Error('down'); };
    expect((await call(await payment())).status).toBe(503);
    expect(settles).toBe(0);
  });
});
