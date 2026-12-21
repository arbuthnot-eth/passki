import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../packages/passki-agent/src/index.js';
import { SUI_USDC_COIN } from '../../packages/passki-agent/src/x402.js';
import { signAgentReceipt, type AgentPaymentReceipt } from '../../packages/passki-agent/src/walrus-receipts.js';
import { signReceiptBatch } from '../../packages/passki-agent/src/receipt-batch.js';
import {
  authorizeAgentCardSpend, mintAgentCard, fetchAgentCard, usdToMicroUsd, type AgentCardClientOptions,
} from '../../packages/passki-agent/src/agent-card.js';
import {
  buildOpenDisputeRequest, configureLossLimits, fetchDispute, fetchLossLimits, listAgentDisputes, openDispute, resolveDispute, unfreezeLossLimits,
  type RecourseClientOptions,
} from '../../packages/passki-agent/src/agent-recourse.js';
import {
  createMemoryAgentCardStore, handleAgentCardAuthorize, handleAgentCardGet, handleAgentCardMint, type AgentCardDeps,
} from './agent-card.js';
import {
  createMemoryRecourseStore, handleDisputeGet, handleDisputeOpen, handleDisputeResolve, handleDisputesByAgent,
  handleRecourseLimitsGet, handleRecourseLimitsPost, refundProblem, sanitizeDisputeId, type DisputeRecord, type RecourseDeps,
} from './agent-recourse.js';
import { createMemoryReceiptBatchStore, handleReceiptBatchAnchorPost } from './receipt-batch-anchor.js';
import type { SuiPayTxFacts } from './suipay-verify.js';
import { handleKyaJwksGet } from './kya-gate.js';

type A = ReturnType<typeof PasskiAgent.generate>;
const named = (name: string): A => PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name, parent: 'passki.eth' });
const owner = named('rec-owner');
const agent = named('rec-bot');
const stranger = named('rec-stranger');
const stealth = PasskiAgent.generate();

const ORIGIN = 'https://search.agent.s.brave.app';
const M1 = '0x' + 'ab'.repeat(32);
const M2 = '0x' + 'cd'.repeat(32);
const REQ_HASH = '11'.repeat(32);
const registry: Record<string, string> = {
  'rec-owner': owner.address.toLowerCase(),
  'rec-bot': agent.address.toLowerCase(),
  'rec-stranger': stranger.address.toLowerCase(),
};
const SUI_USDC = SUI_USDC_COIN['sui:mainnet'];
const REFUND_TX = '6xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
/** On-chain facts of a USDC refund: merchant M1 pays the agent address back. */
const refundFacts = (over: Partial<SuiPayTxFacts> = {}, amount = 5000n, to = agent.address, from = M1): SuiPayTxFacts => ({
  digest: REFUND_TX, sender: from, success: true, timestampMs: Date.parse('2026-12-21T11:30:00.000Z'), events: [],
  balanceChanges: [{ owner: from, coinType: SUI_USDC, amount: -amount }, { owner: to, coinType: SUI_USDC, amount }], ...over,
});
const lookupPq = async (label: string) => (registry[label] ? { claimed: true, pqAddress: registry[label]! } : { claimed: false, pqAddress: null });

interface Ctx { clock: Date; cards: ReturnType<typeof createMemoryAgentCardStore>; cardDeps: AgentCardDeps; deps: RecourseDeps; batches: ReturnType<typeof createMemoryReceiptBatchStore>; chain: Map<string, SuiPayTxFacts> }
function ctx(): Ctx {
  const cards = createMemoryAgentCardStore();
  const store = createMemoryRecourseStore(cards);
  const batches = createMemoryReceiptBatchStore();
  const chain = new Map<string, SuiPayTxFacts>();
  const nonces = new Set<string>();
  const c: Ctx = {
    chain,
    clock: new Date('2026-12-21T12:00:00.000Z'),
    cards,
    cardDeps: { store: cards, lookupPq, now: () => c.clock },
    batches,
    deps: {
      cards, store, lookupPq, now: () => c.clock,
      getAnchoredBatch: (id) => batches.get(id),
      findApprovedSpend: async (id, payee, micro, at) => (await cards.findApprovedSpend(id, payee, micro, at))
        .filter((a) => ![...store.disputes.values()].some((d) => d.authorizationId === a)),
      consumeNonce: async (key) => { if (nonces.has(key)) return false; nonces.add(key); return true; },
      fetchTxFacts: async (digest) => chain.get(digest) ?? null,
    },
  };
  return c;
}

