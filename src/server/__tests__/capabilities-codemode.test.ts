import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  CAPABILITIES,
  CODE_MODE_MCP_TOOLS,
  capabilityIndex,
  executeCapability,
  handleCapabilitiesRequest,
  safePasskiTarget,
  searchCapabilities,
} from '../capabilities.js';
import { createPasskiMcpApp, PASSKI_MCP_ALL_TOOLS } from '../mcp.js';
import { PasskiAgent, createAgentMcpServer } from '../../../packages/passki-agent/src/index.js';

const REQUIRED_CATEGORIES = ['suipay', 'stealth', 'identity', 'dwallet', 'agent-cards', 'kya', 'receipts', 'workers-ai'];

describe('GET /api/capabilities.json', () => {
  test('serves a compact index covering the full Passki stack', async () => {
    const res = handleCapabilitiesRequest();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = await res.json() as ReturnType<typeof capabilityIndex>;
    expect(body.version).toBe('passki-capabilities/v1');
    expect(body.codeMode.tools).toEqual(['passki_search_capabilities', 'passki_execute_capability']);
    const cats = new Set(body.capabilities.map((c) => c.category));
    for (const c of REQUIRED_CATEGORIES) expect(cats.has(c as never)).toBe(true);
    for (const c of body.capabilities) {
      expect(c.priceUsd).toContain('$');
      expect(typeof c.auth).toBe('string');
      expect(typeof c.kya).toBe('string');
    }
    expect(new Set(CAPABILITIES.map((c) => c.id)).size).toBe(CAPABILITIES.length);
  });

  test('search results stay compact (a few hundred tokens)', () => {
    const s = searchCapabilities({ query: 'stealth' });
    expect(JSON.stringify(s).length).toBeLessThan(4000);
  });
});

