import { describe, expect, mock, test } from 'bun:test';

// The metering DO is replaced by an in-memory stand-in built on the same pure
// rules, passed in as the handler's agent lookup (no mock of 'agents').
mock.module('cloudflare:workers', () => ({ DurableObject: class {} }));
const metering = await import('../../../src/server/ai-metering.js');
const { reserveTokens, settleTokens, estimateCallTokens, chargedTokens, parseSignedHeaders, resolveAiCaps, utcDay } = metering;

class FakeAiAgent {
  usage: { day: string; tokens: number } | null = null;
  sigs = new Set<string>();
  receipts: unknown[] = [];
  async reserve(tokens: number, cap: number, sig?: string) {
    if (sig && this.sigs.has(sig)) return { ok: false, reason: 'replay', usedToday: this.usage?.tokens ?? 0, cap };
    const r = reserveTokens(this.usage, utcDay(), tokens, cap);
    if (!r.ok) return { ok: false, reason: 'cap', usedToday: r.next.tokens, cap };
    this.usage = r.next;
    if (sig) this.sigs.add(sig);
    return { ok: true, usedToday: r.next.tokens, cap };
  }
  async settle(reserved: number, charged: number, receipt?: unknown) {
    this.usage = settleTokens(this.usage, utcDay(), reserved, charged);
    if (receipt) this.receipts.push(receipt);
    return { usedToday: this.usage.tokens };
  }
  async refund(reserved: number) { await this.settle(reserved, 0); }
  async usage_() { return null; }
}
const agents = new Map<string, FakeAiAgent>();
const lookup = async (_ns: unknown, name: string) => {
  if (!agents.has(name)) agents.set(name, new FakeAiAgent());
  return agents.get(name)! as never;
};

const { handleChatCompletionsRequest, resolveWeb4Auth, planChat } = await import('../../../src/server/web4-open-models.js');
const { PasskiAgent } = await import('./index.js');

function namedAgent(label: string) {
  const a = PasskiAgent.generate();
  (a as unknown as { name: string }).name = label;
  return a;
}

function env(over: Record<string, unknown> = {}) {
  let calls = 0;
  return {
    calls: () => calls,
    AI: {
      async run() {
        calls++;
        return { response: 'hello from the model', usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } };
      },
    },
    PASSKI_AI_AGENT: {} as never,
    CF_IP_SALT: 'test',
    ...over,
  };
}

const body = (content = 'hi', extra: Record<string, unknown> = {}) =>
  JSON.stringify({ model: 'llama-3.1-8b', passki_tools: false, max_tokens: 100, messages: [{ role: 'user', content }], ...extra });

const post = (b: string, headers: Record<string, string> = {}, ip = '203.0.113.7') =>
  new Request('https://passki.test/api/ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers },
    body: b,
  });

