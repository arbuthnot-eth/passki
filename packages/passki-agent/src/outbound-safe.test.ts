import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent } from './index.js';
import {
  buildAgentNameLookupUrl,
  buildAiUsageUrl,
  requireHttpApiBase,
  sanitizeAgentLabel,
  sanitizeAgentParent,
  sanitizeBase64Signature,
  sanitizeSignedAiHeaders,
  sanitizeSuiAddress,
  sanitizeTimestampMs,
  sanitizeMandateAmount,
  sanitizeMandatePayee,
  sanitizeMandateAsset,
  sanitizeMandateCategory,
  buildMandateAgentUrl,
  buildMandateCheckUrl,
} from './outbound-safe.js';

const ADDR = '0x' + 'ab'.repeat(32);

describe('outbound-safe sanitizers (CodeQL #149 / #151)', () => {
  test('sanitizeAgentLabel accepts valid labels and rebuilds them lowercased', () => {
    expect(sanitizeAgentLabel('scout')).toBe('scout');
    expect(sanitizeAgentLabel('  Juno-Agent-2 ')).toBe('juno-agent-2');
    expect(sanitizeAgentLabel('a')).toBe('a');
    expect(sanitizeAgentLabel('a'.repeat(63))).toBe('a'.repeat(63));
  });

  test('sanitizeAgentLabel rejects traversal, injection, bad edges and over-long labels', () => {
    for (const bad of ['', '-lead', 'trail-', '../../etc/passwd', 'a/b', 'a?x=1', 'a#frag', 'a b', 'a.b', 'a%2f', 'a\nb', 'a'.repeat(64), 'ünïcode', null, 42]) {
      expect(sanitizeAgentLabel(bad)).toBeNull();
    }
  });

  test('sanitizeAgentParent only returns the three supported constant parents', () => {
    expect(sanitizeAgentParent('passki.eth')).toBe('passki.eth');
    expect(sanitizeAgentParent('Whelm.eth')).toBe('whelm.eth');
    expect(sanitizeAgentParent('waap.eth')).toBe('waap.eth');
    for (const bad of ['evil.eth', 'passki.eth/../x', 'passki.eth&x=1', '', '__proto__', 'constructor', 'toString', undefined]) {
      expect(sanitizeAgentParent(bad)).toBeNull();
    }
  });

  test('sanitizeSuiAddress requires 0x + 64 hex chars', () => {
    expect(sanitizeSuiAddress(ADDR.toUpperCase().replace('0X', '0x'))).toBe(ADDR);
    for (const bad of ['0x1234', ADDR + 'ff', ADDR.slice(2), '0x' + 'zz'.repeat(32), '0x' + 'ab'.repeat(31) + '/a', null]) {
      expect(sanitizeSuiAddress(bad)).toBeNull();
    }
  });

  test('sanitizeBase64Signature and sanitizeTimestampMs enforce their formats', () => {
    expect(sanitizeBase64Signature('AQIDBA==')).toBe('AQIDBA==');
    for (const bad of ['', 'abc', 'AQID BA==', 'AQID\r\nBA==', 'AQI*', '====', 'A'.repeat(16388)]) {
      expect(sanitizeBase64Signature(bad)).toBeNull();
    }
    expect(sanitizeTimestampMs('1766250000000')).toBe('1766250000000');
    for (const bad of ['176625000000', '17662500000000', '17662500000a0', '']) expect(sanitizeTimestampMs(bad)).toBeNull();
  });

  test('requireHttpApiBase accepts http(s) and rejects other schemes', () => {
    expect(requireHttpApiBase('https://passki.xyz')).toBe('https://passki.xyz');
    expect(requireHttpApiBase('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787/');
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com', 'passki.xyz', '', undefined]) {
      expect(() => requireHttpApiBase(bad)).toThrow(/http/);
    }
    expect(() => buildAiUsageUrl('file:///tmp/x')).toThrow(/http/);
    expect(buildAiUsageUrl('https://passki.xyz')).toBe('https://passki.xyz/api/ai/v1/usage');
  });

  test('buildAgentNameLookupUrl matches the previous whoami URLs for valid agents', () => {
    expect(buildAgentNameLookupUrl('https://passki.xyz', { name: null, parent: 'passki.eth' })).toBeNull();
    expect(buildAgentNameLookupUrl('https://passki.xyz', { name: 'scout', parent: 'passki.eth' })).toBe('https://passki.xyz/api/pq/name/scout');
    expect(buildAgentNameLookupUrl('https://passki.xyz', { name: 'grok', parent: 'whelm.eth' })).toBe('https://passki.xyz/api/ens/profile/grok?parent=whelm.eth');
    expect(buildAgentNameLookupUrl('https://passki.xyz', { name: 't', parent: 'waap.eth' })).toBe('https://passki.xyz/api/ens/profile/t?parent=waap.eth');
  });

  test('buildAgentNameLookupUrl refuses malformed key-file names and parents', () => {
    expect(() => buildAgentNameLookupUrl('https://passki.xyz', { name: '../admin', parent: 'passki.eth' })).toThrow(/invalid name/);
    expect(() => buildAgentNameLookupUrl('https://passki.xyz', { name: 'scout?leak=', parent: 'passki.eth' })).toThrow(/invalid name/);
    expect(() => buildAgentNameLookupUrl('https://passki.xyz', { name: 'scout', parent: 'evil.eth' })).toThrow(/invalid name/);
    expect(() => buildAgentNameLookupUrl('file:///etc/passwd', { name: 'scout', parent: 'passki.eth' })).toThrow(/http/);
  });

  test('sanitizeSignedAiHeaders rebuilds real ML-DSA-65 headers unchanged', async () => {
    const agent = PasskiAgent.generate();
    agent.name = 'scout';
    const headers = await agent.aiHeaders('');
    const safe = sanitizeSignedAiHeaders(headers);
    expect(safe).toEqual(headers);
    expect(safe['x-passki-signature']!.length).toBeGreaterThan(1000);
  });

  test('sanitizeSignedAiHeaders rejects tampered or missing headers', async () => {
    const agent = PasskiAgent.generate();
    agent.name = 'scout';
    const headers = await agent.aiHeaders('');
    expect(() => sanitizeSignedAiHeaders({ ...headers, 'x-passki-name': 'scout\r\nx-evil: 1' })).toThrow(/malformed/);
    expect(() => sanitizeSignedAiHeaders({ ...headers, 'x-passki-address': '0xdeadbeef' })).toThrow(/malformed/);
    expect(() => sanitizeSignedAiHeaders({ ...headers, 'x-passki-signature': 'not base64!' })).toThrow(/malformed/);
    expect(() => sanitizeSignedAiHeaders({ ...headers, 'x-passki-timestamp': 'yesterday' })).toThrow(/malformed/);
    const { 'x-passki-signature': _drop, ...missing } = headers;
    expect(() => sanitizeSignedAiHeaders(missing)).toThrow(/malformed/);
  });
});

