/**
 * Battleworld — hash-only post-quantum duel and lottery engine.
 *
 * Implements the hash instance of Lindstrøm, Chalkias, and Phan,
 * "Multiplayer Lotteries Without Advanced Cryptography" (arXiv:2612.32948):
 *
 *   - Protocol 5.1  WD_H     fresh 512-bit secrets, commit then reveal
 *   - Section 5.3            512-bit commitments = SHA3-256(commit_0) || SHA3-256(commit_1)
 *   - Protocol 5.10 WD_H^chain  reverse hash chain, one registration, two-message duels
 *   - Section 4.3            sequential prizes; a win removes one ticket, not the player
 *
 * Hash function: SHA3-256 (the Sui implementation's choice; Appendix G).
 * No elliptic curves, VDFs, ZK, MPC, or external randomness oracle.
 */
import { sha3_256 } from '@noble/hashes/sha3.js';

export const PAPER = {
  title: 'Multiplayer Lotteries Without Advanced Cryptography',
  authors: 'Jonas Lindstrøm, Kostas Kryptos Chalkias, Lam-Anh Phan',
  id: 'arXiv:2612.32948',
  url: 'https://arxiv.org/abs/2612.32948',
} as const;

/** Secret and link length λ = 512 bits. */
export const SECRET_BYTES = 64;
/** Commitment length ℓ_c = 512 bits. */
export const COMMIT_BYTES = 64;
/** Sampling hash length ℓ = 256 bits. */
export const DRAW_BYTES = 32;
/** Fixed-width object identifiers. */
export const ID_BYTES = 32;
/** Paper minimum timeout (Appendix G). */
export const MIN_TIMEOUT_MS = 60_000;

export type Role = 'A' | 'B';

export interface DuelContext {
  lotteryId: Uint8Array;
  duelId: Uint8Array;
  round: bigint;
  wA: bigint;
  wB: bigint;
}

export interface DrawResult {
  Y: Uint8Array;
  yHex: string;
  N: bigint;
  R: bigint;
  winner: Role;
}

export interface ReverseChain {
  /** x_0, the registered head. */
  head: Uint8Array;
  /** links[j] = x_j for j = 0..m. Opening the j-th duel posts links[j]. */
  links: Uint8Array[];
  length: number;
}

const te = new TextEncoder();

