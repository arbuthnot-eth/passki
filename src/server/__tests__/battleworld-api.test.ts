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

const RECEIPT_BATCH = 'rb-20261223T120000Z-0123456789abcdef';
const RECEIPT_URL = 'https://passki.xyz/api/receipts/batch/' + RECEIPT_BATCH;

async function paidProof(path: string, amount: number, digest: string) {
  const url = ORIGIN + path;
  const { offer } = await buildPasskiSuiPayChallenge({ resource: url, description: 'x', amount, payTo: PAYTO, now: NOW - 60_000 });
  const hashHex = bytesToHex(await suiPayChallengeIdHash(offer.challengeId));
  const tx: SuiPayTxFacts = {
    digest, sender: PAYER, success: true, timestampMs: NOW - 30_000,
    balanceChanges: [{ owner: PAYTO, coinType: SUIPAY_USDC['sui:mainnet'], amount: BigInt(amount) }],
    events: [{ packageId: SUIPAY_MAINNET_PACKAGE, module: 'spend_account', type: `${SUIPAY_MAINNET_PACKAGE}::spend_account::PaymentMade`, sender: PAYER, json: { recipient: PAYTO, amount: String(amount), challenge_id_hash: hashHex } }],
  };
  return { header: encodeSuiPayProof({ offer, payer: PAYER, txDigest: digest }), tx };
}

async function paidCreate(store: MemoryBattleworldStore, identity: string, digest: string, body: Record<string, unknown> = {}, over: Record<string, unknown> = {}) {
  const amount = over.declaredAgent ? BATTLEWORLD_AGENT_TICKET_USDC_MICROS : BATTLEWORLD_TICKET_USDC_MICROS;
  const { header, tx } = await paidProof('/api/battleworld/arenas', amount, digest);
  const res = await handleBattleworld(
    post('/api/battleworld/arenas', { identity, tickets: 1, ...body }, { authorization: header }),
    {},
    deps(store, { fetchSuiPayTx: async () => tx, ...over }),
  );
  return { res, body: await res.json() as any };
}

