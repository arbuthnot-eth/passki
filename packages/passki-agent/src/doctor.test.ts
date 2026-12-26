import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import {
  formatDoctorReport,
  runAgentDoctor,
  sanitizeDoctorPalias,
  sanitizeDoctorProbePath,
  type DoctorReport,
} from './doctor.js';
import { enqueueAgentReceipt, signAgentReceipt, type AgentPaymentReceipt } from './index.js';
import { resetSuiUsdPriceCache } from './usd.js';

const API = 'https://passki.example';
const PQ = '0xac58ecd0d8a9312387f15512ad63a4503b6ca0fe800a2be53cfded01e35dc2cc';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const X402 = b64({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'sui:mainnet', asset: '0x2::sui::SUI', amount: '10000000', payTo: '0x' + 'ab'.repeat(32) }] });
const suipayRequest = Buffer.from(JSON.stringify({
  amount: '10000',
  currency: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  methodDetails: { decimals: '6', network: 'sui:mainnet' },
  recipient: '0x' + 'ab'.repeat(32),
})).toString('base64url');
const MPP = 'Payment id="sp_1", realm="suipay", method="sui", intent="charge", request="' + suipayRequest + '"';
const TIP = { send_tip: { address: '0x765a6ff2c13b47e2603416d0b5a156df498a5c51bc8085be3838e43e06086256', kind: { linear: { base: 0, encoded_size_mul_per_kib: 40 } } } };

interface MockOpts { root?: number; bound?: boolean; status402?: number; x402?: boolean; mpp?: boolean; price?: boolean; relay?: boolean; calls?: string[] }

function mockFetch(o: MockOpts = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    o.calls?.push(url + ' ' + (init?.method ?? 'GET'));
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
    if (url.startsWith('https://api.coinbase.com/')) return o.price === false ? json({}, 503) : json({ data: { amount: '0.58', base: 'SUI', currency: 'USD' } });
    if (url.includes('/v1/tip-config')) return o.relay === false ? json({}, 503) : json(TIP);
    if (url.includes('/api/pq/name/')) return json({ ok: true, name: 'juno-agent.passki.eth', bound: o.bound !== false, scheme: 'ml-dsa-65', pqAddress: o.bound === false ? null : PQ });
    if (url.includes('/api/kya/jwks/')) return json({ ok: true, name: 'juno-agent.passki.eth', bound: o.bound !== false, algorithmStandard: { standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3' }, keys: [{ alg: 'ML-DSA-65' }] });
    if (url.includes('/api/license/')) {
      const h: Record<string, string> = {};
      if (o.x402 !== false) h['payment-required'] = X402;
      if (o.mpp !== false) h['www-authenticate'] = MPP;
      return json({ error: 'payment required' }, o.status402 ?? 402, h);
    }
    if (url === API + '/' || url === API) return new Response('<html></html>', { status: o.root ?? 200 });
    return json({ error: 'unexpected ' + url }, 404);
  }) as typeof fetch;
}

const byId = (r: DoctorReport, id: string) => r.checks.find((c) => c.id === id)!;

const dirs: string[] = [];
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'passki-doctor-')); dirs.push(d); return d; }
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); resetSuiUsdPriceCache(); });