describe('metering rules', () => {
  test('reserve accumulates, refuses past cap without consuming, resets daily', () => {
    let s = reserveTokens(null, '2026-12-10', 600, 1000);
    expect(s).toEqual({ ok: true, next: { day: '2026-12-10', tokens: 600 } });
    const over = reserveTokens(s.next, '2026-12-10', 500, 1000);
    expect(over.ok).toBe(false);
    expect(over.next.tokens).toBe(600);
    expect(reserveTokens(s.next, '2026-12-11', 1000, 1000).ok).toBe(true);
    expect(() => reserveTokens(null, '2026-12-10', -1, 1000)).toThrow();
    expect(() => reserveTokens(null, '2026-12-10', 1.5, 1000)).toThrow();
  });

  test('settle swaps the reservation for the real count, and drops yesterday', () => {
    expect(settleTokens({ day: 'd', tokens: 900 }, 'd', 800, 50)).toEqual({ day: 'd', tokens: 150 });
    expect(settleTokens({ day: 'd', tokens: 100 }, 'd', 800, 0)).toEqual({ day: 'd', tokens: 0 });
    expect(settleTokens({ day: 'old', tokens: 900 }, 'new', 800, 50)).toEqual({ day: 'new', tokens: 0 });
  });

  test('estimate is an upper bound and doubles with tools', () => {
    expect(estimateCallTokens(300, 100, false)).toBe(200);
    expect(estimateCallTokens(300, 100, true)).toBe(2 * 200 + 3000);
  });

  test('missing usage charges the full reservation', () => {
    expect(chargedTokens(0, 900)).toBe(900);
    expect(chargedTokens(Number.NaN, 900)).toBe(900);
    expect(chargedTokens(42.2, 900)).toBe(43);
  });

  test('caps come from env when valid', () => {
    expect(resolveAiCaps({ AI_DAILY_TOKENS_ANON: '5', AI_DAILY_TOKENS_NAMED: 'x', AI_DAILY_TOKENS_GLOBAL: '-3' }))
      .toEqual({ anonTokensPerDay: 5, namedTokensPerDay: 200_000, globalTokensPerDay: 3_000_000 });
  });

  test('signed headers: all or nothing, fresh timestamp, valid address', () => {
    const now = 1_765_400_000_000;
    const addr = '0x' + 'ab'.repeat(32);
    const h = (o: Record<string, string>) => new Headers(o);
    expect(parseSignedHeaders(h({}), now).kind).toBe('none');
    expect(parseSignedHeaders(h({ 'x-passki-name': 'scout' }), now).kind).toBe('invalid');
    const ok = { 'x-passki-name': 'Scout.passki.eth', 'x-passki-address': addr, 'x-passki-timestamp': String(now), 'x-passki-signature': 's' };
    expect(parseSignedHeaders(h(ok), now)).toEqual({ kind: 'signed', label: 'scout', address: addr, timestampMs: now, signature: 's' });
    expect(parseSignedHeaders(h({ ...ok, 'x-passki-timestamp': String(now - 6 * 60_000) }), now).kind).toBe('invalid');
    expect(parseSignedHeaders(h({ ...ok, 'x-passki-address': '0x12' }), now).kind).toBe('invalid');
  });
});

describe('planChat', () => {
  test('drops unknown roles and empty messages, clamps max_tokens', () => {
    const p = planChat({ model: 'nope', max_tokens: 99999, messages: [
      { role: 'function', content: 'x' }, { role: 'user', content: '  ' }, { role: 'user', content: 'hi' },
    ] } as never);
    expect(p.spec.id).toBe('deepseek-v4.1-flash-1214');
    expect(p.maxTokens).toBe(2048);
    expect(p.convo.map((m) => m.role)).toEqual(['system', 'user']);
  });
});

describe('signed auth', () => {
  test('a real ML-DSA-65 agent signature verifies when the address owns the name', async () => {
    const agent = namedAgent('scout');
    const b = body();
    const headers = new Headers(await agent.aiHeaders(b));
    const r = await resolveWeb4Auth(headers, b, async () => [agent.address]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.auth.verifiedHandle).toBe('scout.passki.eth');
      expect(r.auth.postQuantum).toBe(true);
    }
  });

  test('rejects a signature over a different body', async () => {
    const agent = namedAgent('scout');
    const headers = new Headers(await agent.aiHeaders(body('one')));
    const r = await resolveWeb4Auth(headers, body('two'), async () => [agent.address]);
    expect(r).toMatchObject({ ok: false, status: 401 });
  });

  test('rejects an address that does not own the name', async () => {
    const agent = namedAgent('scout');
    const b = body();
    const r = await resolveWeb4Auth(new Headers(await agent.aiHeaders(b)), b, async () => ['0x' + '11'.repeat(32)]);
    expect(r).toMatchObject({ ok: false, status: 401 });
  });
});

