import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { PaymentTries } from '../payment-tries.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToHex, encodeSuiPayProof, suiPayChallengeIdHash } from '../../suipay.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';
import {
  DECLARED_AGENT_PRICE_USDC_MICROS,
  OPENROUTER_PRICE_USDC_MICROS,
  OPENROUTER_ROUTE_PATH,
  handleOpenRouterDeepSeek,
  handleOpenRouterTerms,
} from '../openrouter-suipay.js';
import { verifiedAgentName, withAiBoundaryKya, type AiBoundaryOutcome } from '../ai-boundary-kya.js';
import { PasskiAgent, kyaSigningFetch } from '../../../packages/passki-agent/src/index.js';

// Agents that prove who they are (a verified Passki KYA identity) pay less than anonymous callers.

const PAYER = '0x' + 'aa'.repeat(32);
const PAYTO = '0x' + 'c1'.repeat(32);
const USDC = SUIPAY_USDC['sui:mainnet'];
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 22, 13, 0, 0);
const URL_ = 'https://passki.xyz' + OPENROUTER_ROUTE_PATH;

function ledger() {
  const db = new Database(':memory:');
  db.run('CREATE TABLE licenses (digest TEXT PRIMARY KEY, created_at INTEGER NOT NULL, receipt TEXT NOT NULL)');
  const tries = new PaymentTries(((q: TemplateStringsArray, ...v: (string | number)[]) => { const s = db.query(q.join('?')); return /^\s*SELECT/i.test(q[0]!) ? s.all(...v) : (s.run(...v), []); }) as never);
  const rows = () => db.query('SELECT receipt FROM licenses').all().map((r: any) => JSON.parse(r.receipt));
  return { rows, getLedger: async () => ({ begin: async (d: string, n: number) => tries.begin(d, n), finish: async (x: any, k: string) => tries.finish(x, k), giveBack: async (d: string, k: string) => tries.giveBack(d, k) }) as never };
}

async function tx(challengeId: string, amount: bigint): Promise<SuiPayTxFacts> {
  const hashHex = bytesToHex(await suiPayChallengeIdHash(challengeId));
  return {
    digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: USDC, amount }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(amount), challenge_id_hash: hashHex } }],
  };
}

/** A payment for an offer of `amount`, as a client would send it back. */
async function paid(amount: number) {
  const { offer } = await buildPasskiSuiPayChallenge({ resource: URL_, description: 'x', amount, payTo: PAYTO, now: NOW - 60_000 });
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST }), challengeId: offer.challengeId };
}

const env = { OPENROUTER_API_KEY: 'test-key-not-real', PASSKI_LICENSE_LEDGER: {} as never };
const answer = (async () => Response.json({ choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] })) as unknown as typeof fetch;
const deps = (over: Record<string, unknown> = {}) => ({ resolveName: async () => [PAYTO], now: () => NOW, health: { ok: true, until: Infinity }, fetch: answer, ...over });
const post = (headers: Record<string, string> = {}) => new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ prompt: 'hi' }) });

