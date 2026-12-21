import { describe, expect, test } from 'bun:test';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, type SuiPayOffer } from '../../suipay.js';
import { payableRail } from '../../../packages/passki-agent/src/suipay.js';
import { checkSuiPayPayment, fetchSuiPayTxFacts } from '../suipay-verify.js';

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
    expect(await check(await facts({ ...made, recipient: PAYER }))).toMatchObject({ ok: false, error: expect.stringContaining('recipient') });
    expect(await check(await facts(made, 'offer_exclusion::OfferConsumed'))).toMatchObject({ ok: false, error: expect.stringContaining('did not settle') });
  });

  test('the agent uses its own coins when it has no grant and the merchant accepts that', () => {
    const both = { settlementRail: 'delegate', acceptedRails: ['delegate', 'direct'] } as SuiPayOffer, grantOnly = { settlementRail: 'delegate' } as SuiPayOffer;
    expect(payableRail(both, { allowDirect: true })).toBe('direct');
    expect(payableRail(both, { allowDirect: true, grantId: '0x1' })).toBe('delegate');
    expect(payableRail(both, {})).toBeNull();
    expect(payableRail(grantOnly, { allowDirect: true })).toBeNull();
    expect(payableRail({} as SuiPayOffer, { allowDirect: true })).toBe('direct');
  });
});
