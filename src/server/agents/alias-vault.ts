/**
 * Passki Alias Vault Registry — Multi-Login Key Aliasing & Relinquish Store
 *
 * SQLite-backed Durable Object store (hosted inside `PasskiX402Hub`, `alias-registry` shard)
 * that indexes multi-login aliases (WaaP X/Google/Email, Brave/Samsung/iCloud PQ ML-DSA-65
 * Passkey, external Sui wallets) pointing to ONE canonical Passki multi-chain vault
 * (IKA dWallet ETH/Base/BTC/SOL/SUI addresses + `.passki.eth` / `.sui` identity + optional
 * on-chain `PasskiAliasVault` Sui object ID).
 *
 * Security invariants:
 *   - Every mutation (`link`, `revoke`, `relinquish`) requires a fresh Sui PersonalMessage
 *     signature (supports both PQ ML-DSA-65 `0x07` and classical Ed25519/Secp256k1/Passkey)
 *     from an existing authorized alias.
 *   - Cannot revoke the last remaining alias.
 *   - `relinquish` atomically removes ALL prior aliases, installs `newOwnerAddress` as the
 *     sole controller, bumps `epoch`, and records the optional on-chain sweep tx digest.
 */

export interface SqlCursorLike {
  toArray(): Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursorLike;
}

export interface AliasEntry {
  address: string;
  provider: string;
  label: string;
  addedAt: number;
}

export interface AliasVaultIkaAddresses {
  eth?: string;
  base?: string;
  sol?: string;
  btc?: string;
  sui?: string;
}

export interface AliasVaultRecord {
  vaultId: string;
  primaryAddress: string;
  ensName: string | null;
  onChainVaultId: string | null;
  ikaAddresses: AliasVaultIkaAddresses;
  aliases: AliasEntry[];
  epoch: number;
  lastRelinquishDigest: string | null;
  createdAt: number;
  updatedAt: number;
}

const SUI_ADDR_RE = /^0x[0-9a-f]{64}$/;

export function normalizeSuiAddr(raw: string): string {
  const s = (raw || '').trim().toLowerCase();
  if (!SUI_ADDR_RE.test(s)) throw new Error('Valid 64-hex Sui address required');
  return s;
}

export function sanitizeProvider(raw?: string): string {
  const clean = (raw || 'passki').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
  return (clean || 'passki').slice(0, 32);
}

export function sanitizeLabel(raw?: string): string {
  return (raw || '').trim().replace(/[\r\n\t]/g, ' ').slice(0, 48);
}

export function sanitizeIkaAddresses(input?: Partial<AliasVaultIkaAddresses>): AliasVaultIkaAddresses {
  const out: AliasVaultIkaAddresses = {};
  if (!input) return out;
  if (input.eth && /^0x[0-9a-fA-F]{40}$/.test(input.eth.trim())) {
    out.eth = input.eth.trim().toLowerCase();
    out.base = out.eth;
  }
  if (input.base && /^0x[0-9a-fA-F]{40}$/.test(input.base.trim())) {
    out.base = input.base.trim().toLowerCase();
  }
  if (input.sol && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input.sol.trim())) {
    out.sol = input.sol.trim();
  }
  if (input.btc && /^(bc1[a-z0-9]{25,62}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(input.btc.trim())) {
    out.btc = input.btc.trim();
  }
  if (input.sui && /^0x[0-9a-fA-F]{64}$/.test(input.sui.trim())) {
    out.sui = input.sui.trim().toLowerCase();
  }
  return out;
}

export function buildAliasActionMessage(params: {
  action: 'link' | 'revoke' | 'relinquish';
  actorAddress: string;
  targetAddress: string;
  timestamp: number;
  provider?: string;
  sweepDigest?: string;
}): string {
  const lines = [
    `Passki Alias Vault ${params.action}`,
    `Actor: ${params.actorAddress.toLowerCase()}`,
    `Target: ${params.targetAddress.toLowerCase()}`,
    `Timestamp: ${params.timestamp}`,
  ];
  if (params.provider) lines.push(`Provider: ${sanitizeProvider(params.provider)}`);
  if (params.sweepDigest) lines.push(`SweepDigest: ${params.sweepDigest.trim()}`);
  return lines.join('\n');
}

export class PasskiAliasVaultStore {
  private readonly sql: SqlStorageLike;