export function sha3(data: Uint8Array): Uint8Array {
  return sha3_256(data);
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex: string): Uint8Array {
  const s = hex.trim().toLowerCase().replace(/^0x/, '');
  if (s.length % 2 !== 0 || !/^[0-9a-f]*$/.test(s)) throw new Error('invalid hex');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function randomSecret(): Uint8Array {
  return randomBytes(SECRET_BYTES);
}

export function idFromLabel(label: string): Uint8Array {
  return sha3(concat(te.encode('battleworld-id'), te.encode(label)));
}

export function identityBytes(identity: string): Uint8Array {
  return sha3(concat(te.encode('battleworld-identity'), te.encode(identity.trim().toLowerCase())));
}

/** Entry identifier e = H(owner, sequence), paper Section 5.5 strict chain mode. */
export function entryId(ownerIdentity: string, sequence: number): Uint8Array {
  const seq = u64(BigInt(sequence));
  return sha3(concat(te.encode('battleworld-entry'), identityBytes(ownerIdentity), seq));
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function u64(n: bigint): Uint8Array {
  if (n < 0n || n > 0xffffffffffffffffn) throw new Error('u64 out of range');
  const out = new Uint8Array(8);
  let x = n;
  for (let i = 7; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}

export function bytesToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
}

function requireLen(bytes: Uint8Array, n: number, name: string): void {
  if (bytes.length !== n) throw new Error(`${name} must be ${n} bytes`);
}

function tagBytes(tag: string): Uint8Array {
  return te.encode(tag);
}

/**
 * Canonical injective encoding. Tags are distinct and none is a prefix of another
 * once the 0x00 separator is included. Fields are fixed width.
 */
function encodeTagged(tag: string, fields: Uint8Array[]): Uint8Array {
  return concat(tagBytes(tag), new Uint8Array([0]), ...fields);
}

function ctxFixed(ctx: DuelContext): Uint8Array[] {
  requireLen(ctx.lotteryId, ID_BYTES, 'lotteryId');
  requireLen(ctx.duelId, ID_BYTES, 'duelId');
  return [ctx.lotteryId, ctx.duelId, u64(ctx.round), u64(ctx.wA), u64(ctx.wB)];
}

/** Dual-256 Grover-hardened 512-bit hash: H(tag0, m) || H(tag1, m). */
export function dual256(tag0: string, tag1: string, message: Uint8Array): Uint8Array {
  return concat(sha3(encodeTagged(tag0, [message])), sha3(encodeTagged(tag1, [message])));
}

export function commitMessage(ctx: DuelContext, role: Role, identity: string, secret: Uint8Array): Uint8Array {
  requireLen(secret, SECRET_BYTES, 'secret');
  const roleByte = new Uint8Array([role === 'A' ? 0 : 1]);
  return concat(...ctxFixed(ctx), roleByte, identityBytes(identity), secret);
}

/**
 * Fresh-commitment opening (Protocol 5.1 + Section 5.3).
 * Binds lottery, duel, round, weights, role, and participant identity.
 */
export function commitSecret(ctx: DuelContext, role: Role, identity: string, secret: Uint8Array): Uint8Array {
  return dual256('commit_0', 'commit_1', commitMessage(ctx, role, identity, secret));
}

export function verifyCommit(ctx: DuelContext, role: Role, identity: string, secret: Uint8Array, commitment: Uint8Array): boolean {
  requireLen(commitment, COMMIT_BYTES, 'commitment');
  const got = commitSecret(ctx, role, identity, secret);
  return timingSafeEqual(got, commitment);
}

/** Link function L_e(j, x) with 512-bit output (Section 5.5 + 5.3). */
export function chainLink(lotteryId: Uint8Array, entry: Uint8Array, index: number, preimage: Uint8Array): Uint8Array {
  requireLen(lotteryId, ID_BYTES, 'lotteryId');
  requireLen(entry, ID_BYTES, 'entry');
  requireLen(preimage, SECRET_BYTES, 'link');
  const msg = concat(lotteryId, entry, u64(BigInt(index)), preimage);
  return dual256('link_0', 'link_1', msg);
}

/**
 * Reverse hash chain: sample x_m, then x_{j-1} = L_e(j, x_j). Register x_0.
 * Opening x_j reveals nothing about x_{j+1}.
 */
export function buildReverseChain(lotteryId: Uint8Array, entry: Uint8Array, length: number, tip?: Uint8Array): ReverseChain {
  if (!Number.isInteger(length) || length < 1) throw new Error('chain length must be a positive integer');
  const links: Uint8Array[] = new Array(length + 1);
  links[length] = tip ? (requireLen(tip, SECRET_BYTES, 'tip'), tip) : randomSecret();
  for (let j = length; j >= 1; j--) links[j - 1] = chainLink(lotteryId, entry, j, links[j]!);
  return { head: links[0]!, links, length };
}

export function verifyChainOpen(lotteryId: Uint8Array, entry: Uint8Array, head: Uint8Array, nextIndex: number, opening: Uint8Array): boolean {
  requireLen(head, COMMIT_BYTES, 'head');
  requireLen(opening, SECRET_BYTES, 'opening');
  const got = chainLink(lotteryId, entry, nextIndex, opening);
  return timingSafeEqual(got, head);
}

/** Y = SHA3-256(draw, ctx, a, b); A wins iff Y mod N < w_A. */
export function drawWinner(ctx: DuelContext, secretA: Uint8Array, secretB: Uint8Array): DrawResult {
  requireLen(secretA, SECRET_BYTES, 'secretA');
  requireLen(secretB, SECRET_BYTES, 'secretB');
  if (ctx.wA <= 0n || ctx.wB <= 0n) throw new Error('weights must be positive');
  const Y = sha3(encodeTagged('draw', [...ctxFixed(ctx), secretA, secretB]));
  const N = ctx.wA + ctx.wB;
  const R = bytesToBigInt(Y) % N;
  return { Y, yHex: toHex(Y), N, R, winner: R < ctx.wA ? 'A' : 'B' };
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

export interface TicketHolder {
  id: string;
  tickets: number;
}

/**
 * Sequential multi-winner rule (Section 4.3): a prize removes one ticket.
 * The player stays in later rounds while tickets remain.
 */
export function removeWinningTicket(holders: TicketHolder[], winnerId: string): TicketHolder[] {
  let found = false;
  const next = holders.map((h) => {
    if (h.id !== winnerId) return { ...h };
    found = true;
    if (h.tickets < 1) throw new Error('winner has no ticket to remove');
    return { ...h, tickets: h.tickets - 1 };
  });
  if (!found) throw new Error('unknown winner');
  return next;
}

/** Contrast rule that fails coalition dominance: drop the whole winner. */
export function eliminateWinningPlayer(holders: TicketHolder[], winnerId: string): TicketHolder[] {
  if (!holders.some((h) => h.id === winnerId)) throw new Error('unknown winner');
  return holders.filter((h) => h.id !== winnerId).map((h) => ({ ...h }));
}

export function remainingTickets(holders: TicketHolder[]): number {
  return holders.reduce((n, h) => n + h.tickets, 0);
}

export function holdersWithTickets(holders: TicketHolder[]): TicketHolder[] {
  return holders.filter((h) => h.tickets > 0).map((h) => ({ ...h }));
}

/** Minimum reverse-chain length for k prizes and n entries (Lemma 5.11). */
export function minChainLength(prizes: number, entries: number): number {
  if (prizes < 1 || entries < 2) throw new Error('need at least 1 prize and 2 entries');
  return prizes * (entries - 1);
}

export type DuelPhase = 'awaiting_commit' | 'awaiting_reveal' | 'settled';

export interface FreshDuelState {
  ctx: DuelContext;
  identityA: string;
  identityB: string;
  commitA: Uint8Array | null;
  commitB: Uint8Array | null;
  openA: Uint8Array | null;
  openB: Uint8Array | null;
  commitDeadline: number;
  revealDeadline: number;
  phase: DuelPhase;
  winner: Role | null;
  reason: 'draw' | 'forfeit' | 'mutual_abort' | null;
}

export function openFreshDuel(p: {
  ctx: DuelContext;
  identityA: string;
  identityB: string;
  now: number;
  timeoutMs?: number;
}): FreshDuelState {
  const timeout = p.timeoutMs ?? MIN_TIMEOUT_MS;
  if (timeout < MIN_TIMEOUT_MS) throw new Error(`timeout must be at least ${MIN_TIMEOUT_MS} ms`);
  return {
    ctx: p.ctx,
    identityA: p.identityA,
    identityB: p.identityB,
    commitA: null,
    commitB: null,
    openA: null,
    openB: null,
    commitDeadline: p.now + timeout,
    revealDeadline: p.now + 2 * timeout,
    phase: 'awaiting_commit',
    winner: null,
    reason: null,
  };
}

export function submitFreshCommit(duel: FreshDuelState, role: Role, commitment: Uint8Array, now: number): FreshDuelState {
  if (duel.phase !== 'awaiting_commit') throw new Error('commit phase is closed');
  if (now > duel.commitDeadline) throw new Error('commit deadline passed');
  requireLen(commitment, COMMIT_BYTES, 'commitment');
  const next = { ...duel };
  if (role === 'A') {
    if (next.commitA) throw new Error('A already committed');
    next.commitA = commitment;
  } else {
    if (next.commitB) throw new Error('B already committed');
    next.commitB = commitment;
  }
  if (next.commitA && next.commitB) next.phase = 'awaiting_reveal';
  return next;
}

export function revealFreshSecret(duel: FreshDuelState, role: Role, secret: Uint8Array, now: number): FreshDuelState {
  if (duel.phase !== 'awaiting_reveal') throw new Error('openings are accepted only after both commitments are stored');
  if (now > duel.revealDeadline) throw new Error('reveal deadline passed');
  requireLen(secret, SECRET_BYTES, 'secret');
  const next = { ...duel, openA: duel.openA, openB: duel.openB };
  if (role === 'A') {
    if (next.openA) throw new Error('A already revealed');
    if (!next.commitA || !verifyCommit(next.ctx, 'A', next.identityA, secret, next.commitA)) throw new Error('opening does not match A commitment');
    next.openA = secret;
  } else {
    if (next.openB) throw new Error('B already revealed');
    if (!next.commitB || !verifyCommit(next.ctx, 'B', next.identityB, secret, next.commitB)) throw new Error('opening does not match B commitment');
    next.openB = secret;
  }
  if (next.openA && next.openB) {
    const draw = drawWinner(next.ctx, next.openA, next.openB);
    next.phase = 'settled';
    next.winner = draw.winner;
    next.reason = 'draw';
  }
  return next;
}

/**
 * Timeout / forfeit (Protocol 5.1 step 4).
 * One missing party forfeits. Both missing: branch A advances.
 */
export function claimFreshTimeout(duel: FreshDuelState, now: number): FreshDuelState {
  if (duel.phase === 'settled') throw new Error('duel already settled');
  const next = { ...duel };
  if (duel.phase === 'awaiting_commit') {
    if (now <= duel.commitDeadline) throw new Error('commit deadline has not passed');
    const aMiss = !duel.commitA, bMiss = !duel.commitB;
    if (!aMiss && !bMiss) throw new Error('both players committed');
    next.phase = 'settled';
    if (aMiss && bMiss) { next.winner = 'A'; next.reason = 'mutual_abort'; }
    else { next.winner = aMiss ? 'B' : 'A'; next.reason = 'forfeit'; }
    return next;
  }
  if (now <= duel.revealDeadline) throw new Error('reveal deadline has not passed');
  const aMiss = !duel.openA, bMiss = !duel.openB;
  if (!aMiss && !bMiss) throw new Error('both players revealed');
  next.phase = 'settled';
  if (aMiss && bMiss) { next.winner = 'A'; next.reason = 'mutual_abort'; }
  else { next.winner = aMiss ? 'B' : 'A'; next.reason = 'forfeit'; }
  return next;
}

export interface ChainDuelState {
  ctx: DuelContext;
  identityA: string;
  identityB: string;
  entryA: Uint8Array;
  entryB: Uint8Array;
  headA: Uint8Array;
  headB: Uint8Array;
  indexA: number;
  indexB: number;
  openA: Uint8Array | null;
  openB: Uint8Array | null;
  deadline: number;
  phase: 'awaiting_open' | 'settled';
  winner: Role | null;
  reason: 'draw' | 'forfeit' | 'mutual_abort' | null;
}

export function openChainDuel(p: {
  ctx: DuelContext;
  identityA: string;
  identityB: string;
  entryA: Uint8Array;
  entryB: Uint8Array;
  headA: Uint8Array;
  headB: Uint8Array;
  indexA: number;
  indexB: number;
  now: number;
  timeoutMs?: number;
}): ChainDuelState {
  const timeout = p.timeoutMs ?? MIN_TIMEOUT_MS;
  if (timeout < MIN_TIMEOUT_MS) throw new Error(`timeout must be at least ${MIN_TIMEOUT_MS} ms`);
  requireLen(p.headA, COMMIT_BYTES, 'headA');
  requireLen(p.headB, COMMIT_BYTES, 'headB');
  return {
    ctx: p.ctx,
    identityA: p.identityA,
    identityB: p.identityB,
    entryA: p.entryA,
    entryB: p.entryB,
    headA: p.headA,
    headB: p.headB,
    indexA: p.indexA,
    indexB: p.indexB,
    openA: null,
    openB: null,
    deadline: p.now + timeout,
    phase: 'awaiting_open',
    winner: null,
    reason: null,
  };
}

export function openChainLink(duel: ChainDuelState, role: Role, lotteryId: Uint8Array, opening: Uint8Array, now: number): ChainDuelState {
  if (duel.phase !== 'awaiting_open') throw new Error('duel is not waiting for openings');
  if (now > duel.deadline) throw new Error('open deadline passed');
  requireLen(opening, SECRET_BYTES, 'opening');
  const next = { ...duel };
  if (role === 'A') {
    if (next.openA) throw new Error('A already opened');
    if (!verifyChainOpen(lotteryId, next.entryA, next.headA, next.indexA + 1, opening)) throw new Error('link does not open A head');
    next.openA = opening;
    next.headA = opening;
    next.indexA = next.indexA + 1;
  } else {
    if (next.openB) throw new Error('B already opened');
    if (!verifyChainOpen(lotteryId, next.entryB, next.headB, next.indexB + 1, opening)) throw new Error('link does not open B head');
    next.openB = opening;
    next.headB = opening;
    next.indexB = next.indexB + 1;
  }
  if (next.openA && next.openB) {
    const draw = drawWinner(next.ctx, next.openA, next.openB);
    next.phase = 'settled';
    next.winner = draw.winner;
    next.reason = 'draw';
  }
  return next;
}

export function claimChainTimeout(duel: ChainDuelState, now: number): ChainDuelState {
  if (duel.phase === 'settled') throw new Error('duel already settled');
  if (now <= duel.deadline) throw new Error('open deadline has not passed');
  const aMiss = !duel.openA, bMiss = !duel.openB;
  if (!aMiss && !bMiss) throw new Error('both players opened');
  const next = { ...duel, phase: 'settled' as const };
  if (aMiss && bMiss) { next.winner = 'A'; next.reason = 'mutual_abort'; }
  else { next.winner = aMiss ? 'B' : 'A'; next.reason = 'forfeit'; }
  return next;
}

export interface VerifyProofInput {
  mode: 'fresh' | 'chain';
  lotteryId: string;
  duelId: string;
  round: number;
  wA: number | string;
  wB: number | string;
  identityA: string;
  identityB: string;
  secretA: string;
  secretB: string;
  commitA?: string;
  commitB?: string;
  entryA?: string;
  entryB?: string;
  headA?: string;
  headB?: string;
  indexA?: number;
  indexB?: number;
}

export interface VerifyProofResult {
  ok: boolean;
  errors: string[];
  commitA?: string;
  commitB?: string;
  draw?: DrawResult;
  steps: string[];
}

/** Recompute every hash of a completed duel from public inputs. */
export function verifyDuelProof(input: VerifyProofInput): VerifyProofResult {
  const errors: string[] = [];
  const steps: string[] = [];
  try {
    const ctx: DuelContext = {
      lotteryId: fromHex(input.lotteryId),
      duelId: fromHex(input.duelId),
      round: BigInt(input.round),
      wA: BigInt(input.wA),
      wB: BigInt(input.wB),
    };
    const secretA = fromHex(input.secretA);
    const secretB = fromHex(input.secretB);
    let commitA: string | undefined;
    let commitB: string | undefined;
    if (input.mode === 'fresh') {
      const cA = commitSecret(ctx, 'A', input.identityA, secretA);
      const cB = commitSecret(ctx, 'B', input.identityB, secretB);
      commitA = toHex(cA);
      commitB = toHex(cB);
      steps.push(`c_A = SHA3(commit_0, ctx, A, id_A, a) || SHA3(commit_1, ctx, A, id_A, a) = ${commitA}`);
      steps.push(`c_B = SHA3(commit_0, ctx, B, id_B, b) || SHA3(commit_1, ctx, B, id_B, b) = ${commitB}`);
      if (input.commitA && input.commitA.toLowerCase() !== commitA) errors.push('commitA does not match secretA');
      if (input.commitB && input.commitB.toLowerCase() !== commitB) errors.push('commitB does not match secretB');
      if (input.commitA && input.commitB && input.commitA.toLowerCase() === input.commitB.toLowerCase()) {
        errors.push('copied commitment: role-bound hashes must differ even if secrets were copied');
      }
    } else {
      if (!input.entryA || !input.entryB || !input.headA || !input.headB || input.indexA == null || input.indexB == null) {
        errors.push('chain mode needs entry, head, and index for both roles');
      } else {
        const lotteryId = ctx.lotteryId;
        const okA = verifyChainOpen(lotteryId, fromHex(input.entryA), fromHex(input.headA), input.indexA, secretA);
        const okB = verifyChainOpen(lotteryId, fromHex(input.entryB), fromHex(input.headB), input.indexB, secretB);
        steps.push(`L_A(${input.indexA}, y_A) ${okA ? '==' : '!='} head_A`);
        steps.push(`L_B(${input.indexB}, y_B) ${okB ? '==' : '!='} head_B`);
        if (!okA) errors.push('secretA does not open headA');
        if (!okB) errors.push('secretB does not open headB');
      }
    }
    const draw = drawWinner(ctx, secretA, secretB);
    steps.push(`Y = SHA3(draw, ctx, a, b) = ${draw.yHex}`);
    steps.push(`N = w_A + w_B = ${draw.N}`);
    steps.push(`R = Y mod N = ${draw.R}`);
    steps.push(draw.winner === 'A' ? `R < w_A, so A wins` : `R >= w_A, so B wins`);
    return { ok: errors.length === 0, errors, commitA, commitB, draw, steps };
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return { ok: false, errors, steps };
  }
}

export function duelContextFromIds(lotteryLabel: string, duelLabel: string, round: number, wA: number, wB: number): DuelContext {
  return {
    lotteryId: idFromLabel(lotteryLabel),
    duelId: idFromLabel(duelLabel),
    round: BigInt(round),
    wA: BigInt(wA),
    wB: BigInt(wB),
  };
}
