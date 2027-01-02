/**
 * Passkey-signed spend mandates (passki-spend-mandate/v1).
 *
 * A human signs a budget for an agent with a WebAuthn passkey. The mandate names
 * the owner palias, the agent palias, the agent's ML-DSA-65 key id, daily and
 * total caps, allowed payees and route categories, expiry, and a nonce. Passki
 * stores it in a Durable Object keyed by owner palias and enforces it when a
 * signed agent pays on Passki's own paid paths.
 *
 *   POST /api/mandates                 create (passkey assertion over the mandate hash)
 *   GET  /api/mandates/owner/:owner    list mandates and spend vs cap
 *   GET  /api/mandates/agent/:agent    the agent's current mandate
 *   POST /api/mandates/check           dry-run a proposed spend
 *   POST /api/mandates/:id/revoke      owner passkey revoke
 */
import {
  agentCardCanonicalJson, json, readJsonBody, sanitizeAgentCardPaliasLabel, sanitizeAgentCardPayee,
} from './agent-card.js';
import {
  verifyPasskeyAssertion, type PasskeyAssertion, type RelyingParty,
} from './agent-human.js';
import type { SqlStorageLike } from './agents/ens-subnames.js';

export const SPEND_MANDATE_VERSION = 'passki-spend-mandate/v1';
export const MANDATE_CATEGORIES = ['ai', 'call', 'inbox', 'license', 'search'] as const;
export type MandateCategory = (typeof MANDATE_CATEGORIES)[number];
export const MANDATE_ASSETS = ['USDC', 'SUI'] as const;
export type MandateAsset = (typeof MANDATE_ASSETS)[number];

const DAY_MS = 86_400_000;
const NONCE_RE = /^[a-z0-9]{16,64}$/;
const KEY_ID_RE = /^0x[0-9a-f]{64}$/;
const MANDATE_ID_RE = /^md-[a-z0-9]{24}$/;
const AMOUNT_RE = /^[1-9][0-9]{0,19}$/;

export interface SpendMandateBody {
  version: typeof SPEND_MANDATE_VERSION;
  ownerPalias: string;
  agentPalias: string;
  agentKeyId: string;
  asset: MandateAsset;
  dailyCap: string;
  totalCap: string;
  allowedPayees: string[];
  allowedCategories: MandateCategory[];
  expiresAt: string;
  nonce: string;
}

export interface SpendMandateRecord {
  mandateId: string;
  ownerLabel: string;
  agentLabel: string;
  body: SpendMandateBody;
  mandateHash: string;
  credentialId: string;
  status: 'active' | 'revoked';
  createdAt: string;
  revokedAt: string | null;
  spentTotal: string;
}

export interface MandateSpendTick { atMs: number; amount: string }

export type MandateDenyReason =
  | 'no_mandate'
  | 'revoked'
  | 'expired'
  | 'asset_mismatch'
  | 'payee_not_allowed'
  | 'category_not_allowed'
  | 'daily_cap_exceeded'
  | 'total_cap_exceeded'
  | 'agent_key_mismatch';

export interface MandateCheckInput {
  agentLabel: string;
  agentKeyId?: string | null;
  asset: MandateAsset;
  amount: string;
  payee: string;
  category: MandateCategory;
  nowMs: number;
}

export type MandateCheckResult =
  | { ok: true; mandate: SpendMandateRecord; spentToday: string; remainingDaily: string; remainingTotal: string }
  | { ok: false; reason: MandateDenyReason; error: string; mandateId?: string };

export interface SpendMandateStoreApi {
  getPasskey(ownerLabel: string): Promise<{ credentialId: string; publicKey: string } | null>;
  putPasskey(ownerLabel: string, credentialId: string, publicKey: string, nowIso: string): Promise<{ ok: true } | { ok: false; error: 'passkey_mismatch' }>;
  nonceUsed(nonce: string): Promise<boolean>;
  /** Record a Sign in with Passki login nonce as used. False if it was already used (replay). */
  consumeLoginNonce?(nonce: string): Promise<boolean>;
  create(rec: SpendMandateRecord, nowIso: string): Promise<{ ok: true } | { ok: false; error: 'nonce_used' | 'agent_has_active' }>;
  listByOwner(ownerLabel: string): Promise<SpendMandateRecord[]>;
  get(mandateId: string): Promise<SpendMandateRecord | null>;
  activeForAgent(agentLabel: string): Promise<SpendMandateRecord | null>;
  ticks(mandateId: string, sinceMs: number): Promise<MandateSpendTick[]>;
  revoke(mandateId: string, ownerLabel: string, nowIso: string): Promise<SpendMandateRecord | null>;
  recordSpend(mandateId: string, amount: string, nowMs: number): Promise<MandateCheckResult>;
  /** Optional: link to a SuiPay on-chain grant (loss-capped agent account backing). */
  linkGrant?(mandateId: string, grantId: string, nowIso: string): Promise<void>;
  grantLink?(mandateId: string): Promise<{ grantId: string; linkedAt: string } | null>;
  unlinkGrant?(mandateId: string): Promise<void>;
}

export interface MandateIndexApi {
  bind(agentLabel: string, ownerLabel: string, mandateId: string): Promise<void>;
  lookup(agentLabel: string): Promise<{ ownerLabel: string; mandateId: string } | null>;
  unbind(agentLabel: string, mandateId: string): Promise<void>;
}

