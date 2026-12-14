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
 *
 * Ika user-share handoff (multi-login dWallet access):
 *   - Linking a login records a `pending-key` share handoff per curve (`pendingShareFor`).
 *   - The new login, on its first sign-in, publishes the PUBLIC half of its Ika encryption key
 *     (`key-published`). No seed, decryption key or share ever reaches this registry.
 *   - A login that already holds the share re-encrypts it on-chain with Ika's
 *     `request_re_encrypt_user_share_for` and records the new share id (`re-encrypted`).
 *   - The new login accepts it with `accept_encrypted_user_share` (`accepted`).
 *   - Revoking a login deletes its handoffs, so it is never offered (or recorded) for a future
 *     re-encryption. A share already re-encrypted to it cannot be clawed back; see
 *     docs/multi-login-dwallet.md.
 */
import type { EncryptionKeyBundle, IkaCurveName } from '../../ika-share-bundle.js';

export type ShareHandoffStatus = 'pending-key' | 'key-published' | 're-encrypted' | 'accepted';

export interface ShareHandoff {
  aliasAddress: string;
  curve: IkaCurveName;
  status: ShareHandoffStatus;
  /** Public encryption key the alias published (null while pending-key). */
  encryptionKey: EncryptionKeyBundle | null;
  dwalletId: string | null;
  /** EncryptedUserSecretKeyShare id created for this alias by the re-encryption. */
  shareId: string | null;
  /** Encryption-key address of the login that re-encrypted (pinned so the receiver never trusts the network for it). */
  sourceEncryptionKeyAddress: string | null;
  sourceShareId: string | null;
  digest: string | null;
  updatedAt: number;
}

export const SHARE_HANDOFF_CURVES: IkaCurveName[] = ['secp256k1', 'ed25519'];
const OBJ_ID_RE = /^0x[0-9a-f]{64}$/;
function normalizeObjId(raw: unknown, what: string): string {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!OBJ_ID_RE.test(s)) throw new Error(`Valid 64-hex ${what} required`);
  return s;
}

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
  /** Ika user-share handoffs for linked logins (absent on records from older builds). */
  shareHandoffs?: ShareHandoff[];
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

export type AliasAction = 'link' | 'revoke' | 'relinquish' | 'share-key' | 'share-reencrypt' | 'share-accept';

