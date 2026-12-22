import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { kyaSigningFetch } from './kya-fetch.js';
import { verifyHttpRequestRfc9421 } from './rfc9421.js';

// A named agent proves who it is on paid requests, so sellers that reward declared agents (passki.xyz) can price it.

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'kya-fetch-bot', parent: 'passki.eth' });
const TARGET = 'https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';

function recorder() {
  const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
  const f = (async (input: any, init: RequestInit = {}) => {
    seen.push({ url: String(input), headers: new Headers(init.headers), body: typeof init.body === 'string' ? init.body : null });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return { seen, f };
}

const verify = (url: string, method: string, headers: Headers, body: string | null) =>
  verifyHttpRequestRfc9421({ method, url, headers, body }, { resolvePublicKey: async () => ({ bound: true, pqAddress: agent.address }) });

describe('kyaSigningFetch', () => {
  test('signs every request to the seller with a fresh, verifiable RFC 9421 signature', async () => {
    const r = recorder();
    const f = kyaSigningFetch(agent, TARGET, r.f);
    const body = JSON.stringify({ prompt: 'hi' });
    await f(TARGET, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    await f(TARGET, { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Payment x' } });
    expect(r.seen).toHaveLength(2);
    const inputs = r.seen.map((s) => s.headers.get('signature-input') ?? '');
    for (const i of inputs) { expect(i).toContain('kya-fetch-bot.passki.eth"'); expect(i).toContain('tag="passki-kya-v1"'); }
    expect(inputs[0]).not.toBe(inputs[1]); // a new nonce each time, so the paid retry isn't a replay
    for (const s of r.seen) {
      const v = await verify(s.url, 'POST', s.headers, s.body);
      expect(v.ok).toBe(true);
    }
    expect(r.seen[1]!.headers.get('authorization')).toBe('Payment x');
  });

  test('never signs requests to other hosts, such as chain reads', async () => {
    const r = recorder();
    await kyaSigningFetch(agent, TARGET, r.f)('https://graphql.mainnet.sui.io/graphql', { method: 'POST', body: '{}' });
    expect(r.seen[0]!.headers.has('signature')).toBe(false);
    expect(r.seen[0]!.headers.has('signature-input')).toBe(false);
  });

  test('an agent without a .passki.eth name sends requests unchanged', async () => {
    const r = recorder();
    await kyaSigningFetch(PasskiAgent.generate(), TARGET, r.f)(TARGET, { method: 'POST', body: '{}' });
    expect(r.seen[0]!.headers.has('signature')).toBe(false);
  });

  test('fetchWithSuiPay signs the request a named agent sends to the seller', async () => {
    const r = recorder();
    await agent.fetchWithSuiPay(TARGET, { method: 'POST', body: '{"prompt":"hi"}' }, { fetch: r.f, suipay: { grantId: '0x' + '11'.repeat(32) } });
    expect(r.seen[0]!.headers.has('signature-input')).toBe(true);
  });

  test('stealth payments are never signed, so they stay unlinked from the name', async () => {
    const r = recorder();
    await agent.fetchWithSuiPay(TARGET, { method: 'POST', body: '{}' }, { fetch: r.f, stealth: true, suipay: { grantId: '0x' + '11'.repeat(32) } }).catch(() => null);
    const toSeller = r.seen.filter((s) => s.url === TARGET);
    expect(toSeller.length).toBeGreaterThan(0);
    for (const s of toSeller) expect(s.headers.has('signature-input')).toBe(false);
  });

  test('kya: false turns signing off', async () => {
    const r = recorder();
    await agent.fetchWithSuiPay(TARGET, { method: 'POST', body: '{}' }, { fetch: r.f, kya: false, suipay: { grantId: '0x' + '11'.repeat(32) } });
    expect(r.seen[0]!.headers.has('signature-input')).toBe(false);
  });

  test('other sellers are not signed unless the agent asks, so its name stays with passki.xyz by default', async () => {
    const other = 'https://seller.example/api/pay';
    const r = recorder();
    await agent.fetchWithSuiPay(other, { method: 'POST', body: '{}' }, { fetch: r.f, suipay: { grantId: '0x' + '11'.repeat(32) } });
    expect(r.seen[0]!.headers.has('signature-input')).toBe(false);
    const r2 = recorder();
    await agent.fetchWithSuiPay(other, { method: 'POST', body: '{}' }, { fetch: r2.f, kya: true, suipay: { grantId: '0x' + '11'.repeat(32) } });
    expect(r2.seen[0]!.headers.has('signature-input')).toBe(true);
  });
});
