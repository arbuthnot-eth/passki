import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import {
  authorizeAgentCardSpend,
  buildMintAgentCardRequest,
  decideStepUp,
  fetchAgentCard,
  fetchStepUp,
  mintAgentCard,
  revokeAgentCard,
  usdToMicroUsd,
  microUsdToUsd,
  type AgentCardClientOptions,
} from '../../../packages/passki-agent/src/agent-card.js';
import {
  AGENT_CARD_STEP_UP_TTL_MS,
  createMemoryAgentCardStore,
  handleAgentCardAuthorize,
  handleAgentCardGet,
  handleAgentCardMint,
  handleAgentCardRevoke,
  handleStepUpApprove,
  handleStepUpGet,
  microUsdToUsdString,
  sanitizeAgentCardId,
  sanitizeAgentCardOrigin,
  type AgentCardDeps,
} from '../agent-card.js';

type A = ReturnType<typeof PasskiAgent.generate>;
const named = (name: string): A => PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name, parent: 'passki.eth' });
const owner = named('card-owner');
const agent = named('card-bot');
const stranger = PasskiAgent.generate();

const ORIGIN = 'https://search.agent.s.brave.app';
const PAYEE = '0x' + 'ab'.repeat(32);
const REQ_HASH = '11'.repeat(32);

const registry: Record<string, string> = {
  'card-owner': owner.address.toLowerCase(),
  'card-bot': agent.address.toLowerCase(),
};

let clock = new Date('2026-12-21T12:00:00.000Z');
function deps(over: Partial<AgentCardDeps> = {}): AgentCardDeps {
  return {
    store: createMemoryAgentCardStore(),
    lookupPq: async (label) => (registry[label] ? { claimed: true, pqAddress: registry[label]! } : { claimed: false, pqAddress: null }),
    now: () => clock,
    ...over,
  };
}

/** fetch() shim routing SDK calls straight into the handlers. */
function router(d: AgentCardDeps): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const req = new Request(url, init);
    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (p === '/api/agent-cards' && req.method === 'POST') return handleAgentCardMint(req, d);
    if ((m = p.match(/^\/api\/agent-cards\/step-up\/([^/]+)\/approve$/))) return handleStepUpApprove(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/step-up\/([^/]+)$/))) return handleStepUpGet(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)\/revoke$/))) return handleAgentCardRevoke(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)\/authorize$/))) return handleAgentCardAuthorize(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)$/)) && req.method === 'GET') return handleAgentCardGet(req, m[1]!, d);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}
const opts = (d: AgentCardDeps): AgentCardClientOptions => ({ api: 'https://passki.test', fetch: router(d), now: () => clock });

async function mint(d: AgentCardDeps, over: Partial<Parameters<typeof mintAgentCard>[1]> = {}) {
  clock = new Date('2026-12-21T12:00:00.000Z');
  return mintAgentCard(owner, {
    ownerPalias: 'card-owner.passki.eth',
    agentPalias: 'card-bot.passki.eth',
    budgetMicroUsd: usdToMicroUsd('$5.00'),
    maxPerTxMicroUsd: usdToMicroUsd('1.00'),
    stepUpThresholdMicroUsd: usdToMicroUsd('0.05'),
    allowedOrigins: [ORIGIN],
    expiresInSeconds: 24 * 3600,
    ...over,
  }, opts(d));
}

async function authorize(d: AgentCardDeps, cardId: string, amountUsd: string, over: Record<string, unknown> = {}, signer: A = agent) {
  return authorizeAgentCardSpend(signer, {
    cardId, agentPalias: 'card-bot.passki.eth', amountMicroUsd: usdToMicroUsd(amountUsd), payee: PAYEE, origin: ORIGIN, requestHash: REQ_HASH, ...over,
  } as Parameters<typeof authorizeAgentCardSpend>[1], opts(d));
}

