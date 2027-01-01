import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../packages/passki-agent/src/index.js';
import { buildPasskiLoginMessage } from '../passki-login-message.js';
import { encodeLicensePayment } from './creator-license.js';
import {
  CALLABLE_SEEDS,
  handleCallRequest,
  handleCallSchema,
  handleCallableConfigGet,
  handleCallableConfigPut,
  listCallableNames,
  publicCallableSchema,
  type CallableStore,
} from './callable-names.js';
import { assertPublicHttpsUrl, isBlockedIp } from './callable-ssrf.js';
import { capabilityIndex } from './capabilities.js';
import { renderHandleProfileHtml, renderLlmsTxt, type HandleProfileData } from './handle-profile.js';
import { handlePasskiGrpc, PASSKI_GRPC_PREFIX } from './passki-grpc.js';
import { decodeCallResponse, encodeCallRequest } from './passki-grpc-proto.js';
import { buildGrpcWebFrame, parseGrpcWebFrames, parseGrpcWebTrailers } from './grpc-web.js';
import { renderCallableSettingsHtml } from './callable-names-page.js';

const OWNER = '0x' + 'c1'.repeat(32);
const PAYER = '0x' + 'aa'.repeat(32);
const NOW = Date.UTC(2026, 11, 11, 4, 0, 0);
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const SUI = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
const SECRET = 'test-callable-receipt-secret';

