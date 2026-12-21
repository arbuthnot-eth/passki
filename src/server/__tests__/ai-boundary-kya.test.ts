import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import { createMemoryNonceConsumer, signHttpRequestRfc9421 } from '../../../packages/passki-agent/src/rfc9421.js';
import { evaluateAiBoundary, withAiBoundaryKya, type AiBoundaryDeps } from '../ai-boundary-kya.js';
import { handleModelsRequest } from '../web4-open-models.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'juno-agent', parent: 'passki.eth' });
const MODELS = 'https://passki.xyz/api/ai/v1/models';
const CHAT = 'https://passki.xyz/api/ai/v1/chat/completions';

const deps = (): AiBoundaryDeps => ({
  kya: {
    resolvePublicKey: async (keyid: string) => (keyid === 'https://passki.xyz/api/pq/name/juno-agent.passki.eth' ? { bound: true, pqAddress: agent.address } : { bound: false }),
    consumeNonce: createMemoryNonceConsumer(),
  },
  resolveName: async (label: string) => (label === 'juno-agent' ? [agent.address] : []),
});

function rfc9421(method: string, url: string, body: string | null = null) {
  return signHttpRequestRfc9421(agent, { method, url, body }).headers;
}

const ok = async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('GET /api/ai/v1/models catalog', () => {
  test('lists open-weight Workers AI models with $ pricing, payment requirements and KYA headers', async () => {
    const res = handleModelsRequest();
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.object).toBe('list');
    expect(body.data.length).toBeGreaterThanOrEqual(5);
    for (const m of body.data) {
      expect(m.passki.provider).toBe('cloudflare-workers-ai');
      expect(m.passki.pricing.priceUsdFormatted).toBe('$0.00');
    }
    expect(body.passki.pricing.priceUsdFormatted).toBe('$0.00');
    expect(body.passki.payment.required).toBe(false);
    expect(body.passki.payment.suipay).toBeDefined();
    expect(body.passki.payment.x402).toBeDefined();
    expect(body.passki.kya.responseHeaders).toContain('X-Passki-KYA-Decision');
    expect(body.passki.kya.responseHeaders).toContain('X-Passki-KYA-Agent');
    expect(body.passki.kya.responseHeaders).toContain('X-Passki-KYA-Risk-Score');
    expect(body.passki.kya.strict.header).toBe('X-Passki-Require-KYA');
    expect(body.passki.kya.supportedRequestHeaders).toContain('Signature-Input');
  });
});

describe('/api/ai/v1 boundary KYA policy', () => {
  test('unsigned caller: served as before, enriched with KYA headers', async () => {
    const req = new Request(MODELS, { headers: { 'user-agent': 'curl/8.5.0' } });
    const res = await withAiBoundaryKya(req, deps(), ok);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(['allow', 'step_up', 'challenge']).toContain(res.headers.get('x-passki-kya-decision')!);
    expect(res.headers.get('x-passki-kya-agent')).toBe('undeclared');
    const risk = Number(res.headers.get('x-passki-kya-risk-score'));
    expect(risk).toBeGreaterThanOrEqual(0);
    expect(risk).toBeLessThanOrEqual(100);
    expect(res.headers.get('x-passki-kya-posture')).toBeTruthy();
  });

  test('strict mode: unsigned caller gets a 401 KYA challenge', async () => {
    let called = false;
    const req = new Request(CHAT, { method: 'POST', headers: { 'content-type': 'application/json', 'x-passki-require-kya': 'strict' }, body: '{"model":"llama-3.1-8b","messages":[]}' });
    const res = await withAiBoundaryKya(req, deps(), async () => { called = true; return ok(); });
    expect(called).toBe(false);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('ML-DSA-65');
    expect(res.headers.get('x-passki-kya-agent')).toBe('undeclared');
    const body = await res.json() as any;
    expect(body.error.type).toBe('kya_required');
    expect(body.challenge.rfc9421.tag).toBe('passki-kya-v1');
  });

  test('strict mode: valid RFC 9421 ML-DSA-65 signature is allowed and names the palias', async () => {
    const body = '{"model":"llama-3.1-8b","messages":[{"role":"user","content":"hi"}]}';
    const req = new Request(CHAT, { method: 'POST', headers: { 'content-type': 'application/json', 'x-passki-require-kya': 'strict', ...rfc9421('POST', CHAT, body) }, body });
    let seenBody = '';
    const res = await withAiBoundaryKya(req, deps(), async () => { seenBody = await req.text(); return ok(); });
    expect(res.status).toBe(200);
    expect(seenBody).toBe(body);
    expect(res.headers.get('x-passki-kya-decision')).toBe('allow');
    expect(res.headers.get('x-passki-kya-agent')).toBe('juno-agent.passki.eth');
    expect(res.headers.get('x-passki-kya-risk-score')).toBe('0');
    expect(res.headers.get('x-passki-kya-posture')).toBe('declared_verified');
  });

  test('strict mode: valid native X-Passki ML-DSA-65 request signature is allowed', async () => {
    const body = '{"model":"llama-3.1-8b","messages":[{"role":"user","content":"hi"}]}';
    const h = await agent.aiHeaders(body);
    const req = new Request(CHAT, { method: 'POST', headers: { 'content-type': 'application/json', 'x-passki-require-kya': 'strict', ...h }, body });
    const res = await withAiBoundaryKya(req, deps(), ok);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-passki-kya-decision')).toBe('allow');
    expect(res.headers.get('x-passki-kya-agent')).toBe('juno-agent.passki.eth');
  });

  test('declared but invalid RFC 9421: reported as deny; refused only in strict mode', async () => {
    const forged = { ...rfc9421('GET', MODELS), signature: 'passki=:' + 'A'.repeat(88) + ':' };
    const loose = await withAiBoundaryKya(new Request(MODELS, { headers: forged }), deps(), ok);
    expect(loose.status).toBe(200);
    expect(loose.headers.get('x-passki-kya-decision')).toBe('deny');
    expect(loose.headers.get('x-passki-kya-posture')).toBe('declared_unverified');
    const strict = await withAiBoundaryKya(new Request(MODELS, { headers: { ...forged, 'x-passki-require-kya': 'strict' } }), deps(), ok);
    expect(strict.status).toBe(403);
    expect(strict.headers.get('x-passki-kya-decision')).toBe('deny');
  });

  test('tampered POST body breaks the RFC 9421 content digest', async () => {
    const signed = '{"a":1}';
    const o = await evaluateAiBoundary(new Request(CHAT, { method: 'POST', headers: { 'x-passki-require-kya': 'strict', ...rfc9421('POST', CHAT, signed) }, body: '{"a":2}' }), '{"a":2}', deps());
    expect(o.posture).toBe('declared_unverified');
    expect(o.block?.status).toBe(403);
  });

  test('invalid native X-Passki signature keeps existing gateway behavior unless strict', async () => {
    const h = { 'x-passki-name': 'juno-agent', 'x-passki-address': agent.address, 'x-passki-timestamp': String(Date.now()), 'x-passki-signature': 'AAAA' };
    const loose = await withAiBoundaryKya(new Request(MODELS, { headers: h }), deps(), async () => new Response('gateway', { status: 401 }));
    expect(loose.status).toBe(401);
    expect(await loose.text()).toBe('gateway');
    expect(loose.headers.get('x-passki-kya-decision')).toBe('deny');
    const strict = await withAiBoundaryKya(new Request(MODELS, { headers: { ...h, 'x-passki-require-kya': 'strict' } }), deps(), ok);
    expect(strict.status).toBe(403);
  });
});
