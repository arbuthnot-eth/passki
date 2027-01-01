import { describe, expect, test } from 'bun:test';
import { assertPaymentWithinMandate, categoryForUrl, checkAgentMandate, fetchAgentMandate } from './mandate.js';

describe('agent spend mandate client', () => {
  test('maps Passki paid routes to mandate categories', () => {
    expect(categoryForUrl('https://passki.xyz/api/license/brando/ep-1-notes')).toBe('license');
    expect(categoryForUrl('https://passki.xyz/api/ai/v1/openrouter/chat/completions')).toBe('ai');
    expect(categoryForUrl('https://passki.xyz/call/brando')).toBe('call');
    expect(categoryForUrl('https://passki.xyz/api/email/bond/release')).toBe('inbox');
    expect(categoryForUrl('https://passki.xyz/pay/email/bond_abc')).toBe('inbox');
    expect(categoryForUrl('https://example.com/other')).toBeNull();
  });

  test('show and check talk to the mandate API, and pay refuses an off-list spend', async () => {
    const calls: { url: string; body?: unknown }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url).includes('/api/mandates/agent/')) {
        return Response.json({
          ok: true, agentPalias: 'juno-agent.passki.eth',
          mandate: {
            version: 'passki-spend-mandate/v1', ownerPalias: 'brando.passki.eth', agentPalias: 'juno-agent.passki.eth',
            agentKeyId: '0x' + 'ab'.repeat(32), asset: 'USDC', dailyCap: '10000', totalCap: '20000',
            allowedPayees: ['brando.passki.eth'], allowedCategories: ['ai'], expiresAt: '2027-06-01T00:00:00.000Z', nonce: 'abcdefghijklmnop',
          },
          status: 'active', spentTotal: '0', spentToday: '0',
        });
      }
      const body = JSON.parse(String(init?.body));
      if (body.payee !== 'brando.passki.eth') return Response.json({ ok: false, allowed: false, reason: 'payee_not_allowed', error: 'payee is not on this mandate' }, { status: 403 });
      return Response.json({ ok: true, allowed: true, remainingDaily: '6000', remainingTotal: '16000' });
    }) as unknown as typeof fetch;

    const shown = await fetchAgentMandate('juno-agent', { fetch: f, api: 'https://passki.xyz' });
    expect(shown.mandate?.dailyCap).toBe('10000');
    const ok = await checkAgentMandate({ agentPalias: 'juno-agent', asset: 'USDC', amount: '4000', payee: 'brando.passki.eth', category: 'ai' }, { fetch: f });
    expect(ok.allowed).toBe(true);
    await expect(assertPaymentWithinMandate(
      { fullName: 'juno-agent.passki.eth', address: '0x' + 'ab'.repeat(32) },
      { url: 'https://passki.xyz/api/ai/v1/openrouter/chat/completions', amount: 4000n, asset: 'USDC', payTo: 'evil.passki.eth' },
      { fetch: f },
    )).rejects.toThrow(/payee is not on this mandate/);
  });

  test('agents with no mandate may still pay', async () => {
    const f = (async () => Response.json({ ok: true, agentPalias: 'scout.passki.eth', mandate: null })) as unknown as typeof fetch;
    await assertPaymentWithinMandate(
      { fullName: 'scout.passki.eth', address: '0x' + '11'.repeat(32) },
      { url: 'https://passki.xyz/api/license/brando/x', amount: 1n, asset: 'SUI', payTo: '0x' + '22'.repeat(32) },
      { fetch: f },
    );
  });

  test('named agents whose parent is not passki.eth skip the mandate lookup', async () => {
    let called = 0;
    const f = (async () => { called++; return new Response('{}', { status: 402 }); }) as unknown as typeof fetch;
    await assertPaymentWithinMandate(
      { fullName: 'zq-x402-bot.whelm.eth', address: '0x' + '11'.repeat(32) },
      { url: 'https://api.test/x', amount: 10000n, asset: 'USDC', payTo: '0x' + '22'.repeat(32) },
      { fetch: f },
    );
    expect(called).toBe(0);
  });

  test('check rebuilds fields from allowlists and refuses traversal before sending', async () => {
    let called = 0;
    const f = (async () => { called++; return Response.json({ ok: true, allowed: true }); }) as unknown as typeof fetch;
    const bad = await checkAgentMandate({ agentPalias: 'juno-agent', asset: 'USDC', amount: '4000', payee: '../etc/passwd', category: 'ai' }, { fetch: f });
    expect(bad.allowed).toBe(false);
    expect(bad.error).toMatch(/invalid/);
    expect(called).toBe(0);
  });

  test('a 402 or non-mandate response is treated as no mandate', async () => {
    const f = (async () => new Response('{}', { status: 402 })) as unknown as typeof fetch;
    const view = await fetchAgentMandate('juno-agent.passki.eth', { fetch: f });
    expect(view.mandate).toBeNull();
    await assertPaymentWithinMandate(
      { fullName: 'juno-agent.passki.eth', address: '0x' + 'ab'.repeat(32) },
      { url: 'https://api.test/x', amount: 10000n, asset: 'USDC', payTo: '0x' + '22'.repeat(32) },
      { fetch: f },
    );
  });
});