/** Durable Object SQLite storage. Every method is synchronous so each step is atomic. */
export class SpendMandateStore {
  constructor(private readonly sql: SqlStorageLike) {
    sql.exec('CREATE TABLE IF NOT EXISTS mandate_passkeys (owner_label TEXT PRIMARY KEY, credential_id TEXT NOT NULL, public_key TEXT NOT NULL, created_at TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS mandate_nonces (nonce TEXT PRIMARY KEY, owner_label TEXT NOT NULL)');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS spend_mandates (' +
      'mandate_id TEXT PRIMARY KEY, owner_label TEXT NOT NULL, agent_label TEXT NOT NULL, body_json TEXT NOT NULL, ' +
      'mandate_hash TEXT NOT NULL, credential_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, ' +
      'revoked_at TEXT, spent_total TEXT NOT NULL, expires_at TEXT NOT NULL)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_spend_mandates_owner ON spend_mandates (owner_label, created_at)');
    sql.exec('CREATE INDEX IF NOT EXISTS idx_spend_mandates_agent ON spend_mandates (agent_label, status)');
    sql.exec('CREATE TABLE IF NOT EXISTS mandate_spend_ticks (mandate_id TEXT NOT NULL, at_ms INTEGER NOT NULL, amount TEXT NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS mandate_suipay_grants (mandate_id TEXT PRIMARY KEY, grant_id TEXT NOT NULL, linked_at TEXT NOT NULL)');
    sql.exec('CREATE INDEX IF NOT EXISTS idx_mandate_spend_ticks ON mandate_spend_ticks (mandate_id, at_ms)');
  }

  getPasskey(ownerLabel: string): { credentialId: string; publicKey: string } | null {
    const r = this.sql.exec('SELECT credential_id, public_key FROM mandate_passkeys WHERE owner_label = ?', ownerLabel).toArray()[0] as Record<string, unknown> | undefined;
    return r ? { credentialId: String(r.credential_id), publicKey: String(r.public_key) } : null;
  }

  putPasskey(ownerLabel: string, credentialId: string, publicKey: string, nowIso: string): { ok: true } | { ok: false; error: 'passkey_mismatch' } {
    const known = this.getPasskey(ownerLabel);
    if (known && (known.credentialId !== credentialId || known.publicKey !== publicKey)) return { ok: false, error: 'passkey_mismatch' };
    if (!known) this.sql.exec('INSERT INTO mandate_passkeys (owner_label, credential_id, public_key, created_at) VALUES (?, ?, ?, ?)', ownerLabel, credentialId, publicKey, nowIso);
    return { ok: true };
  }

  nonceUsed(nonce: string): boolean {
    return this.sql.exec('SELECT 1 FROM mandate_nonces WHERE nonce = ?', nonce).toArray().length > 0;
  }

  consumeLoginNonce(nonce: string): boolean {
    const key = 'login:' + nonce;
    if (this.nonceUsed(key)) return false;
    this.sql.exec('INSERT INTO mandate_nonces (nonce, owner_label) VALUES (?, ?)', key, '');
    return true;
  }

  create(rec: SpendMandateRecord, _nowIso?: string): { ok: true } | { ok: false; error: 'nonce_used' | 'agent_has_active' } {
    if (this.nonceUsed(rec.body.nonce)) return { ok: false, error: 'nonce_used' };
    const active = this.activeForAgent(rec.agentLabel);
    if (active) return { ok: false, error: 'agent_has_active' };
    this.sql.exec('INSERT INTO mandate_nonces (nonce, owner_label) VALUES (?, ?)', rec.body.nonce, rec.ownerLabel);
    this.sql.exec(
      'INSERT INTO spend_mandates (mandate_id, owner_label, agent_label, body_json, mandate_hash, credential_id, status, created_at, revoked_at, spent_total, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      rec.mandateId, rec.ownerLabel, rec.agentLabel, JSON.stringify(rec.body), rec.mandateHash, rec.credentialId, rec.status, rec.createdAt, rec.revokedAt, rec.spentTotal, rec.body.expiresAt,
    );
    return { ok: true };
  }

  listByOwner(ownerLabel: string): SpendMandateRecord[] {
    return this.sql.exec('SELECT * FROM spend_mandates WHERE owner_label = ? ORDER BY created_at DESC', ownerLabel).toArray().map((r) => rowToRecord(r as Record<string, unknown>));
  }

  get(mandateId: string): SpendMandateRecord | null {
    const r = this.sql.exec('SELECT * FROM spend_mandates WHERE mandate_id = ?', mandateId).toArray()[0] as Record<string, unknown> | undefined;
    return r ? rowToRecord(r) : null;
  }

  activeForAgent(agentLabel: string): SpendMandateRecord | null {
    const r = this.sql.exec("SELECT * FROM spend_mandates WHERE agent_label = ? AND status = 'active' ORDER BY created_at DESC", agentLabel).toArray()[0] as Record<string, unknown> | undefined;
    return r ? rowToRecord(r) : null;
  }

  ticks(mandateId: string, sinceMs: number): MandateSpendTick[] {
    return this.sql.exec('SELECT at_ms, amount FROM mandate_spend_ticks WHERE mandate_id = ? AND at_ms > ? ORDER BY at_ms ASC', mandateId, sinceMs).toArray()
      .map((r) => ({ atMs: Number((r as Record<string, unknown>).at_ms), amount: String((r as Record<string, unknown>).amount) }));
  }

