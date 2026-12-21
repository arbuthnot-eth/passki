import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { p256 } from '@noble/curves/nist.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';
import { fetchHumanLink, requestHumanLink, unlinkHuman } from '../../../packages/passki-agent/src/agent-human.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { AGENT_MCP_TOOLS } from '../../../packages/passki-agent/src/mcp.js';
import { signHttpRequestRfc9421 } from '../../../packages/passki-agent/src/rfc9421.js';
import { renderAgentHumanPageHtml } from '../agent-human-page.js';
import { handleKyaVerifyPost } from '../kya-gate.js';
import {
  AgentHumanStore, currentHumanLink, handleHumanLinkApprove, handleHumanLinkGet, handleHumanLinkRequest, handleHumanLinkRequestView, handleHumanUnlink,
  type AgentHumanDeps,
} from '../agent-human.js';

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha = (b: Uint8Array | string) => new Uint8Array(new Bun.CryptoHasher('sha256').update(b).digest());

function signer(fill: number) {
  const kp = deriveMlDsa65Keypair(new Uint8Array(32).fill(fill));
  return { address: kp.address, mlDsa65PublicKey: () => kp.publicKey, signMlDsa65Raw: (m: Uint8Array) => ml_dsa65.sign(m, kp.secretKey), signPersonalMessage: (m: string | Uint8Array) => signSuiPersonalMessageMlDsa65(typeof m === 'string' ? new TextEncoder().encode(m) : m, kp.secretKey, kp.publicKey) };
}

/** A software passkey that answers like a real authenticator. */
function passkey(id = crypto.getRandomValues(new Uint8Array(16))) {
  const sk = p256.utils.randomSecretKey();
  const spki = new Uint8Array([...Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), ...p256.getPublicKey(sk, false)]);
  return {
    publicKey: b64u(spki),
    assert(challenge: string, o: { origin?: string; rpId?: string; flags?: number; type?: string; crossOrigin?: boolean; highS?: boolean; withKey?: boolean } = {}) {
      const client = new TextEncoder().encode(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge, origin: o.origin ?? 'https://passki.xyz', crossOrigin: o.crossOrigin ?? false }));
      const auth = new Uint8Array([...sha(o.rpId ?? 'passki.xyz'), o.flags ?? 0x05, 0, 0, 0, 1]);
      const msg = new Uint8Array([...auth, ...sha(client)]);
      let s = p256.Signature.fromBytes(p256.sign(msg, sk));
      if (o.highS !== undefined && s.hasHighS() !== o.highS) s = new p256.Signature(s.r, p256.Point.Fn.ORDER - s.s);
      return { credentialId: b64u(id), clientDataJSON: b64u(client), authenticatorData: b64u(auth), signature: b64u(s.toBytes('der')), ...(o.withKey === false ? {} : { publicKey: b64u(spki) }) };
    },
  };
}