function router(c: Ctx): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const req = new Request(url, init);
    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (p === '/api/agent-cards' && req.method === 'POST') return handleAgentCardMint(req, c.cardDeps);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)\/authorize$/))) return handleAgentCardAuthorize(req, m[1]!, c.cardDeps);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)$/)) && req.method === 'GET') return handleAgentCardGet(req, m[1]!, c.cardDeps);
    if (p === '/api/recourse/disputes' && req.method === 'POST') return handleDisputeOpen(req, c.deps);
    if ((m = p.match(/^\/api\/recourse\/disputes\/([^/]+)\/resolve$/))) return handleDisputeResolve(req, m[1]!, c.deps);
    if ((m = p.match(/^\/api\/recourse\/disputes\/([^/]+)$/))) return handleDisputeGet(req, m[1]!, c.deps);
    if ((m = p.match(/^\/api\/recourse\/agent\/([^/]+)$/))) return handleDisputesByAgent(req, m[1]!, c.deps);
    if ((m = p.match(/^\/api\/recourse\/limits\/([^/]+)$/))) return req.method === 'POST' ? handleRecourseLimitsPost(req, m[1]!, c.deps) : handleRecourseLimitsGet(req, m[1]!, c.deps);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}
const opts = (c: Ctx): AgentCardClientOptions & RecourseClientOptions => ({ api: 'https://passki.test', fetch: router(c), now: () => c.clock });
const advance = (c: Ctx, ms: number) => { c.clock = new Date(c.clock.getTime() + ms); };

async function mint(c: Ctx, over: Record<string, unknown> = {}) {
  const r = await mintAgentCard(owner, {
    ownerPalias: 'rec-owner.passki.eth', agentPalias: 'rec-bot.passki.eth',
    budgetMicroUsd: usdToMicroUsd('100.00'), maxPerTxMicroUsd: usdToMicroUsd('10.00'), stepUpThresholdMicroUsd: usdToMicroUsd('10.00'),
    allowedOrigins: [ORIGIN], expiresInSeconds: 7 * 24 * 3600, ...over,
  } as Parameters<typeof mintAgentCard>[1], opts(c));
  expect(r.status).toBe(201);
  return String(r.body.cardId);
}
const spend = (c: Ctx, cardId: string, amountUsd: string, payee = M1) =>
  authorizeAgentCardSpend(agent, { cardId, agentPalias: 'rec-bot.passki.eth', amountMicroUsd: usdToMicroUsd(amountUsd), payee, origin: ORIGIN, requestHash: REQ_HASH }, opts(c));

async function receipt(signer: A, over: Partial<AgentPaymentReceipt> = {}) {
  const r: AgentPaymentReceipt = {
    version: 1, protocol: 'suipay', palias: 'rec-bot.passki.eth', agentAddress: signer.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: '2026-12-21T11:00:00.000Z', url: 'https://suipay-gateway.sui.io/ai', method: 'POST', challenge: { status: 402 }, paymentReceipt: { success: true },
    txDigest: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', amount: '5000', asset: SUI_USDC_COIN['sui:mainnet'], recipient: M1, ...over,
  };
  return signAgentReceipt(r, signer);
}

