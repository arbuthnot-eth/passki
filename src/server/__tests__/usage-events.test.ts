import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToHex, encodeSuiPayProof, suiPayChallengeIdHash } from '../../suipay.js';
import { CallPasses } from '../call-passes.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';
import { OPENROUTER_ROUTE_PATH, PASS_PRICE_USDC_MICROS, handleBuyPass, handleOpenRouterDeepSeek } from '../openrouter-suipay.js';
import type { UsageDataset } from '../usage-stat.js';

// The usage counter is only useful if each real sale shows up exactly once.
const PAYER = '0x' + 'aa'.repeat(32), PAYTO = '0x' + 'c1'.repeat(32), USDC = SUIPAY_USDC['sui:mainnet'];
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 21, 13);
const SECRET = 'ab'.repeat(32), HASH = new Bun.CryptoHasher('sha256').update(SECRET).digest('hex');
const CALL_URL = 'https://passki.xyz' + OPENROUTER_ROUTE_PATH, BUY_URL = `${CALL_URL}/pass/${HASH}`;

function usage() {
  const points: Parameters<UsageDataset['writeDataPoint']>[0][] = [];
  return { points, USAGE_STATS: { writeDataPoint: (p: (typeof points)[number]) => { points.push(p); } } };
}
function book() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const p = new CallPasses(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  const ledger = {
    buyPass: async (...a: Parameters<CallPasses['buy']>) => p.buy(...a), hasPassBuy: async (d: string, h: string) => p.hasBuy(d, h), passBalance: async (h: string) => p.balance(h),
    takeCall: async (h: string, n: number) => p.take(h, n), callDone: async (t: string) => p.done(t), giveCallBack: async (t: string) => p.giveBack(t),
  };
  return { getLedger: async () => ledger as never };
}
const deps = (over: Record<string, unknown>) => ({ resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...over }) as never;
const answers = (async () => Response.json({ id: 'g', model: 'm', choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] })) as unknown as typeof fetch;

async function payment(resource: string, amount: number) {
  const { offer } = await buildPasskiSuiPayChallenge({ resource, description: 'x', amount, payTo: PAYTO, now: NOW - 60_000 });
  const tx: SuiPayTxFacts = {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: BigInt(amount) }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(amount), challenge_id_hash: bytesToHex(await suiPayChallengeIdHash(offer.challengeId)) } }],
  };
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), fetchSuiPayTx: async () => tx };
}

describe('usage events', () => {
  test('a pass bought once is counted once, even when the same payment is sent again', async () => {
    const u = usage(), b = book(), { header, fetchSuiPayTx } = await payment(BUY_URL, PASS_PRICE_USDC_MICROS);
    const env = { OPENROUTER_API_KEY: 'k', PASSKI_LICENSE_LEDGER: {} as never, USAGE_STATS: u.USAGE_STATS };
    for (let i = 0; i < 2; i++) {
      const res = await handleBuyPass(new Request(BUY_URL, { method: 'POST', headers: { authorization: header } }), env, deps({ ...b, fetchSuiPayTx }));
      expect(res.status).toBe(200);
    }
    expect(u.points.map((p) => [p.blobs[0], p.blobs[2], p.doubles[0]])).toEqual([['pass_buy', 'suipay', 0.5]]);

    // Spending a call from the pass is counted as a pass call with no new money.
    const res = await handleOpenRouterDeepSeek(new Request(CALL_URL, { method: 'POST', headers: { 'x-passki-pass': SECRET }, body: '{"prompt":"hi"}' }), env, deps({ ...b, fetch: answers }));
    expect(res.status).toBe(200);
    expect(u.points.map((p) => [p.blobs[0], p.doubles[0]])).toEqual([['pass_buy', 0.5], ['pass_call', 0]]);
  });

  test('a delivered paid call is counted with its dollars; unpaid and failed calls are not', async () => {
    const u = usage(), b = book(), { header, fetchSuiPayTx } = await payment(CALL_URL, 5000);
    const env = { OPENROUTER_API_KEY: 'k', PASSKI_LICENSE_LEDGER: {} as never, USAGE_STATS: u.USAGE_STATS };
    const send = (h?: Record<string, string>, f: typeof fetch = answers) =>
      handleOpenRouterDeepSeek(new Request(CALL_URL, { method: 'POST', headers: h, body: '{"prompt":"hi"}' }), env, deps({ ...b, fetch: f, fetchSuiPayTx, ...paidLedger() }));
    expect((await send()).status).toBe(402);
    expect(u.points).toHaveLength(0);
    expect((await send({ authorization: header })).status).toBe(200);
    expect(u.points.map((p) => [p.blobs[0], p.blobs[2], p.doubles[0]])).toEqual([['paid_call', 'suipay', 0.005]]);
  });
});

// A minimal per-call ledger: begin once per payment, finish records it.
function paidLedger() {
  const tries = new Map<string, string>();
  const ledger = {
    begin: async (key: string) => { if (tries.has(key)) return { state: 'used' }; tries.set(key, 'busy'); return { state: 'go', token: key }; },
    finish: async (_r: unknown, token: string) => { tries.set(token, 'done'); },
    giveBack: async (token: string) => { tries.delete(token); },
  };
  return { getLedger: async () => ledger as never };
}