async function cardState(d: AgentCardDeps, cardId: string) {
  return (await fetchAgentCard(cardId, opts(d))).body;
}

function stepUpFields(b: Record<string, unknown>) {
  return { stepUpId: String(b.stepUpId), cardId: String(b.cardId), amountMicroUsd: Number(b.amountMicroUsd), payee: String(b.payee), origin: String(b.origin), requestHash: String(b.requestHash) };
}

describe('agent card sanitizers + $ helpers', () => {
  test('ids, origins, and dollar parsing are strict', () => {
    expect(sanitizeAgentCardId('ac-0123456789abcdef')).toBe('ac-0123456789abcdef');
    expect(sanitizeAgentCardId('ac-0123456789ABCDEF')).toBeNull();
    expect(sanitizeAgentCardId('../ac-0123456789abcdef')).toBeNull();
    expect(sanitizeAgentCardOrigin('https://api.example.com')).toBe('https://api.example.com');
    expect(sanitizeAgentCardOrigin('https://api.example.com/path')).toBeNull();
    expect(sanitizeAgentCardOrigin('http://api.example.com')).toBeNull();
    expect(sanitizeAgentCardOrigin('http://localhost:8787')).toBe('http://localhost:8787');
    expect(usdToMicroUsd('$0.003')).toBe(3000);
    expect(usdToMicroUsd(0.05)).toBe(50000);
    expect(() => usdToMicroUsd('1e3')).toThrow();
    expect(() => usdToMicroUsd('0.0000001')).toThrow();
    expect(microUsdToUsd(3000)).toBe('$0.003');
    expect(microUsdToUsdString(5_000_000)).toBe('$5.00');
  });
});

describe('POST /api/agent-cards (mint)', () => {
  test('mints a card with a valid owner ML-DSA-65 signature and serves public $ state', async () => {
    const d = deps();
    const r = await mint(d);
    expect(r.status).toBe(201);
    expect(String(r.body.cardId)).toMatch(/^ac-[a-z0-9]{16}$/);
    expect(r.body.status).toBe('active');
    expect(r.body.budgetUsd).toBe(5);
    expect(r.body.remainingUsd).toBe(5);
    expect(r.body.stepUpThresholdUsd).toBe(0.05);
    expect(r.body.agentPalias).toBe('card-bot.passki.eth');
    expect(r.body.allowedOrigins).toEqual([ORIGIN]);
    const g = await cardState(d, String(r.body.cardId));
    expect(g.spentUsd).toBe(0);
    expect((g.budget as { formatted: string }).formatted).toBe('$5.00');
  });

  test('rejects a mint signed by a key not bound to ownerPalias (403) and a tampered payload (401)', async () => {
    const d = deps();
    const forged = await mint(d, {});
    expect(forged.status).toBe(201);
    const body = await buildMintAgentCardRequest(stranger, {
      ownerPalias: 'card-owner.passki.eth', agentPalias: 'card-bot.passki.eth', budgetMicroUsd: 1_000_000, maxPerTxMicroUsd: 100_000,
      stepUpThresholdMicroUsd: 50_000, allowedOrigins: [ORIGIN], expiresInSeconds: 3600,
    }, opts(d));
    const res = await router(d)('https://passki.test/api/agent-cards', { method: 'POST', body: JSON.stringify(body) });
    expect(res.status).toBe(403);

    const good = await buildMintAgentCardRequest(owner, {
      ownerPalias: 'card-owner.passki.eth', agentPalias: 'card-bot.passki.eth', budgetMicroUsd: 1_000_000, maxPerTxMicroUsd: 100_000,
      stepUpThresholdMicroUsd: 50_000, allowedOrigins: [ORIGIN], expiresInSeconds: 3600,
    }, opts(d));
    const tampered = await router(d)('https://passki.test/api/agent-cards', { method: 'POST', body: JSON.stringify({ ...good, budgetMicroUsd: 900_000_000 }) });
    expect(tampered.status).toBe(401);
    const badSig = await router(d)('https://passki.test/api/agent-cards', { method: 'POST', body: JSON.stringify({ ...good, signature: 'AAAA' }) });
    expect(badSig.status).toBe(401);
  });

  test('rejects invalid schema, duplicate cardId, and unregistered owners', async () => {
    const d = deps();
    const r = await mint(d, { cardId: 'ac-aaaaaaaaaaaaaaaa' });
    expect(r.status).toBe(201);
    expect((await mint(d, { cardId: 'ac-aaaaaaaaaaaaaaaa' })).status).toBe(409);
    expect((await mint(d, { maxPerTxMicroUsd: 9_000_000, budgetMicroUsd: 1_000_000 })).status).toBe(400);
    expect((await mint(d, { allowedOrigins: ['https://x.example/path'] })).status).toBe(400);
    expect((await mint(d, { budgetMicroUsd: 1.5 })).status).toBe(400);
    expect((await mint(d, { expiresInSeconds: 40 * 24 * 3600 })).status).toBe(400);
    expect((await mint(d, { ownerPalias: 'nobody-here.passki.eth' })).status).toBe(403);
  });
});

