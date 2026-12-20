import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  SUIPAY_MAINNET,
  SUIPAY_MAINNET_PACKAGE,
  SUIPAY_USDC,
  bytesToBase64Url,
  bytesToHex,
  decodeSuiPayChallenge,
  decodeSuiPayReceipt,
  encodeSuiPayChallenge,
  encodeSuiPayProof,
  encodeSuiPayReceipt,
  isSuiPayMppHeader,
  isSuiPayOffer,
  suiPayChallengeIdHash,
  type SuiPayOffer,
} from '../../suipay.js';
import {
  buildPasskiSuiPayChallenge,
  checkSuiPayPayment,
  decodeSuiPayProof,
  fetchSuiPayTxFacts,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from '../suipay-verify.js';
import { handleLicenseRequest } from '../creator-license.js';
import { bondMessage, checkBondPayment } from '../email-bond-payment.js';

const PAYER = '0x' + 'aa'.repeat(32);
const PAYTO = '0x' + 'c1'.repeat(32);
const OTHER = '0x' + 'dd'.repeat(32);
const FAKE_PKG = '0x' + '99'.repeat(32);
const USDC = SUIPAY_USDC['sui:mainnet'];
const SUI = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const DIGEST_2 = '7xxQBBiNsRs6PdHG23rpHeT2rNGpp7HUG9Q9dsygsqYY';
const NOW = Date.UTC(2026, 11, 20, 8, 0, 0);
const RESOURCE = 'https://passki.test/api/license/brando/ep-1-notes';

async function makeOffer(over: Partial<SuiPayOffer> = {}): Promise<SuiPayOffer> {
  const { offer } = await buildPasskiSuiPayChallenge({
    resource: RESOURCE,
    description: 'Episode 1 notes',
    amount: 10_000,
    payTo: PAYTO,
    challengeId: 'sp_test_challenge_1',
    now: NOW - 60_000,
  });
  return { ...offer, ...over };
}

async function makeTx(over: Partial<SuiPayTxFacts> = {}, challengeId = 'sp_test_challenge_1'): Promise<SuiPayTxFacts> {
  const hashHex = bytesToHex(await suiPayChallengeIdHash(challengeId));
  return {
    digest: DIGEST,
    sender: PAYER,
    success: true,
    timestampMs: NOW - 30_000,
    balanceChanges: [
      { owner: PAYTO, coinType: USDC, amount: 10_000n },
      { owner: PAYER, coinType: SUI, amount: -2_000_000n },
    ],
    events: [
      {
        packageId: SUIPAY_MAINNET_PACKAGE,
        module: 'spend_account',
        type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentSettled`,
        sender: PAYER,
        json: {
          recipient: PAYTO,
          amount: '10000',
          challenge_id_hash: hashHex,
        },
      },
    ],
    ...over,
  };
}

describe('SuiPay challenge & receipt codec round-trips', () => {
  test('encodeSuiPayChallenge round-trips with decodeSuiPayChallenge', async () => {
    const { offer, wwwAuthenticate } = await buildPasskiSuiPayChallenge({
      resource: RESOURCE,
      description: 'Episode 1 notes',
      amount: 10_000,
      payTo: PAYTO,
      challengeId: 'sp_roundtrip_1',
      now: NOW,
    });
    expect(isSuiPayMppHeader(wwwAuthenticate)).toBe(true);
    const decoded = decodeSuiPayChallenge(wwwAuthenticate);
    expect(isSuiPayOffer(decoded, SUIPAY_MAINNET.packageId)).toBe(true);
    expect(decoded?.challengeId).toBe(offer.challengeId);
    expect(decoded?.amount).toBe('10000');
    expect(decoded?.asset).toBe(USDC);
    expect(decoded?.payTo).toBe(PAYTO);
    expect(decoded?.settlementRail).toBe('delegate');
    expect(decoded?.acceptedRails).toEqual(['delegate', 'direct']);
    expect(encodeSuiPayChallenge(decoded!)).toBe(wwwAuthenticate);
  });

  test('encodeSuiPayReceipt round-trips with decodeSuiPayReceipt', () => {
    const receipt = {
      challengeId: 'sp_rcpt_1',
      txDigest: DIGEST,
      network: 'sui:mainnet',
      payer: PAYER,
      amount: '10000',
      asset: USDC,
      status: 'settled' as const,
    };
    const header = encodeSuiPayReceipt(receipt);
    expect(decodeSuiPayReceipt(header)).toEqual(receipt);
  });
});

describe('decodeSuiPayProof', () => {
  test('returns null for missing or non-Payment Authorization headers', () => {
    expect(decodeSuiPayProof(null)).toBeNull();
    expect(decodeSuiPayProof(undefined)).toBeNull();
    expect(decodeSuiPayProof('')).toBeNull();
    expect(decodeSuiPayProof('Bearer secret-token')).toBeNull();
    expect(decodeSuiPayProof('Basic dXNlcjpwYXNz')).toBeNull();
  });

  test('decodes a valid Authorization: Payment proof', async () => {
    const offer = await makeOffer();
    const header = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const decoded = decodeSuiPayProof(header);
    expect(decoded).not.toBeNull();
    expect('error' in decoded!).toBe(false);
    if (decoded && !('error' in decoded)) {
      expect(decoded.digest).toBe(DIGEST);
      expect(decoded.payer).toBe(PAYER);
      expect(decoded.challengeId).toBe('sp_test_challenge_1');
      expect(decoded.offer?.payTo).toBe(PAYTO);
    }
  });

  test('rejects malformed Payment headers fail-closed', () => {
    const mk = (obj: unknown) => 'Payment ' + bytesToBase64Url(new TextEncoder().encode(JSON.stringify(obj)));
    expect(decodeSuiPayProof('Payment')).toHaveProperty('error');
    expect(decodeSuiPayProof('Payment   ')).toHaveProperty('error');
    expect(decodeSuiPayProof('Payment not!base64url')).toHaveProperty('error');
    expect(decodeSuiPayProof('Payment ' + bytesToBase64Url(new TextEncoder().encode('not-json')))).toHaveProperty('error');
    expect(decodeSuiPayProof('Payment ' + 'A'.repeat(20_000))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk([]))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk({ challenge: { id: 'c1', realm: 'other', method: 'sui' }, payload: { payer: PAYER, digest: DIGEST } }))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk({ challenge: { id: 'c1', realm: 'suipay', method: 'eth' }, payload: { payer: PAYER, digest: DIGEST } }))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk({ challenge: { id: '', realm: 'suipay', method: 'sui' }, payload: { payer: PAYER, digest: DIGEST } }))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk({ challenge: { id: 'c1', realm: 'suipay', method: 'sui' }, payload: { payer: PAYER, digest: 'bad-digest!' } }))).toHaveProperty('error');
    expect(decodeSuiPayProof(mk({ challenge: { id: 'c1', realm: 'suipay', method: 'sui' }, payload: { payer: 'not-an-address', digest: DIGEST } }))).toHaveProperty('error');
    // Mismatched offer.challengeId vs challenge.id
    const badOffer = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ challengeId: 'other-id' })));
    expect(decodeSuiPayProof(mk({ challenge: { id: 'c1', realm: 'suipay', method: 'sui' }, payload: { payer: PAYER, digest: DIGEST, offer: badOffer } }))).toHaveProperty('error');
  });
});

describe('checkSuiPayPayment', () => {
  const want = { payTo: PAYTO, amount: 10_000n, asset: USDC, resource: RESOURCE, now: NOW };

  test('accepts a valid delegate settlement on the pinned SuiPay package', async () => {
    const offer = await makeOffer();
    const proof = decodeSuiPayProof(encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }))!;
    expect('error' in proof).toBe(false);
    if ('error' in proof) return;
    const res = await checkSuiPayPayment(await makeTx(), proof, want);
    expect(res).toEqual({
      ok: true,
      paid: 10_000n,
      payer: PAYER,
      rail: 'delegate',
      challengeId: 'sp_test_challenge_1',
      asset: USDC,
      network: 'sui:mainnet',
      challengeBound: true,
    });
  });

  test('accepts a valid direct settlement (payment module)', async () => {
    const offer = await makeOffer({ settlementRail: 'direct' });
    const proof = decodeSuiPayProof(encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }))!;
    if ('error' in proof) throw new Error(proof.error);
    const tx = await makeTx({
      events: [{
        packageId: SUIPAY_MAINNET_PACKAGE,
        module: 'payment',
        type: `${SUIPAY_MAINNET_PACKAGE}::payment::DirectPaymentSettled`,
        sender: PAYER,
        json: { recipient: PAYTO, amount: '10000' },
      }],
    });
    const res = await checkSuiPayPayment(tx, proof, want);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.rail).toBe('direct');
  });

  test('rejects wrong recipient, insufficient amount, wrong asset, failed tx, stale/unfinalized tx', async () => {
    const offer = await makeOffer();
    const proof = decodeSuiPayProof(encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }))!;
    if ('error' in proof) throw new Error(proof.error);

    // Wrong recipient in balanceChanges
    expect((await checkSuiPayPayment(await makeTx({ balanceChanges: [{ owner: OTHER, coinType: USDC, amount: 10_000n }] }), proof, want)).ok).toBe(false);
    // Insufficient amount
    expect((await checkSuiPayPayment(await makeTx({ balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 9_999n }] }), proof, want)).ok).toBe(false);
    // Wrong asset (SUI instead of USDC)
    expect((await checkSuiPayPayment(await makeTx({ balanceChanges: [{ owner: PAYTO, coinType: SUI, amount: 10_000n }] }), proof, want)).ok).toBe(false);
    // Failed tx
    expect((await checkSuiPayPayment(await makeTx({ success: false }), proof, want)).ok).toBe(false);
    // Unfinalized tx
    expect((await checkSuiPayPayment(await makeTx({ timestampMs: null }), proof, want)).ok).toBe(false);
    // Stale tx (> 15 min)
    expect((await checkSuiPayPayment(await makeTx({ timestampMs: NOW - 16 * 60_000 }), proof, want)).ok).toBe(false);
    // Future tx (> 60s skew)
    expect((await checkSuiPayPayment(await makeTx({ timestampMs: NOW + 120_000 }), proof, want)).ok).toBe(false);
    // Sender mismatch
    expect((await checkSuiPayPayment(await makeTx({ sender: OTHER }), proof, want)).ok).toBe(false);
    // expectedSender mismatch
    expect((await checkSuiPayPayment(await makeTx(), proof, { ...want, expectedSender: OTHER })).ok).toBe(false);
  });

  test('rejects unpinned package, non-settlement events, and challenge_id_hash mismatch', async () => {
    const offer = await makeOffer();
    const proof = decodeSuiPayProof(encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }))!;
    if ('error' in proof) throw new Error(proof.error);

    // Event from fake package
    const fakePkgTx = await makeTx({
      events: [{
        packageId: FAKE_PKG,
        module: 'spend_account',
        type: `${FAKE_PKG}::spend_account::PaymentSettled`,
        sender: PAYER,
        json: { recipient: PAYTO },
      }],
    });
    expect((await checkSuiPayPayment(fakePkgTx, proof, want)).ok).toBe(false);

    // Non-settlement event (e.g. GrantCreated) from real SuiPay package
    const nonSettleTx = await makeTx({
      events: [{
        packageId: SUIPAY_MAINNET_PACKAGE,
        module: 'spend_account',
        type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::GrantCreated`,
        sender: PAYER,
        json: {},
      }],
    });
    expect((await checkSuiPayPayment(nonSettleTx, proof, want)).ok).toBe(false);

    // challenge_id_hash mismatch
    const wrongChallengeTx = await makeTx({}, 'different_challenge_id');
    expect((await checkSuiPayPayment(wrongChallengeTx, proof, want)).ok).toBe(false);

    // Event recipient mismatch
    const wrongEvRecipient = await makeTx({
      events: [{
        packageId: SUIPAY_MAINNET_PACKAGE,
        module: 'spend_account',
        type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentSettled`,
        sender: PAYER,
        json: { recipient: OTHER },
      }],
    });
    expect((await checkSuiPayPayment(wrongEvRecipient, proof, want)).ok).toBe(false);
  });

  test('rejects offer mismatches (wrong package, wrong recipient, wrong resource, expired offer)', async () => {
    const tx = await makeTx();
    for (const badOffer of [
      await makeOffer({ packageId: FAKE_PKG }),
      await makeOffer({ payTo: OTHER }),
      await makeOffer({ asset: SUI }),
      await makeOffer({ amount: '9999' }),
      await makeOffer({ resource: 'https://passki.test/api/license/brando/other-item' }),
      await makeOffer({ expiresAt: NOW - 60_000 }), // tx was at NOW - 30_000 (after expiry)
    ]) {
      const proof = decodeSuiPayProof(encodeSuiPayProof({ offer: badOffer, payer: PAYER, txDigest: DIGEST }))!;
      if ('error' in proof) throw new Error(proof.error);
      expect((await checkSuiPayPayment(tx, proof, want)).ok).toBe(false);
    }
  });
});

describe('verifySuiPayPayment & fetchSuiPayTxFacts', () => {
  test('enforces replay protection and does not consume digest on failed check', async () => {
    const offer = await makeOffer();
    const auth = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const used = new Set<string>();
    const consumeDigest = async (d: string) => {
      if (used.has(d)) return false;
      used.add(d);
      return true;
    };
    const want = { payTo: PAYTO, amount: 10_000n, asset: USDC, resource: RESOURCE, now: NOW };

    // Failed tx does NOT burn the digest
    const bad = await verifySuiPayPayment(auth, want, { fetchTx: async () => makeTx({ success: false }), consumeDigest });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(402);
    expect(used.size).toBe(0);

    // Valid tx succeeds and consumes the digest
    const ok = await verifySuiPayPayment(auth, want, { fetchTx: async () => makeTx(), consumeDigest });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(decodeSuiPayReceipt(ok.receiptHeader)?.txDigest).toBe(DIGEST);

    // Replay returns 409
    const replay = await verifySuiPayPayment(auth, want, { fetchTx: async () => makeTx(), consumeDigest });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.status).toBe(409);
  });

  test('returns 503 when GraphQL fetch fails and 402 when tx is not found', async () => {
    const offer = await makeOffer();
    const auth = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const want = { payTo: PAYTO, amount: 10_000n, asset: USDC, resource: RESOURCE, now: NOW };
    const consumeDigest = async () => true;

    const missing = await verifySuiPayPayment(auth, want, { fetchTx: async () => null, consumeDigest });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.status).toBe(402);

    const down = await verifySuiPayPayment(auth, want, { fetchTx: async () => { throw new Error('network'); }, consumeDigest });
    expect(down.ok).toBe(false);
    if (!down.ok) expect(down.status).toBe(503);
  });

  test('fetchSuiPayTxFacts parses GraphQL response and fails closed on errors', async () => {
    const mockFetch = (async () => new Response(JSON.stringify({
      data: {
        transaction: {
          digest: DIGEST,
          sender: { address: PAYER },
          effects: {
            status: 'SUCCESS',
            timestamp: new Date(NOW).toISOString(),
            balanceChanges: { nodes: [{ owner: { address: PAYTO }, amount: '10000', coinType: { repr: USDC } }] },
            events: {
              nodes: [{
                sender: { address: PAYER },
                transactionModule: { name: 'spend_account', package: { address: SUIPAY_MAINNET_PACKAGE } },
                contents: { type: { repr: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentSettled` }, json: { recipient: PAYTO } },
              }],
            },
          },
        },
      },
    }), { status: 200 })) as unknown as typeof fetch;

    const facts = await fetchSuiPayTxFacts(DIGEST, mockFetch);
    expect(facts?.success).toBe(true);
    expect(facts?.balanceChanges[0].amount).toBe(10_000n);
    expect(facts?.events[0].module).toBe('spend_account');

    const errFetch = (async () => new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status: 200 })) as unknown as typeof fetch;
    await expect(fetchSuiPayTxFacts(DIGEST, errFetch)).rejects.toThrow('Sui GraphQL: boom');
  });
});

