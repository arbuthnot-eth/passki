import { describe, expect, test } from 'bun:test';
import {
  COMMIT_BYTES,
  MIN_TIMEOUT_MS,
  SECRET_BYTES,
  buildReverseChain,
  claimChainTimeout,
  claimFreshTimeout,
  commitSecret,
  drawWinner,
  duelContextFromIds,
  eliminateWinningPlayer,
  entryId,
  fromHex,
  holdersWithTickets,
  minChainLength,
  openChainDuel,
  openChainLink,
  openFreshDuel,
  randomSecret,
  remainingTickets,
  removeWinningTicket,
  revealFreshSecret,
  submitFreshCommit,
  toHex,
  verifyChainOpen,
  verifyCommit,
  verifyDuelProof,
} from './battleworld.js';

const ctx = () => duelContextFromIds('arena-1', 'duel-1', 1, 3, 2);
const secret = (fill: number) => new Uint8Array(SECRET_BYTES).fill(fill);

describe('512-bit dual-256 commitments', () => {
  test('commitments are 64 bytes and change when any bound field changes', () => {
    const a = secret(1);
    const c = commitSecret(ctx(), 'A', 'alice', a);
    expect(c.length).toBe(COMMIT_BYTES);
    expect(toHex(c)).toHaveLength(128);
    expect(toHex(commitSecret(ctx(), 'B', 'alice', a))).not.toBe(toHex(c));
    expect(toHex(commitSecret(ctx(), 'A', 'bob', a))).not.toBe(toHex(c));
    expect(toHex(commitSecret(duelContextFromIds('arena-1', 'duel-2', 1, 3, 2), 'A', 'alice', a))).not.toBe(toHex(c));
    expect(toHex(commitSecret(duelContextFromIds('arena-1', 'duel-1', 2, 3, 2), 'A', 'alice', a))).not.toBe(toHex(c));
    expect(verifyCommit(ctx(), 'A', 'alice', a, c)).toBe(true);
    expect(verifyCommit(ctx(), 'B', 'alice', a, c)).toBe(false);
  });

  test('draw uses the full 256-bit digest modulo N and assigns exactly w_A residues to A', () => {
    const draw = drawWinner(ctx(), secret(1), secret(2));
    expect(draw.Y.length).toBe(32);
    expect(draw.N).toBe(5n);
    expect(draw.R).toBeGreaterThanOrEqual(0n);
    expect(draw.R).toBeLessThan(5n);
    expect(draw.winner).toBe(draw.R < 3n ? 'A' : 'B');
  });
});

describe('commitment-copying protection', () => {
  test('copying A commitment into role B cannot be opened as B', () => {
    const a = secret(7);
    const cA = commitSecret(ctx(), 'A', 'alice', a);
    // Copier posts c_B = c_A, then tries to open the same secret in role B.
    expect(verifyCommit(ctx(), 'B', 'bob', a, cA)).toBe(false);
    const honestB = commitSecret(ctx(), 'B', 'bob', a);
    expect(toHex(honestB)).not.toBe(toHex(cA));
  });

  test('even equal secrets do not copy the outcome: draw hashes both openings under ctx', () => {
    const a = secret(9);
    const d1 = drawWinner(ctx(), a, a);
    const d2 = drawWinner(ctx(), a, secret(8));
    expect(d1.yHex).not.toBe(d2.yHex);
  });
});