  constructor(sql: SqlStorageLike) {
    this.sql = sql;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passki_alias_vaults (
        vault_id TEXT PRIMARY KEY,
        primary_address TEXT NOT NULL,
        ens_name TEXT,
        on_chain_vault_id TEXT,
        ika_json TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 1,
        last_relinquish_digest TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passki_alias_members (
        address TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        label TEXT NOT NULL,
        added_at INTEGER NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_passki_alias_members_vault
        ON passki_alias_members (vault_id)
    `);
  }

  private loadVaultById(vaultId: string): AliasVaultRecord | null {
    const vRows = this.sql
      .exec(`SELECT * FROM passki_alias_vaults WHERE vault_id = ?`, vaultId)
      .toArray();
    if (!vRows.length) return null;
    const v = vRows[0];
    const mRows = this.sql
      .exec(
        `SELECT address, provider, label, added_at FROM passki_alias_members WHERE vault_id = ? ORDER BY added_at ASC`,
        vaultId,
      )
      .toArray();
    let ika: AliasVaultIkaAddresses = {};
    try {
      ika = JSON.parse(String(v.ika_json || '{}')) as AliasVaultIkaAddresses;
    } catch {}
    return {
      vaultId: String(v.vault_id),
      primaryAddress: String(v.primary_address),
      ensName: v.ens_name ? String(v.ens_name) : null,
      onChainVaultId: v.on_chain_vault_id ? String(v.on_chain_vault_id) : null,
      ikaAddresses: ika,
      aliases: mRows.map((m) => ({
        address: String(m.address),
        provider: String(m.provider),
        label: String(m.label),
        addedAt: Number(m.added_at),
      })),
      epoch: Number(v.epoch || 1),
      lastRelinquishDigest: v.last_relinquish_digest ? String(v.last_relinquish_digest) : null,
      createdAt: Number(v.created_at),
      updatedAt: Number(v.updated_at),
    };
  }

  resolveByAddress(rawAddress: string): AliasVaultRecord | null {
    const addr = normalizeSuiAddr(rawAddress);
    const mRows = this.sql
      .exec(`SELECT vault_id FROM passki_alias_members WHERE address = ?`, addr)
      .toArray();
    if (!mRows.length) return null;
    return this.loadVaultById(String(mRows[0].vault_id));
  }

  private ensureVaultForActor(params: {
    actorAddress: string;
    actorProvider?: string;
    actorLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
    now: number;
  }): AliasVaultRecord {
    const actor = normalizeSuiAddr(params.actorAddress);
    const existing = this.resolveByAddress(actor);
    const ikaClean = sanitizeIkaAddresses(params.ikaAddresses);

    if (existing) {
      const mergedIka: AliasVaultIkaAddresses = { ...existing.ikaAddresses, ...ikaClean };
      const nextEns = params.ensName !== undefined ? params.ensName : existing.ensName;
      const nextOnChain = params.onChainVaultId !== undefined ? params.onChainVaultId : existing.onChainVaultId;
      this.sql.exec(
        `UPDATE passki_alias_vaults
         SET ens_name = ?, on_chain_vault_id = ?, ika_json = ?, updated_at = ?
         WHERE vault_id = ?`,
        nextEns,
        nextOnChain,
        JSON.stringify(mergedIka),
        params.now,
        existing.vaultId,
      );
      return this.loadVaultById(existing.vaultId)!;
    }

    const vaultId = `vault_${actor.slice(2, 18)}`;
    const ika: AliasVaultIkaAddresses = { sui: actor, ...ikaClean };
    this.sql.exec(
      `INSERT INTO passki_alias_vaults
        (vault_id, primary_address, ens_name, on_chain_vault_id, ika_json, epoch, last_relinquish_digest, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      vaultId,
      actor,
      params.ensName ?? null,
      params.onChainVaultId ?? null,
      JSON.stringify(ika),
      params.now,
      params.now,
    );
    this.sql.exec(
      `INSERT INTO passki_alias_members (address, vault_id, provider, label, added_at)
       VALUES (?, ?, ?, ?, ?)`,
      actor,
      vaultId,
      sanitizeProvider(params.actorProvider),
      sanitizeLabel(params.actorLabel) || 'Primary',
      params.now,
    );
    return this.loadVaultById(vaultId)!;
  }

  linkAlias(params: {
    actorAddress: string;
    newAliasAddress: string;
    provider?: string;
    label?: string;
    actorProvider?: string;
    actorLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
    now?: number;
  }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const actor = normalizeSuiAddr(params.actorAddress);
    const target = normalizeSuiAddr(params.newAliasAddress);
    if (actor === target) throw new Error('New alias must be a different Sui address');

    const targetExisting = this.resolveByAddress(target);
    const vault = this.ensureVaultForActor({
      actorAddress: actor,
      actorProvider: params.actorProvider,
      actorLabel: params.actorLabel,
      ensName: params.ensName,
      onChainVaultId: params.onChainVaultId,
      ikaAddresses: params.ikaAddresses,
      now,
    });

    if (targetExisting && targetExisting.vaultId !== vault.vaultId) {
      throw new Error('Target address is already bound to another Passki alias vault');
    }

    if (targetExisting && targetExisting.vaultId === vault.vaultId) {
      this.sql.exec(
        `UPDATE passki_alias_members SET provider = ?, label = ? WHERE address = ?`,
        sanitizeProvider(params.provider),
        sanitizeLabel(params.label) || 'Linked Alias',
        target,
      );
    } else {
      this.sql.exec(
        `INSERT INTO passki_alias_members (address, vault_id, provider, label, added_at)
         VALUES (?, ?, ?, ?, ?)`,
        target,
        vault.vaultId,
        sanitizeProvider(params.provider),
        sanitizeLabel(params.label) || 'Linked Alias',
        now,
      );
    }
    this.sql.exec(
      `UPDATE passki_alias_vaults SET updated_at = ? WHERE vault_id = ?`,
      now,
      vault.vaultId,
    );
    return this.loadVaultById(vault.vaultId)!;
  }

  revokeAlias(params: {
    actorAddress: string;
    targetAddress: string;
    now?: number;
  }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const actor = normalizeSuiAddr(params.actorAddress);
    const target = normalizeSuiAddr(params.targetAddress);
    const vault = this.resolveByAddress(actor);
    if (!vault) throw new Error('No alias vault found for this address');
    if (!vault.aliases.some((a) => a.address === target)) {
      throw new Error('Target address is not an alias of this vault');
    }
    if (vault.aliases.length <= 1) {
      throw new Error('Cannot revoke the last remaining alias — use relinquish instead');
    }

    this.sql.exec(`DELETE FROM passki_alias_members WHERE address = ? AND vault_id = ?`, target, vault.vaultId);
    const remaining = vault.aliases.filter((a) => a.address !== target);
    const nextPrimary = vault.primaryAddress === target ? remaining[0].address : vault.primaryAddress;
    this.sql.exec(
      `UPDATE passki_alias_vaults SET primary_address = ?, epoch = epoch + 1, updated_at = ? WHERE vault_id = ?`,
      nextPrimary,
      now,
      vault.vaultId,
    );
    return this.loadVaultById(vault.vaultId)!;
  }

  relinquishVault(params: {
    actorAddress: string;
    newOwnerAddress: string;
    newOwnerProvider?: string;
    newOwnerLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
    sweepDigest?: string | null;
    now?: number;
  }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const actor = normalizeSuiAddr(params.actorAddress);
    const newOwner = normalizeSuiAddr(params.newOwnerAddress);
    if (actor === newOwner) throw new Error('New owner address must differ from current address');

    const newOwnerVault = this.resolveByAddress(newOwner);
    const vault = this.ensureVaultForActor({
      actorAddress: actor,
      ensName: params.ensName,
      onChainVaultId: params.onChainVaultId,
      ikaAddresses: params.ikaAddresses,
      now,
    });
    if (newOwnerVault && newOwnerVault.vaultId !== vault.vaultId) {
      throw new Error('New owner address already belongs to a different alias vault');
    }

    // Atomically drop ALL prior aliases and install newOwner as sole controller
    this.sql.exec(`DELETE FROM passki_alias_members WHERE vault_id = ?`, vault.vaultId);
    this.sql.exec(
      `INSERT INTO passki_alias_members (address, vault_id, provider, label, added_at)
       VALUES (?, ?, ?, ?, ?)`,
      newOwner,
      vault.vaultId,
      sanitizeProvider(params.newOwnerProvider),
      sanitizeLabel(params.newOwnerLabel) || 'Owner (Relinquished)',
      now,
    );
    const mergedIka: AliasVaultIkaAddresses = {
      ...vault.ikaAddresses,
      ...sanitizeIkaAddresses(params.ikaAddresses),
    };
    this.sql.exec(
      `UPDATE passki_alias_vaults
       SET primary_address = ?, ika_json = ?, epoch = epoch + 1,
           last_relinquish_digest = ?, updated_at = ?
       WHERE vault_id = ?`,
      newOwner,
      JSON.stringify(mergedIka),
      params.sweepDigest ? params.sweepDigest.trim().slice(0, 128) : vault.lastRelinquishDigest,
      now,
      vault.vaultId,
    );
    return this.loadVaultById(vault.vaultId)!;
  }
}
