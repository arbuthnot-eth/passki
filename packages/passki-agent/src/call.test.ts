import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { callCallableName } from './call.js';

const BRANDO = '0x' + 'c1'.repeat(32);

function challenge() {
  return {
    x402Version: 2,
    accepts: [{
      scheme: 'exact', network: 'sui:mainnet', amount: '10000000', asset: '0x2::sui::SUI', payTo: BRANDO,
      extra: { palias: 'brando.passki.eth', payeeBinding: { palias: 'brando.passki.eth', resolve: 'https://passki.xyz/api/agent/resolve/brando', spec: 'passki-palias-v1' } },
    }],
    extensions: { bazaar: { info: { input: { type: 'http', method: 'POST' } } } },
  };
}

describe('passki-agent call', () => {
  test('verifies the payee before paying and refuses a mismatched payTo', async () => {
    const agent = PasskiAgent.generate();
    let paid = 0;
    const f: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/agent/resolve/')) {
        return new Response(JSON.stringify({ ok: true, ensName: 'brando.passki.eth', chains: { sui: '0x' + 'dd'.repeat(32) } }), { headers: { 'content-type': 'application/json' } });
      }
      if (!init?.headers || !(init.headers as Record<string, string>)['payment-signature'] && !(init.headers instanceof Headers && init.headers.get('payment-signature'))) {
        return new Response(JSON.stringify(challenge()), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': btoa(JSON.stringify(challenge())) } });
      }
      paid += 1;
      return new Response(JSON.stringify({ result: { answer: 'no' } }), { status: 200 });
    };
    await expect(callCallableName(agent, 'brando', { prompt: 'hi' }, {
      fetch: f, api: 'https://passki.xyz', pay: async () => { paid += 1; return 'DIGEST'; },
    })).rejects.toThrow(/payee/i);
    expect(paid).toBe(0);
  });

  test('pays only after the palias payTo matches, then returns the result', async () => {
    const agent = PasskiAgent.generate();
    let paid = 0;
    const f: typeof fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/api/agent/resolve/')) {
        return new Response(JSON.stringify({ ok: true, ensName: 'brando.passki.eth', chains: { sui: BRANDO } }), { headers: { 'content-type': 'application/json' } });
      }
      const headers = new Headers(init?.headers);
      if (!headers.get('payment-signature')) {
        return new Response(JSON.stringify(challenge()), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': btoa(JSON.stringify(challenge())) } });
      }
      return new Response(JSON.stringify({ result: { answer: 'hello' }, receipt: { digest: 'DIGEST', signature: 'ab' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const r = await callCallableName(agent, 'brando', { prompt: 'hi' }, {
      fetch: f, api: 'https://passki.xyz', pay: async () => { paid += 1; return 'DIGESTDIGESTDIGESTDIGESTDIGESTDIGEST12'; },
    });
    expect(paid).toBe(1);
    expect(r.status).toBe(200);
    expect((r.data as { result: { answer: string } }).result.answer).toBe('hello');
  });
});