export function buildAliasActionMessage(params: {
  action: AliasAction;
  actorAddress: string;
  targetAddress: string;
  timestamp: number;
  provider?: string;
  sweepDigest?: string;
  curve?: string;
  dwalletId?: string;
  shareId?: string;
}): string {
  const lines = [
    `Passki Alias ${params.action}`,
    `Actor: ${params.actorAddress.toLowerCase()}`,
    `Target: ${params.targetAddress.toLowerCase()}`,
    `Timestamp: ${params.timestamp}`,
  ];
  if (params.provider) lines.push(`Provider: ${sanitizeProvider(params.provider)}`);
  if (params.sweepDigest) lines.push(`SweepDigest: ${params.sweepDigest.trim()}`);
  if (params.curve) lines.push(`Curve: ${params.curve.trim().toLowerCase()}`);
  if (params.dwalletId) lines.push(`DWallet: ${params.dwalletId.trim().toLowerCase()}`);
  if (params.shareId) lines.push(`Share: ${params.shareId.trim().toLowerCase()}`);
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
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passki_alias_share_handoffs (
        alias_address TEXT NOT NULL,
        curve TEXT NOT NULL,
        vault_id TEXT NOT NULL,
        status TEXT NOT NULL,
        enc_key_json TEXT,
        dwallet_id TEXT,
        share_id TEXT,
        source_enc_key_address TEXT,
        source_share_id TEXT,
        digest TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (alias_address, curve)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_passki_alias_share_handoffs_vault
        ON passki_alias_share_handoffs (vault_id)
    `);
  }

  private loadHandoffs(vaultId: string): ShareHandoff[] {
    return this.sql
      .exec(`SELECT * FROM passki_alias_share_handoffs WHERE vault_id = ? ORDER BY alias_address ASC, curve ASC`, vaultId)
      .toArray()
      .map((r) => {
        let encryptionKey: EncryptionKeyBundle | null = null;
        try { encryptionKey = r.enc_key_json ? (JSON.parse(String(r.enc_key_json)) as EncryptionKeyBundle) : null; } catch {}
        return {
          aliasAddress: String(r.alias_address),
          curve: String(r.curve) as IkaCurveName,
          status: String(r.status) as ShareHandoffStatus,
          encryptionKey,
          dwalletId: r.dwallet_id ? String(r.dwallet_id) : null,
          shareId: r.share_id ? String(r.share_id) : null,
          sourceEncryptionKeyAddress: r.source_enc_key_address ? String(r.source_enc_key_address) : null,
          sourceShareId: r.source_share_id ? String(r.source_share_id) : null,
          digest: r.digest ? String(r.digest) : null,
          updatedAt: Number(r.updated_at),
        };
      });
  }

  private getHandoff(aliasAddress: string, curve: IkaCurveName): ShareHandoff | null {
    const vault = this.resolveByAddress(aliasAddress);
    if (!vault) return null;
    return (vault.shareHandoffs ?? []).find((h) => h.aliasAddress === aliasAddress && h.curve === curve) ?? null;
  }

  /** Mark `pendingShareFor` a newly linked alias: one `pending-key` handoff per curve. Idempotent. */
  private markPendingShare(vaultId: string, aliasAddress: string, now: number): void {
    for (const curve of SHARE_HANDOFF_CURVES) {
      this.sql.exec(
        `INSERT OR IGNORE INTO passki_alias_share_handoffs (alias_address, curve, vault_id, status, updated_at)
         VALUES (?, ?, ?, 'pending-key', ?)`,
        aliasAddress,
        curve,
        vaultId,
        now,
      );
    }
  }

  /**
   * A linked alias publishes the public half of its Ika encryption key (after it derived its own
   * seed on first sign-in). The caller (route) has verified the bundle signature and that the
   * request is signed by `aliasAddress` itself. Changing the key resets the handoff, so a share
   * re-encrypted to an old key is never mistaken for one this key can open.
   */
  publishShareKey(params: { aliasAddress: string; bundle: EncryptionKeyBundle; now?: number }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const alias = normalizeSuiAddr(params.aliasAddress);
    const vault = this.resolveByAddress(alias);
    if (!vault) throw new Error('This login is not linked to a Passki Alias');
    const curve = params.bundle.curve;
    const existing = (vault.shareHandoffs ?? []).find((h) => h.aliasAddress === alias && h.curve === curve);
    const sameKey = existing?.encryptionKey?.encryptionKeyAddress === params.bundle.encryptionKeyAddress;
    if (existing && sameKey && (existing.status === 're-encrypted' || existing.status === 'accepted')) {
      return vault; // already handed off to this exact key
    }
    this.sql.exec(
      `INSERT INTO passki_alias_share_handoffs (alias_address, curve, vault_id, status, enc_key_json, updated_at)
       VALUES (?, ?, ?, 'key-published', ?, ?)
       ON CONFLICT(alias_address, curve) DO UPDATE SET
         vault_id = excluded.vault_id, status = 'key-published', enc_key_json = excluded.enc_key_json,
         dwallet_id = NULL, share_id = NULL, source_enc_key_address = NULL, source_share_id = NULL,
         digest = NULL, updated_at = excluded.updated_at`,
      alias,
      curve,
      vault.vaultId,
      JSON.stringify(params.bundle),
      now,
    );
    return this.loadVaultById(vault.vaultId)!;
  }

  /**
   * True only while `aliasAddress` is still a member of `actorAddress`'s vault and has published a
   * key that nobody has re-encrypted to yet. Revoked aliases have no handoff row, so this is false.
   */
  canReEncryptTo(actorAddress: string, aliasAddress: string, curve: IkaCurveName): ShareHandoff | null {
    const actor = normalizeSuiAddr(actorAddress);
    const alias = normalizeSuiAddr(aliasAddress);
    if (actor === alias) return null;
    const vault = this.resolveByAddress(actor);
    if (!vault || !vault.aliases.some((a) => a.address === alias)) return null;
    const h = (vault.shareHandoffs ?? []).find((x) => x.aliasAddress === alias && x.curve === curve);
    return h && (h.status === 'key-published' || h.status === 're-encrypted') && h.encryptionKey ? h : null;
  }

  /** The actor (a login that holds the share) re-encrypted it to `aliasAddress` on-chain. */
  recordShareReEncryption(params: {
    actorAddress: string;
    aliasAddress: string;
    curve: IkaCurveName;
    dwalletId: string;
    shareId: string;
    sourceShareId: string;
    sourceEncryptionKeyAddress: string;
    encryptionKeyAddress: string;
    digest?: string | null;
    now?: number;
  }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const h = this.canReEncryptTo(params.actorAddress, params.aliasAddress, params.curve);
    if (!h) throw new Error('That login is revoked, not linked, or has not published its Ika encryption key yet');
    if (h.encryptionKey!.encryptionKeyAddress !== normalizeSuiAddr(params.encryptionKeyAddress)) {
      throw new Error('Re-encrypted to a different key than the one this login published');
    }
    const vault = this.resolveByAddress(params.aliasAddress)!;
    this.sql.exec(
      `UPDATE passki_alias_share_handoffs
       SET status = 're-encrypted', dwallet_id = ?, share_id = ?, source_share_id = ?, source_enc_key_address = ?,
           digest = ?, updated_at = ?
       WHERE alias_address = ? AND curve = ?`,
      normalizeObjId(params.dwalletId, 'dWallet id'),
      normalizeObjId(params.shareId, 'share id'),
      normalizeObjId(params.sourceShareId, 'source share id'),
      normalizeSuiAddr(params.sourceEncryptionKeyAddress),
      params.digest ? String(params.digest).trim().slice(0, 128) : null,
      now,
      normalizeSuiAddr(params.aliasAddress),
      params.curve,
    );
    return this.loadVaultById(vault.vaultId)!;
  }

  /** The alias accepted (KeyHolderSigned) the share re-encrypted to it. */
  recordShareAccepted(params: { aliasAddress: string; curve: IkaCurveName; shareId: string; digest?: string | null; now?: number }): AliasVaultRecord {
    const now = params.now ?? Date.now();
    const alias = normalizeSuiAddr(params.aliasAddress);
    const h = this.getHandoff(alias, params.curve);
    if (!h) throw new Error('No share handoff for this login');
    if (h.status === 'accepted' && h.shareId === normalizeObjId(params.shareId, 'share id')) return this.resolveByAddress(alias)!;
    if (h.status !== 're-encrypted') throw new Error('No re-encrypted share is waiting for this login');
    if (h.shareId !== normalizeObjId(params.shareId, 'share id')) throw new Error('Share id does not match the re-encrypted share');
    this.sql.exec(
      `UPDATE passki_alias_share_handoffs SET status = 'accepted', digest = COALESCE(?, digest), updated_at = ?
       WHERE alias_address = ? AND curve = ?`,
      params.digest ? String(params.digest).trim().slice(0, 128) : null,
      now,
      alias,
      params.curve,
    );
    return this.resolveByAddress(alias)!;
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
      shareHandoffs: this.loadHandoffs(vaultId),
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

    const vaultId = `alias_${actor.slice(2, 18)}`;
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
      throw new Error('Target address is already linked to another Passki Alias');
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
    this.markPendingShare(vault.vaultId, target, now);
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
    if (!vault) throw new Error('No Passki Alias found for this address');
    if (!vault.aliases.some((a) => a.address === target)) {
      throw new Error('Target address is not linked to this Passki Alias');
    }
    if (vault.aliases.length <= 1) {
      throw new Error('Cannot revoke the last remaining alias — use relinquish instead');
    }

    this.sql.exec(`DELETE FROM passki_alias_members WHERE address = ? AND vault_id = ?`, target, vault.vaultId);
    // Revoked: never offered for, or recorded as receiving, a future re-encryption.
    this.sql.exec(`DELETE FROM passki_alias_share_handoffs WHERE alias_address = ? AND vault_id = ?`, target, vault.vaultId);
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
      throw new Error('New owner address already belongs to a different Passki Alias');
    }

    // Atomically drop ALL prior aliases and install newOwner as sole controller
    this.sql.exec(`DELETE FROM passki_alias_members WHERE vault_id = ?`, vault.vaultId);
    this.sql.exec(`DELETE FROM passki_alias_share_handoffs WHERE vault_id = ?`, vault.vaultId);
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
