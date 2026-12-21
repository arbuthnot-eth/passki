import { describe, expect, test } from 'bun:test';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, type SuiPayOffer } from '../../suipay.js';
import { encodeSuiPayProof } from '../../suipay.js';
import { payableRail } from '../../../packages/passki-agent/src/suipay.js';
import { buildPasskiSuiPayChallenge, checkSuiPayPayment, fetchSuiPayTxFacts, verifySuiPayPayment } from '../suipay-verify.js';

// A real payment::settle on Sui mainnet, 2026-12-21, as Sui GraphQL returns it. Passki refused it at the time.
const DIGEST = '4DFTzvG1wQB1scwznhPH9TB3iVurZ3NPUi7wv8TqFDJv', CHALLENGE = 'sp_663e83327d104a96b8e31a6d840e7d07';
const PAYER = '0x8559d10ba082f5c8be0f146c1436aba5f39cd8c90b1a923ffd617e60eb8298fd', PAY_TO = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const P = SUIPAY_MAINNET_PACKAGE, USDC = SUIPAY_USDC['sui:mainnet'], AT = '2026-12-21T17:08:49.775Z';
const event = (type: string, json: unknown) => ({ sender: { address: PAYER }, transactionModule: { name: 'payment', package: { address: P } }, contents: { type: { repr: P + '::' + type }, json } });
const made = { challenge_id: 'c3BfNjYzZTgzMzI3ZDEwNGE5NmI4ZTMxYTZkODQwZTdkMDc=', payer: PAYER, recipient: PAY_TO, amount: '5000', coin_type: USDC.slice(2) };
const facts = async (json: Record<string, unknown> = made, type = 'payment::PaymentMade') => (await fetchSuiPayTxFacts(DIGEST, (async () => Response.json({ data: { transaction: {
  digest: DIGEST, sender: { address: PAYER }, effects: { status: 'SUCCESS', timestamp: AT,
    balanceChanges: { nodes: [{ amount: '5000', coinType: { repr: USDC }, owner: { address: PAY_TO } }, { amount: '-5000', coinType: { repr: USDC }, owner: { address: PAYER } }] },
    events: { nodes: [event('offer_exclusion::OfferConsumed', { key: 'PIMHQRZDvAfR5x8yDHccFsDml4IDmyClPKStKafdxxo=', recipient: PAY_TO }), event('offer_exclusion::RegistryDepth', { recipient: PAY_TO, shard: 12, count: '1' }), event(type, json)] } },
} } })) as unknown as typeof fetch))!;
const check = async (tx: Awaited<ReturnType<typeof facts>>, challengeId = CHALLENGE) => checkSuiPayPayment(tx, { digest: DIGEST, payer: PAYER, challengeId, offer: null, intent: 'charge' }, { payTo: PAY_TO, amount: 5000n, now: Date.parse(AT) + 5000 });

describe('SuiPay paid directly from the agent\'s own coins', () => {
  test('the server accepts a real direct payment, tied to its own challenge', async () => {
    expect(await check(await facts())).toMatchObject({ ok: true, rail: 'direct', paid: 5000n, payer: PAYER, challengeBound: true });
    expect(await check(await facts({ ...made, challenge_id: CHALLENGE }))).toMatchObject({ ok: true, challengeBound: true });
  });

  test('it still refuses another challenge, another recipient, and a transaction with no settlement', async () => {
    expect(await check(await facts(), 'sp_other')).toMatchObject({ ok: false, error: expect.stringContaining('challenge') });
    expect(await check(await facts({ ...made, amount: '1' }))).toMatchObject({ ok: false, error: expect.stringContaining('price') });
    expect(await check(await facts({ ...made, recipient: PAYER }))).toMatchObject({ ok: false, error: expect.stringContaining('recipient') });
    expect(await check(await facts(made, 'offer_exclusion::OfferConsumed'))).toMatchObject({ ok: false, error: expect.stringContaining('did not settle') });
  });

  test('only whoever received the offer can use the payment, once, and only for that page', async () => {
    const resource = 'https://passki.xyz/api/a', now = Date.parse(AT) + 5000;
    const issue = (r = resource, amount = 5000) => buildPasskiSuiPayChallenge({ resource: r, description: 'x', amount, payTo: PAY_TO, now: Date.parse(AT) - 5000 });
    const { offer } = await issue();
    expect(offer.acceptedRails).toEqual(['delegate', 'direct']);
    const tx = await facts({ ...made, challenge_id: btoa(offer.challengeId) });
    const used = new Set<string>();
    const redeem = (o: SuiPayOffer | null, r = resource, amount = 5000n) => {
      let header = encodeSuiPayProof({ offer: o ?? offer, payer: PAYER, txDigest: DIGEST });
      if (!o) { const b = JSON.parse(Buffer.from(header.slice(8), 'base64url').toString()); delete b.payload.offer; header = 'Payment ' + Buffer.from(JSON.stringify(b)).toString('base64url'); }
      return verifySuiPayPayment(header, { payTo: PAY_TO, amount, resource: r, now }, { fetchTx: async () => tx, consumeDigest: async (d) => !used.has(d) && !!used.add(d) });
    };
    // A stranger can read everything on chain: the digest, the payer and the challenge ID. Not the offer's secret.
    const stranger = { ...(await issue()).offer, challengeId: offer.challengeId };
    for (const o of [null, stranger, { ...offer, digest: '' }, { ...offer, digest: undefined as never }]) expect(await redeem(o)).toMatchObject({ ok: false, status: 402, error: expect.stringContaining('offer Passki made') });
    // The payer can't use it for another page, or for the same page at another price.
    expect((await redeem({ ...offer, resource: 'https://passki.xyz/api/b' }, 'https://passki.xyz/api/b')).ok).toBe(false);
    expect((await redeem(offer, resource, 4000n)).ok).toBe(false);
    expect(await redeem(offer)).toMatchObject({ ok: true, rail: 'direct' });
    expect(await redeem(offer)).toMatchObject({ ok: false, status: 409 });
    expect((await buildPasskiSuiPayChallenge({ resource, description: 'x', amount: 5000, payTo: PAY_TO, challengeId: 'mine' })).offer.acceptedRails).toEqual(['delegate']);
  });

  test('the agent uses its own coins when it has no grant and the merchant accepts that', () => {
    const both = { settlementRail: 'delegate', acceptedRails: ['delegate', 'direct'] } as SuiPayOffer, grantOnly = { settlementRail: 'delegate' } as SuiPayOffer;
    expect(payableRail(both, { allowDirect: true })).toBe('direct');
    expect(payableRail(both, { allowDirect: true, grantId: '0x1' })).toBe('delegate');
    expect(payableRail({ settlementRail: 'direct', acceptedRails: ['direct', 'delegate'] } as SuiPayOffer, { allowDirect: true, grantId: '0x1' })).toBe('direct');
    expect(payableRail(both, {})).toBeNull();
    expect(payableRail(grantOnly, { allowDirect: true })).toBeNull();
    expect(payableRail({} as SuiPayOffer, { allowDirect: true })).toBe('direct');
  });
});
