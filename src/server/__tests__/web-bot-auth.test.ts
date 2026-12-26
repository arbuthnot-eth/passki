import { describe, expect, test } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { computeContentDigest } from '../../../packages/passki-agent/src/rfc9421.js';
import { evaluateKyaRequest, handleKyaVerifyPost } from '../kya-gate.js';
import {
  onlyWebBotAuth, createDirectoryResolver, ed25519Thumbprint, parseDirectory, resolveAgentUrl, verifyWebBotAuth, type WebBotAuthDeps,
} from '../web-bot-auth.js';

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const S = Math.floor(NOW / 1000);
const AGENT = 'https://agent.example.com/jwks.json';

function signer(secret = ed25519.utils.randomSecretKey()) {
  const x = b64url(ed25519.getPublicKey(secret));
  return { secret, keyid: ed25519Thumbprint(x), jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x, use: 'sig' }] } };
}
const me = signer();
const dir = (jwks: unknown) => async (u: string) => (u === AGENT ? parseDirectory(jwks) : null);
const deps = (o: Partial<WebBotAuthDeps> = {}): WebBotAuthDeps => ({ resolveDirectory: dir(me.jwks), now: NOW, ...o });

interface SignOpts { url?: string; method?: string; body?: string; covered?: string[]; created?: number; expires?: number; nonce?: string | null; keyid?: string; tag?: string; agent?: string; agentHeader?: string; label?: string; by?: ReturnType<typeof signer>; extra?: string }
function sign(o: SignOpts = {}) {
  const by = o.by ?? me, label = o.label ?? 'sig1', method = o.method ?? 'GET';
  const url = new URL(o.url ?? 'https://passki.xyz/api/pay?x=1');
  const agent = o.agent ?? AGENT;
  const digest = o.body !== undefined ? computeContentDigest(o.body) : null;
  const covered = o.covered ?? ['"@method"', '"@authority"', '"@path"', '"@query"', `"signature-agent";key="${label}"`, ...(digest ? ['"content-digest"'] : [])];
  const params = `(${covered.join(' ')});created=${o.created ?? S - 5};expires=${o.expires ?? S + 60};keyid="${o.keyid ?? by.keyid}"${o.nonce === null ? '' : `;nonce="${o.nonce ?? 'n-' + Math.random()}"`};tag="${o.tag ?? 'web-bot-auth'}"${o.extra ?? ''}`;
  const val: Record<string, string> = { '"@method"': method, '"@authority"': url.host, '"@path"': url.pathname, '"@query"': url.search || '?', '"content-digest"': digest ?? '' };
  const base = [...covered.map((c) => `${c}: ${c.startsWith('"signature-agent"') ? `"${agent}"` : val[c]}`), `"@signature-params": ${params}`].join('\n');
  return {
    method, url: url.href, ...(o.body !== undefined ? { body: o.body } : {}),
    headers: {
      'signature-agent': o.agentHeader ?? `${label}="${agent}"`, 'signature-input': `${label}=${params}`,
      signature: `${label}=:${Buffer.from(ed25519.sign(new TextEncoder().encode(base), by.secret)).toString('base64')}:`,
      ...(digest ? { 'content-digest': digest } : {}),
    } as Record<string, string>,
  };
}

describe('Web Bot Auth: official draft-01 test vectors (Appendix E.2)', () => {
  const jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U', x: 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs', use: 'sig' }] };
  const vector = {
    'signature-agent': 'sig2="https://signature-agent.test"',
    'signature-input': 'sig2=("@authority" "signature-agent";key="sig2");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=4889289600;nonce="n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==";tag="web-bot-auth"',
    signature: 'sig2=:CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==:',
  };
  const legacy = {
    'signature-agent': '"https://signature-agent.test"',
    'signature-input': 'sig2=("@authority" "signature-agent");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=1735693200;nonce="e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==";tag="web-bot-auth"',
    signature: 'sig2=:jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==:',
  };
  const d = { resolveDirectory: async () => parseDirectory(jwks), now: 1735689700_000, allowTestVectors: true };

  test('dictionary and legacy forms both verify', async () => {
    for (const headers of [vector, legacy]) {
      expect(await verifyWebBotAuth({ method: 'GET', url: 'https://example.com/foo', headers }, d)).toMatchObject({
        outcome: 'verified', agentUrl: 'https://signature-agent.test/.well-known/http-message-signatures-directory', requestBound: false,
      });
      expect((await verifyWebBotAuth({ method: 'GET', url: 'https://other.example/foo', headers }, d)).reason).toBe('bad_signature');
    }
  });

  test('the published example key is refused outside tests', async () => {
    expect((await verifyWebBotAuth({ method: 'GET', url: 'https://example.com/foo', headers: legacy }, { ...d, allowTestVectors: false })).reason).toBe('test_key');
  });
});