describe('passki_search_capabilities', () => {
  test('keyword search ranks matching capabilities and returns endpoints, $ pricing and auth/KYA', () => {
    const r = searchCapabilities({ query: 'stealth suipay' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.results[0]!.id).toBe('suipay.stealth');
    expect(r.results[0]!.priceUsd).toContain('$');
    const kya = searchCapabilities({ query: 'rfc 9421' });
    if (!kya.ok) throw new Error('search failed');
    expect(kya.results.map((x) => x.id)).toContain('kya.risk-gate');
    const ai = searchCapabilities({ query: 'workers ai models' });
    if (!ai.ok) throw new Error('search failed');
    expect(ai.results.some((x) => x.endpoints.includes('GET /api/ai/v1/models [executable]'))).toBe(true);
  });

  test('category filter and limit', () => {
    const r = searchCapabilities({ category: 'receipts' });
    if (!r.ok) throw new Error('search failed');
    expect(r.results.length).toBeGreaterThan(0);
    expect(r.results.every((x) => x.category === 'receipts')).toBe(true);
    const l = searchCapabilities({ limit: 2 });
    if (!l.ok) throw new Error('search failed');
    expect(l.results.length).toBe(2);
    expect(l.total).toBe(CAPABILITIES.length);
    const bad = searchCapabilities({ category: 'nope' });
    expect(bad.ok).toBe(false);
  });
});

describe('passki_execute_capability allowlist + SSRF guard', () => {
  const calls: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    expect(init?.redirect).toBe('manual');
    expect(init?.method).toBe('GET');
    return new Response(JSON.stringify({ ok: true, url: String(input) }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  test('plan is the default and never sends a request', async () => {
    calls.length = 0;
    const r = await executeCapability({ id: 'identity.pq-name', params: { name: 'juno-agent.passki.eth' } }, { fetchFn });
    expect(r).toMatchObject({ ok: true, mode: 'plan', request: { method: 'GET', url: 'https://passki.xyz/api/pq/name/juno-agent' } });
    expect(calls).toEqual([]);
  });

  test('execute calls only the allowlisted read-only GET on passki.xyz', async () => {
    calls.length = 0;
    const r = await executeCapability({ id: 'workers-ai.models', mode: 'execute' }, { fetchFn });
    expect(r).toMatchObject({ ok: true, mode: 'execute', status: 200, body: { ok: true } });
    expect(calls).toEqual(['https://passki.xyz/api/ai/v1/models']);
    const byUrl = await executeCapability({ url: '/api/kya/jwks/juno-agent', mode: 'execute' }, { fetchFn });
    expect(byUrl).toMatchObject({ ok: true, id: 'kya.risk-gate' });
    const byAbs = await executeCapability({ url: 'https://www.passki.xyz/api/health', mode: 'execute' }, { fetchFn });
    expect(byAbs).toMatchObject({ ok: true, id: 'meta.doctor' });
  });

  test('plan-only and state-changing endpoints are refused in execute mode', async () => {
    calls.length = 0;
    const chat = await executeCapability({ id: 'workers-ai.chat', mode: 'execute' }, { fetchFn });
    expect(chat.ok).toBe(false);
    const sponsor = await executeCapability({ url: '/api/sponsor-gas', endpoint: 'POST /api/sponsor-gas', mode: 'execute' }, { fetchFn });
    expect(sponsor.ok).toBe(false);
    const orPost = await executeCapability({ id: 'suipay.deepseek-v41-flash', endpoint: 'POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214', mode: 'execute' }, { fetchFn });
    expect(orPost.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test('paid DeepSeek V4.1 Flash 1214 OpenRouter route is discoverable and GET terms is executable', async () => {
    calls.length = 0;
    const found = searchCapabilities({ query: 'deepseek 1214 openrouter' });
    expect(found.ok).toBe(true);
    if (!found.ok) return;
    expect(found.results[0]?.id).toBe('suipay.deepseek-v41-flash');
    expect(found.results[0]?.priceUsd).toContain('$0.005');
    expect(found.results[0]?.endpoints).toContain('GET /api/ai/v1/openrouter/deepseek-v4.1-flash-1214 [executable]');
    expect(found.results[0]?.endpoints).toContain('POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214');
    const run = await executeCapability({ id: 'suipay.deepseek-v41-flash', mode: 'execute' }, { fetchFn });
    expect(run).toMatchObject({ ok: true, mode: 'execute', status: 200 });
    expect(calls).toEqual(['https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214']);
  });

  test('SSRF guard refuses other hosts, schemes, credentials, ports and traversal', async () => {
    calls.length = 0;
    const bad = [
      'https://evil.example/api/health',
      'http://passki.xyz/api/health',
      'https://passki.xyz.evil.example/api/health',
      'https://evil.example/?x=https://passki.xyz/api/health',
      'https://user:pw@passki.xyz/api/health',
      'https://passki.xyz:8443/api/health',
      'https://127.0.0.1/api/health',
      'https://169.254.169.254/latest/meta-data',
      '//evil.example/api/health',
      '/\\\\evil.example/api/health',
      '/api/pq/name/..%2f..%2fadmin',
      '/api/../admin',
      'file:///etc/passwd',
      'api/health',
    ];
    for (const url of bad) {
      expect(safePasskiTarget(url).ok).toBe(false);
      const r = await executeCapability({ url, mode: 'execute' }, { fetchFn });
      expect(r.ok).toBe(false);
    }
    expect(safePasskiTarget('/api/health').ok).toBe(true);
    expect(safePasskiTarget('https://passki.xyz/api/health').ok).toBe(true);
    expect(calls).toEqual([]);
  });

  test('non-catalog passki.xyz paths and invalid path params are refused', async () => {
    calls.length = 0;
    expect((await executeCapability({ url: '/api/admin/paymaster-signer', mode: 'execute' }, { fetchFn })).ok).toBe(false);
    expect((await executeCapability({ id: 'identity.pq-name', params: { name: '../../etc' }, mode: 'execute' }, { fetchFn })).ok).toBe(false);
    expect((await executeCapability({ id: 'identity.pq-name', mode: 'execute' }, { fetchFn })).ok).toBe(false);
    expect((await executeCapability({ id: 'agent-cards.status', params: { cardId: 'ac-XYZ' }, mode: 'execute' }, { fetchFn })).ok).toBe(false);
    expect((await executeCapability({ id: 'does.not.exist' }, { fetchFn })).ok).toBe(false);
    expect((await executeCapability({ id: 'meta.doctor', mode: 'delete' }, { fetchFn })).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test('redirects are not followed', async () => {
    const redirecting = (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })) as unknown as typeof fetch;
    const r = await executeCapability({ id: 'meta.doctor', mode: 'execute' }, { fetchFn: redirecting });
    expect(r).toMatchObject({ ok: true, status: 302, error: 'redirect refused by SSRF guard' });
  });
});

describe('Code-Mode tools on MCP servers', () => {
  test('hosted /mcp lists and serves the two Code-Mode tools', async () => {
    expect(CODE_MODE_MCP_TOOLS.map((t) => t.name)).toEqual(['passki_search_capabilities', 'passki_execute_capability']);
    const names = PASSKI_MCP_ALL_TOOLS.map((t) => t.name);
    expect(names).toContain('passki_search_capabilities');
    expect(names).toContain('passki_execute_capability');
    const mcp = createPasskiMcpApp({});
    const list = await mcp.request('https://passki.xyz/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const lj = await list.json() as { result: { tools: Array<{ name: string }> } };
    expect(lj.result.tools.map((t) => t.name)).toEqual(names);
    const call = await mcp.request('https://passki.xyz/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'passki_search_capabilities', arguments: { category: 'kya' } } }) });
    const cj = await call.json() as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(cj.result.content[0]!.text).results[0].id).toBe('kya.risk-gate');
    const ssrf = await mcp.request('https://passki.xyz/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'passki_execute_capability', arguments: { url: 'https://evil.example/', mode: 'execute' } } }) });
    const sj = await ssrf.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(sj.result.isError).toBe(true);
    expect(sj.result.content[0]!.text).toContain('SSRF guard');
  });

  test('passki-agent stdio MCP exposes and runs the Code-Mode tools', async () => {
    const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'juno-agent', parent: 'passki.eth' });
    const fetched: string[] = [];
    const server = createAgentMcpServer(agent, { fetch: (async (u: RequestInfo | URL) => { fetched.push(String(u)); return new Response('{"ok":true}', { status: 200 }); }) as typeof fetch });
    const list = await server.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } };
    expect(list.result.tools.map((t) => t.name).slice(-2)).toEqual(['passki_search_capabilities', 'passki_execute_capability']);
    const plan = await server.callTool('passki_execute_capability', { id: 'identity.resolve', params: { handle: 'juno-agent' } }) as { mode: string; request: { url: string } };
    expect(plan).toMatchObject({ mode: 'plan', request: { url: 'https://passki.xyz/api/agent/resolve/juno-agent' } });
    const run = await server.callTool('passki_execute_capability', { id: 'identity.resolve', params: { handle: 'juno-agent' }, mode: 'execute' }) as { status: number };
    expect(run.status).toBe(200);
    expect(fetched).toEqual(['https://passki.xyz/api/agent/resolve/juno-agent']);
  });
});

describe('hosted /mcp execute does not call its own domain over the network', () => {
  // A Worker that fetches its own custom domain gets HTTP 522, so execute must go through the in-process app.
  test('uses selfFetch with the caller IP, env and only the catalog request', async () => {
    const seen: Array<{ url: string; method: string; ip: string | null; auth: string | null; env: unknown }> = [];
    const app = createPasskiMcpApp({
      selfFetch: async (req, env) => {
        seen.push({ url: req.url, method: req.method, ip: req.headers.get('cf-connecting-ip'), auth: req.headers.get('authorization'), env });
        return Response.json({ from: 'app' });
      },
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('network fetch must not be used'); }) as unknown as typeof fetch;
    let body: { result: { isError?: boolean; content: Array<{ text: string }> } };
    try {
      const res = await app.request('https://passki.xyz/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7', authorization: 'Bearer secret' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'passki_execute_capability', arguments: { id: 'capabilities.index', mode: 'execute' } } }),
      }, { MARK: 1 });
      body = await res.json() as typeof body;
    } finally { globalThis.fetch = realFetch; }
    const out = JSON.parse(body.result.content[0]!.text) as { status: number; body: unknown };
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ from: 'app' });
    expect(seen).toEqual([{ url: 'https://passki.xyz/api/capabilities.json', method: 'GET', ip: '203.0.113.7', auth: null, env: { MARK: 1 } }]);
  });

  test('the Worker wires selfFetch into the hosted MCP app', async () => {
    const src = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/createPasskiMcpApp\(\{\s*selfFetch:/);
  });
});
