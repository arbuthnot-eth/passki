/**
 * Passki Paid Inbox & Keyless Agent Spend Approval Engine.
 *
 * Combines:
 *   1. Unified `<handle>@passki.xyz` identity mapping (`alice@passki.xyz` ↔ `alice.sui` ↔ `alice.passki.xyz`)
 *   2. Cloudflare Workers Email Service (`email()`, `env.EMAIL.send()`) and Agents SDK (`onEmail()`, `replyToEmail()`)
 *   3. SQLite-backed `EmailPaywallEngine` (works directly on Durable Object `ctx.storage.sql` or any SQLite adapter)
 *      - DKIM/SPF `Authentication-Results` gate + per-handle allowlist
 *      - Seal-to-Walrus zero-plaintext storage hook (`body_text = NULL` when sealed)
 *      - x402 v2 anti-spam bond challenge (`sui:mainnet` gas-sponsored USDC + `eip155:8453` Base USDC)
 *      - Single-use replay protection + 1-click bond refund
 *      - Human-in-the-loop Passkey / Samsung Pass (SIP-9) spend approvals over email
 *   4. `createPasskiX402Fetch()` — drop-in x402 v2/v1 fetch wrapper for keyless IKA 2PC-MPC Cloudflare Agents.
 *
 * Zero-private-key policy: agents never hold raw keys on Cloudflare Workers.
 * All payment signing flows through an IKA 2PC-MPC dWallet callback, and
 * above-cap spends escalate to human-in-the-loop Passkey approval over email.
 */

import { bondMessage } from '../email-bond-payment.js';
import { normalizePayeePalias, paliasResolveUrl } from '../x402-bazaar.js';
import { buildPostageReceiptEnvelope, type SignedPostageReceipt } from '../postage-receipt.js';
import type { AgentEmail } from 'agents/email';

// ─── Constants ────────────────────────────────────────────────────────

export const DEFAULT_PASSKI_DOMAIN = 'passki.xyz';
export const DEFAULT_PASSKI_BASE_URL = 'https://passki.xyz';

/** Default anti-spam inbox bond: $0.05 USDC (6 decimals). */
export const DEFAULT_BOND_AMOUNT_USDC = 50_000n;

/** Default x402 auto-approve cap: $1.00 USDC. Spends above this trigger email Passkey approval. */
export const DEFAULT_AUTO_APPROVE_CAP_USDC = 1_000_000n;

/** Default hard per-request cap: $10.00 USDC. */
export const DEFAULT_MAX_PER_REQUEST_USDC = 10_000_000n;

/** Default per-origin UTC daily cap: $25.00 USDC. */
export const DEFAULT_DAILY_CAP_USDC = 25_000_000n;

/** Default TTL for email spend approval intents: 15 minutes. */
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;

export const X402_VERSION = 2 as const;

export const SUI_MAINNET_NETWORK = 'sui:mainnet';
export const BASE_MAINNET_NETWORK = 'eip155:8453';

/** Canonical Circle native USDC coin type on Sui mainnet. */
export const SUI_MAINNET_USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

/** Canonical Circle native USDC ERC-20 address on Base mainnet. */
export const BASE_MAINNET_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

export const HEADER_PAYMENT_REQUIRED = 'PAYMENT-REQUIRED';
export const HEADER_PAYMENT_SIGNATURE = 'PAYMENT-SIGNATURE';
export const HEADER_PASSKI_X402 = 'X-Passki-X402';

// ─── SQLite Storage Compatibility Layer ───────────────────────────────

export type SqlRowValue = ArrayBuffer | string | number | null;
export type SqlRow = Record<string, SqlRowValue>;

export interface SqlCursorLike<T extends SqlRow = SqlRow> {
  toArray(): T[];
}

/**
 * Minimal structural subset of Cloudflare Durable Object `SqlStorage` (`ctx.storage.sql`).
 * Native `ctx.storage.sql` satisfies this interface directly with zero wrapping.
 */
export interface SqlStorageLike {
  exec<T extends SqlRow = SqlRow>(query: string, ...bindings: unknown[]): SqlCursorLike<T>;
}

/** Minimal synchronous SQLite database shape (`node:sqlite` DatabaseSync or `bun:sqlite` Database). */
export interface SyncSqliteDatabaseLike {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
}

/**
 * Adapts a synchronous SQLite database (`node:sqlite` `DatabaseSync` or `bun:sqlite` `Database`)
 * into Cloudflare Durable Object's `SqlStorageLike` interface for local testing.
 */
export function wrapSqliteDatabase(db: SyncSqliteDatabaseLike): SqlStorageLike {
  return {
    exec<T extends SqlRow = SqlRow>(query: string, ...bindings: unknown[]): SqlCursorLike<T> {
      const stmt = db.prepare(query);
      const upper = query.trimStart().toUpperCase();
      const returnsRows =
        upper.startsWith('SELECT') ||
        upper.startsWith('PRAGMA') ||
        upper.startsWith('WITH') ||
        /\bRETURNING\b/.test(upper);

      if (returnsRows) {
        const rawRows = stmt.all(...bindings) as Record<string, SqlRowValue>[];
        // Normalize null-prototype rows (e.g. from node:sqlite) into plain objects.
        const rows = rawRows.map((row) => ({ ...row }) as T);
        return { toArray: () => rows };
      }

      stmt.run(...bindings);
      return { toArray: () => [] };
    },
  };
}

// ─── Unified Agent Identity (<handle>@passki.xyz) ─────────────────────

export interface PasskiEmailIdentity {
  /** Normalized bare handle, e.g. 'alice'. */
  handle: string;
  /** Optional +tag subaddress, e.g. 'billing' from `alice+billing@passki.xyz`. */
  tag?: string;
  /** Verified domain, e.g. 'passki.xyz'. */
  domain: string;
  /** Canonical SuiNS name, e.g. 'alice.sui'. */
  suiName: string;
  /** Passki web subdomain, e.g. 'alice.passki.xyz'. */
  subdomain: string;
  /** Canonical email without +tag, e.g. 'alice@passki.xyz'. */
  canonicalEmail: string;
  /** Normalized full recipient email including +tag if present. */
  rawAddress: string;
}

const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TAG_RE = /^[a-z0-9._+-]{1,64}$/;
const GENERAL_EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Extract the bare `local@domain` from either `"Display Name <a@b.com>"` or `"a@b.com"`. */
function extractAddrSpec(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  // Reject CR/LF/NUL to prevent header injection.
  if (/[\r\n\0]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const angleStart = trimmed.lastIndexOf('<');
  const angleEnd = trimmed.lastIndexOf('>');
  if (angleStart !== -1 || angleEnd !== -1) {
    if (angleStart === -1 || angleEnd !== trimmed.length - 1 || angleEnd <= angleStart + 1) {
      return null;
    }
    const inside = trimmed.slice(angleStart + 1, angleEnd).trim();
    if (!inside || /[<>]/.test(inside)) return null;
    return inside;
  }

  return trimmed;
}

/**
 * Normalize an arbitrary sender/owner email address to lowercase `local@domain`.
 * Returns `null` if malformed or contains control characters.
 */
/** Allowlist value stored in SQLite: an email, `@domain`, or `name@passki.xyz`. */
export function normalizeAllowlistEntry(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase().replace(/^@+/, '');
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return null;
  if (trimmed === '*.passki.eth' || trimmed === 'passki.eth') return '@passki.xyz';
  if (trimmed.endsWith('.passki.eth')) {
    const label = trimmed.slice(0, -'.passki.eth'.length);
    return HANDLE_RE.test(label) ? `${label}@passki.xyz` : null;
  }
  if (trimmed.includes('@')) return normalizeEmailAddress(trimmed);
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(trimmed)) {
    return '@' + trimmed;
  }
  return null;
}

export function normalizeEmailAddress(raw: string): string | null {
  const addr = extractAddrSpec(raw);
  if (!addr || /\s/.test(addr)) return null;
  const lowered = addr.toLowerCase();
  if (!GENERAL_EMAIL_RE.test(lowered)) return null;
  return lowered;
}

/**
 * Parse a Passki recipient email (`alice@passki.xyz` or `alice+tag@passki.xyz`) into
 * unified Passki + SuiNS identity fields. Rejects invalid handles and foreign/spoofed domains.
 */
export function parsePasskiEmailHandle(
  recipient: string,
  expectedDomain: string = DEFAULT_PASSKI_DOMAIN,
): PasskiEmailIdentity | null {
  const addr = extractAddrSpec(recipient);
  if (!addr || /\s/.test(addr)) return null;

  const atIdx = addr.indexOf('@');
  if (atIdx <= 0 || atIdx !== addr.lastIndexOf('@')) return null;

  const localPart = addr.slice(0, atIdx).toLowerCase();
  const domainPart = addr.slice(atIdx + 1).toLowerCase();
  const targetDomain = expectedDomain.trim().toLowerCase();

  if (!targetDomain || domainPart !== targetDomain) return null;

  const plusIdx = localPart.indexOf('+');
  let handle: string;
  let tag: string | undefined;

  if (plusIdx !== -1) {
    handle = localPart.slice(0, plusIdx);
    tag = localPart.slice(plusIdx + 1);
    if (!tag || !TAG_RE.test(tag)) return null;
  } else {
    handle = localPart;
  }

  if (!HANDLE_RE.test(handle)) return null;

  return {
    handle,
    ...(tag !== undefined ? { tag } : {}),
    domain: targetDomain,
    suiName: `${handle}.sui`,
    subdomain: `${handle}.${targetDomain}`,
    canonicalEmail: `${handle}@${targetDomain}`,
    rawAddress: `${localPart}@${targetDomain}`,
  };
}

// ─── Email Headers & DKIM/SPF Parsing ─────────────────────────────────

export interface EmailAuthResults {
  dkim: string;
  spf: string;
  dkimPass: boolean;
  spfPass: boolean;
  /** The domain in the From address is confirmed. SPF or DKIM alone may have passed for another domain. */
  dmarcPass: boolean;
  raw: string | null;
}

export type EmailAuthPolicy = 'any' | 'both' | 'dmarc' | 'none';

function getHeaderValue(
  headers: Headers | Record<string, string> | undefined,
  name: string,
): string | null {
  if (!headers) return null;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name);
  }
  const needle = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string>)) {
    if (k.toLowerCase() === needle) return v;
  }
  return null;
}