function memoryStore(): CallableStore & { configs: Map<string, unknown>; claimed: Set<string> } {
  const configs = new Map<string, unknown>();
  const claimed = new Set<string>();
  const nonces = new Map<string, number>();
  return {
    configs,
    claimed,
    async getConfig(label) { return (configs.get(label) as never) ?? null; },
    async putConfig(label, config) { configs.set(label, config); },
    async claim(label, digest) {
      const key = label + ':' + digest;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    async issueNonce(label, nonce, exp) { nonces.set(label + ':' + nonce, exp); },
    async consumeNonce(label, nonce, now) {
      const exp = nonces.get(label + ':' + nonce);
      if (exp == null || exp < now) return false;
      nonces.delete(label + ':' + nonce);
      return true;
    },
    async listEnabled() {
      return [...configs.entries()].filter(([, c]) => (c as { enabled?: boolean }).enabled !== false).map(([label]) => label);
    },
  };
}

const tx = (over: Record<string, unknown> = {}) => ({
  digest: DIGEST,
  sender: PAYER,
  success: true,
  timestampMs: NOW - 60_000,
  balanceChanges: [
    { owner: OWNER, coinType: SUI, amount: 10_000_000n },
    { owner: PAYER, coinType: SUI, amount: -12_000_000n },
  ],
  ...over,
});

const env = { CF_HMAC_SECRET: SECRET };
const deps = (store: CallableStore, facts: ReturnType<typeof tx> | null = tx()) => ({
  store,
  resolveName: async (label: string) => (label === 'brando' || label === 'scout' ? [OWNER] : []),
  fetchTx: async () => facts,
  now: () => NOW,
  answerAi: async (_model: string, system: string, prompt: string) => `agent:${system.slice(0, 12)}:${prompt}`,
  fetchForward: async () => ({ ok: true as const, status: 200, body: { echoed: true } }),
});

describe('callable name seeds and schema', () => {
  test('brando is seeded as an ai handler with a small price, no secrets', () => {
    const seed = CALLABLE_SEEDS.brando;
    expect(seed).toBeDefined();
    expect(seed!.handler).toBe('ai');
    expect(seed!.priceUsdcMicros).toBeGreaterThan(0);
    expect(seed!.priceUsdcMicros).toBeLessThanOrEqual(10_000);
    expect(JSON.stringify(seed)).not.toMatch(/PRIVATE_KEY|api[_-]?key|secret/i);
    const schema = publicCallableSchema('brando', seed!);
    expect(schema.name).toBe('brando.passki.eth');
    expect(schema.call).toBe('https://passki.xyz/call/brando');
    expect(schema.input).toBeDefined();
    expect(schema.output).toBeDefined();
  });
});

describe('GET/POST /call/:name', () => {
  test('GET returns the public schema for the seeded brando name', async () => {
    const store = memoryStore();
    const res = await handleCallSchema(new Request('https://passki.xyz/call/brando'), 'brando', env, deps(store));
    expect(res.status).toBe(200);
    const body = await res.json() as { name: string; handler: string; priceUsdcMicros: number };
    expect(body).toMatchObject({ name: 'brando.passki.eth', handler: 'ai' });
    expect(body.priceUsdcMicros).toBe(CALLABLE_SEEDS.brando!.priceUsdcMicros);
  });

  test('unpaid POST returns 402 with bazaar metadata and payeeBinding to that palias', async () => {
    const store = memoryStore();
    const res = await handleCallRequest(
      new Request('https://passki.xyz/call/brando', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hello' }) }),
      'brando', env, deps(store),
    );
    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBeTruthy();
    const body = await res.json() as {
      accepts: Array<{ payTo: string; extra: { palias: string; payeeBinding: { palias: string } } }>;
      extensions: { bazaar: unknown };
    };
    expect(body.extensions.bazaar).toBeDefined();
    expect(body.accepts[0]!.payTo).toBe(OWNER);
    expect(body.accepts[0]!.extra.palias).toBe('brando.passki.eth');
    expect(body.accepts[0]!.extra.payeeBinding.palias).toBe('brando.passki.eth');
    expect(res.headers.get('www-authenticate') || '').toMatch(/Payment/i);
  });

  test('paid SUI x402 call runs the ai handler and returns a signed receipt; replay is refused', async () => {
    const store = memoryStore();
    const headers = { 'content-type': 'application/json', 'payment-signature': encodeLicensePayment(DIGEST) };
    const req = () => new Request('https://passki.xyz/call/brando', { method: 'POST', headers, body: JSON.stringify({ prompt: 'hello' }) });
    const ok = await handleCallRequest(req(), 'brando', env, deps(store));
    expect(ok.status).toBe(200);
    const body = await ok.json() as { result: { answer: string }; receipt: { digest: string; name: string; signature: string; payTo: string } };
    expect(body.result.answer).toContain('hello');
    expect(body.receipt.digest).toBe(DIGEST);
    expect(body.receipt.name).toBe('brando.passki.eth');
    expect(body.receipt.payTo).toBe(OWNER);
    expect(body.receipt.signature).toMatch(/^[0-9a-f]{64}$/);
    const again = await handleCallRequest(req(), 'brando', env, deps(store));
    expect(again.status).toBe(409);
  });

  test('static handler returns fixed content after payment', async () => {
    const store = memoryStore();
    await store.putConfig('scout', {
      enabled: true,
      description: 'Scout card',
      priceMist: 10_000_000,
      priceUsdcMicros: 0,
      handler: 'static',
      staticContent: { hello: 'world' },
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
    });
    const res = await handleCallRequest(
      new Request('https://passki.xyz/call/scout', { method: 'POST', headers: { 'content-type': 'application/json', 'payment-signature': encodeLicensePayment(DIGEST) }, body: '{}' }),
      'scout', env, deps(store),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { result: { hello: string } }).result.hello).toBe('world');
  });
});

describe('owner config auth', () => {
  test('unsigned config writes are refused; passkey login for that name can save', async () => {
    const store = memoryStore();
    const denied = await handleCallableConfigPut(
      new Request('https://passki.xyz/api/call/brando/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: 'nope' }) }),
      'brando', env, deps(store),
    );
    expect(denied.status).toBe(401);

    const agent = PasskiAgent.generate();
    const nonce = 'abc123nonce';
    await store.issueNonce('brando', nonce, NOW + 60_000);
    const issuedAt = new Date(NOW).toISOString();
    const expirationTime = new Date(NOW + 10 * 60_000).toISOString();
    const message = buildPasskiLoginMessage({
      domain: 'passki.xyz', name: 'brando.passki.eth', address: agent.address,
      uri: 'https://passki.xyz', nonce, issuedAt, expirationTime,
    });
    const { signature } = agent.signPersonalMessage(message);
    const owners = { resolveName: async (label: string) => (label === 'brando' ? [agent.address] : []) };
    const saved = await handleCallableConfigPut(
      new Request('https://passki.xyz/api/call/brando/config', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          message, signature, nonce,
          config: {
            enabled: true, description: 'Ask brando', priceUsdcMicros: 5000, priceMist: 10_000_000,
            handler: 'static', staticContent: { ok: true },
            inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
          },
        }),
      }),
      'brando', env, { ...deps(store), ...owners },
    );
    expect(saved.status).toBe(200);
    const got = await handleCallableConfigGet(new Request('https://passki.xyz/api/call/brando/config'), 'brando', env, deps(store));
    expect(((await got.json()) as { description: string }).description).toBe('Ask brando');
  });
});