  revoke(mandateId: string, ownerLabel: string, nowIso: string): SpendMandateRecord | null {
    const rec = this.get(mandateId);
    if (!rec || rec.ownerLabel !== ownerLabel || rec.status !== 'active') return null;
    this.sql.exec("UPDATE spend_mandates SET status = 'revoked', revoked_at = ? WHERE mandate_id = ?", nowIso, mandateId);
    return this.get(mandateId);
  }

  linkGrant(mandateId: string, grantId: string, nowIso: string): void {
    this.sql.exec(
      'INSERT INTO mandate_suipay_grants (mandate_id, grant_id, linked_at) VALUES (?, ?, ?) ON CONFLICT(mandate_id) DO UPDATE SET grant_id = excluded.grant_id, linked_at = excluded.linked_at',
      mandateId, grantId, nowIso,
    );
  }

  grantLink(mandateId: string): { grantId: string; linkedAt: string } | null {
    const r = this.sql.exec('SELECT grant_id, linked_at FROM mandate_suipay_grants WHERE mandate_id = ?', mandateId).toArray()[0] as Record<string, unknown> | undefined;
    return r ? { grantId: String(r.grant_id), linkedAt: String(r.linked_at) } : null;
  }

  unlinkGrant(mandateId: string): void {
    this.sql.exec('DELETE FROM mandate_suipay_grants WHERE mandate_id = ?', mandateId);
  }

  recordSpend(mandateId: string, amount: string, nowMs: number): MandateCheckResult {
    const rec = this.get(mandateId);
    if (!rec) return deny('no_mandate', 'this agent has no spend mandate');
    const ticks = this.ticks(mandateId, nowMs - DAY_MS);
    const checked = evaluateMandate(rec, ticks, {
      agentLabel: rec.agentLabel, asset: rec.body.asset, amount, payee: rec.body.allowedPayees[0] ?? '', category: rec.body.allowedCategories[0] ?? 'ai', nowMs,
    }, { skipPayee: true, skipCategory: true });
    if (!checked.ok) return checked;
    const nextTotal = (BigInt(rec.spentTotal) + BigInt(amount)).toString();
    this.sql.exec('UPDATE spend_mandates SET spent_total = ? WHERE mandate_id = ?', nextTotal, mandateId);
    this.sql.exec('INSERT INTO mandate_spend_ticks (mandate_id, at_ms, amount) VALUES (?, ?, ?)', mandateId, nowMs, amount);
    const updated = this.get(mandateId)!;
    const spentToday = sumTicks([...ticks, { atMs: nowMs, amount }]);
    return {
      ok: true, mandate: updated, spentToday,
      remainingDaily: (BigInt(updated.body.dailyCap) - BigInt(spentToday)).toString(),
      remainingTotal: (BigInt(updated.body.totalCap) - BigInt(updated.spentTotal)).toString(),
    };
  }
}

export class MandateIndexStore {
  constructor(private readonly sql: SqlStorageLike) {
    sql.exec('CREATE TABLE IF NOT EXISTS mandate_agent_index (agent_label TEXT PRIMARY KEY, owner_label TEXT NOT NULL, mandate_id TEXT NOT NULL)');
  }
  bind(agentLabel: string, ownerLabel: string, mandateId: string): void {
    this.sql.exec('INSERT OR REPLACE INTO mandate_agent_index (agent_label, owner_label, mandate_id) VALUES (?, ?, ?)', agentLabel, ownerLabel, mandateId);
  }
  lookup(agentLabel: string): { ownerLabel: string; mandateId: string } | null {
    const r = this.sql.exec('SELECT owner_label, mandate_id FROM mandate_agent_index WHERE agent_label = ?', agentLabel).toArray()[0] as Record<string, unknown> | undefined;
    return r ? { ownerLabel: String(r.owner_label), mandateId: String(r.mandate_id) } : null;
  }
  unbind(agentLabel: string, mandateId: string): void {
    this.sql.exec('DELETE FROM mandate_agent_index WHERE agent_label = ? AND mandate_id = ?', agentLabel, mandateId);
  }
}

function rowToRecord(r: Record<string, unknown>): SpendMandateRecord {
  return {
    mandateId: String(r.mandate_id),
    ownerLabel: String(r.owner_label),
    agentLabel: String(r.agent_label),
    body: JSON.parse(String(r.body_json)) as SpendMandateBody,
    mandateHash: String(r.mandate_hash),
    credentialId: String(r.credential_id),
    status: r.status === 'revoked' ? 'revoked' : 'active',
    createdAt: String(r.created_at),
    revokedAt: r.revoked_at == null ? null : String(r.revoked_at),
    spentTotal: String(r.spent_total),
  };
}

