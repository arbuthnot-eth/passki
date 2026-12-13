import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { IkaVoucherStore, type SqlStorageLike, type VoucherCaps } from '../ika-voucher-store.js';
import {
  createIkaVoucherApp,
  DkgExecutionError,
  paymentMatches,
  usdcCredited,
  verifyIkaCreateAuth,
  voucherPrice,
  VOUCHER_PAY_TO,
  SUI_USDC_TYPE,
  type IkaVoucherDeps,
  type RedeemDkgPayload,
  type VoucherBackend,
} from '../ika-voucher-routes.js';
import { buildIkaCreateMessage, buildIkaRedeemMessage, ikaDkgHash } from '../../ika-voucher-message.js';
import { deriveMlDsa65Keypair, mlDsa65PublicKeyToSuiAddress, setAliasLookupForTesting, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

beforeAll(() => setAliasLookupForTesting(async () => null));
afterAll(() => setAliasLookupForTesting(null));

function sqlite(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

const OPERATOR = 'op-token-'.padEnd(40, 'x');
const T0 = 1_800_000_000_000;
const MIN = 60_000;

function harness(over: Partial<IkaVoucherDeps> = {}, env: Record<string, unknown> = {}) {
  let clock = T0;
  const store = new IkaVoucherStore(sqlite());
  const toCaps = (c: Record<keyof VoucherCaps, string>) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, BigInt(v)])) as unknown as VoucherCaps;
  const backend: VoucherBackend = {
    create: async (v) => store.create(v, clock),
    get: async (id) => store.get(id, clock),
    fund: async (id, p) => store.fund(id, p, clock),
    beginRedeem: async (id, a, caps) => store.beginRedeem(id, a, toCaps(caps), clock),
    finishRedeem: async (id, d) => store.finishRedeem(id, d),
    abortRedeem: async (id, r) => store.abortRedeem(id, clock, r),
  };
  let n = 0;
  const payments: Array<{ digest: string; amountMicro: number }> = [];
  const executed: string[] = [];
  const app = createIkaVoucherApp({
    backend: () => backend,
    now: () => clock,
    randomId: () => 'iv_' + (++n).toString(16).padStart(32, '0'),
    randomTail: () => 4200 + n,
    detectSuiPayment: async (v) => payments.find((p) => paymentMatches(v, p.amountMicro)) ?? null,
    verifySuiDigest: async (d, v) => { const p = payments.find((x) => x.digest === d); return p && paymentMatches(v, p.amountMicro) ? p : null; },
    settleBasePayment: async (_env, header, v) => { if (header !== 'good-eip3009') throw new Error('bad signature'); return { ref: 'base:0xnonce' + v.voucherId, paidMicro: v.usdcPriceMicro }; },
    executeDkg: async (_env, v) => { executed.push(v.voucherId); return { digest: 'Dkg' + v.voucherId.slice(-8) }; },
    ...over,
  });
  const fetchApp = (path: string, init?: RequestInit) => app.request(path, init, { PASSKI_OPERATOR_TOKEN: OPERATOR, ...env });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetchApp(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { app, store, payments, executed, fetchApp, post, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

const recipientKp = Ed25519Keypair.generate();
const RECIPIENT = recipientKp.toSuiAddress();
const OTHER = Ed25519Keypair.generate();
const b64 = (n: number, f: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(f)));
const DKG: RedeemDkgPayload = {
  userDKGMessage: b64(64, 1), encryptedUserShareAndProof: b64(64, 2), userPublicOutput: b64(64, 3),
  signerPublicKey: b64(32, 4), encryptionKeyAddress: '0x' + 'd'.repeat(64), sessionIdentifier: b64(32, 5),
};

async function redeemBody(voucherId: string, kp: Ed25519Keypair, ts: number, over: Record<string, unknown> = {}) {
  const recipient = (over.recipient as string) ?? kp.toSuiAddress();
  const curve = (over.curve as 'secp256k1' | 'ed25519') ?? 'secp256k1';
  const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(buildIkaRedeemMessage({ voucherId, recipient, curve, timestamp: ts })));
  return { voucherId, recipient, curve, timestamp: ts, signature, dkg: DKG, ...over };
}