describe('reverse hash chains', () => {
  test('commit once, open links in order, later links stay hidden', () => {
    const lotteryId = duelContextFromIds('lot', 'd', 1, 1, 1).lotteryId;
    const entry = entryId('alice', 0);
    const chain = buildReverseChain(lotteryId, entry, 4, secret(3));
    expect(chain.head.length).toBe(COMMIT_BYTES);
    expect(toHex(chain.head)).toBe(toHex(chain.links[0]!));
    expect(verifyChainOpen(lotteryId, entry, chain.head, 1, chain.links[1]!)).toBe(true);
    expect(verifyChainOpen(lotteryId, entry, chain.head, 1, chain.links[2]!)).toBe(false);
    expect(verifyChainOpen(lotteryId, entry, chain.links[1]!, 2, chain.links[2]!)).toBe(true);
    // A different entry cannot reuse the same opening.
    expect(verifyChainOpen(lotteryId, entryId('bob', 0), chain.head, 1, chain.links[1]!)).toBe(false);
  });

  test('forward reuse of an opened link fails the next head check', () => {
    const lotteryId = duelContextFromIds('lot', 'd', 1, 1, 1).lotteryId;
    const entry = entryId('alice', 0);
    const chain = buildReverseChain(lotteryId, entry, 3, secret(4));
    expect(verifyChainOpen(lotteryId, entry, chain.links[1]!, 2, chain.links[1]!)).toBe(false);
  });

  test('Lemma 5.11: chain length is k(n-1)', () => {
    expect(minChainLength(1, 2)).toBe(1);
    expect(minChainLength(2, 3)).toBe(4);
  });
});

describe('fresh commit-reveal duel and withholding forfeit', () => {
  test('openings are rejected until both commitments are stored', () => {
    const now = 1_000_000;
    let duel = openFreshDuel({ ctx: ctx(), identityA: 'alice', identityB: 'bob', now });
    const a = secret(1), b = secret(2);
    duel = submitFreshCommit(duel, 'A', commitSecret(ctx(), 'A', 'alice', a), now);
    expect(() => revealFreshSecret(duel, 'A', a, now)).toThrow(/both commitments/);
    duel = submitFreshCommit(duel, 'B', commitSecret(ctx(), 'B', 'bob', b), now);
    duel = revealFreshSecret(duel, 'A', a, now);
    duel = revealFreshSecret(duel, 'B', b, now);
    expect(duel.phase).toBe('settled');
    expect(duel.reason).toBe('draw');
    expect(duel.winner === 'A' || duel.winner === 'B').toBe(true);
  });

  test('a player who refuses to reveal forfeits after the deadline', () => {
    const now = 1_000_000;
    let duel = openFreshDuel({ ctx: ctx(), identityA: 'alice', identityB: 'bob', now, timeoutMs: MIN_TIMEOUT_MS });
    const a = secret(1), b = secret(2);
    duel = submitFreshCommit(duel, 'A', commitSecret(ctx(), 'A', 'alice', a), now);
    duel = submitFreshCommit(duel, 'B', commitSecret(ctx(), 'B', 'bob', b), now);
    duel = revealFreshSecret(duel, 'A', a, now);
    expect(() => claimFreshTimeout(duel, now + MIN_TIMEOUT_MS)).toThrow(/reveal deadline/);
    duel = claimFreshTimeout(duel, duel.revealDeadline + 1);
    expect(duel.winner).toBe('A');
    expect(duel.reason).toBe('forfeit');
  });

  test('mutual abort advances branch A', () => {
    const now = 1_000_000;
    const duel = claimFreshTimeout(openFreshDuel({ ctx: ctx(), identityA: 'alice', identityB: 'bob', now }), now + MIN_TIMEOUT_MS + 1);
    expect(duel.winner).toBe('A');
    expect(duel.reason).toBe('mutual_abort');
  });

  test('timeouts below 60 seconds are refused', () => {
    expect(() => openFreshDuel({ ctx: ctx(), identityA: 'a', identityB: 'b', now: 0, timeoutMs: 59_000 })).toThrow(/at least/);
  });
});

