import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { p256 } from '@noble/curves/nist.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { buildPasskiLoginMessage } from '../../passki-login-message.js';
import { renderMandatesPageHtml } from '../spend-mandate-page.js';
import {
  SpendMandateStore, MandateIndexStore, parseMandateBody, mandateHashHex, mandateChallenge,
  handleMandateChallenge, handleMandateCreate, handleMandateListOwner, handleMandateGetAgent,
  handleMandateCheck, handleMandateRevoke, enforceSignedAgentPayment, recordSignedAgentPayment,
  evaluateMandate, categoryForPath, type SpendMandateDeps, type SpendMandateBody,
} from '../spend-mandate.js';

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha = (b: Uint8Array | string) => new Uint8Array(new Bun.CryptoHasher('sha256').update(b).digest());

function sqlFrom(db: Database) {
  return {
    exec(q: string, ...b: unknown[]) {
      const s = db.query(q);
      if (/^\s*SELECT/i.test(q)) {
        const r = s.all(...(b as never[])) as Record<string, unknown>[];
        return { toArray: () => r };
      }
      s.run(...(b as never[]));
      return { toArray: () => [] };
    },
  };
}

function passkey(id = crypto.getRandomValues(new Uint8Array(16))) {
  const sk = p256.utils.randomSecretKey();
  const spki = new Uint8Array([...Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), ...p256.getPublicKey(sk, false)]);
  return {
    publicKey: b64u(spki),
    assert(challenge: string, o: { origin?: string; rpId?: string; flags?: number } = {}) {
      const client = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge, origin: o.origin ?? 'https://passki.xyz', crossOrigin: false }));
      const auth = new Uint8Array([...sha(o.rpId ?? 'passki.xyz'), o.flags ?? 0x05, 0, 0, 0, 1]);
      const msg = new Uint8Array([...auth, ...sha(client)]);
      const s = p256.Signature.fromBytes(p256.sign(msg, sk));
      return { credentialId: b64u(id), clientDataJSON: b64u(client), authenticatorData: b64u(auth), signature: b64u(s.toBytes('der')), publicKey: b64u(spki) };
    },
  };
}


const ownerKeys: Record<string, Ed25519Keypair> = {};
const owners: Record<string, string> = {};
function ownerKey(label: string): Ed25519Keypair {
  if (!ownerKeys[label]) {
    ownerKeys[label] = new Ed25519Keypair();
    owners[label] = ownerKeys[label].toSuiAddress();
  }
  return ownerKeys[label];
}
async function loginFor(label: string, nonce: string, o: { domain?: string; name?: string; issuedAt?: string; expiresAt?: string } = {}) {
  const kp = ownerKey(label);
  const domain = o.domain ?? 'passki.xyz';
  const message = buildPasskiLoginMessage({
    domain,
    name: o.name ?? label + '.passki.eth',
    address: kp.toSuiAddress(),
    uri: 'https://' + domain,
    nonce,
    issuedAt: o.issuedAt ?? '2027-01-01T11:55:00.000Z',
    expirationTime: o.expiresAt ?? '2027-01-01T12:10:00.000Z',
  });
  const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(message));
  return { message, signature };
}

const AGENT_KEY = '0x' + 'ab'.repeat(32);

function draft(over: Partial<SpendMandateBody> = {}): SpendMandateBody {
  return {
    version: 'passki-spend-mandate/v1',
    ownerPalias: 'brando.passki.eth',
    agentPalias: 'juno-agent.passki.eth',
    agentKeyId: AGENT_KEY,
    asset: 'USDC',
    dailyCap: '10000',
    totalCap: '25000',
    allowedPayees: ['brando.passki.eth'],
    allowedCategories: ['ai', 'license'],
    expiresAt: '2027-06-01T00:00:00.000Z',
    nonce: 'n' + crypto.getRandomValues(new Uint8Array(12)).reduce((s, b) => s + (b % 36).toString(36), '').padEnd(16, 'a').slice(0, 16),
    ...over,
  };
}