describe('POST /api/ika/voucher — USDC payment intent', () => {
  test('returns 402 with exact USDC amount, pay URL QR, x402 requirements', async () => {
    const h = harness();
    const res = await h.post('/voucher', { recipient: RECIPIENT });
    expect(res.status).toBe(402);
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
    const j = await res.json() as any;
    expect(j.voucherId).toMatch(/^iv_[0-9a-f]{32}$/);
    expect(j.status).toBe('pending');
    expect(j.curve).toBe('secp256k1');
    expect(j.payTo).toBe(VOUCHER_PAY_TO);
    expect(j.usdcAmountMicro % 100_000).toBeGreaterThanOrEqual(90_000);
    expect(j.qrPayload).toBe(`http://localhost/?ikaPay=${j.voucherId}`);
    expect(j.statusUrl).toBe(`http://localhost/api/ika/voucher/${j.voucherId}`);
    expect(j.accepts.map((a: any) => a.network)).toEqual(['sui:mainnet', 'eip155:8453']);
    expect(j.accepts[0]).toMatchObject({ asset: SUI_USDC_TYPE, amount: String(j.usdcAmountMicro), payTo: VOUCHER_PAY_TO });
  });

  test('validates recipient and curve', async () => {
    const h = harness();
    expect((await h.post('/voucher', { recipient: '0x12' })).status).toBe(400);
    expect((await h.post('/voucher', { recipient: RECIPIENT, curve: 'p256' })).status).toBe(400);
    expect(((await (await h.post('/voucher', { recipient: RECIPIENT, curve: 'ed25519' })).json()) as any).curve).toBe('ed25519');
  });

  test('operator token issues a funded voucher immediately; a wrong token does not', async () => {
    const h = harness();
    const ok = await h.post('/voucher', { recipient: RECIPIENT }, { 'x-passki-operator': OPERATOR });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as any).status).toBe('funded');
    const bad = await h.post('/voucher', { recipient: RECIPIENT }, { 'x-passki-operator': 'nope'.padEnd(40, 'y') });
    expect(bad.status).toBe(402);
  });

  test('x402 Base EIP-3009 payment funds the voucher; a bad one gets 402', async () => {
    const h = harness();
    const intent = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect((await h.post('/voucher', { recipient: RECIPIENT, voucherId: intent.voucherId }, { 'x-payment': 'forged' })).status).toBe(402);
    const paid = await h.post('/voucher', { recipient: RECIPIENT, voucherId: intent.voucherId }, { 'x-payment': 'good-eip3009' });
    expect(paid.status).toBe(201);
    expect(((await paid.json()) as any)).toMatchObject({ status: 'funded', paymentRail: 'base' });
  });
});

describe('GET /api/ika/voucher/:id — pending → funded on Sui USDC payment', () => {
  test('stays pending until the exact amount lands, then funds', async () => {
    const h = harness();
    const v = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect(((await (await h.fetchApp(`/voucher/${v.voucherId}`)).json()) as any).status).toBe('pending');
    h.payments.push({ digest: 'WrongAmt', amountMicro: v.usdcAmountMicro - 1 });
    expect(((await (await h.fetchApp(`/voucher/${v.voucherId}`)).json()) as any).status).toBe('pending');
    h.payments.push({ digest: 'GoodPay', amountMicro: v.usdcAmountMicro });
    const after = await (await h.fetchApp(`/voucher/${v.voucherId}`)).json() as any;
    expect(after).toMatchObject({ status: 'funded', paymentRail: 'sui', paymentRef: 'sui:GoodPay', usdcPaidMicro: v.usdcAmountMicro });
  });

  test('POST /voucher/:id/pay verifies a digest; a payment cannot fund two vouchers', async () => {
    const h = harness();
    const a = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    const b = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect(a.usdcAmountMicro).not.toBe(b.usdcAmountMicro);
    h.payments.push({ digest: 'A'.repeat(43), amountMicro: a.usdcAmountMicro });
    expect((await h.post(`/voucher/${b.voucherId}/pay`, { digest: 'A'.repeat(43) })).status).toBe(402);
    const ok = await h.post(`/voucher/${a.voucherId}/pay`, { digest: 'A'.repeat(43) });
    expect(((await ok.json()) as any).status).toBe('funded');
  });

  test('payment window expires', async () => {
    const h = harness();
    const v = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    h.tick(31 * MIN);
    expect(((await (await h.fetchApp(`/voucher/${v.voucherId}`)).json()) as any).status).toBe('expired');
  });

  test('unknown / malformed ids', async () => {
    const h = harness();
    expect((await h.fetchApp('/voucher/nope')).status).toBe(400);
    expect((await h.fetchApp('/voucher/iv_' + 'f'.repeat(32))).status).toBe(404);
  });
});

