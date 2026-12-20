/**
 * AgentVault (passki_alias::agent_vault) — TypeScript bindings for the shared on-chain agent custody vault.
 *
 * contracts/passki-alias/sources/agent_vault.move: a shared AgentVault whose immutable heir is a shared
 * PasskiAlias. The heir's controllers fund it, freeze / unfreeze / revoke the agent, reclaim funds and retire it;
 * the agent may only spend (per-tx cap, rolling window, optional payTo allowlist) and heartbeat its lease.
 * After hard expiry or lease lapse anyone may sweep the vault back to the heir's current primary alias.
 *
 * Deployment status: passki_alias is NOT published on Sui mainnet (no Published.toml, Move address 0x0).
 * Every builder therefore needs an explicit package id (or PASSKI_ALIAS_MAINNET_PACKAGE once published) and
 * throws AgentVaultNotPublishedError otherwise, so nothing can be signed against a bogus target.
 *
 * No private keys here: builders return a Transaction that the owner's, heir's or agent's own wallet signs.
 */
import { Transaction, coinWithBalance } from '@mysten/sui/transactions';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';

// ─── Deployment ──────────────────────────────────────────────────────

/**
 * Mainnet package id of passki_alias. null until the package is published; set it to the published-at id
 * (Published.toml) after publishing. Callers may always pass packageId explicitly instead.
 */
export const PASSKI_ALIAS_MAINNET_PACKAGE: string | null = null;

export type AgentVaultNetwork = 'sui:mainnet' | 'sui:testnet';

export const AGENT_VAULT_GRAPHQL: Record<AgentVaultNetwork, string> = {
  'sui:mainnet': 'https://graphql.mainnet.sui.io/graphql',
  'sui:testnet': 'https://graphql.testnet.sui.io/graphql',
};

export const SUI_CLOCK = '0x6';
export const SUI_COIN_TYPE = '0x2::sui::SUI';
export const AGENT_VAULT_USDC: Record<AgentVaultNetwork, string> = {
  'sui:mainnet': '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  'sui:testnet': '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
};

/** Mirrors MAX_SPEND_TICKS in agent_vault.move: at most 64 live spends per rolling window. */
export const AGENT_VAULT_MAX_SPEND_TICKS = 64;

export const AGENT_VAULT_ERRORS: Record<number, string> = {
  1: 'ENotHeirController', 2: 'ENotAgent', 3: 'EZeroAddress', 4: 'EZeroAmount', 5: 'EInvalidPolicy',
  6: 'EFrozen', 7: 'ERevoked', 8: 'EExpired', 9: 'ELeaseLapsed', 10: 'ENotDead', 11: 'EOverPerTxCap',
  12: 'EOverWindowLimit', 13: 'ERecipientNotAllowed', 14: 'ENoBalance', 15: 'EInsufficientBalance',
  16: 'ESlotAlreadyOccupied', 17: 'ESlotNotFound', 18: 'EVaultNotEmpty', 19: 'ENotHeirOrAgent',
  20: 'ESpendLogFull', 21: 'EBadHeirObject',
};

export class AgentVaultNotPublishedError extends Error {
  constructor() {
    super('passki_alias::agent_vault is not published on Sui mainnet yet. Publish contracts/passki-alias and pass its package id (packageId / PASSKI_ALIAS_PACKAGE).');
    this.name = 'AgentVaultNotPublishedError';
  }
}

type U64In = bigint | number | string;
const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const U64_MAX = 0xffffffffffffffffn;
const ZERO = '0x' + '0'.repeat(64);