const sha256Hex = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const toB64url = (hex: string) => {
  const bytes = Uint8Array.from(hex.match(/.{2}/g)!.map((h) => parseInt(h, 16)));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export function canonicalMandateJson(body: SpendMandateBody): string {
  return agentCardCanonicalJson(body);
}

export async function mandateHashHex(body: SpendMandateBody): Promise<string> {
  return sha256Hex(canonicalMandateJson(body));
}

export async function mandateChallenge(body: SpendMandateBody): Promise<string> {
  return toB64url(await mandateHashHex(body));
}

export function paliasOf(label: string): string { return label + '.passki.eth'; }

function asPalias(label: string): string { return paliasOf(label); }

function parseAmount(v: unknown): string | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) v = String(v);
  if (typeof v !== 'string' || !AMOUNT_RE.test(v)) return null;
  try { if (BigInt(v) <= 0n) return null; } catch { return null; }
  return v;
}

function parsePayee(v: unknown): string | null {
  const p = sanitizeAgentCardPayee(v);
  if (!p) return null;
  const label = sanitizeAgentCardPaliasLabel(p);
  if (label && (p === label || p === label + '.passki.eth' || p === '@' + label)) return asPalias(label);
  if (/^0x[0-9a-fA-F]{1,64}$/.test(p)) return p.toLowerCase();
  return p;
}

function parseCategory(v: unknown): MandateCategory | null {
  return typeof v === 'string' && (MANDATE_CATEGORIES as readonly string[]).includes(v) ? v as MandateCategory : null;
}

/** Rebuild a mandate from untrusted JSON. Returns a reason on failure. */
export function parseMandateBody(input: unknown): { ok: true; body: SpendMandateBody } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'mandate must be an object' };
  const m = input as Record<string, unknown>;
  if (m.version !== SPEND_MANDATE_VERSION) return { ok: false, error: 'version must be ' + SPEND_MANDATE_VERSION };
  const owner = sanitizeAgentCardPaliasLabel(m.ownerPalias);
  const agent = sanitizeAgentCardPaliasLabel(m.agentPalias);
  if (!owner) return { ok: false, error: 'ownerPalias is not a valid palias' };
  if (!agent) return { ok: false, error: 'agentPalias is not a valid palias' };
  if (owner === agent) return { ok: false, error: 'ownerPalias and agentPalias must differ' };
  const key = typeof m.agentKeyId === 'string' ? m.agentKeyId.trim().toLowerCase() : '';
  if (!KEY_ID_RE.test(key)) return { ok: false, error: 'agentKeyId must be the agent ML-DSA-65 Sui address' };
  if (m.asset !== 'USDC' && m.asset !== 'SUI') return { ok: false, error: 'asset must be USDC or SUI' };
  const dailyCap = parseAmount(m.dailyCap);
  const totalCap = parseAmount(m.totalCap);
  if (!dailyCap) return { ok: false, error: 'dailyCap must be a positive integer in base units' };
  if (!totalCap) return { ok: false, error: 'totalCap must be a positive integer in base units' };
  if (BigInt(dailyCap) > BigInt(totalCap)) return { ok: false, error: 'dailyCap must not exceed totalCap' };
  if (!Array.isArray(m.allowedPayees) || m.allowedPayees.length < 1 || m.allowedPayees.length > 32) return { ok: false, error: 'allowedPayees must list 1 to 32 payees' };
  const payees: string[] = [];
  for (const p of m.allowedPayees) {
    const n = parsePayee(p);
    if (!n) return { ok: false, error: 'allowedPayees contains an invalid payee' };
    if (!payees.includes(n)) payees.push(n);
  }
  payees.sort();
  if (!Array.isArray(m.allowedCategories) || m.allowedCategories.length < 1 || m.allowedCategories.length > 8) return { ok: false, error: 'allowedCategories must list 1 to 8 categories' };
  const cats: MandateCategory[] = [];
  for (const c of m.allowedCategories) {
    const n = parseCategory(c);
    if (!n) return { ok: false, error: 'allowedCategories may only include ai, search, license, call, inbox' };
    if (!cats.includes(n)) cats.push(n);
  }
  cats.sort();
  if (typeof m.expiresAt !== 'string' || !Number.isFinite(Date.parse(m.expiresAt))) return { ok: false, error: 'expiresAt must be an ISO-8601 timestamp' };
  const nonce = typeof m.nonce === 'string' ? m.nonce.trim().toLowerCase() : '';
  if (!NONCE_RE.test(nonce)) return { ok: false, error: 'nonce must be 16 to 64 lowercase letters or digits' };
  return {
    ok: true,
    body: {
      version: SPEND_MANDATE_VERSION,
      ownerPalias: asPalias(owner),
      agentPalias: asPalias(agent),
      agentKeyId: key,
      asset: m.asset,
      dailyCap, totalCap, allowedPayees: payees, allowedCategories: cats,
      expiresAt: new Date(m.expiresAt).toISOString(),
      nonce,
    },
  };
}

function sumTicks(ticks: MandateSpendTick[]): string {
  return ticks.reduce((n, t) => n + BigInt(t.amount), 0n).toString();
}

function payeeOnMandate(allowed: string[], normalized: string, raw: string): boolean {
  if (allowed.includes(normalized)) return true;
  const lower = raw.trim().toLowerCase();
  if (allowed.includes(lower)) return true;
  const label = sanitizeAgentCardPaliasLabel(raw);
  return !!(label && allowed.includes(asPalias(label)));
}

