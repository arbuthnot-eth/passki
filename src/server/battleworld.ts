/**
 * Battleworld HTTP API: hash-only duels, reverse hash chains, HTTP 402 tickets.
 *
 *   GET  /api/battleworld                      terms
 *   GET  /api/battleworld/arenas               recent arenas
 *   POST /api/battleworld/arenas               create (402 $0.01 USDC ticket)
 *   POST /api/battleworld/arenas/:id/join      join  (402 ticket)
 *   POST /api/battleworld/arenas/:id/commit    register 512-bit chain head
 *   POST /api/battleworld/arenas/:id/reveal    open next chain link (2-message duel)
 *   POST /api/battleworld/arenas/:id/forfeit   claim timeout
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
  /** Practice bots keep their unopened links on the server. Never returned publicly. */
  botLinks?: string[];
}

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
  timeoutMs: number;
  entries: ArenaEntry[];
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

function publicArena(arena: ArenaRecord) {
  return {
    ...arena,
    entries: arena.entries.map(({ botLinks: _hidden, ...e }) => e),
  };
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
      return raw ? JSON.parse(raw) as ArenaRecord : null;
    },
    put: async (arena) => { await stub.putArena(arena.id, JSON.stringify(arena), Date.now()); },
    list: async () => (await stub.listArenas()).map((j) => JSON.parse(j) as ArenaRecord),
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