function addr(a: string, what: string): string {
  if (typeof a !== 'string' || !ADDR.test(a.trim())) throw new Error(what + ' must be a 0x Sui address');
  return normalizeSuiAddress(a.trim());
}
function nonZeroAddr(a: string, what: string): string {
  const n = addr(a, what);
  if (n === ZERO) throw new Error(what + ' must not be the zero address');
  return n;
}
function u64(v: U64In, what: string): bigint {
  let b = -1n;
  if (typeof v === 'bigint') b = v;
  else if (typeof v === 'number') b = Number.isSafeInteger(v) ? BigInt(v) : -1n;
  else if (/^\d+$/.test(String(v).trim())) b = BigInt(String(v).trim());
  if (b < 0n || b > U64_MAX) throw new Error(what + ' must be a u64');
  return b;
}
function positive(v: U64In, what: string): bigint {
  const b = u64(v, what);
  if (b === 0n) throw new Error(what + ' must be greater than 0');
  return b;
}
function coinType(t: string | undefined): string {
  const s = (t ?? SUI_COIN_TYPE).trim();
  if (!/^0x[0-9a-fA-F]{1,64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*$/.test(s)) throw new Error('coinType must be a Move type like 0x2::sui::SUI');
  return normalizeStructTag(s);
}

/** Resolve and validate the passki_alias package id; throws AgentVaultNotPublishedError when none is configured. */
export function resolveAgentVaultPackage(packageId?: string | null): string {
  const raw = packageId ?? PASSKI_ALIAS_MAINNET_PACKAGE;
  if (raw == null || String(raw).trim() === '') throw new AgentVaultNotPublishedError();
  const id = addr(String(raw), 'packageId');
  if (id === ZERO) throw new AgentVaultNotPublishedError();
  return id;
}

export function isAgentVaultPublished(packageId?: string | null): boolean {
  try { resolveAgentVaultPackage(packageId); return true; } catch { return false; }
}

// ─── Policy validation ───────────────────────────────────────────────

export interface AgentVaultPolicyInput {
  agent: string;
  leaseMs: U64In;
  ttlMs: U64In;
  windowMs: U64In;
  windowLimit: U64In;
  perTxCap: U64In;
  /** Optional recipient allowlist; empty / omitted = any recipient. */
  payTo?: string[];
}

export interface AgentVaultPolicy {
  agent: string;
  leaseMs: bigint;
  ttlMs: bigint;
  windowMs: bigint;
  windowLimit: bigint;
  perTxCap: bigint;
  payTo: string[];
}

/** Validate a vault policy exactly like agent_vault::create (EZeroAddress / EInvalidPolicy), de-duplicating payTo. */
export function validateAgentVaultPolicy(p: AgentVaultPolicyInput): AgentVaultPolicy {
  const agent = nonZeroAddr(p.agent, 'agent');
  const leaseMs = positive(p.leaseMs, 'leaseMs');
  const ttlMs = positive(p.ttlMs, 'ttlMs');
  const windowMs = positive(p.windowMs, 'windowMs');
  const windowLimit = positive(p.windowLimit, 'windowLimit');
  const perTxCap = positive(p.perTxCap, 'perTxCap');
  if (perTxCap > windowLimit) throw new Error('perTxCap must not exceed windowLimit');
  const payTo: string[] = [];
  for (const a of p.payTo ?? []) {
    const n = nonZeroAddr(a, 'payTo address');
    if (!payTo.includes(n)) payTo.push(n);
  }
  return { agent, leaseMs, ttlMs, windowMs, windowLimit, perTxCap, payTo };
}

// ─── PTB builders ────────────────────────────────────────────────────

export interface PackageOpt { packageId?: string | null }
interface VaultRef extends PackageOpt { sender: string; vaultId: string; heirAliasId: string }

function begin(sender: string, packageId?: string | null) {
  const pkg = resolveAgentVaultPackage(packageId);
  const tx = new Transaction();
  tx.setSender(addr(sender, 'sender'));
  return { tx, pkg };
}

/** Create a shared PasskiAlias controlled by the sender (the heir object an AgentVault is bound to). */
export function buildCreateAliasTx(p: PackageOpt & { sender: string; ensName?: string }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  const name = String(p.ensName ?? '');
  if (new TextEncoder().encode(name).length > 256) throw new Error('ensName too long');
  tx.moveCall({ target: pkg + '::alias::create_alias', arguments: [tx.pure.string(name), tx.pure.vector('u8', [])] });
  return tx;
}

/** Add another controller login to a PasskiAlias (any current controller may do this). */
export function buildAddAliasControllerTx(p: PackageOpt & { sender: string; heirAliasId: string; newAlias: string }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({ target: pkg + '::alias::add_alias', arguments: [tx.object(addr(p.heirAliasId, 'heirAliasId')), tx.pure.address(nonZeroAddr(p.newAlias, 'newAlias'))] });
  return tx;
}

/** Heir controller creates a shared AgentVault for an agent with the given lease / TTL / spend policy. */
export function buildCreateAgentVaultTx(p: PackageOpt & { sender: string; heirAliasId: string; policy: AgentVaultPolicyInput }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  const pol = validateAgentVaultPolicy(p.policy);
  tx.moveCall({
    target: pkg + '::agent_vault::create',
    arguments: [
      tx.object(addr(p.heirAliasId, 'heirAliasId')),
      tx.pure.address(pol.agent),
      tx.pure.u64(pol.leaseMs),
      tx.pure.u64(pol.ttlMs),
      tx.pure.u64(pol.windowMs),
      tx.pure.u64(pol.windowLimit),
      tx.pure.u64(pol.perTxCap),
      tx.pure.vector('address', pol.payTo),
      tx.object(SUI_CLOCK),
    ],
  });
  return tx;
}

/** Fund the vault with Coin<T> from the sender's coins (heir controller or the live agent). */
export function buildDepositTx(p: VaultRef & { coinType?: string; amount: U64In }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  const t = coinType(p.coinType);
  const amount = positive(p.amount, 'amount');
  tx.moveCall({
    target: pkg + '::agent_vault::deposit',
    typeArguments: [t],
    arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId')), coinWithBalance({ type: t, balance: amount })],
  });
  return tx;
}

/** Agent pays amount of T from the vault to recipient (subject to caps, window, allowlist, freeze, lease, expiry). */
export function buildSpendTx(p: VaultRef & { coinType?: string; amount: U64In; recipient: string; perTxCap?: U64In }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  const amount = positive(p.amount, 'amount');
  if (p.perTxCap != null && amount > u64(p.perTxCap, 'perTxCap')) throw new Error('amount exceeds the vault per-tx cap');
  tx.moveCall({
    target: pkg + '::agent_vault::spend',
    typeArguments: [coinType(p.coinType)],
    arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId')), tx.pure.u64(amount), tx.pure.address(nonZeroAddr(p.recipient, 'recipient')), tx.object(SUI_CLOCK)],
  });
  return tx;
}

/** Agent refreshes the short lease (never extends expires_ms). */
export function buildHeartbeatTx(p: PackageOpt & { sender: string; vaultId: string }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({ target: pkg + '::agent_vault::heartbeat', arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(SUI_CLOCK)] });
  return tx;
}

