import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import {
  buildRfc9421SignatureBase,
  computeContentDigest,
  createMemoryNonceConsumer,
  createPasskiOnlineKeyResolver,
  parseKyaKeyId,
  parseSignatureInput,
  signHttpRequestRfc9421,
  verifyContentDigest,
  verifyHttpRequestRfc9421,
} from './rfc9421.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'juno-agent', parent: 'passki.eth' });
const stranger = PasskiAgent.generate();
const resolver = (addr = agent.address) => () => ({ bound: true, pqAddress: addr });
const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);
const URL_Q = 'https://api.example.com/v1/pay?x=1&y=2';
const BODY = JSON.stringify({ item: 'search', n: 1 });

function signed(over: { url?: string; method?: string; body?: string | null; card?: string; now?: number; lifetimeSeconds?: number } = {}) {
  const body = over.body === undefined ? BODY : over.body;
  return signHttpRequestRfc9421(agent, { method: over.method ?? 'POST', url: over.url ?? URL_Q, body }, {
    now: over.now ?? NOW, ...(over.card ? { card: over.card } : {}), ...(over.lifetimeSeconds ? { lifetimeSeconds: over.lifetimeSeconds } : {}),
  });
}
function reqOf(s: ReturnType<typeof signed>, over: { url?: string; method?: string; body?: string | null; headers?: Record<string, string> } = {}) {
  return {
    method: over.method ?? 'POST',
    url: over.url ?? URL_Q,
    headers: { ...s.headers, ...(over.headers ?? {}) },
    body: over.body === undefined ? BODY : over.body,
  };
}