async function payeeAllowedAsync(rec: SpendMandateRecord, payee: string, deps: SpendMandateDeps): Promise<boolean> {
  const normalized = parsePayee(payee);
  if (normalized && payeeOnMandate(rec.body.allowedPayees, normalized, payee)) return true;
  if (!deps.resolveName || !normalized || !/^0x[0-9a-f]+$/.test(normalized)) return false;
  for (const allowed of rec.body.allowedPayees) {
    const label = sanitizeAgentCardPaliasLabel(allowed);
    if (!label) continue;
    const addrs = await deps.resolveName(label).catch(() => []);
    if (addrs.map((a) => a.toLowerCase()).includes(normalized)) return true;
  }
  return false;
}

function deny(reason: MandateDenyReason, error: string, mandateId?: string): MandateCheckResult {
  return { ok: false, reason, error, ...(mandateId ? { mandateId } : {}) };
}

export function evaluateMandate(
  rec: SpendMandateRecord | null,
  ticks: MandateSpendTick[],
  input: MandateCheckInput,
  opts: { skipPayee?: boolean; skipCategory?: boolean } = {},
): MandateCheckResult {
  if (!rec) return deny('no_mandate', 'this agent has no spend mandate');
  if (rec.status === 'revoked') return deny('revoked', 'this spend mandate was revoked', rec.mandateId);
  if (input.nowMs >= Date.parse(rec.body.expiresAt)) return deny('expired', 'this spend mandate has expired', rec.mandateId);
  if (input.agentKeyId && input.agentKeyId.toLowerCase() !== rec.body.agentKeyId) return deny('agent_key_mismatch', 'agent key does not match the mandate', rec.mandateId);
  if (input.asset !== rec.body.asset) return deny('asset_mismatch', 'payment asset is not allowed by this mandate', rec.mandateId);
  if (!opts.skipPayee) {
    const payee = parsePayee(input.payee);
    if (!payee || !payeeOnMandate(rec.body.allowedPayees, payee, input.payee)) return deny('payee_not_allowed', 'payee is not on this mandate', rec.mandateId);
  }
  if (!opts.skipCategory && !rec.body.allowedCategories.includes(input.category)) {
    return deny('category_not_allowed', 'route category is not allowed by this mandate', rec.mandateId);
  }
  let amount: bigint;
  try { amount = BigInt(input.amount); } catch { return deny('total_cap_exceeded', 'amount is not an integer', rec.mandateId); }
  if (amount <= 0n) return deny('total_cap_exceeded', 'amount must be positive', rec.mandateId);
  const spentToday = BigInt(sumTicks(ticks.filter((t) => t.atMs > input.nowMs - DAY_MS)));
  if (spentToday + amount > BigInt(rec.body.dailyCap)) return deny('daily_cap_exceeded', 'amount exceeds the daily cap', rec.mandateId);
  if (BigInt(rec.spentTotal) + amount > BigInt(rec.body.totalCap)) return deny('total_cap_exceeded', 'amount exceeds the total cap', rec.mandateId);
  return {
    ok: true, mandate: rec, spentToday: spentToday.toString(),
    remainingDaily: (BigInt(rec.body.dailyCap) - spentToday).toString(),
    remainingTotal: (BigInt(rec.body.totalCap) - BigInt(rec.spentTotal)).toString(),
  };
}

export function categoryForPath(pathname: string): MandateCategory | null {
  if (pathname.startsWith('/api/license/')) return 'license';
  if (pathname.startsWith('/api/ai/')) return 'ai';
  if (pathname.startsWith('/call/')) return 'call';
  if (pathname.startsWith('/api/email/') || pathname.startsWith('/pay/email')) return 'inbox';
  if (pathname.includes('brave') || pathname.includes('/search')) return 'search';
  return null;
}

const B64URL = /^[A-Za-z0-9_-]+$/;
function readAssertion(v: unknown): PasskeyAssertion | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const a = v as Record<string, unknown>;
  if (typeof a.credentialId !== 'string' || a.credentialId.length > 1400 || !B64URL.test(a.credentialId)) return null;
  if (typeof a.clientDataJSON !== 'string' || typeof a.authenticatorData !== 'string' || typeof a.signature !== 'string') return null;
  if (a.publicKey !== undefined && typeof a.publicKey !== 'string') return null;
  return a as unknown as PasskeyAssertion;
}

function relyingParty(url: string): RelyingParty {
  const u = new URL(url);
  return u.protocol === 'http:' && u.hostname === 'localhost' ? { rpId: 'localhost', origin: u.origin } : { rpId: 'passki.xyz', origin: 'https://passki.xyz' };
}

const bad = (error: string, status = 400, extra: Record<string, unknown> = {}) => json({ ok: false, error, ...extra }, status);

export interface SpendMandateDeps {
  storeForOwner: ((ownerLabel: string) => SpendMandateStoreApi) | null;
  index: MandateIndexApi | null;
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  resolveName?: (label: string, parent?: string) => Promise<string[]>;
  now?: () => Date;
}