describe('passki-agent CLI whoami / ai-usage outbound requests', () => {
  const CLI = join(import.meta.dir, 'cli.ts');
  const dir = mkdtempSync(join(tmpdir(), 'passki-agent-outbound-'));
  const seen: Array<{ path: string; headers: Record<string, string> }> = [];
  let server: ReturnType<typeof Bun.serve>;
  let api = '';

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        seen.push({ path: u.pathname + u.search, headers: Object.fromEntries(req.headers) });
        return Response.json({ ok: true, path: u.pathname });
      },
    });
    api = 'http://127.0.0.1:' + server.port;
  });
  afterAll(() => { server.stop(true); rmSync(dir, { recursive: true, force: true }); });

  async function run(args: string[], apiBase = api) {
    const p = Bun.spawn([process.execPath, CLI, ...args], {
      env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: apiBase, PASSKI_AGENT_KEY: '' }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  }

  function namedKey(label: string, patch: Record<string, unknown> = {}): string {
    const agent = PasskiAgent.generate();
    const file = join(dir, label + '.json');
    writeFileSync(file, JSON.stringify({ ...agent.toKeyFile(), name: label, ...patch }), { mode: 0o600 });
    return file;
  }

  test('whoami looks up passki.eth and other-parent names at the expected paths', async () => {
    namedKey('zq-out-a');
    namedKey('zq-out-b', { parent: 'whelm.eth', fullName: 'zq-out-b.whelm.eth' });
    seen.length = 0;
    const a = await run(['whoami', 'zq-out-a']);
    expect(a.code).toBe(0);
    expect(JSON.parse(a.out)).toMatchObject({ name: 'zq-out-a.passki.eth', live: { ok: true } });
    const b = await run(['whoami', 'zq-out-b']);
    expect(b.code).toBe(0);
    expect(seen.map((s) => s.path)).toEqual(['/api/pq/name/zq-out-a', '/api/ens/profile/zq-out-b?parent=whelm.eth']);
  });

  test('whoami refuses a key file whose stored name is not a valid label, without any request', async () => {
    const file = namedKey('zq-out-bad');
    const key = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...key, name: 'zq/secret?x=' }));
    seen.length = 0;
    const r = await run(['whoami', file]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/invalid|Invalid/);
    expect(seen).toEqual([]);
  });

  test('whoami refuses a non-http(s) API base', async () => {
    namedKey('zq-out-c');
    seen.length = 0;
    const r = await run(['whoami', 'zq-out-c'], 'file:///tmp');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/http/);
    expect(seen).toEqual([]);
  });

  test('ai-usage sends sanitized signed headers for the named agent', async () => {
    namedKey('zq-out-ai');
    seen.length = 0;
    const r = await run(['ai-usage', 'zq-out-ai']);
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe('/api/ai/v1/usage');
    expect(seen[0]!.headers['x-passki-name']).toBe('zq-out-ai');
    expect(seen[0]!.headers['x-passki-address']).toMatch(/^0x[0-9a-f]{64}$/);
    expect(seen[0]!.headers['x-passki-signature']).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
  });

  test('ai-usage refuses a non-http(s) API base before sending', async () => {
    namedKey('zq-out-ai2');
    const r = await run(['ai-usage', 'zq-out-ai2'], 'ftp://example.com');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/http/);
  });

  test('mandate sanitizers rebuild check fields and refuse traversal', () => {
    expect(sanitizeMandateAmount('4000')).toBe('4000');
    expect(sanitizeMandateAmount('0')).toBeNull();
    expect(sanitizeMandatePayee('Brando.passki.eth')).toBe('brando.passki.eth');
    expect(sanitizeMandatePayee('../etc/passwd')).toBeNull();
    expect(sanitizeMandateAsset('USDC')).toBe('USDC');
    expect(sanitizeMandateAsset('ETH')).toBeNull();
    expect(sanitizeMandateCategory('call')).toBe('call');
    expect(sanitizeMandateCategory('inbox')).toBe('inbox');
    expect(sanitizeMandateCategory('wire')).toBeNull();
    expect(buildMandateAgentUrl('https://passki.xyz', 'juno-agent.passki.eth')).toBe('https://passki.xyz/api/mandates/agent/juno-agent');
    expect(buildMandateAgentUrl('https://passki.xyz', '../x')).toBeNull();
    expect(buildMandateCheckUrl('https://passki.xyz/')).toBe('https://passki.xyz/api/mandates/check');
  });
});