describe('passki-agent doctor', () => {
  test('all checks pass offline with a mocked fetch', async () => {
    const calls: string[] = [];
    const r = await runAgentDoctor({ api: API, fetch: mockFetch({ calls }) });
    expect(r.status).toBe('pass');
    expect(r.ok).toBe(true);
    expect(r.readOnly).toBe(true);
    expect(r.zeroSecret).toBe(true);
    expect(r.checks.map((c) => c.id)).toEqual(['ml_dsa_65_self_test', 'web_bot_auth_self_test', 'passki_api_health', 'fips_204_algorithm', 'http_402_dual_challenge', 'usd_price_feed', 'walrus_mainnet_relay']);
    expect(r.counts).toEqual({ pass: 7, warn: 0, fail: 0 });
    expect(byId(r, 'web_bot_auth_self_test').status).toBe('pass');
    const ml = byId(r, 'ml_dsa_65_self_test');
    expect(ml.details!.tamperRejected).toBe(true);
    expect(byId(r, 'passki_api_health').details!.pqAddress).toBe(PQ);
    const dual = byId(r, 'http_402_dual_challenge');
    expect(dual.details!.x402PaymentRequired).toBe(true);
    expect(dual.details!.suipayMpp).toBe(true);
    expect(dual.summary).toContain('$');
    expect(byId(r, 'usd_price_feed').details!.suiUsdPrice).toBe(0.58);
    const relay = byId(r, 'walrus_mainnet_relay');
    expect(relay.details!.encodedBytes).toBe(64 * 1024 * 1024);
    expect(relay.details!.tipUsd as number).toBeGreaterThan(0);
    expect(relay.details!.tipUsdPerReceipt as number).toBeCloseTo((relay.details!.tipUsd as number) / 1000, 12);
    expect(relay.summary).toContain('$');
    // Read-only: only GET requests.
    for (const c of calls) expect(c.endsWith(' GET')).toBe(true);
    // JSON serializable (no bigint).
    expect(() => JSON.stringify(r)).not.toThrow();
  });

  test('degraded relay and price feed warn without failing the run', async () => {
    const r = await runAgentDoctor({ api: API, fetch: mockFetch({ relay: false, price: false }) });
    expect(byId(r, 'walrus_mainnet_relay').status).toBe('warn');
    expect(byId(r, 'usd_price_feed').status).toBe('warn');
    expect(r.status).toBe('warn');
    expect(r.ok).toBe(true);
  });

  test('missing challenge header, unbound palias and unhealthy root fail', async () => {
    const a = await runAgentDoctor({ api: API, fetch: mockFetch({ mpp: false }) });
    expect(byId(a, 'http_402_dual_challenge').status).toBe('fail');
    expect(byId(a, 'http_402_dual_challenge').summary).toContain('SuiPay');
    expect(a.status).toBe('fail');
    expect(a.ok).toBe(false);
    const b = await runAgentDoctor({ api: API, fetch: mockFetch({ x402: false }) });
    expect(byId(b, 'http_402_dual_challenge').status).toBe('fail');
    const c = await runAgentDoctor({ api: API, fetch: mockFetch({ status402: 200 }) });
    expect(byId(c, 'http_402_dual_challenge').summary).toContain('expected 402');
    const d = await runAgentDoctor({ api: API, fetch: mockFetch({ bound: false }) });
    expect(byId(d, 'passki_api_health').status).toBe('fail');
    const e = await runAgentDoctor({ api: API, fetch: mockFetch({ root: 503 }) });
    expect(byId(e, 'passki_api_health').status).toBe('fail');
  });

  test('network errors become FAIL/WARN, never thrown, and never echo bodies', async () => {
    const boom = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const r = await runAgentDoctor({ api: API, fetch: boom });
    expect(byId(r, 'ml_dsa_65_self_test').status).toBe('pass');
    expect(byId(r, 'passki_api_health').status).toBe('fail');
    expect(byId(r, 'walrus_mainnet_relay').status).toBe('warn');
    expect(r.status).toBe('fail');
  });

  test('invalid --api, palias and probe path are rejected before any fetch', async () => {
    let calls = 0;
    const counting = (async () => { calls++; return new Response('{}'); }) as unknown as typeof fetch;
    for (const api of ['file:///etc/passwd', 'javascript:alert(1)', 'not a url', 'ftp://x.example', 'https://u:p@passki.example']) {
      await expect(runAgentDoctor({ api, fetch: counting })).rejects.toThrow();
    }
    for (const palias of ['../etc', 'a/b', 'bad palias', '', '-lead', 'x?y=1']) {
      await expect(runAgentDoctor({ api: API, palias, fetch: counting })).rejects.toThrow();
    }
    for (const p of ['https://evil.example/', '//evil.example/x', '/../x', 'relative', '/a?b=c', '/a b']) {
      await expect(runAgentDoctor({ api: API, probePath: p, fetch: counting })).rejects.toThrow();
    }
    await expect(runAgentDoctor({ api: API, relayUrl: 'file:///tmp/x', fetch: counting })).rejects.toThrow();
    expect(calls).toBe(0);
    expect(sanitizeDoctorPalias('@Juno-Agent.passki.eth')).toBe('juno-agent');
    expect(sanitizeDoctorProbePath('/api/license/brando/ep-1-notes')).toBe('/api/license/brando/ep-1-notes');
  });

  test('local agent audit: key-file mode via stat, queue summary, missing and loose permissions', async () => {
    const keyDir = tmp();
    const queueDir = tmp();
    const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-doctor-bot', parent: 'passki.eth' });
    const kp = join(keyDir, 'zq-doctor-bot.json');
    writeFileSync(kp, JSON.stringify(agent.toKeyFile()), { mode: 0o600 });
    chmodSync(kp, 0o600);

    let r = await runAgentDoctor({ api: API, fetch: mockFetch(), agentName: 'zq-doctor-bot', keyDir, queueDir });
    let a = byId(r, 'local_agent_audit');
    expect(a.status).toBe('pass');
    expect(a.details!.keyFileMode).toBe('0600');
    expect(a.details!.pendingReceipts).toBe(0);
    expect(a.summary).toContain('$0.00');
    expect(r.checks.length).toBe(8);

    // Queue one signed receipt locally ($0) and see it reported.
    const receipt: AgentPaymentReceipt = {
      version: 1, protocol: 'x402', palias: 'zq-doctor-bot.passki.eth', agentAddress: agent.address, scheme: 'ml-dsa-65',
      timestamp: new Date().toISOString(), url: 'https://passki.xyz/api/license/brando/ep-1-notes', method: 'GET',
      challenge: {}, paymentReceipt: null, txDigest: 'abc', amount: '5000', asset: 'USDC', recipient: '0x' + 'cd'.repeat(32),
    };
    await enqueueAgentReceipt('zq-doctor-bot', await signAgentReceipt(receipt, agent), { queueDir });
    r = await runAgentDoctor({ api: API, fetch: mockFetch(), agentName: 'zq-doctor-bot.passki.eth', keyDir, queueDir });
    a = byId(r, 'local_agent_audit');
    expect(a.details!.pendingReceipts).toBe(1);
    expect(a.details!.queuedUsd).toBeCloseTo(0.005, 9);
    expect(a.summary).toContain('$0.005');

    chmodSync(kp, 0o644);
    r = await runAgentDoctor({ api: API, fetch: mockFetch(), agentName: 'zq-doctor-bot', keyDir, queueDir });
    a = byId(r, 'local_agent_audit');
    if (process.platform !== 'win32') {
      expect(a.status).toBe('warn');
      expect(a.details!.keyFileMode).toBe('0644');
    }

    r = await runAgentDoctor({ api: API, fetch: mockFetch(), agentName: 'zq-missing-bot', keyDir, queueDir });
    expect(byId(r, 'local_agent_audit').status).toBe('fail');
    r = await runAgentDoctor({ api: API, fetch: mockFetch(), agentName: '../../etc/passwd', keyDir, queueDir });
    expect(byId(r, 'local_agent_audit').status).toBe('fail');
    mkdirSync(join(keyDir, 'x'), { recursive: true });
  });

  test('human and JSON formatting', async () => {
    const r = await runAgentDoctor({ api: API, fetch: mockFetch() });
    const text = formatDoctorReport(r);
    expect(text).toContain('passki-agent doctor');
    expect(text).toContain('[PASS] ml_dsa_65_self_test');
    expect(text).toContain('ms');
    expect(text).toContain('7 passed, 0 warned, 0 failed');
    const warn = formatDoctorReport(await runAgentDoctor({ api: API, fetch: mockFetch({ relay: false }) }));
    expect(warn).toContain('[WARN] walrus_mainnet_relay');
    const fail = formatDoctorReport(await runAgentDoctor({ api: API, fetch: mockFetch({ mpp: false }) }));
    expect(fail).toContain('[FAIL] http_402_dual_challenge');
    const parsed = JSON.parse(JSON.stringify(r));
    expect(parsed.tool).toBe('passki-agent doctor');
    expect(parsed.checks.length).toBe(7);
  });

  test('MCP passki_doctor returns the structured report and is listed', async () => {
    const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-mcp-doctor', parent: 'passki.eth' });
    const s = createAgentMcpServer(agent, { api: API, fetch: mockFetch() });
    const list = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toContain('passki_doctor');
    const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'passki_doctor', arguments: {} } });
    const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeFalsy();
    const report = JSON.parse(result.content[0].text) as DoctorReport;
    expect(report.tool).toBe('passki-agent doctor');
    expect(report.status).toBe('pass');
    expect(report.checks.length).toBe(7);
    const bad = await s.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'passki_doctor', arguments: { api: 'file:///etc/passwd' } } });
    expect((bad!.result as { isError?: boolean }).isError).toBe(true);
    const audit = await s.handleJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'passki_doctor', arguments: { localAudit: true, queueDir: tmp() } } });
    const ar = JSON.parse((audit!.result as { content: Array<{ text: string }> }).content[0].text) as DoctorReport;
    expect(ar.checks.length).toBe(8);
  });
});
