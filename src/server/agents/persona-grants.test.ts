import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  CLAIMS_PER_BONDED_OWNER_PER_DAY,
  CLAIMS_PER_CLIENT_PER_DAY,
  CLAIMS_PER_OWNER_PER_DAY,
  PERSONA_GRANT_MAX_CLAIMS,
  PasskiEnsSubnameStore,
  buildEnsClaimMessage,
  buildPersonaGrantMessage,
  buildPersonaRevokeMessage,
  personaGrantId,
  type SqlStorageLike,
} from './ens-subnames.js';
import { createEnsSubnameApp } from '../ens-subname-routes.js';
import { deriveMlDsa65Keypair, signSuiPersonalMessageMlDsa65 } from '../../sui-pq.js';

function sqlite(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as never[]));
      return { toArray: () => [] };
    },
  };
}

const addr = (n: number) => '0x' + n.toString(16).padStart(64, '0');
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const OWNER = addr(0xa1);
const DELEGATE = addr(0xd1);

async function grant(s: PasskiEnsSubnameStore, over: Partial<{ ownerSui: string; delegateSui: string; prefix: string | null; maxClaims: number; expiresAt: number; nonce: string; now: number }> = {}) {
  const ownerSui = over.ownerSui ?? OWNER;
  const nonce = over.nonce ?? 'nonce-' + Math.random().toString(36).slice(2, 12);
  return s.createPersonaGrant({
    grantId: await personaGrantId(ownerSui, nonce),
    ownerSui,
    delegateSui: over.delegateSui ?? DELEGATE,
    prefix: over.prefix ?? null,
    maxClaims: over.maxClaims ?? 10,
    expiresAt: over.expiresAt ?? NOW + 7 * DAY,
    nonce,
    authMode: 'signature',
    now: over.now ?? NOW,
  });
}