function setup() {
  const ownerDb = new Database(':memory:');
  const indexDb = new Database(':memory:');
  const store = new SpendMandateStore(sqlFrom(ownerDb));
  const index = new MandateIndexStore(sqlFrom(indexDb));
  const clock = { t: Date.parse('2027-01-01T12:00:00Z') };
  const asyncStore = new Proxy(store, { get: (o, k) => async (...a: unknown[]) => (o as never as Record<string | symbol, (...x: unknown[]) => unknown>)[k]!(...a) });
  const asyncIndex = new Proxy(index, { get: (o, k) => async (...a: unknown[]) => (o as never as Record<string | symbol, (...x: unknown[]) => unknown>)[k]!(...a) });
  const deps: SpendMandateDeps = {
    storeForOwner: () => asyncStore as never,
    index: asyncIndex as never,
    lookupPq: async (label) => label === 'juno-agent' ? { claimed: true, pqAddress: AGENT_KEY } : { claimed: false, pqAddress: null },
    resolveName: async (label) => owners[label] ? [owners[label]] : [],
    now: () => new Date(clock.t),
  };
  const api = async (path: string, body?: unknown, method?: string) => {
    const url = 'https://passki.xyz/api/mandates' + path;
    const req = new Request(url, body !== undefined ? { method: method ?? 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { method: method ?? 'GET' });
    let res: Response;
    if (path === '/challenge') res = await handleMandateChallenge(req, deps);
    else if (path === '' || path === '/') res = await handleMandateCreate(req, deps);
    else if (path.startsWith('/owner/')) res = await handleMandateListOwner(req, path.slice(7), deps);
    else if (path.startsWith('/agent/')) res = await handleMandateGetAgent(req, path.slice(7), deps);
    else if (path === '/check') res = await handleMandateCheck(req, deps);
    else if (path.endsWith('/revoke')) res = await handleMandateRevoke(req, path.slice(1, -7), deps);
    else throw new Error('unknown ' + path);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return { store, index, clock, deps, api };
}

describe('canonical spend mandate', () => {
  test('normalizes paliases, sorts allowlists, and hashes stably', async () => {
    const parsed = parseMandateBody({
      version: 'passki-spend-mandate/v1', ownerPalias: 'Brando', agentPalias: '@juno-agent.passki.eth',
      agentKeyId: AGENT_KEY.toUpperCase().replace('0X', '0x'), asset: 'USDC', dailyCap: '10000', totalCap: '25000',
      allowedPayees: ['brando', '0x' + '11'.repeat(32)], allowedCategories: ['license', 'ai'],
      expiresAt: '2027-06-01T00:00:00Z', nonce: 'abcdefghijklmnop',
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.body.ownerPalias).toBe('brando.passki.eth');
    expect(parsed.body.allowedCategories).toEqual(['ai', 'license']);
    const h1 = await mandateHashHex(parsed.body);
    const h2 = await mandateHashHex(parsed.body);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(await mandateChallenge(parsed.body)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  test('rejects a daily cap above the total cap', () => {
    expect(parseMandateBody(draft({ dailyCap: '9', totalCap: '8' })).ok).toBe(false);
  });
});

describe('passkey-signed mandate API', () => {
  test('creates, lists spend vs cap, checks, and revokes with a Sign in with Passki login', async () => {
    const s = setup(), pk = passkey();
    const mandate = draft({ nonce: 'abcdefghijklmnop' });
    const prepared = (await s.api('/challenge', { mandate })).body;
    const created = await s.api('', { mandate, login: await loginFor('brando', prepared.loginNonce as string) });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('active');
    const listed = await s.api('/owner/brando');
    expect(listed.body.mandates).toHaveLength(1);
    expect(listed.body.mandates[0].spentTotal).toBe('0');
    expect(JSON.stringify(listed.body)).not.toContain(pk.publicKey);
    const shown = await s.api('/agent/juno-agent');
    expect(shown.body.mandate.agentPalias).toBe('juno-agent.passki.eth');
    const ok = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '4000', payee: 'brando.passki.eth', category: 'ai' });
    expect(ok.status).toBe(200);
    expect(ok.body.allowed).toBe(true);
    const over = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '10001', payee: 'brando.passki.eth', category: 'ai' });
    expect(over.status).toBe(403);
    expect(over.body.reason).toBe('daily_cap_exceeded');
    const off = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '1', payee: 'other.passki.eth', category: 'ai' });
    expect(off.body.reason).toBe('payee_not_allowed');
    const cat = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'search' });
    expect(cat.body.reason).toBe('category_not_allowed');
    const badCat = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'wire' });
    expect(badCat.status).toBe(400);
    expect(badCat.body.error).toBe('category must be ai, search, license, call, or inbox');

    const rec = s.store.get(created.body.mandateId)!;
    const revokeNonce = (await s.api('/owner/brando')).body.mandates[0].revokeLoginNonce as string;
    const revoked = await s.api('/' + rec.mandateId + '/revoke', { ownerPalias: 'brando', login: await loginFor('brando', revokeNonce) });
    expect(revoked.status).toBe(200);
    const after = await s.api('/check', { agentPalias: 'juno-agent', asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'ai' });
    expect(after.body.reason).toBe('no_mandate');
  });

  test('missing login is 401; a malformed body stays 400', async () => {
    const s = setup();
    const mandate = draft({ nonce: 'noassertionnonce1' });
    const missing = await s.api('', { mandate });
    expect(missing.status).toBe(401);
    expect(missing.body.reason).toBe('login_required');
    expect(String(missing.body.error)).toMatch(/Sign in with Passki/);
    const malformed = await handleMandateCreate(new Request('https://passki.xyz/api/mandates', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not-json',
    }), s.deps);
    expect(malformed.status).toBe(400);
    const revokeMissing = await s.api('/md-' + 'a'.repeat(24) + '/revoke', { ownerPalias: 'brando' });
    expect(revokeMissing.status).toBe(404);
    const revokeBadOwner = await s.api('/md-' + 'a'.repeat(24) + '/revoke', {});
    expect(revokeBadOwner.status).toBe(400);
  });

  test('refuses a raw passkey assertion, including a first mandate passkey for the owner', async () => {
    const s = setup(), pk = passkey();
    const mandate = draft({ nonce: 'ponmlkjihgfedcba' });
    const challenge = (await s.api('/challenge', { mandate })).body.challenge as string;
    const refused = await s.api('', { mandate, assertion: pk.assert(challenge) });
    expect(refused.status).toBe(401);
    expect(refused.body.reason).toBe('login_required');
    expect(s.store.getPasskey('brando')).toBeNull();
  });

  test('rejects a login for the wrong name, and a login bound to a different mandate', async () => {
    const s = setup();
    ownerKey('juno-agent');
    const mandate = draft({ nonce: 'wrongnamewrongna' });
    const nonce = (await s.api('/challenge', { mandate })).body.loginNonce as string;
    const wrong = await s.api('', { mandate, login: await loginFor('juno-agent', nonce) });
    expect(wrong.status).toBe(403);
    expect(wrong.body.reason).toBe('wrong_owner');

    const other = draft({ nonce: 'othermandateother' });
    const otherNonce = (await s.api('/challenge', { mandate: other })).body.loginNonce as string;
    expect(otherNonce).not.toBe(nonce);
    const rebound = await s.api('', { mandate, login: await loginFor('brando', otherNonce) });
    expect(rebound.status).toBe(403);
    expect(rebound.body.reason).toBe('login_not_bound');

    const unbound = await s.api('', { mandate, login: await loginFor('brando', 'randomnonce1234') });
    expect(unbound.status).toBe(403);
    expect(unbound.body.reason).toBe('login_not_bound');
    expect((await s.api('/owner/brando')).body.mandates).toHaveLength(0);
  });

  test('rejects a replayed login', async () => {
    const s = setup();
    const mandate = draft({ nonce: 'replayreplayrepl' });
    const nonce = (await s.api('/challenge', { mandate })).body.loginNonce as string;
    const login = await loginFor('brando', nonce);
    expect((await s.api('', { mandate, login })).status).toBe(201);
    const again = await s.api('', { mandate, login });
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('login_replayed');
  });
});