describe('Paywalled endpoint integration: /api/license/:creator/:item', () => {
  function makeLedger() {
    const digests = new Set<string>();
    const receipts: unknown[] = [];
    return async () => ({
      async claim(r: { digest: string }) {
        if (digests.has(r.digest)) return { ok: false };
        digests.add(r.digest);
        receipts.push(r);
        return { ok: true };
      },
      async list() { return { count: receipts.length, totalPaidMist: '0', receipts }; },
    }) as never;
  }

  const env = { PASSKI_LICENSE_LEDGER: {} as never };

  test('unpaid mainnet request returns 402 advertising both PAYMENT-REQUIRED and WWW-Authenticate SuiPay MPP', async () => {
    const res = await handleLicenseRequest(new Request(RESOURCE), 'brando', 'ep-1-notes', env, {
      resolveName: async () => [PAYTO],
      now: () => NOW,
      getLedger: makeLedger(),
    });
    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBeTruthy();
    const www = res.headers.get('www-authenticate');
    expect(isSuiPayMppHeader(www)).toBe(true);
    const offer = decodeSuiPayChallenge(www);
    expect(isSuiPayOffer(offer)).toBe(true);
    expect(offer?.payTo).toBe(PAYTO);
    expect(offer?.asset).toBe(USDC);
    expect(offer?.amount).toBe('10000');
  });

  test('SuiPay-paying agent gets 200 + Payment-Receipt, and replay returns 409', async () => {
    const getLedger = makeLedger();
    // 1. Probe 402 to get live SuiPay offer
    const probe = await handleLicenseRequest(new Request(RESOURCE), 'brando', 'ep-1-notes', env, {
      resolveName: async () => [PAYTO],
      now: () => NOW - 60_000,
      getLedger,
    });
    const offer = decodeSuiPayChallenge(probe.headers.get('www-authenticate'))!;
    expect(offer).not.toBeNull();

    // 2. Retry with Authorization: Payment <proof>
    const auth = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const tx = await makeTx({}, offer.challengeId);
    const paidRes = await handleLicenseRequest(new Request(RESOURCE, { headers: { authorization: auth } }), 'brando', 'ep-1-notes', env, {
      resolveName: async () => [PAYTO],
      fetchSuiPayTx: async () => tx,
      now: () => NOW,
      getLedger,
    });
    expect(paidRes.status).toBe(200);
    const rcpt = decodeSuiPayReceipt(paidRes.headers.get('payment-receipt'));
    expect(rcpt?.txDigest).toBe(DIGEST);
    expect(rcpt?.payer).toBe(PAYER);
    expect(rcpt?.amount).toBe('10000');

    // 3. Replay returns 409
    const replayRes = await handleLicenseRequest(new Request(RESOURCE, { headers: { authorization: auth } }), 'brando', 'ep-1-notes', env, {
      resolveName: async () => [PAYTO],
      fetchSuiPayTx: async () => tx,
      now: () => NOW,
      getLedger,
    });
    expect(replayRes.status).toBe(409);
  });

  test('malformed Authorization: Payment header and testnet SuiPay attempts fail closed with 402', async () => {
    const getLedger = makeLedger();
    const badRes = await handleLicenseRequest(new Request(RESOURCE, { headers: { authorization: 'Payment !!!invalid!!!' } }), 'brando', 'ep-1-notes', env, {
      resolveName: async () => [PAYTO],
      now: () => NOW,
      getLedger,
    });
    expect(badRes.status).toBe(402);

    const offer = await makeOffer();
    const auth = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const testnetRes = await handleLicenseRequest(
      new Request(RESOURCE, { headers: { authorization: auth } }),
      'brando',
      'ep-1-notes',
      { ...env, LICENSE_SUI_NETWORK: 'testnet' },
      { resolveName: async () => [PAYTO], now: () => NOW, getLedger },
    );
    expect(testnetRes.status).toBe(402);
    expect(testnetRes.headers.get('www-authenticate')).toBeNull();
  });
});