describe('persona grants — store', () => {
  test('creates a grant, rejects replayed nonces and bad terms', async () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    const g = await grant(s, { nonce: 'replay-nonce-1', prefix: 'Scout_' });
    expect(g.grantId).toMatch(/^pg_[0-9a-f]{32}$/);
    expect(g.prefix).toBe('scout-');
    expect(g.status).toBe('active');
    expect(g.remaining).toBe(10);
    await expect(grant(s, { nonce: 'replay-nonce-1' })).rejects.toThrow(/already used/);
    await expect(grant(s, { delegateSui: OWNER })).rejects.toThrow(/different address/);
    await expect(grant(s, { maxClaims: 0 })).rejects.toThrow(/maxClaims/);
    await expect(grant(s, { maxClaims: PERSONA_GRANT_MAX_CLAIMS + 1 })).rejects.toThrow(/maxClaims/);
    await expect(grant(s, { expiresAt: NOW - 1 })).rejects.toThrow(/future/);
    await expect(grant(s, { expiresAt: NOW + 400 * DAY })).rejects.toThrow(/365 days/);
    await expect(grant(s, { prefix: '-bad' })).rejects.toThrow(/Prefix/);
    expect(() => s.createPersonaGrant({ grantId: 'nope', ownerSui: OWNER, delegateSui: DELEGATE, maxClaims: 1, expiresAt: NOW + DAY, nonce: 'abcdefgh', authMode: 'operator', now: NOW })).toThrow(/grant id/);
  });

  test('a delegate claims many names under one grant (past its own 3/day), enforcing max_claims, prefix, delegate and expiry', async () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    const g = await grant(s, { prefix: 'zqp-', maxClaims: 5 });
    for (let i = 0; i < 5; i++) {
      const { record, grant: after } = s.claimViaPersonaGrant({ grantId: g.grantId, label: 'zqp-' + i, delegateSui: DELEGATE, now: NOW });
      expect(record.ownerSui).toBe(DELEGATE);
      expect(after.remaining).toBe(4 - i);
    }
    expect(5).toBeGreaterThan(CLAIMS_PER_OWNER_PER_DAY);
    expect(s.getPersonaGrant(g.grantId, NOW)!.status).toBe('exhausted');
    expect(() => s.claimViaPersonaGrant({ grantId: g.grantId, label: 'zqp-5', delegateSui: DELEGATE, now: NOW })).toThrow(/used up/);
    // re-claiming a name the delegate already holds is a free update, even when used up
    const upd = s.claimViaPersonaGrant({ grantId: g.grantId, label: 'zqp-0', delegateSui: DELEGATE, texts: { description: 'hi' }, now: NOW });
    expect(upd.record.texts.description).toBe('hi');

    const g2 = await grant(s, { prefix: 'zqp-', maxClaims: 3, expiresAt: NOW + DAY });
    expect(() => s.claimViaPersonaGrant({ grantId: g2.grantId, label: 'other-name', delegateSui: DELEGATE, now: NOW })).toThrow(/must start with "zqp-"/);
    expect(() => s.claimViaPersonaGrant({ grantId: g2.grantId, label: 'zqp-x', delegateSui: addr(0xee), now: NOW })).toThrow(/different delegate/);
    expect(() => s.claimViaPersonaGrant({ grantId: g2.grantId, label: 'zqp-x', delegateSui: DELEGATE, now: NOW + DAY + 1 })).toThrow(/expired/);
    expect(() => s.claimViaPersonaGrant({ grantId: 'pg_' + '0'.repeat(32), label: 'zqp-x', delegateSui: DELEGATE, now: NOW })).toThrow(/not found/);
    // brand protection still applies under a grant
    const g3 = await grant(s);
    expect(() => s.claimViaPersonaGrant({ grantId: g3.grantId, label: 'coinbase', delegateSui: DELEGATE, now: NOW })).toThrow(/reserved for that brand/);
  });

  test('owner pool is ' + CLAIMS_PER_BONDED_OWNER_PER_DAY + '/day across all grants and delegates; resets next day; operator bypass skips it', async () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    const a = await grant(s, { delegateSui: addr(0xd2), maxClaims: 8 });
    const b = await grant(s, { delegateSui: addr(0xd3), maxClaims: 8 });
    for (let i = 0; i < 8; i++) s.claimViaPersonaGrant({ grantId: a.grantId, label: 'pool-a-' + i, delegateSui: addr(0xd2), now: NOW });
    s.claimViaPersonaGrant({ grantId: b.grantId, label: 'pool-b-0', delegateSui: addr(0xd3), now: NOW });
    s.claimViaPersonaGrant({ grantId: b.grantId, label: 'pool-b-1', delegateSui: addr(0xd3), now: NOW });
    expect(s.personaClaimsToday(OWNER, NOW)).toBe(CLAIMS_PER_BONDED_OWNER_PER_DAY);
    expect(() => s.claimViaPersonaGrant({ grantId: b.grantId, label: 'pool-b-2', delegateSui: addr(0xd3), now: NOW })).toThrow(/per owner per day/);
    // operator token on the claim skips the daily pool (grant terms still apply)
    expect(s.claimViaPersonaGrant({ grantId: b.grantId, label: 'pool-b-2', delegateSui: addr(0xd3), bypassLimits: true, now: NOW }).record.label).toBe('pool-b-2');
    expect(s.claimViaPersonaGrant({ grantId: b.grantId, label: 'pool-b-3', delegateSui: addr(0xd3), now: NOW + DAY + 1 }).record.label).toBe('pool-b-3');
  });

  test('persona claims still respect the per-network daily limit', async () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    for (let i = 0; i < CLAIMS_PER_CLIENT_PER_DAY; i++) s.claimViaPasski({ label: 'net-' + i, ownerSui: addr(0x100 + i), clientKey: 'c1', now: NOW });
    const g = await grant(s);
    expect(() => s.claimViaPersonaGrant({ grantId: g.grantId, label: 'net-persona', delegateSui: DELEGATE, clientKey: 'c1', now: NOW })).toThrow(/this network/);
    expect(s.claimViaPersonaGrant({ grantId: g.grantId, label: 'net-persona', delegateSui: DELEGATE, clientKey: 'c2', now: NOW }).record.label).toBe('net-persona');
  });

  test('SuiNS-bonded wallets get the raised daily limit; unbonded standalone wallets keep 3/day', () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    for (let i = 0; i < CLAIMS_PER_OWNER_PER_DAY; i++) s.claimViaPasski({ label: 'solo-' + i, ownerSui: addr(0x31), now: NOW });
    expect(() => s.claimViaPasski({ label: 'solo-x', ownerSui: addr(0x31), now: NOW })).toThrow(/3 new names per wallet/);
    for (let i = 0; i < CLAIMS_PER_BONDED_OWNER_PER_DAY; i++) {
      s.claimViaPasski({ label: 'bond-' + i, ownerSui: addr(0x32), ownerDailyLimit: CLAIMS_PER_BONDED_OWNER_PER_DAY, now: NOW });
    }
    expect(() => s.claimViaPasski({ label: 'bond-x', ownerSui: addr(0x32), ownerDailyLimit: CLAIMS_PER_BONDED_OWNER_PER_DAY, now: NOW })).toThrow(/10 new names per wallet/);
  });

  test('revoking blocks new claims; cascade marks names revoked without deleting records; only the owner can revoke', async () => {
    const s = new PasskiEnsSubnameStore(sqlite());
    const g = await grant(s);
    s.claimViaPersonaGrant({ grantId: g.grantId, label: 'rv-one', delegateSui: DELEGATE, now: NOW });
    s.claimViaPersonaGrant({ grantId: g.grantId, label: 'rv-two', delegateSui: DELEGATE, now: NOW });
    expect(() => s.revokePersonaGrant({ grantId: g.grantId, ownerSui: addr(0xbad) })).toThrow(/Only the grant owner/);
    const r = s.revokePersonaGrant({ grantId: g.grantId, ownerSui: OWNER, cascade: true, now: NOW + 1 });
    expect(r.grant.status).toBe('revoked');
    expect(r.revokedNames).toBe(2);
    expect(() => s.claimViaPersonaGrant({ grantId: g.grantId, label: 'rv-three', delegateSui: DELEGATE, now: NOW + 2 })).toThrow(/revoked/);
    expect(s.lookup('passki.eth', 'rv-one')!.ownerSui).toBe(DELEGATE);
    // idempotent
    expect(s.revokePersonaGrant({ grantId: g.grantId, ownerSui: OWNER, cascade: true, now: NOW + 3 }).revokedNames).toBe(0);
    const list = s.listPersonas(OWNER, NOW + 4);
    expect(list.grants).toHaveLength(1);
    expect(list.grants[0].revokedAt).toBe(NOW + 1);
    expect(list.names.map((n) => n.status)).toEqual(['revoked', 'revoked']);
    expect(list.names.map((n) => n.fullName).sort()).toEqual(['rv-one.passki.eth', 'rv-two.passki.eth']);
  });
});

