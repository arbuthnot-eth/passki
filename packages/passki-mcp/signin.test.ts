import { describe, expect, test } from 'bun:test';
import { TOOLS, createSignInChallenge, executeTool } from './index.mjs';

describe('@passki/mcp Sign in with Passki tools', () => {
  test('advertises challenge + verify tools', () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toContain('passki_sign_in_challenge');
    expect(names).toContain('passki_verify_sign_in');
    expect((TOOLS.find((t) => t.name === 'passki_verify_sign_in')!.inputSchema as { required: string[] }).required).toEqual(['message', 'signature', 'domain', 'nonce']);
  });

  test('challenge: normalized domain, 20-char nonce, clamped window', async () => {
    const c = createSignInChallenge({ domain: 'Example.COM', ttlSeconds: 5 }, 0);
    expect(c).toMatchObject({ domain: 'example.com', uri: 'https://example.com', issuedAt: new Date(0).toISOString(), expiresAt: new Date(30_000).toISOString() });
    expect(c.nonce).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(c.expect).toEqual({ domain: 'example.com', nonce: c.nonce });
    const viaTool = (await executeTool('passki_sign_in_challenge', { domain: 'api.example.com' })) as { nonce: string };
    expect(viaTool.nonce).not.toBe(c.nonce);
    await expect(executeTool('passki_sign_in_challenge', { domain: 'nope nope' })).rejects.toThrow(/domain/);
    expect(() => createSignInChallenge({ domain: 'example.com', uri: 'https://evil.com' })).toThrow(/uri host/);
  });

  test('verify posts to /api/auth/verify with the expectation and opt-in flag', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init!.body)) });
      return new Response(JSON.stringify({ ok: true, name: 'scout.whelm.eth' }));
    }) as unknown as typeof fetch;
    const r = await executeTool('passki_verify_sign_in', { message: 'm', signature: 's', domain: 'a.com', nonce: 'n0nce12345', allowPseudonymous: true }, f);
    expect(r).toEqual({ ok: true, name: 'scout.whelm.eth' });
    expect(calls[0].url).toMatch(/\/api\/auth\/verify$/);
    expect(calls[0].body).toEqual({ message: 'm', signature: 's', domain: 'a.com', nonce: 'n0nce12345', allowPseudonymous: true });
    await expect(executeTool('passki_verify_sign_in', { message: 'm', signature: 's', domain: 'a.com' }, f)).rejects.toThrow(/nonce is required/);
  });
});