describe('POST /api/ika/redeem — recipient-signed, single use', () => {
  async function funded(h: ReturnType<typeof harness>, recipient = RECIPIENT, curve = 'secp256k1') {
    const v = await (await h.post('/voucher', { recipient, curve }, { 'x-passki-operator': OPERATOR })).json() as any;
    return v.voucherId as string;
  }

  test('full lifecycle: 402 quote → USDC detected → signed redeem → DKG submitted → replay rejected', async () => {
    const h = harness();
    const intent = await h.post('/voucher', { recipient: RECIPIENT });
    expect(intent.status).toBe(402);
    const v = await intent.json() as any;
    // not paid yet
    expect((await h.post('/redeem', await redeemBody(v.voucherId, recipientKp, h.now()))).status).toBe(409);
    h.payments.push({ digest: 'PaidDigest', amountMicro: v.usdcAmountMicro });
    await h.fetchApp(`/voucher/${v.voucherId}`);
    const res = await h.post('/redeem', await redeemBody(v.voucherId, recipientKp, h.now()));
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.ok).toBe(true);
    expect(j.voucher.status).toBe('redeemed');
    expect(h.executed).toEqual([v.voucherId]);
    const again = await h.post('/redeem', await redeemBody(v.voucherId, recipientKp, h.now()));
    expect(again.status).toBe(409);
    expect(h.executed.length).toBe(1);
  });

  test('wrong recipient (valid signature from someone else) → 403', async () => {
    const h = harness();
    const id = await funded(h);
    const res = await h.post('/redeem', await redeemBody(id, OTHER, h.now()));
    expect(res.status).toBe(403);
    expect(h.executed.length).toBe(0);
  });

  test('forged / missing / stale signatures → 401', async () => {
    const h = harness();
    const id = await funded(h);
    const forged = await redeemBody(id, OTHER, h.now(), { recipient: RECIPIENT });
    expect((await h.post('/redeem', forged)).status).toBe(401);
    const { signature: _s, ...missing } = await redeemBody(id, recipientKp, h.now());
    expect((await h.post('/redeem', missing)).status).toBe(401);
    expect((await h.post('/redeem', await redeemBody(id, recipientKp, h.now() - 10 * MIN))).status).toBe(401);
  });

  test('curve mismatch → 400; raw secret share → 400', async () => {
    const h = harness();
    const id = await funded(h);
    expect((await h.post('/redeem', await redeemBody(id, recipientKp, h.now(), { curve: 'ed25519' }))).status).toBe(400);
    expect((await h.post('/redeem', await redeemBody(id, recipientKp, h.now(), { dkg: { ...DKG, userSecretKeyShare: b64(32, 9) } }))).status).toBe(400);
  });

  test('expired voucher → 410', async () => {
    const h = harness();
    const v = await (await h.post('/voucher', { recipient: RECIPIENT, expiresInSec: 600 }, { 'x-passki-operator': OPERATOR })).json() as any;
    h.tick(11 * MIN);
    expect((await h.post('/redeem', await redeemBody(v.voucherId, recipientKp, h.now()))).status).toBe(410);
  });

  test('concurrent double-redeem: only one DKG runs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let runs = 0;
    const h = harness({ executeDkg: async () => { runs++; await gate; return { digest: 'D1' }; } });
    const id = await funded(h);
    const body = await redeemBody(id, recipientKp, h.now());
    const p1 = h.post('/redeem', body);
    const p2 = h.post('/redeem', body);
    await new Promise((r) => setTimeout(r, 20));
    release();
    const statuses = (await Promise.all([p1, p2])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(runs).toBe(1);
  });

  test('off-chain DKG failure returns the voucher to funded and refunds the budget', async () => {
    let fail = true;
    const h = harness({ executeDkg: async () => { if (fail) throw new DkgExecutionError('rpc down', false); return { digest: 'D2' }; } });
    const id = await funded(h);
    expect((await h.post('/redeem', await redeemBody(id, recipientKp, h.now()))).status).toBe(502);
    expect((await h.store.get(id, h.now()))!.status).toBe('funded');
    fail = false;
    expect((await h.post('/redeem', await redeemBody(id, recipientKp, h.now()))).status).toBe(200);
  });

  test('daily budget caps: per-recipient and global', async () => {
    const h = harness({}, { IKA_VOUCHER_CAP_SUI_PER_RECIPIENT_MIST: '150000000', IKA_VOUCHER_CAP_SUI_TOTAL_MIST: '300000000' });
    const a = await funded(h, RECIPIENT, 'secp256k1');
    const b = await funded(h, RECIPIENT, 'ed25519');
    expect((await h.post('/redeem', await redeemBody(a, recipientKp, h.now()))).status).toBe(200);
    const capped = await h.post('/redeem', await redeemBody(b, recipientKp, h.now(), { curve: 'ed25519' }));
    expect(capped.status).toBe(429);
    // other recipients still fit under the global cap — once.
    const k2 = Ed25519Keypair.generate(), k3 = Ed25519Keypair.generate();
    const c = await funded(h, k2.toSuiAddress());
    const d = await funded(h, k3.toSuiAddress());
    expect((await h.post('/redeem', await redeemBody(c, k2, h.now()))).status).toBe(200);
    expect((await h.post('/redeem', await redeemBody(d, k3, h.now()))).status).toBe(429);
    // next UTC day the caps reset
    h.tick(24 * 60 * MIN);
    expect((await h.post('/redeem', await redeemBody(b, recipientKp, h.now(), { curve: 'ed25519' }))).status).toBe(200);
  });

  test('ML-DSA-65 (post-quantum) recipient can redeem', async () => {
    const h = harness();
    const kp = deriveMlDsa65Keypair(new Uint8Array(32).fill(7));
    const addr = mlDsa65PublicKeyToSuiAddress(kp.publicKey);
    const id = await funded(h, addr);
    const ts = h.now();
    const { signature } = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(buildIkaRedeemMessage({ voucherId: id, recipient: addr, curve: 'secp256k1', timestamp: ts })), kp.secretKey, kp.publicKey);
    const res = await h.post('/redeem', { voucherId: id, recipient: addr, curve: 'secp256k1', timestamp: ts, signature, dkg: DKG });
    expect(res.status).toBe(200);
  });
});