function addEntry(arena: ArenaRecord, identity: string, tickets: number, bot = false): ArenaEntry {
  const sequence = arena.entries.filter((e) => e.identity.toLowerCase() === identity.toLowerCase()).length;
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
  };
  arena.entries.push(entry);
  return entry;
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
      create: `POST ${origin}${BATTLEWORLD_PATH}/arenas`,
      join: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/join`,
      commit: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/commit`,
      reveal: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/reveal`,
      forfeit: `POST ${origin}${BATTLEWORLD_PATH}/arenas/:id/forfeit`,
      verify: `POST ${origin}${BATTLEWORLD_PATH}/verify`,
      practice: `POST ${origin}${BATTLEWORLD_PATH}/practice`,
    },
    curl: [
      `curl -i -X POST ${origin}${BATTLEWORLD_PATH}/arenas -H 'content-type: application/json' -d '{"identity":"juno-agent.passki.eth","tickets":1}'`,
      `passki-agent fetch juno-agent ${origin}${BATTLEWORLD_PATH}/arenas --method POST --data '{"identity":"juno-agent.passki.eth","tickets":1}' --suipay-grant <id> --stealth --sponsor-gas`,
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

  if (request.method === 'GET' && path === `${BATTLEWORLD_PATH}/arenas`) {
    const arenas = (await store.list()).map(publicArena);
    return json({ ok: true, arenas });
  }

  const arenaGet = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})$/);
  if (request.method === 'GET' && arenaGet) {
    const arena = await store.get(arenaGet[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    return json({ ok: true, arena: publicArena(arena) });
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
      timeoutMs: MIN_TIMEOUT_MS,
      entries: [],
      duel: null,
      prizesAwarded: [],
    };
    const human = addEntry(arena, identity, 1, false);
    addEntry(arena, 'bot@battleworld', 1, true);
    if (body.chainHead !== undefined) {
      const head = hex64(body.chainHead, 'chainHead');
      if (!(head instanceof Uint8Array)) return json({ ok: false, error: head.error }, 400);
      human.chainHead = toHex(head);
      playBot(arena, now);
    }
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
    const id = newId();
    const arena: ArenaRecord = {
      id,
      lotteryId: toHex(idFromLabel(id)),
      practice: false,
      prizes,
      maxEntries,
      round: 1,
      status: 'open',
      createdAt: now,
      timeoutMs: MIN_TIMEOUT_MS,
      entries: [],
      duel: null,
      prizesAwarded: [],
    };
    addEntry(arena, identity, tickets, false);
    await store.put(arena);
    return json({ ok: true, arena: publicArena(arena), paid: { digest: paid.digest } });
  }

  const join = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/join$/);
  if (request.method === 'POST' && join) {
    const paid = await requireTicket(request, env, deps, store, 'Battleworld arena ticket');
    if (paid instanceof Response) return paid;
    const arena = await store.get(join[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    if (arena.practice) return json({ ok: false, error: 'practice arenas are closed' }, 400);
    if (arena.entries.length >= arena.maxEntries) return json({ ok: false, error: 'arena is full' }, 409);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    if (findEntry(arena, identity)) return json({ ok: false, error: 'identity already entered' }, 409);
    const tickets = Number(body.tickets ?? 1);
    if (!Number.isInteger(tickets) || tickets < 1 || tickets > 32) return json({ ok: false, error: 'tickets must be 1-32' }, 400);
    addEntry(arena, identity, tickets, false);
    await store.put(arena);
    return json({ ok: true, arena: publicArena(arena), paid: { digest: paid.digest } });
  }

  const commit = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/commit$/);
  if (request.method === 'POST' && commit) {
    const arena = await store.get(commit[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const entry = findEntry(arena, identity);
    if (!entry) return json({ ok: false, error: 'identity is not in this arena' }, 403);
    if (entry.chainHead) return json({ ok: false, error: 'already committed' }, 409);
    const head = hex64(body.chainHead, 'chainHead');
    if (!(head instanceof Uint8Array)) return json({ ok: false, error: head.error }, 400);
    entry.chainHead = toHex(head);
    maybeOpenDuel(arena, now);
    if (arena.practice) playBot(arena, now);
    await store.put(arena);
    return json({ ok: true, arena: publicArena(arena) });
  }

  const reveal = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/reveal$/);
  if (request.method === 'POST' && reveal) {
    const arena = await store.get(reveal[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    if (!arena.duel || arena.duel.phase !== 'awaiting_open') return json({ ok: false, error: 'no open duel' }, 409);
    const body = await readBody(request);
    if ('error' in body) return json({ ok: false, error: body.error }, 400);
    const identity = parseIdentity(body.identity);
    if (typeof identity !== 'string') return json({ ok: false, error: identity.error }, 400);
    const link = hex64(body.link, 'link');
    if (!(link instanceof Uint8Array)) return json({ ok: false, error: link.error }, 400);
    const duel = arena.duel;
    const role = duel.identityA.toLowerCase() === identity.toLowerCase() ? 'A' : duel.identityB.toLowerCase() === identity.toLowerCase() ? 'B' : null;
    if (!role) return json({ ok: false, error: 'identity is not in this duel' }, 403);
    try {
      const opened = openChainLink(chainState(arena), role, fromHex(arena.lotteryId), link, now);
      duel.openA = opened.openA ? toHex(opened.openA) : null;
      duel.openB = opened.openB ? toHex(opened.openB) : null;
      duel.indexA = opened.indexA;
      duel.indexB = opened.indexB;
      duel.headA = toHex(opened.headA);
      duel.headB = toHex(opened.headB);
      const entry = findEntry(arena, identity)!;
      entry.chainHead = role === 'A' ? duel.headA : duel.headB;
      entry.chainIndex = role === 'A' ? duel.indexA : duel.indexB;
      if (opened.phase === 'settled') settleDuel(arena, opened);
      maybeOpenDuel(arena, now);
      if (arena.practice) playBot(arena, now);
      await store.put(arena);
      return json({ ok: true, arena: publicArena(arena) });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  const forfeit = path.match(/^\/api\/battleworld\/arenas\/([0-9a-f]{16})\/forfeit$/);
  if (request.method === 'POST' && forfeit) {
    const arena = await store.get(forfeit[1]!);
    if (!arena) return json({ ok: false, error: 'arena not found' }, 404);
    if (!arena.duel || arena.duel.phase !== 'awaiting_open') return json({ ok: false, error: 'no open duel' }, 409);
    try {
      const timed = claimChainTimeout(chainState(arena), now);
      settleDuel(arena, timed);
      maybeOpenDuel(arena, now);
      await store.put(arena);
      return json({ ok: true, arena: publicArena(arena) });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  return json({ ok: false, error: 'not found' }, 404);
}