describe('recourse: rolling loss-limit circuit breakers', () => {
  test('owner configures limits; non-owner and bad signatures are rejected', async () => {
    const c = ctx();
    const id = await mint(c);
    const bad = await configureLossLimits(stranger, id, { ownerPalias: 'rec-owner.passki.eth', hourlyCapUsd: '1.00' }, opts(c));
    expect(bad.status).toBe(403);
    const notOwner = await configureLossLimits(stranger, id, { ownerPalias: 'rec-stranger.passki.eth', hourlyCapUsd: '1.00' }, opts(c));
    expect(notOwner.status).toBe(403);
    const ok = await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', hourlyCapUsd: '0.10', dailyCapUsd: '1.00', perMerchantCapUsd: '0.50' }, opts(c));
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('active');
    const limits = ok.body.limits as Record<string, { formatted: string }>;
    expect(limits.hourlyCap!.formatted).toBe('$0.10');
    expect(limits.dailyCap!.formatted).toBe('$1.00');
    expect(limits.perMerchantCap!.formatted).toBe('$0.50');
    const none = await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth' }, opts(c));
    expect(none.status).toBe(400);
    expect((await fetchLossLimits('ac-0000000000000000', opts(c))).status).toBe(404);
  });

  test('rolling hourly $ cap trips the breaker: frozen_circuit_breaker with $ window totals, until owner unfreezes', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', hourlyCapUsd: '0.10' }, opts(c));
    expect((await spend(c, id, '0.04')).decision).toBe('approved');
    expect((await spend(c, id, '0.04')).decision).toBe('approved');
    const trip = await spend(c, id, '0.04');
    expect(trip.decision).toBe('denied');
    expect(trip.status).toBe(403);
    expect(trip.body.reason).toBe('frozen_circuit_breaker');
    expect(trip.body.status).toBe('frozen_circuit_breaker');
    const cb = trip.body.circuitBreaker as Record<string, unknown>;
    expect(cb.reason).toBe('hourly_cap_exceeded');
    expect(cb.hourlyTotalUsd).toBe('$0.12');
    expect(cb.hourlyCapUsd).toBe('$0.10');
    expect(cb.attemptedUsd).toBe('$0.04');
    // stays frozen even for a tiny spend
    expect((await spend(c, id, '0.001')).body.status).toBe('frozen_circuit_breaker');
    expect((await fetchAgentCard(id, opts(c))).body.status).toBe('frozen_circuit_breaker');
    const view = await fetchLossLimits(id, opts(c));
    expect(view.body.status).toBe('frozen_circuit_breaker');
    expect((view.body.circuitBreaker as Record<string, unknown>).reason).toBe('hourly_cap_exceeded');
    expect(((view.body.windows as Record<string, { formatted: string }>).rollingHour)!.formatted).toBe('$0.08');
    // a non-owner cannot unfreeze
    expect((await unfreezeLossLimits(agent, id, 'rec-owner.passki.eth', opts(c))).status).toBe(403);
    const un = await unfreezeLossLimits(owner, id, 'rec-owner.passki.eth', opts(c));
    expect(un.status).toBe(200);
    expect(un.body.status).toBe('active');
    expect((await fetchAgentCard(id, opts(c))).body.status).toBe('active');
    // unfreeze resets the rolling windows, so spending resumes
    expect((await spend(c, id, '0.04')).decision).toBe('approved');
  });

  test('hourly window rolls: spend older than 1 hour no longer counts', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', hourlyCapUsd: '0.10' }, opts(c));
    expect((await spend(c, id, '0.08')).decision).toBe('approved');
    advance(c, 61 * 60 * 1000);
    expect((await spend(c, id, '0.08')).decision).toBe('approved');
    expect((await fetchLossLimits(id, opts(c))).body.status).toBe('active');
  });

  test('rolling daily $ cap trips across hours', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', dailyCapUsd: '0.20' }, opts(c));
    expect((await spend(c, id, '0.09')).decision).toBe('approved');
    advance(c, 2 * 60 * 60 * 1000);
    expect((await spend(c, id, '0.09')).decision).toBe('approved');
    advance(c, 2 * 60 * 60 * 1000);
    const trip = await spend(c, id, '0.09');
    expect(trip.body.status).toBe('frozen_circuit_breaker');
    expect((trip.body.circuitBreaker as Record<string, unknown>).reason).toBe('daily_cap_exceeded');
    expect((trip.body.circuitBreaker as Record<string, unknown>).dailyTotalUsd).toBe('$0.27');
  });

  test('per-merchant $ cap trips per payee, other merchants unaffected before the freeze', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', perMerchantCapUsd: '0.05' }, opts(c));
    expect((await spend(c, id, '0.03', M1)).decision).toBe('approved');
    expect((await spend(c, id, '0.03', M2)).decision).toBe('approved');
    const trip = await spend(c, id, '0.03', M1);
    expect(trip.body.status).toBe('frozen_circuit_breaker');
    const cb = trip.body.circuitBreaker as Record<string, unknown>;
    expect(cb.reason).toBe('per_merchant_cap_exceeded');
    expect(cb.merchant).toBe(M1);
    expect(cb.merchantDailyTotalUsd).toBe('$0.06');
  });

  test('velocity spike (count) auto-freezes the card', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', velocityWindowSeconds: 60, velocityMaxCount: 3 }, opts(c));
    for (let i = 0; i < 3; i++) expect((await spend(c, id, '0.001')).decision).toBe('approved');
    const trip = await spend(c, id, '0.001');
    expect(trip.body.status).toBe('frozen_circuit_breaker');
    expect((trip.body.circuitBreaker as Record<string, unknown>).reason).toBe('velocity_spike');
    expect((trip.body.circuitBreaker as Record<string, unknown>).velocityCount).toBe(4);
  });

  test('velocity spike ($ in window) auto-freezes; spends outside the window do not count', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', velocityWindowSeconds: 30, velocityMaxUsd: '0.05' }, opts(c));
    expect((await spend(c, id, '0.03')).decision).toBe('approved');
    advance(c, 31_000);
    expect((await spend(c, id, '0.03')).decision).toBe('approved');
    const trip = await spend(c, id, '0.03');
    expect(trip.body.status).toBe('frozen_circuit_breaker');
    expect((trip.body.circuitBreaker as Record<string, unknown>).reason).toBe('velocity_spike');
  });

  test('owner manual freeze blocks spends until unfreeze', async () => {
    const c = ctx();
    const id = await mint(c);
    const { freezeLossLimits } = await import('../../packages/passki-agent/src/agent-recourse.js');
    const f = await freezeLossLimits(owner, id, 'rec-owner.passki.eth', 'suspected compromise', opts(c));
    expect(f.body.status).toBe('frozen_circuit_breaker');
    expect((await spend(c, id, '0.01')).body.status).toBe('frozen_circuit_breaker');
    await unfreezeLossLimits(owner, id, 'rec-owner.passki.eth', opts(c));
    expect((await spend(c, id, '0.01')).decision).toBe('approved');
  });

  test('cards without limits behave as before', async () => {
    const c = ctx();
    const id = await mint(c);
    for (let i = 0; i < 5; i++) expect((await spend(c, id, '1.00')).decision).toBe('approved');
    const v = await fetchLossLimits(id, opts(c));
    expect(v.body.configured).toBe(false);
    expect(v.body.status).toBe('active');
  });
});

