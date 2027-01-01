import { describe, expect, test } from 'bun:test';
import { handleCallRequest, type CallableStore } from './callable-names.js';
import { suiPayCredentialFromX402, suiPayX402Accept, buildPasskiSuiPayChallenge, decodeSuiPayProof } from './suipay-verify.js';
import { buildAgentAccount, handleAgentAccountPage, NOT_FDIC_INSURED } from './agent-accounts.js';
import { readGrantState, grantLinkChallenge } from './suipay-grant-link.js';
import { SpendMandateStore } from './spend-mandate.js';
import { suiPaySellerManifest } from './suipay-seller-manifest.js';
import { catalogMandateDecision, isTrustedCatalogUrl, discoverSuiPayServices } from '../../packages/passki-agent/src/suipay-catalog.js';
import { Database } from 'bun:sqlite';

const OWNER = '0x' + 'c1'.repeat(32);
const NOW = Date.UTC(2026, 11, 11, 4, 0, 0);

function memoryStore(): CallableStore {
  return {
    async getConfig() { return null; },
    async putConfig() {},
    async claim() { return true; },
    async issueNonce() {},
    async consumeNonce() { return false; },
    async listEnabled() { return []; },
  } as unknown as CallableStore;
}
const callDeps = (fetchSuiPayTx?: (d: string) => Promise<null>) => ({
  store: memoryStore(),
  resolveName: async (label: string) => (label === 'brando' ? [OWNER] : []),
  fetchTx: async () => null,
  ...(fetchSuiPayTx ? { fetchSuiPayTx } : {}),
  now: () => NOW,
  answerAi: async () => 'answer',
  fetchForward: async () => ({ ok: true as const, status: 200, body: {} }),
});
const unpaid = (headers: Record<string, string> = {}) => new Request('https://passki.xyz/call/brando', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ prompt: 'hello' }),
});

describe('SuiPay dialects on /call', () => {
  test('402 carries the MPP offer and the same offer as an x402 suipay accept', async () => {
    const res = await handleCallRequest(unpaid(), 'brando', { CF_HMAC_SECRET: 'x' }, callDeps() as never);
    expect(res.status).toBe(402);
    expect(res.headers.get('www-authenticate') || '').toMatch(/realm="suipay"/);
    const body = await res.json() as { accepts: Array<{ scheme: string; asset: string; amount: string; extra: { suipay?: { challengeId: string } } }> };
    expect(body.accepts[0]!.scheme).toBe('exact');
    const sp = body.accepts.find((a) => a.scheme === 'suipay');
    expect(sp).toBeDefined();
    expect(sp!.amount).toBe('5000');
    const hdr = JSON.parse(Buffer.from(res.headers.get('payment-required')!, 'base64').toString());
    expect(hdr.accepts.some((a: { scheme: string }) => a.scheme === 'suipay')).toBe(true);
    const id = /id="([^"]+)"/.exec(res.headers.get('www-authenticate')!)![1];
    expect(sp!.extra.suipay!.challengeId).toBe(id);
  });

  test('a fake SuiPay digest sent in the x402 dialect is refused', async () => {
    const payload = { x402Version: 2, scheme: 'suipay', network: 'sui:mainnet', payload: { digest: '9'.repeat(43), payer: OWNER, challengeId: 'sp_fake' } };
    const res = await handleCallRequest(unpaid({ 'payment-signature': Buffer.from(JSON.stringify(payload)).toString('base64') }), 'brando', { CF_HMAC_SECRET: 'x' }, callDeps(async () => null) as never);
    expect(res.status).toBe(402);
    const body = await res.json() as { error?: string };
    expect(body.error).toMatch(/not found/i);
  });

  test('x402 suipay credential converts to an MPP proof; exact scheme is left alone', () => {
    const c = suiPayCredentialFromX402(Buffer.from(JSON.stringify({ scheme: 'suipay', payload: { digest: 'A'.repeat(43), payer: OWNER, challengeId: 'sp_1' } })).toString('base64'));
    expect(c?.kind).toBe('proof');
    const d = decodeSuiPayProof((c as { authorization: string }).authorization);
    expect(d && !('error' in d) && d.challengeId).toBe('sp_1');
    expect(suiPayCredentialFromX402(Buffer.from(JSON.stringify({ scheme: 'exact', payload: { digest: 'A'.repeat(43) } })).toString('base64'))).toBeNull();
    expect(suiPayCredentialFromX402(Buffer.from(JSON.stringify({ scheme: 'suipay', payload: { digest: 'A'.repeat(43) } })).toString('base64'))?.kind).toBe('error');
  });

  test('x402 accept mirrors the offer', async () => {
    const { offer } = await buildPasskiSuiPayChallenge({ resource: 'https://passki.xyz/x', description: 'd', amount: 5000, payTo: OWNER });
    const a = suiPayX402Accept(offer) as { extra: { paymentFlow: string } };
    expect(a.extra.paymentFlow).toBe('upfront');
  });
});