export type VaultHeirAction = 'freeze' | 'unfreeze' | 'revoke' | 'reclaim_all';
const HEIR_FN: Record<VaultHeirAction, string> = { freeze: 'freeze_vault', unfreeze: 'unfreeze_vault', revoke: 'revoke_agent', reclaim_all: 'reclaim_all' };

/** Heir-controller actions: freeze / unfreeze (pause), revoke the agent, or reclaim the whole Balance<T> to the heir primary. */
export function buildHeirActionTx(p: VaultRef & { action: VaultHeirAction; coinType?: string }): Transaction {
  const fn = HEIR_FN[p.action];
  if (!fn) throw new Error('action must be freeze, unfreeze, revoke or reclaim_all');
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({
    target: pkg + '::agent_vault::' + fn,
    ...(p.action === 'reclaim_all' ? { typeArguments: [coinType(p.coinType)] } : {}),
    arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId'))],
  });
  return tx;
}
export const buildFreezeVaultTx = (p: VaultRef) => buildHeirActionTx({ ...p, action: 'freeze' });
export const buildUnfreezeVaultTx = (p: VaultRef) => buildHeirActionTx({ ...p, action: 'unfreeze' });
export const buildRevokeAgentTx = (p: VaultRef) => buildHeirActionTx({ ...p, action: 'revoke' });
export const buildReclaimAllTx = (p: VaultRef & { coinType?: string }) => buildHeirActionTx({ ...p, action: 'reclaim_all' });

/** Heir controller pulls amount of T to the heir alias's current primary address. */
export function buildReclaimTx(p: VaultRef & { coinType?: string; amount: U64In }): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({
    target: pkg + '::agent_vault::reclaim',
    typeArguments: [coinType(p.coinType)],
    arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId')), tx.pure.u64(positive(p.amount, 'amount'))],
  });
  return tx;
}

