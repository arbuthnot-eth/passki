import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToHex, decodeSuiPayChallenge, encodeSuiPayProof, suiPayChallengeIdHash } from '../../suipay.js';
import { CallPasses } from '../call-passes.js';
import { TRY_MS } from '../payment-tries.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';
import { OPENROUTER_ROUTE_PATH, PASS_CALLS, PASS_DAYS, PASS_PRICE_USDC_MICROS, handleBuyPass, handleOpenRouterDeepSeek, handlePassBalance } from '../openrouter-suipay.js';

const PAYER = '0x' + 'aa'.repeat(32), PAYTO = '0x' + 'c1'.repeat(32), USDC = SUIPAY_USDC['sui:mainnet'];
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 21, 13), DAY = 86_400_000;
const SECRET = 'ab'.repeat(32), HASH = new Bun.CryptoHasher('sha256').update(SECRET).digest('hex');
const CALL_URL = 'https://passki.xyz' + OPENROUTER_ROUTE_PATH, BUY_URL = `${CALL_URL}/pass/${HASH}`;
const env = { OPENROUTER_API_KEY: 'test-key-not-real', PASSKI_LICENSE_LEDGER: {} as never };

function book() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const p = new CallPasses(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  const ledger = {
    buyPass: async (...a: Parameters<CallPasses['buy']>) => p.buy(...a), passBalance: async (h: string) => p.balance(h),
    takeCall: async (h: string, n: number) => p.take(h, n), callDone: async (t: string) => p.done(t), giveCallBack: async (t: string) => p.giveBack(t),
  };
  return { p, db, getLedger: async () => ledger as never };
}
const receipt = (digest: string, createdAt = NOW) => ({ digest, createdAt }) as never;
const answers = (content = 'hello') => (async () => Response.json({ id: 'g', model: 'm', choices: [{ message: { content }, finish_reason: 'stop' }] })) as unknown as typeof fetch;
const deps = (over: Record<string, unknown>) => ({ resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, ...over }) as never;
const call = (secret = SECRET) => new Request(CALL_URL, { method: 'POST', headers: { 'x-passki-pass': secret }, body: '{"prompt":"hi"}' });

async function payment(resource = BUY_URL, amount = PASS_PRICE_USDC_MICROS) {
  const { offer } = await buildPasskiSuiPayChallenge({ resource, description: 'x', amount, payTo: PAYTO, now: NOW - 60_000 });
  const tx: SuiPayTxFacts = {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: BigInt(amount) }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(amount), challenge_id_hash: bytesToHex(await suiPayChallengeIdHash(offer.challengeId)) } }],
  };
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), fetchSuiPayTx: async () => tx };
}
const buy = (url: string, header?: string) => new Request(url, { method: 'POST', ...(header ? { headers: { authorization: header } } : {}) });

describe('buying a pass', () => {
  test('unpaid: a $0.50 offer bound to this pass', async () => {
    const res = await handleBuyPass(buy(BUY_URL), env, deps(book()));
    expect(res.status).toBe(402);
    const o = decodeSuiPayChallenge(res.headers.get('www-authenticate'));
    expect([o?.amount, o?.payTo, o?.resource]).toEqual(['500000', PAYTO, BUY_URL]);
  });

  test('paid: loads 100 calls once, however often the same payment is sent, and never shows the secret', async () => {
    const b = book(), { header, fetchSuiPayTx } = await payment();
    for (let i = 0; i < 2; i++) {
      const res = await handleBuyPass(buy(BUY_URL, header), env, deps({ ...b, fetchSuiPayTx }));
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text).pass).toMatchObject({ callsLeft: PASS_CALLS, expiresAt: new Date(NOW + PASS_DAYS * DAY).toISOString() });
    }
  });

  test('a paid buyer gets their calls while DeepSeek is down; a new buyer is not offered any', async () => {
    const { header, fetchSuiPayTx } = await payment(), down = { ...book(), fetchSuiPayTx, health: { ok: false, until: Infinity } };
    expect((await handleBuyPass(buy(BUY_URL, header), env, deps(down))).status).toBe(200);
    const res = await handleBuyPass(buy(BUY_URL), env, deps(down));
    expect([res.status, res.headers.get('www-authenticate')]).toEqual([503, null]);
  });

  test('a copied payment cannot load another pass, and a $0.005 payment cannot load any', async () => {
    const other = `${CALL_URL}/pass/${'cd'.repeat(32)}`, b = book(), big = await payment(), small = await payment(BUY_URL, 5_000);
    expect((await handleBuyPass(buy(other, big.header), env, deps({ ...b, ...big }))).status).toBe(402);
    expect((await handleBuyPass(buy(BUY_URL, small.header), env, deps({ ...b, ...small }))).status).toBe(402);
    expect(b.db.query('SELECT * FROM passes').all()).toEqual([]);
  });

  test('a malformed hash is refused before any offer', async () => {
    for (const h of ['x', HASH.toUpperCase(), HASH + '0']) expect((await handleBuyPass(buy(`${CALL_URL}/pass/${h}`), env, deps(book()))).status).toBe(400);
  });
});