describe('Web Bot Auth: verifier', () => {
  test('a request-bound signature verifies once', async () => {
    const used = new Set<string>();
    const consumeNonce = (k: string) => !used.has(k) && !!used.add(k);
    const req = sign({ method: 'POST', body: '{"a":1}' });
    expect(await verifyWebBotAuth(req, deps({ consumeNonce }))).toMatchObject({ outcome: 'verified', agentUrl: AGENT, requestBound: true, bodyBound: true, replayChecked: true });
    expect((await verifyWebBotAuth(req, deps({ consumeNonce }))).reason).toBe('replayed');
  });

  test('tampering, bad timing and uncovered fields are invalid', async () => {
    const reason = async (r: ReturnType<typeof sign>) => { const v = await verifyWebBotAuth(r, deps()); expect(v.outcome).toBe('invalid'); expect(v.agentUrl).toBeNull(); return v.reason; };
    expect(await reason({ ...sign(), method: 'POST' })).toBe('bad_signature');
    expect(await reason({ ...sign(), url: 'https://passki.xyz/api/pay?x=2' })).toBe('bad_signature');
    expect(await reason({ ...sign({ method: 'POST', body: 'a' }), body: 'b' })).toBe('content_digest_mismatch');
    expect(await reason(sign({ expires: S - 1 }))).toBe('expired');
    expect(await reason(sign({ created: S + 600, expires: S + 900 }))).toBe('created_in_future');
    expect(await reason(sign({ expires: S + 90_000 }))).toBe('lifetime_too_long');
    expect(await reason(sign({ covered: ['"@method"', '"signature-agent";key="sig1"'] }))).toBe('host_not_covered');
    expect(await reason(sign({ covered: ['"@authority"'] }))).toBe('signature_agent_not_covered');
    expect(await reason(sign({ covered: ['"@authority"', '"@authority"', '"signature-agent";key="sig1"'] }))).toBe('duplicate_component');
    expect(await reason(sign({ agentHeader: `sig1="${AGENT}";type="x"` }))).toBe('signature_agent_not_covered');
  });

  test("a key only vouches for the URL that publishes it", async () => {
    const thief = signer();
    // Signed by the thief, claiming the victim's URL.
    const r = await verifyWebBotAuth(sign({ by: thief }), deps());
    expect(r).toMatchObject({ outcome: 'unverified', reason: 'key_not_in_directory', agentUrl: null, claimedAgent: AGENT });
    expect((await verifyWebBotAuth(sign({ by: thief, keyid: me.keyid }), deps())).reason).toBe('bad_signature');
  });

  test('missing directory, other algorithms and expired keys', async () => {
    expect(await verifyWebBotAuth(sign(), deps({ resolveDirectory: async () => null }))).toMatchObject({ outcome: 'unverified', reason: 'directory_unavailable' });
    expect(await verifyWebBotAuth(sign({ extra: ';alg="rsa-pss-sha512"' }), deps())).toMatchObject({ outcome: 'unverified', reason: 'unsupported_algorithm' });
    const old = { keys: [{ ...me.jwks.keys[0], exp: S - 1 }] };
    expect((await verifyWebBotAuth(sign(), deps({ resolveDirectory: dir(old) }))).reason).toBe('key_outside_validity');
  });

  test('malformed headers never throw', async () => {
    for (const bad of ['sig1', 'sig1=(', 'sig1=("@authority);created=1', 'sig1=();created=1.5', ',', 'sig1=("a" "b")x', '"', 'a=();a=1;a=2']) {
      expect(onlyWebBotAuth({ 'signature-input': bad })).toBe(false);
      expect((await verifyWebBotAuth({ ...sign(), headers: { ...sign().headers, 'signature-input': bad } }, deps())).outcome).toBe('invalid');
    }
  });
});