describe('recourse: cryptographic disputes', () => {
  const TX = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

  test('open with ML-DSA-65 receipt evidence, status, list with $ coverage, resolve lifecycle', async () => {
    const c = ctx();
    const id = await mint(c);
    const env = await receipt(agent);
    const opened = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: id, reasonCode: 'merchant_overcharge',
      disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(opened.status).toBe(201);
    const did = String(opened.body.disputeId);
    expect(sanitizeDisputeId(did)).toBe(did);
    expect(opened.body.status).toBe('open');
    expect(opened.body.ownerPalias).toBe('rec-owner.passki.eth');
    expect(opened.body.disputedAmountUsd).toBe(0.005);
    const ev = opened.body.evidence as Record<string, unknown>;
    expect(ev.hash).toBe(env.receiptHash);
    expect(ev.standard).toBe('NIST FIPS 204');
    expect(ev.signerAddress).toBe(agent.address.toLowerCase());

    const st = await fetchDispute(did, opts(c));
    expect(st.status).toBe(200);
    expect((st.body.payout as Record<string, unknown>).state).toBe('pending');

    const list = await listAgentDisputes('rec-bot', opts(c));
    expect(list.body.count).toBe(1);
    expect((list.body.totals as Record<string, unknown>).disputedUsd).toBe(0.005);

    // agent cannot resolve; only the owner / arbiter
    expect((await resolveDispute(agent, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: TX }, opts(c))).status).toBe(403);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-stranger.passki.eth', decision: 'rejected', rejectionReason: 'x' }, opts(c))).status).toBe(403);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded' }, opts(c))).status).toBe(400);

    const review = await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'under_review' }, opts(c));
    expect(review.status).toBe(200);
    expect(review.body.status).toBe('under_review');
    c.chain.set(REFUND_TX, refundFacts());
    const refund = await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: REFUND_TX, note: 'merchant paid back' }, opts(c));
    expect(refund.status).toBe(200);
    expect(refund.body.status).toBe('refunded');
    const payout = refund.body.payout as Record<string, unknown>;
    expect(payout.state).toBe('refund_verified_on_chain');
    expect(payout.refundTxDigest).toBe(REFUND_TX);
    expect(payout.refundedUsd).toBe(0.005);
    expect(((refund.body.totals as Record<string, { formatted: string }>).refunded)!.formatted).toBe('$0.005');
    // idempotent repeat, conflicting terminal change rejected
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: REFUND_TX }, opts(c))).body.idempotent).toBe(true);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'rejected', rejectionReason: 'no' }, opts(c))).status).toBe(409);
  });

  test('rejection records the reason; $ totals separate rejected from refunded', async () => {
    const c = ctx();
    const env = await receipt(agent, { timestamp: '2026-12-21T12:00:00.000Z' });
    const id = await mint(c);
    expect((await spend(c, id, '0.005')).decision).toBe('approved');
    const opened = await openDispute(owner, {
      claimantPalias: 'rec-owner.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: id, reasonCode: 'failed_delivery',
      disputedAmountUsd: '0.002', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(opened.status).toBe(201);
    const rej = await resolveDispute(owner, String(opened.body.disputeId), { ownerPalias: 'rec-owner.passki.eth', decision: 'rejected', rejectionReason: 'delivery confirmed on-chain' }, opts(c));
    expect(rej.body.status).toBe('rejected');
    expect((rej.body.payout as Record<string, unknown>).rejectionReason).toBe('delivery confirmed on-chain');
    const cov = (await listAgentDisputes('rec-bot.passki.eth', opts(c))).body.totals as { rejected: { formatted: string }; counts: Record<string, number> };
    expect(cov.rejected.formatted).toBe('$0.002');
    expect(cov.counts.rejected).toBe(1);
  });

  test('strangers cannot open disputes; a dispute without a card is rejected', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const r = await openDispute(stranger, {
      claimantPalias: 'rec-stranger.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(403);
    // The SDK refuses to build one without a card, so send the signed request by hand.
    const { cardId: _card, ...noCard } = buildOpenDisputeRequest(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: 'ac-0000000000000000', reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    const noOwner = await router(c)('https://passki.test/api/recourse/disputes', { method: 'POST', body: JSON.stringify(noCard) });
    expect(noOwner.status).toBe(400);
  });

  test('tampered receipt evidence is rejected', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const tampered = { ...env, receipt: { ...env.receipt, amount: '9000' } };
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'refund_vault',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: tampered },
    }, opts(c));
    expect(r.status).toBe(401);
    const wrongTx = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'refund_vault',
      disputedAmountUsd: '0.001', txDigest: '8xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(wrongTx.status).toBe(409);
  });

  test('forged receipt claiming another agent palias with an unbound (stealth) key is rejected', async () => {
    const c = ctx();
    // stranger's stealth key signs a receipt that claims rec-bot.passki.eth
    const forged = await receipt(stealth, { palias: 'rec-bot.passki.eth' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: forged },
    }, opts(c));
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('unbound_palias_claim');
    // claiming a different palias is rejected too
    const other = await receipt(stealth, { palias: 'rec-stranger.passki.eth' });
    expect((await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: other },
    }, opts(c))).status).toBe(403);
  });

  test('stealth receipt with empty palias and matching agentAddress is accepted', async () => {
    const c = ctx();
    const env = await receipt(stealth, { palias: '' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'refund_vault',
      disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(201);
    expect((r.body.evidence as Record<string, unknown>).signerAddress).toBe(stealth.address.toLowerCase());
  });

  test('disputed $ amount cannot exceed the receipt $ amount', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'merchant_overcharge',
      disputedAmountUsd: '0.01', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(409);
  });

  test('refund window enforcement: payments older than the window are rejected', async () => {
    const c = ctx();
    const env = await receipt(agent, { timestamp: '2026-12-10T11:00:00.000Z' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'failed_delivery',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe('refund_window_expired');
    const longer = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'failed_delivery',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env }, refundWindowSeconds: 30 * 86_400,
    }, opts(c));
    expect(longer.status).toBe(201);
  });

  test('anchored batch id + tx digest evidence', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const batch = await signReceiptBatch([env], agent, { agentPalias: 'rec-bot.passki.eth' } as never);
    const anchor = await handleReceiptBatchAnchorPost(new Request('https://passki.test/api/receipts/batch', { method: 'POST', body: JSON.stringify(batch), headers: { 'content-type': 'application/json' } }), {
      store: c.batches, lookupPq,
    } as never);
    expect(anchor.status).toBeLessThan(300);
    const batchId = ((await anchor.json()) as { batchId: string }).batchId ?? batch.batchId;
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'refund_vault',
      disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'anchored_batch', batchId },
    }, opts(c));
    expect(r.status).toBe(201);
    expect((r.body.evidence as Record<string, unknown>).kind).toBe('anchored_batch');
    const miss = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId: await mint(c), reasonCode: 'refund_vault',
      disputedAmountUsd: '0.005', txDigest: '9xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', evidence: { kind: 'anchored_batch', batchId },
    }, opts(c));
    expect(miss.status).toBe(409);
  });

  test('invalid dispute ids and unknown disputes', async () => {
    const c = ctx();
    expect((await router(c)('https://passki.test/api/recourse/disputes/..%2Fetc')).status).toBe(400);
    expect((await fetchDispute('rd-0000000000000000', opts(c))).status).toBe(404);
  });
});