describe('SSRF guard for forward handlers', () => {
  test('blocks private, loopback, link-local and non-https targets', async () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('10.0.0.1')).toBe(true);
    expect(isBlockedIp('192.168.1.1')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('8.8.8.8')).toBe(false);
    expect((await assertPublicHttpsUrl('http://example.com/hook')).ok).toBe(false);
    expect((await assertPublicHttpsUrl('https://127.0.0.1/hook')).ok).toBe(false);
    expect((await assertPublicHttpsUrl('https://localhost/hook')).ok).toBe(false);
    expect((await assertPublicHttpsUrl('https://example.com/hook', { resolve: async () => ['1.1.1.1'] })).ok).toBe(true);
    expect((await assertPublicHttpsUrl('https://evil.example/hook', { resolve: async () => ['10.1.2.3'] })).ok).toBe(false);
  });
});

describe('discovery surfaces', () => {
  test('capabilities index, llms.txt and handle profile list callable names', async () => {
    const store = memoryStore();
    const names = await listCallableNames(store);
    expect(names.some((n) => n.label === 'brando')).toBe(true);
    const index = capabilityIndex(names);
    expect(index.callableNames?.some((n: { label: string }) => n.label === 'brando')).toBe(true);
    expect(index.capabilities.some((c) => c.id === 'x402.callable-names')).toBe(true);

    const llms = renderLlmsTxt(names);
    expect(llms).toContain('/call/brando');
    expect(llms).toContain('Callable names');

    const profile: HandleProfileData = {
      label: 'brando', ensName: 'brando.passki.eth', suinsName: 'brando.sui', registered: true,
      suiAddress: OWNER, ethAddress: null, solAddress: null, btcAddress: null, tronAddress: null,
      xHandle: null, paidInbox: 'brando@passki.xyz', url: 'https://passki.xyz/u/brando', roster: ['brando'],
      chains: [],
    };
    const html = renderHandleProfileHtml(profile, null, { callable: names.find((n) => n.label === 'brando') });
    expect(html).toContain('/call/brando');
    expect(html).toContain('Call this name');
  });

  test('owner settings page uses the current black, silver, white and pink style', () => {
    const html = renderCallableSettingsHtml('brando');
    expect(html).toContain('brando.passki.eth');
    expect(html).toContain('#f29bd4');
    expect(html).toContain('#c4278a');
    expect(html).toContain('#0b090b');
    expect(html).toContain('login.js');
    expect(html).not.toContain('#627eea');
    expect(html).not.toContain('#7c3aed');
  });
});

describe('gRPC Call', () => {
  test('Call returns a payment challenge when unpaid', async () => {
    const store = memoryStore();
    const payload = encodeCallRequest({ name: 'brando', inputJson: '{"prompt":"hi"}', paymentSignature: '', authorization: '' });
    const req = new Request(`https://passki.xyz${PASSKI_GRPC_PREFIX}/Call`, {
      method: 'POST', headers: { 'content-type': 'application/grpc-web+proto' }, body: buildGrpcWebFrame(payload),
    });
    const res = await handlePasskiGrpc(req, {
      resolveName: async () => [OWNER],
      callName: async (r) => {
        const http = await handleCallRequest(
          new Request('https://passki.xyz/call/' + r.name, { method: 'POST', headers: { 'content-type': 'application/json' }, body: r.inputJson || '{}' }),
          r.name, env, deps(store),
        );
        return { status: http.status, body: await http.text() };
      },
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    const frames = parseGrpcWebFrames(buf);
    const data = frames.find((f) => !f.trailer)!;
    const trailer = frames.find((f) => f.trailer)!;
    expect(parseGrpcWebTrailers(trailer.payload).status).toBe(0);
    const decoded = decodeCallResponse(data.payload);
    expect(decoded.paymentRequired).toBe(true);
    expect(decoded.httpStatus).toBe(402);
    expect(decoded.challengeJson).toContain('brando.passki.eth');
  });
});