describe('Web Bot Auth: key directory', () => {
  test('only public https names are fetched', () => {
    for (const u of ['http://a.example.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/', 'https://localhost/', 'https://x.internal/', 'https://db.local/k', 'https://a.example.com:8443/', 'https://u:p@a.example.com/', 'ftp://a.example.com', 'nope']) expect(resolveAgentUrl(u)).toBeNull();
    expect(resolveAgentUrl('https://ChatGPT.com')).toEqual({ fetchUrl: 'https://chatgpt.com/.well-known/http-message-signatures-directory', id: 'https://chatgpt.com/.well-known/http-message-signatures-directory' });
    expect(resolveAgentUrl('https://a.example.com/k.json?v=2')).toEqual({ fetchUrl: 'https://a.example.com/k.json?v=2', id: 'https://a.example.com/k.json' });
  });

  test('one path has one identity, however it is escaped', () => {
    const ids = ['k%7e.json', 'k%7E.json', 'k~.json', '%6b~.json'].map((p) => resolveAgentUrl('https://a.example.com/' + p)!.id);
    expect(new Set(ids).size).toBe(1);
    expect(resolveAgentUrl('https://a.example.com/a%2fb')!.id).toBe('https://a.example.com/a%2Fb');
  });

  test('one host cannot be flooded, or push another out of the cache', async () => {
    let t = NOW;
    const calls: string[] = [];
    const r = createDirectoryResolver({ now: () => t, fetch: (async (u: string) => { calls.push(u); return Response.json(me.jwks); }) as unknown as typeof fetch });
    await r(AGENT);
    for (let i = 0; i < 300; i++) await r('https://victim.example.org/x?n=' + i);
    expect(calls.filter((u) => u.includes('victim'))).toHaveLength(20);
    expect(await r(AGENT)).toHaveLength(1);
    expect(calls.filter((u) => u === AGENT)).toHaveLength(1);
    t += 61_000;
    await r('https://victim.example.org/y');
    expect(calls.filter((u) => u.includes('victim'))).toHaveLength(21);
  });

  test('junk lookups on a host cannot block its real agents or keep a removed key alive', async () => {
    let t = NOW, keys: unknown = me.jwks;
    const known = 'https://agent.example.com';
    const real = (u: string) => new URL(u).pathname === '/jwks.json' || u.endsWith('/.well-known/http-message-signatures-directory');
    const r = createDirectoryResolver({ now: () => t, fetch: (async (u: string) => (real(u) ? Response.json(keys) : new Response('no', { status: 404 }))) as unknown as typeof fetch });
    const flood = async () => { for (let i = 0; i < 40; i++) { await r('https://agent.example.com/junk' + i); await r(AGENT + '?n=' + i); } };
    expect(await r(AGENT)).toHaveLength(1);
    await flood();
    expect(await r(AGENT)).toHaveLength(1);
    expect(await r(known)).toHaveLength(1); // cold, during the flood
    t += 61_000; keys = { keys: [] };
    await flood();
    expect(await r(AGENT)).toEqual([]);
    expect(await r(known)).toEqual([]);
  });

  test('redirects, errors, oversized and malformed answers are failures', async () => {
    const get = (r: () => Response) => createDirectoryResolver({ fetch: (async () => r()) as unknown as typeof fetch })(AGENT);
    expect(await get(() => new Response(null, { status: 302, headers: { location: 'https://x.example.com' } }))).toBeNull();
    expect(await get(() => new Response('no', { status: 500 }))).toBeNull();
    expect(await get(() => new Response('x'.repeat(70_000)))).toBeNull();
    expect(await get(() => new Response('{'))).toBeNull();
    expect(await get(() => Response.json({ keys: Array(33).fill(me.jwks.keys[0]) }))).toBeNull();
    expect(await get(() => Response.json(me.jwks))).toHaveLength(1);
  });

  test('a passki.xyz Signature-Agent directory is read locally and never fetched', async () => {
    const PASSKI_DIR = 'https://passki.xyz/.well-known/http-message-signatures-directory';
    let fetches = 0, localReads = 0;
    const resolveDirectory = createDirectoryResolver({
      fetch: (async () => { fetches++; throw new Error('Worker self-fetch'); }) as unknown as typeof fetch,
      loadLocalDirectory: async () => { localReads++; return me.jwks; },
    });
    const signed = sign({ agent: PASSKI_DIR, url: 'https://passki.xyz/api/pay?x=1' });
    expect(await verifyWebBotAuth(signed, { resolveDirectory, now: NOW })).toMatchObject({
      outcome: 'verified', agentUrl: PASSKI_DIR,
    });
    expect(fetches).toBe(0);
    expect(localReads).toBeGreaterThan(0);

    const tampered = { ...signed, method: 'POST' };
    expect(await verifyWebBotAuth(tampered, { resolveDirectory, now: NOW })).toMatchObject({
      outcome: 'invalid', reason: 'bad_signature', agentUrl: null,
    });
    expect(fetches).toBe(0);

    for (const agent of [
      'https://www.passki.xyz/.well-known/http-message-signatures-directory',
      'https://preview.passki.example/.well-known/http-message-signatures-directory',
    ]) {
      const origin = agent.startsWith('https://preview.') ? 'https://preview.passki.example/api/kya/verify' : undefined;
      expect(await resolveDirectory(agent, undefined, origin)).toHaveLength(1);
    }
    expect(fetches).toBe(0);

    expect(await resolveDirectory(AGENT)).toBeNull();
    expect(fetches).toBe(1);
  });

  test('caches, shares concurrent fetches, survives an outage, drops removed keys', async () => {
    let t = NOW, calls = 0, mode: 'ok' | 'down' | 'empty' = 'ok';
    const r = createDirectoryResolver({ now: () => t, fetch: (async () => { calls++; if (mode === 'down') throw new Error('down'); return Response.json(mode === 'ok' ? me.jwks : { keys: [] }); }) as unknown as typeof fetch });
    await Promise.all([r(AGENT), r(AGENT), r(AGENT)]);
    await r(AGENT);
    expect(calls).toBe(1);
    t += 61_000; mode = 'down';
    expect(await r(AGENT)).toHaveLength(1);
    t += 3_600_000;
    expect(await r(AGENT)).toBeNull();
    t += 61_000; mode = 'empty';
    expect(await r(AGENT)).toEqual([]);
  });
});