function mandateView(rec: SpendMandateRecord, ticks: MandateSpendTick[], nowMs: number) {
  const spentToday = sumTicks(ticks.filter((t) => t.atMs > nowMs - DAY_MS));
  const expired = nowMs >= Date.parse(rec.body.expiresAt);
  const status = rec.status === 'revoked' ? 'revoked' : expired ? 'expired' : 'active';
  return {
    mandateId: rec.mandateId,
    status,
    mandate: rec.body,
    mandateHash: rec.mandateHash,
    spentTotal: rec.spentTotal,
    spentToday,
    remainingDaily: (BigInt(rec.body.dailyCap) > BigInt(spentToday) ? BigInt(rec.body.dailyCap) - BigInt(spentToday) : 0n).toString(),
    remainingTotal: (BigInt(rec.body.totalCap) > BigInt(rec.spentTotal) ? BigInt(rec.body.totalCap) - BigInt(rec.spentTotal) : 0n).toString(),
    createdAt: rec.createdAt,
    revokedAt: rec.revokedAt,
  };
}

async function loadActive(deps: SpendMandateDeps, agentLabel: string): Promise<{ rec: SpendMandateRecord; store: SpendMandateStoreApi } | null> {
  if (!deps.storeForOwner || !deps.index) return null;
  const hit = await deps.index.lookup(agentLabel);
  if (!hit) return null;
  const store = deps.storeForOwner(hit.ownerLabel);
  const rec = await store.get(hit.mandateId);
  return rec ? { rec, store } : null;
}

export async function checkAgentMandate(deps: SpendMandateDeps, input: MandateCheckInput): Promise<MandateCheckResult> {
  const loaded = await loadActive(deps, input.agentLabel);
  if (!loaded) return deny('no_mandate', 'this agent has no spend mandate');
  const ticks = await loaded.store.ticks(loaded.rec.mandateId, input.nowMs - DAY_MS);
  if (!(await payeeAllowedAsync(loaded.rec, input.payee, deps))) {
    return deny('payee_not_allowed', 'payee is not on this mandate', loaded.rec.mandateId);
  }
  return evaluateMandate(loaded.rec, ticks, { ...input, payee: loaded.rec.body.allowedPayees[0]! }, { skipPayee: true });
}

/** When a signed agent pays: no mandate means allow (legacy). An existing mandate is enforced. */
export async function enforceSignedAgentPayment(
  deps: SpendMandateDeps | null,
  input: { agentPalias: string | null; agentKeyId?: string | null; asset: MandateAsset; amount: string; payee: string; category: MandateCategory },
): Promise<Response | null> {
  if (!deps?.storeForOwner || !deps.index || !input.agentPalias) return null;
  const label = sanitizeAgentCardPaliasLabel(input.agentPalias);
  if (!label) return null;
  const loaded = await loadActive(deps, label);
  if (!loaded) return null;
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const ticks = await loaded.store.ticks(loaded.rec.mandateId, nowMs - DAY_MS);
  if (!(await payeeAllowedAsync(loaded.rec, input.payee, deps))) {
    return json({ ok: false, error: 'payee is not on this mandate', reason: 'payee_not_allowed', mandateId: loaded.rec.mandateId }, 403);
  }
  const checked = evaluateMandate(loaded.rec, ticks, { ...input, agentLabel: label, nowMs, payee: loaded.rec.body.allowedPayees[0]! }, { skipPayee: true });
  if (!checked.ok) return json({ ok: false, error: checked.error, reason: checked.reason, mandateId: checked.mandateId }, 403);
  return null;
}

export async function recordSignedAgentPayment(
  deps: SpendMandateDeps | null,
  input: { agentPalias: string | null; amount: string },
): Promise<void> {
  if (!deps?.storeForOwner || !deps.index || !input.agentPalias) return;
  const label = sanitizeAgentCardPaliasLabel(input.agentPalias);
  if (!label) return;
  const loaded = await loadActive(deps, label);
  if (!loaded || loaded.rec.status !== 'active') return;
  await loaded.store.recordSpend(loaded.rec.mandateId, input.amount, (deps.now?.() ?? new Date()).getTime());
}

function newMandateId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(24);
  let id = 'md-';
  while (id.length < 27) {
    crypto.getRandomValues(bytes);
    for (const b of bytes) {
      if (id.length >= 27) break;
      if (b < 252) id += alphabet.charAt(b % 36); // reject to avoid modulo bias
    }
  }
  return id;
}


export type MandateLoginAction = 'create' | 'revoke' | 'link-suipay-grant' | 'unlink-suipay-grant';

const LOGIN_PREFIX: Record<MandateLoginAction, string> = {
  create: 'm1c',
  revoke: 'm1r',
  'link-suipay-grant': 'm1g',
  'unlink-suipay-grant': 'm1u',
};

/**
 * Login nonce that binds a Sign in with Passki login to one mandate action.
 * The nonce is part of the signed login message, so a login made for another
 * mandate, another action, or a plain /me sign-in cannot authorize this one.
 */
export function mandateLoginNonce(action: MandateLoginAction, bindingHex: string): string {
  return LOGIN_PREFIX[action] + bindingHex.toLowerCase();
}

export async function revokeBindingHex(rec: SpendMandateRecord): Promise<string> {
  return sha256Hex(agentCardCanonicalJson({
    version: SPEND_MANDATE_VERSION, action: 'revoke', mandateId: rec.mandateId, ownerPalias: rec.body.ownerPalias, mandateHash: rec.mandateHash,
  }));
}

function loginDomain(url: string): string {
  const u = new URL(url);
  return u.protocol === 'http:' && u.hostname === 'localhost' ? u.host : 'passki.xyz';
}