describe('Paywalled endpoint integration: checkBondPayment with SuiPay MPP', () => {
  const option = { network: 'sui:mainnet', asset: USDC, amount: '50000', payTo: PAYTO };

  test('accepts SuiPay proof bound by challenge_id_hash === sha256(bondId) once, then rejects replay', async () => {
    const offer = await makeOffer({ challengeId: 'bond-42', amount: '50000' });
    const authorization = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST_2 });
    const tx = await makeTx({
      digest: DIGEST_2,
      balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 50_000n }],
    }, 'bond-42');
    const used = new Set<string>();
    const deps = {
      bondId: 'bond-42',
      heldSince: NOW - 3_600_000,
      now: NOW,
      fetchSuiPayFacts: async () => tx,
      useOnce: async (k: string) => !used.has(k) && !!used.add(k),
    };
    expect(await checkBondPayment(option, { authorization }, deps)).toEqual({ ok: true });
    expect((await checkBondPayment(option, { authorization }, deps)).ok).toBe(false);
  });

  test('rejects unbound SuiPay proof without bondMessage signature, accepts with signature', async () => {
    const wallet = new Ed25519Keypair();
    const payer = wallet.toSuiAddress();
    const offer = await makeOffer({ challengeId: 'unrelated-challenge', amount: '50000' });
    const authorization = encodeSuiPayProof({ offer, payer, txDigest: DIGEST_2 });
    const tx = await makeTx({
      digest: DIGEST_2,
      sender: payer,
      balanceChanges: [{ owner: PAYTO, coinType: USDC, amount: 50_000n }],
      events: [{
        packageId: SUIPAY_MAINNET_PACKAGE,
        module: 'spend_account',
        type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentSettled`,
        sender: payer,
        json: { recipient: PAYTO },
      }],
    });
    const used = new Set<string>();
    const deps = {
      bondId: 'bond-99',
      heldSince: NOW - 3_600_000,
      now: NOW,
      fetchSuiPayFacts: async () => tx,
      useOnce: async (k: string) => !used.has(k) && !!used.add(k),
    };
    // Without signature, rejected
    expect((await checkBondPayment(option, { authorization }, deps)).ok).toBe(false);
    // With bondMessage signature from payer, accepted
    const sig = (await wallet.signPersonalMessage(new TextEncoder().encode(bondMessage('bond-99')))).signature;
    expect(await checkBondPayment(option, { authorization, signature: sig }, deps)).toEqual({ ok: true });
  });
});