describe('KYA gate with Web Bot Auth', () => {
  const gate = { resolvePublicKey: async () => null, resolveDirectory: dir(me.jwks), now: NOW };
  test('identified agents may read; changes and payments need a human', async () => {
    const read = await evaluateKyaRequest(sign(), {}, gate);
    expect(read).toMatchObject({ posture: 'declared_web_bot_auth', decision: 'allow', agentUrl: AGENT, palias: null });
    expect(await evaluateKyaRequest(sign({ method: 'POST', body: '{}' }), {}, gate)).toMatchObject({ posture: 'declared_web_bot_auth', decision: 'step_up' });
    const paid = sign();
    paid.headers['x-passki-amount-usd'] = '0.01';
    expect((await evaluateKyaRequest(paid, {}, gate)).decision).toBe('step_up');
  });

  test('adding a Web Bot Auth signature never hides a failed Passki one', async () => {
    const r = sign();
    r.headers['signature-input'] += `, passki=("@method" "@authority" "@path");created=${S};expires=${S + 60};nonce="AAAAAAAAAAAAAAAAAAAAAA";keyid="https://passki.xyz/api/pq/name/juno-agent.passki.eth";alg="ml-dsa-65";tag="passki-kya-v1"`;
    r.headers.signature += ', passki=:AAAA:';
    expect(await evaluateKyaRequest(r, {}, gate)).toMatchObject({ posture: 'declared_unverified', decision: 'deny' });
  });

  test('a signed flood is still challenged', async () => {
    expect(await evaluateKyaRequest(sign(), {}, { ...gate, velocity: { count: 80, windowSeconds: 60 } })).toMatchObject({ posture: 'declared_web_bot_auth', decision: 'challenge', reason: 'web_bot_auth_too_many_requests' });
  });

  test('a busy site is not limited; only fetching keys of new agents is', async () => {
    const seen = new Map<string, number>();
    const velocity = (k: string) => { seen.set(k, (seen.get(k) ?? 0) + 1); return { count: seen.get(k)!, windowSeconds: 60 }; };
    let fetches = 0;
    const resolveDirectory = createDirectoryResolver({ now: () => NOW, fetch: (async () => { fetches++; return Response.json(me.jwks); }) as unknown as typeof fetch });
    const post = async (ip: string, headers: Record<string, string> = {}) => {
      const s = sign();
      const r = await handleKyaVerifyPost(new Request('https://passki.xyz/api/kya/verify', { method: 'POST', headers: { 'cf-connecting-ip': ip }, body: JSON.stringify({ ...s, headers: { ...s.headers, 'user-agent': 'ChatGPT-User', ...headers } }) }), { ...gate, resolveDirectory, consumeNonce: () => true, velocity });
      return { status: r.status, ...(await r.json() as { decision: string; reason: string }) };
    };
    for (let i = 0; i < 200; i++) expect(await post('203.0.113.9')).toMatchObject({ status: 200, decision: 'allow' });
    expect(fetches).toBe(1);
    // A caller naming endless new hosts is cut off, without blocking agents Passki already knows.
    for (let i = 0; i < 100; i++) await post('203.0.113.9', { 'signature-agent': `sig1="https://h${i}.example"` });
    expect(fetches).toBe(60);
    expect(await post('203.0.113.9', { 'signature-agent': 'sig1="https://new.example"' })).toMatchObject({ status: 202, decision: 'challenge', reason: 'web_bot_auth_directory_unavailable' });
    expect(await post('203.0.113.9')).toMatchObject({ status: 200, decision: 'allow' });
  });

  test('one IPv6 network shares one budget', async () => {
    const keys = new Set<string>();
    const velocity = (k: string) => { if (k.startsWith('web-bot-auth|')) keys.add(k); return { count: 1, windowSeconds: 60 }; };
    const resolveDirectory = async (_: string, mayFetch?: () => boolean) => (mayFetch!() ? null : null);
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:ffff::9', '2001:0db8:0001:0002:a:b:c:d', '2001:db8:1:3::1']) {
      await handleKyaVerifyPost(new Request('https://passki.xyz/api/kya/verify', { method: 'POST', headers: { 'cf-connecting-ip': ip }, body: JSON.stringify(sign()) }), { ...gate, resolveDirectory, consumeNonce: () => true, velocity });
    }
    expect(keys.size).toBe(2);
  });

  test('POST /api/kya/verify accepts a passki.xyz Web Bot Auth signature without fetching the directory', async () => {
    const PASSKI_DIR = 'https://passki.xyz/.well-known/http-message-signatures-directory';
    let fetches = 0;
    const resolveDirectory = createDirectoryResolver({
      fetch: (async () => { fetches++; throw new Error('Worker self-fetch'); }) as unknown as typeof fetch,
      loadLocalDirectory: async () => me.jwks,
    });
    const post = (body: unknown) => handleKyaVerifyPost(
      new Request('https://passki.xyz/api/kya/verify', { method: 'POST', body: JSON.stringify(body) }),
      { resolvePublicKey: async () => null, resolveDirectory, consumeNonce: () => true, now: NOW },
    );
    const signed = sign({ agent: PASSKI_DIR });
    const ok = await post(signed);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ decision: 'allow', posture: 'declared_web_bot_auth', agentUrl: PASSKI_DIR });
    expect(fetches).toBe(0);
    const bad = await post({ ...signed, method: 'POST' });
    expect(bad.status).toBe(403);
    expect(fetches).toBe(0);
  });

  test('forged is denied, unknown is challenged, and it can never stand in for a palias', async () => {
    expect(await evaluateKyaRequest({ ...sign(), url: 'https://passki.xyz/other' }, {}, gate)).toMatchObject({ posture: 'declared_unverified', decision: 'deny' });
    expect(await evaluateKyaRequest(sign(), {}, { resolvePublicKey: async () => null, now: NOW })).toMatchObject({ posture: 'declared_unverified', decision: 'challenge' });
    const r = sign();
    r.headers['x-passki-agent'] = 'juno-agent.passki.eth';
    expect(await evaluateKyaRequest(r, {}, gate)).toMatchObject({ posture: 'declared_unverified', decision: 'deny' });
  });
});
