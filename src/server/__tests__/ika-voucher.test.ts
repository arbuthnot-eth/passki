import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { IkaVoucherStore, roundUpToCentMicro, type SqlStorageLike, type VoucherCaps } from '../ika-voucher-store.js';
import {
  createIkaVoucherApp,
  DkgExecutionError,
  TreasuryEmptyError,
  TREASURY_EMPTY_ERROR,
  paymentMatches,
  usdcCredited,
  verifyIkaCreateAuth,
  voucherPrice,
  formatUsdc,
  cctpGross,
  ikaQuote,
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
const READY_TREASURY = { ready: true, mode: 'direct' as const, suiMist: '2000000000', ikaMist: '10000000000', usdcMicro: '0', checkedAt: 0 };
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
    detectSuiPayment: async (v) => payments.find((p) => paymentMatches(v, p.amountMicro)) ?? null,
    verifySuiDigest: async (d, v) => { const p = payments.find((x) => x.digest === d); return p && paymentMatches(v, p.amountMicro) ? p : null; },
    settleBasePayment: async (_env, header, v) => { if (header !== 'good-eip3009') throw new Error('bad signature'); return { ref: 'base:0xnonce' + v.voucherId, paidMicro: v.usdcPriceMicro }; },
    executeDkg: async (_env, v) => { executed.push(v.voucherId); return { digest: 'Dkg' + v.voucherId.slice(-8) }; },
    detectSolanaPayment: async () => null,
    checkTreasury: async () => READY_TREASURY,
    ensureTreasuryFunds: async () => ({ mode: 'direct' }),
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
    expect(j.usdcAmountMicro).toBe(1_600_000);
    expect(j.usdcAmount).toBe('1.60');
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
  test('roundUpToCentMicro rounds UP to the nearest cent', () => {
    expect(roundUpToCentMicro(1_597_448)).toBe(1_600_000);
    expect(roundUpToCentMicro(1_600_000)).toBe(1_600_000);
    expect(roundUpToCentMicro(1_600_001)).toBe(1_610_000);
    expect(roundUpToCentMicro(591_583)).toBe(600_000);
    expect(roundUpToCentMicro(1)).toBe(10_000);
    expect(roundUpToCentMicro(0)).toBe(0);
    expect(roundUpToCentMicro(-5)).toBe(0);
    expect(roundUpToCentMicro(Number.NaN)).toBe(0);
  });
  test('voucherPrice / formatUsdc: whole cents, bumped one cent per collision', () => {
    expect(voucherPrice({})).toBe(1_600_000);
    expect(voucherPrice({}, 2)).toBe(1_620_000);
    expect(voucherPrice({ IKA_VOUCHER_PRICE_USDC_MICRO: '2000000' })).toBe(2_000_000);
    expect(voucherPrice({ IKA_VOUCHER_PRICE_USDC_MICRO: '1597448' })).toBe(1_600_000); // env price is rounded up too
    expect(voucherPrice({ IKA_VOUCHER_PRICE_USDC_MICRO: 'junk' })).toBe(1_600_000);
    expect(formatUsdc(1_600_000)).toBe('1.60');
    expect(formatUsdc(2_000_000)).toBe('2.00');
    expect(formatUsdc(1_591_234)).toBe('1.591234'); // legacy tail vouchers keep full precision
  });
  test('cctpGross covers price + worst-case fee and lands on a whole cent', () => {
    const { amount, maxFee } = cctpGross(1_600_000n);
    expect(amount % 10_000n).toBe(0n);
    expect(amount - maxFee).toBeGreaterThanOrEqual(1_600_000n);
    expect(amount).toBe(1_610_000n);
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

describe('GET /api/ika/quote — read-only cent-rounded DKG quote', () => {
  test('returns all four chains with clean cent amounts and creates no voucher', async () => {
    const h = harness();
    const res = await h.fetchApp('/quote');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const j = await res.json() as any;
    expect(j).toMatchObject({ ok: true, curve: 'secp256k1', usdcAmount: '1.60', usdcAmountMicro: 1_600_000, quotedAt: T0 });
    expect(Object.keys(j.chains)).toEqual(['sui', 'solana', 'base', 'ethereum']);
    expect(j.chains.sui).toMatchObject({ usdcAmount: '1.60', usdcAmountMicro: 1_600_000, method: 'sui-transfer', payTo: VOUCHER_PAY_TO });
    expect(j.chains.sui.cctp).toBeUndefined();
    expect(j.chains.solana).toMatchObject({ method: 'solana-pay', payTo: 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW' });
    expect(j.chains.base.method).toBe('x402-or-cctp');
    expect(j.chains.ethereum.method).toBe('cctp');
    for (const c of ['solana', 'base', 'ethereum']) {
      const q = j.chains[c];
      expect(q.cctp.amountMicro % 10_000).toBe(0);
      expect(q.cctp.amountMicro - q.cctp.maxFeeMicro).toBeGreaterThanOrEqual(1_600_000);
      expect(q.cctp.usdcAmount).toBe(formatUsdc(q.cctp.amountMicro));
      expect(typeof q.howToPay).toBe('string');
    }
    // read-only: nothing was stored, so the next voucher still gets the base price
    expect(h.store.get('iv_' + '0'.repeat(32), T0)).toBeNull();
    const v = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect(v.usdcAmountMicro).toBe(j.usdcAmountMicro);
  });

  test('?curve= selects the curve, defaults to secp256k1, rejects junk; same price as the voucher', async () => {
    const h = harness();
    expect(((await (await h.fetchApp('/quote?curve=ed25519')).json()) as any).curve).toBe('ed25519');
    expect(((await (await h.fetchApp('/quote?curve=secp256k1')).json()) as any).curve).toBe('secp256k1');
    expect((await h.fetchApp('/quote?curve=p256')).status).toBe(400);
    expect(ikaQuote({ IKA_VOUCHER_PRICE_USDC_MICRO: '2000001' }, 'ed25519', 5).chains.sui.usdcAmount).toBe('2.01');
  });
});

describe('cent-priced vouchers — tap, scan, or type the amount', () => {
  test('concurrent vouchers get distinct whole-cent prices (1.60, 1.61, ...)', async () => {
    const h = harness();
    const a = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    const b = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect([a.usdcAmount, b.usdcAmount]).toEqual(['1.60', '1.61']);
    expect(b.pay.amountMicro).toBe('1610000');
    // a Solana voucher also reports clean CCTP + Solana Pay amounts
    const s = await (await h.post('/voucher', { recipient: RECIPIENT, sourceChain: 'solana', curve: 'ed25519' })).json() as any;
    expect(s.usdcAmount).toBe('1.62');
    expect(s.pay.solanaPayUri).toContain('amount=1.62');
    expect(s.pay.cctp.amountMicro % 10_000).toBe(0);
    expect(s.pay.cctp.usdcAmount).toMatch(/^\d+\.\d{2}$/);
  });

  test('typing exactly the displayed amount from any wallet settles', async () => {
    const h = harness();
    const v = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    h.payments.push({ digest: 'Typed160', amountMicro: 1_600_000 });
    expect(((await (await h.fetchApp('/voucher/' + v.voucherId)).json()) as any)).toMatchObject({ status: 'funded', usdcPaidMicro: 1_600_000 });
  });

  test('overpay settles from the sponsor/recipient wallet, but not from a stranger', () => {
    const v: any = { usdcPriceMicro: 1_600_000, sponsorAddress: '0x' + 'a'.repeat(64), recipientAddress: '0x' + 'b'.repeat(64) };
    expect(paymentMatches(v, 1_600_000)).toBe(true);
    expect(paymentMatches(v, 1_599_999)).toBe(false);
    expect(paymentMatches(v, 2_000_000)).toBe(false); // sender unknown
    expect(paymentMatches(v, 2_000_000, undefined, '0x' + 'c'.repeat(64))).toBe(false);
    expect(paymentMatches(v, 2_000_000, undefined, '0x' + 'A'.repeat(64))).toBe(true); // sponsor, case-insensitive
    expect(paymentMatches(v, 2_000_000, undefined, '0x' + 'b'.repeat(64))).toBe(true); // recipient pays for itself
  });

  test('overpay by digest from the recipient funds; Solana and CCTP rails accept >= price', async () => {
    const DIG = 'Zed'.padEnd(43, 'x'); // base58-looking Sui digest
    const h = harness({
      verifySuiDigest: async (d, v) => d === DIG && paymentMatches(v, 2_000_000, undefined, v.recipientAddress) ? { digest: d, amountMicro: 2_000_000 } : null,
      detectSolanaPayment: async () => null,
      verifySolanaSignature: async (_e, sig, v) => sig.startsWith('5') ? { signature: sig, amountMicro: v.usdcPriceMicro + 500_000 } : null,
    });
    const a = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    expect((await h.post('/voucher/' + a.voucherId + '/pay', { digest: 'Nope'.padEnd(43, 'x') })).status).toBe(402);
    const done = await (await h.post('/voucher/' + a.voucherId + '/pay', { digest: DIG })).json() as any;
    expect(done).toMatchObject({ ok: true, status: 'funded', usdcPaidMicro: 2_000_000 });
    const sol = await (await h.post('/voucher', { recipient: RECIPIENT, sourceChain: 'solana' })).json() as any;
    const paid = await (await h.post('/voucher/' + sol.voucherId + '/pay', { chain: 'solana', signature: '5'.repeat(88) })).json() as any;
    expect(paid).toMatchObject({ ok: true, status: 'funded', usdcPaidMicro: sol.usdcAmountMicro + 500_000 });
  });

  test('store: legacy 9xxxx tail vouchers keep tail matching, cent vouchers do not need one', () => {
    const store = new IkaVoucherStore(sqlite());
    const mk = (id: string, price: number) => ({ voucherId: id, sponsorAddress: null, recipientAddress: '0x' + '1'.repeat(64), curve: 'secp256k1' as const, usdcPriceMicro: price, payTo: VOUCHER_PAY_TO, maxIkaMist: '1', maxSuiMist: '1', createdAt: T0, payBy: T0 + 1_800_000, expiresAt: T0 + 86_400_000 });
    expect(store.create(mk('iv_' + '1'.repeat(32), 1_597_448), T0).ok).toBe(true);
    expect(store.create(mk('iv_' + '2'.repeat(32), 1_600_000), T0).ok).toBe(true); // legacy tail ≠ cent price
    expect(store.create(mk('iv_' + '3'.repeat(32), 1_600_000), T0)).toMatchObject({ ok: false, code: 'duplicate' });
    expect(store.create(mk('iv_' + '4'.repeat(32), 1_697_448), T0)).toMatchObject({ ok: false, code: 'duplicate' }); // same 9xxxx tail as the legacy one
    expect(store.fund('iv_' + '2'.repeat(32), { rail: 'sui', ref: 'sui:X', paidMicro: 1_600_000 }, T0).ok).toBe(true);
    expect(store.fund('iv_' + '1'.repeat(32), { rail: 'sui', ref: 'sui:Y', paidMicro: 1_600_000 }, T0)).toMatchObject({ ok: false, code: 'underpaid' });
    expect(store.fund('iv_' + '1'.repeat(32), { rail: 'sui', ref: 'sui:Z', paidMicro: 1_597_448 }, T0).ok).toBe(true);
  });
});


describe('treasury readiness guard — GET /quote + POST /voucher', () => {
  const EMPTY = { ready: false, mode: 'empty' as const, suiMist: '9892240', ikaMist: '0', usdcMicro: '0', checkedAt: T0, reason: 'Treasury SUI is below the swap gas minimum' };

  test('GET /quote reports the treasury object', async () => {
    const h = harness({ checkTreasury: async () => EMPTY });
    const j = await (await h.fetchApp('/quote')).json() as any;
    expect(j.ok).toBe(true);
    expect(j.treasury).toMatchObject({ ready: false, mode: 'empty', suiMist: '9892240', ikaMist: '0', usdcMicro: '0' });
    const ready = await (await harness().fetchApp('/quote')).json() as any;
    expect(ready.treasury).toMatchObject({ ready: true, mode: 'direct' });
  });

  test('POST /voucher → 503 while empty, sells nothing; validation errors still 400', async () => {
    const seen: bigint[] = [];
    const h = harness({ checkTreasury: async (_e, max) => { seen.push(max); return EMPTY; } });
    const res = await h.post('/voucher', { recipient: RECIPIENT, sourceChain: 'solana' });
    expect(res.status).toBe(503);
    const j = await res.json() as any;
    expect(j.ok).toBe(false);
    expect(j.error).toContain('0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7');
    expect(j.treasury.mode).toBe('empty');
    expect(seen).toEqual([5_000_000_000n]);
    expect(h.store.get('iv_' + '1'.padStart(32, '0'), T0)).toBeNull();
    expect((await h.post('/voucher', { recipient: 'nope' })).status).toBe(400);
  });

  test('swap-sui, swap-usdc and unknown (lookup failed) still sell', async () => {
    for (const mode of ['swap-sui', 'swap-usdc', 'unknown'] as const) {
      const h = harness({ checkTreasury: async () => ({ ...EMPTY, ready: true, mode }) });
      expect((await h.post('/voucher', { recipient: RECIPIENT })).status).toBe(402);
    }
  });
});

describe('POST /api/ika/redeem — self-funding treasury', () => {
  async function paid(h: ReturnType<typeof harness>) {
    const v = await (await h.post('/voucher', { recipient: RECIPIENT }, { 'x-passki-operator': OPERATOR })).json() as any;
    return v.voucherId as string;
  }

  test('swap-sui runs before the DKG and is reported', async () => {
    const order: string[] = [];
    const h = harness({
      ensureTreasuryFunds: async (_e, v) => { order.push('swap:' + v.maxIkaMist); return { mode: 'swap-sui', swapDigest: 'SwapDigest1' }; },
      executeDkg: async (_e, v) => { order.push('dkg'); return { digest: 'Dkg' + v.voucherId.slice(-4) }; },
    });
    const id = await paid(h);
    const res = await h.post('/redeem', await redeemBody(id, recipientKp, h.now()));
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.treasuryFunding).toEqual({ mode: 'swap-sui', swapDigest: 'SwapDigest1' });
    expect(j.voucher.status).toBe('redeemed');
    expect(order).toEqual(['swap:5000000000', 'dkg']);
  });

  test('direct path reports mode direct with no swap digest', async () => {
    const h = harness();
    const j = await (await h.post('/redeem', await redeemBody(await paid(h), recipientKp, h.now()))).json() as any;
    expect(j.treasuryFunding).toEqual({ mode: 'direct' });
  });

  test('empty treasury → 503 treasury_empty, no DKG, voucher stays funded and redeems after a top-up', async () => {
    let empty = true;
    const h = harness({
      ensureTreasuryFunds: async () => { if (empty) throw new TreasuryEmptyError(TREASURY_EMPTY_ERROR); return { mode: 'swap-usdc', swapDigest: 'Swap2' }; },
    });
    const id = await paid(h);
    const res = await h.post('/redeem', await redeemBody(id, recipientKp, h.now()));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: 'treasury_empty' });
    expect(h.executed).toEqual([]);
    expect(h.store.get(id, h.now())!.status).toBe('funded');
    empty = false;
    const ok = await (await h.post('/redeem', await redeemBody(id, recipientKp, h.now()))).json() as any;
    expect(ok).toMatchObject({ ok: true, treasuryFunding: { mode: 'swap-usdc', swapDigest: 'Swap2' } });
    expect(h.executed).toEqual([id]);
  });

  test('an on-chain swap failure → 502, voucher retryable', async () => {
    const h = harness({ ensureTreasuryFunds: async () => { throw new DkgExecutionError('Treasury swap-sui swap failed: MoveAbort', true); } });
    const id = await paid(h);
    const res = await h.post('/redeem', await redeemBody(id, recipientKp, h.now()));
    expect(res.status).toBe(502);
    expect(h.executed).toEqual([]);
    expect(h.store.get(id, h.now())!.status).toBe('funded');
  });
});

describe('GET /api/ika/voucher/:id — Solana auto-detect without ?chain=', () => {
  test('a solana voucher funds on a plain GET and keeps reporting sourceChain solana', async () => {
    const calls: string[] = [];
    const h = harness({ detectSolanaPayment: async (_e, v) => { calls.push(v.voucherId); return { signature: '5'.repeat(88), amountMicro: v.usdcPriceMicro }; } });
    const v = await (await h.post('/voucher', { recipient: RECIPIENT, sourceChain: 'solana', curve: 'ed25519' })).json() as any;
    expect(v.sourceChain).toBe('solana');
    expect(h.store.get(v.voucherId, h.now())!.sourceChain).toBe('solana');
    const got = await (await h.fetchApp('/voucher/' + v.voucherId)).json() as any;
    expect(got).toMatchObject({ status: 'funded', sourceChain: 'solana', paymentRail: 'solana', paymentRef: 'solana:' + '5'.repeat(88) });
    expect(got.pay.method).toBe('solana-pay');
    expect(calls).toEqual([v.voucherId]);
    // ?chain= still overrides the displayed instructions
    expect(((await (await h.fetchApp('/voucher/' + v.voucherId + '?chain=sui')).json()) as any).sourceChain).toBe('sui');
  });

  test('a sui voucher does not query Solana unless ?chain=solana', async () => {
    const calls: string[] = [];
    const h = harness({ detectSolanaPayment: async (_e, v) => { calls.push(v.voucherId); return null; } });
    const v = await (await h.post('/voucher', { recipient: RECIPIENT })).json() as any;
    const got = await (await h.fetchApp('/voucher/' + v.voucherId)).json() as any;
    expect(got.sourceChain).toBe('sui');
    expect(calls).toEqual([]);
    await h.fetchApp('/voucher/' + v.voucherId + '?chain=solana');
    expect(calls).toEqual([v.voucherId]);
  });

  test('store: adds source_chain to a pre-existing ika_vouchers table; old rows read as sui', () => {
    const sql = sqlite();
    sql.exec("CREATE TABLE ika_vouchers (voucher_id TEXT PRIMARY KEY, sponsor_address TEXT, recipient_address TEXT NOT NULL, curve TEXT NOT NULL, usdc_price_micro INTEGER NOT NULL, usdc_paid_micro INTEGER NOT NULL DEFAULT 0, payment_rail TEXT, payment_ref TEXT, pay_to TEXT NOT NULL, max_ika_mist TEXT NOT NULL, max_sui_mist TEXT NOT NULL, created_at INTEGER NOT NULL, pay_by INTEGER NOT NULL, expires_at INTEGER NOT NULL, funded_at INTEGER, redeemed_at INTEGER, redeem_digest TEXT, status TEXT NOT NULL)");
    const old = 'iv_' + 'a'.repeat(32);
    sql.exec("INSERT INTO ika_vouchers (voucher_id, recipient_address, curve, usdc_price_micro, pay_to, max_ika_mist, max_sui_mist, created_at, pay_by, expires_at, status) VALUES (?, ?, 'ed25519', 1600000, ?, '1', '1', ?, ?, ?, 'funded')", old, RECIPIENT, VOUCHER_PAY_TO, T0, T0 + MIN, T0 + 10 * MIN);
    const store = new IkaVoucherStore(sql);
    expect(store.get(old, T0)!.sourceChain).toBe('sui');
    const mk = { voucherId: 'iv_' + 'b'.repeat(32), sponsorAddress: null, recipientAddress: RECIPIENT, curve: 'ed25519' as const, usdcPriceMicro: 1_610_000, payTo: VOUCHER_PAY_TO, maxIkaMist: '1', maxSuiMist: '1', createdAt: T0, payBy: T0 + MIN, expiresAt: T0 + 10 * MIN, sourceChain: 'solana' as const };
    expect(store.create(mk, T0).ok).toBe(true);
    expect(store.get(mk.voucherId, T0)!.sourceChain).toBe('solana');
    // a second store on the same table (DO restart) does not trip over the existing column
    expect(new IkaVoucherStore(sql).get(mk.voucherId, T0)!.sourceChain).toBe('solana');
  });
});