describe('chained two-message duel', () => {
  test('each side opens one link and the draw decides the winner', () => {
    const c = ctx();
    const entryA = entryId('alice', 0);
    const entryB = entryId('bob', 0);
    const chainA = buildReverseChain(c.lotteryId, entryA, 2, secret(11));
    const chainB = buildReverseChain(c.lotteryId, entryB, 2, secret(12));
    const now = 5_000_000;
    let duel = openChainDuel({
      ctx: c, identityA: 'alice', identityB: 'bob',
      entryA, entryB, headA: chainA.head, headB: chainB.head,
      indexA: 0, indexB: 0, now,
    });
    duel = openChainLink(duel, 'A', c.lotteryId, chainA.links[1]!, now);
    expect(duel.phase).toBe('awaiting_open');
    duel = openChainLink(duel, 'B', c.lotteryId, chainB.links[1]!, now);
    expect(duel.phase).toBe('settled');
    expect(duel.reason).toBe('draw');
    const proof = verifyDuelProof({
      mode: 'chain',
      lotteryId: toHex(c.lotteryId),
      duelId: toHex(c.duelId),
      round: 1, wA: 3, wB: 2,
      identityA: 'alice', identityB: 'bob',
      secretA: toHex(chainA.links[1]!),
      secretB: toHex(chainB.links[1]!),
      entryA: toHex(entryA), entryB: toHex(entryB),
      headA: toHex(chainA.head), headB: toHex(chainB.head),
      indexA: 1, indexB: 1,
    });
    expect(proof.ok).toBe(true);
    expect(proof.draw?.winner).toBe(duel.winner!);
  });

  test('withholding a chain opening forfeits the duel', () => {
    const c = ctx();
    const entryA = entryId('alice', 0);
    const entryB = entryId('bob', 0);
    const chainA = buildReverseChain(c.lotteryId, entryA, 1, secret(1));
    const chainB = buildReverseChain(c.lotteryId, entryB, 1, secret(2));
    const now = 5_000_000;
    let duel = openChainDuel({
      ctx: c, identityA: 'alice', identityB: 'bob',
      entryA, entryB, headA: chainA.head, headB: chainB.head,
      indexA: 0, indexB: 0, now,
    });
    duel = openChainLink(duel, 'A', c.lotteryId, chainA.links[1]!, now);
    duel = claimChainTimeout(duel, duel.deadline + 1);
    expect(duel.winner).toBe('A');
    expect(duel.reason).toBe('forfeit');
  });
});

describe('multi-ticket removal fairness', () => {
  test('a win removes one ticket and leaves the player in later rounds', () => {
    const start = [{ id: 'whale', tickets: 6 }, { id: 'mid', tickets: 3 }, { id: 'minnow', tickets: 1 }];
    const after = removeWinningTicket(start, 'whale');
    expect(after.find((h) => h.id === 'whale')?.tickets).toBe(5);
    expect(holdersWithTickets(after)).toHaveLength(3);
    expect(remainingTickets(after)).toBe(9);
  });

  test('eliminating the whole winner drops remaining tickets and is a different rule', () => {
    const start = [{ id: 'whale', tickets: 6 }, { id: 'mid', tickets: 3 }, { id: 'minnow', tickets: 1 }];
    const kicked = eliminateWinningPlayer(start, 'whale');
    expect(kicked.find((h) => h.id === 'whale')).toBeUndefined();
    expect(remainingTickets(kicked)).toBe(4);
    const kept = removeWinningTicket(start, 'whale');
    expect(remainingTickets(kept)).toBe(9);
  });
});

describe('verifyDuelProof', () => {
  test('fresh proof recomputes commitments and the winner', () => {
    const c = ctx();
    const a = randomSecret(), b = randomSecret();
    const proof = verifyDuelProof({
      mode: 'fresh',
      lotteryId: toHex(c.lotteryId),
      duelId: toHex(c.duelId),
      round: 1, wA: 3, wB: 2,
      identityA: 'alice', identityB: 'bob',
      secretA: toHex(a), secretB: toHex(b),
      commitA: toHex(commitSecret(c, 'A', 'alice', a)),
      commitB: toHex(commitSecret(c, 'B', 'bob', b)),
    });
    expect(proof.ok).toBe(true);
    expect(proof.steps.length).toBeGreaterThanOrEqual(5);
    expect(fromHex(proof.commitA!).length).toBe(64);
  });
});
