/**
 * Passki ENS Subname Registry (`*.passki.eth`, `*.waap.eth`, `*.whelm.eth`)
 *
 * SQLite-backed Durable Object store (hosted inside `PasskiX402Hub`) for:
 *   - Free `.passki.eth` subname claims via X OAuth 2.0 PKCE or Passki signature
 *     (classical Sui wallets + Sui Protocol 145 PQ ML-DSA-65 `0x07` supported)
 *   - One free subname per immutable X `user.id` (prevents handle-rename farming
 *     and lets users cleanly migrate when they rename their X handle)
 *   - Bulk multi-chain address records (`eth`, `btc`, `sol`, `sui`, `base`) and
 *     official ENS text records (`com.twitter`, `com.github`, `avatar`, `url`,
 *     `description`, `email`) served via EIP-3668 CCIP-Read at zero L1 gas.
 */

import { ROLE_RESERVED_LABELS, isBrandReserved } from '../reserved-names.js';

export interface SqlStorageCursorLike {
  toArray(): Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlStorageCursorLike;
}

export interface EnsSubnameChains {
  eth?: string;
  btc?: string;
  sol?: string;
  sui?: string;
  base?: string;
}

export interface EnsSubnameTexts {
  'com.twitter'?: string;
  'com.github'?: string;
  'com.discord'?: string;
  avatar?: string;
  description?: string;
  url?: string;
  email?: string;
  /** `ml-dsa-65:<0x07 Sui address>` — set ONLY via setPqKey (owner + PQ proof), never via sanitizeTexts. */
  'passki.pq'?: string;
}

export interface EnsSubnameRecord {
  parent: string;
  label: string;
  fullName: string;
  ownerSui: string;
  xUserId: string | null;
  xHandle: string | null;
  verifiedProvider: 'x' | 'github' | 'passki';
  chains: EnsSubnameChains;
  texts: EnsSubnameTexts;
  createdAt: number;
  updatedAt: number;
}

export interface OAuthPkceStateRecord {
  state: string;
  codeVerifier: string;
  suiAddress: string;
  parent: string;
  returnTo: string;
  createdAt: number;
  expiresAt: number;
}

export const DEFAULT_ENS_SUBNAME_PARENT = 'passki.eth';

export const ALLOWED_SUBNAME_PARENTS = new Set<string>([
  'passki.eth',
  'waap.eth',
  'whelm.eth',
]);

const RESERVED_LABELS = new Set<string>([
  'www',
  'api',
  'app',
  'mail',
  'smtp',
  'imap',
  'ns1',
  'ns2',
  'dns',
  'admin',
  'root',
  'support',
  'security',
  'passki',
  'ultron',
  'x402',
  'mcp',
  'ens',
  'rpc',
  ...ROLE_RESERVED_LABELS,
]);

/** New free Passki-signature claims allowed per wallet / per client per day (re-claims are free). */
export const CLAIMS_PER_OWNER_PER_DAY = 3;
export const CLAIMS_PER_CLIENT_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Normalize an X handle (e.g. `@brando_sui`) or requested label into a valid
 * ENS / DNS subname label (`[a-z0-9-]`, 3–63 chars, no leading/trailing `-`).
 */
export function normalizeEnsSubnameLabel(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^@+/, '')
    .replace(/\.(passki|waap|whelm)\.eth$/i, '')
    .replace(/\.eth$/i, '')
    .toLowerCase()
    .replace(/_/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleaned.length < 3 || cleaned.length > 63) {
    throw new Error('Label must be 3–63 characters (letters, digits, hyphens; underscores become hyphens)');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(cleaned)) {
    throw new Error('Invalid ENS label format');
  }
  if (RESERVED_LABELS.has(cleaned)) {
    throw new Error(`"${cleaned}" is reserved`);
  }
  return cleaned;
}

export function normalizeParent(parent?: string): string {
  const p = (parent || DEFAULT_ENS_SUBNAME_PARENT).trim().toLowerCase();
  if (!ALLOWED_SUBNAME_PARENTS.has(p)) {
    throw new Error(`Unsupported ENS parent "${p}"`);
  }
  return p;
}

