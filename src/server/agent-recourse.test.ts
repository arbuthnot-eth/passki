import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../packages/passki-agent/src/index.js';
import { SUI_USDC_COIN } from '../../packages/passki-agent/src/x402.js';
import { signAgentReceipt, type AgentPaymentReceipt } from '../../packages/passki-agent/src/walrus-receipts.js';
import { signReceiptBatch } from '../../packages/passki-agent/src/receipt-batch.js';
import {
  authorizeAgentCardSpend, mintAgentCard, fetchAgentCard, usdToMicroUsd, type AgentCardClientOptions,
} from '../../packages/passki-agent/src/agent-card.js';
import {
  configureLossLimits, fetchDispute, fetchLossLimits, listAgentDisputes, openDispute, resolveDispute, unfreezeLossLimits,
  type RecourseClientOptions,
} from '../../packages/passki-agent/src/agent-recourse.js';
import {
  createMemoryAgentCardStore, handleAgentCardAuthorize, handleAgentCardGet, handleAgentCardMint, type AgentCardDeps,
} from './agent-card.js';
import {
  createMemoryRecourseStore, handleDisputeGet, handleDisputeOpen, handleDisputeResolve, handleDisputesByAgent,
  handleRecourseLimitsGet, handleRecourseLimitsPost, sanitizeDisputeId, type RecourseDeps,
} from './agent-recourse.js';
import { createMemoryReceiptBatchStore, handleReceiptBatchAnchorPost } from './receipt-batch-anchor.js';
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
const lookupPq = async (label: string) => (registry[label] ? { claimed: true, pqAddress: registry[label]! } : { claimed: false, pqAddress: null });