describe('paid-path enforcement', () => {
  test('lets unsigned or unmandated agents through, and 403s over-cap or off-list signed agents', async () => {
    const s = setup(), pk = passkey();
    expect(await enforceSignedAgentPayment(s.deps, { agentPalias: null, asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'ai' })).toBeNull();
    expect(await enforceSignedAgentPayment(s.deps, { agentPalias: 'juno-agent.passki.eth', asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'ai' })).toBeNull();

    const mandate = draft({ nonce: 'zzzzzzzzzzzzzzzz' });
    const nonce = (await s.api('/challenge', { mandate })).body.loginNonce as string;
    expect((await s.api('', { mandate, login: await loginFor('brando', nonce) })).status).toBe(201);

    const denied = await enforceSignedAgentPayment(s.deps, { agentPalias: 'juno-agent.passki.eth', agentKeyId: AGENT_KEY, asset: 'USDC', amount: '10001', payee: 'brando.passki.eth', category: 'ai' });
    expect(denied?.status).toBe(403);
    expect(await denied!.json()).toMatchObject({ reason: 'daily_cap_exceeded' });

    const allowed = await enforceSignedAgentPayment(s.deps, { agentPalias: 'juno-agent.passki.eth', agentKeyId: AGENT_KEY, asset: 'USDC', amount: '4000', payee: 'brando.passki.eth', category: 'license' });
    expect(allowed).toBeNull();
    const inboxDenied = await enforceSignedAgentPayment(s.deps, { agentPalias: 'juno-agent.passki.eth', agentKeyId: AGENT_KEY, asset: 'USDC', amount: '4000', payee: 'brando.passki.eth', category: 'inbox' });
    expect(inboxDenied?.status).toBe(403);
    expect(await inboxDenied!.json()).toMatchObject({ reason: 'category_not_allowed' });
    await recordSignedAgentPayment(s.deps, { agentPalias: 'juno-agent.passki.eth', amount: '4000' });
    const listed = await s.api('/owner/brando');
    expect(listed.body.mandates[0].spentTotal).toBe('4000');
    expect(listed.body.mandates[0].spentToday).toBe('4000');
  });

  test('maps paid inbox postage to the inbox category', () => {
    expect(categoryForPath('/api/email/bond/release')).toBe('inbox');
    expect(categoryForPath('/api/email/bond/bond_abc')).toBe('inbox');
    expect(categoryForPath('/pay/email/bond_abc')).toBe('inbox');
  });

  test('evaluateMandate reports expiry', () => {
    const body = draft({ nonce: 'expiryexpiryexpi' });
    const rec = {
      mandateId: 'md-' + 'a'.repeat(24), ownerLabel: 'brando', agentLabel: 'juno-agent', body,
      mandateHash: '00'.repeat(32), credentialId: 'x', status: 'active' as const, createdAt: '2027-01-01T00:00:00.000Z', revokedAt: null, spentTotal: '0',
    };
    const r = evaluateMandate(rec, [], { agentLabel: 'juno-agent', asset: 'USDC', amount: '1', payee: 'brando.passki.eth', category: 'ai', nowMs: Date.parse('2027-07-01T00:00:00Z') });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('expired');
  });
});

describe('/mandates page', () => {
  test('renders the current black, silver, white and pink style and passkey controls', () => {
    const html = renderMandatesPageHtml();
    expect(html).toContain('Spend mandates');
    expect(html).toContain('#f29bd4');
    expect(html).toContain('#090709');
    expect(html).toContain('Sign in with Passki');
    expect(html).toContain('/login.js');
    expect(html).not.toContain('navigator.credentials');
    expect(html).toContain('/api/mandates');
    expect(html).toContain('Revoke');
    expect(html).not.toContain('.innerHTML');
    expect(html).toContain('input[type=checkbox]{width:auto');
    expect(html).toContain('value="inbox"');
    expect(html).toContain('Your name');
    expect(html).toContain('href="/me"');
  });
});