/** Who writes the only `Authentication-Results` we believe. Senders can add their own, claiming anything. */
const AUTH_SERVER = 'mx.cloudflare.net';

/**
 * Read Cloudflare's `Authentication-Results` header (RFC 8601). Pass the first one in the message, as
 * extractSimpleMimeEmail does: Cloudflare adds its own on top.
 */
export function parseAuthenticationResults(
  headers?: Headers | Record<string, string>,
): EmailAuthResults {
  const raw = getHeaderValue(headers, 'Authentication-Results');
  // Quoted values and comments hold text the sender chose, so they go before the results are split.
  const [server, ...results] = (raw ?? '').replace(/"(?:[^"\\]|\\.)*"/g, '').replace(/\([^()]*\)/g, '').toLowerCase().split(';');
  const verdict = (method: string): string => {
    if (server!.trim().split(/\s/)[0] !== AUTH_SERVER) return 'none';
    const found = results.map((r) => r.match(/^\s*([a-z0-9-]+)\s*=\s*([a-z]+)/)).filter((m) => m?.[1] === method).map((m) => m![2]!);
    return found.includes('pass') ? 'pass' : found[0] ?? 'none';
  };
  const dkim = verdict('dkim'), spf = verdict('spf');
  return { dkim, spf, dkimPass: dkim === 'pass', spfPass: spf === 'pass', dmarcPass: verdict('dmarc') === 'pass', raw };
}

/**
 * Detect automated bounce/out-of-office emails (RFC 3834) to avoid challenge reply loops.
 */
export function isAutoReplyHeaders(headers?: Headers | Record<string, string>): boolean {
  if (!headers) return false;
  const autoSubmitted = getHeaderValue(headers, 'Auto-Submitted');
  if (autoSubmitted && autoSubmitted.trim().toLowerCase() !== 'no') return true;

  const suppress = getHeaderValue(headers, 'X-Auto-Response-Suppress');
  if (suppress && suppress.trim().length > 0) return true;

  const precedence = getHeaderValue(headers, 'Precedence');
  if (precedence) {
    const val = precedence.trim().toLowerCase();
    if (val === 'bulk' || val === 'junk' || val === 'list' || val === 'auto_reply') return true;
  }

  return false;
}

/**
 * Lightweight RFC 5322 extractor for raw `AgentEmail.getRaw()` / `ForwardableEmailMessage.raw` bytes.
 * Avoids external MIME parser dependencies for standard plain-text agent messages.
 */
export function extractSimpleMimeEmail(raw: Uint8Array): {
  subject: string;
  text: string;
  messageId?: string;
  /** The one From address. Null when there is none, or more than one to choose from. */
  from: string | null;
  headers: Record<string, string>;
} {
  const decoded = new TextDecoder().decode(raw);
  const crlfSplit = decoded.indexOf('\r\n\r\n');
  const lfSplit = decoded.indexOf('\n\n');
  const splitIdx =
    crlfSplit !== -1 && (lfSplit === -1 || crlfSplit < lfSplit)
      ? crlfSplit
      : lfSplit;
  const sepLen = splitIdx === crlfSplit && crlfSplit !== -1 ? 4 : 2;

  const headerBlock = splitIdx !== -1 ? decoded.slice(0, splitIdx) : '';
  const body = splitIdx !== -1 ? decoded.slice(splitIdx + sepLen) : decoded;

  // Unfold RFC 5322 folded headers (CRLF/LF followed by linear whitespace).
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};
  const fromLines: string[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'from') fromLines.push(val);
    if (key === 'authentication-results' && headers[key] !== undefined) continue; // only the first is Cloudflare's
    headers[key] = headers[key] ? `${headers[key]}; ${val}` : val;
  }
  const from = fromLines.length === 1 ? fromLines[0]!.replace(/"(?:[^"\\]|\\.)*"/g, '') : '';

  return {
    subject: headers['subject'] ?? '(no subject)',
    text: body.trim(),
    ...(headers['message-id'] ? { messageId: headers['message-id'] } : {}),
    from: from.includes(',') ? null : normalizeEmailAddress(from),
    headers,
  };
}

// ─── Outbound Email Service Adapters ──────────────────────────────────

export interface OutboundEmailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
  replyTo?: string;
}

export interface PasskiEmailSender {
  send(message: OutboundEmailMessage): Promise<{ messageId?: string } | void>;
}

/** Reported when the Worker has no send binding, or passki.xyz is not onboarded for Email Sending. */
export const EMAIL_SENDING_NOT_ENABLED = 'sending not enabled';

const EMAIL_SENDING_NOT_READY = new Set([
  'E_SENDER_DOMAIN_NOT_CONFIGURED',
  'E_SENDER_DOMAIN_NOT_AVAILABLE',
  'E_EMAIL_SENDING_NOT_READY',
]);

export function emailSendingNotEnabled(err: unknown): boolean {
  if (err instanceof Error && err.message === EMAIL_SENDING_NOT_ENABLED) return true;
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  return EMAIL_SENDING_NOT_READY.has(code);
}

/**
 * Wraps Cloudflare Workers Email Service `env.EMAIL` (`SendEmail` binding).
 * A domain that is not onboarded fails the send, not the Worker deploy.
 */
export function createCloudflareEmailSender(binding: SendEmail): PasskiEmailSender {
  return {
    async send(message: OutboundEmailMessage): Promise<{ messageId?: string }> {
      try {
        const result = await binding.send({
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          ...(message.headers ? { headers: message.headers } : {}),
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        });
        return { messageId: result?.messageId };
      } catch (err) {
        if (emailSendingNotEnabled(err)) throw new Error(EMAIL_SENDING_NOT_ENABLED);
        throw err;
      }
    },
  };
}

/**
 * Wraps Cloudflare Agents SDK `this.replyToEmail(email, ...)` so an `Agent` subclass
 * can pass its reply channel directly into `EmailPaywallEngine`.
 */
export function createAgentReplySender(
  agent: {
    replyToEmail(
      email: AgentEmail,
      options: {
        fromName: string;
        subject?: string;
        body: string;
        contentType?: string;
        headers?: Record<string, string>;
      },
    ): Promise<void>;
  },
  inboundEmail: AgentEmail,
  fromName = 'Passki Inbox',
): PasskiEmailSender {
  return {
    async send(message: OutboundEmailMessage): Promise<void> {
      await agent.replyToEmail(inboundEmail, {
        fromName,
        subject: message.subject,
        body: message.text,
        contentType: 'text/plain; charset=utf-8',
        headers: message.headers,
      });
    },
  };
}

// ─── x402 v2 Protocol Types & Encoding ────────────────────────────────

export type X402PaymentRail = 'sui-sponsored-usdc' | 'base-eip3009';

