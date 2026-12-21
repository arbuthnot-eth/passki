// Runs the Durable Object's real recourse SQL against SQLite; the handler tests use the in-memory store.
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { merchantTotals, windowTotals, type DisputeRecord, type LossEvent } from '../../agent-recourse.js';
import type { AgentCardRecord } from '../../agent-card.js';

mock.module('cloudflare:workers', () => ({
  DurableObject: class { constructor(public ctx: unknown, public env: unknown) {} },
  WorkerEntrypoint: class {},
  env: {},
}));
const { PasskiX402Hub } = await import('../passki-x402-hub.js');

const M1 = '0x' + 'ab'.repeat(32);
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const CARD = 'ac-0123456789abcdef';
type Hub = InstanceType<typeof PasskiX402Hub>;
let hub: Hub;

beforeEach(async () => {
  const db = new Database(':memory:');
  const sql = { exec: (q: string, ...p: unknown[]) => { const rows = db.query(q).all(...(p as never[])); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } };
  const ctx = { storage: { sql, transactionSync: <T,>(f: () => T) => f() }, blockConcurrencyWhile: (f: () => unknown) => f(), waitUntil() {} };
  // Another test file may have loaded the class with an empty DurableObject base, so set ctx and env directly.
  hub = Object.assign(new PasskiX402Hub(ctx as never, {} as never), { ctx, env: {} }) as Hub;
  const card = {
    cardId: CARD, ownerLabel: 'own', agentLabel: 'bot', budgetMicroUsd: 100_000_000, maxPerTxMicroUsd: 10_000_000, stepUpThresholdMicroUsd: 1_000_000,
    allowedOrigins: ['https://m.example'], spentMicroUsd: 0, heldMicroUsd: 0, createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + 86_400_000).toISOString(), revokedAt: null, mintJson: '{}',
  } satisfies AgentCardRecord;
  expect((await hub.agentCardInsert(card)).inserted).toBe(true);
});
let n = 0;
const spend = (micro: number, payee = M1, nowMs = NOW) => hub.agentCardAuthorize({
  cardId: CARD, agentLabel: 'bot', nonce: 'nonce-' + n, requestDigest: 'r' + n, amountMicroUsd: micro, payee, origin: 'https://m.example',
  requestHash: 'h', nowMs, authorizationId: 'au-' + n, stepUpId: 'su-' + n++,
});
const dispute = (id: string, tx: string, agentLabel = 'bot') => ({
  disputeId: id, agentLabel, claimantLabel: 'bot', ownerLabel: 'own', cardId: CARD, authorizationId: null, reasonCode: 'failed_delivery', disputedMicroUsd: 5000, txDigest: tx,
  merchant: M1, evidenceKind: 'receipt', evidenceHash: 'e', evidenceRef: 'e', evidenceSignerAddress: '0x2', paymentAt: new Date(NOW).toISOString(),
  refundWindowEndsAt: new Date(NOW).toISOString(), status: 'open', refundTxDigest: null, rejectionReason: null, resolutionNote: null,
  createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), resolvedAt: null,
}) as DisputeRecord;

