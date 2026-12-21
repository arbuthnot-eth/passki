import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import { createMemoryNonceConsumer, signHttpRequestRfc9421 } from '../../../packages/passki-agent/src/rfc9421.js';
import { evaluateKyaRequest, handleKyaJwksGet, handleKyaVerifyPost, parseUsdAmount, type KyaRouteDeps } from '../kya-gate.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'juno-agent', parent: 'passki.eth' });
const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);
const URL_PAY = 'https://passki.xyz/api/license/brando/ep-1-notes';
const resolve = async (keyid: string) => (keyid === 'https://passki.xyz/api/pq/name/juno-agent.passki.eth' ? { bound: true, pqAddress: agent.address } : { bound: false });

const BROWSER = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'sec-fetch-site': 'none',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

function signedHeaders(over: { body?: string | null; amountUsd?: string; card?: string; url?: string; method?: string } = {}) {
  const s = signHttpRequestRfc9421(agent, { method: over.method ?? 'POST', url: over.url ?? URL_PAY, body: over.body ?? null }, { now: NOW, ...(over.card ? { card: over.card } : {}) });
  return { ...s.headers, ...(over.amountUsd ? { 'x-passki-amount-usd': over.amountUsd } : {}) };
}

describe('KYA Risk Gate postures', () => {
  test('declared_verified: valid RFC 9421 + palias binding + fresh nonce -> allow', async () => {
    const nonces = createMemoryNonceConsumer(() => NOW);
    const r = await evaluateKyaRequest(
      { method: 'POST', url: URL_PAY, headers: { ...signedHeaders({ card: 'ac-demo-1', amountUsd: '$0.003' }), 'x-passki-agent': 'juno-agent' } },
      { maxAutonomousUsd: 0.05 },
      { resolvePublicKey: resolve, consumeNonce: nonces, now: NOW },
    );
    expect(r).toMatchObject({ posture: 'declared_verified', decision: 'allow', riskScore: 0, palias: 'juno-agent.passki.eth', cardId: 'ac-demo-1', amountUsd: 0.003, replayChecked: true });
  });

  test('declared_verified above the $ autonomous limit -> step_up (human passkey)', async () => {
    const r = await evaluateKyaRequest(
      { method: 'POST', url: URL_PAY, headers: signedHeaders({ amountUsd: '0.25' }) },
      { maxAutonomousUsd: 0.05 },
      { resolvePublicKey: resolve, consumeNonce: createMemoryNonceConsumer(() => NOW), now: NOW },
    );
    expect(r).toMatchObject({ posture: 'declared_verified', decision: 'step_up', reason: 'amount_above_autonomous_limit', amountUsd: 0.25, maxAutonomousUsd: 0.05 });
    expect(r.signals.some((s) => s.detail.includes('$0.25') && s.detail.includes('$0.05'))).toBe(true);
  });

  test('declared_unverified: replayed nonce, tampered body, expired, unknown palias -> deny', async () => {
    const nonces = createMemoryNonceConsumer(() => NOW);
    const headers = signedHeaders({ body: '{"a":1}' });
    const deps = { resolvePublicKey: resolve, consumeNonce: nonces, now: NOW };
    expect((await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers, body: '{"a":1}' }, {}, deps)).decision).toBe('allow');
    const replay = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers, body: '{"a":1}' }, {}, deps);
    expect(replay).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'replayed_nonce' });

    const tampered = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers: signedHeaders({ body: '{"a":1}' }), body: '{"a":2}' }, {}, { resolvePublicKey: resolve, now: NOW });
    expect(tampered).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'content_digest_mismatch' });

    const expired = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers: signedHeaders() }, {}, { resolvePublicKey: resolve, now: NOW + 600_000 });
    expect(expired).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'expired' });

    const unknown = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers: signedHeaders() }, {}, { resolvePublicKey: async () => ({ bound: false }), now: NOW });
    expect(unknown).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'palias_unbound' });

    const missing = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers: { 'x-passki-agent': 'juno-agent' } }, {}, { resolvePublicKey: resolve, now: NOW });
    expect(missing).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'missing_signature', palias: 'juno-agent.passki.eth' });

    const mismatch = await evaluateKyaRequest({ method: 'POST', url: URL_PAY, headers: { ...signedHeaders(), 'x-passki-agent': 'other-agent' } }, {}, { resolvePublicKey: resolve, now: NOW });
    expect(mismatch).toMatchObject({ posture: 'declared_unverified', decision: 'deny', reason: 'agent_header_mismatch' });
  });

  test('undeclared_agent: SDK user agent + missing browser headers on API POST -> multi-signal, step_up', async () => {
    const r = await evaluateKyaRequest(
      { method: 'POST', url: URL_PAY, headers: { 'user-agent': 'python-requests/2.32.0', accept: '*/*' } },
      {},
      { resolvePublicKey: resolve, velocity: { count: 75, windowSeconds: 60 }, now: NOW },
    );
    expect(r.posture).toBe('undeclared_agent');
    expect(r.decision).toBe('step_up');
    expect(r.riskScore).toBeGreaterThanOrEqual(70);
    const codes = r.signals.map((s) => s.code);
    for (const c of ['automation_user_agent', 'missing_sec_fetch', 'missing_accept_language', 'missing_origin_referer', 'robotic_burst']) expect(codes).toContain(c);
  });

  test('undeclared_agent: moderate signals -> challenge', async () => {
    const r = await evaluateKyaRequest(
      { method: 'POST', url: 'https://shop.example.com/checkout', headers: { 'user-agent': 'curl/8.5.0', 'accept-language': 'en' } },
      {},
      { resolvePublicKey: resolve, now: NOW },
    );
    expect(r.posture).toBe('undeclared_agent');
    expect(['challenge', 'step_up']).toContain(r.decision);
    expect(r.riskScore).toBeGreaterThanOrEqual(40);
    expect(r.signals.map((s) => s.code)).toContain('automation_user_agent');
  });

  test('human_browser: consistent navigation headers -> allow with low risk', async () => {
    const r = await evaluateKyaRequest({ method: 'GET', url: 'https://passki.xyz/', headers: BROWSER }, {}, { resolvePublicKey: resolve, now: NOW });
    expect(r).toMatchObject({ posture: 'human_browser', decision: 'allow', riskScore: 0 });
  });
});