function sqlStore() {
  const db = new Database(':memory:');
  const sql = { exec: (q: string, ...args: unknown[]) => { const rows = db.query(q).all(...(args as never[])); return { toArray: () => rows }; } };
  return new SpendMandateStore(sql as never);
}

const grant = (over: Record<string, unknown> = {}) => ({
  grant: {
    id: '0x' + '11'.repeat(32), type: 't', coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
    accountId: '0x' + '22'.repeat(32), owner: OWNER, delegate: '0x' + 'ab'.repeat(32), scopeKind: 1, policyIds: [],
    totalBudget: 5_000_000n, totalSpent: 1_000_000n, maxPerPayment: 500_000n, expiresAtMs: 0n, paused: false, revoked: false, ...over,
  },
  account: { id: '0x' + '22'.repeat(32), type: 't', coinType: '', owner: OWNER, balance: 9_000_000n, nextPolicyId: 0n, paused: false, revoked: false, policies: [] },
  policies: [], remainingBudget: 4_000_000n, active: true,
});

describe('mandate grant links and agent accounts', () => {
  test('grant links are stored, replaced and removed', () => {
    const s = sqlStore();
    s.linkGrant('md-' + 'a'.repeat(24), '0x' + '11'.repeat(32), 'now');
    expect(s.grantLink('md-' + 'a'.repeat(24))?.grantId).toBe('0x' + '11'.repeat(32));
    s.unlinkGrant('md-' + 'a'.repeat(24));
    expect(s.grantLink('md-' + 'a'.repeat(24))).toBeNull();
  });

  test('grant state reports caps and delegate match', async () => {
    const st = await readGrantState('0x' + '11'.repeat(32), '0x' + 'ab'.repeat(32), async () => grant() as never);
    expect(st.found).toBe(true);
    expect(st.remainingBudget).toBe('4000000');
    expect(st.maxPerPayment).toBe('500000');
    expect(st.asset).toBe('USDC');
    expect(st.delegateMatchesAgentKey).toBe(true);
    const missing = await readGrantState('0x' + '11'.repeat(32), null, async () => null);
    expect(missing.found).toBe(false);
  });

  test('link and unlink challenges differ', async () => {
    const rec = { mandateId: 'md-' + 'a'.repeat(24), mandateHash: 'h', body: { ownerPalias: 'brando.passki.eth' } } as never;
    expect(await grantLinkChallenge(rec, '0x' + '11'.repeat(32))).not.toBe(await grantLinkChallenge(rec, null));
  });

  const mandateDeps = (linked: boolean) => {
    const s = sqlStore();
    const rec = {
      mandateId: 'md-' + 'b'.repeat(24), ownerLabel: 'brando', agentLabel: 'juno-agent',
      body: { version: 'passki-spend-mandate/v1', ownerPalias: 'brando.passki.eth', agentPalias: 'juno-agent.passki.eth', agentKeyId: '0x' + 'ab'.repeat(32), asset: 'USDC', dailyCap: '1000000', totalCap: '5000000', allowedPayees: ['brando.passki.eth'], allowedCategories: ['call'], expiresAt: '2099-01-01T00:00:00.000Z', nonce: 'n'.repeat(16) },
      mandateHash: 'h', credentialId: 'c', status: 'active', createdAt: 'x', revokedAt: null, spentTotal: '0',
    };
    if (linked) s.linkGrant(rec.mandateId, '0x' + '11'.repeat(32), 'now');
    return {
      storeForOwner: () => ({ ...s, get: async () => rec, ticks: async () => [], grantLink: async (id: string) => s.grantLink(id) }) as never,
      index: { lookup: async () => ({ ownerLabel: 'brando', mandateId: rec.mandateId }), bind: async () => {}, unbind: async () => {} },
      lookupPq: async () => ({ claimed: true, pqAddress: null }),
    };
  };

  test('agent account shows PQ key type, linked grant and says not FDIC insured', async () => {
    const acct = await buildAgentAccount('juno-agent', {
      mandates: mandateDeps(true) as never,
      lookupPq: async () => ({ claimed: true, pqAddress: '0x' + 'ab'.repeat(32) }),
      inspectGrant: async () => grant() as never,
    });
    expect(acct!.identity.keyType).toBe('ML-DSA-65');
    expect(acct!.lossCap.onchain?.state.remainingBudget).toBe('4000000');
    expect(acct!.guarantees.insurance.fdicInsured).toBe(false);
    expect(acct!.providers).toEqual([]);
    const page = await handleAgentAccountPage('juno-agent', {
      mandates: mandateDeps(true) as never,
      lookupPq: async () => ({ claimed: true, pqAddress: '0x' + 'ab'.repeat(32) }),
      inspectGrant: async () => grant() as never,
    });
    const html = await page.text();
    expect(html).toContain('Loss-capped agent account');
    expect(html).toContain('Not FDIC insured');
    expect(html).toContain('ML-DSA-65');
    expect(html).not.toMatch(/FDIC[- ]insured agent|insured by/i);
    expect(NOT_FDIC_INSURED).toContain('January 18, 2027');
  });

  test('agent without a linked grant says the cap is off chain', async () => {
    const acct = await buildAgentAccount('juno-agent', { mandates: mandateDeps(false) as never, lookupPq: async () => ({ claimed: true, pqAddress: null }) });
    expect(acct!.lossCap.onchain).toBeNull();
    expect(acct!.lossCap.summary).toMatch(/off chain/);
  });
});