// ── HTTP routes ───────────────────────────────────────────────────────

const OPERATOR = 'op_'.padEnd(48, 'k');

function harness() {
  const store = new PasskiEnsSubnameStore(sqlite());
  const stub = {
    ensLookupSubname: async (p: string, l: string) => store.lookup(p, l),
    ensListByOwner: async (a: string) => store.listByOwner(a),
    ensClaimViaPasski: async (p: Parameters<typeof store.claimViaPasski>[0]) => store.claimViaPasski(p),
    ensCreatePersonaGrant: async (p: Parameters<typeof store.createPersonaGrant>[0]) => store.createPersonaGrant(p),
    ensRevokePersonaGrant: async (p: Parameters<typeof store.revokePersonaGrant>[0]) => store.revokePersonaGrant(p),
    ensListPersonas: async (o: string) => store.listPersonas(o),
    ensClaimViaPersona: async (p: Parameters<typeof store.claimViaPersonaGrant>[0]) => store.claimViaPersonaGrant(p),
  };
  const usage: { blobs: string[] }[] = [];
  const env = { PASSKI_X402_HUB: { idFromName: () => 'ens-registry', get: () => stub }, PASSKI_OPERATOR_TOKEN: OPERATOR, USAGE_STATS: { writeDataPoint: (p: { blobs: string[] }) => { usage.push(p); } } } as never;
  const app = createEnsSubnameApp();
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request('https://passki.xyz' + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }, env);
  const get = (path: string) => app.request('https://passki.xyz' + path, {}, env);
  return { store, post, get, usage };
}

const enc = new TextEncoder();
function mldsa(fill: number) {
  const kp = deriveMlDsa65Keypair(new Uint8Array(32).fill(fill));
  return {
    address: kp.address,
    sign: (msg: string) => signSuiPersonalMessageMlDsa65(enc.encode(msg), kp.secretKey, kp.publicKey).signature,
  };
}

function grantBody(ownerSui: string, delegateSui: string, extra: Record<string, unknown> = {}) {
  return {
    ownerSui,
    delegateSui,
    prefix: 'zqr-',
    maxClaims: 3,
    expiresAt: Date.now() + 7 * DAY,
    nonce: 'n-' + Math.random().toString(36).slice(2, 12),
    timestamp: Date.now(),
    ...extra,
  };
}

