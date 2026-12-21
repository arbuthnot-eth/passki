// Runs the Durable Object's real recourse SQL against SQLite; the handler tests use the in-memory store.
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { DisputeRecord } from '../../agent-recourse.js';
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
const spend = (micro: number, payee = M1) => hub.agentCardAuthorize({
  cardId: CARD, agentLabel: 'bot', nonce: 'nonce-' + n, requestDigest: 'r' + n, amountMicroUsd: micro, payee, origin: 'https://m.example',
  requestHash: 'h', nowMs: NOW, authorizationId: 'au-' + n, stepUpId: 'su-' + n++,
});
const dispute = (id: string, tx: string, agentLabel = 'bot') => ({
  disputeId: id, agentLabel, claimantLabel: 'bot', ownerLabel: 'own', cardId: CARD, reasonCode: 'failed_delivery', disputedMicroUsd: 5000, txDigest: tx,
  merchant: M1, evidenceKind: 'receipt', evidenceHash: 'e', evidenceRef: 'e', evidenceSignerAddress: '0x2', paymentAt: new Date(NOW).toISOString(),
  refundWindowEndsAt: new Date(NOW).toISOString(), status: 'open', refundTxDigest: null, rejectionReason: null, resolutionNote: null,
  createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), resolvedAt: null,
}) as DisputeRecord;

describe('PasskiX402Hub recourse storage', () => {
  test('hasApprovedSpend: payee, amount, and step-up approval', async () => {
    expect((await spend(5000)).ok).toBe(true);
    expect(await hub.recourseHasApprovedSpend(CARD, M1.toUpperCase().replace('0X', '0x'), 5000)).toBe(true);
    expect(await hub.recourseHasApprovedSpend(CARD, M1, 5001)).toBe(false);
    expect(await hub.recourseHasApprovedSpend(CARD, '0x' + 'cd'.repeat(32), 1)).toBe(false);
    expect(await hub.recourseHasApprovedSpend('ac-ffffffffffffffff', M1, 1)).toBe(false);
    const pending = await spend(2_000_000);
    expect(pending.ok && pending.value.authorization.status).toBe('step_up_pending');
    expect(await hub.recourseHasApprovedSpend(CARD, M1, 2_000_000)).toBe(false);
    const stepUpId = pending.ok ? pending.value.stepUp!.stepUpId : '';
    expect((await hub.agentCardStepUpDecide({ stepUpId, decision: 'approve', amountMicroUsd: 2_000_000, payee: M1, origin: 'https://m.example', requestHash: 'h', cardId: CARD, nowMs: NOW })).ok).toBe(true);
    expect(await hub.recourseHasApprovedSpend(CARD, M1, 2_000_000)).toBe(true);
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