export interface X402PaymentOption {
  scheme: 'exact';
  network: string;
  asset: string;
  /** USDC base units (6 decimals) as decimal string, e.g. '50000' for $0.05. */
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface X402PaymentRequired {
  x402Version: 2;
  resource: {
    url: string;
    description?: string;
    mimeType?: string;
  };
  accepts: X402PaymentOption[];
  extensions?: Record<string, unknown>;
}

export interface X402PaymentProof {
  /** Single-use payment identifier / authorization nonce for replay protection. */
  paymentId: string;
  network: string;
  asset?: string;
  /** Paid amount in USDC base units (6 decimals). */
  amountUsdc: string;
  payer: string;
  signature: string;
  bondId?: string;
  txDigest?: string;
  authorization?: string;
  payload?: Record<string, unknown>;
}

/** UTF-8 safe Base64 JSON encoder for x402 v2 headers (`PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE`). */
export function encodeX402Header(payload: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** UTF-8 safe Base64 JSON decoder (also accepts raw JSON strings for interoperability). */
export function decodeX402Header<T = unknown>(encoded: string): T | null {
  const trimmed = encoded.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return null;
    }
  }
  try {
    const binary = atob(trimmed);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

/** Format 6-decimal USDC base units into human-readable dollars (e.g. 50000n -> '0.05'). */
export function formatUsdc(amountBaseUnits: bigint | string): string {
  const val = typeof amountBaseUnits === 'bigint' ? amountBaseUnits : BigInt(amountBaseUnits);
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 1_000_000n;
  const fracRaw = (abs % 1_000_000n).toString().padStart(6, '0');
  // Keep at least 2 decimal places, trimming trailing zeros beyond 2.
  const frac = fracRaw.replace(/0+$/, '').padEnd(2, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

export function networkToRail(network: string): X402PaymentRail {
  const norm = network.trim().toLowerCase();
  if (norm === SUI_MAINNET_NETWORK || norm.startsWith('sui:')) {
    return 'sui-sponsored-usdc';
  }
  return 'base-eip3009';
}

export function utcDayString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${prefix}_${hex}`;
}

// ─── Seal-to-Walrus Privacy Hook ──────────────────────────────────────

export interface SealEncryptInput {
  handle: string;
  suiName: string;
  sender: string;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
}

export interface SealEncryptResult {
  walrusBlobId: string;
  sealPolicyId: string;
}

export type SealEncryptHook = (input: SealEncryptInput) => Promise<SealEncryptResult>;

// ─── EmailPaywallEngine Types ─────────────────────────────────────────

export type EmailMessageStatus = 'held' | 'delivered' | 'rejected' | 'refunded';
export type RefundStatus = 'none' | 'refundable' | 'refunded';
export type SpendApprovalStatus = 'pending' | 'approved' | 'expired' | 'rejected';

export interface InboundEmailInput {
  from: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  messageId?: string;
  headers?: Headers | Record<string, string>;
  receivedAt?: number;
  /** Sui address the bond is paid to. Without it, resolvePayTo decides. */
  payToSui?: string;
}

export interface AllowlistEntry {
  handle: string;
  senderEmail: string;
  addedAt: number;
  source: 'manual' | 'bond_release' | 'owner';
}

export interface InboxSettings {
  handle: string;
  postageUsdc: string;
  autoApproveReplied: boolean;
}

export type OwnerReplyResult =
  | { ok: true; bondId: string; credited: boolean; allowlisted: boolean; receipt: SignedPostageReceipt | null }
  | { ok: false; error: 'bond_not_found' | 'bond_not_paid' };

export interface StoredEmailRecord {
  id: string;
  handle: string;
  tag: string | null;
  senderEmail: string;
  recipientEmail: string;
  subject: string;
  status: EmailMessageStatus;
  dkimPass: boolean;
  spfPass: boolean;
  /** Strictly `null` whenever Seal-to-Walrus encryption is active for this record. */
  bodyText: string | null;
  walrusBlobId: string | null;
  sealPolicyId: string | null;
  bondAmountUsdc: string | null;
  challenge: X402PaymentRequired | null;
  paymentId: string | null;
  paymentNetwork: string | null;
  payerAddress: string | null;
  refundStatus: RefundStatus;
  refundTxId: string | null;
  createdAt: number;
  deliveredAt: number | null;
  refundedAt: number | null;
}

export type InboundEmailResult =
  | {
      action: 'delivered';
      messageId: string;
      identity: PasskiEmailIdentity;
      sender: string;
      auth: EmailAuthResults;
      sealed?: SealEncryptResult;
    }
  | {
      action: 'held';
      bondId: string;
      payUrl: string;
      challenge: X402PaymentRequired;
      encodedChallenge: string;
      identity: PasskiEmailIdentity;
      sender: string;
      auth: EmailAuthResults;
    }
  | {
      action: 'rejected';
      reason: 'invalid_recipient' | 'invalid_sender' | 'dkim_spf_failed' | 'auto_reply_suppressed' | 'reply_not_sent';
      auth?: EmailAuthResults;
    };

export type ReleaseHeldEmailResult =
  | {
      ok: true;
      bondId: string;
      status: 'delivered';
      paymentId: string;
      network: string;
      payer: string;
      allowlisted: boolean;
      sealed?: SealEncryptResult;
    }
  | {
      ok: false;
      error:
        | 'bond_not_found'
        | 'already_processed'
        | 'missing_payment_id'
        | 'payment_replay_detected'
        | 'unsupported_network'
        | 'insufficient_amount'
        | 'bond_id_mismatch'
        | 'verification_failed';
      reason?: string;
    };

export interface RefundBondExecutionInfo {
  bondId: string;
  handle: string;
  payerAddress: string;
  amountUsdc: string;
  network: string;
}

export type RefundBondResult =
  | {
      ok: true;
      bondId: string;
      payerAddress: string;
      amountUsdc: string;
      network: string;
      refundTxId: string | null;
      refundedAt: number;
    }
  | {
      ok: false;
      error: 'bond_not_found' | 'bond_not_paid' | 'already_refunded' | 'refund_execution_failed';
      reason?: string;
    };

export interface CreateAgentSpendApprovalInput {
  agentHandle: string;
  ownerEmail: string;
  resourceUrl: string;
  /** USDC base units (6 decimals), e.g. 2_500_000n for $2.50. */
  amountUsdc: bigint | string;
  rail: X402PaymentRail;
  recipientAddress: string;
  ttlMs?: number;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentSpendApproval {
  intentId: string;
  agentHandle: string;
  ownerEmail: string;
  resourceUrl: string;
  amountUsdc: string;
  rail: X402PaymentRail;
  recipientAddress: string;
  status: SpendApprovalStatus;
  expiresAt: number;
  createdAt: number;
  approvedAt: number | null;
  approvalUrl: string;
  metadata: Record<string, unknown> | null;
}

export interface SpendApprovalSignPayload {
  intentId: string;
  agentHandle: string;
  resourceUrl: string;
  amountUsdc: string;
  rail: X402PaymentRail;
  recipientAddress: string;
  expiresAt: number;
}

export interface PasskeyApprovalProof {
  /** WebAuthn / Samsung Pass (SIP-9) signature string or serialized assertion. */
  signature: string;
  /** Credential ID or Sui Passkey address that signed the approval. */
  credentialId?: string;
  /** Optional authenticatorData / clientDataJSON for full WebAuthn verification. */
  authenticatorData?: string;
  clientDataJSON?: string;
}

export interface CoSignAuthorization {
  intentId: string;
  agentHandle: string;
  resourceUrl: string;
  amountUsdc: string;
  rail: X402PaymentRail;
  recipientAddress: string;
  approvedAt: number;
  approvalDigest: string;
}

export type ApproveAgentSpendResult =
  | {
      ok: true;
      intent: AgentSpendApproval;
      coSignAuthorization: CoSignAuthorization;
    }
  | {
      ok: false;
      error:
        | 'intent_not_found'
        | 'intent_already_consumed'
        | 'intent_expired'
        | 'verifier_not_configured'
        | 'invalid_passkey_signature';
      status?: SpendApprovalStatus;
      reason?: string;
    };

export interface PayToAddresses {
  suiAddress: string;
}

export interface EmailPaywallEngineOptions {
  sql: SqlStorageLike;
  emailSender: PasskiEmailSender;
  domain?: string;
  baseUrl?: string;
  defaultBondUsdc?: bigint;
  authPolicy?: EmailAuthPolicy;
  resolvePayTo?: (identity: PasskiEmailIdentity) => Promise<PayToAddresses> | PayToAddresses;
  sealEncrypt?: SealEncryptHook;
  verifyPayment?: (
    challenge: X402PaymentRequired,
    proof: X402PaymentProof,
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
  verifyPasskeySignature?: (
    payload: SpendApprovalSignPayload,
    proof: PasskeyApprovalProof,
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
  approvalTtlMs?: number;
  now?: () => number;
}

// ─── SQLite-Backed EmailPaywallEngine ─────────────────────────────────

export class EmailPaywallEngine {
  private readonly sql: SqlStorageLike;
  private readonly emailSender: PasskiEmailSender;
  readonly domain: string;
  readonly baseUrl: string;
  readonly defaultBondUsdc: bigint;
  readonly authPolicy: EmailAuthPolicy;
  private readonly resolvePayTo?: (
    identity: PasskiEmailIdentity,
  ) => Promise<PayToAddresses> | PayToAddresses;
  private readonly sealEncrypt?: SealEncryptHook;
  private readonly verifyPayment?: (
    challenge: X402PaymentRequired,
    proof: X402PaymentProof,
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
  private readonly verifyPasskeySignature?: (
    payload: SpendApprovalSignPayload,
    proof: PasskeyApprovalProof,
  ) => Promise<{ ok: boolean; reason?: string }> | { ok: boolean; reason?: string };
  private readonly approvalTtlMs: number;
  private readonly nowFn: () => number;

  constructor(options: EmailPaywallEngineOptions) {
    this.sql = options.sql;
    this.emailSender = options.emailSender;
    this.domain = (options.domain ?? DEFAULT_PASSKI_DOMAIN).trim().toLowerCase();
    this.baseUrl = (options.baseUrl ?? DEFAULT_PASSKI_BASE_URL).replace(/\/+$/, '');
    this.defaultBondUsdc = options.defaultBondUsdc ?? DEFAULT_BOND_AMOUNT_USDC;
    this.authPolicy = options.authPolicy ?? 'any';
    this.resolvePayTo = options.resolvePayTo;
    this.sealEncrypt = options.sealEncrypt;
    this.verifyPayment = options.verifyPayment;
    this.verifyPasskeySignature = options.verifyPasskeySignature;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.nowFn = options.now ?? (() => Date.now());

    this.initSchema();
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_allowlist (
        handle TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (handle, sender_email)
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_messages (
        id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        tag TEXT,
        sender_email TEXT NOT NULL,
        recipient_email TEXT NOT NULL,
        subject TEXT NOT NULL,
        status TEXT NOT NULL,
        dkim_pass INTEGER NOT NULL,
        spf_pass INTEGER NOT NULL,
        body_text TEXT,
        walrus_blob_id TEXT,
        seal_policy_id TEXT,
        bond_amount_usdc TEXT,
        challenge_json TEXT,
        payment_id TEXT,
        payment_network TEXT,
        payer_address TEXT,
        refund_status TEXT NOT NULL DEFAULT 'none',
        refund_tx_id TEXT,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        refunded_at INTEGER
      )
    `);

    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_email_messages_handle_status
      ON email_messages (handle, status, created_at)
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS x402_used_payments (
        payment_id TEXT PRIMARY KEY,
        bond_id TEXT NOT NULL,
        network TEXT NOT NULL,
        payer TEXT NOT NULL,
        amount_usdc TEXT NOT NULL,
        used_at INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_spend_approvals (
        intent_id TEXT PRIMARY KEY,
        agent_handle TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        resource_url TEXT NOT NULL,
        amount_usdc TEXT NOT NULL,
        rail TEXT NOT NULL,
        recipient_address TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        approved_at INTEGER,
        passkey_signature TEXT,
        approval_url TEXT NOT NULL,
        metadata_json TEXT
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS agent_daily_spend (
        agent_handle TEXT NOT NULL,
        utc_day TEXT NOT NULL,
        origin TEXT NOT NULL,
        spent_usdc TEXT NOT NULL,
        PRIMARY KEY (agent_handle, utc_day, origin)
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_inbox_settings (
        handle TEXT PRIMARY KEY,
        postage_usdc TEXT NOT NULL,
        auto_approve_replied INTEGER NOT NULL DEFAULT 1
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_postage_credits (
        bond_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        sender_email TEXT NOT NULL,
        amount_usdc TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_owner_replies (
        bond_id TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        reply_text TEXT NOT NULL,
        replied_at INTEGER NOT NULL
      )
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS email_postage_receipts (
        bond_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (bond_id, kind)
      )
    `);
  }

  // ── Allowlist Management ────────────────────────────────────────────

  addAllowlistSender(
    handle: string,
    senderEmail: string,
    source: 'manual' | 'bond_release' | 'owner' = 'manual',
  ): void {
    const normHandle = this.normalizeHandleInput(handle);
    const normSender = normalizeEmailAddress(senderEmail);
    if (!normHandle) throw new Error(`Invalid Passki handle: ${handle}`);
    if (!normSender) throw new Error(`Invalid sender email: ${senderEmail}`);

    this.sql.exec(
      `INSERT OR REPLACE INTO email_allowlist (handle, sender_email, added_at, source)
       VALUES (?, ?, ?, ?)`,
      normHandle,
      normSender,
      this.nowFn(),
      source,
    );
  }

  removeAllowlistSender(handle: string, senderEmail: string): void {
    const normHandle = this.normalizeHandleInput(handle);
    const normSender = normalizeEmailAddress(senderEmail);
    if (!normHandle || !normSender) return;
    this.sql.exec(
      `DELETE FROM email_allowlist WHERE handle = ? AND sender_email = ?`,
      normHandle,
      normSender,
    );
  }

  isSenderAllowlisted(handle: string, senderEmail: string): boolean {
    const normHandle = this.normalizeHandleInput(handle);
    const normSender = normalizeEmailAddress(senderEmail);
    if (!normHandle || !normSender) return false;
    const domain = '@' + normSender.slice(normSender.indexOf('@') + 1);
    const rows = this.sql
      .exec<{ sender_email: string }>(
        `SELECT sender_email FROM email_allowlist
         WHERE handle = ? AND (sender_email = ? OR sender_email = ?)
         LIMIT 1`,
        normHandle,
        normSender,
        domain,
      )
      .toArray();
    return rows.length > 0;
  }

  /** Address, domain (`partner.example` or `@partner.example`), or `name.passki.eth`. */
  addAllowlistEntry(handle: string, entry: string, source: 'manual' | 'bond_release' | 'owner' = 'owner'): void {
    const stored = normalizeAllowlistEntry(entry);
    if (!stored) throw new Error(`Invalid allowlist entry: ${entry}`);
    const normHandle = this.normalizeHandleInput(handle);
    if (!normHandle) throw new Error(`Invalid Passki handle: ${handle}`);
    this.sql.exec(
      `INSERT OR REPLACE INTO email_allowlist (handle, sender_email, added_at, source)
       VALUES (?, ?, ?, ?)`,
      normHandle, stored, this.nowFn(), source,
    );
  }

  getInboxSettings(handle: string): InboxSettings {
    const normHandle = this.normalizeHandleInput(handle);
    if (!normHandle) throw new Error(`Invalid Passki handle: ${handle}`);
    const row = this.sql.exec<{ postage_usdc: string; auto_approve_replied: number }>(
      `SELECT postage_usdc, auto_approve_replied FROM email_inbox_settings WHERE handle = ? LIMIT 1`,
      normHandle,
    ).toArray()[0];
    return {
      handle: normHandle,
      postageUsdc: row?.postage_usdc ?? this.defaultBondUsdc.toString(),
      autoApproveReplied: row ? row.auto_approve_replied !== 0 : true,
    };
  }

  setInboxSettings(handle: string, patch: { postageUsdc?: bigint | string; autoApproveReplied?: boolean }): InboxSettings {
    const current = this.getInboxSettings(handle);
    let postage = current.postageUsdc;
    if (patch.postageUsdc !== undefined) {
      const n = typeof patch.postageUsdc === 'bigint' ? patch.postageUsdc : BigInt(patch.postageUsdc);
      if (n < 10_000n || n > 1_000_000n) throw new Error('Postage must be between $0.01 and $1.00 USDC');
      postage = n.toString();
    }
    const auto = patch.autoApproveReplied ?? current.autoApproveReplied;
    this.sql.exec(
      `INSERT OR REPLACE INTO email_inbox_settings (handle, postage_usdc, auto_approve_replied) VALUES (?, ?, ?)`,
      current.handle, postage, auto ? 1 : 0,
    );
    return this.getInboxSettings(handle);
  }

  postageFor(handle: string): bigint {
    return BigInt(this.getInboxSettings(handle).postageUsdc);
  }

  listAllowlist(handle: string): AllowlistEntry[] {
    const normHandle = this.normalizeHandleInput(handle);
    if (!normHandle) return [];
    const rows = this.sql
      .exec<{
        handle: string;
        sender_email: string;
        added_at: number;
        source: string;
      }>(
        `SELECT handle, sender_email, added_at, source
         FROM email_allowlist
         WHERE handle = ?
         ORDER BY added_at DESC`,
        normHandle,
      )
      .toArray();

    return rows.map((r) => ({
      handle: r.handle,
      senderEmail: r.sender_email,
      addedAt: r.added_at,
      source: r.source as AllowlistEntry['source'],
    }));
  }

  // ── Inbound Email Gate (Allowlist + DKIM/SPF + x402 Bond Challenge) ─

  async handleInboundEmail(input: InboundEmailInput): Promise<InboundEmailResult> {
    const identity = parsePasskiEmailHandle(input.to, this.domain);
    if (!identity) {
      return { action: 'rejected', reason: 'invalid_recipient' };
    }

    const sender = normalizeEmailAddress(input.from);
    if (!sender) {
      return { action: 'rejected', reason: 'invalid_sender' };
    }

    const auth = parseAuthenticationResults(input.headers);
    if (!this.passesAuthPolicy(auth)) {
      return { action: 'rejected', reason: 'dkim_spf_failed', auth };
    }

    const now = input.receivedAt ?? this.nowFn();
    const subject = (input.subject ?? '(no subject)').replace(/[\r\n]+/g, ' ').trim().slice(0, 500);

    // 1. Trusted / allowlisted sender, or a postage credit from a previous reply → deliver immediately.
    if (this.isSenderAllowlisted(identity.handle, sender) || this.consumePostageCredit(identity.handle, sender)) {
      const messageId = randomId('msg');
      let sealed: SealEncryptResult | undefined;
      let storedBody: string | null = input.text;

      if (this.sealEncrypt) {
        sealed = await this.sealEncrypt({
          handle: identity.handle,
          suiName: identity.suiName,
          sender,
          subject,
          bodyText: input.text,
          bodyHtml: input.html,
        });
        // Zero plaintext stored in DO SQLite when Seal-to-Walrus is enabled!
        storedBody = null;
      }

      this.sql.exec(
        `INSERT INTO email_messages (
          id, handle, tag, sender_email, recipient_email, subject, status,
          dkim_pass, spf_pass, body_text, walrus_blob_id, seal_policy_id,
          bond_amount_usdc, challenge_json, refund_status, created_at, delivered_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'delivered', ?, ?, ?, ?, ?, NULL, NULL, 'none', ?, ?)`,
        messageId,
        identity.handle,
        identity.tag ?? null,
        sender,
        identity.rawAddress,
        subject,
        auth.dkimPass ? 1 : 0,
        auth.spfPass ? 1 : 0,
        storedBody,
        sealed?.walrusBlobId ?? null,
        sealed?.sealPolicyId ?? null,
        now,
        now,
      );

      return {
        action: 'delivered',
        messageId,
        identity,
        sender,
        auth,
        ...(sealed ? { sealed } : {}),
      };
    }

    // 2. Unknown cold sender / unknown AI agent → suppress auto-replies to prevent loops.
    if (isAutoReplyHeaders(input.headers)) {
      return { action: 'rejected', reason: 'auto_reply_suppressed', auth };
    }

    const bondId = randomId('bond');
    const payUrl = `${this.baseUrl}/pay/email/${bondId}`;
    const postage = this.postageFor(identity.handle);
    const amountStr = postage.toString();

    const payTo: PayToAddresses = input.payToSui
      ? { suiAddress: input.payToSui }
      : this.resolvePayTo
      ? await this.resolvePayTo(identity)
      : {
          suiAddress: identity.suiName,
        };

    const challenge: X402PaymentRequired = {
      x402Version: X402_VERSION,
      resource: {
        url: payUrl,
        description: `Refundable $${formatUsdc(postage)} USDC inbox postage for ${identity.canonicalEmail}`,
        mimeType: 'message/rfc822',
      },
      accepts: [
        {
          scheme: 'exact',
          network: SUI_MAINNET_NETWORK,
          asset: SUI_MAINNET_USDC_TYPE,
          amount: amountStr,
          payTo: payTo.suiAddress,
          maxTimeoutSeconds: 86_400,
          extra: {
            name: 'USDC',
            decimals: 6,
            gasSponsored: true,
            rail: 'sui-sponsored-usdc',
            bondId,
            signMessage: bondMessage(bondId), // the paying wallet signs this and sends it as proof.signature
            handle: identity.handle,
            suiName: identity.suiName,
            palias: normalizePayeePalias(identity.handle),
            payeeBinding: {
              palias: normalizePayeePalias(identity.handle),
              resolve: paliasResolveUrl(identity.handle),
              spec: 'passki-palias-v1',
            },
          },
        },
      ],
    };

    const encodedChallenge = encodeX402Header(challenge);

    this.sql.exec(
      `INSERT INTO email_messages (
        id, handle, tag, sender_email, recipient_email, subject, status,
        dkim_pass, spf_pass, body_text, walrus_blob_id, seal_policy_id,
        bond_amount_usdc, challenge_json, refund_status, created_at, delivered_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, NULL, NULL, ?, ?, 'none', ?, NULL)`,
      bondId,
      identity.handle,
      identity.tag ?? null,
      sender,
      identity.rawAddress,
      subject,
      auth.dkimPass ? 1 : 0,
      auth.spfPass ? 1 : 0,
      input.text,
      amountStr,
      JSON.stringify(challenge),
      now,
    );

    // Cloudflare refuses the whole email over one header it doesn't allow, and PAYMENT-REQUIRED is not allowed.
    const replyHeaders: Record<string, string> = {
      [HEADER_PASSKI_X402]: encodedChallenge,
      'X-Passki-Bond-Id': bondId,
      'X-Passki-Pay-Url': payUrl,
      'Auto-Submitted': 'auto-replied',
    };

    const inboundMsgId = input.messageId ?? getHeaderValue(input.headers, 'Message-ID');
    if (inboundMsgId && /^<[^<>\s]{1,900}>$/.test(inboundMsgId)) {
      replyHeaders['In-Reply-To'] = inboundMsgId;
      replyHeaders['References'] = inboundMsgId;
    }

    const reply: OutboundEmailMessage = {
      from: identity.canonicalEmail,
      to: sender,
      subject: `Re: ${subject} [Passki Anti-Spam Bond Required]`,
      headers: replyHeaders,
      text: [
        `Your message to ${identity.canonicalEmail} (${identity.suiName}) is held pending a refundable $${formatUsdc(postage)} USDC inbox postage.`,
        '',
        `Pay to release immediately: ${payUrl}`,
        '',
        `Accepted rails (x402 v2):`,
        `  - Sui mainnet gas-sponsored USDC (${SUI_MAINNET_NETWORK}, $0 gas)`,
        '',
        `AI email agents: parse the X-Passki-X402 header to auto-pay and release this bond (${bondId}).`,
        `Legitimate senders receive a 1-click refund from ${identity.handle}.`,
      ].join('\n'),
    };
    try {
      await this.emailSender.send(reply);
    } catch (err) {
      // Nobody would ever pay a bond they never heard about, so the email isn't kept.
      console.error('[email] bond reply not sent:', emailSendingNotEnabled(err) ? EMAIL_SENDING_NOT_ENABLED : ((err as { code?: string })?.code ?? 'send failed'));
      this.sql.exec(`DELETE FROM email_messages WHERE id = ?`, bondId);
      return { action: 'rejected', reason: 'reply_not_sent', auth };
    }

    return {
      action: 'held',
      bondId,
      payUrl,
      challenge,
      encodedChallenge,
      identity,
      sender,
      auth,
    };
  }

  /**
   * Convenience bridge for Cloudflare Agents SDK `onEmail(email: AgentEmail)`.
   */
  async handleAgentEmail(
    email: AgentEmail,
    parsed?: { subject?: string; text?: string; html?: string; messageId?: string },
  ): Promise<InboundEmailResult> {
    let subject = parsed?.subject;
    let text = parsed?.text;
    let messageId = parsed?.messageId;

    // Always from the raw message: `email.headers` joins repeated headers, so a forged result can't be told apart.
    const extracted = extractSimpleMimeEmail(await email.getRaw());
    subject = subject ?? extracted.subject;
    text = text ?? extracted.text;
    messageId = messageId ?? extracted.messageId;

    return this.handleInboundEmail({
      from: email.from,
      to: email.to,
      subject,
      text,
      html: parsed?.html,
      messageId,
      headers: extracted.headers,
    });
  }

  // ── Payment Release & 1-Click Refund ────────────────────────────────

  async releaseHeldEmail(
    bondId: string,
    proof: X402PaymentProof,
    options?: { autoAllowlist?: boolean },
  ): Promise<ReleaseHeldEmailResult> {
    const row = this.getRawMessageRow(bondId);
    if (!row) {
      return { ok: false, error: 'bond_not_found' };
    }
    if (row.status !== 'held') {
      return { ok: false, error: 'already_processed', reason: `Current status: ${row.status}` };
    }

    const paymentId = proof.paymentId?.trim();
    if (!paymentId) {
      return { ok: false, error: 'missing_payment_id' };
    }

    if (proof.bondId && proof.bondId !== bondId) {
      return { ok: false, error: 'bond_id_mismatch' };
    }

    // Fast replay check before invoking external verifier.
    const existingPayment = this.sql
      .exec<{ payment_id: string }>(
        `SELECT payment_id FROM x402_used_payments WHERE payment_id = ? LIMIT 1`,
        paymentId,
      )
      .toArray();
    if (existingPayment.length > 0) {
      return { ok: false, error: 'payment_replay_detected' };
    }

    const challenge: X402PaymentRequired | null = row.challenge_json
      ? (JSON.parse(row.challenge_json) as X402PaymentRequired)
      : null;
    if (!challenge) {
      return { ok: false, error: 'verification_failed', reason: 'Missing stored x402 challenge' };
    }

    const matchingOption = challenge.accepts.find(
      (opt) => opt.network.toLowerCase() === proof.network.trim().toLowerCase(),
    );
    if (!matchingOption) {
      return { ok: false, error: 'unsupported_network' };
    }

    let paidAmount: bigint;
    let requiredAmount: bigint;
    try {
      paidAmount = BigInt(proof.amountUsdc);
      requiredAmount = BigInt(row.bond_amount_usdc ?? matchingOption.amount);
    } catch {
      return { ok: false, error: 'insufficient_amount', reason: 'Invalid USDC amount format' };
    }

    if (paidAmount < requiredAmount) {
      return {
        ok: false,
        error: 'insufficient_amount',
        reason: `Paid ${paidAmount.toString()} < required ${requiredAmount.toString()}`,
      };
    }

    // Pluggable cryptographic / facilitator verifier (fails closed if configured and rejects).
    if (!this.verifyPayment) {
      return {
        ok: false,
        error: 'verification_failed',
        reason: 'No payment verifier configured',
      };
    }

    try {
      const verdict = await this.verifyPayment(challenge, proof);
      if (!verdict.ok) {
        return {
          ok: false,
          error: 'verification_failed',
          reason: verdict.reason ?? 'Payment verifier rejected proof',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: 'verification_failed',
        reason: err instanceof Error ? err.message : 'Payment verifier threw',
      };
    }

    const now = this.nowFn();

    // Atomic single-use replay guard via PRIMARY KEY + INSERT OR IGNORE RETURNING.
    const claimed = this.sql
      .exec<{ payment_id: string }>(
        `INSERT OR IGNORE INTO x402_used_payments (
          payment_id, bond_id, network, payer, amount_usdc, used_at
        ) VALUES (?, ?, ?, ?, ?, ?) RETURNING payment_id`,
        paymentId,
        bondId,
        matchingOption.network,
        proof.payer,
        paidAmount.toString(),
        now,
      )
      .toArray();

    if (claimed.length === 0) {
      return { ok: false, error: 'payment_replay_detected' };
    }

    let sealed: SealEncryptResult | undefined;
    let finalBody: string | null = row.body_text;

    if (this.sealEncrypt && row.body_text !== null) {
      sealed = await this.sealEncrypt({
        handle: row.handle,
        suiName: `${row.handle}.sui`,
        sender: row.sender_email,
        subject: row.subject,
        bodyText: row.body_text,
      });
      // Scrub plaintext body from DO SQLite upon Seal-to-Walrus archival!
      finalBody = null;
    }

    const updated = this.sql
      .exec<{ id: string }>(
        `UPDATE email_messages
         SET status = 'delivered',
             body_text = ?,
             walrus_blob_id = ?,
             seal_policy_id = ?,
             payment_id = ?,
             payment_network = ?,
             payer_address = ?,
             refund_status = 'refundable',
             delivered_at = ?
         WHERE id = ? AND status = 'held'
         RETURNING id`,
        finalBody,
        sealed?.walrusBlobId ?? row.walrus_blob_id,
        sealed?.sealPolicyId ?? row.seal_policy_id,
        paymentId,
        matchingOption.network,
        proof.payer,
        now,
        bondId,
      )
      .toArray();

    if (updated.length === 0) {
      return { ok: false, error: 'already_processed' };
    }

    const allowlisted = options?.autoAllowlist !== false;
    if (allowlisted) {
      this.sql.exec(
        `INSERT OR IGNORE INTO email_allowlist (handle, sender_email, added_at, source)
         VALUES (?, ?, ?, 'bond_release')`,
        row.handle,
        row.sender_email,
        now,
      );
    }

    await this.storePostageReceipt(await buildPostageReceiptEnvelope({
      kind: 'payment',
      bondId,
      handle: row.handle,
      sender: row.sender_email,
      amountUsdc: paidAmount.toString(),
      payer: proof.payer,
      paymentId,
      network: matchingOption.network,
    }, proof.signature, proof.payer));

    return {
      ok: true,
      bondId,
      status: 'delivered',
      paymentId,
      network: matchingOption.network,
      payer: proof.payer,
      allowlisted,
      ...(sealed ? { sealed } : {}),
    };
  }

  /**
   * 1-click refund for a legitimate cold contact whose anti-spam bond was paid.
   */
  async refundBond(
    bondId: string,
    options?: {
      executeRefund?: (info: RefundBondExecutionInfo) => Promise<{ txId?: string }>;
    },
  ): Promise<RefundBondResult> {
    const row = this.getRawMessageRow(bondId);
    if (!row) {
      return { ok: false, error: 'bond_not_found' };
    }
    if (row.refund_status === 'refunded') {
      return { ok: false, error: 'already_refunded' };
    }
    if (
      row.status !== 'delivered' ||
      row.refund_status !== 'refundable' ||
      !row.payer_address ||
      !row.bond_amount_usdc ||
      !row.payment_network
    ) {
      return { ok: false, error: 'bond_not_paid' };
    }

    let refundTxId: string | null = null;
    if (options?.executeRefund) {
      try {
        const res = await options.executeRefund({
          bondId,
          handle: row.handle,
          payerAddress: row.payer_address,
          amountUsdc: row.bond_amount_usdc,
          network: row.payment_network,
        });
        refundTxId = res?.txId ?? null;
      } catch (err) {
        return {
          ok: false,
          error: 'refund_execution_failed',
          reason: err instanceof Error ? err.message : 'Refund callback failed',
        };
      }
    }

    const now = this.nowFn();
    const updated = this.sql
      .exec<{ id: string }>(
        `UPDATE email_messages
         SET refund_status = 'refunded',
             refund_tx_id = ?,
             refunded_at = ?
         WHERE id = ? AND refund_status = 'refundable'
         RETURNING id`,
        refundTxId,
        now,
        bondId,
      )
      .toArray();

    if (updated.length === 0) {
      return { ok: false, error: 'already_refunded' };
    }

    return {
      ok: true,
      bondId,
      payerAddress: row.payer_address,
      amountUsdc: row.bond_amount_usdc,
      network: row.payment_network,
      refundTxId,
      refundedAt: now,
    };
  }

  getMessage(id: string): StoredEmailRecord | null {
    const row = this.getRawMessageRow(id);
    return row ? this.mapMessageRow(row) : null;
  }

  listMessages(handle: string, status?: EmailMessageStatus): StoredEmailRecord[] {
    const normHandle = this.normalizeHandleInput(handle);
    if (!normHandle) return [];

    const rows = status
      ? this.sql
          .exec<RawMessageRow>(
            `SELECT * FROM email_messages WHERE handle = ? AND status = ? ORDER BY created_at DESC`,
            normHandle,
            status,
          )
          .toArray()
      : this.sql
          .exec<RawMessageRow>(
            `SELECT * FROM email_messages WHERE handle = ? ORDER BY created_at DESC`,
            normHandle,
          )
          .toArray();

    return rows.map((r) => this.mapMessageRow(r));
  }

  // ── Human-in-the-Loop Agent Spend Approvals over Cloudflare Email ──

  async createAgentSpendApproval(
    input: CreateAgentSpendApprovalInput,
  ): Promise<AgentSpendApproval> {
    const agentHandle = this.normalizeHandleInput(input.agentHandle);
    if (!agentHandle) {
      throw new Error(`Invalid agent handle: ${input.agentHandle}`);
    }

    const ownerEmail = normalizeEmailAddress(input.ownerEmail);
    if (!ownerEmail) {
      throw new Error(`Invalid owner email: ${input.ownerEmail}`);
    }

    const amount = typeof input.amountUsdc === 'bigint' ? input.amountUsdc : BigInt(input.amountUsdc);
    if (amount <= 0n) {
      throw new Error('Spend approval amountUsdc must be positive');
    }

    const now = this.nowFn();
    const ttlMs = input.ttlMs ?? this.approvalTtlMs;
    if (ttlMs <= 0) {
      throw new Error('Spend approval ttlMs must be positive');
    }

    const intentId = randomId('apr');
    const expiresAt = now + ttlMs;
    const approvalUrl = `${this.baseUrl}/approve/${intentId}`;
    const amountStr = amount.toString();

    this.sql.exec(
      `INSERT INTO agent_spend_approvals (
        intent_id, agent_handle, owner_email, resource_url, amount_usdc,
        rail, recipient_address, status, expires_at, created_at,
        approved_at, passkey_signature, approval_url, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, NULL, ?, ?)`,
      intentId,
      agentHandle,
      ownerEmail,
      input.resourceUrl,
      amountStr,
      input.rail,
      input.recipientAddress,
      expiresAt,
      now,
      approvalUrl,
      input.metadata ? JSON.stringify(input.metadata) : null,
    );

    const formattedUsd = formatUsdc(amount);
    await this.emailSender.send({
      from: `${agentHandle}@${this.domain}`,
      to: ownerEmail,
      subject: `[Passki Approval] ${agentHandle} requests $${formattedUsd} USDC spend`,
      headers: {
        'X-Passki-Intent-Id': intentId,
        'X-Passki-Approve-Url': approvalUrl,
        'X-Passki-Spend-Amount-Usdc': amountStr,
        'X-Passki-Spend-Rail': input.rail,
      },
      text: [
        `Agent ${agentHandle}@${this.domain} (${agentHandle}.sui) requested a spend above its auto-approve cap.`,
        '',
        `  Amount:    $${formattedUsd} USDC (${amountStr} base units)`,
        `  Rail:      ${input.rail}`,
        `  Resource:  ${input.resourceUrl}`,
        `  Recipient: ${input.recipientAddress}`,
        `  Expires:   ${new Date(expiresAt).toISOString()}`,
        ...(input.reason ? [`  Reason:    ${input.reason}`] : []),
        '',
        `Approve with 1-click Passkey / Samsung Pass (SIP-9):`,
        approvalUrl,
        '',
        `If you did not expect this request, ignore this email — the IKA 2PC-MPC dWallet will not co-sign.`,
      ].join('\n'),
    });

    return {
      intentId,
      agentHandle,
      ownerEmail,
      resourceUrl: input.resourceUrl,
      amountUsdc: amountStr,
      rail: input.rail,
      recipientAddress: input.recipientAddress,
      status: 'pending',
      expiresAt,
      createdAt: now,
      approvedAt: null,
      approvalUrl,
      metadata: input.metadata ?? null,
    };
  }

  /**
   * Validate expiry, single-use status, and Passkey / Samsung Pass (SIP-9) signature
   * before releasing an IKA 2PC-MPC co-signing authorization.
   */
  async approveAgentSpend(
    intentId: string,
    passkeyProof: PasskeyApprovalProof,
  ): Promise<ApproveAgentSpendResult> {
    const row = this.getRawApprovalRow(intentId);
    if (!row) {
      return { ok: false, error: 'intent_not_found' };
    }

    if (row.status !== 'pending') {
      return {
        ok: false,
        error: 'intent_already_consumed',
        status: row.status as SpendApprovalStatus,
      };
    }

    const now = this.nowFn();
    if (now > row.expires_at) {
      this.sql.exec(
        `UPDATE agent_spend_approvals SET status = 'expired' WHERE intent_id = ? AND status = 'pending'`,
        intentId,
      );
      return { ok: false, error: 'intent_expired', status: 'expired' };
    }

    if (!this.verifyPasskeySignature) {
      return { ok: false, error: 'verifier_not_configured' };
    }

    if (!passkeyProof?.signature?.trim()) {
      return {
        ok: false,
        error: 'invalid_passkey_signature',
        reason: 'Empty passkey signature',
      };
    }

    const payload: SpendApprovalSignPayload = {
      intentId: row.intent_id,
      agentHandle: row.agent_handle,
      resourceUrl: row.resource_url,
      amountUsdc: row.amount_usdc,
      rail: row.rail as X402PaymentRail,
      recipientAddress: row.recipient_address,
      expiresAt: row.expires_at,
    };

    try {
      const verdict = await this.verifyPasskeySignature(payload, passkeyProof);
      if (!verdict.ok) {
        return {
          ok: false,
          error: 'invalid_passkey_signature',
          reason: verdict.reason ?? 'Passkey signature verification failed',
        };
      }
    } catch (err) {
      return {
        ok: false,
        error: 'invalid_passkey_signature',
        reason: err instanceof Error ? err.message : 'Passkey verifier threw',
      };
    }

    // Atomic single-use transition (`pending -> approved`).
    const updated = this.sql
      .exec<{ intent_id: string }>(
        `UPDATE agent_spend_approvals
         SET status = 'approved',
             approved_at = ?,
             passkey_signature = ?
         WHERE intent_id = ? AND status = 'pending'
         RETURNING intent_id`,
        now,
        passkeyProof.signature,
        intentId,
      )
      .toArray();

    if (updated.length === 0) {
      return { ok: false, error: 'intent_already_consumed', status: 'approved' };
    }

    const digestInput = new TextEncoder().encode(
      `passki:ika-cosign:v1:${row.intent_id}:${row.agent_handle}:${row.rail}:${row.amount_usdc}:${row.recipient_address}:${row.resource_url}:${now}`,
    );
    const digestBuf = await crypto.subtle.digest('SHA-256', digestInput);
    const approvalDigest = Array.from(new Uint8Array(digestBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const intent: AgentSpendApproval = {
      intentId: row.intent_id,
      agentHandle: row.agent_handle,
      ownerEmail: row.owner_email,
      resourceUrl: row.resource_url,
      amountUsdc: row.amount_usdc,
      rail: row.rail as X402PaymentRail,
      recipientAddress: row.recipient_address,
      status: 'approved',
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      approvedAt: now,
      approvalUrl: row.approval_url,
      metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
    };

    const coSignAuthorization: CoSignAuthorization = {
      intentId: intent.intentId,
      agentHandle: intent.agentHandle,
      resourceUrl: intent.resourceUrl,
      amountUsdc: intent.amountUsdc,
      rail: intent.rail,
      recipientAddress: intent.recipientAddress,
      approvedAt: now,
      approvalDigest,
    };

    return { ok: true, intent, coSignAuthorization };
  }

  getSpendApproval(intentId: string): AgentSpendApproval | null {
    const row = this.getRawApprovalRow(intentId);
    if (!row) return null;
    return {
      intentId: row.intent_id,
      agentHandle: row.agent_handle,
      ownerEmail: row.owner_email,
      resourceUrl: row.resource_url,
      amountUsdc: row.amount_usdc,
      rail: row.rail as X402PaymentRail,
      recipientAddress: row.recipient_address,
      status: row.status as SpendApprovalStatus,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      approvedAt: row.approved_at,
      approvalUrl: row.approval_url,
      metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
    };
  }

  // ── Per-Origin Daily Spend Budgeting (SQLite) ───────────────────────

  getDailySpendUsdc(agentHandle: string, origin: string, utcDay?: string): bigint {
    const handle = this.normalizeHandleInput(agentHandle) ?? agentHandle.trim().toLowerCase();
    const day = utcDay ?? utcDayString(this.nowFn());
    const rows = this.sql
      .exec<{ spent_usdc: string }>(
        `SELECT spent_usdc FROM agent_daily_spend
         WHERE agent_handle = ? AND utc_day = ? AND origin = ? LIMIT 1`,
        handle,
        day,
        origin,
      )
      .toArray();
    return rows.length > 0 ? BigInt(rows[0].spent_usdc) : 0n;
  }

  reserveDailySpendUsdc(
    agentHandle: string,
    origin: string,
    amountUsdc: bigint,
    dailyCapUsdc: bigint,
    utcDay?: string,
  ): { ok: boolean; spentUsdc: bigint } {
    if (amountUsdc < 0n) throw new Error('negative spend reservation');
    const handle = this.normalizeHandleInput(agentHandle) ?? agentHandle.trim().toLowerCase();
    const day = utcDay ?? utcDayString(this.nowFn());
    const current = this.getDailySpendUsdc(handle, origin, day);
    if (current + amountUsdc > dailyCapUsdc) {
      return { ok: false, spentUsdc: current };
    }
    const next = current + amountUsdc;
    this.sql.exec(
      `INSERT INTO agent_daily_spend (agent_handle, utc_day, origin, spent_usdc)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_handle, utc_day, origin)
       DO UPDATE SET spent_usdc = excluded.spent_usdc`,
      handle,
      day,
      origin,
      next.toString(),
    );
    return { ok: true, spentUsdc: next };
  }

  refundDailySpendUsdc(
    agentHandle: string,
    origin: string,
    amountUsdc: bigint,
    utcDay?: string,
  ): void {
    if (amountUsdc <= 0n) return;
    const handle = this.normalizeHandleInput(agentHandle) ?? agentHandle.trim().toLowerCase();
    const day = utcDay ?? utcDayString(this.nowFn());
    const current = this.getDailySpendUsdc(handle, origin, day);
    const next = current > amountUsdc ? current - amountUsdc : 0n;
    this.sql.exec(
      `INSERT INTO agent_daily_spend (agent_handle, utc_day, origin, spent_usdc)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (agent_handle, utc_day, origin)
       DO UPDATE SET spent_usdc = excluded.spent_usdc`,
      handle,
      day,
      origin,
      next.toString(),
    );
  }

  /**
   * Owner replied to a delivered message. Postage is credited back to the sender
   * (the Worker holds no key to send USDC). Idempotent: a second reply does not
   * issue a second credit.
   */
  async recordOwnerReply(
    bondId: string,
    input: { text: string; signature?: string; signer?: string },
  ): Promise<OwnerReplyResult> {
    const row = this.getRawMessageRow(bondId);
    if (!row) return { ok: false, error: 'bond_not_found' };
    if (row.status !== 'delivered' && row.status !== 'refunded') {
      return { ok: false, error: 'bond_not_paid' };
    }

    const existing = this.sql.exec<{ bond_id: string }>(
      `SELECT bond_id FROM email_owner_replies WHERE bond_id = ? LIMIT 1`, bondId,
    ).toArray();
    const now = this.nowFn();
    if (existing.length === 0) {
      this.sql.exec(
        `INSERT INTO email_owner_replies (bond_id, handle, reply_text, replied_at) VALUES (?, ?, ?, ?)`,
        bondId, row.handle, input.text.replace(/[\r\n]+/g, ' ').trim().slice(0, 4000), now,
      );
    }

    let credited = false;
    let receipt: SignedPostageReceipt | null = this.getPostageReceipt(bondId, 'refund');
    if (row.bond_amount_usdc && row.refund_status === 'refundable') {
      const claimed = this.sql.exec<{ id: string }>(
        `UPDATE email_messages SET refund_status = 'refunded', refunded_at = ?, status = 'refunded'
         WHERE id = ? AND refund_status = 'refundable' RETURNING id`,
        now, bondId,
      ).toArray();
      if (claimed.length > 0) {
        this.sql.exec(
          `INSERT OR IGNORE INTO email_postage_credits (bond_id, handle, sender_email, amount_usdc, created_at, used_at)
           VALUES (?, ?, ?, ?, ?, NULL)`,
          bondId, row.handle, row.sender_email, row.bond_amount_usdc, now,
        );
        receipt = await buildPostageReceiptEnvelope({
          kind: 'refund',
          bondId,
          handle: row.handle,
          sender: row.sender_email,
          amountUsdc: row.bond_amount_usdc,
          payer: row.payer_address ?? '',
          paymentId: row.payment_id ?? '',
          network: row.payment_network ?? SUI_MAINNET_NETWORK,
        }, input.signature ?? 'credit', input.signer ?? row.handle);
        await this.storePostageReceipt(receipt);
        credited = true;
      }
    }

    let allowlisted = this.isSenderAllowlisted(row.handle, row.sender_email);
    if (this.getInboxSettings(row.handle).autoApproveReplied) {
      this.addAllowlistSender(row.handle, row.sender_email, 'owner');
      allowlisted = true;
    }

    try {
      await this.emailSender.send({
        from: `${row.handle}@${this.domain}`,
        to: row.sender_email,
        subject: `Re: ${row.subject}`,
        text: input.text,
        headers: { 'Auto-Submitted': 'auto-replied' },
      });
    } catch {
      // The reply is recorded even if outbound mail is not available yet.
    }

    return { ok: true, bondId, credited, allowlisted, receipt };
  }

  getPostageReceipt(bondId: string, kind: 'payment' | 'refund'): SignedPostageReceipt | null {
    const row = this.sql.exec<{ envelope_json: string }>(
      `SELECT envelope_json FROM email_postage_receipts WHERE bond_id = ? AND kind = ? LIMIT 1`,
      bondId, kind,
    ).toArray()[0];
    if (!row) return null;
    try { return JSON.parse(row.envelope_json) as SignedPostageReceipt; } catch { return null; }
  }

  private consumePostageCredit(handle: string, sender: string): boolean {
    const row = this.sql.exec<{ bond_id: string }>(
      `SELECT bond_id FROM email_postage_credits
       WHERE handle = ? AND sender_email = ? AND used_at IS NULL
       ORDER BY created_at ASC LIMIT 1`,
      handle, sender,
    ).toArray()[0];
    if (!row) return false;
    const claimed = this.sql.exec<{ bond_id: string }>(
      `UPDATE email_postage_credits SET used_at = ? WHERE bond_id = ? AND used_at IS NULL RETURNING bond_id`,
      this.nowFn(), row.bond_id,
    ).toArray();
    return claimed.length > 0;
  }

  private async storePostageReceipt(envelope: SignedPostageReceipt): Promise<void> {
    this.sql.exec(
      `INSERT OR IGNORE INTO email_postage_receipts (bond_id, kind, envelope_json, created_at) VALUES (?, ?, ?, ?)`,
      envelope.receipt.bondId, envelope.receipt.kind, JSON.stringify(envelope), this.nowFn(),
    );
  }

  // ── Internal Helpers ────────────────────────────────────────────────

  private passesAuthPolicy(auth: EmailAuthResults): boolean {
    if (this.authPolicy === 'none') return true;
    if (this.authPolicy === 'dmarc') return auth.dmarcPass;
    if (this.authPolicy === 'both') return auth.dkimPass && auth.spfPass;
    return auth.dkimPass || auth.spfPass;
  }

  private normalizeHandleInput(handle: string): string | null {
    if (typeof handle !== 'string') return null;
    const trimmed = handle.trim().toLowerCase();
    if (trimmed.includes('@')) {
      return parsePasskiEmailHandle(trimmed, this.domain)?.handle ?? null;
    }
    const stripped = trimmed.replace(/\.sui$/, '');
    return HANDLE_RE.test(stripped) ? stripped : null;
  }

  private getRawMessageRow(id: string): RawMessageRow | null {
    const rows = this.sql
      .exec<RawMessageRow>(`SELECT * FROM email_messages WHERE id = ? LIMIT 1`, id)
      .toArray();
    return rows[0] ?? null;
  }

  private getRawApprovalRow(intentId: string): RawApprovalRow | null {
    const rows = this.sql
      .exec<RawApprovalRow>(
        `SELECT * FROM agent_spend_approvals WHERE intent_id = ? LIMIT 1`,
        intentId,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private mapMessageRow(r: RawMessageRow): StoredEmailRecord {
    return {
      id: r.id,
      handle: r.handle,
      tag: r.tag,
      senderEmail: r.sender_email,
      recipientEmail: r.recipient_email,
      subject: r.subject,
      status: r.status as EmailMessageStatus,
      dkimPass: r.dkim_pass === 1,
      spfPass: r.spf_pass === 1,
      bodyText: r.body_text,
      walrusBlobId: r.walrus_blob_id,
      sealPolicyId: r.seal_policy_id,
      bondAmountUsdc: r.bond_amount_usdc,
      challenge: r.challenge_json ? (JSON.parse(r.challenge_json) as X402PaymentRequired) : null,
      paymentId: r.payment_id,
      paymentNetwork: r.payment_network,
      payerAddress: r.payer_address,
      refundStatus: r.refund_status as RefundStatus,
      refundTxId: r.refund_tx_id,
      createdAt: r.created_at,
      deliveredAt: r.delivered_at,
      refundedAt: r.refunded_at,
    };
  }
}

type RawMessageRow = {
  id: string;
  handle: string;
  tag: string | null;
  sender_email: string;
  recipient_email: string;
  subject: string;
  status: string;
  dkim_pass: number;
  spf_pass: number;
  body_text: string | null;
  walrus_blob_id: string | null;
  seal_policy_id: string | null;
  bond_amount_usdc: string | null;
  challenge_json: string | null;
  payment_id: string | null;
  payment_network: string | null;
  payer_address: string | null;
  refund_status: string;
  refund_tx_id: string | null;
  created_at: number;
  delivered_at: number | null;
  refunded_at: number | null;
};

type RawApprovalRow = {
  intent_id: string;
  agent_handle: string;
  owner_email: string;
  resource_url: string;
  amount_usdc: string;
  rail: string;
  recipient_address: string;
  status: string;
  expires_at: number;
  created_at: number;
  approved_at: number | null;
  passkey_signature: string | null;
  approval_url: string;
  metadata_json: string | null;
};

// ─── createPasskiX402Fetch Helper (Cloudflare DO Agents) ──────────────

export interface X402SignPaymentRequest {
  x402Version: 1 | 2;
  network: string;
  rail: X402PaymentRail;
  option: X402PaymentOption;
  amountUsdc: bigint;
  resourceUrl: string;
  origin: string;
  /** Present when spend exceeded autoApproveCapUsdc and human Passkey approval was granted. */
  coSignAuthorization?: CoSignAuthorization;
}

export interface X402SignedPayment {
  /** Signed payload object (serialized & Base64-encoded into `PAYMENT-SIGNATURE`) or pre-encoded string. */
  paymentSignature: string | Record<string, unknown>;
}

export class X402SpendCapError extends Error {
  readonly code: 'per_request_cap_exceeded' | 'daily_cap_exceeded' | 'no_supported_network';
  readonly origin: string;
  readonly amountUsdc: bigint;
  readonly capUsdc: bigint;

  constructor(
    code: 'per_request_cap_exceeded' | 'daily_cap_exceeded' | 'no_supported_network',
    message: string,
    details: { origin: string; amountUsdc: bigint; capUsdc: bigint },
  ) {
    super(message);
    this.name = 'X402SpendCapError';
    this.code = code;
    this.origin = details.origin;
    this.amountUsdc = details.amountUsdc;
    this.capUsdc = details.capUsdc;
  }
}

export class X402ApprovalRequiredError extends Error {
  readonly approval: AgentSpendApproval;
  readonly reason?: string;

  constructor(approval: AgentSpendApproval, reason?: string) {
    super(
      reason
        ? `Human Passkey approval required (${approval.intentId}): ${reason}`
        : `Human Passkey approval required for $${formatUsdc(approval.amountUsdc)} USDC spend (${approval.approvalUrl})`,
    );
    this.name = 'X402ApprovalRequiredError';
    this.approval = approval;
    this.reason = reason;
  }
}

export interface PasskiX402FetchOptions {
  /** Agent handle, e.g. 'alice'. */
  agentHandle: string;
  /** Human owner email address for HITL Passkey approval notifications. */
  ownerEmail: string;
  /** Hard per-request cap in USDC base units (default 10_000_000n = $10.00). */
  maxPerRequestUsdc?: bigint;
  /** Auto-approve threshold in USDC base units (default 1_000_000n = $1.00). Above this triggers email approval. */
  autoApproveCapUsdc?: bigint;
  /** Per-origin UTC daily cap in USDC base units (default 25_000_000n = $25.00). */
  dailyCapUsdc?: bigint;
  /** Ordered network preference (default: Sui mainnet gas-sponsored USDC first, Base mainnet USDC second). */
  preferredNetworks?: string[];
  /** Engine instance for SQLite daily spend caps & Cloudflare Email HITL approvals. */
  engine?: EmailPaywallEngine;
  /** Underlying fetch implementation (defaults to `globalThis.fetch`). */
  fetchFn?: typeof fetch;
  /**
   * Keyless IKA 2PC-MPC dWallet payment signer callback.
   * Produces the x402 `PAYMENT-SIGNATURE` payload without raw keys on Cloudflare Workers.
   */
  signPayment: (req: X402SignPaymentRequest) => Promise<X402SignedPayment>;
  /**
   * Optional callback invoked when a spend exceeds `autoApproveCapUsdc` and an approval email is sent.
   * Return a `PasskeyApprovalProof` to validate & complete the payment inline, or return `null`
   * to suspend and throw `X402ApprovalRequiredError`.
   */
  onApprovalRequired?: (
    approval: AgentSpendApproval,
  ) => Promise<PasskeyApprovalProof | null> | PasskeyApprovalProof | null;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

interface ParsedX402Challenge {
  version: 1 | 2;
  accepts: X402PaymentOption[];
}

function normalizeX402Option(raw: unknown): X402PaymentOption | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const network = typeof obj.network === 'string' ? obj.network.trim() : '';
  const payTo = typeof obj.payTo === 'string' ? obj.payTo.trim() : '';
  const asset = typeof obj.asset === 'string' ? obj.asset.trim() : '';
  // Support v2 `amount` and v1 `maxAmountRequired`.
  const amountRaw = obj.amount ?? obj.maxAmountRequired;
  const amount =
    typeof amountRaw === 'string' || typeof amountRaw === 'number' || typeof amountRaw === 'bigint'
      ? String(amountRaw)
      : '';
  if (!network || !payTo || !amount) return null;
  try {
    if (BigInt(amount) <= 0n) return null;
  } catch {
    return null;
  }
  return {
    scheme: 'exact',
    network,
    asset,
    amount,
    payTo,
    maxTimeoutSeconds:
      typeof obj.maxTimeoutSeconds === 'number' && obj.maxTimeoutSeconds > 0
        ? obj.maxTimeoutSeconds
        : 300,
    ...(obj.extra && typeof obj.extra === 'object'
      ? { extra: obj.extra as Record<string, unknown> }
      : {}),
  };
}

async function parse402Challenge(response: Response): Promise<ParsedX402Challenge | null> {
  // 1. x402 v2: `PAYMENT-REQUIRED` or `X-Passki-X402` header.
  const headerVal =
    response.headers.get(HEADER_PAYMENT_REQUIRED) ?? response.headers.get(HEADER_PASSKI_X402);
  if (headerVal) {
    const decoded = decodeX402Header<Record<string, unknown>>(headerVal);
    if (decoded && Array.isArray(decoded.accepts)) {
      const accepts = decoded.accepts
        .map(normalizeX402Option)
        .filter((o): o is X402PaymentOption => o !== null);
      if (accepts.length > 0) {
        return { version: decoded.x402Version === 1 ? 1 : 2, accepts };
      }
    }
  }

  // 2. Fallback: x402 v1 / v2 JSON body.
  try {
    const cloned = response.clone();
    const body = (await cloned.json()) as Record<string, unknown>;
    if (body && Array.isArray(body.accepts)) {
      const accepts = body.accepts
        .map(normalizeX402Option)
        .filter((o): o is X402PaymentOption => o !== null);
      if (accepts.length > 0) {
        return { version: body.x402Version === 2 ? 2 : 1, accepts };
      }
    }
  } catch {
    // Non-JSON 402 body.
  }

  return null;
}

function selectPreferredOption(
  accepts: X402PaymentOption[],
  preferredNetworks: string[],
): X402PaymentOption | null {
  for (const target of preferredNetworks) {
    const norm = target.toLowerCase();
    const matches = accepts.filter((opt) => opt.network.toLowerCase() === norm);
    if (matches.length === 0) continue;
    // Among matches on the same network (e.g. sui:mainnet), prefer gas-sponsored options first.
    const sponsored = matches.find((opt) => opt.extra?.gasSponsored === true);
    return sponsored ?? matches[0];
  }
  return null;
}

function extractRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Creates a drop-in `x402Fetch(input, init)` wrapper for Cloudflare Durable Object Agents:
 * - Passes non-402 responses straight through
 * - Parses x402 v2 (`PAYMENT-REQUIRED`) or v1 (JSON body) challenges
 * - Prefers gasless `sui:mainnet` sponsored USDC over `eip155:8453` Base USDC
 * - Enforces per-request and per-origin daily USDC caps
 * - Auto-escalates spends above `autoApproveCapUsdc` to human-in-the-loop Cloudflare Email Passkey approval
 * - Signs via keyless IKA 2PC-MPC callback and retries with `PAYMENT-SIGNATURE`
 */
export function createPasskiX402Fetch(
  options: PasskiX402FetchOptions,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const maxPerRequestUsdc = options.maxPerRequestUsdc ?? DEFAULT_MAX_PER_REQUEST_USDC;
  const autoApproveCapUsdc = options.autoApproveCapUsdc ?? DEFAULT_AUTO_APPROVE_CAP_USDC;
  const dailyCapUsdc = options.dailyCapUsdc ?? DEFAULT_DAILY_CAP_USDC;
  const preferredNetworks = options.preferredNetworks ?? [
    SUI_MAINNET_NETWORK,
    BASE_MAINNET_NETWORK,
  ];
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const nowFn = options.now ?? (() => Date.now());

  // Fallback per-origin daily spend ledger when no SQLite engine is provided.
  const localDailyLedger = new Map<string, bigint>();

  const reserveDaily = (origin: string, amount: bigint): { ok: boolean; spentUsdc: bigint } => {
    const day = utcDayString(nowFn());
    if (options.engine) {
      return options.engine.reserveDailySpendUsdc(
        options.agentHandle,
        origin,
        amount,
        dailyCapUsdc,
        day,
      );
    }
    const key = `${day}:${origin}`;
    const current = localDailyLedger.get(key) ?? 0n;
    if (current + amount > dailyCapUsdc) {
      return { ok: false, spentUsdc: current };
    }
    const next = current + amount;
    localDailyLedger.set(key, next);
    return { ok: true, spentUsdc: next };
  };

  const refundDaily = (origin: string, amount: bigint): void => {
    const day = utcDayString(nowFn());
    if (options.engine) {
      options.engine.refundDailySpendUsdc(options.agentHandle, origin, amount, day);
      return;
    }
    const key = `${day}:${origin}`;
    const current = localDailyLedger.get(key) ?? 0n;
    localDailyLedger.set(key, current > amount ? current - amount : 0n);
  };

  return async function x402Fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const firstResponse = await fetchFn(input, init);
    if (firstResponse.status !== 402) {
      return firstResponse;
    }

    const parsed = await parse402Challenge(firstResponse);
    if (!parsed) {
      return firstResponse;
    }

    const resourceUrl = extractRequestUrl(input);
    const origin = new URL(resourceUrl).origin;

    const selected = selectPreferredOption(parsed.accepts, preferredNetworks);
    if (!selected) {
      throw new X402SpendCapError(
        'no_supported_network',
        `No accepted x402 payment rail matched preferred networks [${preferredNetworks.join(', ')}]`,
        { origin, amountUsdc: 0n, capUsdc: maxPerRequestUsdc },
      );
    }

    const amountUsdc = BigInt(selected.amount);
    const rail = networkToRail(selected.network);

    // 1. Hard per-request cap check.
    if (amountUsdc > maxPerRequestUsdc) {
      throw new X402SpendCapError(
        'per_request_cap_exceeded',
        `Requested $${formatUsdc(amountUsdc)} USDC exceeds per-request cap $${formatUsdc(maxPerRequestUsdc)} USDC`,
        { origin, amountUsdc, capUsdc: maxPerRequestUsdc },
      );
    }

    // 2. Per-origin daily cap reservation (rolled back if approval/signing fails).
    const reservation = reserveDaily(origin, amountUsdc);
    if (!reservation.ok) {
      throw new X402SpendCapError(
        'daily_cap_exceeded',
        `Requested $${formatUsdc(amountUsdc)} USDC would exceed daily cap $${formatUsdc(dailyCapUsdc)} USDC for ${origin}`,
        { origin, amountUsdc, capUsdc: dailyCapUsdc },
      );
    }

    let coSignAuthorization: CoSignAuthorization | undefined;
    // Once the seller has the signature it can still settle, whatever it answers, so the amount stays reserved.
    let signatureSent = false;

    try {
      // 3. Auto-approve threshold check → escalate to Cloudflare Email Passkey approval if exceeded.
      if (amountUsdc > autoApproveCapUsdc) {
        if (!options.engine) {
          throw new Error(
            'EmailPaywallEngine is required to escalate over-cap x402 spends to email approval',
          );
        }

        const approval = await options.engine.createAgentSpendApproval({
          agentHandle: options.agentHandle,
          ownerEmail: options.ownerEmail,
          resourceUrl,
          amountUsdc,
          rail,
          recipientAddress: selected.payTo,
          reason: `x402 request to ${origin} exceeded $${formatUsdc(autoApproveCapUsdc)} auto-approve cap`,
          metadata: {
            network: selected.network,
            asset: selected.asset,
            x402Version: parsed.version,
          },
        });

        if (!options.onApprovalRequired) {
          throw new X402ApprovalRequiredError(approval);
        }

        const proof = await options.onApprovalRequired(approval);
        if (!proof) {
          throw new X402ApprovalRequiredError(approval);
        }

        const approved = await options.engine.approveAgentSpend(approval.intentId, proof);
        if (!approved.ok) {
          throw new X402ApprovalRequiredError(approval, approved.reason ?? approved.error);
        }

        coSignAuthorization = approved.coSignAuthorization;
      }

      // 4. Sign via keyless IKA 2PC-MPC dWallet callback.
      const signed = await options.signPayment({
        x402Version: parsed.version,
        network: selected.network,
        rail,
        option: selected,
        amountUsdc,
        resourceUrl,
        origin,
        ...(coSignAuthorization ? { coSignAuthorization } : {}),
      });

      const headerValue =
        typeof signed.paymentSignature === 'string'
          ? signed.paymentSignature
          : encodeX402Header(signed.paymentSignature);

      // 5. Retry original request with `PAYMENT-SIGNATURE` header.
      const baseHeaders =
        input instanceof Request ? new Headers(input.headers) : new Headers();
      if (init?.headers) {
        const initHeaders = new Headers(init.headers);
        initHeaders.forEach((v, k) => baseHeaders.set(k, v));
      }
      baseHeaders.set(HEADER_PAYMENT_SIGNATURE, headerValue);

      const retryInit: RequestInit = {
        ...init,
        headers: baseHeaders,
      };

      signatureSent = true;
      return await fetchFn(input, retryInit);
    } catch (err) {
      if (!signatureSent) refundDaily(origin, amountUsdc);
      throw err;
    }
  };
}
