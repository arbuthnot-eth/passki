/**
 * Battleworld HTTP API: hash-only duels, reverse hash chains, HTTP 402 tickets.
 *
 *   GET  /api/battleworld                      terms
 *   GET  /api/battleworld/feed                 spectator duel feed (mode=mainnet|all)
 *   GET  /api/battleworld/leaderboard          paid SuiPay mainnet leaderboard
 *   GET  /api/battleworld/arenas               recent arenas
 *   POST /api/battleworld/arenas               create (402 $0.01 USDC ticket)
 *   POST /api/battleworld/arenas/:id/join      join  (402 ticket)
 *   POST /api/battleworld/arenas/:id/house     seat the house agent on a waiting paid arena
 *   POST /api/battleworld/arenas/:id/commit    register 512-bit chain head
 *   POST /api/battleworld/arenas/:id/reveal    open next chain link (2-message duel)
 *   POST /api/battleworld/arenas/:id/forfeit   claim timeout
 *   POST /api/battleworld/arenas/:id/receipt   attach a selective-disclosure receipt URL
 *   GET  /api/battleworld/arenas/:id           public state + proof
 *   POST /api/battleworld/verify               recompute hash math
 *   POST /api/battleworld/practice             free bot arena for the playable UI
 */
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import {
  COMMIT_BYTES,
  MIN_TIMEOUT_MS,
  PAPER,
  buildReverseChain,
  claimChainTimeout,
  drawWinner,
  entryId,
  fromHex,
  idFromLabel,
  minChainLength,
  openChainLink,
  randomBytes,
  removeWinningTicket,
  toHex,
  verifyDuelProof,
  type ChainDuelState,
  type VerifyProofInput,
} from '../battleworld.js';
import {
  buildPasskiSuiPayChallenge,
  decodeSuiPayProof,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from './suipay-verify.js';
import type { NameAddressResolver } from './web4-open-models.js';
import type { BattleworldArena } from './agents/battleworld-arena.js';

export const BATTLEWORLD_TICKET_USDC_MICROS = 10_000;
export const BATTLEWORLD_AGENT_TICKET_USDC_MICROS = 8_000;
export const BATTLEWORLD_PAYOUT_LABEL = 'brando';
export const BATTLEWORLD_PATH = '/api/battleworld';
export const BATTLEWORLD_HOUSE_IDENTITY = 'house@battleworld';
export const BATTLEWORLD_PRACTICE_BOT = 'bot@battleworld';
export const SUISCAN_MAINNET_TX = 'https://suiscan.xyz/mainnet/tx/';
export const RECEIPT_BATCH_ORIGIN = 'https://passki.xyz/api/receipts/batch/';
const RECEIPT_BATCH_ID_RE = /^rb-[0-9TZ]{16}-[0-9a-f]{16}$/;
const RECEIPT_URL_RE = /^https:\/\/passki\.xyz\/api\/receipts\/batch\/(rb-[0-9TZ]{16}-[0-9a-f]{16})$/;

const usd = (micros: number) => '$' + String(micros / 1e6);
const MAX_PAYMENT_AGE_MS = 24 * 60 * 60_000;
const IDENTITY_RE = /^[a-z0-9][a-z0-9._@-]{0,79}$/i;

export interface ArenaEntry {
  identity: string;
  sequence: number;
  entryId: string;
  tickets: number;
  ticketsLeft: number;
  chainHead: string | null;
  chainIndex: number;
  chainLength: number;
  bot: boolean;
  house: boolean;
  kyaVerified: boolean;
  kyaAlgorithm: 'ML-DSA-65' | null;
  payer: string | null;
  /** Practice bots and the house agent keep unopened links on the server. Never returned publicly. */
  botLinks?: string[];
}

export interface ArenaPayment {
  identity: string;
  digest: string;
  payer: string;
  amountMicros: number;
  usdc: number;
  explorer: string;
  receiptUrl: string | null;
  receiptBatchId: string | null;
}

export type FeedStatus = 'open' | 'committed' | 'revealing' | 'settled' | 'forfeited';

export interface ArenaDuel {
  duelId: string;
  round: number;
  identityA: string;
  identityB: string;
  wA: number;
  wB: number;
  headA: string;
  headB: string;
  commitHeadA: string;
  commitHeadB: string;
  openIndexA: number;
  openIndexB: number;
  indexA: number;
  indexB: number;
  openA: string | null;
  openB: string | null;
  deadline: number;
  phase: 'awaiting_open' | 'settled';
  winner: 'A' | 'B' | null;
  winnerIdentity: string | null;
  reason: 'draw' | 'forfeit' | 'mutual_abort' | null;
  proof: Record<string, unknown> | null;
}

export interface ArenaRecord {
  id: string;
  lotteryId: string;
  practice: boolean;
  prizes: number;
  maxEntries: number;
  round: number;
  status: 'open' | 'live' | 'settled';
  createdAt: number;
  settledAt: number | null;
  timeoutMs: number;
  opponent: 'wait' | 'house' | 'agent' | 'practice';
  entries: ArenaEntry[];
  payments: ArenaPayment[];
  duel: ArenaDuel | null;
  prizesAwarded: Array<{ round: number; winner: string }>;
}

export interface BattleworldStore {
  get(id: string): Promise<ArenaRecord | null>;
  put(arena: ArenaRecord): Promise<void>;
  list(): Promise<ArenaRecord[]>;
  claimDigest(digest: string, now: number): Promise<boolean>;
}

export class MemoryBattleworldStore implements BattleworldStore {
  arenas = new Map<string, ArenaRecord>();
  digests = new Set<string>();
  async get(id: string) { return this.arenas.get(id) ?? null; }
  async put(arena: ArenaRecord) { this.arenas.set(arena.id, structuredClone(arena)); }
  async list() { return [...this.arenas.values()].map((a) => structuredClone(a)); }
  async claimDigest(digest: string) {
    if (this.digests.has(digest)) return false;
    this.digests.add(digest);
    return true;
  }
}

export interface BattleworldEnv {
  BATTLEWORLD_ARENA?: DurableObjectNamespace<BattleworldArena>;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace;
}

export interface BattleworldDeps {
  resolveName: NameAddressResolver;
  declaredAgent?: string | null;
  store?: BattleworldStore;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  now?: () => number;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, (_k, v) => {
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Uint8Array) return toHex(v);
    return v;
  }, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      ...headers,
    },
  });

