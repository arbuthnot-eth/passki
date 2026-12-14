/**
 * PasskiX402Hub — Cloudflare Durable Object (SQLite-backed).
 *
 * Hosts two strongly-consistent per-isolate-safe stores on `ctx.storage.sql`:
 *   1. `SqlStorageReplayStore` — atomic single-use replay protection for x402 v2
 *      EIP-3009 nonces, Base tx hashes, and Sui transaction digests.
 *   2. `EmailPaywallEngine` — `<handle>@passki.xyz` paid inbox, anti-spam x402 v2
 *      bonds, 1-click refunds, allowlist, and HITL Passkey spend approvals.
 *
 * First Commandment: zero raw private keys are ever held here.
 */

import { ReceivePoolStore, issueForName } from '../receive-pool-store.js';
import { DurableObject } from 'cloudflare:workers';
import {
  SqlStorageReplayStore,
  verifyBaseEip3009Payment,
  decodePaymentHeader,
  CAIP2_BASE_MAINNET,
  CAIP2_SUI_MAINNET,
  type PaymentReplayStore,
  type ReplayRecord,
  type ReplayRecordMetadata,
  type SqlStorageLike as ReplaySqlStorageLike,
} from '../mint/x402-v2-stealth.js';
import { ULTRON_EVM_RECEIVER } from '../mint/x402-paywall.js';
import {
  EmailPaywallEngine,
  createCloudflareEmailSender,
  type EmailMessageStatus,
  type InboundEmailInput,
  type InboundEmailResult,
  type PasskiEmailIdentity,
  type PasskiEmailSender,
  type PasskeyApprovalProof,
  type ReleaseHeldEmailResult,
  type RefundBondResult,
  type AgentSpendApproval,
  type ApproveAgentSpendResult,
  type AllowlistEntry,
  type StoredEmailRecord,
  type X402PaymentProof,
  type X402PaymentRequired,
  type SqlStorageLike as EmailSqlStorageLike,
} from './email-paywall.js';
import { handleSuiJsonRpc } from '../sui-jsonrpc-shim.js';
import {
  PasskiEnsSubnameStore,
  type EnsSubnameChains,
  type EnsSubnameRecord,
  type EnsSubnameTexts,
  type PersonaGrantRecord,
  type OAuthPkceStateRecord,
  type SqlStorageLike as EnsSqlStorageLike,
} from './ens-subnames.js';
import {
  PasskiAliasVaultStore,
  type AliasVaultIkaAddresses,
  type AliasVaultRecord,
  type SqlStorageLike as AliasSqlStorageLike,
} from './alias-vault.js';
import type { EncryptionKeyBundle } from '../../ika-share-bundle.js';

export interface PasskiHubEnv {
  EMAIL?: { send(message: unknown): Promise<{ messageId?: string } | void> };
  ULTRON_SUI_RECEIVER?: string;
  PASSKI_DOMAIN?: string;
  PASSKI_BASE_URL?: string;
}

const DEFAULT_ULTRON_SUI_ADDRESS =
  '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57';

function makeNoopEmailSender(): PasskiEmailSender {
  return {
    async send(msg) {
      console.log(
        '[PasskiX402Hub] EMAIL binding not configured; logged outbound email:',
        JSON.stringify({ from: msg.from, to: msg.to, subject: msg.subject }),
      );
      return { messageId: `noop-${crypto.randomUUID()}` };
    },
  };
}

export class PasskiX402Hub extends DurableObject<PasskiHubEnv> {
  private _replayStore: SqlStorageReplayStore | null = null;
  private _emailEngine: EmailPaywallEngine | null = null;
  private _ensSubnames: PasskiEnsSubnameStore | null = null;
  private _receivePool?: ReceivePoolStore;
  private _aliasVaults: PasskiAliasVaultStore | null = null;

  private aliasVaults(): PasskiAliasVaultStore {
    if (!this._aliasVaults) {
      this._aliasVaults = new PasskiAliasVaultStore(
        this.ctx.storage.sql as unknown as AliasSqlStorageLike,
      );
    }
    return this._aliasVaults;
  }