describe('Worker KYA routes', () => {
  function deps(nonces = createMemoryNonceConsumer(() => NOW)): KyaRouteDeps {
    return { resolvePublicKey: resolve, consumeNonce: nonces, now: NOW };
  }
  const post = (body: unknown) => new Request('https://passki.xyz/api/kya/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  test('POST /api/kya/verify classifies a declared verified agent, then denies its replay', async () => {
    const d = deps();
    const headers = signedHeaders({ body: '{"q":1}', card: 'ac-demo-9' });
    const res = await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, headers, body: '{"q":1}', maxAutonomousUsd: '$0.05' }), d);
    expect(res.status).toBe(200);
    const j = (await res.json()) as Record<string, unknown>;
    expect(j).toMatchObject({ ok: true, posture: 'declared_verified', decision: 'allow', palias: 'juno-agent.passki.eth', cardId: 'ac-demo-9' });
    const again = await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, headers, body: '{"q":1}' }), d);
    expect(again.status).toBe(403);
    expect(await again.json()).toMatchObject({ ok: false, posture: 'declared_unverified', decision: 'deny', reason: 'replayed_nonce' });
  });

  test('POST /api/kya/verify returns 202 step_up above the $ threshold and for high-risk undeclared agents', async () => {
    const stepUp = await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, headers: signedHeaders({ amountUsd: '1.00' }), maxAutonomousUsd: 0.05 }), deps());
    expect(stepUp.status).toBe(202);
    expect(await stepUp.json()).toMatchObject({ posture: 'declared_verified', decision: 'step_up' });
    const undeclared = await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, headers: { 'user-agent': 'Mozilla/5.0 HeadlessChrome/131 Playwright' } }), deps());
    expect(undeclared.status).toBe(202);
    const u = (await undeclared.json()) as { posture: string; signals: unknown[] };
    expect(u.posture).toBe('undeclared_agent');
    expect(u.signals.length).toBeGreaterThan(1);
    const human = await handleKyaVerifyPost(post({ method: 'GET', url: 'https://passki.xyz/', headers: BROWSER }), deps());
    expect(await human.json()).toMatchObject({ posture: 'human_browser', decision: 'allow' });
  });

  test('POST /api/kya/verify validates input and fails closed without a replay store', async () => {
    expect((await handleKyaVerifyPost(post({ method: 'POST', url: 'file:///etc/passwd' }), deps())).status).toBe(400);
    expect((await handleKyaVerifyPost(post({ url: URL_PAY }), deps())).status).toBe(400);
    expect((await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, maxAutonomousUsd: 'lots' }), deps())).status).toBe(400);
    expect((await handleKyaVerifyPost(new Request('https://passki.xyz/api/kya/verify', { method: 'POST', body: 'nope' }), deps())).status).toBe(400);
    const noStore = await handleKyaVerifyPost(post({ method: 'POST', url: URL_PAY, headers: signedHeaders() }), { resolvePublicKey: resolve, consumeNonce: null, now: NOW });
    expect(noStore.status).toBe(503);
  });

  test('GET /api/kya/jwks/:name resolves the palias ML-DSA-65 binding', async () => {
    const lookup = async (label: string) => (label === 'juno-agent' ? { claimed: true, pqAddress: agent.address.toLowerCase() } : { claimed: false, pqAddress: null });
    const ok = await handleKyaJwksGet('juno-agent.passki.eth', lookup);
    expect(ok.status).toBe(200);
    const j = (await ok.json()) as { keys: Array<{ kid: string; alg: string; pqAddress: string }> };
    expect(j.keys[0]).toMatchObject({ kid: 'https://passki.xyz/api/pq/name/juno-agent.passki.eth', alg: 'ML-DSA-65', pqAddress: agent.address.toLowerCase() });
    expect((await handleKyaJwksGet('nobody-here', lookup)).status).toBe(404);
    expect((await handleKyaJwksGet('../x', lookup)).status).toBe(400);
  });

  test('parseUsdAmount accepts $ amounts and rejects junk', () => {
    expect(parseUsdAmount('$0.05')).toBe(0.05);
    expect(parseUsdAmount(0.25)).toBe(0.25);
    expect(Number.isNaN(parseUsdAmount('1e3'))).toBe(true);
    expect(Number.isNaN(parseUsdAmount('-1'))).toBe(true);
  });
});