function normalizeEntry(entry: ArenaEntry): ArenaEntry {
  return {
    ...entry,
    house: entry.house === true || entry.identity === BATTLEWORLD_HOUSE_IDENTITY,
    kyaVerified: entry.kyaVerified === true,
    kyaAlgorithm: entry.kyaVerified === true ? 'ML-DSA-65' : (entry.kyaAlgorithm ?? null),
    payer: entry.payer ?? null,
  };
}

function normalizeArena(arena: ArenaRecord): ArenaRecord {
  return {
    ...arena,
    settledAt: arena.settledAt ?? (arena.status === 'settled' ? arena.createdAt : null),
    opponent: arena.opponent ?? (arena.practice ? 'practice' : 'wait'),
    payments: Array.isArray(arena.payments) ? arena.payments : [],
    entries: (arena.entries ?? []).map(normalizeEntry),
  };
}

function publicArena(arena: ArenaRecord) {
  const clean = normalizeArena(arena);
  return {
    ...clean,
    entries: clean.entries.map(({ botLinks: _hidden, ...e }) => e),
  };
}

function profileUrl(identity: string): string | null {
  const m = identity.trim().toLowerCase().match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.passki\.eth$/);
  return m ? `/u/${m[1]}` : null;
}

function stampSettled(arena: ArenaRecord, now: number): void {
  if (arena.status === 'settled' && arena.settledAt == null) arena.settledAt = now;
}

function parseReceiptAttachment(body: Record<string, unknown>): { receiptUrl: string; receiptBatchId: string } | { error: string } {
  const rawUrl = typeof body.receiptUrl === 'string' ? body.receiptUrl.trim() : '';
  const rawId = typeof body.receiptBatchId === 'string' ? body.receiptBatchId.trim() : '';
  if (!rawUrl && !rawId) return { error: 'receiptUrl or receiptBatchId is required' };
  let batchId = rawId;
  if (rawUrl) {
    const m = rawUrl.match(RECEIPT_URL_RE);
    if (!m) return { error: 'receiptUrl must be https://passki.xyz/api/receipts/batch/<batchId>' };
    if (batchId && batchId !== m[1]) return { error: 'receiptUrl and receiptBatchId must name the same batch' };
    batchId = m[1]!;
  }
  if (!RECEIPT_BATCH_ID_RE.test(batchId)) return { error: 'receiptBatchId must match rb-<16 chars of 0-9TZ>-<16 lowercase hex>' };
  return { receiptUrl: RECEIPT_BATCH_ORIGIN + batchId, receiptBatchId: batchId };
}

function feedStatus(arena: ArenaRecord): FeedStatus {
  if (arena.status === 'settled' || arena.duel?.phase === 'settled') {
    return arena.duel?.reason === 'forfeit' || arena.duel?.reason === 'mutual_abort' ? 'forfeited' : 'settled';
  }
  if (arena.duel?.phase === 'awaiting_open') return 'revealing';
  if (arena.entries.some((e) => e.chainHead)) return 'committed';
  return 'open';
}

function feedDuel(arena: ArenaRecord) {
  const clean = normalizeArena(arena);
  const mode = clean.practice ? 'practice' : 'mainnet';
  return {
    arenaId: clean.id,
    duelId: clean.duel?.duelId ?? null,
    mode,
    badge: mode === 'mainnet' ? 'SuiPay mainnet' : 'Free practice',
    status: feedStatus(clean),
    round: clean.round,
    participants: clean.entries.map((e) => ({
      identity: e.identity,
      handle: e.identity,
      kyaVerified: e.kyaVerified,
      kyaAlgorithm: e.kyaAlgorithm,
      kyaStatus: e.kyaVerified ? 'declared_verified' : e.house || e.bot ? 'house' : 'unverified',
      payer: e.payer,
      profileUrl: profileUrl(e.identity),
      house: e.house,
      bot: e.bot,
    })),
    payments: clean.payments.map((p) => ({
      ...p,
      explorer: p.explorer || (SUISCAN_MAINNET_TX + p.digest),
    })),
    commitments: {
      headA: clean.duel?.commitHeadA ?? clean.entries[0]?.chainHead ?? null,
      headB: clean.duel?.commitHeadB ?? clean.entries[1]?.chainHead ?? null,
    },
    winner: clean.duel?.winnerIdentity ?? clean.prizesAwarded.at(-1)?.winner ?? null,
    proof: clean.duel?.proof ?? null,
    createdAt: clean.createdAt,
    settledAt: clean.settledAt,
  };
}