interface Ctx { clock: Date; cards: ReturnType<typeof createMemoryAgentCardStore>; cardDeps: AgentCardDeps; deps: RecourseDeps; batches: ReturnType<typeof createMemoryReceiptBatchStore> }
function ctx(): Ctx {
  const cards = createMemoryAgentCardStore();
  const batches = createMemoryReceiptBatchStore();
  const c: Ctx = {
    clock: new Date('2026-12-21T12:00:00.000Z'),
    cards,
    cardDeps: { store: cards, lookupPq, now: () => c.clock },
    batches,
    deps: {
      cards, store: createMemoryRecourseStore(cards), lookupPq, now: () => c.clock,
      getAnchoredBatch: (id) => batches.get(id),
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
    expect((list.body.coverage as Record<string, unknown>).disputedUsd).toBe(0.005);

    // agent cannot resolve; only the owner / arbiter
    expect((await resolveDispute(agent, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: TX }, opts(c))).status).toBe(403);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-stranger.passki.eth', decision: 'rejected', rejectionReason: 'x' }, opts(c))).status).toBe(403);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded' }, opts(c))).status).toBe(400);

    const review = await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'under_review' }, opts(c));
    expect(review.status).toBe(200);
    expect(review.body.status).toBe('under_review');
    const refund = await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: TX, note: 'refund_vault settled' }, opts(c));
    expect(refund.status).toBe(200);
    expect(refund.body.status).toBe('refunded');
    const payout = refund.body.payout as Record<string, unknown>;
    expect(payout.state).toBe('refund_paid');
    expect(payout.refundTxDigest).toBe(TX);
    expect(payout.refundedUsd).toBe(0.005);
    expect(((refund.body.coverage as Record<string, { formatted: string }>).lossCovered)!.formatted).toBe('$0.005');
    // idempotent repeat, conflicting terminal change rejected
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'refunded', refundTxDigest: TX }, opts(c))).body.idempotent).toBe(true);
    expect((await resolveDispute(owner, did, { ownerPalias: 'rec-owner.passki.eth', decision: 'rejected', rejectionReason: 'no' }, opts(c))).status).toBe(409);
  });

  test('rejection records the reason; $ coverage accounting separates rejected from covered', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const opened = await openDispute(owner, {
      claimantPalias: 'rec-owner.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'failed_delivery',
      disputedAmountUsd: '0.002', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(opened.status).toBe(201);
    const rej = await resolveDispute(owner, String(opened.body.disputeId), { ownerPalias: 'rec-owner.passki.eth', decision: 'rejected', rejectionReason: 'delivery confirmed on-chain' }, opts(c));
    expect(rej.body.status).toBe('rejected');
    expect((rej.body.payout as Record<string, unknown>).rejectionReason).toBe('delivery confirmed on-chain');
    const cov = (await listAgentDisputes('rec-bot.passki.eth', opts(c))).body.coverage as { rejected: { formatted: string }; counts: Record<string, number> };
    expect(cov.rejected.formatted).toBe('$0.002');
    expect(cov.counts.rejected).toBe(1);
  });

  test('strangers cannot open disputes; missing owner without card is rejected', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const r = await openDispute(stranger, {
      claimantPalias: 'rec-stranger.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(403);
    const noOwner = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(noOwner.status).toBe(400);
  });

  test('tampered receipt evidence is rejected', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const tampered = { ...env, receipt: { ...env.receipt, amount: '9000' } };
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'refund_vault',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: tampered },
    }, opts(c));
    expect(r.status).toBe(401);
    const wrongTx = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'refund_vault',
      disputedAmountUsd: '0.001', txDigest: '8xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(wrongTx.status).toBe(409);
  });

  test('forged receipt claiming another agent palias with an unbound (stealth) key is rejected', async () => {
    const c = ctx();
    // stranger's stealth key signs a receipt that claims rec-bot.passki.eth
    const forged = await receipt(stealth, { palias: 'rec-bot.passki.eth' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: forged },
    }, opts(c));
    expect(r.status).toBe(403);
    expect(r.body.reason).toBe('unbound_palias_claim');
    // claiming a different palias is rejected too
    const other = await receipt(stealth, { palias: 'rec-stranger.passki.eth' });
    expect((await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'unauthorized_spend',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: other },
    }, opts(c))).status).toBe(403);
  });

  test('stealth receipt with empty palias and matching agentAddress is accepted', async () => {
    const c = ctx();
    const env = await receipt(stealth, { palias: '' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'refund_vault',
      disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(201);
    expect((r.body.evidence as Record<string, unknown>).signerAddress).toBe(stealth.address.toLowerCase());
  });

  test('disputed $ amount cannot exceed the receipt $ amount', async () => {
    const c = ctx();
    const env = await receipt(agent);
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'merchant_overcharge',
      disputedAmountUsd: '0.01', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(409);
  });

  test('refund window enforcement: payments older than the window are rejected', async () => {
    const c = ctx();
    const env = await receipt(agent, { timestamp: '2026-12-10T11:00:00.000Z' });
    const r = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'failed_delivery',
      disputedAmountUsd: '0.001', txDigest: TX, evidence: { kind: 'receipt', receipt: env },
    }, opts(c));
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe('refund_window_expired');
    const longer = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'failed_delivery',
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
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'refund_vault',
      disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'anchored_batch', batchId },
    }, opts(c));
    expect(r.status).toBe(201);
    expect((r.body.evidence as Record<string, unknown>).kind).toBe('anchored_batch');
    const miss = await openDispute(agent, {
      claimantPalias: 'rec-bot.passki.eth', agentPalias: 'rec-bot.passki.eth', ownerPalias: 'rec-owner.passki.eth', reasonCode: 'refund_vault',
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

describe('NIST FIPS 204 compliance metadata', () => {
  test('GET /api/kya/jwks/:name advertises NIST FIPS 204 ML-DSA-65 at NIST Level 3', async () => {
    const res = await handleKyaJwksGet('rec-bot', async () => ({ claimed: true, pqAddress: agent.address.toLowerCase() }));
    const j = (await res.json()) as { compliance: Record<string, string>; keys: Array<Record<string, string>> };
    expect(j.compliance).toMatchObject({ standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' });
    expect(j.keys[0]).toMatchObject({ standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' });
  });
});