  private ensSubnames(): PasskiEnsSubnameStore {
    if (!this._ensSubnames) {
      this._ensSubnames = new PasskiEnsSubnameStore(
        this.ctx.storage.sql as unknown as EnsSqlStorageLike,
      );
      this._ensSubnames.ensureSchema();
    }
    return this._ensSubnames;
  }

  private receivePool(): ReceivePoolStore {
    if (!this._receivePool) {
      this._receivePool = new ReceivePoolStore(this.ctx.storage.sql as unknown as EnsSqlStorageLike);
    }
    return this._receivePool;
  }

  private replayStore(): SqlStorageReplayStore {
    if (!this._replayStore) {
      this._replayStore = new SqlStorageReplayStore(
        this.ctx.storage.sql as unknown as ReplaySqlStorageLike,
      );
      this._replayStore.ensureSchema();
    }
    return this._replayStore;
  }

  private emailEngine(): EmailPaywallEngine {
    if (!this._emailEngine) {
      const emailSender: PasskiEmailSender = this.env.EMAIL
        ? createCloudflareEmailSender(this.env.EMAIL as any)
        : makeNoopEmailSender();

      const fallbackSui = this.env.ULTRON_SUI_RECEIVER || DEFAULT_ULTRON_SUI_ADDRESS;
      const replay = this.replayStore();

      this._emailEngine = new EmailPaywallEngine({
        sql: this.ctx.storage.sql as unknown as EmailSqlStorageLike,
        emailSender,
        domain: this.env.PASSKI_DOMAIN || 'passki.xyz',
        baseUrl: this.env.PASSKI_BASE_URL || 'https://passki.xyz',
        resolvePayTo: async (identity: PasskiEmailIdentity) => {
          let suiAddress = fallbackSui;
          try {
            const resolved = await handleSuiJsonRpc('suix_resolveNameServiceAddress', [
              identity.suiName,
            ]);
            if (typeof resolved === 'string' && /^0x[0-9a-fA-F]{64}$/.test(resolved)) {
              suiAddress = resolved;
            }
          } catch {
            // Fall back to configured default receiver when SuiNS is unresolved.
          }
          return {
            suiAddress,
            baseAddress: ULTRON_EVM_RECEIVER,
          };
        },
        verifyPayment: async (
          challenge: X402PaymentRequired,
          proof: X402PaymentProof,
        ): Promise<{ ok: boolean; reason?: string }> => {
          const matching = challenge.accepts.find(
            (a) => a.network.toLowerCase() === proof.network.trim().toLowerCase(),
          );
          if (!matching) {
            return { ok: false, reason: `Unsupported network ${proof.network}` };
          }
          if (matching.network === CAIP2_BASE_MAINNET) {
            if (!proof.signature) {
              return { ok: false, reason: 'Base bond release requires PAYMENT-SIGNATURE proof' };
            }
            const decoded = decodePaymentHeader({ 'PAYMENT-SIGNATURE': proof.signature });
            if (!decoded || decoded.network !== CAIP2_BASE_MAINNET) {
              return { ok: false, reason: 'Invalid Base PAYMENT-SIGNATURE header' };
            }
            await verifyBaseEip3009Payment(decoded, {
              payTo: matching.payTo as `0x${string}`,
              minAmount: BigInt(matching.amount),
              replayStore: replay,
            });
            return { ok: true };
          }
          if (matching.network === CAIP2_SUI_MAINNET) {
            const digest = (proof.txDigest || proof.paymentId || '').trim();
            if (digest.length < 16) {
              return { ok: false, reason: 'Sui bond release requires valid transaction digest' };
            }
            // Verify on-chain Sui transaction succeeded via gRPC/GraphQL shim.
            try {
              const tx = (await handleSuiJsonRpc('sui_getTransactionBlock', [
                digest,
                { showEffects: true },
              ])) as { effects?: { status?: { status?: string } } } | null;
              if (tx?.effects?.status?.status !== 'success') {
                return { ok: false, reason: 'Sui transaction not confirmed as success' };
              }
              return { ok: true };
            } catch (err) {
              return {
                ok: false,
                reason: err instanceof Error ? err.message : 'Sui tx lookup failed',
              };
            }
          }
          return { ok: false, reason: `Unsupported network ${matching.network}` };
        },
      });
    }
    return this._emailEngine;
  }