function spectatorStats(arenas: ArenaRecord[]) {
  const mainnet = arenas.map(normalizeArena).filter((a) => !a.practice);
  const settled = mainnet.filter((a) => a.status === 'settled');
  const verified = new Set<string>();
  for (const arena of mainnet) {
    for (const entry of arena.entries) {
      if (entry.kyaVerified) verified.add(entry.identity.toLowerCase());
    }
  }
  const usdcSettled = settled.reduce((n, a) => n + a.payments.reduce((s, p) => s + p.usdc, 0), 0);
  return {
    mainnetDuelsSettled: settled.length,
    activeVerifiedAgents: verified.size,
    usdcSettled: Math.round(usdcSettled * 1e6) / 1e6,
    oracles: 0,
    zk: 0,
  };
}

function leaderboardFrom(arenas: ArenaRecord[]) {
  const settled = arenas.map(normalizeArena)
    .filter((a) => !a.practice && a.status === 'settled')
    .sort((a, b) => (a.settledAt ?? a.createdAt) - (b.settledAt ?? b.createdAt));
  const paid = arenas.map(normalizeArena).filter((a) => !a.practice);
  type Row = {
    identity: string;
    handle: string;
    kyaVerified: boolean;
    kyaAlgorithm: 'ML-DSA-65' | null;
    profileUrl: string | null;
    wins: number;
    losses: number;
    winRate: number;
    streak: number;
    usdcPaid: number;
    latestDigest: string | null;
    latestExplorer: string | null;
  };
  const rows = new Map<string, Row>();
  const keyOf = (id: string) => id.toLowerCase();
  const ensure = (identity: string, entry?: ArenaEntry): Row => {
    const key = keyOf(identity);
    let row = rows.get(key);
    if (!row) {
      row = {
        identity,
        handle: identity,
        kyaVerified: entry?.kyaVerified === true,
        kyaAlgorithm: entry?.kyaVerified ? 'ML-DSA-65' : null,
        profileUrl: profileUrl(identity),
        wins: 0,
        losses: 0,
        winRate: 0,
        streak: 0,
        usdcPaid: 0,
        latestDigest: null,
        latestExplorer: null,
      };
      rows.set(key, row);
    } else if (entry?.kyaVerified) {
      row.kyaVerified = true;
      row.kyaAlgorithm = 'ML-DSA-65';
    }
    return row;
  };

  for (const arena of paid) {
    for (const payment of arena.payments) {
      const entry = arena.entries.find((e) => e.identity.toLowerCase() === payment.identity.toLowerCase());
      if (entry?.house || entry?.bot) continue;
      const row = ensure(payment.identity, entry);
      row.usdcPaid = Math.round((row.usdcPaid + payment.usdc) * 1e6) / 1e6;
      row.latestDigest = payment.digest;
      row.latestExplorer = payment.explorer || (SUISCAN_MAINNET_TX + payment.digest);
    }
  }

  for (const arena of settled) {
    const winner = arena.duel?.winnerIdentity ?? arena.prizesAwarded.at(-1)?.winner ?? null;
    for (const entry of arena.entries) {
      if (entry.house || entry.bot) continue;
      const row = ensure(entry.identity, entry);
      if (winner && winner.toLowerCase() === entry.identity.toLowerCase()) {
        row.wins += 1;
        row.streak += 1;
      } else {
        row.losses += 1;
        row.streak = 0;
      }
    }
  }

  const players = [...rows.values()]
    .filter((r) => r.wins + r.losses > 0)
    .map((r) => ({ ...r, winRate: r.wins + r.losses ? r.wins / (r.wins + r.losses) : 0 }))
    .sort((a, b) => b.wins - a.wins || b.winRate - a.winRate || b.usdcPaid - a.usdcPaid || a.identity.localeCompare(b.identity));
  return players;
}

function newId(): string {
  return toHex(randomBytes(8));
}

function parseIdentity(raw: unknown): string | { error: string } {
  if (typeof raw !== 'string' || !IDENTITY_RE.test(raw.trim())) return { error: 'identity must be a short handle, name, or address' };
  return raw.trim();
}

function hex64(raw: unknown, name: string): Uint8Array | { error: string } {
  if (typeof raw !== 'string') return { error: `${name} must be 128 hex characters` };
  try {
    const b = fromHex(raw);
    if (b.length !== COMMIT_BYTES) return { error: `${name} must be 64 bytes` };
    return b;
  } catch {
    return { error: `${name} must be hex` };
  }
}

async function storeFromEnv(env: BattleworldEnv, deps: BattleworldDeps): Promise<BattleworldStore> {
  if (deps.store) return deps.store;
  const ns = env.BATTLEWORLD_ARENA;
  if (!ns) return fallbackStore;
  const stub = ns.get(ns.idFromName('battleworld'));
  return {
    get: async (id) => {
      const raw = await stub.getArena(id);
      return raw ? normalizeArena(JSON.parse(raw) as ArenaRecord) : null;
    },
    put: async (arena) => { await stub.putArena(arena.id, JSON.stringify(arena), Date.now()); },
    list: async () => (await stub.listArenas()).map((j) => normalizeArena(JSON.parse(j) as ArenaRecord)),
    claimDigest: (digest, now) => stub.claimDigest(digest, now),
  };
}

const fallbackStore = new MemoryBattleworldStore();

async function payoutAddress(resolveName: NameAddressResolver): Promise<string | null> {
  const addrs = await resolveName(BATTLEWORLD_PAYOUT_LABEL).catch(() => []);
  return addrs[0] ?? null;
}