async function claimAsDelegate(post: ReturnType<typeof harness>['post'], d: ReturnType<typeof mldsa>, label: string, grantId?: string, signGrantId = grantId) {
  const timestamp = Date.now();
  const msg = buildEnsClaimMessage({ action: 'claim', fullName: label + '.passki.eth', ownerSui: d.address, timestamp, grantId: signGrantId });
  return post('/claim', { label, parent: 'passki.eth', ownerSui: d.address, timestamp, signature: d.sign(msg), ...(grantId ? { grantId } : {}) });
}

describe('persona grants — HTTP routes', () => {
  test('ML-DSA-65 owner signs a grant; delegate claims several names; list shows them; tampering is rejected', async () => {
    const { post, get, store } = harness();
    const owner = mldsa(0x31);
    const delegate = mldsa(0x32);
    const body = grantBody(owner.address, delegate.address);
    const signature = owner.sign(buildPersonaGrantMessage(body as never));

    // tampered: owner signed maxClaims 3, request says 50
    const tampered = await post('/persona/grant', { ...body, maxClaims: 50, signature });
    expect(tampered.status).toBe(403);
    // signed by someone else
    const forged = await post('/persona/grant', { ...body, signature: delegate.sign(buildPersonaGrantMessage(body as never)) });
    expect(forged.status).toBe(403);
    // no signature, no operator token
    expect((await post('/persona/grant', body)).status).toBe(401);
    // wrong operator token is not an operator
    expect((await post('/persona/grant', body, { 'x-passki-operator': 'wrong'.padEnd(48, 'z') })).status).toBe(401);

    const ok = await post('/persona/grant', { ...body, signature });
    expect(ok.status).toBe(200);
    const { grant } = (await ok.json()) as { grant: { grantId: string; authMode: string; status: string; prefix: string } };
    expect(grant.grantId).toBe(await personaGrantId(owner.address, body.nonce));
    expect(grant.authMode).toBe('signature');
    expect(grant.prefix).toBe('zqr-');
    // same signed grant can't be replayed
    expect((await post('/persona/grant', { ...body, signature })).status).toBe(409);

    for (const label of ['zqr-alpha', 'zqr-beta', 'zqr-gamma']) {
      const res = await claimAsDelegate(post, delegate, label, grant.grantId);
      expect(res.status).toBe(200);
      const j = (await res.json()) as { record: { ownerSui: string }; persona: { grantId: string; owner: string } };
      expect(j.record.ownerSui).toBe(delegate.address);
      expect(j.persona.owner).toBe(owner.address);
    }
    const over = await claimAsDelegate(post, delegate, 'zqr-delta', grant.grantId);
    expect(over.status).toBe(400);
    expect(((await over.json()) as { error: string }).error).toMatch(/used up/);
    // a claim signature that doesn't commit to the grant id is rejected
    const unbound = await claimAsDelegate(post, delegate, 'zqr-epsilon', grant.grantId, undefined);
    expect([400, 403]).toContain(unbound.status);
    expect(store.lookup('passki.eth', 'zqr-epsilon')).toBeNull();
    expect((await post('/claim', { label: 'zqr-x', ownerSui: delegate.address, timestamp: Date.now(), signature: 'x', grantId: 'bogus' })).status).toBe(400);

    const list = await get('/personas/' + owner.address);
    expect(list.status).toBe(200);
    const lj = (await list.json()) as { grants: Array<{ status: string; claimed: number }>; names: Array<{ fullName: string }>; dailyLimit: number };
    expect(lj.grants[0]).toMatchObject({ status: 'exhausted', claimed: 3 });
    expect(lj.names.map((n) => n.fullName).sort()).toEqual(['zqr-alpha.passki.eth', 'zqr-beta.passki.eth', 'zqr-gamma.passki.eth']);
    expect(lj.dailyLimit).toBe(CLAIMS_PER_BONDED_OWNER_PER_DAY);
    expect((await get('/personas/0x123')).status).toBe(400);
  });

  test('human Ed25519 wallet grant, then signed revoke blocks further claims', async () => {
    const { post } = harness();
    const human = Ed25519Keypair.fromSecretKey(new Uint8Array(32).fill(0x44));
    const ownerSui = human.getPublicKey().toSuiAddress().toLowerCase();
    const delegate = mldsa(0x45);
    const body = grantBody(ownerSui, delegate.address, { prefix: null, maxClaims: 5 });
    const { signature } = await human.signPersonalMessage(enc.encode(buildPersonaGrantMessage(body as never)));
    const res = await post('/persona/grant', { ...body, signature });
    expect(res.status).toBe(200);
    const { grant } = (await res.json()) as { grant: { grantId: string } };
    expect((await claimAsDelegate(post, delegate, 'zqh-first', grant.grantId)).status).toBe(200);

    const timestamp = Date.now();
    // tampered revoke (signed cascade=false, sent cascade=true)
    const sigNoCascade = (await human.signPersonalMessage(enc.encode(buildPersonaRevokeMessage({ ownerSui, grantId: grant.grantId, cascade: false, timestamp })))).signature;
    expect((await post('/persona/revoke', { ownerSui, grantId: grant.grantId, cascade: true, timestamp, signature: sigNoCascade })).status).toBe(403);
    // someone else can't revoke
    const other = mldsa(0x46);
    const otherSig = other.sign(buildPersonaRevokeMessage({ ownerSui: other.address, grantId: grant.grantId, cascade: false, timestamp }));
    expect((await post('/persona/revoke', { ownerSui: other.address, grantId: grant.grantId, timestamp, signature: otherSig })).status).toBe(403);

    const sig = (await human.signPersonalMessage(enc.encode(buildPersonaRevokeMessage({ ownerSui, grantId: grant.grantId, cascade: true, timestamp })))).signature;
    const rv = await post('/persona/revoke', { ownerSui, grantId: grant.grantId, cascade: true, timestamp, signature: sig });
    expect(rv.status).toBe(200);
    expect(((await rv.json()) as { revokedNames: number }).revokedNames).toBe(1);
    const blocked = await claimAsDelegate(post, delegate, 'zqh-second', grant.grantId);
    expect(blocked.status).toBe(400);
    expect(((await blocked.json()) as { error: string }).error).toMatch(/revoked/);
  });

  test('Grok Build operator token creates and revokes grants without an owner signature', async () => {
    const { post, get } = harness();
    const fleet = addr(0xf1ee7);
    const delegate = mldsa(0x51);
    const body = grantBody(fleet, delegate.address, { prefix: 'grok-', maxClaims: 10 });
    const res = await post('/persona/grant', body, { 'x-passki-operator': OPERATOR });
    expect(res.status).toBe(200);
    const { grant } = (await res.json()) as { grant: { grantId: string; authMode: string } };
    expect(grant.authMode).toBe('operator');
    for (const label of ['grok-scout', 'grok-trader', 'grok-writer', 'grok-reviewer']) {
      expect((await claimAsDelegate(post, delegate, label, grant.grantId)).status).toBe(200);
    }
    const lj = (await (await get('/personas/' + fleet)).json()) as { names: unknown[]; claimsToday: number };
    expect(lj.names).toHaveLength(4);
    expect(lj.claimsToday).toBe(4);
    expect((await post('/persona/revoke', { ownerSui: fleet, grantId: grant.grantId })).status).toBe(401);
    const rv = await post('/persona/revoke', { ownerSui: fleet, grantId: grant.grantId }, { 'x-passki-operator': OPERATOR });
    expect(rv.status).toBe(200);
    expect((await claimAsDelegate(post, delegate, 'grok-late', grant.grantId)).status).toBe(400);
    expect((await post('/persona/revoke', { ownerSui: fleet, grantId: 'pg_' + 'f'.repeat(32) }, { 'x-passki-operator': OPERATOR })).status).toBe(404);
  });

  test('plain claims without a grant behave exactly as before', async () => {
    const { post } = harness();
    const solo = mldsa(0x61);
    expect((await claimAsDelegate(post, solo, 'zqs-plain')).status).toBe(200);
  });

  test('each name claimed is counted once, with its parent and no label or address', async () => {
    const { post, usage } = harness();
    const solo = mldsa(0x62);
    expect((await post('/claim', { label: 'zqs-bad', parent: 'passki.eth', ownerSui: solo.address, timestamp: Date.now(), signature: 'x' })).status).not.toBe(200);
    expect(usage).toHaveLength(0);
    expect((await claimAsDelegate(post, solo, 'zqs-counted')).status).toBe(200);
    expect(usage.map((p) => p.blobs)).toEqual([['name_claim', 'passki.eth', '']]);
    expect(JSON.stringify(usage)).not.toContain(solo.address);
  });
});