/** Graceful close of an already-drained vault (heir controller, or the agent unless revoked). */
export function buildRetireTx(p: VaultRef): Transaction {
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({ target: pkg + '::agent_vault::retire', arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId'))] });
  return tx;
}

/** Permissionless after death: drain Balance<T> (sweepBalance) or consume a drained vault (sweep); always pays the heir. */
export function buildSweepTx(p: VaultRef & { kind: 'balance' | 'vault'; coinType?: string }): Transaction {
  if (p.kind !== 'balance' && p.kind !== 'vault') throw new Error('kind must be balance or vault');
  const { tx, pkg } = begin(p.sender, p.packageId);
  tx.moveCall({
    target: pkg + '::agent_vault::' + (p.kind === 'balance' ? 'sweep_balance' : 'sweep'),
    ...(p.kind === 'balance' ? { typeArguments: [coinType(p.coinType)] } : {}),
    arguments: [tx.object(addr(p.vaultId, 'vaultId')), tx.object(addr(p.heirAliasId, 'heirAliasId')), tx.object(SUI_CLOCK)],
  });
  return tx;
}

// ─── State parsing ───────────────────────────────────────────────────

export interface AgentVaultSpendTick { atMs: bigint; amount: bigint }

export interface AgentVaultState {
  id: string;
  heirAliasId: string;
  agent: string;
  leaseMs: bigint;
  lastBeatMs: bigint;
  expiresMs: bigint;
  windowMs: bigint;
  windowLimit: bigint;
  perTxCap: bigint;
  payTo: string[];
  frozen: boolean;
  revoked: boolean;
  capCount: bigint;
  /** Number of coin types held (Bag length). */
  balanceCount: bigint;
  /** Bag object id holding Balance<T> entries, when exposed. */
  balancesBagId: string | null;
  spendLog: AgentVaultSpendTick[];
}

export type AgentVaultStatus = 'active' | 'frozen' | 'revoked' | 'expired' | 'lease_lapsed';

function idOf(v: unknown): string {
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return idOf(o.id ?? o.bytes);
  }
  return typeof v === 'string' && ADDR.test(v) ? normalizeSuiAddress(v) : '';
}
function bigOf(v: unknown, what: string): bigint {
  try { return BigInt(v as string); } catch { throw new Error('AgentVault field ' + what + ' is not an integer'); }
}
function listOf(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.contents)) return o.contents;
    if (Array.isArray(o.fields)) return o.fields;
  }
  return [];
}

/** Parse the JSON rendering of a passki_alias::agent_vault::AgentVault object (GraphQL MoveValue json or JSON-RPC content fields). */
export function parseAgentVaultJson(id: string, json: unknown): AgentVaultState {
  if (!json || typeof json !== 'object') throw new Error('AgentVault json missing');
  const j = json as Record<string, any>;
  const heir = idOf(j.heir_alias);
  const agent = idOf(j.agent);
  if (!heir || !agent) throw new Error('not an AgentVault object');
  const bag = j.balances && typeof j.balances === 'object' ? j.balances : {};
  return {
    id: addr(id, 'vaultId'),
    heirAliasId: heir,
    agent,
    leaseMs: bigOf(j.lease_ms, 'lease_ms'),
    lastBeatMs: bigOf(j.last_beat_ms, 'last_beat_ms'),
    expiresMs: bigOf(j.expires_ms, 'expires_ms'),
    windowMs: bigOf(j.window_ms, 'window_ms'),
    windowLimit: bigOf(j.window_limit, 'window_limit'),
    perTxCap: bigOf(j.per_tx_cap, 'per_tx_cap'),
    payTo: listOf(j.pay_to).map(idOf).filter(Boolean),
    frozen: !!j.frozen,
    revoked: !!j.revoked,
    capCount: bigOf(j.cap_count ?? 0, 'cap_count'),
    balanceCount: bigOf(bag.size ?? 0, 'balances.size'),
    balancesBagId: idOf(bag.id) || null,
    spendLog: listOf(j.spend_log).map((t: any) => ({ atMs: bigOf(t?.at_ms ?? t?.fields?.at_ms, 'spend_log.at_ms'), amount: bigOf(t?.amount ?? t?.fields?.amount, 'spend_log.amount') })),
  };
}

export interface PasskiAliasState { id: string; controllers: string[]; primary: string; ensName: string; epoch: bigint }

export function parsePasskiAliasJson(id: string, json: unknown): PasskiAliasState {
  if (!json || typeof json !== 'object') throw new Error('PasskiAlias json missing');
  const j = json as Record<string, any>;
  const primary = idOf(j.primary_alias);
  if (!primary) throw new Error('not a PasskiAlias object');
  return { id: addr(id, 'aliasId'), controllers: listOf(j.aliases).map(idOf).filter(Boolean), primary, ensName: typeof j.ens_name === 'string' ? j.ens_name : '', epoch: bigOf(j.epoch ?? 0, 'epoch') };
}