function ticketPrice(deps: BattleworldDeps): number {
  return deps.declaredAgent ? BATTLEWORLD_AGENT_TICKET_USDC_MICROS : BATTLEWORLD_TICKET_USDC_MICROS;
}

async function requireTicket(request: Request, env: BattleworldEnv, deps: BattleworldDeps, store: BattleworldStore, description: string): Promise<Response | { payer: string; digest: string }> {
  const payTo = await payoutAddress(deps.resolveName);
  if (!payTo) return json({ error: 'Payout address unavailable' }, 503);
  const url = new URL(request.url);
  const resource = `${url.origin}${url.pathname}`;
  const price = ticketPrice(deps);
  const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({
    resource, description, amount: price, payTo, now: deps.now?.(),
  });
  const offer = {
    error: 'Payment required',
    price: usd(price),
    amount: String(price),
    asset: SUIPAY_USDC['sui:mainnet'],
    network: 'sui:mainnet',
    payTo,
    payToName: `${BATTLEWORLD_PAYOUT_LABEL}.passki.eth`,
    declaredAgentPrice: usd(BATTLEWORLD_AGENT_TICKET_USDC_MICROS),
    ...(deps.declaredAgent ? { agent: deps.declaredAgent } : {
      discount: 'Agents that prove who they are pay ' + usd(BATTLEWORLD_AGENT_TICKET_USDC_MICROS) + ': sign with RFC 9421 ML-DSA-65 (tag passki-kya-v1) or X-Passki-Name headers.',
    }),
  };
  const challengeHeaders = { 'WWW-Authenticate': wwwAuthenticate };
  const authHeader = request.headers.get('authorization');
  const proof = decodeSuiPayProof(authHeader);
  if (proof === null) return json(offer, 402, challengeHeaders);
  if ('error' in proof) return json({ ...offer, error: proof.error }, 402, challengeHeaders);

  const verified = await verifySuiPayPayment(authHeader, {
    payTo,
    amount: BigInt(price),
    asset: SUIPAY_USDC['sui:mainnet'],
    packageId: SUIPAY_MAINNET_PACKAGE,
    network: 'sui:mainnet',
    resource,
    maxAgeMs: MAX_PAYMENT_AGE_MS,
    requireOffer: true,
    now: deps.now?.(),
  }, {
    fetchTx: deps.fetchSuiPayTx,
    consumeDigest: (digest) => store.claimDigest(digest, (deps.now ?? Date.now)()),
  });
  if (!verified.ok) return json({ ...offer, error: verified.error }, verified.status, verified.status === 402 ? challengeHeaders : {});
  return { payer: verified.payer, digest: verified.digest };
}

function findEntry(arena: ArenaRecord, identity: string): ArenaEntry | undefined {
  return arena.entries.find((e) => e.identity.toLowerCase() === identity.toLowerCase());
}

function weightsFor(arena: ArenaRecord, a: ArenaEntry, b: ArenaEntry): { wA: number; wB: number } {
  return { wA: a.ticketsLeft, wB: b.ticketsLeft };
}

function remainingTicketsOf(entry: ArenaEntry, arena: ArenaRecord): number {
  const won = arena.prizesAwarded.filter((p) => p.winner === entry.identity).length;
  return Math.max(0, entry.tickets - won);
}

function maybeOpenDuel(arena: ArenaRecord, now: number): void {
  if (arena.status === 'settled') return;
  if (arena.duel && arena.duel.phase !== 'settled') return;
  const committed = arena.entries.filter((e) => e.chainHead);
  if (committed.length < arena.entries.length || arena.entries.length < 2) return;
  const live = arena.entries.filter((e) => e.ticketsLeft > 0 && e.chainHead);
  if (live.length === 1) {
    awardRound(arena, live[0]!);
    return;
  }
  if (live.length < 2) return;
  const [ea, eb] = live;
  const { wA, wB } = weightsFor(arena, ea!, eb!);
  const duelLabel = `${arena.id}:r${arena.round}:d${arena.prizesAwarded.length}:${ea!.identity}:${eb!.identity}`;
  arena.duel = {
    duelId: toHex(idFromLabel(duelLabel)),
    round: arena.round,
    identityA: ea!.identity,
    identityB: eb!.identity,
    wA, wB,
    headA: ea!.chainHead!,
    headB: eb!.chainHead!,
    commitHeadA: ea!.chainHead!,
    commitHeadB: eb!.chainHead!,
    openIndexA: ea!.chainIndex + 1,
    openIndexB: eb!.chainIndex + 1,
    indexA: ea!.chainIndex,
    indexB: eb!.chainIndex,
    openA: null,
    openB: null,
    deadline: now + arena.timeoutMs,
    phase: 'awaiting_open',
    winner: null,
    winnerIdentity: null,
    reason: null,
    proof: null,
  };
  arena.status = 'live';
}

function awardRound(arena: ArenaRecord, champ: ArenaEntry): void {
  arena.prizesAwarded.push({ round: arena.round, winner: champ.identity });
  const holders = removeWinningTicket(
    arena.entries.map((e) => ({ id: e.identity, tickets: remainingTicketsOf(e, arena) + (e.identity === champ.identity ? 1 : 0) })),
    champ.identity,
  );
  for (const e of arena.entries) {
    const h = holders.find((x) => x.id === e.identity);
    e.ticketsLeft = h?.tickets ?? 0;
  }
  if (arena.prizesAwarded.length >= arena.prizes || arena.entries.every((e) => remainingTicketsOf(e, arena) === 0)) {
    arena.status = 'settled';
    return;
  }
  arena.round += 1;
  arena.duel = null;
  arena.status = 'live';
}