/**
 * Owner authorization for mandate create, revoke, and SuiPay grant link/unlink.
 * Requires a verified Sign in with Passki login (the same login /me uses, including WaaP with X)
 * whose name is exactly the owner, whose domain is this site, and whose nonce is the
 * action-bound nonce. The login nonce is consumed once, so the same login cannot be replayed.
 * A previously stored mandate passkey is not accepted: those keys were trust-on-first-use
 * and were never checked against ownership of the name.
 */
export async function authorizeMandateOwner(
  login: unknown,
  ownerLabel: string,
  expectedNonce: string,
  reqUrl: string,
  store: SpendMandateStoreApi,
  deps: SpendMandateDeps,
): Promise<{ ok: true; address: string } | { ok: false; res: Response }> {
  const need = 'Sign in with Passki as ' + ownerLabel + '.passki.eth to approve this. A passkey assertion is not enough.';
  if (!login || typeof login !== 'object' || Array.isArray(login)) {
    return { ok: false, res: bad(need, 401, { reason: 'login_required' }) };
  }
  const l = login as { message?: unknown; signature?: unknown };
  if (typeof l.message !== 'string' || typeof l.signature !== 'string') {
    return { ok: false, res: bad(need, 401, { reason: 'login_required' }) };
  }
  if (!deps.resolveName) return { ok: false, res: bad('name registry unavailable', 503) };
  if (!store.consumeLoginNonce) return { ok: false, res: bad('storage unavailable', 503) };
  const { verifyPasskiLogin } = await import('./passki-login.js');
  const { splitLoginName } = await import('../passki-login-message.js');
  const now = (deps.now?.() ?? new Date()).getTime();
  const verified = await verifyPasskiLogin(
    { message: l.message, signature: l.signature, domain: loginDomain(reqUrl) },
    (label, parent) => deps.resolveName!(label, parent),
    now,
  );
  if (!verified.ok) return { ok: false, res: bad(verified.error, 401, { reason: 'login_invalid' }) };
  const split = splitLoginName(verified.name);
  if (!split || split.parent !== 'passki.eth' || split.label !== ownerLabel) {
    return { ok: false, res: bad('This login is not ' + ownerLabel + '.passki.eth', 403, { reason: 'wrong_owner' }) };
  }
  if (verified.nonce !== expectedNonce) {
    return { ok: false, res: bad('This login was signed for a different mandate or action', 403, { reason: 'login_not_bound' }) };
  }
  const fresh = await store.consumeLoginNonce(expectedNonce);
  if (!fresh) return { ok: false, res: bad('This login was already used. Sign in with Passki again.', 409, { reason: 'login_replayed' }) };
  return { ok: true, address: verified.address };
}

/** Normalize a draft mandate and return the WebAuthn challenge (base64url of the mandate hash). */
export async function handleMandateChallenge(req: Request, deps: SpendMandateDeps): Promise<Response> {
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const parsed = parseMandateBody(b.body.mandate ?? b.body);
  if (!parsed.ok) return bad(parsed.error);
  const now = deps.now?.() ?? new Date();
  if (Date.parse(parsed.body.expiresAt) <= now.getTime()) return bad('expiresAt must be in the future');
  return json({
    ok: true, mandate: parsed.body, mandateHash: await mandateHashHex(parsed.body),
    challenge: await mandateChallenge(parsed.body), rpId: relyingParty(req.url).rpId,
    loginNonce: mandateLoginNonce('create', await mandateHashHex(parsed.body)),
  }, 200);
}

export async function handleMandateCreate(req: Request, deps: SpendMandateDeps): Promise<Response> {
  if (!deps.storeForOwner || !deps.index) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const parsed = parseMandateBody(b.body.mandate);
  if (!parsed.ok) return bad(parsed.error);
  const body = parsed.body;
  const now = deps.now?.() ?? new Date();
  if (Date.parse(body.expiresAt) <= now.getTime()) return bad('expiresAt must be in the future');
  const ownerLabel = sanitizeAgentCardPaliasLabel(body.ownerPalias)!;
  const agentLabel = sanitizeAgentCardPaliasLabel(body.agentPalias)!;
  let pq: { claimed: boolean; pqAddress: string | null };
  try { pq = await deps.lookupPq(agentLabel); } catch { return bad('name registry unavailable', 503); }
  if (!pq.claimed || !pq.pqAddress) return bad('agent palias has no ML-DSA-65 key binding', 409);
  if (pq.pqAddress.toLowerCase() !== body.agentKeyId) return bad('agentKeyId is not the ML-DSA-65 key bound to this agent', 403, { reason: 'agent_key_mismatch' });
  const store = deps.storeForOwner(ownerLabel);
  const mandateHash = await mandateHashHex(body);
  const auth = await authorizeMandateOwner(b.body.login, ownerLabel, mandateLoginNonce('create', mandateHash), req.url, store, deps);
  if (!auth.ok) return auth.res;
  const rec: SpendMandateRecord = {
    mandateId: newMandateId(), ownerLabel, agentLabel, body,
    mandateHash, credentialId: 'login:' + auth.address,
    status: 'active', createdAt: now.toISOString(), revokedAt: null, spentTotal: '0',
  };
  const created = await store.create(rec, now.toISOString());
  if (!created.ok) return bad(created.error === 'nonce_used' ? 'this nonce was already used' : 'this agent already has an active mandate', 409);
  await deps.index.bind(agentLabel, ownerLabel, rec.mandateId);
  return json({ ok: true, ...mandateView(rec, [], now.getTime()) }, 201);
}

