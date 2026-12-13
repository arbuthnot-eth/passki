import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { createSignInChallenge, randomSignInNonce, verifySignInLocally, PSEUDONYMOUS_LOGIN_NAME } from './sign-in.js';
import { verifyPasskiLogin } from '../../../src/server/passki-login.js';
import { parsePasskiLoginMessage, splitLoginName } from '../../../src/passki-login-message.js';

const named = (label: string, parent = 'passki.eth') => PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: label, parent });

describe('Sign in with Passki helpers', () => {
  test('challenges carry a fresh nonce, a clamped window and the expectation to verify against', () => {
    const c = createSignInChallenge({ domain: 'Example.com', now: 0, ttlSeconds: 999_999 });
    expect(c).toMatchObject({ domain: 'example.com', uri: 'https://example.com', issuedAt: new Date(0).toISOString(), expiresAt: new Date(86_400_000).toISOString() });
    expect(c.expect).toEqual({ domain: 'example.com', nonce: c.nonce });
    expect(c.nonce).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(createSignInChallenge({ domain: 'example.com' }).nonce).not.toBe(c.nonce);
    expect(randomSignInNonce(64)).toHaveLength(64);
    expect(() => createSignInChallenge({ domain: 'example.com', uri: 'https://evil.com' })).toThrow(/uri host/);
    expect(() => createSignInChallenge({ domain: 'not a domain' })).toThrow(/domain/);
    expect(() => randomSignInNonce(4)).toThrow();
  });

  test('round trip: challenge → agent signs → verified locally (name reported, binding unverified without a resolver)', async () => {
    const agent = named('zq-siwp-bot');
    const c = createSignInChallenge({ domain: 'api.example.com' });
    const login = agent.signIn({ domain: c.domain, nonce: c.nonce });
    const r = await verifySignInLocally(login, c.expect);
    expect(r).toMatchObject({ ok: true, name: 'zq-siwp-bot.passki.eth', address: agent.address, postQuantum: true, scheme: 'ml-dsa-65', pseudonymous: false, nameVerified: false });
    expect((await verifySignInLocally(login, { ...c.expect, nonce: 'someOtherNonce1' })).ok).toBe(false);
    expect((await verifySignInLocally(login, { ...c.expect, domain: 'evil.com' })).ok).toBe(false);
    expect((await verifySignInLocally({ ...login, signature: named('zq-other').signIn({ domain: c.domain, nonce: c.nonce }).signature }, c.expect)).ok).toBe(false);
    expect(await verifySignInLocally(login, { domain: '', nonce: '' } as never)).toEqual({ ok: false, error: 'expected domain and nonce are required' });
  });

  test('whelm.eth agents sign in, and the resolver gets (label, parent)', async () => {
    const agent = named('zq-whelm-bot', 'whelm.eth');
    const login = agent.signIn({ domain: 'example.com', nonce: 'n0nce12345' });
    expect(parsePasskiLoginMessage(login.message)?.name).toBe('zq-whelm-bot.whelm.eth');
    expect(splitLoginName('zq-whelm-bot.whelm.eth')).toEqual({ label: 'zq-whelm-bot', parent: 'whelm.eth' });
    const seen: string[] = [];
    const resolveName = async (label: string, parent: string) => { seen.push(label + '@' + parent); return parent === 'whelm.eth' && label === 'zq-whelm-bot' ? [agent.address] : []; };
    const r = await verifySignInLocally(login, { domain: 'example.com', nonce: 'n0nce12345', resolveName });
    expect(r).toMatchObject({ ok: true, name: 'zq-whelm-bot.whelm.eth', nameVerified: true });
    expect(seen).toEqual(['zq-whelm-bot@whelm.eth']);
    // Same label under passki.eth belongs to someone else → rejected.
    const wrong = await verifyPasskiLogin({ ...login }, async (_l, p) => (p === 'passki.eth' ? [agent.address] : []));
    expect(wrong.ok).toBe(false);
  });

  test('--stealth: per-app pseudonymous login, unlinkable to the main address, accepted only on opt-in', async () => {
    const agent = named('zq-stealth-bot');
    const login = agent.signIn({ domain: 'example.com', nonce: 'n0nce12345', stealth: true });
    expect(login.name).toBe(PSEUDONYMOUS_LOGIN_NAME);
    expect(login.address).toBe(agent.forApp('example.com').address);
    expect(login.address).not.toBe(agent.address);
    expect(login.message).not.toContain('zq-stealth-bot');
    expect(login.message).not.toContain(agent.address);
    // Same site → same pseudonym; another site → another one.
    expect(agent.signIn({ domain: 'example.com', nonce: 'n0nce99999', stealth: true }).address).toBe(login.address);
    expect(agent.signIn({ domain: 'other.example', nonce: 'n0nce12345', stealth: true }).address).not.toBe(login.address);
    // Works for an agent that never claimed a name.
    expect(PasskiAgent.generate().signIn({ domain: 'example.com', nonce: 'n0nce12345', stealth: true }).name).toBe(PSEUDONYMOUS_LOGIN_NAME);

    const expect_ = { domain: 'example.com', nonce: 'n0nce12345' };
    expect(await verifySignInLocally(login, expect_)).toEqual({ ok: false, error: 'Pseudonymous (per-app stealth) logins are not accepted here' });
    expect(await verifySignInLocally(login, { ...expect_, allowPseudonymous: true })).toMatchObject({ ok: true, name: null, address: login.address, pseudonymous: true, nameVerified: false, postQuantum: true });
    // Server verifier: same opt-in, and the name resolver is never consulted.
    let resolved = 0;
    const srv = await verifyPasskiLogin({ ...login, ...expect_, allowPseudonymous: true }, async () => { resolved++; return []; });
    expect(srv).toMatchObject({ ok: true, pseudonymous: true, name: PSEUDONYMOUS_LOGIN_NAME });
    expect(resolved).toBe(0);
    expect((await verifyPasskiLogin({ ...login, ...expect_ }, async () => [login.address])).ok).toBe(false);
  });
});