describe('RFC 9421 canonical signature base', () => {
  test('builds @method/@authority/@path/@query/content-digest + @signature-params lines per RFC 9421 §2.5', () => {
    const params = '("@method" "@authority" "@path" "@query" "content-digest");created=1';
    const base = buildRfc9421SignatureBase({ method: 'post', url: URL_Q }, ['@method', '@authority', '@path', '@query', 'content-digest'], params, 'sha-256=:abc:');
    expect(base).toBe([
      '"@method": POST',
      '"@authority": api.example.com',
      '"@path": /v1/pay',
      '"@query": ?x=1&y=2',
      '"content-digest": sha-256=:abc:',
      '"@signature-params": ' + params,
    ].join('\n'));
    expect(base.endsWith('\n')).toBe(false);
  });

  test('default ports are dropped from @authority and empty paths become /', () => {
    const base = buildRfc9421SignatureBase({ method: 'GET', url: 'https://API.Example.com:443' }, ['@method', '@authority', '@path'], '()', null);
    expect(base).toBe('"@method": GET\n"@authority": api.example.com\n"@path": /\n"@signature-params": ()');
  });

  test('signed request covers the expected components and carries KYA params', () => {
    const s = signed({ card: 'ac-demo-1' });
    const p = parseSignatureInput(s.signatureInput);
    expect(p.covered).toEqual(['@method', '@authority', '@path', '@query', 'content-digest']);
    expect(p).toMatchObject({ label: 'passki', keyid: 'https://passki.xyz/api/pq/name/juno-agent.passki.eth', alg: 'ml-dsa-65', tag: 'passki-kya-v1', card: 'ac-demo-1' });
    expect(p.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(p.expires! - p.created!).toBe(120);
    expect(s.signatureBase.endsWith('"@signature-params": ' + s.signatureInput.slice('passki='.length))).toBe(true);
    const noQuery = signed({ url: 'https://api.example.com/v1/pay', body: null, method: 'GET' });
    expect(parseSignatureInput(noQuery.signatureInput).covered).toEqual(['@method', '@authority', '@path']);
    expect(noQuery.contentDigest).toBeNull();
  });
});

describe('Content-Digest (RFC 9530)', () => {
  test('round-trips sha-256 and rejects tampering', () => {
    const d = computeContentDigest('{"hello": "world"}');
    // RFC 9530 Appendix B example
    expect(d).toBe('sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:');
    expect(verifyContentDigest(d, '{"hello": "world"}')).toBe(true);
    expect(verifyContentDigest(d, '{"hello": "world!"}')).toBe(false);
    expect(verifyContentDigest('md5=:abc:', 'x')).toBe(false);
    expect(verifyContentDigest(d + ', sha-256=:AAAA:', 'x')).toBe(false);
  });
});

describe('ML-DSA-65 RFC 9421 sign / verify', () => {
  test('valid signature verifies and binds to the palias ML-DSA-65 address', async () => {
    const s = signed({ card: 'ac-demo-1' });
    const nonces = createMemoryNonceConsumer(() => NOW);
    const v = await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: resolver(), consumeNonce: nonces, now: NOW });
    expect(v).toMatchObject({ ok: true, palias: 'juno-agent.passki.eth', cardId: 'ac-demo-1', signerAddress: agent.address.toLowerCase(), replayChecked: true });
  });

  test('works with Headers objects and uppercase header names', async () => {
    const s = signed();
    const h = new Headers();
    for (const [k, v] of Object.entries(s.headers)) h.set(k.toUpperCase(), v);
    const v = await verifyHttpRequestRfc9421({ method: 'POST', url: URL_Q, headers: h, body: BODY }, { resolvePublicKey: resolver(), now: NOW });
    expect(v.ok).toBe(true);
  });

  test('GET without body or query verifies', async () => {
    const s = signed({ url: 'https://api.example.com/v1/status', body: null, method: 'GET' });
    const v = await verifyHttpRequestRfc9421({ method: 'GET', url: 'https://api.example.com/v1/status', headers: s.headers }, { resolvePublicKey: resolver(), now: NOW });
    expect(v.ok).toBe(true);
  });

  test('tampered path, method, query, authority or body are rejected', async () => {
    const s = signed();
    const o = { resolvePublicKey: resolver(), now: NOW };
    expect((await verifyHttpRequestRfc9421(reqOf(s, { url: 'https://api.example.com/v1/admin?x=1&y=2' }), o)).reason).toBe('invalid_signature');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { method: 'PUT' }), o)).reason).toBe('invalid_signature');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { url: 'https://api.example.com/v1/pay?x=1&y=3' }), o)).reason).toBe('invalid_signature');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { url: 'https://evil.example.com/v1/pay?x=1&y=2' }), o)).reason).toBe('invalid_signature');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { body: BODY.replace('"n":1', '"n":2') }), o)).reason).toBe('content_digest_mismatch');
    // Stripping Content-Digest coverage while a body is present fails closed.
    const stripped = s.signatureInput;
    expect(stripped).toContain('"content-digest"');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { body: null }), o)).reason).toBe('content_digest_mismatch');
  });

  test('query added to an unsigned-query request is rejected', async () => {
    const s = signed({ url: 'https://api.example.com/v1/pay', body: null, method: 'GET' });
    const v = await verifyHttpRequestRfc9421({ method: 'GET', url: 'https://api.example.com/v1/pay?admin=1', headers: s.headers }, { resolvePublicKey: resolver(), now: NOW });
    expect(v).toMatchObject({ ok: false, reason: 'missing_required_component' });
  });

  test('tampered signature params (card, keyid) break the signature', async () => {
    const s = signed({ card: 'ac-demo-1' });
    const swapped = s.signatureInput.replace('ac-demo-1', 'ac-demo-2');
    const v = await verifyHttpRequestRfc9421(reqOf(s, { headers: { 'signature-input': swapped } }), { resolvePublicKey: resolver(), now: NOW });
    expect(v.reason).toBe('invalid_signature');
    const rekid = s.signatureInput.replace('juno-agent.passki.eth', 'other-agent.passki.eth');
    const v2 = await verifyHttpRequestRfc9421(reqOf(s, { headers: { 'signature-input': rekid } }), { resolvePublicKey: resolver(), now: NOW });
    expect(v2.ok).toBe(false);
  });

  test('expired, future, and over-long signatures are rejected (fail-closed skew)', async () => {
    const s = signed();
    const o = { resolvePublicKey: resolver() };
    expect((await verifyHttpRequestRfc9421(reqOf(s), { ...o, now: NOW + 120_000 + 31_000 })).reason).toBe('expired');
    expect((await verifyHttpRequestRfc9421(reqOf(s), { ...o, now: NOW + 125_000 })).ok).toBe(true);
    expect((await verifyHttpRequestRfc9421(reqOf(s), { ...o, now: NOW - 31_000 }).then((v) => v.reason))).toBe('created_in_future');
    const long = signed({ lifetimeSeconds: 300 });
    const li = long.signatureInput.replace(/expires=(\d+)/, (_m, e) => 'expires=' + (Number(e) + 1));
    expect((await verifyHttpRequestRfc9421(reqOf(long, { headers: { 'signature-input': li } }), { ...o, now: NOW })).reason).toBe('lifetime_too_long');
    expect(() => signed({ lifetimeSeconds: 301 })).toThrow();
  });

  test('nonce replay is rejected', async () => {
    const s = signed();
    const nonces = createMemoryNonceConsumer(() => NOW);
    const o = { resolvePublicKey: resolver(), consumeNonce: nonces, now: NOW };
    expect((await verifyHttpRequestRfc9421(reqOf(s), o)).ok).toBe(true);
    expect((await verifyHttpRequestRfc9421(reqOf(s), o)).reason).toBe('replayed_nonce');
    const broken = { resolvePublicKey: resolver(), consumeNonce: () => { throw new Error('down'); }, now: NOW };
    expect((await verifyHttpRequestRfc9421(reqOf(signed()), broken)).reason).toBe('replay_check_unavailable');
  });

  test('wrong key, unbound palias, unknown palias, and foreign signatures fail closed', async () => {
    const s = signed();
    expect((await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: resolver(stranger.address), now: NOW })).reason).toBe('key_mismatch');
    expect((await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: () => ({ bound: false }), now: NOW })).reason).toBe('palias_unbound');
    expect((await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: () => null, now: NOW })).reason).toBe('unknown_key');
    expect((await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: () => { throw new Error('offline'); }, now: NOW })).reason).toBe('key_resolution_failed');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { headers: { signature: 'passki=:AAAA:' } }), { resolvePublicKey: resolver(), now: NOW })).reason).toBe('malformed_signature');
    expect((await verifyHttpRequestRfc9421({ method: 'POST', url: URL_Q, headers: {}, body: BODY }, { resolvePublicKey: resolver(), now: NOW })).reason).toBe('missing_signature');
  });

  test('raw 3309-byte signatures verify when the resolver returns the public key', async () => {
    const s = signed();
    const raw = Buffer.from(s.signature.slice('passki=:'.length, -1), 'base64').subarray(1, 1 + 3309);
    const headers = { ...s.headers, signature: 'passki=:' + raw.toString('base64') + ':' };
    const ok = await verifyHttpRequestRfc9421({ method: 'POST', url: URL_Q, headers, body: BODY }, { resolvePublicKey: () => agent.mlDsa65PublicKey(), now: NOW });
    expect(ok.ok).toBe(true);
    const noKey = await verifyHttpRequestRfc9421({ method: 'POST', url: URL_Q, headers, body: BODY }, { resolvePublicKey: resolver(), now: NOW });
    expect(noKey.reason).toBe('unknown_key');
  });

  test('bad tag, alg, nonce, card or malformed Signature-Input are rejected', async () => {
    const s = signed({ card: 'ac-demo-1' });
    const o = { resolvePublicKey: resolver(), now: NOW };
    const mut = (from: string, to: string) => reqOf(s, { headers: { 'signature-input': s.signatureInput.replace(from, to) } });
    expect((await verifyHttpRequestRfc9421(mut('passki-kya-v1', 'other'), o)).reason).toBe('bad_tag');
    expect((await verifyHttpRequestRfc9421(mut('ml-dsa-65', 'ed25519'), o)).reason).toBe('bad_alg');
    expect((await verifyHttpRequestRfc9421(mut('card="ac-demo-1"', 'card="../x"'), o)).reason).toBe('bad_card');
    expect((await verifyHttpRequestRfc9421(mut('keyid="https://passki.xyz', 'keyid="https://evil.example'), o)).reason).toBe('bad_keyid');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { headers: { 'signature-input': 'passki=("@method" "@authority" "@path"' } }), o)).reason).toBe('malformed_signature');
    expect((await verifyHttpRequestRfc9421(reqOf(s, { headers: { 'signature-input': s.signatureInput + ';created=1' } }), o)).reason).toBe('malformed_signature');
    expect(parseKyaKeyId('https://passki.xyz/api/pq/name/../../etc')).toBeNull();
    expect(parseKyaKeyId('http://passki.xyz/api/pq/name/juno-agent')).toBeNull();
    expect(parseKyaKeyId('https://passki.xyz/api/pq/name/juno-agent')).toEqual({ label: 'juno-agent', palias: 'juno-agent.passki.eth' });
  });

  test('online resolver only fetches the validated passki.xyz palias record', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (u: string) => {
      calls.push(String(u));
      return new Response(JSON.stringify({ ok: true, bound: true, pqAddress: agent.address }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = createPasskiOnlineKeyResolver({ fetch: fakeFetch });
    const s = signed();
    const v = await verifyHttpRequestRfc9421(reqOf(s), { resolvePublicKey: r, now: NOW });
    expect(v.ok).toBe(true);
    expect(calls).toEqual(['https://passki.xyz/api/pq/name/juno-agent']);
    expect(await r('https://evil.example/api/pq/name/juno-agent')).toBeNull();
    expect(calls.length).toBe(1);
  });
});