function setup() {
  const db = new Database(':memory:');
  const store = new AgentHumanStore({ exec(q: string, ...b: unknown[]) { const s = db.query(q); if (/^\s*SELECT/i.test(q)) { const r = s.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => r }; } s.run(...(b as never[])); return { toArray: () => [] }; } });
  const scout = signer(1);
  const names: Record<string, string> = { scout: scout.address, other: signer(2).address };
  const clock = { t: Date.parse('2026-12-21T12:00:00Z') };
  const asyncStore = new Proxy(store, { get: (o, k) => async (...a: unknown[]) => (o as never as Record<string | symbol, (...x: unknown[]) => unknown>)[k]!(...a) });
  const deps: AgentHumanDeps = { store: asyncStore as never, lookupPq: async (l) => ({ claimed: !!names[l], pqAddress: names[l] ?? null }), now: () => new Date(clock.t) };
  const sent: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    sent.push({ url, init });
    const req = new Request(url, init), p = new URL(url).pathname.replace('/api/agent-human/', '');
    if (p === 'request') return handleHumanLinkRequest(req, deps);
    if (p === 'request/view') return handleHumanLinkRequestView(req, deps);
    if (p === 'approve') return handleHumanLinkApprove(req, deps);
    if (p === 'unlink') return handleHumanUnlink(req, deps);
    return handleHumanLinkGet(req, decodeURIComponent(p.slice(6)), deps);
  }) as unknown as typeof fetch;
  const opts = { fetch: f, now: () => new Date(clock.t) };
  const api = async (path: string, body?: unknown) => {
    const r = await f('https://passki.xyz/api/agent-human/' + path, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const ask = async (who = scout, name = 'scout.passki.eth') => {
    const r = await requestHumanLink(who, name, opts);
    expect(r.status).toBe(201);
    const linkId = r.body.linkId as string;
    return { linkId, challenge: (await api('request/view', { linkId })).body.challenge as string };
  };
  return { db, scout, names, clock, deps, sent, f, opts, api, ask };
}

describe('linking an agent to a human', () => {
  test('a person approves with a passkey, once, and the public view says only that', async () => {
    const s = setup(), pk = passkey();
    expect((await fetchHumanLink('scout', s.opts)).body).toMatchObject({ humanApproved: false });
    const { linkId, challenge } = await s.ask();
    const assertion = pk.assert(challenge);
    expect(await s.api('approve', { linkId, assertion })).toMatchObject({ status: 200, body: { humanApproved: true } });
    expect((await s.api('approve', { linkId, assertion })).status).toBe(404);
    const pub = (await fetchHumanLink('scout.passki.eth', s.opts)).body;
    expect(pub).toMatchObject({ humanApproved: true, assurance: 'passkey_user_verified', identityVerified: false, uniqueHuman: false });
    expect(JSON.stringify(pub)).not.toContain(assertion.credentialId);
    expect(JSON.stringify(pub)).not.toContain(linkId);
  });

  test('refuses anything but a fresh, verified, same-site answer to this exact request', async () => {
    const s = setup(), pk = passkey();
    const { linkId, challenge } = await s.ask();
    const other = await s.ask(signer(2), 'other.passki.eth');
    const cases: [string, ReturnType<typeof pk.assert>][] = [
      ['no fingerprint, face or PIN', pk.assert(challenge, { flags: 0x01 })],
      ['nobody present', pk.assert(challenge, { flags: 0x04 })],
      ['another site', pk.assert(challenge, { origin: 'https://evil.example' })],
      ['a subdomain', pk.assert(challenge, { origin: 'https://x.passki.xyz' })],
      ['another rp', pk.assert(challenge, { rpId: 'evil.example' })],
      ['inside a frame', pk.assert(challenge, { crossOrigin: true })],
      ['a registration', pk.assert(challenge, { type: 'webauthn.create' })],
      ['an answer for another agent', pk.assert(other.challenge)],
      ['a swapped public key', { ...pk.assert(challenge), publicKey: passkey().publicKey }],
      ['an edited response', { ...pk.assert(challenge), authenticatorData: pk.assert(challenge, { flags: 0x1d }).authenticatorData }],
    ];
    for (const [why, assertion] of cases) expect([why, (await s.api('approve', { linkId, assertion })).status]).toEqual([why, 403]);
    expect((await s.api('approve', { linkId, assertion: pk.assert(challenge, { withKey: false }) })).body.reason).toBe('unknown_passkey');
    for (const assertion of [null, [], {}, { ...pk.assert(challenge), signature: 5 }]) expect((await s.api('approve', { linkId, assertion })).status).toBe(400);
    s.clock.t += 10 * 60_000;
    expect((await s.api('approve', { linkId, assertion: pk.assert(challenge) })).status).toBe(404);
    expect((await fetchHumanLink('scout', s.opts)).body.humanApproved).toBe(false);
  });

  test('accepts both signature forms real devices send', async () => {
    for (const highS of [true, false]) {
      const s = setup(), { linkId, challenge } = await s.ask();
      expect((await s.api('approve', { linkId, assertion: passkey().assert(challenge, { highS }) })).status).toBe(200);
    }
  });

  test('a known passkey approves a second agent without its key, and its id cannot be taken over', async () => {
    const s = setup(), id = new Uint8Array(16).fill(7), pk = passkey(id);
    const a = await s.ask();
    await s.api('approve', { linkId: a.linkId, assertion: pk.assert(a.challenge) });
    const b = await s.ask(signer(2), 'other.passki.eth');
    expect((await s.api('approve', { linkId: b.linkId, assertion: passkey(id).assert(b.challenge) })).status).toBe(403);
    expect((await s.api('approve', { linkId: b.linkId, assertion: pk.assert(b.challenge, { withKey: false }) })).status).toBe(200);
  });

  test('only the agent can ask, and a captured request cannot be replayed', async () => {
    const s = setup();
    expect((await requestHumanLink(signer(9), 'scout.passki.eth', s.opts)).status).toBe(403);
    const { linkId, challenge } = await s.ask();
    const captured = JSON.parse(String(s.sent.filter((x) => x.url.endsWith('/request')).at(-1)!.init!.body));
    expect((await s.api('request', captured)).status).toBe(409);
    expect((await s.api('request', { ...captured, linkId: 'hl-' + 'a'.repeat(24) })).status).toBe(401);
    await s.api('approve', { linkId, assertion: passkey().assert(challenge) });
    expect((await requestHumanLink(s.scout, 'scout.passki.eth', s.opts)).status).toBe(409); // already approved
    expect((await unlinkHuman(s.scout, 'scout.passki.eth', s.opts)).status).toBe(200);
    expect((await s.api('request', captured)).status).toBe(409); // still used after unlinking
    s.clock.t += 6 * 60_000;
    expect((await s.api('request', captured)).status).toBe(401);
  });

  test('a request signed for another site is refused here', async () => {
    const s = setup();
    for (const send of [requestHumanLink, unlinkHuman]) {
      let captured: any;
      const evil = (async (_: string, init: RequestInit) => { captured = JSON.parse(String(init.body)); return Response.json({}); }) as unknown as typeof fetch;
      await send(s.scout, 'scout.passki.eth', { ...s.opts, api: 'https://evil.example', fetch: evil });
      expect(await s.api(send === requestHumanLink ? 'request' : 'unlink', captured)).toMatchObject({ status: 403, body: { error: expect.stringContaining('another site') } });
      expect((await s.api(send === requestHumanLink ? 'request' : 'unlink', { ...captured, audience: 'https://passki.xyz' })).status).toBe(401);
    }
    const tool = AGENT_MCP_TOOLS.find((t) => t.name === 'passki_human_request')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual([]);
  });

  test('localhost passkeys count only on a plain-http dev server', async () => {
    const s = setup(), { linkId, challenge } = await s.ask();
    const assertion = passkey().assert(challenge, { origin: 'https://localhost', rpId: 'localhost' });
    const r = await s.f('https://localhost/api/agent-human/approve', { method: 'POST', body: JSON.stringify({ linkId, assertion }) });
    expect(r.status).toBe(403);
  });

  test('a new agent key needs a new approval', async () => {
    const s = setup(), next = signer(3);
    const { linkId, challenge } = await s.ask();
    const stale = await (async () => { s.names.scout = next.address; return s.api('approve', { linkId, assertion: passkey().assert(challenge) }); })();
    expect(stale.status).toBe(403);
    s.names.scout = s.scout.address;
    await s.api('approve', { linkId, assertion: passkey().assert(challenge) });
    s.names.scout = next.address;
    expect((await fetchHumanLink('scout', s.opts)).body.humanApproved).toBe(false);
    const again = await s.ask(next);
    expect((await s.api('approve', { linkId: again.linkId, assertion: passkey().assert(again.challenge) })).status).toBe(200);
  });

  test('the same passkey or the agent can remove it, and nobody else', async () => {
    const s = setup(), pk = passkey();
    const link = async () => { const r = await s.ask(); expect((await s.api('approve', { linkId: r.linkId, assertion: pk.assert(r.challenge) })).status).toBe(200); return (await s.api('agent/scout')).body.unlinkChallenge as string; };
    const c1 = await link(), agentPalias = 'scout.passki.eth';
    expect((await s.api('unlink', { agentPalias, assertion: passkey().assert(c1) })).status).toBe(403);
    expect((await s.api('unlink', { agentPalias, assertion: pk.assert('AAAA') })).status).toBe(403);
    expect((await unlinkHuman(signer(9), agentPalias, s.opts)).status).toBe(403);
    const old = pk.assert(c1);
    expect((await s.api('unlink', { agentPalias, assertion: old })).status).toBe(200);
    expect(s.db.query('SELECT count(*) AS n FROM human_passkeys').get()).toEqual({ n: 0 });
    s.clock.t += 1000;
    await link();
    expect((await s.api('unlink', { agentPalias, assertion: old })).status).toBe(403); // an old answer cannot remove a new approval
    expect((await unlinkHuman(s.scout, agentPalias, s.opts)).status).toBe(200);
    const captured = JSON.parse(String(s.sent.at(-1)!.init!.body));
    s.clock.t += 1000;
    await link();
    expect((await s.api('unlink', captured)).status).toBe(409);
    expect((await s.api('agent/scout')).body.humanApproved).toBe(true);
  });

  test('the KYA check reports it without changing the decision', async () => {
    const s = setup();
    const verify = async (humanLink: any) => {
      const h = signHttpRequestRfc9421(s.scout, { method: 'GET', url: 'https://shop.example/' }, { palias: 'scout.passki.eth' });
      const r = await handleKyaVerifyPost(new Request('https://passki.xyz/api/kya/verify', { method: 'POST', body: JSON.stringify({ method: 'GET', url: 'https://shop.example/', headers: h.headers }) }),
        { resolvePublicKey: async () => ({ bound: true, pqAddress: s.scout.address }), consumeNonce: () => true, humanLink });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    const look = (l: string) => currentHumanLink(l, s.deps);
    const before = await verify(look);
    expect(before.body).toMatchObject({ posture: 'declared_verified', human: { humanApproved: false } });
    const { linkId, challenge } = await s.ask();
    await s.api('approve', { linkId, assertion: passkey().assert(challenge) });
    const after = await verify(look);
    expect(after.body.human).toMatchObject({ humanApproved: true, identityVerified: false });
    expect([after.status, after.body.decision, after.body.riskScore]).toEqual([before.status, before.body.decision, before.body.riskScore]);
    expect(await verify(async () => { throw new Error('down'); })).toMatchObject({ status: before.status, body: { human: null } });
  });

  test('the page script parses', () => {
    const html = renderAgentHumanPageHtml('scout');
    const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
    expect(script).toContain('navigator.credentials.get');
    expect(() => new Function(script)).not.toThrow();
  });
});