describe('PasskiX402Hub recourse storage', () => {
  test('findApprovedSpend: payee, amount, time, step-up approval, single use', async () => {
    const find = (micro: number, payee = M1, at = NOW, card = CARD) => hub.recourseFindApprovedSpend(card, payee, micro, at);
    expect((await spend(5000)).ok).toBe(true);
    const [id] = await find(5000, M1.toUpperCase().replace('0X', '0x'));
    expect(id).toStartWith('au-');
    expect(await find(5001)).toEqual([]);
    expect(await find(1, '0x' + 'cd'.repeat(32))).toEqual([]);
    expect(await find(1, M1, NOW, 'ac-ffffffffffffffff')).toEqual([]);
    expect(await find(5000, M1, NOW - 6 * 60_000)).toEqual([]);
    expect(await find(5000, M1, NOW + 3_600_001)).toEqual([]);
    expect(await hub.recourseDisputeInsert({ ...dispute('rd-9', 'tx9'), authorizationId: id! })).toEqual({ inserted: true });
    expect((await hub.recourseDisputeGet('rd-9'))!.authorizationId).toBe(id!);
    expect(await find(5000)).toEqual([]);
    expect(await hub.recourseDisputeInsert({ ...dispute('rd-8', 'tx8'), authorizationId: id! })).toEqual({ inserted: false, reason: 'spend_already_disputed' });
    const pending = await spend(2_000_000);
    expect(pending.ok && pending.value.authorization.status).toBe('step_up_pending');
    expect(await find(2_000_000)).toEqual([]);
    // An unfreeze while the step-up waits must not hide the spend from the windows once it is approved.
    await hub.recoursePolicySetFrozen(CARD, false, null, NOW);
    expect((await hub.recoursePolicyGet(CARD, NOW)).totals.dailyMicroUsd).toBe(0);
    const stepUpId = pending.ok ? pending.value.stepUp!.stepUpId : '';
    expect((await hub.agentCardStepUpDecide({ stepUpId, decision: 'approve', amountMicroUsd: 2_000_000, payee: M1, origin: 'https://m.example', requestHash: 'h', cardId: CARD, nowMs: NOW })).ok).toBe(true);
    expect(await find(2_000_000)).toHaveLength(1);
    expect((await hub.recoursePolicyGet(CARD, NOW)).totals.dailyMicroUsd).toBe(2_000_000);
  });

  test('SQL totals match the shared window math', async () => {
    await hub.recoursePolicyConfigure(CARD, { velocityWindowSeconds: 600, velocityMaxCount: 100 }, NOW);
    const at = [NOW - 86_400_000, NOW - 86_399_999, NOW - 3_600_000, NOW - 3_599_999, NOW - 600_000, NOW - 1, NOW];
    const events: LossEvent[] = [];
    for (const [i, t] of at.entries()) {
      const payee = i % 2 ? 'Shop.example' : 'shop.example.';
      expect((await spend(1000 * (i + 1), payee, t)).ok).toBe(true);
      events.push({ authorizationId: String(i), cardId: CARD, merchant: payee, amountMicroUsd: 1000 * (i + 1), counted: true, createdAtMs: t });
    }
    const got = await hub.recoursePolicyGet(CARD, NOW);
    expect(got.totals).toEqual(windowTotals(got.policy!, events, NOW, null));
    expect(got.merchants).toEqual(merchantTotals(got.policy!, events, NOW));
    expect(got.merchants).toHaveLength(1);
  });

  test('one dispute per payment and one dispute per refund transaction', async () => {
    expect(await hub.recourseDisputeInsert(dispute('rd-1', 'tx1'))).toEqual({ inserted: true });
    expect(await hub.recourseDisputeInsert(dispute('rd-1', 'tx9'))).toEqual({ inserted: false, reason: 'dispute_id_exists' });
    expect(await hub.recourseDisputeInsert(dispute('rd-2', 'tx1'))).toEqual({ inserted: false, reason: 'payment_already_disputed' });
    expect(await hub.recourseDisputeInsert(dispute('rd-3', 'tx2'))).toEqual({ inserted: true });
    const refund = (id: string) => hub.recourseDisputeResolve(id, { status: 'refunded', refundTxDigest: 'rtx', rejectionReason: null, note: null, nowMs: NOW });
    expect((await refund('rd-1')).ok).toBe(true);
    expect(await refund('rd-1')).toMatchObject({ ok: true, value: { idempotent: true } });
    expect(await refund('rd-3')).toMatchObject({ ok: false, status: 409, reason: 'refund_tx_already_used' });
    expect((await hub.recourseDisputeGet('rd-3'))!.status).toBe('open');
  });

  test('loss-limit freeze and unfreeze persist, and nonces are single use', async () => {
    await hub.recoursePolicyConfigure(CARD, { hourlyCapMicroUsd: 6000 }, NOW);
    expect((await spend(5000)).ok).toBe(true);
    expect(await spend(5000)).toMatchObject({ ok: false, reason: 'frozen_circuit_breaker' });
    expect(await hub.agentCardIsFrozen(CARD)).toBe(true);
    await hub.recoursePolicySetFrozen(CARD, false, null, NOW);
    expect((await spend(5000)).ok).toBe(true);
    expect(await hub.replayConsume('recourse:0x1:abc', { expiresAtMs: Date.now() + 1e6, network: 'recourse' })).toBe(true);
    expect(await hub.replayConsume('recourse:0x1:abc', { expiresAtMs: Date.now() + 1e6, network: 'recourse' })).toBe(false);
  });
});
