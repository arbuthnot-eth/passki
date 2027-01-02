import type { AnchoredBatchRecord } from '../receipt-batch-anchor.js';
import { AgentHumanStore, type HumanLinkRequest } from '../agent-human.js';
import { SpendMandateStore, MandateIndexStore, type SpendMandateRecord } from '../spend-mandate.js';
import { ReceiptLogStore, type LogEntry } from '../receipt-log.js';
import {
  SqlShowsStore,
  type SeriesRecord,
  type SqlStorageLike as ShowsSqlStorageLike,
  type StoredRetentionReceipt,
  type ViewRecord,
} from '../shows-retention-store.js';
import {
  AGENT_CARD_MAX_PER_AGENT,
  AGENT_CARD_STEP_UP_TTL_MS,
  cardStatus,
  type AgentCardRecord,
  type AuthorizationRecord,
  type StepUpRecord,
  type StoreOutcome,
  frozenOutcome,
  microUsdToUsdString,
} from '../agent-card.js';
import {
  applyResolution,
  emptyLossLimitPolicy,
  refundAlreadyUsed,
  addSpend,
  merchantKey,
  SPEND_MATCH_AFTER_MS,
  SPEND_MATCH_BEFORE_MS,
  type DisputeInsertRefusal,
  type MerchantTotal,
  type WindowTotals,
  evaluateLossLimits,
  type DisputeRecord,
  type LossLimitConfig,
  type LossLimitPolicy,
  type RecourseOutcome,
  type RecourseStore,
} from '../agent-recourse.js';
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
  type PaymentReplayStore,
  type ReplayRecord,
  type ReplayRecordMetadata,
  type SqlStorageLike as ReplaySqlStorageLike,
} from '../mint/x402-v2-stealth.js';
import {
  EmailPaywallEngine,
  createCloudflareEmailSender,
  type EmailMessageStatus,
  type InboundEmailInput,
  type InboundEmailResult,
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
import { checkBondPayment } from '../email-bond-payment.js';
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
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
  PASSKI_DOMAIN?: string;
  PASSKI_BASE_URL?: string;
}

