import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { agentCardCanonicalJson } from './agent-card.js';
import {
  RECOURSE_DISPUTE_PREFIX, RECOURSE_LIMITS_PREFIX, RECOURSE_RESOLVE_PREFIX,
  buildLossLimitsRequest, buildOpenDisputeRequest, buildResolveDisputeRequest,
  configureLossLimits, fetchDispute, fetchLossLimits, isDisputeId, listAgentDisputes, openDispute, resolveDispute, unfreezeLossLimits,
} from './agent-recourse.js';
import { runAgentDoctor } from './doctor.js';
import { parseMlDsa65SerializedSignature, verifySuiPersonalMessageMlDsa65 } from '../../../src/sui-pq.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'rec-sdk-bot', parent: 'passki.eth' });
const owner = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'rec-sdk-owner', parent: 'passki.eth' });
const CARD = 'ac-0123456789abcdef';
const DISPUTE = 'rd-0123456789abcdef';
const TX = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

interface Call { method: string; path: string; body: Record<string, unknown> | null }
function mock(status: number, body: Record<string, unknown>, calls: Call[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
function verifies(prefix: string, body: Record<string, unknown>): boolean {
  const { signature, publicKey, signatureAlgorithm, ...payload } = body;
  const parsed = parseMlDsa65SerializedSignature(String(signature));
  if (!parsed || signatureAlgorithm !== 'ML-DSA-65') return false;
  try { verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(prefix + agentCardCanonicalJson(payload)), String(signature), parsed.address); return true; } catch { return false; }
}

describe('agent recourse SDK', () => {
  test('loss-limit requests are owner ML-DSA-65 signed in $ -> microUsd and hit the limits route', async () => {
    const calls: Call[] = [];
    const r = await configureLossLimits(owner, CARD, { ownerPalias: 'rec-sdk-owner.passki.eth', hourlyCapUsd: '$0.10', dailyCapUsd: 1, perMerchantCapUsd: '0.5', velocityWindowSeconds: 60, velocityMaxCount: 3 }, { fetch: mock(200, { ok: true }, calls) });
    expect(r.status).toBe(200);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/recourse/limits/' + CARD });
    expect(calls[0]!.body).toMatchObject({ action: 'configure', hourlyCapMicroUsd: 100000, dailyCapMicroUsd: 1000000, perMerchantCapMicroUsd: 500000, velocityWindowSeconds: 60, velocityMaxCount: 3 });
    expect(verifies(RECOURSE_LIMITS_PREFIX, calls[0]!.body!)).toBe(true);
    await unfreezeLossLimits(owner, CARD, 'rec-sdk-owner.passki.eth', { fetch: mock(200, { ok: true }, calls) });
    expect(calls[1]!.body!.action).toBe('unfreeze');
    expect(verifies(RECOURSE_LIMITS_PREFIX, calls[1]!.body!)).toBe(true);
    await fetchLossLimits(CARD, { fetch: mock(200, { ok: true }, calls) });
    expect(calls[2]).toMatchObject({ method: 'GET', path: '/api/recourse/limits/' + CARD });
    expect(() => buildLossLimitsRequest(owner, 'bad', 'unfreeze', { ownerPalias: 'x' })).toThrow();
  });

  test('dispute open / status / list / resolve requests', async () => {
    const calls: Call[] = [];
    const receipt = { receipt: {}, receiptHash: 'a', publicKey: 'b', signature: 'c' };
    const o = await openDispute(agent, { claimantPalias: 'rec-sdk-bot.passki.eth', agentPalias: 'rec-sdk-bot.passki.eth', ownerPalias: 'rec-sdk-owner.passki.eth', reasonCode: 'failed_delivery', disputedAmountUsd: '0.005', txDigest: TX, evidence: { kind: 'receipt', receipt } }, { fetch: mock(201, { disputeId: DISPUTE }, calls) });
    expect(o.status).toBe(201);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/recourse/disputes' });
    expect(calls[0]!.body).toMatchObject({ action: 'open', disputedAmountMicroUsd: 5000, reasonCode: 'failed_delivery' });
    expect(verifies(RECOURSE_DISPUTE_PREFIX, calls[0]!.body!)).toBe(true);
    await fetchDispute(DISPUTE, { fetch: mock(200, {}, calls) });
    expect(calls[1]!.path).toBe('/api/recourse/disputes/' + DISPUTE);
    await listAgentDisputes('rec-sdk-bot.passki.eth', { fetch: mock(200, {}, calls) });
    expect(calls[2]!.path).toBe('/api/recourse/agent/rec-sdk-bot');
    await resolveDispute(owner, DISPUTE, { ownerPalias: 'rec-sdk-owner.passki.eth', decision: 'refunded', refundTxDigest: TX }, { fetch: mock(200, {}, calls) });
    expect(calls[3]).toMatchObject({ method: 'POST', path: '/api/recourse/disputes/' + DISPUTE + '/resolve' });
    expect(verifies(RECOURSE_RESOLVE_PREFIX, calls[3]!.body!)).toBe(true);
    expect(isDisputeId(DISPUTE)).toBe(true);
    expect(() => buildOpenDisputeRequest(agent, { claimantPalias: 'a', agentPalias: 'b', reasonCode: 'nope' as never, disputedAmountUsd: 1, txDigest: TX, evidence: { kind: 'receipt', receipt } })).toThrow();
    expect(() => buildResolveDisputeRequest(owner, 'rd-bad', { ownerPalias: 'x', decision: 'rejected' })).toThrow();
    await expect(listAgentDisputes('../x', { fetch: mock(200, {}) })).rejects.toThrow();
  });
});

describe('agent recourse MCP tools', () => {
  test('passki_dispute_open and passki_dispute_status route to the recourse API', async () => {
    const calls: Call[] = [];
    const s = createAgentMcpServer(agent, { api: 'https://passki.test', fetch: mock(201, { ok: true, disputeId: DISPUTE, status: 'open' }, calls) });
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      return res!.result as { isError?: boolean; content: Array<{ text: string }> };
    };
    const opened = await call('passki_dispute_open', { ownerPalias: 'rec-sdk-owner.passki.eth', reasonCode: 'merchant_overcharge', amountUsd: 0.005, txDigest: TX, receipt: { receipt: {} }, refundWindowDays: 3 });
    expect(opened.isError).toBeFalsy();
    expect(JSON.parse(opened.content[0]!.text)).toMatchObject({ disputeId: DISPUTE, httpStatus: 201 });
    expect(calls[0]!.body).toMatchObject({ claimantPalias: 'rec-sdk-bot.passki.eth', disputedAmountMicroUsd: 5000, refundWindowSeconds: 259200 });
    expect(verifies(RECOURSE_DISPUTE_PREFIX, calls[0]!.body!)).toBe(true);
    const noEvidence = await call('passki_dispute_open', { reasonCode: 'merchant_overcharge', amountUsd: 0.005, txDigest: TX });
    expect(noEvidence.isError).toBe(true);
    await call('passki_dispute_status', { disputeId: DISPUTE });
    expect(calls[1]).toMatchObject({ method: 'GET', path: '/api/recourse/disputes/' + DISPUTE });
    await call('passki_dispute_status', {});
    expect(calls[2]!.path).toBe('/api/recourse/agent/rec-sdk-bot');
    await call('passki_dispute_status', { cardId: CARD });
    expect(calls[3]!.path).toBe('/api/recourse/limits/' + CARD);
  });
});