describe('recourse: abuse cases', () => {
  const PAID = '2026-12-21T12:00:00.000Z';
  const TX = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  const TX2 = '8xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  const open = async (c: Ctx, who: A, claimant: string, cardId: string, env: unknown, over: Record<string, unknown> = {}) => openDispute(who, {
    claimantPalias: claimant + '.passki.eth', agentPalias: 'rec-bot.passki.eth', cardId, reasonCode: 'failed_delivery',
    disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'receipt', receipt: env }, ...over,
  } as Parameters<typeof openDispute>[1], opts(c));
  const mintAs = async (c: Ctx, who: A, name: string) => {
    const r = await mintAgentCard(who, {
      ownerPalias: name + '.passki.eth', agentPalias: 'rec-bot.passki.eth', budgetMicroUsd: usdToMicroUsd('100.00'), maxPerTxMicroUsd: usdToMicroUsd('10.00'),
      stepUpThresholdMicroUsd: usdToMicroUsd('10.00'), allowedOrigins: [ORIGIN], expiresInSeconds: 3600,
    } as Parameters<typeof mintAgentCard>[1], opts(c));
    expect(r.status).toBe(201);
    return String(r.body.cardId);
  };

  test('an outsider cannot dispute another agent by minting a card that names it', async () => {
    const c = ctx();
    const fake = await mintAs(c, stranger, 'rec-stranger');
    // own stealth receipt, then a genuine (public) receipt of the victim
    expect((await open(c, stranger, 'rec-stranger', fake, await receipt(stranger, { palias: '' }))).status).toBe(403);
    const real = await open(c, stranger, 'rec-stranger', fake, await receipt(agent));
    expect(real.status).toBe(403);
    expect(real.body.reason).toBe('payment_not_on_card');
    expect((await listAgentDisputes('rec-bot', opts(c))).body.count).toBe(0);
  });

  test('an owner dispute needs an agent-signed spend to the same payee for at least the receipt amount', async () => {
    const c = ctx();
    const id = await mint(c);
    const env = await receipt(agent, { timestamp: PAID });
    await spend(c, id, '0.005', M2);
    await spend(c, id, '0.004', M1);
    expect((await open(c, owner, 'rec-owner', id, env)).status).toBe(403);
    await spend(c, id, '0.005', M1);
    expect((await open(c, owner, 'rec-owner', id, env)).status).toBe(201);
  });

  test('one approved spend backs one owner dispute, and only for a payment made around it', async () => {
    const c = ctx();
    const id = await mint(c);
    await spend(c, id, '0.005');
    const old = await open(c, owner, 'rec-owner', id, await receipt(agent, { timestamp: '2026-12-21T11:00:00.000Z' }));
    expect(old.body.reason).toBe('payment_not_on_card');
    expect((await open(c, owner, 'rec-owner', id, await receipt(agent, { timestamp: PAID }))).status).toBe(201);
    const second = await open(c, owner, 'rec-owner', id, await receipt(agent, { timestamp: PAID, txDigest: TX2 }), { txDigest: TX2 });
    expect(second.status).toBe(403);
    await spend(c, id, '0.005');
    expect((await open(c, owner, 'rec-owner', id, await receipt(agent, { timestamp: PAID, txDigest: TX2 }), { txDigest: TX2 })).status).toBe(201);
  });

  test('respelling a merchant does not get around the per-merchant cap', async () => {
    for (const names of [['shop.example', 'SHOP.example', 'shop.example.'], ['0x' + '0a'.repeat(32), '0x' + '0A'.repeat(32), '0x' + ('0a'.repeat(32)).slice(1)]]) {
      const c = ctx();
      const id = await mint(c);
      await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', perMerchantCapUsd: '5.00' }, opts(c));
      expect((await spend(c, id, '2.00', names[0])).status).toBe(200);
      expect((await spend(c, id, '2.00', names[1])).status).toBe(200);
      const third = await spend(c, id, '2.00', names[2]);
      expect(third.status).toBe(403);
      expect(third.body.reason).toBe('frozen_circuit_breaker');
    }
  });

  test('a refund transaction with a second USDC payer is not proof', () => {
    const d = { disputedMicroUsd: 5000, txDigest: TX, merchant: M1, paymentAt: PAID } as DisputeRecord;
    const facts = refundFacts({ timestampMs: Date.parse(PAID) + 1000, balanceChanges: [
      { owner: M1, coinType: SUI_USDC, amount: -5000n }, { owner: '0x' + 'c1'.repeat(32), coinType: SUI_USDC, amount: 5000n },
      { owner: M2, coinType: SUI_USDC, amount: -5000n }, { owner: agent.address, coinType: SUI_USDC, amount: 5000n },
    ] });
    expect(refundProblem(d, REFUND_TX, facts, [agent.address])).toContain('more than one USDC payer');
    expect(refundProblem(d, REFUND_TX, refundFacts({ timestampMs: Date.parse(PAID) + 1000 }), [agent.address])).toBeNull();
  });

  test('one dispute per payment', async () => {
    const c = ctx();
    const id = await mint(c);
    const env = await receipt(agent);
    expect((await open(c, agent, 'rec-bot', id, env)).status).toBe(201);
    const again = await open(c, agent, 'rec-bot', id, env);
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('payment_already_disputed');
  });

  test('payments whose $ amount cannot be checked are refused', async () => {
    const c = ctx();
    const id = await mint(c);
    const sui = await open(c, agent, 'rec-bot', id, await receipt(agent, { asset: '0x2::sui::SUI' }), { disputedAmountUsd: '1000' });
    expect(sui.status).toBe(400);
    const evm = await open(c, agent, 'rec-bot', id, await receipt(agent, { recipient: '0x' + 'ab'.repeat(20) }));
    expect(evm.status).toBe(400);
  });

  test('captured owner-signed requests cannot be replayed', async () => {
    const c = ctx();
    const id = await mint(c);
    await configureLossLimits(owner, id, { ownerPalias: 'rec-owner.passki.eth', hourlyCapUsd: '0.10' }, opts(c));
    await spend(c, id, '0.08'); await spend(c, id, '0.08');
    const base = router(c);
    let captured: { u: string; init: RequestInit } | undefined;
    const spy = (async (u: string, init: RequestInit) => { captured = { u, init }; return base(u, init); }) as unknown as typeof fetch;
    expect((await unfreezeLossLimits(owner, id, 'rec-owner.passki.eth', { ...opts(c), fetch: spy })).status).toBe(200);
    await spend(c, id, '0.08'); await spend(c, id, '0.08');
    const replay = await base(captured!.u, captured!.init);
    expect(replay.status).toBe(409);
    expect(((await replay.json()) as { reason: string }).reason).toBe('nonce_replayed');
    expect((await fetchLossLimits(id, opts(c))).body.status).toBe('frozen_circuit_breaker');
  });

  test('signed requests are refused when the nonce store is missing', async () => {
    const c = ctx();
    const id = await mint(c);
    delete c.deps.consumeNonce;
    expect((await unfreezeLossLimits(owner, id, 'rec-owner.passki.eth', opts(c))).status).toBe(503);
  });

  test('"refunded" needs a real USDC transfer from the merchant back to the agent or owner', async () => {
    const c = ctx();
    const id = await mint(c);
    const did = String((await open(c, agent, 'rec-bot', id, await receipt(agent))).body.disputeId);
    const refund = (tx = REFUND_TX) => resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: tx }, opts(c));
    expect((await refund()).status).toBe(409); // not on chain
    const bad: Array<[string, SuiPayTxFacts]> = [
      ['failed tx', refundFacts({ success: false })],
      ['before the payment', refundFacts({ timestampMs: Date.parse('2026-12-21T10:00:00.000Z') })],
      ['not finalized', refundFacts({ timestampMs: null })],
      ['too little', refundFacts({}, 4999n)],
      ['wrong recipient', refundFacts({}, 5000n, stranger.address)],
      ['not from the merchant', refundFacts({}, 5000n, agent.address, M2)],
      ['wrong coin', refundFacts({ balanceChanges: [{ owner: M1, coinType: '0x2::sui::SUI', amount: -5000n }, { owner: agent.address, coinType: '0x2::sui::SUI', amount: 5000n }] })],
      ['digest mismatch', refundFacts({ digest: TX2 })],
    ];
    for (const [why, facts] of bad) { c.chain.set(REFUND_TX, facts); const r = await refund(); expect([why, r.status]).toEqual([why, 409]); }
    c.chain.set(TX, refundFacts({ digest: TX }));
    expect((await refund(TX)).status).toBe(409); // the payment itself is not its refund
    expect((await fetchDispute(did, opts(c))).body.status).toBe('open');
    c.chain.set(REFUND_TX, refundFacts({}, 5000n, owner.address));
    expect((await refund()).body.status).toBe('refunded');
  });

  test('a chain lookup failure is a 503, not a refund', async () => {
    const c = ctx();
    const did = String((await open(c, agent, 'rec-bot', await mint(c), await receipt(agent))).body.disputeId);
    c.deps.fetchTxFacts = async () => { throw new Error('down'); };
    const r = await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: REFUND_TX }, opts(c));
    expect(r.status).toBe(503);
  });

  test('one refund transaction settles only one dispute', async () => {
    const c = ctx();
    const id = await mint(c);
    const a = String((await open(c, agent, 'rec-bot', id, await receipt(agent))).body.disputeId);
    const b = String((await open(c, agent, 'rec-bot', id, await receipt(agent, { txDigest: TX2 }), { txDigest: TX2 })).body.disputeId);
    c.chain.set(REFUND_TX, refundFacts());
    const res = (d: string) => resolveDispute(owner, d, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: REFUND_TX }, opts(c));
    expect((await res(a)).status).toBe(200);
    expect((await res(b)).status).toBe(409);
  });
});

describe('NIST FIPS 204 algorithm metadata', () => {
  test('GET /api/kya/jwks/:name advertises NIST FIPS 204 ML-DSA-65 at NIST Level 3', async () => {
    const res = await handleKyaJwksGet('rec-bot', async () => ({ claimed: true, pqAddress: agent.address.toLowerCase() }));
    const j = (await res.json()) as { algorithmStandard: Record<string, string>; keys: Array<Record<string, string>> };
    expect(j.algorithmStandard).toMatchObject({ standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' });
    expect(j.keys[0]).toMatchObject({ standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' });
  });
});