function settleDuel(arena: ArenaRecord, duelState: ChainDuelState): void {
  const duel = arena.duel!;
  duel.phase = 'settled';
  duel.winner = duelState.winner;
  duel.reason = duelState.reason;
  duel.openA = duelState.openA ? toHex(duelState.openA) : duel.openA;
  duel.openB = duelState.openB ? toHex(duelState.openB) : duel.openB;
  const winnerIdentity = duelState.winner === 'A' ? duel.identityA : duel.identityB;
  duel.winnerIdentity = winnerIdentity;
  const winner = findEntry(arena, winnerIdentity)!;
  const loserId = duelState.winner === 'A' ? duel.identityB : duel.identityA;
  const loser = findEntry(arena, loserId)!;
  winner.ticketsLeft = duel.wA + duel.wB;
  loser.ticketsLeft = 0;
  if (duel.openA && duel.openB && duel.reason === 'draw') {
    const drawn = drawWinner({
      lotteryId: fromHex(arena.lotteryId),
      duelId: fromHex(duel.duelId),
      round: BigInt(duel.round),
      wA: BigInt(duel.wA),
      wB: BigInt(duel.wB),
    }, fromHex(duel.openA), fromHex(duel.openB));
    duel.proof = {
      mode: 'chain',
      lotteryId: arena.lotteryId,
      duelId: duel.duelId,
      round: duel.round,
      wA: duel.wA,
      wB: duel.wB,
      identityA: duel.identityA,
      identityB: duel.identityB,
      secretA: duel.openA,
      secretB: duel.openB,
      entryA: findEntry(arena, duel.identityA)!.entryId,
      entryB: findEntry(arena, duel.identityB)!.entryId,
      headA: duel.commitHeadA,
      headB: duel.commitHeadB,
      indexA: duel.openIndexA,
      indexB: duel.openIndexB,
      Y: drawn.yHex,
      R: drawn.R.toString(),
      N: drawn.N.toString(),
      winner: drawn.winner,
    };
  }
  const still = arena.entries.filter((e) => e.ticketsLeft > 0);
  if (still.length === 1) awardRound(arena, still[0]!);
}

function chainState(arena: ArenaRecord): ChainDuelState {
  const d = arena.duel!;
  const a = findEntry(arena, d.identityA)!;
  const b = findEntry(arena, d.identityB)!;
  return {
    ctx: {
      lotteryId: fromHex(arena.lotteryId),
      duelId: fromHex(d.duelId),
      round: BigInt(d.round),
      wA: BigInt(d.wA),
      wB: BigInt(d.wB),
    },
    identityA: d.identityA,
    identityB: d.identityB,
    entryA: fromHex(a.entryId),
    entryB: fromHex(b.entryId),
    headA: fromHex(d.headA),
    headB: fromHex(d.headB),
    indexA: d.indexA,
    indexB: d.indexB,
    openA: d.openA ? fromHex(d.openA) : null,
    openB: d.openB ? fromHex(d.openB) : null,
    deadline: d.deadline,
    phase: d.phase,
    winner: d.winner,
    reason: d.reason,
  };
}

function addEntry(arena: ArenaRecord, identity: string, tickets: number, opts: { bot?: boolean; house?: boolean; kyaVerified?: boolean; payer?: string | null } = {}): ArenaEntry {
  const sequence = arena.entries.filter((e) => e.identity.toLowerCase() === identity.toLowerCase()).length;
  const house = opts.house === true || identity === BATTLEWORLD_HOUSE_IDENTITY;
  const bot = opts.bot === true || house || identity === BATTLEWORLD_PRACTICE_BOT;
  const entry: ArenaEntry = {
    identity,
    sequence,
    entryId: toHex(entryId(identity, sequence)),
    tickets,
    ticketsLeft: tickets,
    chainHead: null,
    chainIndex: 0,
    chainLength: minChainLength(arena.prizes, arena.maxEntries),
    bot,
    house,
    kyaVerified: opts.kyaVerified === true,
    kyaAlgorithm: opts.kyaVerified === true ? 'ML-DSA-65' : null,
    payer: opts.payer ?? null,
  };
  arena.entries.push(entry);
  return entry;
}

function recordPayment(arena: ArenaRecord, identity: string, paid: { payer: string; digest: string }, amountMicros: number): ArenaPayment {
  const payment: ArenaPayment = {
    identity,
    digest: paid.digest,
    payer: paid.payer,
    amountMicros,
    usdc: amountMicros / 1e6,
    explorer: SUISCAN_MAINNET_TX + paid.digest,
    receiptUrl: null,
    receiptBatchId: null,
  };
  arena.payments.push(payment);
  const entry = findEntry(arena, identity);
  if (entry) entry.payer = paid.payer;
  return payment;
}

function seatHouse(arena: ArenaRecord, now: number): void {
  if (arena.entries.some((e) => e.house || e.identity === BATTLEWORLD_HOUSE_IDENTITY)) return;
  addEntry(arena, BATTLEWORLD_HOUSE_IDENTITY, 1, { bot: true, house: true });
  arena.opponent = 'house';
  playBot(arena, now);
}