describe('/api/ika/create signature verification', () => {
  const kp = Ed25519Keypair.generate();
  const address = kp.toSuiAddress();
  const out = [1, 2, 3, 4];
  async function body(ts: number, signer = kp, curve = 0) {
    const message = buildIkaCreateMessage({ address, curve, dkgHash: await ikaDkgHash(out), timestamp: ts });
    const { signature } = await signer.signPersonalMessage(new TextEncoder().encode(message));
    return { address, authSignature: signature, authTimestamp: ts, dkgData: { curve, userPublicOutput: out } };
  }
  test('accepts a fresh signature from the address', async () => {
    expect(await verifyIkaCreateAuth(await body(T0), T0)).toEqual({ ok: true });
  });
  test('rejects missing signature, forged signer, stale timestamp, tampered DKG', async () => {
    const b = await body(T0);
    expect(await verifyIkaCreateAuth({ ...b, authSignature: undefined }, T0)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyIkaCreateAuth(await body(T0, Ed25519Keypair.generate()), T0)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyIkaCreateAuth(b, T0 + 6 * MIN)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyIkaCreateAuth({ ...b, dkgData: { curve: 0, userPublicOutput: [9, 9] } }, T0)).toMatchObject({ ok: false, status: 401 });
    expect(await verifyIkaCreateAuth({ ...b, authTimestamp: undefined }, T0)).toMatchObject({ ok: false, status: 401 });
  });
});

describe('helpers', () => {
  test('voucherPrice keeps a 9xxxx tail (ignored by the Aggron intent router)', () => {
    expect(voucherPrice({}, 1234)).toBe(1_591_234);
    expect(voucherPrice({ IKA_VOUCHER_PRICE_USDC_MICRO: '2000000' }, 7)).toBe(2_090_007);
  });
  test('usdcCredited sums USDC to payTo only, on success only', () => {
    const tx = { digest: 'd', effects: { status: { status: 'success' } }, balanceChanges: [
      { owner: { AddressOwner: VOUCHER_PAY_TO }, coinType: SUI_USDC_TYPE, amount: '1591234' },
      { owner: { AddressOwner: '0x' + '1'.repeat(64) }, coinType: SUI_USDC_TYPE, amount: '5' },
      { owner: { AddressOwner: VOUCHER_PAY_TO }, coinType: '0x2::sui::SUI', amount: '99' },
    ] };
    expect(usdcCredited(tx, VOUCHER_PAY_TO)).toBe(1_591_234);
    expect(usdcCredited({ ...tx, effects: { status: { status: 'failure' } } }, VOUCHER_PAY_TO)).toBe(0);
  });
});