/** Sum of spend ticks still inside the rolling window at nowMs (mirrors spent_in_window). */
export function spentInWindow(v: Pick<AgentVaultState, 'spendLog' | 'windowMs'>, nowMs: U64In): bigint {
  const now = u64(nowMs, 'nowMs');
  return v.spendLog.reduce((s, t) => (t.atMs + v.windowMs > now ? s + t.amount : s), 0n);
}

export function isAgentVaultDead(v: Pick<AgentVaultState, 'expiresMs' | 'lastBeatMs' | 'leaseMs'>, nowMs: U64In): boolean {
  const now = u64(nowMs, 'nowMs');
  return now >= v.expiresMs || now > v.lastBeatMs + v.leaseMs;
}

export function agentVaultStatus(v: AgentVaultState, nowMs: U64In = Date.now()): AgentVaultStatus {
  const now = u64(nowMs, 'nowMs');
  if (v.revoked) return 'revoked';
  if (now >= v.expiresMs) return 'expired';
  if (now > v.lastBeatMs + v.leaseMs) return 'lease_lapsed';
  if (v.frozen) return 'frozen';
  return 'active';
}

/** Remaining rolling-window budget at nowMs. */
export function remainingWindowBudget(v: AgentVaultState, nowMs: U64In = Date.now()): bigint {
  const s = spentInWindow(v, nowMs);
  return s >= v.windowLimit ? 0n : v.windowLimit - s;
}

/** Whether recipient is allowed by the vault's payTo list (empty = any non-zero recipient). */
export function isPayToAllowed(v: Pick<AgentVaultState, 'payTo'>, recipient: string): boolean {
  const r = addr(recipient, 'recipient');
  return r !== ZERO && (v.payTo.length === 0 || v.payTo.includes(r));
}

/** Map a Move abort like "... agent_vault ... }, 12)" to its error name. */
export function decodeAgentVaultAbort(message: string): string | null {
  const msg = String(message ?? '');
  // Linear scan (no backtracking regex): trailing abort code after the last `agent_vault`, else a generic "abort code: N".
  let code: string | null = null;
  const at = msg.lastIndexOf('agent_vault');
  if (at >= 0) {
    let end = msg.length;
    while (end > at && /\s/.test(msg[end - 1])) end--;
    if (end > at && msg[end - 1] === ')') end--;
    let start = end;
    while (start > at && /\d/.test(msg[start - 1])) start--;
    if (start < end && (start === 0 || !/\w/.test(msg[start - 1]))) code = msg.slice(start, end);
  }
  if (code == null) {
    const m = msg.match(/abort(?:ed)?(?: code)?:?\s*(\d+)/i);
    code = m ? m[1] : null;
  }
  if (code == null) return null;
  return AGENT_VAULT_ERRORS[Number(code)] ?? null;
}

// ─── GraphQL reads ───────────────────────────────────────────────────

export interface AgentVaultReadOpts { network?: AgentVaultNetwork; fetch?: typeof fetch; packageId?: string | null }