describe('POST /api/agent-cards/:cardId/authorize', () => {
  test('autonomous approval at or under the step-up threshold deducts the budget atomically', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.003');
    expect(a.status).toBe(200);
    expect(a.decision).toBe('approved');
    expect(String(a.authorizationId)).toMatch(/^au-[a-z0-9]{16}$/);
    expect(a.remainingUsd).toBeCloseTo(4.997, 9);
    const b = await authorize(d, cardId, '0.05');
    expect(b.decision).toBe('approved');
    const s = await cardState(d, cardId);
    expect(s.spentUsd).toBeCloseTo(0.053, 9);
    expect(s.remainingUsd).toBeCloseTo(4.947, 9);
  });

  test('replaying the same nonce + request is idempotent; reusing a nonce for a different request is 409', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const nonce = 'nonce-0123456789abcdef';
    const a = await authorize(d, cardId, '0.01', { nonce });
    expect(a.decision).toBe('approved');
    const again = await authorize(d, cardId, '0.01', { nonce });
    expect(again.decision).toBe('approved');
    expect(again.body.replay).toBe(true);
    expect(again.authorizationId).toBe(a.authorizationId);
    expect((await cardState(d, cardId)).spentUsd).toBeCloseTo(0.01, 9);
    const conflict = await authorize(d, cardId, '0.02', { nonce });
    expect(conflict.status).toBe(409);
  });

  test('fails closed: per-tx cap, budget, origin allowlist, wrong agent, bad agent signature', async () => {
    const d = deps();
    const cardId = String((await mint(d, { budgetMicroUsd: usdToMicroUsd('0.20'), maxPerTxMicroUsd: usdToMicroUsd('0.10') })).body.cardId);
    const cap = await authorize(d, cardId, '0.11');
    expect(cap.status).toBe(403);
    expect(cap.body.reason).toBe('per_tx_cap_exceeded');

    expect((await authorize(d, cardId, '0.04', { origin: 'https://evil.example' })).body.reason).toBe('origin_not_allowed');

    const other = await authorize(d, cardId, '0.01', { agentPalias: 'card-owner.passki.eth' }, owner);
    expect(other.status).toBe(403);
    expect(other.body.reason).toBe('agent_mismatch');

    const forged = await authorize(d, cardId, '0.01', {}, stranger);
    expect(forged.status).toBe(403);

    for (const amt of ['0.10', '0.09']) expect((await authorize(d, cardId, amt, {}, agent)).decision).toBe('step_up_required');
    const over = await authorize(d, cardId, '0.02');
    expect(over.status).toBe(403);
    expect(over.body.reason).toBe('budget_exceeded');
    const s = await cardState(d, cardId);
    expect(s.spentUsd).toBe(0);
    expect(s.heldUsd).toBeCloseTo(0.19, 9);
  });

  test('fails closed on an expired card and a revoked card', async () => {
    const d = deps();
    const cardId = String((await mint(d, { expiresInSeconds: 3600 })).body.cardId);
    clock = new Date(clock.getTime() + 3600_001);
    const exp = await authorize(d, cardId, '0.01');
    expect(exp.status).toBe(403);
    expect(exp.body.reason).toBe('card_expired');
    expect((await cardState(d, cardId)).status).toBe('expired');

    const cardId2 = String((await mint(d)).body.cardId);
    const rv = await revokeAgentCard(owner, cardId2, 'card-owner.passki.eth', opts(d));
    expect(rv.status).toBe(200);
    expect(rv.body.status).toBe('revoked');
    const denied = await authorize(d, cardId2, '0.01');
    expect(denied.status).toBe(403);
    expect(denied.body.reason).toBe('card_revoked');
  });

  test('only the owner can revoke', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    expect((await revokeAgentCard(agent, cardId, 'card-bot.passki.eth', opts(d))).status).toBe(403);
    expect((await revokeAgentCard(stranger, cardId, 'card-owner.passki.eth', opts(d))).status).toBe(403);
    expect((await cardState(d, cardId)).status).toBe('active');
  });
});