export function sanitizeChains(input?: Partial<EnsSubnameChains>): EnsSubnameChains {
  const out: EnsSubnameChains = {};
  if (!input) return out;
  const setIf = (key: keyof EnsSubnameChains, val: unknown, re: RegExp) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    if (!re.test(trimmed)) {
      throw new Error(`Invalid ${key.toUpperCase()} address format`);
    }
    out[key] = key === 'eth' || key === 'base' || key === 'sui' ? trimmed.toLowerCase() : trimmed;
  };
  setIf('eth', input.eth, /^0x[0-9a-fA-F]{40}$/);
  setIf('base', input.base, /^0x[0-9a-fA-F]{40}$/);
  setIf('sui', input.sui, /^0x[0-9a-fA-F]{64}$/);
  setIf('sol', input.sol, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  setIf('btc', input.btc, /^(bc1[a-zA-HJ-NP-Z0-9]{25,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/);
  return out;
}

export function sanitizeTexts(input?: Partial<EnsSubnameTexts>): EnsSubnameTexts {
  const out: EnsSubnameTexts = {};
  if (!input) return out;
  const allowedKeys: Array<keyof EnsSubnameTexts> = [
    'com.twitter',
    'com.github',
    'com.discord',
    'avatar',
    'description',
    'url',
    'email',
  ];
  for (const key of allowedKeys) {
    const raw = input[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().slice(0, 280);
    if (!trimmed) continue;
    if ((key === 'url' || key === 'avatar') && !/^https?:\/\/|^ipfs:\/\/|^eip155:/i.test(trimmed)) {
      throw new Error(`${key} must start with https://, ipfs://, or eip155:`);
    }
    out[key] = trimmed;
  }
  return out;
}

/**
 * Message signed by BOTH the name owner's wallet and the ML-DSA-65 key being bound
 * (proof of possession). `pqAddress: null` = unbind (owner signature only).
 */
export function buildPqBindMessage(params: {
  fullName: string;
  ownerSui: string;
  pqAddress: string | null;
  timestamp: number;
}): string {
  return [
    'Passki Post-Quantum Key Binding',
    `Name: ${params.fullName.toLowerCase()}`,
    `Owner: ${params.ownerSui.toLowerCase()}`,
    `PQ: ${params.pqAddress ? `ml-dsa-65:${params.pqAddress.toLowerCase()}` : 'none'}`,
    `Timestamp: ${params.timestamp}`,
  ].join('\n');
}

/** Canonical human-readable message signed by Passki / Sui wallet to claim or update a `.passki.eth` subname. */
export function buildEnsClaimMessage(params: {
  action: 'claim' | 'update';
  fullName: string;
  ownerSui: string;
  timestamp: number;
  chains?: EnsSubnameChains;
  texts?: EnsSubnameTexts;
}): string {
  const lines = [
    `Passki ENS ${params.action === 'claim' ? 'Claim' : 'Record Update'}`,
    `Name: ${params.fullName.toLowerCase()}`,
    `Owner: ${params.ownerSui.toLowerCase()}`,
    `Timestamp: ${params.timestamp}`,
  ];
  const chains = params.chains ?? {};
  const chainEntries = Object.entries(chains)
    .filter(([, v]) => Boolean(v))
    .sort(([a], [b]) => a.localeCompare(b));
  if (chainEntries.length > 0) {
    lines.push(`Chains: ${chainEntries.map(([k, v]) => `${k}=${v}`).join(',')}`);
  }
  const texts = params.texts ?? {};
  const textEntries = Object.entries(texts)
    .filter(([, v]) => Boolean(v))
    .sort(([a], [b]) => a.localeCompare(b));
  if (textEntries.length > 0) {
    lines.push(`Texts: ${textEntries.map(([k, v]) => `${k}=${v}`).join(',')}`);
  }
  return lines.join('\n');
}

function rowToRecord(row: Record<string, unknown>): EnsSubnameRecord {
  const parent = String(row.parent || DEFAULT_ENS_SUBNAME_PARENT);
  const label = String(row.label || '');
  let chains: EnsSubnameChains = {};
  let texts: EnsSubnameTexts = {};
  try {
    chains = JSON.parse(String(row.chains_json || '{}')) as EnsSubnameChains;
  } catch {}
  try {
    texts = JSON.parse(String(row.texts_json || '{}')) as EnsSubnameTexts;
  } catch {}
  return {
    parent,
    label,
    fullName: `${label}.${parent}`,
    ownerSui: String(row.owner_sui || '').toLowerCase(),
    xUserId: row.x_user_id ? String(row.x_user_id) : null,
    xHandle: row.x_handle ? String(row.x_handle) : null,
    verifiedProvider: (String(row.verified_provider || 'passki') as EnsSubnameRecord['verifiedProvider']),
    chains,
    texts,
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

export class PasskiEnsSubnameStore {
  private readonly sql: SqlStorageLike;
  private initialized = false;

  constructor(sql: SqlStorageLike) {
    this.sql = sql;
  }

  ensureSchema(): void {
    if (this.initialized) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ens_subnames (
        parent TEXT NOT NULL,
        label TEXT NOT NULL,
        owner_sui TEXT NOT NULL,
        x_user_id TEXT,
        x_handle TEXT,
        verified_provider TEXT NOT NULL DEFAULT 'passki',
        chains_json TEXT NOT NULL DEFAULT '{}',
        texts_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (parent, label)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_ens_subnames_owner
      ON ens_subnames (owner_sui)
    `);
    // One row per NEW free Passki claim, for the daily limits. client_key is a
    // hash of the caller's network address, never the address itself.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ens_claim_log (
        owner_sui TEXT NOT NULL,
        client_key TEXT,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ens_claim_log_owner ON ens_claim_log (owner_sui, created_at)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ens_claim_log_client ON ens_claim_log (client_key, created_at)`);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_ens_subnames_x_user
      ON ens_subnames (parent, x_user_id)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ens_oauth_pkce (
        state TEXT PRIMARY KEY,
        code_verifier TEXT NOT NULL,
        sui_address TEXT NOT NULL,
        parent TEXT NOT NULL,
        return_to TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);
    this.initialized = true;
  }

  lookup(parent: string, label: string): EnsSubnameRecord | null {
    this.ensureSchema();
    const p = normalizeParent(parent);
    const l = label.trim().toLowerCase();
    const rows = this.sql
      .exec(`SELECT * FROM ens_subnames WHERE parent = ? AND label = ? LIMIT 1`, p, l)
      .toArray();
    return rows.length > 0 ? rowToRecord(rows[0]) : null;
  }

  listByOwner(ownerSui: string): EnsSubnameRecord[] {
    this.ensureSchema();
    const addr = ownerSui.trim().toLowerCase();
    if (!addr) return [];
    const rows = this.sql
      .exec(`SELECT * FROM ens_subnames WHERE owner_sui = ? ORDER BY updated_at DESC`, addr)
      .toArray();
    return rows.map(rowToRecord);
  }

  findByXUserId(parent: string, xUserId: string): EnsSubnameRecord | null {
    this.ensureSchema();
    const p = normalizeParent(parent);
    const rows = this.sql
      .exec(`SELECT * FROM ens_subnames WHERE parent = ? AND x_user_id = ? LIMIT 1`, p, xUserId)
      .toArray();
    return rows.length > 0 ? rowToRecord(rows[0]) : null;
  }

  /**
   * Claim or re-bind a free subname via verified X OAuth 2.0 identity.
   * Enforces 1 free subname per immutable `xUserId` under `parent`:
   *   - If the same X user already claimed a different handle (renamed on X),
   *     migrates their subname cleanly to the new handle.
   *   - If another X user already holds that label, rejects with a clear error.
   */
  claimViaX(params: {
    parent?: string;
    xUserId: string;
    xHandle: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
    now?: number;
  }): EnsSubnameRecord {
    this.ensureSchema();
    const parent = normalizeParent(params.parent);
    const label = normalizeEnsSubnameLabel(params.xHandle);
    const ownerSui = params.ownerSui.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) {
      throw new Error('Valid 64-hex Sui address required to claim');
    }
    const cleanHandle = params.xHandle.trim().replace(/^@+/, '');
    const now = params.now ?? Date.now();

    const existingLabel = this.lookup(parent, label);
    if (
      existingLabel &&
      existingLabel.xUserId &&
      existingLabel.xUserId !== params.xUserId
    ) {
      throw new Error(`${label}.${parent} is already verified by another X account`);
    }
    if (
      existingLabel &&
      !existingLabel.xUserId &&
      existingLabel.ownerSui !== ownerSui
    ) {
      throw new Error(`${label}.${parent} is already claimed by another Passki wallet`);
    }

    // If this X user previously claimed a different handle under this parent, migrate cleanly.
    const priorForX = this.findByXUserId(parent, params.xUserId);
    const prevChains = priorForX?.chains ?? existingLabel?.chains ?? {};
    const prevTexts = priorForX?.texts ?? existingLabel?.texts ?? {};
    if (priorForX && priorForX.label !== label) {
      this.sql.exec(
        `DELETE FROM ens_subnames WHERE parent = ? AND label = ?`,
        parent,
        priorForX.label,
      );
    }

    const mergedChains: EnsSubnameChains = {
      ...prevChains,
      ...sanitizeChains(params.chains),
      sui: ownerSui,
    };
    const mergedTexts: EnsSubnameTexts = {
      ...prevTexts,
      ...sanitizeTexts(params.texts),
      'com.twitter': cleanHandle,
      url: prevTexts.url || `https://${label}.passki.xyz`,
      email: prevTexts.email || `${label}@passki.xyz`,
    };

    const createdAt = priorForX?.createdAt ?? existingLabel?.createdAt ?? now;
    this.sql.exec(
      `INSERT OR REPLACE INTO ens_subnames
        (parent, label, owner_sui, x_user_id, x_handle, verified_provider, chains_json, texts_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'x', ?, ?, ?, ?)`,
      parent,
      label,
      ownerSui,
      params.xUserId,
      cleanHandle,
      JSON.stringify(mergedChains),
      JSON.stringify(mergedTexts),
      createdAt,
      now,
    );

    return this.lookup(parent, label)!;
  }

  /**
   * Claim a free `.passki.eth` subname directly via Passki wallet signature
   * (limited to CLAIMS_PER_OWNER_PER_DAY new names per wallet and CLAIMS_PER_CLIENT_PER_DAY
   * per caller network per day; brand labels need the brand's own X sign-in).
   */
  claimViaPasski(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
    /** Hashed caller network address, for the per-client daily limit. */
    clientKey?: string;
    /** Operator-authorized claim (PASSKI_OPERATOR_TOKEN): skips the daily limits, not brand protection. */
    bypassLimits?: boolean;
    now?: number;
  }): EnsSubnameRecord {
    this.ensureSchema();
    const parent = normalizeParent(params.parent);
    const label = normalizeEnsSubnameLabel(params.label);
    if (isBrandReserved(label)) {
      throw new Error(`${label}.${parent} is reserved for that brand. The brand can claim it by signing in with its own X account.`);
    }
    const ownerSui = params.ownerSui.trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) {
      throw new Error('Valid 64-hex Sui address required');
    }
    const now = params.now ?? Date.now();

    const existing = this.lookup(parent, label);
    if (existing && existing.ownerSui !== ownerSui) {
      throw new Error(`${label}.${parent} is already claimed`);
    }
    if (!existing && !params.bypassLimits) {
      const since = now - DAY_MS;
      const byOwner = Number(this.sql.exec(
        `SELECT COUNT(*) AS n FROM ens_claim_log WHERE owner_sui = ? AND created_at > ?`, ownerSui, since,
      ).toArray()[0]?.n ?? 0);
      if (byOwner >= CLAIMS_PER_OWNER_PER_DAY) {
        throw new Error(`Limit reached: ${CLAIMS_PER_OWNER_PER_DAY} new names per wallet per day. Try again tomorrow.`);
      }
      if (params.clientKey) {
        const byClient = Number(this.sql.exec(
          `SELECT COUNT(*) AS n FROM ens_claim_log WHERE client_key = ? AND created_at > ?`, params.clientKey, since,
        ).toArray()[0]?.n ?? 0);
        if (byClient >= CLAIMS_PER_CLIENT_PER_DAY) {
          throw new Error('Limit reached: too many new names from this network today. Try again tomorrow.');
        }
      }
    }

    const mergedChains: EnsSubnameChains = {
      ...(existing?.chains ?? {}),
      ...sanitizeChains(params.chains),
      sui: ownerSui,
    };
    const mergedTexts: EnsSubnameTexts = {
      ...(existing?.texts ?? {}),
      ...sanitizeTexts(params.texts),
      url: existing?.texts.url || sanitizeTexts(params.texts).url || `https://${label}.passki.xyz`,
      email: existing?.texts.email || `${label}@passki.xyz`,
    };

    const createdAt = existing?.createdAt ?? now;
    this.sql.exec(
      `INSERT OR REPLACE INTO ens_subnames
        (parent, label, owner_sui, x_user_id, x_handle, verified_provider, chains_json, texts_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parent,
      label,
      ownerSui,
      existing?.xUserId ?? null,
      existing?.xHandle ?? null,
      existing?.verifiedProvider ?? 'passki',
      JSON.stringify(mergedChains),
      JSON.stringify(mergedTexts),
      createdAt,
      now,
    );

    if (!existing) {
      this.sql.exec(
        `INSERT INTO ens_claim_log (owner_sui, client_key, label, created_at) VALUES (?, ?, ?, ?)`,
        ownerSui, params.bypassLimits ? null : (params.clientKey ?? null), label, now,
      );
    }
    return this.lookup(parent, label)!;
  }

  /**
   * Bind (or with `pqAddress: null`, unbind) the name's post-quantum key.
   * Caller must already have verified the owner signature AND the PQ proof of possession.
   */
  setPqKey(params: { parent?: string; label: string; ownerSui: string; pqAddress: string | null; now?: number }): EnsSubnameRecord {
    this.ensureSchema();
    const parent = normalizeParent(params.parent);
    const label = normalizeEnsSubnameLabel(params.label);
    const ownerSui = params.ownerSui.trim().toLowerCase();
    const existing = this.lookup(parent, label);
    if (!existing) throw new Error(`${label}.${parent} has not been claimed yet`);
    if (existing.ownerSui !== ownerSui) {
      throw new Error(`Only the controlling wallet (${existing.ownerSui.slice(0, 10)}…) can bind a key to ${label}.${parent}`);
    }
    const nextTexts: EnsSubnameTexts = { ...existing.texts };
    if (params.pqAddress) {
      if (!/^0x[0-9a-f]{64}$/.test(params.pqAddress.toLowerCase())) throw new Error('Invalid ML-DSA-65 address');
      nextTexts['passki.pq'] = `ml-dsa-65:${params.pqAddress.toLowerCase()}`;
    } else {
      delete nextTexts['passki.pq'];
    }
    const now = params.now ?? Date.now();
    this.sql.exec(
      `UPDATE ens_subnames SET texts_json = ?, updated_at = ? WHERE parent = ? AND label = ?`,
      JSON.stringify(nextTexts),
      now,
      parent,
      label,
    );
    return { ...existing, texts: nextTexts, updatedAt: now };
  }

  /**
   * Bulk-update multi-chain addresses and ENS text records for an existing subname.
   * Caller must already have verified `ownerSui` via cryptographic signature.
   */
  updateRecords(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
    now?: number;
  }): EnsSubnameRecord {
    this.ensureSchema();
    const parent = normalizeParent(params.parent);
    const label = normalizeEnsSubnameLabel(params.label);
    const ownerSui = params.ownerSui.trim().toLowerCase();
    const existing = this.lookup(parent, label);
    if (!existing) {
      throw new Error(`${label}.${parent} has not been claimed yet`);
    }
    if (existing.ownerSui !== ownerSui) {
      throw new Error(`Only the controlling wallet (${existing.ownerSui.slice(0, 10)}…) can update ${label}.${parent}`);
    }
    const now = params.now ?? Date.now();
    const nextChains: EnsSubnameChains = {
      ...existing.chains,
      ...sanitizeChains(params.chains),
    };
    if (!nextChains.sui) nextChains.sui = ownerSui;

    const nextTexts: EnsSubnameTexts = {
      ...existing.texts,
      ...sanitizeTexts(params.texts),
    };
    // Preserve verified X handle if claimed via X OAuth so nobody spoofs another handle.
    if (existing.xHandle) {
      nextTexts['com.twitter'] = existing.xHandle;
    }

    this.sql.exec(
      `UPDATE ens_subnames
       SET chains_json = ?, texts_json = ?, updated_at = ?
       WHERE parent = ? AND label = ?`,
      JSON.stringify(nextChains),
      JSON.stringify(nextTexts),
      now,
      parent,
      label,
    );
    return this.lookup(parent, label)!;
  }

  // ── OAuth 2.0 PKCE state store ──────────────────────────────────────

  savePkceState(rec: OAuthPkceStateRecord): void {
    this.ensureSchema();
    this.sql.exec(`DELETE FROM ens_oauth_pkce WHERE expires_at < ?`, rec.createdAt);
    this.sql.exec(
      `INSERT OR REPLACE INTO ens_oauth_pkce
        (state, code_verifier, sui_address, parent, return_to, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      rec.state,
      rec.codeVerifier,
      rec.suiAddress.toLowerCase(),
      normalizeParent(rec.parent),
      rec.returnTo,
      rec.createdAt,
      rec.expiresAt,
    );
  }

  consumePkceState(state: string, now = Date.now()): OAuthPkceStateRecord | null {
    this.ensureSchema();
    const rows = this.sql
      .exec(`SELECT * FROM ens_oauth_pkce WHERE state = ? LIMIT 1`, state)
      .toArray();
    if (rows.length === 0) return null;
    this.sql.exec(`DELETE FROM ens_oauth_pkce WHERE state = ?`, state);
    const r = rows[0];
    const expiresAt = Number(r.expires_at || 0);
    if (expiresAt < now) return null;
    return {
      state: String(r.state),
      codeVerifier: String(r.code_verifier),
      suiAddress: String(r.sui_address),
      parent: String(r.parent),
      returnTo: String(r.return_to),
      createdAt: Number(r.created_at || 0),
      expiresAt,
    };
  }
}