export async function agentVaultGraphql<T = any>(query: string, opts: AgentVaultReadOpts = {}): Promise<T> {
  const f = opts.fetch ?? fetch;
  const res = await f(AGENT_VAULT_GRAPHQL[opts.network ?? 'sui:mainnet'], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (j.errors?.length) throw new Error('Sui GraphQL: ' + j.errors.map((e) => e.message).join('; '));
  return j.data as T;
}

async function readMoveObject(id: string, opts: AgentVaultReadOpts): Promise<{ type: string; json: unknown } | null> {
  const d = await agentVaultGraphql<any>('{ object(address:"' + id + '") { asMoveObject { contents { type { repr } json } } } }', opts);
  const c = d?.object?.asMoveObject?.contents;
  return c ? { type: String(c.type?.repr ?? ''), json: c.json } : null;
}

function typeIs(type: string, pkg: string | null, suffix: string): boolean {
  const t = type.toLowerCase();
  if (!t.endsWith(suffix)) return false;
  return !pkg || t.startsWith(pkg.toLowerCase() + '::');
}

export async function readAgentVault(vaultId: string, opts: AgentVaultReadOpts = {}): Promise<AgentVaultState | null> {
  const id = addr(vaultId, 'vaultId');
  const o = await readMoveObject(id, opts);
  if (!o || !typeIs(o.type, opts.packageId ? resolveAgentVaultPackage(opts.packageId) : null, '::agent_vault::agentvault')) return null;
  return parseAgentVaultJson(id, o.json);
}

export async function readPasskiAlias(aliasId: string, opts: AgentVaultReadOpts = {}): Promise<PasskiAliasState | null> {
  const id = addr(aliasId, 'aliasId');
  const o = await readMoveObject(id, opts);
  if (!o || !typeIs(o.type, opts.packageId ? resolveAgentVaultPackage(opts.packageId) : null, '::alias::passkialias')) return null;
  return parsePasskiAliasJson(id, o.json);
}

/** Balances held by the vault, per coin type (dynamic fields of its balances Bag). */
export async function readAgentVaultBalances(v: Pick<AgentVaultState, 'balancesBagId'>, opts: AgentVaultReadOpts = {}): Promise<Array<{ coinType: string; amount: bigint }>> {
  if (!v.balancesBagId) return [];
  const d = await agentVaultGraphql<any>('{ object(address:"' + addr(v.balancesBagId, 'balancesBagId') + '") { dynamicFields(first:50) { nodes { name { type { repr } json } value { ... on MoveValue { type { repr } json } } } } } }', opts);
  const out: Array<{ coinType: string; amount: bigint }> = [];
  for (const n of d?.object?.dynamicFields?.nodes ?? []) {
    const nameJson = n?.name?.json;
    const name = typeof nameJson === 'string' ? nameJson : typeof nameJson?.name === 'string' ? nameJson.name : '';
    const val = n?.value?.json;
    const amount = val && typeof val === 'object' ? (val.value ?? val) : val;
    if (!name) continue;
    try { out.push({ coinType: name.startsWith('0x') ? name : '0x' + name, amount: BigInt(amount as string) }); } catch { /* skip non-balance entries */ }
  }
  return out;
}

async function eventsOfType(type: string, opts: AgentVaultReadOpts, maxPages = 10): Promise<any[]> {
  const out: any[] = [];
  let before: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const d: any = await agentVaultGraphql('{ events(filter:{type:"' + type + '"}, last:50' + (before ? ', before:"' + before + '"' : '') + ') { nodes { sender { address } contents { json } } pageInfo { hasPreviousPage startCursor } } }', opts);
    for (const n of d?.events?.nodes ?? []) if (n?.contents?.json) out.push({ ...n.contents.json, __sender: n.sender?.address });
    if (!d?.events?.pageInfo?.hasPreviousPage) break;
    before = d.events.pageInfo.startCursor;
  }
  return out;
}

export interface AgentVaultCreatedRef { vaultId: string; heirAliasId: string; agent: string; creator: string }

/** VaultCreated events on the configured package (optionally filtered by heir alias, agent or creator). */
export async function findAgentVaults(filter: { heirAliasId?: string; agent?: string; creator?: string } = {}, opts: AgentVaultReadOpts = {}): Promise<AgentVaultCreatedRef[]> {
  const pkg = resolveAgentVaultPackage(opts.packageId);
  const evs = await eventsOfType(pkg + '::agent_vault::VaultCreated', opts);
  const n = (x?: string) => (x ? normalizeSuiAddress(x) : undefined);
  const seen = new Set<string>();
  const out: AgentVaultCreatedRef[] = [];
  for (const e of evs) {
    const ref = { vaultId: idOf(e.vault_id), heirAliasId: idOf(e.heir_alias), agent: idOf(e.agent), creator: idOf(e.__sender) };
    if (!ref.vaultId || seen.has(ref.vaultId)) continue;
    if (filter.heirAliasId && ref.heirAliasId !== n(filter.heirAliasId)) continue;
    if (filter.agent && ref.agent !== n(filter.agent)) continue;
    if (filter.creator && ref.creator !== n(filter.creator)) continue;
    seen.add(ref.vaultId);
    out.push(ref);
  }
  return out;
}

/** PasskiAlias objects created by this address (AliasCreated events whose sender is the address). */
export async function findPasskiAliasesCreatedBy(owner: string, opts: AgentVaultReadOpts = {}): Promise<string[]> {
  const pkg = resolveAgentVaultPackage(opts.packageId);
  const me = addr(owner, 'owner');
  const evs = await eventsOfType(pkg + '::alias::AliasCreated', opts);
  return [...new Set(evs.filter((e) => idOf(e.__sender) === me).map((e) => idOf(e.alias_id)).filter(Boolean))];
}