  // ── Replay store RPC methods ────────────────────────────────────────

  async replayHas(key: string): Promise<boolean> {
    return this.replayStore().has(key);
  }

  async replayGet(key: string): Promise<ReplayRecord | null> {
    return this.replayStore().get(key);
  }

  async replayConsume(key: string, metadata?: ReplayRecordMetadata): Promise<boolean> {
    return this.replayStore().consume(key, metadata);
  }

  async replayPrune(): Promise<number> {
    return this.replayStore().pruneExpired();
  }

  // ── Email Paywall RPC methods ───────────────────────────────────────

  async handleInboundEmail(input: InboundEmailInput): Promise<InboundEmailResult> {
    return this.emailEngine().handleInboundEmail(input);
  }

  async getInboxSummary(handle: string): Promise<{
    handle: string;
    total: number;
    held: number;
    delivered: number;
    allowlistCount: number;
  }> {
    const engine = this.emailEngine();
    const all = engine.listMessages(handle);
    const held = all.filter((m) => m.status === 'held').length;
    const delivered = all.filter((m) => m.status === 'delivered').length;
    const allowlistCount = engine.listAllowlist(handle).length;
    return { handle, total: all.length, held, delivered, allowlistCount };
  }

  async listMessages(handle: string, status?: EmailMessageStatus): Promise<StoredEmailRecord[]> {
    return this.emailEngine().listMessages(handle, status);
  }

  async getMessage(bondId: string): Promise<StoredEmailRecord | null> {
    return this.emailEngine().getMessage(bondId);
  }

  async addAllowlistSender(handle: string, senderEmail: string): Promise<AllowlistEntry[]> {
    const engine = this.emailEngine();
    engine.addAllowlistSender(handle, senderEmail, 'manual');
    return engine.listAllowlist(handle);
  }

  async removeAllowlistSender(handle: string, senderEmail: string): Promise<AllowlistEntry[]> {
    const engine = this.emailEngine();
    engine.removeAllowlistSender(handle, senderEmail);
    return engine.listAllowlist(handle);
  }

  async listAllowlist(handle: string): Promise<AllowlistEntry[]> {
    return this.emailEngine().listAllowlist(handle);
  }

  async releaseHeldEmail(
    bondId: string,
    proof: X402PaymentProof,
    autoAllowlist = true,
  ): Promise<ReleaseHeldEmailResult> {
    return this.emailEngine().releaseHeldEmail(bondId, proof, { autoAllowlist });
  }

  async refundBond(bondId: string): Promise<RefundBondResult> {
    return this.emailEngine().refundBond(bondId);
  }

  async getSpendApproval(intentId: string): Promise<AgentSpendApproval | null> {
    return this.emailEngine().getSpendApproval(intentId);
  }

  async approveAgentSpend(
    intentId: string,
    proof: PasskeyApprovalProof,
  ): Promise<ApproveAgentSpendResult> {
    return this.emailEngine().approveAgentSpend(intentId, proof);
  }

  // ── ENS Subname Registry RPC methods (`*.passki.eth`) ───────────────

  // ── Private receiving: per-name PQ receive-address pool ──
  async receivePoolAdd(fullName: string, entries: { index: number; address: string }[], ownerSui: string): Promise<{ nextIndex: number; unused: number; total: number }> {
    return this.receivePool().addAddresses(fullName, entries, Date.now(), ownerSui);
  }

  /** Pool address for a payer — only while the publisher still owns the name and is the displayed Sui address. */
  async receivePoolIssue(fullName: string, session: string, displayedSui: string | null): Promise<string | null> {
    const dot = fullName.indexOf('.');
    if (dot <= 0) return null;
    const rec = this.ensSubnames().lookup(fullName.slice(dot + 1), fullName.slice(0, dot));
    return issueForName(this.receivePool(), rec?.ownerSui ?? null, fullName, session, Date.now(), displayedSui);
  }

  async ensLookupSubname(parent: string, label: string): Promise<EnsSubnameRecord | null> {
    return this.ensSubnames().lookup(parent, label);
  }