export async function handleMandateListOwner(req: Request, rawOwner: string, deps: SpendMandateDeps): Promise<Response> {
  if (!deps.storeForOwner) return bad('storage unavailable', 503);
  const owner = sanitizeAgentCardPaliasLabel(rawOwner);
  if (!owner) return bad('invalid owner palias');
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const store = deps.storeForOwner(owner);
  const list = await store.listByOwner(owner);
  const mandates = [];
  const { grantLinkView } = await import('./suipay-grant-link.js');
  for (const rec of list) mandates.push({
    ...mandateView(rec, await store.ticks(rec.mandateId, nowMs - DAY_MS), nowMs),
    suipayGrant: await grantLinkView(deps, rec).catch(() => null),
    revokeLoginNonce: mandateLoginNonce('revoke', await revokeBindingHex(rec)),
  });
  const passkey = await store.getPasskey(owner);
  return json({
    ok: true, ownerPalias: asPalias(owner), mandates,
    rpId: relyingParty(req.url).rpId,
    knownPasskey: !!passkey,
  }, 200);
}

export async function handleMandateGetAgent(req: Request, rawAgent: string, deps: SpendMandateDeps): Promise<Response> {
  if (!deps.storeForOwner || !deps.index) return bad('storage unavailable', 503);
  const agent = sanitizeAgentCardPaliasLabel(rawAgent);
  if (!agent) return bad('invalid agent palias');
  const loaded = await loadActive(deps, agent);
  if (!loaded) return json({ ok: true, agentPalias: asPalias(agent), mandate: null }, 200);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const { grantLinkView } = await import('./suipay-grant-link.js');
  const suipayGrant = await grantLinkView({ ...deps, storeForOwner: () => loaded.store }, loaded.rec).catch(() => null);
  return json({ ok: true, agentPalias: asPalias(agent), ...mandateView(loaded.rec, await loaded.store.ticks(loaded.rec.mandateId, nowMs - DAY_MS), nowMs), suipayGrant }, 200);
}

export async function handleMandateCheck(req: Request, deps: SpendMandateDeps): Promise<Response> {
  if (!deps.storeForOwner || !deps.index) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const agent = sanitizeAgentCardPaliasLabel(b.body.agentPalias);
  if (!agent) return bad('invalid agent palias');
  const amount = parseAmount(b.body.amount);
  if (!amount) return bad('amount must be a positive integer in base units');
  if (b.body.asset !== 'USDC' && b.body.asset !== 'SUI') return bad('asset must be USDC or SUI');
  const category = parseCategory(b.body.category);
  if (!category) return bad('category must be ai, search, license, call, or inbox');
  const payee = parsePayee(b.body.payee);
  if (!payee) return bad('payee is invalid');
  const key = typeof b.body.agentKeyId === 'string' ? b.body.agentKeyId.toLowerCase() : null;
  const checked = await checkAgentMandate(deps, {
    agentLabel: agent, agentKeyId: key, asset: b.body.asset, amount, payee, category,
    nowMs: (deps.now?.() ?? new Date()).getTime(),
  });
  if (!checked.ok) return json({ ok: false, allowed: false, error: checked.error, reason: checked.reason, mandateId: checked.mandateId ?? null }, 403);
  return json({
    ok: true, allowed: true, mandateId: checked.mandate.mandateId,
    remainingDaily: checked.remainingDaily, remainingTotal: checked.remainingTotal, spentToday: checked.spentToday,
  }, 200);
}

export async function handleMandateRevoke(req: Request, rawId: string, deps: SpendMandateDeps): Promise<Response> {
  if (!deps.storeForOwner || !deps.index) return bad('storage unavailable', 503);
  if (!MANDATE_ID_RE.test(rawId)) return bad('invalid mandate id');
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const owner = sanitizeAgentCardPaliasLabel(b.body.ownerPalias);
  if (!owner) return bad('invalid owner palias');
  const store = deps.storeForOwner(owner);
  const rec = await store.get(rawId);
  if (!rec || rec.ownerLabel !== owner) return bad('mandate not found', 404);
  if (rec.status !== 'active') return bad('mandate is already revoked', 409);
  const auth = await authorizeMandateOwner(b.body.login, owner, mandateLoginNonce('revoke', await revokeBindingHex(rec)), req.url, store, deps);
  if (!auth.ok) return auth.res;
  const now = (deps.now?.() ?? new Date()).toISOString();
  const revoked = await store.revoke(rawId, owner, now);
  if (!revoked) return bad('mandate not found', 404);
  await deps.index.unbind(rec.agentLabel, rec.mandateId);
  return json({ ok: true, mandateId: rec.mandateId, status: 'revoked', revokedAt: now }, 200);
}

export async function revokeChallengeFor(rec: SpendMandateRecord): Promise<string> {
  return toB64url(await sha256Hex(agentCardCanonicalJson({
    version: SPEND_MANDATE_VERSION, action: 'revoke', mandateId: rec.mandateId, ownerPalias: rec.body.ownerPalias, mandateHash: rec.mandateHash,
  })));
}

export function mandateOptions(): Response {
  return new Response(null, { status: 204, headers: {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
  } });
}