describe('agent recourse CLI flags', () => {
  const CLI = join(import.meta.dir, 'cli.ts');
  const dir = mkdtempSync(join(tmpdir(), 'passki-recourse-cli-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[]) => {
    const p = Bun.spawnSync(['bun', CLI, ...args], { env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  test('usage errors for dispute and card limits flags', () => {
    expect(run(['init', 'zq-rec-cli', '--dev', '--no-claim']).code).toBe(0);
    const d = run(['dispute']);
    expect(d.code).not.toBe(0);
    expect(d.out + d.err).toContain('dispute open');
    const bad = run(['dispute', 'open', 'zq-rec-cli', '--agent', 'zq-rec-cli', '--reason', 'bogus', '--amount-usd', '0.01', '--tx', TX, '--batch', 'rb-x']);
    expect(bad.out + bad.err).toContain('--reason must be one of');
    const noEvidence = run(['dispute', 'open', 'zq-rec-cli', '--agent', 'zq-rec-cli', '--reason', 'refund_vault', '--amount-usd', '0.01', '--tx', TX]);
    expect(noEvidence.out + noEvidence.err).toContain('ML-DSA-65 evidence');
    const limits = run(['card', 'limits']);
    expect(limits.out + limits.err).toContain('card limits <cardId>');
    const help = run(['--help']);
    expect(help.out + help.err).toContain('dispute open <claimant>');
  });

  test('dispute open reads --receipt file and fails closed when the API is unreachable', () => {
    const f = join(dir, 'receipt.json');
    writeFileSync(f, JSON.stringify({ receipt: {} }));
    const r = run(['dispute', 'open', 'zq-rec-cli', '--agent', 'zq-rec-cli.whelm.eth', '--owner', 'zq-rec-cli.whelm.eth', '--reason', 'refund_vault', '--amount-usd', '$0.005', '--tx', TX, '--receipt', f]);
    expect(r.code).not.toBe(0);
  });
});

describe('doctor FIPS 204 compliance check', () => {
  const API = 'https://passki.example';
  const f = (compliance: unknown) => (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
    if (url.includes('/api/kya/jwks/')) return json({ ok: true, bound: true, compliance, keys: [] });
    return json({}, 404);
  }) as typeof fetch;

  test('warns when JWKS lacks NIST FIPS 204 metadata', async () => {
    const r = await runAgentDoctor({ api: API, fetch: f(undefined) });
    const c = r.checks.find((x) => x.id === 'fips_204_compliance')!;
    expect(c.status).toBe('warn');
  });
  test('passes when JWKS attests NIST FIPS 204 ML-DSA-65 NIST Level 3', async () => {
    const r = await runAgentDoctor({ api: API, fetch: f({ standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' }) });
    const c = r.checks.find((x) => x.id === 'fips_204_compliance')!;
    expect(c.status).toBe('pass');
  });
});
