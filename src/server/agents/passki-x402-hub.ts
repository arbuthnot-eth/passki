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
  type OAuthPkceStateRecord,
  type SqlStorageLike as EnsSqlStorageLike,
} from './ens-subnames.js';
import {
  PasskiAliasVaultStore,
  type AliasVaultIkaAddresses,
  type AliasVaultRecord,
  type SqlStorageLike as AliasSqlStorageLike,
} from './alias-vault.js';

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
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().claimViaPasski(params);
  }

  async ensUpdateRecords(params: {
    parent?: string;
    label: string;
    ownerSui: string;
    chains?: Partial<EnsSubnameChains>;
    texts?: Partial<EnsSubnameTexts>;
  }): Promise<EnsSubnameRecord> {
    return this.ensSubnames().updateRecords(params);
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