async function finishPractice(store: MemoryBattleworldStore, identity: string) {
  const d = deps(store);
  const start = await (await handleBattleworld(post('/api/battleworld/practice', { identity }), {}, d)).json() as any;
  const lotteryId = fromHex(start.arena.lotteryId);
  const human = start.arena.entries.find((e: any) => e.identity === identity);
  const chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
  await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/commit`, {
    identity, chainHead: toHex(chain.head),
  }), {}, d);
  const revealed = await handleBattleworld(post(`/api/battleworld/arenas/${start.arena.id}/reveal`, {
    identity, link: toHex(chain.links[1]!),
  }), {}, d);
  return await revealed.json() as any;
}

describe('Battleworld spectator feed and leaderboard', () => {
  test('GET /api/battleworld/feed defaults to mainnet and publishes stats with zero oracles', async () => {
    const res = await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed'), {}, deps());
    expect(res.status).toBe(200);
    const j = await res.json() as any;
    expect(j.ok).toBe(true);
    expect(j.mode).toBe('mainnet');
    expect(Array.isArray(j.duels)).toBe(true);
    expect(j.stats.oracles).toBe(0);
    expect(j.stats.zk).toBe(0);
    expect(j.stats.mainnetDuelsSettled).toBe(0);
    expect(j.stats.usdcSettled).toBe(0);
  });

  test('practice duels appear in mode=all with a practice badge and never on the mainnet leaderboard', async () => {
    const store = new MemoryBattleworldStore();
    const done = await finishPractice(store, 'alice');
    expect(done.arena.duel.phase).toBe('settled');

    const mainnet = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed?mode=mainnet'), {}, deps(store))).json() as any;
    expect(mainnet.duels.find((d: any) => d.arenaId === done.arena.id)).toBeUndefined();

    const all = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed?mode=all'), {}, deps(store))).json() as any;
    const row = all.duels.find((d: any) => d.arenaId === done.arena.id);
    expect(row).toBeTruthy();
    expect(row.mode).toBe('practice');
    expect(row.badge).toMatch(/practice/i);
    expect(row.status).toBe('settled');
    expect(row.commitments.headA).toHaveLength(128);
    expect(row.proof).toBeTruthy();
    expect(row.createdAt).toBe(NOW);
    expect(row.settledAt).toBe(NOW);

    const board = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/leaderboard'), {}, deps(store))).json() as any;
    expect(board.ok).toBe(true);
    expect(board.players.find((p: any) => p.identity === 'alice')).toBeUndefined();
    expect(board.players.find((p: any) => String(p.identity).includes('bot@'))).toBeUndefined();
  });

  test('a paid mainnet create is listed on the feed with digest, Suiscan URL, and KYA fields', async () => {
    const store = new MemoryBattleworldStore();
    const digest = 'PaidCreateDigest111111111111111111111111111';
    const { res, body } = await paidCreate(store, 'juno-agent.passki.eth', digest, { opponent: 'wait' }, { declaredAgent: 'juno-agent.passki.eth' });
    expect(res.status).toBe(200);
    expect(body.paid.digest).toBe(digest);

    const feed = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed'), {}, deps(store))).json() as any;
    const row = feed.duels.find((d: any) => d.arenaId === body.arena.id);
    expect(row).toBeTruthy();
    expect(row.mode).toBe('mainnet');
    expect(row.badge).toMatch(/mainnet/i);
    expect(row.status).toBe('open');
    const agent = row.participants.find((p: any) => p.identity === 'juno-agent.passki.eth');
    expect(agent.kyaVerified).toBe(true);
    expect(agent.kyaAlgorithm).toBe('ML-DSA-65');
    expect(agent.payer).toBe(PAYER);
    expect(agent.profileUrl).toBe('/u/juno-agent');
    expect(row.payments[0].digest).toBe(digest);
    expect(row.payments[0].explorer).toBe('https://suiscan.xyz/mainnet/tx/' + digest);
    expect(row.payments[0].usdc).toBe(0.008);
  });

  test('a paid agent can finish a mainnet duel against the house without waiting for a second payer', async () => {
    const store = new MemoryBattleworldStore();
    const digest = 'HouseMatchDigest22222222222222222222222222';
    const { res, body } = await paidCreate(store, 'juno-agent.passki.eth', digest, { opponent: 'house' }, { declaredAgent: 'juno-agent.passki.eth' });
    expect(res.status).toBe(200);
    expect(body.arena.entries.some((e: any) => e.house || e.identity === 'house@battleworld')).toBe(true);
    expect(body.arena.entries.find((e: any) => e.identity === 'house@battleworld').botLinks).toBeUndefined();

    const lotteryId = fromHex(body.arena.lotteryId);
    const human = body.arena.entries.find((e: any) => e.identity === 'juno-agent.passki.eth');
    const chain = buildReverseChain(lotteryId, fromHex(human.entryId), human.chainLength);
    const committed = await handleBattleworld(post(`/api/battleworld/arenas/${body.arena.id}/commit`, {
      identity: 'juno-agent.passki.eth', chainHead: toHex(chain.head),
    }), {}, deps(store));
    const afterCommit = await committed.json() as any;
    expect(afterCommit.arena.duel.phase).toBe('awaiting_open');

    const revealing = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed'), {}, deps(store))).json() as any;
    expect(revealing.duels.find((d: any) => d.arenaId === body.arena.id).status).toBe('revealing');

    const revealed = await handleBattleworld(post(`/api/battleworld/arenas/${body.arena.id}/reveal`, {
      identity: 'juno-agent.passki.eth', link: toHex(chain.links[1]!),
    }), {}, deps(store));
    const done = await revealed.json() as any;
    expect(done.arena.duel.phase).toBe('settled');
    expect(done.arena.duel.proof).toBeTruthy();

    const feed = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed'), {}, deps(store))).json() as any;
    const row = feed.duels.find((d: any) => d.arenaId === body.arena.id);
    expect(row.status).toBe('settled');
    expect(row.winner).toBeTruthy();
    expect(row.payments[0].explorer).toContain(digest);
    expect(feed.stats.mainnetDuelsSettled).toBe(1);
    expect(feed.stats.usdcSettled).toBe(0.008);
    expect(feed.stats.activeVerifiedAgents).toBeGreaterThanOrEqual(1);

    const board = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/leaderboard'), {}, deps(store))).json() as any;
    const player = board.players.find((p: any) => p.identity === 'juno-agent.passki.eth');
    expect(player).toBeTruthy();
    expect(player.kyaVerified).toBe(true);
    expect(player.wins + player.losses).toBe(1);
    expect(player.usdcPaid).toBe(0.008);
    expect(player.latestExplorer).toBe('https://suiscan.xyz/mainnet/tx/' + digest);
    expect(player.profileUrl).toBe('/u/juno-agent');
    expect(board.players.find((p: any) => p.identity === 'house@battleworld')).toBeUndefined();
  });

  test('auto match joins a waiting paid arena so two agents can duel', async () => {
    const store = new MemoryBattleworldStore();
    const first = await paidCreate(store, 'alice.passki.eth', 'WaitDigestAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { opponent: 'wait' }, { declaredAgent: 'alice.passki.eth' });
    expect(first.res.status).toBe(200);
    expect(first.body.arena.entries).toHaveLength(1);

    const secondDigest = 'JoinDigestBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const { header, tx } = await paidProof('/api/battleworld/arenas', BATTLEWORLD_AGENT_TICKET_USDC_MICROS, secondDigest);
    const joined = await handleBattleworld(
      post('/api/battleworld/arenas', { identity: 'bob.passki.eth', tickets: 1 }, { authorization: header }),
      {},
      deps(store, { fetchSuiPayTx: async () => tx, declaredAgent: 'bob.passki.eth' }),
    );
    const body = await joined.json() as any;
    expect(joined.status).toBe(200);
    expect(body.arena.id).toBe(first.body.arena.id);
    expect(body.arena.entries.map((e: any) => e.identity).sort()).toEqual(['alice.passki.eth', 'bob.passki.eth']);
    expect(body.matched).toBe(true);
  });

  test('receipt URLs must be passki.xyz receipt batch links', async () => {
    const store = new MemoryBattleworldStore();
    const digest = 'ReceiptDigestCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
    const created = await paidCreate(store, 'juno-agent.passki.eth', digest, { opponent: 'wait' }, { declaredAgent: 'juno-agent.passki.eth' });
    const id = created.body.arena.id;

    const bad = await handleBattleworld(post(`/api/battleworld/arenas/${id}/receipt`, {
      identity: 'juno-agent.passki.eth',
      receiptUrl: 'https://evil.example/api/receipts/batch/' + RECEIPT_BATCH,
    }), {}, deps(store));
    expect(bad.status).toBe(400);

    const mismatch = await handleBattleworld(post(`/api/battleworld/arenas/${id}/receipt`, {
      identity: 'juno-agent.passki.eth',
      receiptUrl: RECEIPT_URL,
      receiptBatchId: 'rb-20261223T120000Z-ffffffffffffffff',
    }), {}, deps(store));
    expect(mismatch.status).toBe(400);

    const ok = await handleBattleworld(post(`/api/battleworld/arenas/${id}/receipt`, {
      identity: 'juno-agent.passki.eth',
      receiptBatchId: RECEIPT_BATCH,
    }), {}, deps(store));
    expect(ok.status).toBe(200);
    const attached = await ok.json() as any;
    expect(attached.ok).toBe(true);
    expect(attached.payment.receiptUrl).toBe(RECEIPT_URL);
    expect(attached.payment.receiptBatchId).toBe(RECEIPT_BATCH);

    const feed = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/feed'), {}, deps(store))).json() as any;
    expect(feed.duels.find((d: any) => d.arenaId === id).payments[0].receiptUrl).toBe(RECEIPT_URL);
  });

  test('leaderboard tracks wins, losses, streak, and ignores practice', async () => {
    const store = new MemoryBattleworldStore();
    await finishPractice(store, 'practice-only');

    async function houseDuel(identity: string, digest: string) {
      const created = await paidCreate(store, identity, digest, { opponent: 'house' }, { declaredAgent: identity });
      const arena = created.body.arena;
      const human = arena.entries.find((e: any) => e.identity === identity);
      const chain = buildReverseChain(fromHex(arena.lotteryId), fromHex(human.entryId), human.chainLength);
      await handleBattleworld(post(`/api/battleworld/arenas/${arena.id}/commit`, {
        identity, chainHead: toHex(chain.head),
      }), {}, deps(store, { declaredAgent: identity }));
      const revealed = await handleBattleworld(post(`/api/battleworld/arenas/${arena.id}/reveal`, {
        identity, link: toHex(chain.links[1]!),
      }), {}, deps(store, { declaredAgent: identity }));
      return await revealed.json() as any;
    }

    const first = await houseDuel('juno-agent.passki.eth', 'BoardDigestDDDDDDDDDDDDDDDDDDDDDDDDDDDDD1');
    const second = await houseDuel('juno-agent.passki.eth', 'BoardDigestDDDDDDDDDDDDDDDDDDDDDDDDDDDDD2');
    expect(first.arena.status).toBe('settled');
    expect(second.arena.status).toBe('settled');
    const results = [first, second].map((d) => d.arena.duel.winnerIdentity === 'juno-agent.passki.eth');
    const expectedWins = results.filter(Boolean).length;
    const expectedStreak = results[1] ? (results[0] ? 2 : 1) : 0;

    const board = await (await handleBattleworld(new Request(ORIGIN + '/api/battleworld/leaderboard'), {}, deps(store))).json() as any;
    const player = board.players.find((p: any) => p.identity === 'juno-agent.passki.eth');
    expect(player.wins).toBe(expectedWins);
    expect(player.losses).toBe(2 - expectedWins);
    expect(player.winRate).toBe(expectedWins / 2);
    expect(player.usdcPaid).toBe(0.016);
    expect(player.streak).toBe(expectedStreak);
    expect(board.players.find((p: any) => p.identity === 'practice-only')).toBeUndefined();
  });
});

describe('/battleworld spectator page', () => {
  test('explains the live mainnet arena and keeps practice secondary', () => {
    const html = renderBattleworldHtml();
    expect(html).toContain('Live post-quantum AI agents');
    expect(html).toContain('Sui mainnet');
    expect(html).toContain('ML-DSA-65');
    expect(html).toContain('arXiv:2612.32948');
    expect(html).toContain('/api/battleworld/feed');
    expect(html).toContain('/api/battleworld/leaderboard');
    expect(html).toContain('Verify Hash Proof');
    expect(html).toContain('suiscan.xyz/mainnet/tx');
    expect(html).toContain('viewport');
    expect(html).toContain('max-width:420px');
    expect(html).toContain('Play the bot');
    expect(html).toContain('passki-agent fetch');
    expect(html).toContain('opponent');
    expect(html).toContain('house');
    expect(html).toContain("$('openA').textContent");
    expect(html).toContain('restoreFeedUi');
    expect(html).toContain("setEnterTab('practice')");
  });
});