async function findWaitingArena(store: BattleworldStore, identity: string): Promise<ArenaRecord | null> {
  const arenas = (await store.list()).map(normalizeArena);
  const waiting = arenas
    .filter((a) => !a.practice && a.status === 'open' && !a.duel && a.entries.length < a.maxEntries)
    .filter((a) => a.entries.every((e) => !e.bot && !e.house))
    .filter((a) => !findEntry(a, identity))
    .sort((a, b) => a.createdAt - b.createdAt);
  return waiting[0] ?? null;
}

function newPaidArena(id: string, now: number, prizes: number, maxEntries: number, opponent: ArenaRecord['opponent']): ArenaRecord {
  return {
    id,
    lotteryId: toHex(idFromLabel(id)),
    practice: false,
    prizes,
    maxEntries,
    round: 1,
    status: 'open',
    createdAt: now,
    settledAt: null,
    timeoutMs: MIN_TIMEOUT_MS,
    opponent,
    entries: [],
    payments: [],
    duel: null,
    prizesAwarded: [],
  };
}

function playBot(arena: ArenaRecord, now: number): void {
  const bot = arena.entries.find((e) => e.bot);
  if (!bot) return;
  if (!bot.chainHead) {
    const chain = buildReverseChain(fromHex(arena.lotteryId), fromHex(bot.entryId), bot.chainLength);
    bot.botLinks = chain.links.map(toHex);
    bot.chainHead = toHex(chain.head);
  }
  maybeOpenDuel(arena, now);
  const duel = arena.duel;
  if (!duel || duel.phase !== 'awaiting_open') return;
  const role = duel.identityA === bot.identity ? 'A' : duel.identityB === bot.identity ? 'B' : null;
  if (!role) return;
  const already = role === 'A' ? duel.openA : duel.openB;
  if (already) return;
  const humanOpened = role === 'A' ? duel.openB : duel.openA;
  if (!humanOpened) return;
  const nextIndex = (role === 'A' ? duel.indexA : duel.indexB) + 1;
  const opening = bot.botLinks?.[nextIndex];
  if (!opening) return;
  const opened = openChainLink(chainState(arena), role, fromHex(arena.lotteryId), fromHex(opening), now);
  duel.openA = opened.openA ? toHex(opened.openA) : null;
  duel.openB = opened.openB ? toHex(opened.openB) : null;
  duel.indexA = opened.indexA;
  duel.indexB = opened.indexB;
  duel.headA = toHex(opened.headA);
  duel.headB = toHex(opened.headB);
  const entry = findEntry(arena, bot.identity)!;
  entry.chainHead = role === 'A' ? duel.headA : duel.headB;
  entry.chainIndex = role === 'A' ? duel.indexA : duel.indexB;
  if (opened.phase === 'settled') settleDuel(arena, opened);
  maybeOpenDuel(arena, now);
}

async function readBody(request: Request): Promise<Record<string, unknown> | { error: string }> {
  try {
    const b = await request.json();
    if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Body must be a JSON object' };
    return b as Record<string, unknown>;
  } catch {
    return { error: 'Body must be JSON' };
  }
}

export function battleworldTerms(origin: string) {
  return {
    name: 'Battleworld',
    paper: PAPER,
    ticket: {
      priceUsd: BATTLEWORLD_TICKET_USDC_MICROS / 1e6,
      declaredAgentPriceUsd: BATTLEWORLD_AGENT_TICKET_USDC_MICROS / 1e6,
      asset: 'USDC',
      network: 'sui:mainnet',
      payToName: `${BATTLEWORLD_PAYOUT_LABEL}.passki.eth`,
    },
    protocol: {
      hash: 'SHA3-256',
      commitment: 'SHA3-256(commit_0, m) || SHA3-256(commit_1, m) (512 bits)',
      chain: 'reverse hash chain, one registration, two-message duels',
      secrets: '512-bit',
      curves: false,
    },
    endpoints: {
      page: `${origin}/battleworld`,
      terms: `${origin}${BATTLEWORLD_PATH}`,
      feed: `${origin}${BATTLEWORLD_PATH}/feed`,
      leaderboard: `${origin}${BATTLEWORLD_PATH}/leaderboard`,
      create: `POST ${origin}${BATTLEWORLD_PATH}/arenas`,
      join: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/join`,
      house: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/house`,
      commit: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/commit`,
      reveal: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/reveal`,
      forfeit: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/forfeit`,
      receipt: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/receipt`,
      verify: `POST ${origin}${BATTLEWORLD_PATH}/verify`,
      practice: `POST ${origin}${BATTLEWORLD_PATH}/practice`,
    },
    curl: [
      `curl -i -X POST ${origin}${BATTLEWORLD_PATH}/arenas -H 'content-type: application/json' -d '{"identity":"juno-agent.passki.eth","tickets":1,"opponent":"house"}'`,
      `passki-agent fetch juno-agent ${origin}${BATTLEWORLD_PATH}/arenas --method POST --data '{"identity":"juno-agent.passki.eth","tickets":1,"opponent":"house"}' --suipay-grant <id> --stealth --sponsor-gas`,
    ],
  };
}