describe('calling with a pass', () => {
  test('an answer takes one call; the hash from a public receipt takes none', async () => {
    const b = book(); b.p.buy(receipt('d1'), HASH, 2, NOW + DAY);
    expect((await handleOpenRouterDeepSeek(call(HASH), env, deps({ ...b, fetch: answers() }))).status).toBe(403);
    const res = await handleOpenRouterDeepSeek(call(), env, deps({ ...b, fetch: answers() }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ completion: 'hello', pass: { callsLeft: 1 } });
    const bal = await handlePassBalance(new Request(CALL_URL + '/pass', { headers: { 'x-passki-pass': SECRET } }), env, b);
    expect((await bal.json() as any).pass.callsLeft).toBe(1);

    let seenEffort: unknown;
    const cfEnv = { ...env, AI: { run: async (_m: string, i: { reasoning_effort?: string }) => { seenEffort = i.reasoning_effort; return { choices: [{ message: { content: 'fast' }, finish_reason: 'stop' }] }; } } };
    const passCall = new Request(CALL_URL, { method: 'POST', headers: { 'x-passki-pass': SECRET }, body: '{"prompt":"hi","reasoning_effort":"none"}' });
    expect((await handleOpenRouterDeepSeek(passCall, cfEnv, deps(b))).status).toBe(200);
    expect(seenEffort).toBe('none');
  });

  test('whatever secret was paid for can be spent, and the offer says how to make a safe one', async () => {
    for (const s of ['hunter2', 'My Secret phrase!', '6f1c1c9e-6d0f-4a55-9d0c-0c5a1f0f7b11']) {
      const b = book(); b.p.buy(receipt('d1'), new Bun.CryptoHasher('sha256').update(s).digest('hex'), 1, NOW + DAY);
      expect((await handleOpenRouterDeepSeek(call(s), env, deps({ ...b, fetch: answers() }))).status).toBe(200);
    }
    expect((await (await handleBuyPass(buy(BUY_URL), env, deps(book()))).json() as any).secret).toContain('openssl rand -hex 32');
    expect((await handleOpenRouterDeepSeek(call(''), env, deps(book()))).status).toBe(400);
  });

  test('a failed call is not counted; a blank answer is', async () => {
    const b = book(); b.p.buy(receipt('d1'), HASH, 2, NOW + DAY);
    const down = (async () => new Response('x', { status: 500 })) as unknown as typeof fetch;
    const failed = await handleOpenRouterDeepSeek(call(), env, deps({ ...b, fetch: down }));
    expect([failed.status, (await failed.json() as any).pass.callsLeft]).toEqual([502, 2]);
    expect((await handleOpenRouterDeepSeek(call(), env, deps({ ...b, fetch: answers('') }))).status).toBe(200);
    expect(b.p.balance(HASH)!.left).toBe(1);
  });

  test('empty, expired and unknown passes get 403 without asking DeepSeek or offering another payment', async () => {
    const b = book(); let asked = 0;
    const count = (async () => { asked++; return new Response(''); }) as unknown as typeof fetch;
    const type = async () => { const r = await handleOpenRouterDeepSeek(call(), env, deps({ ...b, fetch: count })); expect([r.status, r.headers.get('www-authenticate')]).toEqual([403, null]); return (await r.json() as any).error.type; };
    expect(await type()).toBe('pass_unknown');
    b.p.buy(receipt('d1'), HASH, 1, NOW);
    expect(await type()).toBe('pass_expired');
    b.p.buy(receipt('d2'), HASH, 1, NOW + DAY);
    b.p.take(HASH, NOW);
    expect(await type()).toBe('pass_empty');
    expect(asked).toBe(0);
  });
});

describe('CallPasses', () => {
  test('one call left can be taken once, and comes back if the Worker died', () => {
    const { p } = book(); p.buy(receipt('d1'), HASH, 1, NOW + DAY);
    expect(p.take(HASH, NOW).state).toBe('go');
    expect(p.take(HASH, NOW + TRY_MS - 1).state).toBe('empty');
    expect(p.take(HASH, NOW + TRY_MS).state).toBe('go');
  });

  test('a delivered call never comes back, and a call comes back once', () => {
    const { p } = book(); p.buy(receipt('d1'), HASH, 2, NOW + DAY);
    const a = p.take(HASH, NOW) as { token: string }, c = p.take(HASH, NOW) as { token: string };
    p.done(a.token);
    expect([p.giveBack(a.token), p.giveBack(c.token), p.giveBack(c.token)]).toEqual([false, true, false]);
    expect(p.balance(HASH)!.left).toBe(1);
  });

  test('endless failures cost at most twice the calls bought', () => {
    const { p } = book(); p.buy(receipt('d1'), HASH, 3, NOW + DAY);
    let runs = 0;
    for (let t = p.take(HASH, NOW); t.state === 'go' && runs < 50; t = p.take(HASH, NOW)) { runs++; p.giveBack(t.token); }
    expect(runs).toBe(6);
  });

  test('a top-up adds calls and time, but expired calls stay gone', () => {
    const { p } = book(); p.buy(receipt('d1'), HASH, 3, NOW + DAY);
    expect(p.buy(receipt('d2', NOW + 1), HASH, 3, NOW + 2 * DAY)).toEqual({ left: 6, expiresAt: NOW + 2 * DAY });
    expect(p.buy(receipt('d3', NOW + 3 * DAY), HASH, 3, NOW + 4 * DAY)!.left).toBe(3);
  });

  test('a payment already used for something else loads nothing', () => {
    const { p, db } = book(); db.run("INSERT INTO licenses VALUES ('d1', 1, '{}')");
    expect(p.buy(receipt('d1'), HASH, 3, NOW + DAY)).toBeNull();
    p.buy(receipt('d2'), HASH, 3, NOW + DAY);
    expect(p.buy(receipt('d2'), 'ef'.repeat(32), 3, NOW + DAY)).toBeNull();
  });
});