  async ensListByOwner(ownerSui: string): Promise<EnsSubnameRecord[]> {
    return this.ensSubnames().listByOwner(ownerSui);
  }

  async ensClaimViaX(params: {
    parent?: string;
    xUserId: string;
    xHandle: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().claimViaX(params);
  }

  async ensClaimViaPasski(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
    clientKey?: string;
    bypassLimits?: boolean;
    ownerDailyLimit?: number;
    pqRecord?: string | null;
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().claimViaPasski(params);
  }

  // ── Persona grants (owner-delegated multi-name claims) ──
  async ensCreatePersonaGrant(params: Parameters<PasskiEnsSubnameStore['createPersonaGrant']>[0]): Promise<PersonaGrantRecord> {
    return this.ensSubnames().createPersonaGrant(params);
  }

  async ensRevokePersonaGrant(params: { grantId: string; ownerSui: string; cascade?: boolean }): Promise<{ grant: PersonaGrantRecord; revokedNames: number }> {
    return this.ensSubnames().revokePersonaGrant(params);
  }

  async ensListPersonas(ownerSui: string): Promise<ReturnType<PasskiEnsSubnameStore['listPersonas']>> {
    return this.ensSubnames().listPersonas(ownerSui);
  }

  async ensClaimViaPersona(params: Parameters<PasskiEnsSubnameStore['claimViaPersonaGrant']>[0]): Promise<{ record: EnsSubnameRecord; grant: PersonaGrantRecord }> {
    return this.ensSubnames().claimViaPersonaGrant(params);
  }

  async ensUpdateRecords(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
    clear?: Array<'eth' | 'base' | 'sol' | 'btc'>;
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().updateRecords(params);
  }

  async ensSetPqKey(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    pqAddress: string | null;
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().setPqKey(params);
  }

  async ensSavePkceState(rec: OAuthPkceStateRecord): Promise<void> {
    this.ensSubnames().savePkceState(rec);
  }

  async ensConsumePkceState(state: string): Promise<OAuthPkceStateRecord | null> {
    return this.ensSubnames().consumePkceState(state);
  }

  // ── Multi-Login Alias Vault & Relinquish RPC methods ────────────────

  async aliasResolveByAddress(address: string): Promise<AliasVaultRecord | null> {
    return this.aliasVaults().resolveByAddress(address);
  }

  async aliasLink(params: {
    actorAddress: string;
    newAliasAddress: string;
    provider?: string;
    label?: string;
    actorProvider?: string;
    actorLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
  }): Promise<AliasVaultRecord> {
    return this.aliasVaults().linkAlias(params);
  }

  async aliasRevoke(params: {
    actorAddress: string;
    targetAddress: string;
  }): Promise<AliasVaultRecord> {
    return this.aliasVaults().revokeAlias(params);
  }

  async aliasRelinquish(params: {
    actorAddress: string;
    newOwnerAddress: string;
    newOwnerProvider?: string;
    newOwnerLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
    sweepDigest?: string | null;
  }): Promise<AliasVaultRecord> {
    return this.aliasVaults().relinquishVault(params);
  }

  async aliasPublishShareKey(params: { aliasAddress: string; bundle: EncryptionKeyBundle }): Promise<AliasVaultRecord> {
    return this.aliasVaults().publishShareKey(params);
  }

  async aliasRecordShareReEncryption(params: Parameters<PasskiAliasVaultStore['recordShareReEncryption']>[0]): Promise<AliasVaultRecord> {
    return this.aliasVaults().recordShareReEncryption(params);
  }

  async aliasRecordShareAccepted(params: Parameters<PasskiAliasVaultStore['recordShareAccepted']>[0]): Promise<AliasVaultRecord> {
    return this.aliasVaults().recordShareAccepted(params);
  }

  // ── Live TV / OBS Payment Session Handoff ───────────────────────────

  private _tvSchemaReady = false;

  private ensureTvSchema(): void {
    if (this._tvSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tv_sessions (
        session_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        amount_usd TEXT,
        status TEXT NOT NULL,
        method TEXT,
        tx_hash TEXT,
        payer_note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this._tvSchemaReady = true;
  }

  async tvCreateSession(params: {
    sessionId: string;
    handle: string;
    amountUsd?: string | null;
  }): Promise<{
    sessionId: string;
    handle: string;
    amountUsd: string | null;
    status: string;
    method: string | null;
    txHash: string | null;
    payerNote: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    this.ensureTvSchema();
    const now = Date.now();
    const cutoff = now - 24 * 60 * 60 * 1000;
    try {
      this.ctx.storage.sql.exec('DELETE FROM tv_sessions WHERE updated_at < ?', cutoff);
    } catch {}
    const amount = params.amountUsd ? String(params.amountUsd).slice(0, 24) : null;
    this.ctx.storage.sql.exec(
      `INSERT INTO tv_sessions (session_id, handle, amount_usd, status, method, tx_hash, payer_note, created_at, updated_at)
       VALUES (?, ?, ?, 'waiting', NULL, NULL, NULL, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         handle = excluded.handle,
         amount_usd = excluded.amount_usd,
         status = 'waiting',
         method = NULL,
         tx_hash = NULL,
         payer_note = NULL,
         updated_at = excluded.updated_at`,
      params.sessionId,
      params.handle,
      amount,
      now,
      now,
    );
    return {
      sessionId: params.sessionId,
      handle: params.handle,
      amountUsd: amount,
      status: 'waiting',
      method: null,
      txHash: null,
      payerNote: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  async tvGetSession(sessionId: string): Promise<{
    sessionId: string;
    handle: string;
    amountUsd: string | null;
    status: string;
    method: string | null;
    txHash: string | null;
    payerNote: string | null;
    createdAt: number;
    updatedAt: number;
  } | null> {
    this.ensureTvSchema();
    const rows = this.ctx.storage.sql
      .exec(
        'SELECT session_id, handle, amount_usd, status, method, tx_hash, payer_note, created_at, updated_at FROM tv_sessions WHERE session_id = ? LIMIT 1',
        sessionId,
      )
      .toArray() as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return null;
    return {
      sessionId: String(r.session_id),
      handle: String(r.handle),
      amountUsd: r.amount_usd != null ? String(r.amount_usd) : null,
      status: String(r.status),
      method: r.method != null ? String(r.method) : null,
      txHash: r.tx_hash != null ? String(r.tx_hash) : null,
      payerNote: r.payer_note != null ? String(r.payer_note) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async tvUpdateSession(params: {
    sessionId: string;
    handle?: string;
    amountUsd?: string | null;
    status: 'waiting' | 'scanning' | 'checkout' | 'paid';
    method?: string | null;
    txHash?: string | null;
    payerNote?: string | null;
  }): Promise<{
    sessionId: string;
    handle: string;
    amountUsd: string | null;
    status: string;
    method: string | null;
    txHash: string | null;
    payerNote: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    this.ensureTvSchema();
    const existing = await this.tvGetSession(params.sessionId);
    const now = Date.now();
    const handle = existing?.handle || params.handle || 'passki';
    const amountUsd = params.amountUsd !== undefined ? (params.amountUsd ? String(params.amountUsd).slice(0, 24) : null) : (existing?.amountUsd ?? null);
    const method = params.method !== undefined ? (params.method ? String(params.method).slice(0, 48) : null) : (existing?.method ?? null);
    const txHash = params.txHash !== undefined ? (params.txHash ? String(params.txHash).slice(0, 128) : null) : (existing?.txHash ?? null);
    const payerNote = params.payerNote !== undefined ? (params.payerNote ? String(params.payerNote).slice(0, 120) : null) : (existing?.payerNote ?? null);
    const createdAt = existing?.createdAt ?? now;
    // Don't let an earlier 'scanning' event overwrite an already 'paid' session
    const nextStatus = existing?.status === 'paid' && params.status !== 'waiting' ? 'paid' : params.status;
    this.ctx.storage.sql.exec(
      `INSERT INTO tv_sessions (session_id, handle, amount_usd, status, method, tx_hash, payer_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         handle = excluded.handle,
         amount_usd = excluded.amount_usd,
         status = excluded.status,
         method = excluded.method,
         tx_hash = excluded.tx_hash,
         payer_note = excluded.payer_note,
         updated_at = excluded.updated_at`,
      params.sessionId,
      handle,
      amountUsd,
      nextStatus,
      method,
      txHash,
      payerNote,
      createdAt,
      now,
    );
    return {
      sessionId: params.sessionId,
      handle,
      amountUsd,
      status: nextStatus,
      method,
      txHash,
      payerNote,
      createdAt,
      updatedAt: now,
    };
  }

  // ── Unclaimed Handle Escrow ("Pay Any @handle" PayPal Loop) ─────────

  private _escrowSchemaReady = false;

  private ensureEscrowSchema(): void {
    if (this._escrowSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS handle_escrows (
        escrow_id TEXT PRIMARY KEY,
        target_handle TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        chain TEXT NOT NULL DEFAULT 'sui',
        asset TEXT NOT NULL DEFAULT 'USDC',
        sender_label TEXT,
        sender_address TEXT,
        note TEXT,
        tx_digest TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        claimed_by_address TEXT,
        claimed_at INTEGER,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_handle_escrows_target
      ON handle_escrows (target_handle, status)
    `);
    this._escrowSchemaReady = true;
  }

  async escrowCreate(params: {
    escrowId: string;
    targetHandle: string;
    amountUsd: number;
    senderLabel?: string | null;
    senderAddress?: string | null;
    note?: string | null;
    txDigest?: string | null;
    ttlDays?: number;
  }): Promise<{
    escrowId: string;
    targetHandle: string;
    amountUsd: number;
    chain: string;
    asset: string;
    senderLabel: string | null;
    senderAddress: string | null;
    note: string | null;
    txDigest: string | null;
    status: string;
    expiresAt: number;
    createdAt: number;
  }> {
    this.ensureEscrowSchema();
    const now = Date.now();
    const ttlMs = Math.max(1, Math.min(90, params.ttlDays ?? 14)) * 24 * 60 * 60 * 1000;
    const expiresAt = now + ttlMs;
    const handle = params.targetHandle.toLowerCase();
    const senderLabel = params.senderLabel ? String(params.senderLabel).slice(0, 64) : null;
    const senderAddress = params.senderAddress ? String(params.senderAddress).slice(0, 128) : null;
    const note = params.note ? String(params.note).slice(0, 160) : null;
    const txDigest = params.txDigest ? String(params.txDigest).slice(0, 128) : null;
    this.ctx.storage.sql.exec(
      `INSERT INTO handle_escrows (
        escrow_id, target_handle, amount_usd, chain, asset,
        sender_label, sender_address, note, tx_digest,
        status, claimed_by_address, claimed_at, expires_at, created_at
      ) VALUES (?, ?, ?, 'sui', 'USDC', ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
      params.escrowId,
      handle,
      params.amountUsd,
      senderLabel,
      senderAddress,
      note,
      txDigest,
      expiresAt,
      now,
    );
    return {
      escrowId: params.escrowId,
      targetHandle: handle,
      amountUsd: params.amountUsd,
      chain: 'sui',
      asset: 'USDC',
      senderLabel,
      senderAddress,
      note,
      txDigest,
      status: 'pending',
      expiresAt,
      createdAt: now,
    };
  }

  async escrowListForHandle(targetHandle: string): Promise<{
    targetHandle: string;
    totalPendingUsd: number;
    pendingCount: number;
    escrows: Array<{
      escrowId: string;
      targetHandle: string;
      amountUsd: number;
      chain: string;
      asset: string;
      senderLabel: string | null;
      note: string | null;
      txDigest: string | null;
      status: string;
      claimedByAddress: string | null;
      expiresAt: number;
      createdAt: number;
    }>;
  }> {
    this.ensureEscrowSchema();
    const handle = targetHandle.toLowerCase();
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT escrow_id, target_handle, amount_usd, chain, asset, sender_label, note, tx_digest, status, claimed_by_address, expires_at, created_at
         FROM handle_escrows
         WHERE target_handle = ?
         ORDER BY created_at DESC
         LIMIT 50`,
        handle,
      )
      .toArray() as Array<Record<string, unknown>>;

    let totalPendingUsd = 0;
    let pendingCount = 0;
    const escrows = rows.map((r) => {
      const rawStatus = String(r.status);
      const expiresAt = Number(r.expires_at);
      const status = rawStatus === 'pending' && expiresAt < now ? 'expired' : rawStatus;
      const amountUsd = Number(r.amount_usd);
      if (status === 'pending') {
        totalPendingUsd += amountUsd;
        pendingCount += 1;
      }
      return {
        escrowId: String(r.escrow_id),
        targetHandle: String(r.target_handle),
        amountUsd,
        chain: String(r.chain),
        asset: String(r.asset),
        senderLabel: r.sender_label != null ? String(r.sender_label) : null,
        note: r.note != null ? String(r.note) : null,
        txDigest: r.tx_digest != null ? String(r.tx_digest) : null,
        status,
        claimedByAddress: r.claimed_by_address != null ? String(r.claimed_by_address) : null,
        expiresAt,
        createdAt: Number(r.created_at),
      };
    });

    return {
      targetHandle: handle,
      totalPendingUsd: Math.round(totalPendingUsd * 100) / 100,
      pendingCount,
      escrows,
    };
  }

  async escrowClaimHandle(params: {
    targetHandle: string;
    claimantAddress: string;
  }): Promise<{ claimedCount: number; totalClaimedUsd: number; escrowIds: string[] }> {
    this.ensureEscrowSchema();
    const handle = params.targetHandle.toLowerCase();
    const now = Date.now();
    const pending = this.ctx.storage.sql
      .exec(
        `SELECT escrow_id, amount_usd FROM handle_escrows
         WHERE target_handle = ? AND status = 'pending' AND expires_at >= ?`,
        handle,
        now,
      )
      .toArray() as Array<Record<string, unknown>>;
    if (pending.length === 0) {
      return { claimedCount: 0, totalClaimedUsd: 0, escrowIds: [] };
    }
    this.ctx.storage.sql.exec(
      `UPDATE handle_escrows
       SET status = 'claimed', claimed_by_address = ?, claimed_at = ?
       WHERE target_handle = ? AND status = 'pending' AND expires_at >= ?`,
      params.claimantAddress.toLowerCase(),
      now,
      handle,
      now,
    );
    const escrowIds = pending.map((r) => String(r.escrow_id));
    const totalClaimedUsd = Math.round(pending.reduce((s, r) => s + Number(r.amount_usd), 0) * 100) / 100;
    return { claimedCount: escrowIds.length, totalClaimedUsd, escrowIds };
  }

  // ── Multi-Tenant Partner ENSv2 Root Domains (`*.yourapp.eth`) ───────

  private _partnerSchemaReady = false;

  private ensurePartnerSchema(): void {
    if (this._partnerSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS partner_domains (
        domain TEXT PRIMARY KEY,
        brand_name TEXT NOT NULL,
        owner_address TEXT NOT NULL,
        webhook_url TEXT,
        default_chain TEXT NOT NULL DEFAULT 'sui',
        resolver_bound INTEGER NOT NULL DEFAULT 0,
        bound_resolver TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this._partnerSchemaReady = true;
  }

  async partnerRegisterDomain(params: {
    domain: string;
    brandName: string;
    ownerAddress: string;
    webhookUrl?: string | null;
    defaultChain?: string;
  }): Promise<{
    domain: string;
    brandName: string;
    ownerAddress: string;
    webhookUrl: string | null;
    defaultChain: string;
    resolverBound: boolean;
    boundResolver: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    this.ensurePartnerSchema();
    const now = Date.now();
    const domain = params.domain.trim().toLowerCase();
    const brandName = params.brandName.trim().slice(0, 80);
    const ownerAddress = params.ownerAddress.trim().toLowerCase().slice(0, 128);
    const webhookUrl = params.webhookUrl ? String(params.webhookUrl).trim().slice(0, 256) : null;
    const defaultChain = params.defaultChain === 'base' ? 'base' : 'sui';
    const existing = await this.partnerGetDomain(domain);
    const createdAt = existing?.createdAt ?? now;
    const resolverBound = existing?.resolverBound ? 1 : 0;
    const boundResolver = existing?.boundResolver ?? null;
    this.ctx.storage.sql.exec(
      `INSERT INTO partner_domains (
        domain, brand_name, owner_address, webhook_url, default_chain,
        resolver_bound, bound_resolver, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(domain) DO UPDATE SET
        brand_name = excluded.brand_name,
        owner_address = excluded.owner_address,
        webhook_url = excluded.webhook_url,
        default_chain = excluded.default_chain,
        updated_at = excluded.updated_at`,
      domain,
      brandName,
      ownerAddress,
      webhookUrl,
      defaultChain,
      resolverBound,
      boundResolver,
      createdAt,
      now,
    );
    return {
      domain,
      brandName,
      ownerAddress,
      webhookUrl,
      defaultChain,
      resolverBound: Boolean(resolverBound),
      boundResolver,
      createdAt,
      updatedAt: now,
    };
  }

  async partnerGetDomain(domain: string): Promise<{
    domain: string;
    brandName: string;
    ownerAddress: string;
    webhookUrl: string | null;
    defaultChain: string;
    resolverBound: boolean;
    boundResolver: string | null;
    createdAt: number;
    updatedAt: number;
  } | null> {
    this.ensurePartnerSchema();
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT domain, brand_name, owner_address, webhook_url, default_chain, resolver_bound, bound_resolver, created_at, updated_at
         FROM partner_domains WHERE domain = ? LIMIT 1`,
        domain.trim().toLowerCase(),
      )
      .toArray() as Array<Record<string, unknown>>;
    const r = rows[0];
    if (!r) return null;
    return {
      domain: String(r.domain),
      brandName: String(r.brand_name),
      ownerAddress: String(r.owner_address),
      webhookUrl: r.webhook_url != null ? String(r.webhook_url) : null,
      defaultChain: String(r.default_chain),
      resolverBound: Number(r.resolver_bound) === 1,
      boundResolver: r.bound_resolver != null ? String(r.bound_resolver) : null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  async partnerListDomains(): Promise<Array<{
    domain: string;
    brandName: string;
    ownerAddress: string;
    defaultChain: string;
    resolverBound: boolean;
    boundResolver: string | null;
    createdAt: number;
  }>> {
    this.ensurePartnerSchema();
    const rows = this.ctx.storage.sql
      .exec(
        `SELECT domain, brand_name, owner_address, default_chain, resolver_bound, bound_resolver, created_at
         FROM partner_domains ORDER BY created_at DESC LIMIT 100`,
      )
      .toArray() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      domain: String(r.domain),
      brandName: String(r.brand_name),
      ownerAddress: String(r.owner_address),
      defaultChain: String(r.default_chain),
      resolverBound: Number(r.resolver_bound) === 1,
      boundResolver: r.bound_resolver != null ? String(r.bound_resolver) : null,
      createdAt: Number(r.created_at),
    }));
  }

  async partnerSetVerified(params: {
    domain: string;
    resolverBound: boolean;
    boundResolver: string | null;
  }): Promise<void> {
    this.ensurePartnerSchema();
    this.ctx.storage.sql.exec(
      `UPDATE partner_domains SET resolver_bound = ?, bound_resolver = ?, updated_at = ? WHERE domain = ?`,
      params.resolverBound ? 1 : 0,
      params.boundResolver,
      Date.now(),
      params.domain.trim().toLowerCase(),
    );
  }
}

/**
 * Adapts a `PasskiX402Hub` Durable Object namespace into the `PaymentReplayStore`
 * interface expected by `verifyBaseEip3009Payment()`.
 */
export function createDurableObjectReplayStore(
  ns: DurableObjectNamespace<PasskiX402Hub>,
  shardName = 'x402-global',
): PaymentReplayStore {
  const stub = ns.get(ns.idFromName(shardName));
  return {
    has: (key) => stub.replayHas(key),
    get: (key) => stub.replayGet(key),
    consume: (key, metadata) => stub.replayConsume(key, metadata),
    pruneExpired: () => stub.replayPrune(),
  };
}