describe('SuiPay catalog for agents', () => {
  test('only https sui.io hosts are trusted', () => {
    expect(isTrustedCatalogUrl('https://suipay-gateway.sui.io/paid/weather')).toBe(true);
    expect(isTrustedCatalogUrl('http://suipay-gateway.sui.io/x')).toBe(false);
    expect(isTrustedCatalogUrl('https://evil.example/sui.io')).toBe(false);
  });

  test('discovery drops malformed entries', async () => {
    const f = (async () => new Response(JSON.stringify({ services: [
      { id: 'a', resourceUrl: 'https://suipay-gateway.sui.io/a', price: '1000', payTo: OWNER },
      { id: 'b', resourceUrl: 'https://suipay-gateway.sui.io/b', price: '1.5' },
    ] }))) as unknown as typeof fetch;
    const list = await discoverSuiPayServices('', { fetch: f });
    expect(list.map((s) => s.id)).toEqual(['a']);
  });

  const mandateFetch = (mandate: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/mandates/agent/')) return Response.json(mandate);
    if (u.includes('/api/mandates/check')) {
      const b = JSON.parse(String(init?.body));
      return b.amount === '999999' ? Response.json({ ok: false, allowed: false, reason: 'total_cap_exceeded' }, { status: 403 }) : Response.json({ ok: true, allowed: true });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;

  test('catalog payment is refused outside the mandate and allowed inside it', async () => {
    const m = { ok: true, agentPalias: 'juno-agent.passki.eth', status: 'active', mandateId: 'md-1', mandate: { allowedCategories: ['search'], allowedPayees: [] } };
    const agent = { fullName: 'juno-agent.passki.eth', address: OWNER };
    const noCat = await catalogMandateDecision(agent, { price: '1000', payTo: OWNER }, undefined, { fetch: mandateFetch(m) });
    expect(noCat.allowed).toBe(false);
    const wrongCat = await catalogMandateDecision(agent, { price: '1000', payTo: OWNER }, 'call', { fetch: mandateFetch(m) });
    expect(wrongCat.allowed).toBe(false);
    const over = await catalogMandateDecision(agent, { price: '999999', payTo: OWNER }, 'search', { fetch: mandateFetch(m) });
    expect(over.allowed).toBe(false);
    const ok = await catalogMandateDecision(agent, { price: '1000', payTo: OWNER }, 'search', { fetch: mandateFetch(m) });
    expect(ok.allowed).toBe(true);
  });
});

test('seller manifest is a draft and lists fixed-price routes only', () => {
  const m = suiPaySellerManifest();
  expect(m.status).toBe('prepared-not-registered');
  expect(m.services.every((s) => /^\d+$/.test(s.price))).toBe(true);
});