describe('declared agents pay less', () => {
  test('the declared price is a real discount on the public price', () => {
    expect(DECLARED_AGENT_PRICE_USDC_MICROS).toBe(4_000);
    expect(DECLARED_AGENT_PRICE_USDC_MICROS).toBeLessThan(OPENROUTER_PRICE_USDC_MICROS);
  });

  test('an undeclared caller is offered the public price and told how to get the discount', async () => {
    const res = await handleOpenRouterDeepSeek(post(), env, deps());
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.amount).toBe('5000');
    expect(j.price).toBe('$0.005');
    expect(j.declaredAgentPrice).toBe('$0.004');
    expect(j.discount).toContain('passki-kya-v1');
  });

  test('a verified agent is offered the declared price', async () => {
    const res = await handleOpenRouterDeepSeek(post(), env, deps({ declaredAgent: 'juno-agent.passki.eth' }));
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.amount).toBe('4000');
    expect(j.price).toBe('$0.004');
    expect(j.agent).toBe('juno-agent.passki.eth');
    expect(j.discount).toBeUndefined();
  });

  test('a verified agent that pays the declared price gets its answer, recorded at that price and under its name', async () => {
    const l = ledger();
    const { header, challengeId } = await paid(DECLARED_AGENT_PRICE_USDC_MICROS);
    const res = await handleOpenRouterDeepSeek(post({ authorization: header }), env, deps({ ...l, declaredAgent: 'juno-agent.passki.eth', fetchSuiPayTx: async () => tx(challengeId, 4_000n) }));
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.paid.amount).toBe('4000');
    const [row] = l.rows();
    expect(row.priceMist).toBe('4000');
    expect(row.agentName).toBe('juno-agent.passki.eth');
  });

  test('an undeclared caller cannot use a discounted offer: the declared price is refused and nothing is called', async () => {
    let calls = 0;
    const { header, challengeId } = await paid(DECLARED_AGENT_PRICE_USDC_MICROS);
    const res = await handleOpenRouterDeepSeek(post({ authorization: header }), env, deps({ ...ledger(), fetch: (async () => { calls++; return Response.json({}); }) as never, fetchSuiPayTx: async () => tx(challengeId, 4_000n) }));
    expect(res.status).not.toBe(200);
    expect(calls).toBe(0);
  });

  test('terms list both prices', async () => {
    const j = await (await handleOpenRouterTerms(env, 'https://passki.xyz', { health: { ok: true, until: Infinity } })).json() as any;
    expect(j.passki.pricing.priceUsd).toBe(0.005);
    expect(j.passki.pricing.declaredAgentPriceUsd).toBe(0.004);
  });
});

describe('the KYA boundary hands its verdict to the handler', () => {
  test('the handler receives the outcome it was judged by', async () => {
    let seen: AiBoundaryOutcome | null = null;
    const req = new Request(URL_, { method: 'POST', headers: { 'user-agent': 'curl/8.5' }, body: '{}' });
    await withAiBoundaryKya(req, { kya: { resolvePublicKey: async () => null }, resolveName: async () => [] }, async (o) => { seen = o; return new Response('ok'); });
    expect(seen).not.toBeNull();
    expect(seen!.posture).not.toBe('declared_verified');
    expect(seen!.agent).toBe('undeclared');
  });
});

describe('end to end: a named agent signs, the boundary verifies it, and it is offered the declared price', () => {
  const bot = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'discount-bot', parent: 'passki.eth' });
  const boundary = (bound: boolean) => ({ kya: { resolvePublicKey: async () => (bound ? { bound: true, pqAddress: bot.address } : { bound: false }) }, resolveName: async () => [] });
  const offerFor = async (bound: boolean) => {
    let sent: Request | null = null;
    const capture = (async (u: any, i: RequestInit) => { sent = new Request(u, i); return new Response(''); }) as unknown as typeof fetch;
    await kyaSigningFetch(bot, URL_, capture)(URL_, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hi' }) });
    const res = await withAiBoundaryKya(sent!, boundary(bound), (kya) =>
      handleOpenRouterDeepSeek(sent!, env, deps({ declaredAgent: verifiedAgentName(kya) })));
    return { res, j: await res.json() as any };
  };

  test('a key bound to the name gets the $0.004 offer', async () => {
    const { res, j } = await offerFor(true);
    expect(res.status).toBe(402);
    expect(res.headers.get('x-passki-kya-posture')).toBe('declared_verified');
    expect(j.amount).toBe('4000');
    expect(j.agent).toBe('discount-bot.passki.eth');
  });

  test('a key not bound to the name pays the public price', async () => {
    const { j } = await offerFor(false);
    expect(j.amount).toBe('5000');
  });
});

describe('verifiedAgentName', () => {
  const o = (over: Partial<AiBoundaryOutcome>): AiBoundaryOutcome => ({ decision: 'allow', posture: 'declared_verified', riskScore: 0, agent: 'a.passki.eth', identity: 'rfc9421', strict: false, reason: '', block: null, ...over });
  test('names only an agent whose identity was verified', () => {
    expect(verifiedAgentName(o({}))).toBe('a.passki.eth');
    expect(verifiedAgentName(o({ posture: 'declared_unverified' }))).toBeNull();
    expect(verifiedAgentName(o({ posture: 'undeclared_agent', agent: 'a.passki.eth' }))).toBeNull(); // named, signature not post-quantum
    expect(verifiedAgentName(o({ agent: 'undeclared' }))).toBeNull();
    expect(verifiedAgentName(null)).toBeNull(); // the check itself failed
  });
});