const missingEmailBinding: PasskiEmailSender = {
  send() { throw new Error('sending not enabled'); },
};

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
        : missingEmailBinding;

      this._emailEngine = new EmailPaywallEngine({
        sql: this.ctx.storage.sql as unknown as EmailSqlStorageLike,
        emailSender,
        domain: this.env.PASSKI_DOMAIN || 'passki.xyz',
        baseUrl: this.env.PASSKI_BASE_URL || 'https://passki.xyz',
        authPolicy: 'dmarc',
        // The owner comes with each email (receive-email.ts). There is no one else a bond may go to.
        resolvePayTo: () => { throw new Error('This inbox has no owner to pay'); },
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
          const hubs = this.env.PASSKI_X402_HUB;
          if (!hubs) return { ok: false, reason: 'Payment record unavailable' };
          const used = hubs.get(hubs.idFromName('bond-payments')); // one list for every inbox
          const bondId = String(matching.extra?.bondId ?? '');
          const email = this.emailEngine().getMessage(bondId);
          if (!email) return { ok: false, reason: 'Unknown bond' };
          return checkBondPayment(matching, proof, { bondId, heldSince: email.createdAt, useOnce: (key) => used.replayConsume(key) });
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
    const result = await this.emailEngine().handleInboundEmail(input);
    if (result.action === 'held') await this.bondIndexPut(result.bondId, result.identity.handle);
    return result;
  }

  private bondIndexReady = false;
  private ensureBondIndex(): void {
    if (this.bondIndexReady) return;
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS email_bond_index (bond_id TEXT PRIMARY KEY, handle TEXT NOT NULL)');
    this.bondIndexReady = true;
  }

  async bondIndexPut(bondId: string, handle: string): Promise<void> {
    const hubs = this.env.PASSKI_X402_HUB;
    if (hubs && this.ctx.id.toString() !== hubs.idFromName('inbox-bond-index').toString()) {
      await hubs.get(hubs.idFromName('inbox-bond-index')).bondIndexPut(bondId, handle);
      return;
    }
    this.ensureBondIndex();
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO email_bond_index (bond_id, handle) VALUES (?, ?)', bondId, handle);
  }

  async bondIndexGet(bondId: string): Promise<string | null> {
    const hubs = this.env.PASSKI_X402_HUB;
    if (hubs && this.ctx.id.toString() !== hubs.idFromName('inbox-bond-index').toString()) {
      return hubs.get(hubs.idFromName('inbox-bond-index')).bondIndexGet(bondId);
    }
    this.ensureBondIndex();
    const rows = this.ctx.storage.sql.exec('SELECT handle FROM email_bond_index WHERE bond_id = ? LIMIT 1', bondId).toArray() as { handle: string }[];
    return rows[0]?.handle ?? null;
  }

  async getInboxSummary(handle: string): Promise<{
    handle: string;
    total: number;
    held: number;
    delivered: number;
    allowlistCount: number;
    postageUsdc: string;
  }> {
    const engine = this.emailEngine();
    const all = engine.listMessages(handle);
    const held = all.filter((m) => m.status === 'held').length;
    const delivered = all.filter((m) => m.status === 'delivered').length;
    const allowlistCount = engine.listAllowlist(handle).length;
    const postageUsdc = engine.getInboxSettings(handle).postageUsdc;
    return { handle, total: all.length, held, delivered, allowlistCount, postageUsdc };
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

  async getInboxSettings(handle: string) {
    return this.emailEngine().getInboxSettings(handle);
  }

  async setInboxSettings(handle: string, patch: { postageUsdc?: string; autoApproveReplied?: boolean }) {
    return this.emailEngine().setInboxSettings(handle, patch);
  }

  async addAllowlistEntry(handle: string, entry: string) {
    const engine = this.emailEngine();
    engine.addAllowlistEntry(handle, entry, 'owner');
    return engine.listAllowlist(handle);
  }

  async recordOwnerReply(bondId: string, input: { text: string; signature?: string; signer?: string }) {
    return this.emailEngine().recordOwnerReply(bondId, input);
  }

  async getPostageReceipt(bondId: string, kind: 'payment' | 'refund') {
    return this.emailEngine().getPostageReceipt(bondId, kind);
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

  // ── Receipt batch anchor (POST /api/receipts/batch) ─────────────────
  // Reuses this DO's SQLite storage on the dedicated "receipt-batch-anchor" instance.

  private _receiptAnchorSchemaReady = false;

  private ensureReceiptAnchorSchema(): void {
    if (this._receiptAnchorSchemaReady) return;
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS receipt_batch_anchors (' +
      'batch_id TEXT PRIMARY KEY, agent_label TEXT NOT NULL, agent_palias TEXT NOT NULL, batch_hash TEXT NOT NULL, ' +
      'merkle_root TEXT NOT NULL, receipt_count INTEGER NOT NULL, total_amount_usd REAL NOT NULL, anchored_at TEXT NOT NULL, ' +
      'walrus_blob_id TEXT, batch_json TEXT NOT NULL)',
    );
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS idx_receipt_batch_anchors_agent ON receipt_batch_anchors (agent_label, anchored_at DESC)');
    this._receiptAnchorSchemaReady = true;
  }

  private receiptAnchorRow(row: Record<string, unknown>): AnchoredBatchRecord {
    const label = String(row.agent_label);
    const stealth = label.startsWith('stealth:');
    const storedPalias = String(row.agent_palias);
    return {
      batchId: String(row.batch_id),
      agentLabel: stealth ? '' : label,
      agentPalias: stealth ? '' : storedPalias,
      batchHash: String(row.batch_hash),
      merkleRoot: String(row.merkle_root),
      receiptCount: Number(row.receipt_count),
      totalAmountUsd: Number(row.total_amount_usd),
      anchoredAt: String(row.anchored_at),
      walrusBlobId: row.walrus_blob_id == null ? null : String(row.walrus_blob_id),
      batch: JSON.parse(String(row.batch_json)) as Record<string, unknown>,
      // Stealth batches reuse the existing columns: agent_label = "stealth:<stealth address>",
      // agent_palias = paliasCommitment (or ''). No schema change.
      ...(stealth ? {
        mode: 'stealth' as const,
        stealthAddress: label.slice('stealth:'.length),
        paliasCommitment: /^[0-9a-f]{64}$/.test(storedPalias) ? storedPalias : null,
      } : {}),
    };
  }

  async receiptAnchorGet(batchId: string): Promise<AnchoredBatchRecord | null> {
    this.ensureReceiptAnchorSchema();
    const rows = this.ctx.storage.sql.exec('SELECT * FROM receipt_batch_anchors WHERE batch_id = ?', batchId).toArray();
    return rows.length ? this.receiptAnchorRow(rows[0] as Record<string, unknown>) : null;
  }

  async receiptAnchorInsert(record: AnchoredBatchRecord): Promise<{ inserted: boolean; existing: AnchoredBatchRecord | null }> {
    this.ensureReceiptAnchorSchema();
    const existing = await this.receiptAnchorGet(record.batchId);
    if (existing) return { inserted: false, existing };
    this.ctx.storage.sql.exec(
      'INSERT INTO receipt_batch_anchors (batch_id, agent_label, agent_palias, batch_hash, merkle_root, receipt_count, total_amount_usd, anchored_at, walrus_blob_id, batch_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      record.batchId,
      record.mode === 'stealth' ? 'stealth:' + String(record.stealthAddress ?? '') : record.agentLabel,
      record.mode === 'stealth' ? (record.paliasCommitment ?? '') : record.agentPalias,
      record.batchHash, record.merkleRoot, record.receiptCount,
      record.totalAmountUsd, record.anchoredAt, record.walrusBlobId, JSON.stringify(record.batch),
    );
    return { inserted: true, existing: null };
  }

  async receiptAnchorSetWalrusBlobId(batchId: string, blobId: string): Promise<void> {
    this.ensureReceiptAnchorSchema();
    this.ctx.storage.sql.exec('UPDATE receipt_batch_anchors SET walrus_blob_id = ? WHERE batch_id = ?', blobId, batchId);
  }

  async receiptAnchorListByAgent(agentLabel: string, limit: number): Promise<AnchoredBatchRecord[]> {
    this.ensureReceiptAnchorSchema();
    const n = Math.min(Math.max(Math.floor(limit) || 1, 1), 50);
    const rows = this.ctx.storage.sql.exec(
      'SELECT * FROM receipt_batch_anchors WHERE agent_label = ? ORDER BY anchored_at DESC, batch_id DESC LIMIT ?',
      agentLabel, n,
    ).toArray();
    return rows.map((r) => this.receiptAnchorRow(r as Record<string, unknown>));
  }

  // ── Signed receipt windows (src/server/receipt-log.ts), on the 16 "receipt-log-<n>" instances ──

  private _receiptLog: ReceiptLogStore | null = null;
  private get receiptLog(): ReceiptLogStore { return (this._receiptLog ??= new ReceiptLogStore(this.ctx.storage.sql as never)); }
  async receiptLogAppend(label: string, e: LogEntry) { return this.receiptLog.append(label, e); }
  async receiptLogGet(label: string, seq: number) { return this.receiptLog.get(label, seq); }
  async receiptLogList(label: string, before: number) { return this.receiptLog.list(label, before); }

  // ── Agents approved by a human's passkey (src/server/agent-human.ts), on the "agent-humans" instance ──

  private _agentHumans: AgentHumanStore | null = null;
  private get agentHumans(): AgentHumanStore { return (this._agentHumans ??= new AgentHumanStore(this.ctx.storage.sql as never)); }
  async agentHumanAddRequest(r: HumanLinkRequest, nowIso: string) { return this.agentHumans.addRequest(r, nowIso); }
  async agentHumanGetRequest(linkId: string, nowIso: string) { return this.agentHumans.getRequest(linkId, nowIso); }
  async agentHumanGetPasskey(credentialId: string) { return this.agentHumans.getPasskey(credentialId); }
  async agentHumanApprove(i: { linkId: string; credentialId: string; publicKey: string; nowIso: string }) { return this.agentHumans.approve(i); }
  async agentHumanGetLink(label: string) { return this.agentHumans.getLink(label); }
  async agentHumanUnlink(label: string, approvedAt: string) { return this.agentHumans.unlink(label, approvedAt); }

  // ── Passkey-signed spend mandates, keyed by owner palias ("mandate:<owner>") plus "mandate-index" ──

  private _spendMandates: SpendMandateStore | null = null;
  private get spendMandates(): SpendMandateStore { return (this._spendMandates ??= new SpendMandateStore(this.ctx.storage.sql as never)); }
  private _mandateIndex: MandateIndexStore | null = null;
  private get mandateIndex(): MandateIndexStore { return (this._mandateIndex ??= new MandateIndexStore(this.ctx.storage.sql as never)); }
  async mandateGetPasskey(ownerLabel: string) { return this.spendMandates.getPasskey(ownerLabel); }
  async mandatePutPasskey(ownerLabel: string, credentialId: string, publicKey: string, nowIso: string) { return this.spendMandates.putPasskey(ownerLabel, credentialId, publicKey, nowIso); }
  async mandateNonceUsed(nonce: string) { return this.spendMandates.nonceUsed(nonce); }
  async mandateConsumeLoginNonce(nonce: string) { return this.spendMandates.consumeLoginNonce(nonce); }
  async mandateCreate(rec: SpendMandateRecord, nowIso: string) { return this.spendMandates.create(rec, nowIso); }
  async mandateListByOwner(ownerLabel: string) { return this.spendMandates.listByOwner(ownerLabel); }
  async mandateGet(mandateId: string) { return this.spendMandates.get(mandateId); }
  async mandateActiveForAgent(agentLabel: string) { return this.spendMandates.activeForAgent(agentLabel); }
  async mandateTicks(mandateId: string, sinceMs: number) { return this.spendMandates.ticks(mandateId, sinceMs); }
  async mandateRevoke(mandateId: string, ownerLabel: string, nowIso: string) { return this.spendMandates.revoke(mandateId, ownerLabel, nowIso); }
  async mandateRecordSpend(mandateId: string, amount: string, nowMs: number) { return this.spendMandates.recordSpend(mandateId, amount, nowMs); }
  async mandateLinkGrant(mandateId: string, grantId: string, nowIso: string) { return this.spendMandates.linkGrant(mandateId, grantId, nowIso); }
  async mandateGrantLink(mandateId: string) { return this.spendMandates.grantLink(mandateId); }
  async mandateUnlinkGrant(mandateId: string) { return this.spendMandates.unlinkGrant(mandateId); }
  async mandateIndexBind(agentLabel: string, ownerLabel: string, mandateId: string) { return this.mandateIndex.bind(agentLabel, ownerLabel, mandateId); }
  async mandateIndexLookup(agentLabel: string) { return this.mandateIndex.lookup(agentLabel); }
  async mandateIndexUnbind(agentLabel: string, mandateId: string) { return this.mandateIndex.unbind(agentLabel, mandateId); }

  // ── Ephemeral $-capped agent cards + passkey step-up (src/server/agent-card.ts) ──
  // Reuses this DO's SQLite storage on the dedicated "agent-cards" instance.
  // Every mutating method is fully synchronous, so each transition is atomic within the DO.

  private _agentCardSchemaReady = false;

  private ensureAgentCardSchema(): void {
    if (this._agentCardSchemaReady) return;
    const sql = this.ctx.storage.sql;
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_cards (' +
      'card_id TEXT PRIMARY KEY, owner_label TEXT NOT NULL, agent_label TEXT NOT NULL, max_per_tx_micro_usd TEXT NOT NULL, ' +
      'budget_micro_usd TEXT NOT NULL, step_up_threshold_micro_usd TEXT NOT NULL, spent_micro_usd TEXT NOT NULL, held_micro_usd TEXT NOT NULL, ' +
      'allowed_origins_json TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT, mint_json TEXT NOT NULL)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_agent_cards_agent ON agent_cards (agent_label)');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_card_step_ups (' +
      'step_up_id TEXT PRIMARY KEY, card_id TEXT NOT NULL, authorization_id TEXT NOT NULL, amount_micro_usd TEXT NOT NULL, ' +
      'payee TEXT NOT NULL, origin TEXT NOT NULL, request_hash TEXT NOT NULL, status TEXT NOT NULL, expires_at TEXT NOT NULL, ' +
      'created_at TEXT NOT NULL, decided_at TEXT)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_agent_card_step_ups_card ON agent_card_step_ups (card_id, status)');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_card_authorizations (' +
      'card_id TEXT NOT NULL, nonce TEXT NOT NULL, authorization_id TEXT NOT NULL, request_digest TEXT NOT NULL, amount_micro_usd TEXT NOT NULL, ' +
      'status TEXT NOT NULL, step_up_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY (card_id, nonce))',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_card_loss_limits (' +
      'card_id TEXT PRIMARY KEY, hourly_cap TEXT, daily_cap TEXT, per_merchant_cap TEXT, velocity_window_seconds INTEGER, ' +
      'velocity_max_count INTEGER, velocity_max_micro_usd TEXT, frozen INTEGER NOT NULL, freeze_reason TEXT, freeze_detail_json TEXT, ' +
      'frozen_at TEXT, reset_at_ms INTEGER, updated_at TEXT NOT NULL)',
    );
    sql.exec(
      'CREATE TABLE IF NOT EXISTS agent_card_loss_events (' +
      'authorization_id TEXT PRIMARY KEY, card_id TEXT NOT NULL, merchant TEXT NOT NULL, amount_micro_usd TEXT NOT NULL, ' +
      'counted INTEGER NOT NULL, created_at_ms INTEGER NOT NULL)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_agent_card_loss_events_card ON agent_card_loss_events (card_id, created_at_ms)');
    sql.exec(
      'CREATE TABLE IF NOT EXISTS recourse_disputes (' +
      'dispute_id TEXT PRIMARY KEY, agent_label TEXT NOT NULL, claimant_label TEXT NOT NULL, owner_label TEXT NOT NULL, card_id TEXT, ' +
      'reason_code TEXT NOT NULL, disputed_micro_usd TEXT NOT NULL, tx_digest TEXT NOT NULL, merchant TEXT, evidence_kind TEXT NOT NULL, ' +
      'evidence_hash TEXT NOT NULL, evidence_ref TEXT NOT NULL, evidence_signer TEXT NOT NULL, payment_at TEXT, refund_window_ends_at TEXT NOT NULL, ' +
      'status TEXT NOT NULL, authorization_id TEXT, refund_tx_digest TEXT, rejection_reason TEXT, resolution_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS idx_recourse_disputes_agent ON recourse_disputes (agent_label, created_at)');
    sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_recourse_disputes_payment ON recourse_disputes (agent_label, tx_digest)');
    sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_recourse_disputes_refund ON recourse_disputes (refund_tx_digest) WHERE refund_tx_digest IS NOT NULL');
    sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_recourse_disputes_spend ON recourse_disputes (authorization_id) WHERE authorization_id IS NOT NULL');
    this._agentCardSchemaReady = true;
  }

  // ── rolling loss-limit circuit breakers + recourse disputes (passki-agent-recourse/v1) ──

  private lossPolicyLoad(cardId: string): LossLimitPolicy | null {
    const rows = this.ctx.storage.sql.exec('SELECT * FROM agent_card_loss_limits WHERE card_id = ?', cardId).toArray();
    if (!rows.length) return null;
    const r = rows[0] as Record<string, unknown>;
    const num = (v: unknown) => (v == null ? null : Number(v));
    return {
      cardId: String(r.card_id),
      hourlyCapMicroUsd: num(r.hourly_cap), dailyCapMicroUsd: num(r.daily_cap), perMerchantCapMicroUsd: num(r.per_merchant_cap),
      velocityWindowSeconds: num(r.velocity_window_seconds), velocityMaxCount: num(r.velocity_max_count), velocityMaxMicroUsd: num(r.velocity_max_micro_usd),
      frozen: Number(r.frozen) === 1,
      freezeReason: r.freeze_reason == null ? null : String(r.freeze_reason),
      freezeDetail: r.freeze_detail_json == null ? null : JSON.parse(String(r.freeze_detail_json)) as Record<string, unknown>,
      frozenAt: r.frozen_at == null ? null : String(r.frozen_at),
      resetAtMs: num(r.reset_at_ms),
      updatedAt: String(r.updated_at),
    };
  }

  private lossPolicySave(p: LossLimitPolicy): void {
    const t = (v: number | null) => (v == null ? null : String(v));
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO agent_card_loss_limits (card_id, hourly_cap, daily_cap, per_merchant_cap, velocity_window_seconds, velocity_max_count, ' +
      'velocity_max_micro_usd, frozen, freeze_reason, freeze_detail_json, frozen_at, reset_at_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      p.cardId, t(p.hourlyCapMicroUsd), t(p.dailyCapMicroUsd), t(p.perMerchantCapMicroUsd), p.velocityWindowSeconds, p.velocityMaxCount, t(p.velocityMaxMicroUsd),
      p.frozen ? 1 : 0, p.freezeReason, p.freezeDetail == null ? null : JSON.stringify(p.freezeDetail), p.frozenAt, p.resetAtMs, p.updatedAt,
    );
  }

  /** Same rules as windowTotals() and merchantTotals(), summed in SQL so a busy card never loads its events. */
  private lossTotals(p: LossLimitPolicy, nowMs: number, merchant: string | null): WindowTotals {
    const amt = 'CAST(amount_micro_usd AS INTEGER)';
    const hour = nowMs - 3_600_000;
    const vel = p.velocityWindowSeconds == null ? nowMs : nowMs - p.velocityWindowSeconds * 1000;
    const r = this.ctx.storage.sql.exec(
      `SELECT COALESCE(SUM(${amt}), 0) AS d, COALESCE(SUM(CASE WHEN created_at_ms > ? THEN ${amt} END), 0) AS h, ` +
      `COALESCE(SUM(CASE WHEN merchant = ? THEN ${amt} END), 0) AS m, COALESCE(SUM(CASE WHEN created_at_ms > ? THEN ${amt} END), 0) AS v, ` +
      'COUNT(CASE WHEN created_at_ms > ? THEN 1 END) AS n FROM agent_card_loss_events ' +
      'WHERE card_id = ? AND counted = 1 AND created_at_ms > ? AND created_at_ms <= ? AND created_at_ms >= ?',
      hour, merchant === null ? null : merchantKey(merchant), vel, vel, p.cardId, nowMs - 86_400_000, nowMs, p.resetAtMs ?? 0,
    ).toArray()[0] as Record<string, unknown>;
    return { hourlyMicroUsd: Number(r.h), dailyMicroUsd: Number(r.d), merchantMicroUsd: Number(r.m), velocityMicroUsd: Number(r.v), velocityCount: Number(r.n) };
  }

  private lossEventRelease(authorizationId: string): void {
    this.ctx.storage.sql.exec('UPDATE agent_card_loss_events SET counted = 0 WHERE authorization_id = ?', authorizationId);
  }

  /** Mirrors checkLossLimits() in agent-card.ts; runs synchronously inside the authorize DO call. */
  private lossLimitCheck(cardId: string, merchant: string, amountMicroUsd: number, nowMs: number): ReturnType<typeof frozenOutcome> | null {
    const p = this.lossPolicyLoad(cardId);
    if (!p) return null;
    if (p.frozen) return frozenOutcome(p);
    const t = addSpend(p, this.lossTotals(p, nowMs, merchant), amountMicroUsd);
    const trip = evaluateLossLimits(p, t, merchant);
    if (!trip) return null;
    const iso = new Date(nowMs).toISOString();
    p.frozen = true;
    p.freezeReason = trip.reason;
    p.freezeDetail = { ...trip.detail, attemptedUsd: microUsdToUsdString(amountMicroUsd) };
    p.frozenAt = iso;
    p.updatedAt = iso;
    this.lossPolicySave(p);
    return frozenOutcome(p);
  }

  async agentCardIsFrozen(cardId: string): Promise<boolean> {
    this.ensureAgentCardSchema();
    return !!this.lossPolicyLoad(cardId)?.frozen;
  }

  async recoursePolicyGet(cardId: string, nowMs: number): Promise<{ policy: LossLimitPolicy | null; totals: WindowTotals; merchants: MerchantTotal[] }> {
    this.ensureAgentCardSchema();
    const policy = this.lossPolicyLoad(cardId);
    const p = policy ?? emptyLossLimitPolicy(cardId, nowMs);
    const merchants = this.ctx.storage.sql.exec(
      'SELECT merchant, SUM(CAST(amount_micro_usd AS INTEGER)) AS total FROM agent_card_loss_events ' +
      'WHERE card_id = ? AND counted = 1 AND created_at_ms > ? AND created_at_ms <= ? AND created_at_ms >= ? GROUP BY merchant ORDER BY total DESC LIMIT 50',
      cardId, nowMs - 86_400_000, nowMs, p.resetAtMs ?? 0,
    ).toArray().map((x) => { const r = x as Record<string, unknown>; return { merchant: String(r.merchant), microUsd: Number(r.total) }; });
    return { policy, totals: this.lossTotals(p, nowMs, null), merchants };
  }

  async recoursePolicyConfigure(cardId: string, cfg: LossLimitConfig, nowMs: number): Promise<LossLimitPolicy> {
    this.ensureAgentCardSchema();
    const p = this.lossPolicyLoad(cardId) ?? emptyLossLimitPolicy(cardId, nowMs);
    for (const k of ['hourlyCapMicroUsd', 'dailyCapMicroUsd', 'perMerchantCapMicroUsd', 'velocityWindowSeconds', 'velocityMaxCount', 'velocityMaxMicroUsd'] as const) {
      if (cfg[k] !== undefined) p[k] = cfg[k] as number | null;
    }
    if (p.velocityWindowSeconds == null) { p.velocityMaxCount = null; p.velocityMaxMicroUsd = null; }
    p.updatedAt = new Date(nowMs).toISOString();
    this.lossPolicySave(p);
    return p;
  }

  async recoursePolicySetFrozen(cardId: string, frozen: boolean, reason: string | null, nowMs: number): Promise<LossLimitPolicy> {
    this.ensureAgentCardSchema();
    const p = this.lossPolicyLoad(cardId) ?? emptyLossLimitPolicy(cardId, nowMs);
    const iso = new Date(nowMs).toISOString();
    if (frozen) { p.frozen = true; p.freezeReason = reason ?? 'owner_freeze'; p.freezeDetail = null; p.frozenAt = iso; }
    else {
      p.frozen = false; p.freezeReason = null; p.freezeDetail = null; p.frozenAt = null; p.resetAtMs = nowMs;
      // Owner unfreeze resets the rolling windows, including exposure recorded in the same millisecond.
      this.ctx.storage.sql.exec('UPDATE agent_card_loss_events SET counted = 0 WHERE card_id = ?', cardId);
    }
    p.updatedAt = iso;
    this.lossPolicySave(p);
    return p;
  }

  private disputeRow(row: Record<string, unknown>): DisputeRecord {
    const s = (v: unknown) => (v == null ? null : String(v));
    return {
      disputeId: String(row.dispute_id), agentLabel: String(row.agent_label), claimantLabel: String(row.claimant_label), ownerLabel: String(row.owner_label),
      cardId: s(row.card_id), authorizationId: s(row.authorization_id), reasonCode: String(row.reason_code) as DisputeRecord['reasonCode'], disputedMicroUsd: Number(row.disputed_micro_usd),
      txDigest: String(row.tx_digest), merchant: s(row.merchant), evidenceKind: String(row.evidence_kind) as DisputeRecord['evidenceKind'],
      evidenceHash: String(row.evidence_hash), evidenceRef: String(row.evidence_ref), evidenceSignerAddress: String(row.evidence_signer),
      paymentAt: s(row.payment_at), refundWindowEndsAt: String(row.refund_window_ends_at), status: String(row.status) as DisputeRecord['status'],
      refundTxDigest: s(row.refund_tx_digest), rejectionReason: s(row.rejection_reason), resolutionNote: s(row.resolution_note),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at), resolvedAt: s(row.resolved_at),
    };
  }

  private disputeLoad(id: string): DisputeRecord | null {
    const rows = this.ctx.storage.sql.exec('SELECT * FROM recourse_disputes WHERE dispute_id = ?', id).toArray();
    return rows.length ? this.disputeRow(rows[0] as Record<string, unknown>) : null;
  }

  /** Undisputed approved spends to this payee of at least this amount around paidAtMs, latest first. */
  async recourseFindApprovedSpend(cardId: string, payee: string, minMicroUsd: number, paidAtMs: number): Promise<string[]> {
    this.ensureAgentCardSchema();
    return this.ctx.storage.sql.exec(
      'SELECT e.authorization_id AS id FROM agent_card_loss_events e JOIN agent_card_authorizations a ON a.authorization_id = e.authorization_id AND a.card_id = e.card_id ' +
      'LEFT JOIN agent_card_step_ups s ON s.step_up_id = a.step_up_id ' +
      'WHERE e.card_id = ? AND e.created_at_ms >= ? AND e.created_at_ms <= ? AND e.merchant = ? AND CAST(e.amount_micro_usd AS INTEGER) >= ? ' +
      "AND (a.status = 'approved' OR s.status = 'approved') " +
      'AND NOT EXISTS (SELECT 1 FROM recourse_disputes d WHERE d.authorization_id = e.authorization_id) ORDER BY e.created_at_ms DESC LIMIT 1',
      cardId, paidAtMs - SPEND_MATCH_AFTER_MS, paidAtMs + SPEND_MATCH_BEFORE_MS, merchantKey(payee), minMicroUsd,
    ).toArray().map((r) => String((r as Record<string, unknown>).id));
  }

  async recourseDisputeInsert(d: DisputeRecord): Promise<{ inserted: boolean; reason?: DisputeInsertRefusal }> {
    this.ensureAgentCardSchema();
    if (this.disputeLoad(d.disputeId)) return { inserted: false, reason: 'dispute_id_exists' };
    if (this.ctx.storage.sql.exec('SELECT 1 FROM recourse_disputes WHERE agent_label = ? AND tx_digest = ?', d.agentLabel, d.txDigest).toArray().length) {
      return { inserted: false, reason: 'payment_already_disputed' };
    }
    if (d.authorizationId && this.ctx.storage.sql.exec('SELECT 1 FROM recourse_disputes WHERE authorization_id = ?', d.authorizationId).toArray().length) {
      return { inserted: false, reason: 'spend_already_disputed' };
    }
    this.ctx.storage.sql.exec(
      'INSERT INTO recourse_disputes (dispute_id, agent_label, claimant_label, owner_label, card_id, reason_code, disputed_micro_usd, tx_digest, merchant, ' +
      'evidence_kind, evidence_hash, evidence_ref, evidence_signer, payment_at, refund_window_ends_at, status, authorization_id, refund_tx_digest, rejection_reason, resolution_note, created_at, updated_at, resolved_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      d.disputeId, d.agentLabel, d.claimantLabel, d.ownerLabel, d.cardId, d.reasonCode, String(d.disputedMicroUsd), d.txDigest, d.merchant,
      d.evidenceKind, d.evidenceHash, d.evidenceRef, d.evidenceSignerAddress, d.paymentAt, d.refundWindowEndsAt, d.status, d.authorizationId, d.refundTxDigest,
      d.rejectionReason, d.resolutionNote, d.createdAt, d.updatedAt, d.resolvedAt,
    );
    return { inserted: true };
  }

  async recourseDisputeGet(id: string): Promise<DisputeRecord | null> {
    this.ensureAgentCardSchema();
    return this.disputeLoad(id);
  }

  async recourseDisputeListByAgent(label: string, limit: number): Promise<DisputeRecord[]> {
    this.ensureAgentCardSchema();
    return this.ctx.storage.sql.exec('SELECT * FROM recourse_disputes WHERE agent_label = ? ORDER BY created_at DESC LIMIT ?', label, limit)
      .toArray().map((r) => this.disputeRow(r as Record<string, unknown>));
  }

  async recourseDisputeResolve(id: string, i: Parameters<RecourseStore['resolveDispute']>[1]): Promise<RecourseOutcome<{ dispute: DisputeRecord; idempotent: boolean }>> {
    this.ensureAgentCardSchema();
    const d = this.disputeLoad(id);
    if (!d) return { ok: false, status: 404, error: 'dispute not found', reason: 'not_found' };
    const r = applyResolution(d, i);
    if (!r.ok) return r;
    const n = r.value.dispute;
    if (n.refundTxDigest && this.ctx.storage.sql.exec('SELECT 1 FROM recourse_disputes WHERE refund_tx_digest = ? AND dispute_id <> ?', n.refundTxDigest, id).toArray().length) {
      return refundAlreadyUsed();
    }
    this.ctx.storage.sql.exec(
      'UPDATE recourse_disputes SET status = ?, refund_tx_digest = ?, rejection_reason = ?, resolution_note = ?, updated_at = ?, resolved_at = ? WHERE dispute_id = ?',
      n.status, n.refundTxDigest, n.rejectionReason, n.resolutionNote, n.updatedAt, n.resolvedAt, id,
    );
    return r;
  }

  private agentCardRow(row: Record<string, unknown>): AgentCardRecord {
    return {
      cardId: String(row.card_id),
      ownerLabel: String(row.owner_label),
      agentLabel: String(row.agent_label),
      maxPerTxMicroUsd: Number(row.max_per_tx_micro_usd),
      budgetMicroUsd: Number(row.budget_micro_usd),
      stepUpThresholdMicroUsd: Number(row.step_up_threshold_micro_usd),
      spentMicroUsd: Number(row.spent_micro_usd),
      heldMicroUsd: Number(row.held_micro_usd),
      allowedOrigins: JSON.parse(String(row.allowed_origins_json)) as string[],
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at == null ? null : String(row.revoked_at),
      mintJson: String(row.mint_json),
    };
  }

  private stepUpRow(row: Record<string, unknown>): StepUpRecord {
    return {
      stepUpId: String(row.step_up_id),
      cardId: String(row.card_id),
      authorizationId: String(row.authorization_id),
      amountMicroUsd: Number(row.amount_micro_usd),
      payee: String(row.payee),
      origin: String(row.origin),
      requestHash: String(row.request_hash),
      status: String(row.status) as StepUpRecord['status'],
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
      decidedAt: row.decided_at == null ? null : String(row.decided_at),
    };
  }

  private authRow(row: Record<string, unknown>): AuthorizationRecord {
    return {
      authorizationId: String(row.authorization_id),
      cardId: String(row.card_id),
      nonce: String(row.nonce),
      requestDigest: String(row.request_digest),
      amountMicroUsd: Number(row.amount_micro_usd),
      status: String(row.status) as AuthorizationRecord['status'],
      stepUpId: row.step_up_id == null ? null : String(row.step_up_id),
      createdAt: String(row.created_at),
    };
  }

  private agentCardLoad(cardId: string): AgentCardRecord | null {
    const rows = this.ctx.storage.sql.exec('SELECT * FROM agent_cards WHERE card_id = ?', cardId).toArray();
    return rows.length ? this.agentCardRow(rows[0] as Record<string, unknown>) : null;
  }

  private agentCardSaveMoney(card: AgentCardRecord): void {
    this.ctx.storage.sql.exec('UPDATE agent_cards SET spent_micro_usd = ?, held_micro_usd = ? WHERE card_id = ?',
      String(card.spentMicroUsd), String(card.heldMicroUsd), card.cardId);
  }

  /** Lazily expire pending step-ups past their TTL, releasing their held budget. */
  private agentCardExpireStepUps(card: AgentCardRecord, nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.ctx.storage.sql.exec(
      "SELECT * FROM agent_card_step_ups WHERE card_id = ? AND status = 'pending' AND expires_at <= ?", card.cardId, nowIso,
    ).toArray();
    for (const r of rows) {
      const s = this.stepUpRow(r as Record<string, unknown>);
      this.ctx.storage.sql.exec("UPDATE agent_card_step_ups SET status = 'expired', decided_at = ? WHERE step_up_id = ? AND status = 'pending'", nowIso, s.stepUpId);
      card.heldMicroUsd -= s.amountMicroUsd;
      this.lossEventRelease(s.authorizationId);
    }
    if (rows.length) this.agentCardSaveMoney(card);
  }

  async agentCardGet(cardId: string): Promise<AgentCardRecord | null> {
    this.ensureAgentCardSchema();
    return this.agentCardLoad(cardId);
  }

  async agentCardInsert(record: AgentCardRecord): Promise<{ inserted: boolean }> {
    this.ensureAgentCardSchema();
    const sql = this.ctx.storage.sql;
    if (this.agentCardLoad(record.cardId)) return { inserted: false };
    const live = sql.exec(
      'SELECT COUNT(*) AS n FROM agent_cards WHERE agent_label = ? AND revoked_at IS NULL AND expires_at > ?', record.agentLabel, record.createdAt,
    ).toArray();
    if (Number((live[0] as Record<string, unknown> | undefined)?.n ?? 0) >= AGENT_CARD_MAX_PER_AGENT) return { inserted: false };
    sql.exec(
      'INSERT INTO agent_cards (card_id, owner_label, agent_label, max_per_tx_micro_usd, budget_micro_usd, step_up_threshold_micro_usd, spent_micro_usd, held_micro_usd, allowed_origins_json, expires_at, created_at, revoked_at, mint_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      record.cardId, record.ownerLabel, record.agentLabel, String(record.maxPerTxMicroUsd), String(record.budgetMicroUsd),
      String(record.stepUpThresholdMicroUsd), String(record.spentMicroUsd), String(record.heldMicroUsd), JSON.stringify(record.allowedOrigins),
      record.expiresAt, record.createdAt, record.revokedAt, record.mintJson,
    );
    return { inserted: true };
  }

  async agentCardRevoke(cardId: string, nowIso: string): Promise<StoreOutcome<AgentCardRecord>> {
    this.ensureAgentCardSchema();
    const sql = this.ctx.storage.sql;
    const card = this.agentCardLoad(cardId);
    if (!card) return { ok: false, status: 404, error: 'agent card not found', reason: 'not_found' };
    if (!card.revokedAt) {
      sql.exec('UPDATE agent_cards SET revoked_at = ? WHERE card_id = ? AND revoked_at IS NULL', nowIso, cardId);
      const pending = sql.exec("SELECT * FROM agent_card_step_ups WHERE card_id = ? AND status = 'pending'", cardId).toArray();
      for (const r of pending) {
        const s = this.stepUpRow(r as Record<string, unknown>);
        sql.exec("UPDATE agent_card_step_ups SET status = 'rejected', decided_at = ? WHERE step_up_id = ? AND status = 'pending'", nowIso, s.stepUpId);
        card.heldMicroUsd -= s.amountMicroUsd;
        this.lossEventRelease(s.authorizationId);
      }
      if (pending.length) this.agentCardSaveMoney(card);
      card.revokedAt = nowIso;
    }
    return { ok: true, value: card };
  }

  async agentCardAuthorize(i: {
    cardId: string; agentLabel: string; nonce: string; requestDigest: string; amountMicroUsd: number;
    payee: string; origin: string; requestHash: string; nowMs: number; authorizationId: string; stepUpId: string;
  }): Promise<StoreOutcome<{ replay: boolean; authorization: AuthorizationRecord; stepUp: StepUpRecord | null; card: AgentCardRecord }>> {
    this.ensureAgentCardSchema();
    const sql = this.ctx.storage.sql;
    const c = this.agentCardLoad(i.cardId);
    if (!c) return { ok: false, status: 404, error: 'agent card not found', reason: 'not_found' };
    this.agentCardExpireStepUps(c, i.nowMs);
    const priorRows = sql.exec('SELECT * FROM agent_card_authorizations WHERE card_id = ? AND nonce = ?', i.cardId, i.nonce).toArray();
    if (priorRows.length) {
      const prior = this.authRow(priorRows[0] as Record<string, unknown>);
      if (prior.requestDigest !== i.requestDigest) return { ok: false, status: 409, error: 'nonce already used with a different request', reason: 'nonce_reuse' };
      let su: StepUpRecord | null = null;
      if (prior.stepUpId) {
        const sr = sql.exec('SELECT * FROM agent_card_step_ups WHERE step_up_id = ?', prior.stepUpId).toArray();
        su = sr.length ? this.stepUpRow(sr[0] as Record<string, unknown>) : null;
      }
      return { ok: true, value: { replay: true, authorization: prior, stepUp: su, card: c } };
    }
    if (c.agentLabel !== i.agentLabel) return { ok: false, status: 403, error: 'agentPalias is not the agent this card was issued to', reason: 'agent_mismatch' };
    const st = cardStatus(c, i.nowMs);
    if (st !== 'active') return { ok: false, status: 403, error: 'agent card is ' + st, reason: 'card_' + st };
    if (!c.allowedOrigins.includes(i.origin)) return { ok: false, status: 403, error: 'origin is not allowed by this card', reason: 'origin_not_allowed' };
    if (i.amountMicroUsd > c.maxPerTxMicroUsd) return { ok: false, status: 403, error: 'amount exceeds the per-transaction cap', reason: 'per_tx_cap_exceeded' };
    if (c.spentMicroUsd + c.heldMicroUsd + i.amountMicroUsd > c.budgetMicroUsd) return { ok: false, status: 403, error: 'amount exceeds the remaining card budget', reason: 'budget_exceeded' };
    const frozen = this.lossLimitCheck(c.cardId, i.payee, i.amountMicroUsd, i.nowMs);
    if (frozen) return frozen;
    const nowIso = new Date(i.nowMs).toISOString();
    let stepUp: StepUpRecord | null = null;
    let auth: AuthorizationRecord;
    if (i.amountMicroUsd <= c.stepUpThresholdMicroUsd) {
      c.spentMicroUsd += i.amountMicroUsd;
      auth = { authorizationId: i.authorizationId, cardId: c.cardId, nonce: i.nonce, requestDigest: i.requestDigest, amountMicroUsd: i.amountMicroUsd, status: 'approved', stepUpId: null, createdAt: nowIso };
    } else {
      const ttlEnd = Math.min(i.nowMs + AGENT_CARD_STEP_UP_TTL_MS, Date.parse(c.expiresAt));
      c.heldMicroUsd += i.amountMicroUsd;
      stepUp = { stepUpId: i.stepUpId, cardId: c.cardId, authorizationId: i.authorizationId, amountMicroUsd: i.amountMicroUsd, payee: i.payee, origin: i.origin, requestHash: i.requestHash, status: 'pending', expiresAt: new Date(ttlEnd).toISOString(), createdAt: nowIso, decidedAt: null };
      sql.exec(
        'INSERT INTO agent_card_step_ups (step_up_id, card_id, authorization_id, amount_micro_usd, payee, origin, request_hash, status, expires_at, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        stepUp.stepUpId, stepUp.cardId, stepUp.authorizationId, String(stepUp.amountMicroUsd), stepUp.payee, stepUp.origin, stepUp.requestHash, stepUp.status, stepUp.expiresAt, stepUp.createdAt, null,
      );
      auth = { authorizationId: i.authorizationId, cardId: c.cardId, nonce: i.nonce, requestDigest: i.requestDigest, amountMicroUsd: i.amountMicroUsd, status: 'step_up_pending', stepUpId: stepUp.stepUpId, createdAt: nowIso };
    }
    this.agentCardSaveMoney(c);
    sql.exec(
      'INSERT INTO agent_card_authorizations (card_id, nonce, authorization_id, request_digest, amount_micro_usd, status, step_up_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      auth.cardId, auth.nonce, auth.authorizationId, auth.requestDigest, String(auth.amountMicroUsd), auth.status, auth.stepUpId, auth.createdAt,
    );
    sql.exec(
      'INSERT OR REPLACE INTO agent_card_loss_events (authorization_id, card_id, merchant, amount_micro_usd, counted, created_at_ms) VALUES (?, ?, ?, ?, 1, ?)',
      auth.authorizationId, c.cardId, merchantKey(i.payee), String(i.amountMicroUsd), i.nowMs,
    );
    return { ok: true, value: { replay: false, authorization: auth, stepUp, card: c } };
  }

  async agentCardStepUpGet(stepUpId: string, nowMs: number): Promise<{ stepUp: StepUpRecord; card: AgentCardRecord } | null> {
    this.ensureAgentCardSchema();
    const sr = this.ctx.storage.sql.exec('SELECT * FROM agent_card_step_ups WHERE step_up_id = ?', stepUpId).toArray();
    if (!sr.length) return null;
    let s = this.stepUpRow(sr[0] as Record<string, unknown>);
    const c = this.agentCardLoad(s.cardId);
    if (!c) return null;
    this.agentCardExpireStepUps(c, nowMs);
    const again = this.ctx.storage.sql.exec('SELECT * FROM agent_card_step_ups WHERE step_up_id = ?', stepUpId).toArray();
    s = this.stepUpRow(again[0] as Record<string, unknown>);
    return { stepUp: s, card: c };
  }

  async agentCardStepUpDecide(i: {
    stepUpId: string; decision: 'approve' | 'reject'; amountMicroUsd: number; payee: string; origin: string; requestHash: string; cardId: string; nowMs: number;
  }): Promise<StoreOutcome<{ stepUp: StepUpRecord; card: AgentCardRecord; idempotent: boolean }>> {
    this.ensureAgentCardSchema();
    const sql = this.ctx.storage.sql;
    const sr = sql.exec('SELECT * FROM agent_card_step_ups WHERE step_up_id = ?', i.stepUpId).toArray();
    if (!sr.length) return { ok: false, status: 404, error: 'step-up request not found', reason: 'not_found' };
    const s = this.stepUpRow(sr[0] as Record<string, unknown>);
    const c = this.agentCardLoad(s.cardId);
    if (!c) return { ok: false, status: 404, error: 'agent card not found', reason: 'not_found' };
    this.agentCardExpireStepUps(c, i.nowMs);
    const fresh = this.stepUpRow(sql.exec('SELECT * FROM agent_card_step_ups WHERE step_up_id = ?', i.stepUpId).toArray()[0] as Record<string, unknown>);
    if (fresh.cardId !== i.cardId || fresh.amountMicroUsd !== i.amountMicroUsd || fresh.payee !== i.payee || fresh.origin !== i.origin || fresh.requestHash !== i.requestHash) {
      return { ok: false, status: 409, error: 'signed step-up fields do not match the pending request', reason: 'step_up_mismatch' };
    }
    const want = i.decision === 'approve' ? 'approved' : 'rejected';
    if (fresh.status === want) return { ok: true, value: { stepUp: fresh, card: c, idempotent: true } };
    if (fresh.status !== 'pending') return { ok: false, status: 409, error: 'step-up request is already ' + fresh.status, reason: 'step_up_' + fresh.status };
    const nowIso = new Date(i.nowMs).toISOString();
    if (i.decision === 'approve') {
      const st = cardStatus(c, i.nowMs);
      if (st !== 'active') return { ok: false, status: 403, error: 'agent card is ' + st, reason: 'card_' + st };
      const pol = this.lossPolicyLoad(c.cardId);
      if (pol?.frozen) return frozenOutcome(pol);
      c.heldMicroUsd -= fresh.amountMicroUsd;
      c.spentMicroUsd += fresh.amountMicroUsd;
      fresh.status = 'approved';
      // Counts from the approval, even when an unfreeze cleared the windows while it was pending.
      sql.exec('UPDATE agent_card_loss_events SET counted = 1, created_at_ms = ? WHERE authorization_id = ?', i.nowMs, fresh.authorizationId);
    } else {
      c.heldMicroUsd -= fresh.amountMicroUsd;
      fresh.status = 'rejected';
      this.lossEventRelease(fresh.authorizationId);
    }
    fresh.decidedAt = nowIso;
    this.agentCardSaveMoney(c);
    sql.exec('UPDATE agent_card_step_ups SET status = ?, decided_at = ? WHERE step_up_id = ?', fresh.status, nowIso, fresh.stepUpId);
    return { ok: true, value: { stepUp: fresh, card: c, idempotent: false } };
  }

  // ── Web Bot Auth Ed25519 directory (public keys only) ───────────────
  // Dedicated "web-bot-auth-directory" instance. Workers never store private keys.

  private _webBotAuthSchemaReady = false;

  private ensureWebBotAuthSchema(): void {
    if (this._webBotAuthSchemaReady) return;
    this.ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS web_bot_auth_keys (' +
      'kid TEXT PRIMARY KEY, palias TEXT NOT NULL, x TEXT NOT NULL, created_at TEXT NOT NULL)',
    );
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS idx_web_bot_auth_keys_palias ON web_bot_auth_keys (palias)');
    this._webBotAuthSchemaReady = true;
  }

  async webBotAuthListKeys(): Promise<Array<{ kid: string; palias: string; x: string }>> {
    this.ensureWebBotAuthSchema();
    return this.ctx.storage.sql.exec('SELECT kid, palias, x FROM web_bot_auth_keys ORDER BY created_at ASC LIMIT 32').toArray()
      .map((row) => ({ kid: String(row.kid), palias: String(row.palias), x: String(row.x) }));
  }

  async webBotAuthRegisterKey(i: { kid: string; palias: string; x: string }): Promise<{ ok: true } | { ok: false; error: string }> {
    this.ensureWebBotAuthSchema();
    if (!/^[A-Za-z0-9_-]{43}$/.test(i.kid) || !/^[A-Za-z0-9_-]{43}$/.test(i.x)) return { ok: false, error: 'invalid Ed25519 public key' };
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.passki\.eth$/.test(i.palias)) return { ok: false, error: 'invalid palias' };
    const existing = this.ctx.storage.sql.exec('SELECT kid FROM web_bot_auth_keys WHERE kid = ?', i.kid).toArray();
    if (existing.length) {
      this.ctx.storage.sql.exec('UPDATE web_bot_auth_keys SET palias = ?, x = ? WHERE kid = ?', i.palias, i.x, i.kid);
      return { ok: true };
    }
    const count = this.ctx.storage.sql.exec('SELECT COUNT(*) AS n FROM web_bot_auth_keys').toArray()[0] as { n?: number } | undefined;
    if (Number(count?.n ?? 0) >= 32) return { ok: false, error: 'directory is full' };
    this.ctx.storage.sql.exec(
      'INSERT INTO web_bot_auth_keys (kid, palias, x, created_at) VALUES (?, ?, ?, ?)',
      i.kid, i.palias, i.x, new Date().toISOString(),
    );
    return { ok: true };
  }

  // ── Verified-human retention (src/server/shows-retention.ts), instance "shows-retention" ──

  private _shows: SqlShowsStore | null = null;
  private shows(): SqlShowsStore {
    if (!this._shows) this._shows = new SqlShowsStore(this.ctx.storage.sql as unknown as ShowsSqlStorageLike);
    return this._shows;
  }
  async showsEnsureDemo(demo: SeriesRecord): Promise<void> { return this.shows().ensureDemo(demo); }
  async showsPutSeries(series: SeriesRecord): Promise<{ inserted: boolean }> { return this.shows().putSeries(series); }
  async showsGetSeries(id: string): Promise<SeriesRecord | null> { return this.shows().getSeries(id); }
  async showsListSeries(): Promise<SeriesRecord[]> { return this.shows().listSeries(); }
  async showsRecordView(view: ViewRecord): Promise<{ counted: boolean }> { return this.shows().recordView(view); }
  async showsListViews(seriesId: string): Promise<ViewRecord[]> { return this.shows().listViews(seriesId); }
  async showsHitRate(palias: string, now: number, windowMs: number, limit: number): Promise<boolean> {
    return this.shows().hitRate(palias, now, windowMs, limit);
  }
  async showsConsumeDigest(digest: string): Promise<boolean> { return this.shows().consumeDigest(digest); }
  async showsPutReceipt(row: StoredRetentionReceipt): Promise<void> { return this.shows().putReceipt(row); }
  async showsGetReceipt(seriesId: string): Promise<StoredRetentionReceipt | null> { return this.shows().getReceipt(seriesId); }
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