describe('passkey step-up co-signing', () => {
  test('above threshold -> 202 step_up_required (budget held) -> owner co-sign approve -> charged', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.25');
    expect(a.status).toBe(202);
    expect(a.decision).toBe('step_up_required');
    expect(String(a.stepUpId)).toMatch(/^su-[a-z0-9]{16}$/);
    expect(a.approveUrl).toBe('https://passki.test/api/agent-cards/step-up/' + a.stepUpId);
    expect(a.body.amountUsd).toBe(0.25);
    expect(a.body.payee).toBe(PAYEE);
    expect(a.body.origin).toBe(ORIGIN);
    let s = await cardState(d, cardId);
    expect(s.spentUsd).toBe(0);
    expect(s.heldUsd).toBe(0.25);

    const pending = await fetchStepUp(a.stepUpId!, opts(d));
    expect(pending.body.status).toBe('pending');
    expect(pending.body.ownerPalias).toBe('card-owner.passki.eth');

    const ok = await decideStepUp(owner, stepUpFields(pending.body), 'approve', opts(d));
    expect(ok.status).toBe(200);
    expect(ok.body.decision).toBe('approved');
    s = await cardState(d, cardId);
    expect(s.spentUsd).toBe(0.25);
    expect(s.heldUsd).toBe(0);
    expect(s.remainingUsd).toBe(4.75);

    // replay of the same approval is idempotent and does not double-charge
    const again = await decideStepUp(owner, stepUpFields(pending.body), 'approve', opts(d));
    expect(again.status).toBe(200);
    expect(again.body.idempotent).toBe(true);
    expect((await cardState(d, cardId)).spentUsd).toBe(0.25);
    // flipping to reject after approval is refused
    expect((await decideStepUp(owner, stepUpFields(pending.body), 'reject', opts(d))).status).toBe(409);
  });

  test('owner rejection releases the hold without charging', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.30');
    const rej = await decideStepUp(owner, stepUpFields(a.body), 'reject', opts(d));
    expect(rej.status).toBe(200);
    expect(rej.body.decision).toBe('rejected');
    const s = await cardState(d, cardId);
    expect(s.spentUsd).toBe(0);
    expect(s.remainingUsd).toBe(5);
    expect((await decideStepUp(owner, stepUpFields(a.body), 'approve', opts(d))).status).toBe(409);
  });

  test('tampered step-up amount / payee / origin / requestHash fail closed (409) and leave it pending', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.30');
    const f = stepUpFields(a.body);
    expect((await decideStepUp(owner, { ...f, amountMicroUsd: 10_000 }, 'approve', opts(d))).status).toBe(409);
    expect((await decideStepUp(owner, { ...f, payee: '0x' + 'cd'.repeat(32) }, 'approve', opts(d))).status).toBe(409);
    expect((await decideStepUp(owner, { ...f, origin: 'https://evil.example' }, 'approve', opts(d))).status).toBe(409);
    expect((await decideStepUp(owner, { ...f, requestHash: '22'.repeat(32) }, 'approve', opts(d))).status).toBe(409);
    expect((await decideStepUp(owner, { ...f, cardId: 'ac-zzzzzzzzzzzzzzzz' }, 'approve', opts(d))).status).toBe(409);
    expect((await fetchStepUp(f.stepUpId, opts(d))).body.status).toBe('pending');
    expect((await cardState(d, cardId)).spentUsd).toBe(0);
  });

  test('only the owner co-signature counts; agent or stranger signatures are rejected', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.30');
    expect((await decideStepUp(agent, stepUpFields(a.body), 'approve', opts(d))).status).toBe(403);
    expect((await decideStepUp(stranger, stepUpFields(a.body), 'approve', opts(d))).status).toBe(403);
    expect((await fetchStepUp(a.stepUpId!, opts(d))).body.status).toBe('pending');
  });

  test('a pending step-up expires after its TTL, releases the hold, and cannot be approved afterwards', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.30');
    clock = new Date(clock.getTime() + AGENT_CARD_STEP_UP_TTL_MS + 1000);
    const g = await fetchStepUp(a.stepUpId!, opts(d));
    expect(g.body.status).toBe('expired');
    const late = await decideStepUp(owner, stepUpFields(a.body), 'approve', opts(d));
    expect(late.status).toBe(409);
    expect(late.body.reason).toBe('step_up_expired');
    const s = await cardState(d, cardId);
    expect(s.heldUsd).toBe(0);
    expect(s.remainingUsd).toBe(5);
  });

  test('revoking the card rejects its pending step-ups; approving after revocation fails closed', async () => {
    const d = deps();
    const cardId = String((await mint(d)).body.cardId);
    const a = await authorize(d, cardId, '0.30');
    await revokeAgentCard(owner, cardId, 'card-owner.passki.eth', opts(d));
    expect((await fetchStepUp(a.stepUpId!, opts(d))).body.status).toBe('rejected');
    const r = await decideStepUp(owner, stepUpFields(a.body), 'approve', opts(d));
    expect(r.status).toBe(409);
    expect((await cardState(d, cardId)).spentUsd).toBe(0);
  });

  test('concurrent step-ups cannot reserve more than the remaining budget', async () => {
    const d = deps();
    const cardId = String((await mint(d, { budgetMicroUsd: usdToMicroUsd('1.00'), maxPerTxMicroUsd: usdToMicroUsd('1.00') })).body.cardId);
    const results = await Promise.all(['0.40', '0.40', '0.40'].map((amt) => authorize(d, cardId, amt)));
    expect(results.filter((r) => r.decision === 'step_up_required').length).toBe(2);
    expect(results.filter((r) => r.body.reason === 'budget_exceeded').length).toBe(1);
  });
});

describe('routing / input hygiene', () => {
  test('invalid ids return 400, unknown ids 404, missing storage 503', async () => {
    const d = deps();
    const f = router(d);
    expect((await f('https://passki.test/api/agent-cards/not-a-card')).status).toBe(400);
    expect((await f('https://passki.test/api/agent-cards/ac-0123456789abcdef')).status).toBe(404);
    expect((await f('https://passki.test/api/agent-cards/step-up/su-0123456789abcdef')).status).toBe(404);
    expect((await handleAgentCardGet(new Request('https://passki.test/api/agent-cards/ac-0123456789abcdef'), 'ac-0123456789abcdef', { store: null })).status).toBe(503);
  });
});