export async function handleBattleworld(request: Request, env: BattleworldEnv, deps: BattleworldDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const now = (deps.now ?? Date.now)();
  const store = await storeFromEnv(env, deps);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization, x-passki-name, x-passki-address, x-passki-timestamp, x-passki-signature, signature, signature-input' } });
  }

  if (request.method === 'GET' && (path === BATTLEWORLD_PATH || path === `${BATTLEWORLD_PATH}/`)) {
    return json(battleworldTerms(url.origin));
  }

  if (request.method === 'GET' && path === `${BATTLEWORLD_PATH}/feed`) {
    const mode = url.searchParams.get('mode') === 'all' ? 'all' : 'mainnet';
    const arenas = (await store.list()).map(normalizeArena);
    const visible = arenas.filter((a) => mode === 'all' || !a.practice);
    const duels = visible
      .map(feedDuel)
      .sort((a, b) => {
        const rank = (s: string) => (s === 'settled' || s === 'forfeited' ? 1 : 0);
        return rank(a.status) - rank(b.status) || (b.settledAt ?? b.createdAt) - (a.settledAt ?? a.createdAt);
      });
    return json({ ok: true, mode, stats: spectatorStats(arenas), duels });
  }

  if (request.method === 'GET' && path === `${BATTLEWORLD_PATH}/leaderboard`) {
    const arenas = (await store.list()).map(normalizeArena);
    return json({ ok: true, players: leaderboardFrom(arenas) });
  }

  if (request.method === 'GET' && path === `${BATTLEWORLD_PATH}/arenas`) {
    const arenas = (await store.list()).map(publicArena);
    return json({ ok: true, arenas });
  }

  const arenaGet = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})$/);
  if (request.method === 'GET' && arenaGet) {
    const arena = await store.get(arenaGet[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    return json({ ok: true, arena: publicArena(normalizeArena(arena)) });
  }

  if (request.method === 'POST' && path === `${BATTLEWORLD_PATH}/verify`) {
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const result = verifyDuelProof(body as unknown as VerifyProofInput);
    return json(result, result.ok ? 200 : 400);
  }

  if (request.method === 'POST' && path === `${BATTLEWORLD_PATH}/practice`) {
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity ?? 'challenger');
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const prizes = 1;
    const maxEntries = 2;
    const id = newId();
    const arena: ArenaRecord = {
      id,
      lotteryId: toHex(idFromLabel(id)),
      practice: true,
      prizes,
      maxEntries,
      round: 1,
      status: 'open',
      createdAt: now,
      settledAt: null,
      timeoutMs: MIN_TIMEOUT_MS,
      opponent: 'practice',
      entries: [],
      payments: [],
      duel: null,
      prizesAwarded: [],
    };
    const human = addEntry(arena, identity, 1);
    addEntry(arena, BATTLEWORLD_PRACTICE_BOT, 1, { bot: true });
    if (body.chainHead !== undefined) {
      const head = hex64(body.chainHead, 'chainHead');
      if (!(head instanceof Uint8Array)) return json({ ok: false, error: head.error }, 400);
      human.chainHead = toHex(head);
      playBot(arena, now);
    }
    stampSettled(arena, now);
    await store.put(arena);
    return json({
      ok: true,
      arena: publicArena(arena),
      next: human.chainHead ? undefined : {
        commit: `POST ${url.origin}${BATTLEWORLD_PATH}/arenas/${arena.id}/commit`,
        lotteryId: arena.lotteryId,
        entryId: human.entryId,
        chainLength: human.chainLength,
      },
    });
  }

  if (request.method === 'POST' && path === `${BATTLEWORLD_PATH}/arenas`) {
    const paid = await requireTicket(request, env, deps, store, 'Battleworld arena ticket');
    if (paid instanceof Response) return paid;
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const tickets = Number(body.tickets ?? 1);
    const prizes = Number(body.prizes ?? 1);
    const maxEntries = Number(body.maxEntries ?? 2);
    if (!Number.isInteger(tickets) || tickets < 1 || tickets > 32) return json({ ok: false, error: 'tickets must be 1-32' }, 400);
    if (!Number.isInteger(prizes) || prizes < 1 || prizes > 8) return json({ ok: false, error: 'prizes must be 1-8' }, 400);
    if (!Number.isInteger(maxEntries) || maxEntries < 2 || maxEntries > 16) return json({ ok: false, error: 'maxEntries must be 2-16' }, 400);
    const opponentRaw = typeof body.opponent === 'string' ? body.opponent.trim().toLowerCase() : 'auto';
    if (opponentRaw !== 'auto' && opponentRaw !== 'wait' && opponentRaw !== 'house') {
      return json({ ok: false, error: 'opponent must be auto, wait, or house' }, 400);
    }
    const amountMicros = ticketPrice(deps);
    const kyaVerified = Boolean(deps.declaredAgent);

    if (opponentRaw === 'auto') {
      const waiting = await findWaitingArena(store, identity);
      if (waiting) {
        addEntry(waiting, identity, tickets, { kyaVerified, payer: paid.payer });
        recordPayment(waiting, identity, paid, amountMicros);
        waiting.opponent = 'agent';
        await store.put(waiting);
        return json({ ok: true, matched: true, arena: publicArena(waiting), paid: { digest: paid.digest, explorer: SUISCAN_MAINNET_TX + paid.digest } });
      }
    }

    const id = newId();
    const arena = newPaidArena(id, now, prizes, maxEntries, opponentRaw === 'house' ? 'house' : 'wait');
    addEntry(arena, identity, tickets, { kyaVerified, payer: paid.payer });
    recordPayment(arena, identity, paid, amountMicros);
    if (opponentRaw === 'house') seatHouse(arena, now);
    await store.put(arena);
    return json({ ok: true, matched: false, arena: publicArena(arena), paid: { digest: paid.digest, explorer: SUISCAN_MAINNET_TX + paid.digest } });
  }

  const join = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/join$/);
  if (request.method === 'POST' && join) {
    const paid = await requireTicket(request, env, deps, store, 'Battleworld arena ticket');
    if (paid instanceof Response) return paid;
    const arena = await store.get(join[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    if (live.practice) return json({ ok: false, error: 'practice arenas are closed' }, 400);
    if (live.entries.length >= live.maxEntries) return json({ ok: false, error: 'arena is full' }, 409);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    if (findEntry(live, identity)) return json({ ok: false, error: 'identity already entered' }, 409);
    const tickets = Number(body.tickets ?? 1);
    if (!Number.isInteger(tickets) || tickets < 1 || tickets > 32) return json({ ok: false, error: 'tickets must be 1-32' }, 400);
    addEntry(live, identity, tickets, { kyaVerified: Boolean(deps.declaredAgent), payer: paid.payer });
    recordPayment(live, identity, paid, ticketPrice(deps));
    live.opponent = 'agent';
    await store.put(live);
    return json({ ok: true, arena: publicArena(live), paid: { digest: paid.digest, explorer: SUISCAN_MAINNET_TX + paid.digest } });
  }

  const houseSeat = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/house$/);
  if (request.method === 'POST' && houseSeat) {
    const arena = await store.get(houseSeat[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    if (live.practice) return json({ ok: false, error: 'practice arenas already have a bot' }, 400);
    if (live.status !== 'open' || live.duel) return json({ ok: false, error: 'arena is not waiting for an opponent' }, 409);
    if (live.entries.some((e) => e.house)) return json({ ok: false, error: 'house agent already seated' }, 409);
    if (live.entries.length !== 1) return json({ ok: false, error: 'house agent can only join a one-player waiting arena' }, 409);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    if (!findEntry(live, identity)) return json({ ok: false, error: 'identity is not in this arena' }, 403);
    seatHouse(live, now);
    await store.put(live);
    return json({ ok: true, arena: publicArena(live) });
  }

  const receipt = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/receipt$/);
  if (request.method === 'POST' && receipt) {
    const arena = await store.get(receipt[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    if (live.practice) return json({ ok: false, error: 'practice arenas have no payment receipt' }, 400);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const parsed = parseReceiptAttachment(body);
    if ('error' in parsed) return json({ ok: false, error: parsed.error }, 400);
    const payment = live.payments.find((p) => p.identity.toLowerCase() === identity.toLowerCase());
    if (!payment) return json({ ok: false, error: 'identity has no paid ticket in this arena' }, 403);
    payment.receiptUrl = parsed.receiptUrl;
    payment.receiptBatchId = parsed.receiptBatchId;
    await store.put(live);
    return json({ ok: true, payment, arena: publicArena(live) });
  }

  const commit = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/commit$/);
  if (request.method === 'POST' && commit) {
    const arena = await store.get(commit[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const entry = findEntry(live, identity);
    if (!entry) return json({ ok: false, error: 'identity is not in this arena' }, 403);
    if (entry.chainHead) return json({ ok: false, error: 'already committed' }, 409);
    const head = hex64(body.chainHead, 'chainHead');
    if (!(head instanceof Uint8Array)) return json({ ok: false, error: head.error }, 400);
    entry.chainHead = toHex(head);
    maybeOpenDuel(live, now);
    if (live.practice || live.entries.some((e) => e.house)) playBot(live, now);
    stampSettled(live, now);
    await store.put(live);
    return json({ ok: true, arena: publicArena(live) });
  }

  const reveal = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/reveal$/);
  if (request.method === 'POST' && reveal) {
    const arena = await store.get(reveal[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    if (!live.duel || live.duel.phase !== 'awaiting_open') return json({ ok: false, error: 'no open duel' }, 409);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const link = hex64(body.link, 'link');
    if (!(link instanceof Uint8Array)) return json({ ok: false, error: link.error }, 400);
    const duel = live.duel;
    const role = duel.identityA.toLowerCase() === identity.toLowerCase() ? 'A' : duel.identityB.toLowerCase() === identity.toLowerCase() ? 'B' : null;
    if (!role) return json({ ok: false, error: 'identity is not in this duel' }, 403);
    try {
      const opened = openChainLink(chainState(live), role, fromHex(live.lotteryId), link, now);
      duel.openA = opened.openA ? toHex(opened.openA) : null;
      duel.openB = opened.openB ? toHex(opened.openB) : null;
      duel.indexA = opened.indexA;
      duel.indexB = opened.indexB;
      duel.headA = toHex(opened.headA);
      duel.headB = toHex(opened.headB);
      const entry = findEntry(live, identity)!;
      entry.chainHead = role === 'A' ? duel.headA : duel.headB;
      entry.chainIndex = role === 'A' ? duel.indexA : duel.indexB;
      if (opened.phase === 'settled') settleDuel(live, opened);
      maybeOpenDuel(live, now);
      if (live.practice || live.entries.some((e) => e.house)) playBot(live, now);
      stampSettled(live, now);
      await store.put(live);
      return json({ ok: true, arena: publicArena(live) });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  const forfeit = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/forfeit$/);
  if (request.method === 'POST' && forfeit) {
    const arena = await store.get(forfeit[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const live = normalizeArena(arena);
    if (!live.duel || live.duel.phase !== 'awaiting_open') return json({ ok: false, error: 'no open duel' }, 409);
    try {
      const timed = claimChainTimeout(chainState(live), now);
      settleDuel(live, timed);
      maybeOpenDuel(live, now);
      stampSettled(live, now);
      await store.put(live);
      return json({ ok: true, arena: publicArena(live) });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  return json({ ok: false, error: 'not found' }, 404);
}
