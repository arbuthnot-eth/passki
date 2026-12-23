import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  BATTLEWORLD_AGENT_TICKET_USDC_MICROS,
  BATTLEWORLD_TICKET_USDC_MICROS,
  MemoryBattleworldStore,
  handleBattleworld,
} from '../battleworld.js';
import { renderBattleworldHtml } from '../battleworld-page.js';
import {
  buildReverseChain,
  fromHex,
  toHex,
} from '../../battleworld.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToHex, encodeSuiPayProof, suiPayChallengeIdHash } from '../../suipay.js';
import { buildPasskiSuiPayChallenge, type SuiPayTxFacts } from '../suipay-verify.js';

const PAYTO = '0x' + 'c1'.repeat(32);
const PAYER = '0x' + 'aa'.repeat(32);
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const ORIGIN = 'https://passki.xyz';

function deps(store = new MemoryBattleworldStore(), over: Record<string, unknown> = {}) {
  return {
    store,
    resolveName: async () => [PAYTO],
    now: () => NOW,
    ...over,
  };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(ORIGIN + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('Battleworld HTTP API', () => {
  test('GET /api/battleworld publishes paper, ticket price, and agent discount', async () => {
    const res = await handleBattleworld(new Request(ORIGIN + '/api/battleworld'), {}, deps());
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.paper.id).toBe('arXiv:2612.32948');
    expect(j.ticket.priceUsd).toBe(0.01);
    expect(j.ticket.declaredAgentPriceUsd).toBe(0.008);
    expect(j.ticket.payToName).toBe('brando.passki.eth');
    expect(j.protocol.commitment).toContain('512');
  });

  test('creating an arena without payment returns a $0.01 SuiPay 402 offer', async () => {
    const res = await handleBattleworld(post('/api/battleworld/arenas', { identity: 'alice', tickets: 1 }), {}, deps());
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.amount).toBe(String(BATTLEWORLD_TICKET_USDC_MICROS));
    expect(j.price).toBe('$0.01');
    expect(j.payToName).toBe('brando.passki.eth');
    expect(j.declaredAgentPrice).toBe('$0.008');
    expect(res.headers.get('www-authenticate') || '').toMatch(/Payment/i);
  });

  test('a verified agent is offered the $0.008 ticket', async () => {
    const res = await handleBattleworld(post('/api/battleworld/arenas', { identity: 'juno-agent', tickets: 1 }), {}, deps(new MemoryBattleworldStore(), { declaredAgent: 'juno-agent.passki.eth' }));
    expect(res.status).toBe(402);
    const j = await res.json() as any;
    expect(j.amount).toBe(String(BATTLEWORLD_AGENT_TICKET_USDC_MICROS));
    expect(j.agent).toBe('juno-agent.passki.eth');
  });

  test('practice commit → 2-message duel → reveal → verify', async () => {
    const store = new MemoryBattleworldStore();
    const d = deps(store);
    const created = await handleBattleworld(post('/api/battleworld/practice', { identity: 'alice' }), {}, d);
    expect(created.status).toBe(200);
    const start = await created.json() as any;
    const lotteryId = fromHex(start.arena.lotteryId);
    const human = start.arena.entries.find((e: any) => e.identity === 'alice');
    const chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
    const committed = await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/commit`, {
      identity: 'alice', chainHead: toHex(chain.head),
    }), {}, d);
    const afterCommit = await committed.json() as any;
    expect(afterCommit.arena.duel.phase).toBe('awaiting_open');
    expect(afterCommit.arena.duel.commitHeadA).toHaveLength(128);
    expect(afterCommit.arena.entries.find((e: any) => e.bot).botLinks).toBeUndefined();

    const revealed = await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/reveal`, {
      identity: 'alice', link: toHex(chain.links[1]!),
    }), {}, d);
    const done = await revealed.json() as any;
    expect(done.arena.duel.phase).toBe('settled');
    expect(done.arena.duel.reason).toBe('draw');
    expect(done.arena.duel.proof.Y).toHaveLength(64);

    const verified = await handleBattleworld(post('/api/battleworld/verify', done.arena.duel.proof), {}, d);
    const proof = await verified.json() as any;
    expect(verified.status).toBe(200);
    expect(proof.ok).toBe(true);
    expect(proof.draw.winner).toBe(done.arena.duel.winner);
    expect(typeof proof.draw.Y).toBe('string');
    expect(proof.draw.Y).toHaveLength(64);
  });

  test('a copied chain opening is rejected', async () => {
    const store = new MemoryBattleworldStore();
    const d = deps(store);
    const start = await (await handleBattleworld(post('/api/battleworld/practice', { identity: 'alice' }), {}, d)).json() as any;
    const lotteryId = fromHex(start.arena.lotteryId);
    const human = start.arena.entries.find((e: any) => e.identity === 'alice');
    const chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
    await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/commit`, {
      identity: 'alice', chainHead: toHex(chain.head),
    }), {}, d);
    const bad = await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/reveal`, {
      identity: 'alice', link: toHex(chain.links[0]!),
    }), {}, d);
    expect(bad.status).toBe(400);
  });

  test('timeout forfeit awards the player who opened', async () => {
    const store = new MemoryBattleworldStore();
    let now = NOW;
    const d = deps(store, { now: () => now });
    const start = await (await handleBattleworld(post('/api/battleworld/practice', { identity: 'alice' }), {}, d)).json() as any;
    const lotteryId = fromHex(start.arena.lotteryId);
    const human = start.arena.entries.find((e: any) => e.identity === 'alice');
    const chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
    await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/commit`, {
      identity: 'alice', chainHead: toHex(chain.head),
    }), {}, d);
    // Open as Alice, then freeze the bot by claiming timeout after the deadline without a bot step.
    // Practice bot opens after Alice, so first reveal would settle. Claim timeout before anyone opens.
    now = NOW + 60_001;
    const forfeited = await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/forfeit`, {}), {}, d);
    const body = await forfeited.json() as any;
    expect(forfeited.status).toBe(200);
    expect(body.arena.duel.reason).toBe('mutual_abort');
    expect(body.arena.duel.winner).toBe('A');
  });

  test('paid create succeeds after a matching SuiPay proof', async () => {
    const store = new MemoryBattleworldStore();
    const url = ORIGIN + '/api/battleworld/arenas';
    const { offer } = await buildPasskiSuiPayChallenge({ resource: url, description: 'x', amount: BATTLEWORLD_TICKET_USDC_MICROS, payTo: PAYTO, now: NOW - 60_000 });
    const hashHex = bytesToHex(await suiPayChallengeIdHash(offer.challengeId));
    const tx: SuiPayTxFacts = {
      digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 30_000,
      balanceChanges: [{ owner: PAYTO, coinType: SUIPAY_USDC['sui:mainnet'], amount: BigInt(BATTLEWORLD_TICKET_USDC_MICROS) }],
      events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(BATTLEWORLD_TICKET_USDC_MICROS), challenge_id_hash: hashHex } }],
    };
    const header = encodeSuiPayProof({ offer, payer: PAYER, txDigest: DIGEST });
    const res = await handleBattleworld(post('/api/battleworld/arenas', { identity: 'alice', tickets: 2 }, { authorization: header }), {}, deps(store, { fetchSuiPayTx: async () => tx }));
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.arena.entries[0].tickets).toBe(2);
    expect(body.paid.digest).toBe(DIGEST);
  });
});

describe('/battleworld page', () => {
  test('renders the playable arena, proof inspector, and agent curl', () => {
    const html = renderBattleworldHtml();
    expect(html).toContain('Battleworld');
    expect(html).toContain('Play the bot');
    expect(html).toContain('/api/battleworld/verify');
    expect(html).toContain('passki-agent fetch');
    expect(html).toContain('arXiv:2612.32948');
    expect(html).toContain('/dist/battleworld.js');
    expect(html).toContain("typeof v === 'bigint'");
    expect(html).toContain('v instanceof Uint8Array');
  });

  test('is wired into the Worker and wrangler run_worker_first', () => {
    const serverSrc = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const wrangler = readFileSync(new URL('../../../wrangler.jsonc', import.meta.url), 'utf8');
    expect(serverSrc).toContain("app.get('/battleworld'");
    expect(serverSrc).toContain('/api/battleworld');
    expect(wrangler).toContain('"/battleworld"');
  });
});