describe('chat completions handler', () => {
  test('anonymous call runs, is metered per IP and gets a receipt', async () => {
    agents.clear();
    const e = env();
    const res = await handleChatCompletionsRequest(post(body()), e as never, async () => [], lookup);
    expect(res.status).toBe(200);
    const data = await res.json() as { passki: { quota: { scope: string; usedToday: number }; receipt: { chargedTokens: number } } };
    expect(data.passki.quota.scope).toBe('ip');
    expect(data.passki.receipt.chargedTokens).toBe(50);
    expect(data.passki.quota.usedToday).toBe(50); // settled to the real count, not the estimate
    expect(agents.get('global')!.usage!.tokens).toBe(50);
  });

  test('the anonymous daily cap is enforced and the model is not called', async () => {
    agents.clear();
    const e = env({ AI_DAILY_TOKENS_ANON: '400' });
    expect((await handleChatCompletionsRequest(post(body()), e as never, async () => [], lookup)).status).toBe(200);
    // used 50; the next estimate (~1000 incl. system prompt) no longer fits under 400 → 400 too big up front
    const big = await handleChatCompletionsRequest(post(body('x', { max_tokens: 2048 })), e as never, async () => [], lookup);
    expect(big.status).toBe(400);
    expect(e.calls()).toBe(1);
  });

  test('cap reached returns 429 with reset time', async () => {
    agents.clear();
    const e = env({ AI_DAILY_TOKENS_ANON: '1200' });
    const first = planChat(JSON.parse(body()) as never);
    const est = estimateCallTokens(first.promptChars, first.maxTokens, first.toolsEnabled);
    expect(est).toBeLessThan(1200);
    // Fill the bucket so the next estimate can't fit.
    for (let i = 0; i < 30; i++) {
      const r = await handleChatCompletionsRequest(post(body()), e as never, async () => [], lookup);
      if (r.status === 429) {
        const err = await r.json() as { error: { type: string; resetsAt: string } };
        expect(err.error.type).toBe('rate_limit_error');
        expect(err.error.resetsAt).toMatch(/T00:00:00/);
        return;
      }
    }
    throw new Error('cap never reached');
  });

  test('signed agent is metered under its name; a replayed signature is refused', async () => {
    agents.clear();
    const e = env();
    const agent = namedAgent('scout');
    const b = body();
    const headers = await agent.aiHeaders(b);
    const resolve = async () => [agent.address];
    const ok = await handleChatCompletionsRequest(post(b, headers), e as never, resolve, lookup);
    expect(ok.status).toBe(200);
    const data = await ok.json() as { passki: { quota: { scope: string }; verifiedHandle: string; postQuantum: boolean } };
    expect(data.passki.quota.scope).toBe('name');
    expect(data.passki.verifiedHandle).toBe('scout.passki.eth');
    expect(data.passki.postQuantum).toBe(true);
    expect(agents.has('name:scout')).toBe(true);
    const again = await handleChatCompletionsRequest(post(b, headers), e as never, resolve, lookup);
    expect(again.status).toBe(409);
    expect(e.calls()).toBe(1);
  });

  test('a bad signature is a 401, never a silent downgrade to anonymous', async () => {
    agents.clear();
    const e = env();
    const agent = namedAgent('scout');
    const headers = await agent.aiHeaders(body('signed this'));
    const res = await handleChatCompletionsRequest(post(body('sent this'), headers), e as never, async () => [agent.address], lookup);
    expect(res.status).toBe(401);
    expect(e.calls()).toBe(0);
  });

  test('a failed model call refunds both buckets', async () => {
    agents.clear();
    const e = env({ AI: { async run() { throw new Error('boom'); } } });
    const res = await handleChatCompletionsRequest(post(body()), e as never, async () => [], lookup);
    expect(res.status).toBe(502);
    for (const a of agents.values()) expect(a.usage!.tokens).toBe(0);
  });

  test('fails closed without the metering binding', async () => {
    const res = await handleChatCompletionsRequest(post(body()), { AI: env().AI } as never, async () => [], lookup);
    expect(res.status).toBe(503);
  });
});
