/**
 * Solana SPL-BAT prepaid pass verification and claim handler for Brave Leo BYOM / Passki AI.
 *
 * Verifies an on-chain Solana mainnet SPL-BAT transfer to the configured recipient
 * using `getTransaction` (`encoding: "jsonParsed"`, `maxSupportedTransactionVersion: 0`,
 * `commitment: "confirmed"`), checks net token balance delta for mint
 * `EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz`, and enforces single-use replay
 * protection in `PasskiLicenseLedger`.
 */
import {
  BAT_PASS_AMOUNT,
  BAT_PASS_CALLS,
  BAT_PASS_DAYS,
  BAT_PASS_RAW_AMOUNT,
  BAT_SOLANA_DECIMALS,
  BAT_SOLANA_MINT,
  buildSolanaBatPayUri,
  formatBatAmount,
  isValidSolanaAddress,
} from '../bat-tokens.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58 } from '@scure/base';
import type { PasskiLicenseLedger } from './agents/passki-license-ledger.js';
import { DEFAULT_PAID_MODEL_ID, OPENROUTER_PAYOUT_LABEL, OPENROUTER_ROUTE_PATH } from './openrouter-suipay.js';
import { recordUsage, type UsageDataset } from './usage-stat.js';

export const DEFAULT_SOLANA_RPC_URL = 'https://solana-rpc.publicnode.com';
/** Matches `creator:${OPENROUTER_PAYOUT_LABEL}` without reading openrouter-suipay during module init (avoids circular TDZ). */
export const BAT_SOLANA_PASS_LEDGER = 'creator:brando';

const SOLANA_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
const PASS_HASH_RE = /^[0-9a-f]{64}$/;
/** A BAT payment must be claimed within a day of landing on chain. */
export const BAT_PASS_MAX_AGE_MS = 24 * 3_600_000;

/**
 * The Solana Pay `reference` for one pass: a key derived from its SHA-256 hash.
 * The payer's wallet adds it to the transfer as a read-only account, so the transfer can
 * only load that pass. Anyone who copies the signature can at most load the payer's own pass.
 */
export function batPassReference(passHash: string): string {
  return base58.encode(sha256(new TextEncoder().encode(`passki-bat-pass:v1:${passHash.toLowerCase()}`)));
}

export interface SolanaTokenBalanceEntry {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: {
    amount?: string;
    decimals?: number;
    uiAmountString?: string;
  };
}

export interface SolanaParsedTransaction {
  slot?: number;
  blockTime?: number | null;
  meta: {
    err: unknown;
    preTokenBalances?: SolanaTokenBalanceEntry[] | null;
    postTokenBalances?: SolanaTokenBalanceEntry[] | null;
  } | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string; signer?: boolean }>;
    };
  };
}

export interface BatSolanaVerifyOptions {
  recipient: string;
  requiredRawAmount?: bigint;
  mint?: string;
  /** Solana Pay reference the transfer must carry as an account key. */
  reference?: string;
  /** Oldest accepted transfer, by its block time. */
  maxAgeMs?: number;
  now?: number;
}

export interface BatSolanaVerifyDeps {
  rpcUrl?: string;
  fetch?: typeof fetch;
  fetchTx?: (txSignature: string) => Promise<SolanaParsedTransaction | null>;
}

export type BatSolanaVerifyResult =
  | {
      ok: true;
      txSignature: string;
      payer: string;
      recipient: string;
      mint: string;
      receivedRaw: bigint;
      explorer: string;
    }
  | {
      ok: false;
      status: 400 | 402 | 502 | 503;
      error: string;
    };

export function resolveSolanaRpcUrl(env: { HELIUS_API_KEY?: string; SOLANA_RPC_URL?: string }): string {
  if (env.SOLANA_RPC_URL?.trim()) return env.SOLANA_RPC_URL.trim();
  if (env.HELIUS_API_KEY?.trim()) {
    return `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(env.HELIUS_API_KEY.trim())}`;
  }
  return DEFAULT_SOLANA_RPC_URL;
}

export async function fetchSolanaTransaction(
  txSignature: string,
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SolanaParsedTransaction | null> {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [
        txSignature,
        {
          encoding: 'jsonParsed',
          maxSupportedTransactionVersion: 0,
          commitment: 'confirmed',
        },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`Solana RPC returned HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    result?: SolanaParsedTransaction | null;
    error?: { message?: string };
  };
  if (json.error) {
    throw new Error(json.error.message || 'Solana RPC error');
  }
  return json.result ?? null;
}

function rawAmountOf(entry: SolanaTokenBalanceEntry): bigint {
  const s = entry.uiTokenAmount?.amount;
  if (!s || !/^\d+$/.test(s)) return 0n;
  return BigInt(s);
}

function inferPayer(
  tx: SolanaParsedTransaction,
  mint: string,
  recipient: string,
): string {
  const pre = tx.meta?.preTokenBalances ?? [];
  const post = tx.meta?.postTokenBalances ?? [];
  const postByIdx = new Map<number, bigint>();
  for (const e of post) {
    if (e.mint === mint) postByIdx.set(e.accountIndex, rawAmountOf(e));
  }
  for (const e of pre) {
    if (e.mint !== mint || !e.owner || e.owner === recipient) continue;
    const before = rawAmountOf(e);
    const after = postByIdx.get(e.accountIndex) ?? 0n;
    if (before > after) return e.owner;
  }
  const keys = tx.transaction?.message?.accountKeys ?? [];
  for (const k of keys) {
    if (typeof k === 'string') return k;
    if (k.signer && k.pubkey) return k.pubkey;
  }
  const first = keys[0];
  return typeof first === 'string' ? first : (first?.pubkey ?? 'unknown');
}

/**
 * Verify that a confirmed Solana transaction delivered at least `requiredRawAmount`
 * of SPL-BAT (`EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz`) to `recipient`.
 */
export async function verifySolanaSplBatPayment(
  txSignatureRaw: string,
  opts: BatSolanaVerifyOptions,
  deps: BatSolanaVerifyDeps = {},
): Promise<BatSolanaVerifyResult> {
  const txSignature = txSignatureRaw.trim();
  if (!SOLANA_SIG_RE.test(txSignature)) {
    return { ok: false, status: 400, error: 'Invalid Solana transaction signature' };
  }
  const recipient = opts.recipient.trim();
  if (!isValidSolanaAddress(recipient)) {
    return { ok: false, status: 503, error: 'Solana BAT payout recipient is not configured' };
  }
  const mint = opts.mint ?? BAT_SOLANA_MINT;
  const required = opts.requiredRawAmount ?? BAT_PASS_RAW_AMOUNT;

  let tx: SolanaParsedTransaction | null;
  try {
    tx = deps.fetchTx
      ? await deps.fetchTx(txSignature)
      : await fetchSolanaTransaction(txSignature, deps.rpcUrl ?? DEFAULT_SOLANA_RPC_URL, deps.fetch ?? fetch);
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: `Solana RPC lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!tx || !tx.meta) {
    return { ok: false, status: 402, error: 'Solana transaction not found or not yet confirmed' };
  }
  if (tx.meta.err !== null && tx.meta.err !== undefined) {
    return { ok: false, status: 402, error: 'Solana transaction failed on-chain (meta.err is non-null)' };
  }
  if (opts.reference) {
    const keys = (tx.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === 'string' ? k : k.pubkey));
    if (!keys.includes(opts.reference)) {
      return {
        ok: false,
        status: 402,
        error: `This transfer was not made for this pass: it must include the Solana Pay reference ${opts.reference}. Pay with the solanaPayUri for this pass.`,
      };
    }
  }
  if (opts.maxAgeMs !== undefined) {
    if (typeof tx.blockTime !== 'number') {
      return { ok: false, status: 402, error: 'Solana transaction is not finalized yet; retry in a few seconds' };
    }
    if ((opts.now ?? Date.now()) - tx.blockTime * 1000 > opts.maxAgeMs) {
      return { ok: false, status: 402, error: 'This transfer is more than 24 hours old; BAT passes must be claimed within a day of paying' };
    }
  }

  const preBalances = new Map<number, bigint>();
  for (const entry of tx.meta.preTokenBalances ?? []) {
    if (entry.mint === mint && entry.owner === recipient) {
      preBalances.set(entry.accountIndex, rawAmountOf(entry));
    }
  }

  const seenIndices = new Set<number>(preBalances.keys());
  const postBalances = new Map<number, bigint>();
  for (const entry of tx.meta.postTokenBalances ?? []) {
    if (entry.mint === mint && entry.owner === recipient) {
      seenIndices.add(entry.accountIndex);
      postBalances.set(entry.accountIndex, rawAmountOf(entry));
    }
  }

  let netReceived = 0n;
  for (const idx of seenIndices) {
    const before = preBalances.get(idx) ?? 0n;
    const after = postBalances.get(idx) ?? 0n;
    netReceived += after - before;
  }

  if (netReceived <= 0n) {
    return {
      ok: false,
      status: 402,
      error: `Transaction did not credit SPL-BAT (${mint}) to recipient ${recipient}`,
    };
  }
  if (netReceived < required) {
    return {
      ok: false,
      status: 402,
      error: `Insufficient SPL-BAT payment: received ${formatBatAmount(netReceived, BAT_SOLANA_DECIMALS)} BAT, required ${formatBatAmount(required, BAT_SOLANA_DECIMALS)} BAT`,
    };
  }

  const payer = inferPayer(tx, mint, recipient);
  return {
    ok: true,
    txSignature,
    payer,
    recipient,
    mint,
    receivedRaw: netReceived,
    explorer: `https://solscan.io/tx/${txSignature}`,
  };
}

export interface BatPassEnv {
  BAT_SOLANA_RECIPIENT?: string;
  HELIUS_API_KEY?: string;
  SOLANA_RPC_URL?: string;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  USAGE_STATS?: UsageDataset;
}

type BatPassLedger = Pick<PasskiLicenseLedger, 'buyPass' | 'hasPassBuy'>;

export interface BatPassDeps {
  resolveSolanaPayTo?: () => Promise<string | null>;
  fetch?: typeof fetch;
  fetchTx?: (txSignature: string) => Promise<SolanaParsedTransaction | null>;
  now?: () => number;
  getLedger?: (ns: DurableObjectNamespace<PasskiLicenseLedger>, name: string) => Promise<BatPassLedger>;
}

const defaultLedgerLookup: NonNullable<BatPassDeps['getLedger']> = async (ns, name) =>
  (await import('agents')).getAgentByName(ns, name) as never;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    },
  });

export async function resolveBatSolanaRecipient(
  env: Pick<BatPassEnv, 'BAT_SOLANA_RECIPIENT'>,
  resolveSolanaPayTo?: () => Promise<string | null>,
): Promise<{ recipient: string | null; source: 'env' | 'ens' | 'none' }> {
  const fromEnv = env.BAT_SOLANA_RECIPIENT?.trim();
  if (fromEnv && isValidSolanaAddress(fromEnv)) {
    return { recipient: fromEnv, source: 'env' };
  }
  if (resolveSolanaPayTo) {
    const resolved = (await resolveSolanaPayTo())?.trim() ?? '';
    if (resolved && isValidSolanaAddress(resolved)) {
      return { recipient: resolved, source: 'ens' };
    }
  }
  return { recipient: null, source: 'none' };
}

/** GET /api/ai/v1/bat/pass — discovery & terms for Solana SPL-BAT Brave Leo BYOM passes. */
export async function handleBatPassTerms(
  env: BatPassEnv,
  origin: string,
  deps: Pick<BatPassDeps, 'resolveSolanaPayTo'> = {},
  /** SHA-256 of the pass secret (?hash=). Only with it is there a payable, pass-bound link. */
  passHash?: string | null,
): Promise<Response> {
  const hash = passHash && PASS_HASH_RE.test(passHash.toLowerCase()) ? passHash.toLowerCase() : null;
  const reference = hash ? batPassReference(hash) : null;
  let recipientInfo: { recipient: string | null; source: 'env' | 'ens' | 'none' };
  try {
    recipientInfo = await resolveBatSolanaRecipient(env, deps.resolveSolanaPayTo);
  } catch {
    return json({ error: { message: 'Solana BAT payout lookup unavailable', type: 'unavailable' } }, 503);
  }

  return json({
    available: Boolean(recipientInfo.recipient && env.PASSKI_LICENSE_LEDGER),
    asset: 'BAT',
    standard: 'SPL',
    network: 'solana:mainnet',
    mint: BAT_SOLANA_MINT,
    decimals: BAT_SOLANA_DECIMALS,
    recipient: recipientInfo.recipient,
    recipientSource: recipientInfo.source,
    requiredBat: BAT_PASS_AMOUNT,
    requiredRawAmount: BAT_PASS_RAW_AMOUNT.toString(),
    calls: BAT_PASS_CALLS,
    validDays: BAT_PASS_DAYS,
    claimEndpoint: `${origin}${OPENROUTER_ROUTE_PATH}/pass/{sha256}/bat`,
    redeemEndpoint: `${origin}/api/ai/v1/chat/completions`,
    passHash: hash,
    reference,
    solanaPayUri: recipientInfo.recipient && reference
      ? buildSolanaBatPayUri(recipientInfo.recipient, BAT_PASS_AMOUNT, 'Passki AI 100-Call BAT Pass', reference)
      : null,
    ...(reference ? {} : { howToPay: `Add ?hash=<sha256 of your pass secret> for a Solana Pay link bound to your pass.` }),
  });
}

/**
 * POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash/bat
 *
 * Body: `{ "txSignature": "<solana-base58-signature>" }` (or header `X-Solana-Tx-Signature`).
 * Loads 100 Brave Leo BYOM / Passki AI calls onto the SHA-256 pass hash once the
 * 10 BAT SPL transfer to the configured Solana recipient is verified on-chain.
 */
export async function handleBuyPassWithBat(
  request: Request,
  env: BatPassEnv,
  deps: BatPassDeps = {},
): Promise<Response> {
  if (!env.PASSKI_LICENSE_LEDGER) {
    return json({ error: { message: 'Pass ledger is not configured on this gateway', type: 'unavailable' } }, 503);
  }
  const url = new URL(request.url);
  const match = url.pathname.match(/\/pass\/([^/]+)\/bat\/?$/);
  const hash = (match?.[1] ?? '').toLowerCase();
  if (!PASS_HASH_RE.test(hash)) {
    return json({ error: { message: 'Pass hash must be a 64-character lowercase hex SHA-256 of your pass secret', type: 'invalid_request_error' } }, 400);
  }

  let recipientInfo: { recipient: string | null; source: 'env' | 'ens' | 'none' };
  try {
    recipientInfo = await resolveBatSolanaRecipient(env, deps.resolveSolanaPayTo);
  } catch {
    return json({ error: { message: 'Solana BAT payout address lookup unavailable', type: 'unavailable' } }, 503);
  }
  if (!recipientInfo.recipient) {
    return json({ error: { message: 'Solana BAT payout address is not configured', type: 'unavailable' } }, 503);
  }

  let txSignature = request.headers.get('x-solana-tx-signature')?.trim() ?? '';
  if (!txSignature) {
    let body: { txSignature?: unknown; signature?: unknown };
    try {
      body = (await request.json()) as { txSignature?: unknown; signature?: unknown };
    } catch {
      return json({ error: { message: 'Send JSON { "txSignature": "<solana-tx-signature>" }', type: 'invalid_request_error' } }, 400);
    }
    const raw = typeof body.txSignature === 'string' ? body.txSignature : typeof body.signature === 'string' ? body.signature : '';
    txSignature = raw.trim();
  }
  if (!txSignature) {
    return json({
      error: 'Payment required',
      requiredBat: BAT_PASS_AMOUNT,
      requiredRawAmount: BAT_PASS_RAW_AMOUNT.toString(),
      mint: BAT_SOLANA_MINT,
      recipient: recipientInfo.recipient,
      calls: BAT_PASS_CALLS,
      validDays: BAT_PASS_DAYS,
      reference: batPassReference(hash),
      solanaPayUri: buildSolanaBatPayUri(recipientInfo.recipient, BAT_PASS_AMOUNT, 'Passki AI 100-Call BAT Pass', batPassReference(hash)),
    }, 402);
  }

  const verified = await verifySolanaSplBatPayment(
    txSignature,
    {
      recipient: recipientInfo.recipient,
      requiredRawAmount: BAT_PASS_RAW_AMOUNT,
      mint: BAT_SOLANA_MINT,
      reference: batPassReference(hash),
      maxAgeMs: BAT_PASS_MAX_AGE_MS,
      now: (deps.now ?? Date.now)(),
    },
    {
      rpcUrl: resolveSolanaRpcUrl(env),
      fetch: deps.fetch,
      fetchTx: deps.fetchTx,
    },
  );
  if (!verified.ok) {
    return json({
      error: verified.error,
      requiredBat: BAT_PASS_AMOUNT,
      requiredRawAmount: BAT_PASS_RAW_AMOUNT.toString(),
      mint: BAT_SOLANA_MINT,
      recipient: recipientInfo.recipient,
      calls: BAT_PASS_CALLS,
      validDays: BAT_PASS_DAYS,
    }, verified.status);
  }

  const clock = deps.now ?? Date.now;
  const now = clock();
  const ledgerKey = `sol-bat:${verified.txSignature}`;
  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, BAT_SOLANA_PASS_LEDGER);
  const repeat = ledger.hasPassBuy ? Boolean(await ledger.hasPassBuy(ledgerKey, hash)) : false;

  const balance = await ledger.buyPass(
    {
      id: `bat_${verified.txSignature.slice(0, 16)}`,
      createdAt: now,
      creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`,
      item: 'brave-leo-byom-bat-pass',
      title: `Passki AI / Brave Leo BYOM, ${BAT_PASS_CALLS} calls (SPL-BAT)`,
      priceMist: BAT_PASS_RAW_AMOUNT.toString(),
      paidMist: verified.receivedRaw.toString(),
      payer: verified.payer,
      agentName: null,
      postQuantum: false,
      digest: ledgerKey,
      network: 'solana:mainnet',
      explorer: verified.explorer,
    },
    hash,
    BAT_PASS_CALLS,
    now + BAT_PASS_DAYS * 86_400_000,
  );

  if (balance === null) {
    return json(
      { error: { message: 'This Solana BAT transaction was already claimed for another pass', type: 'payment_replay' } },
      409,
    );
  }

  if (!repeat) {
    // Paid in BAT, not USDC: counted without a dollar amount, like other non-USDC sales.
    recordUsage(env.USAGE_STATS, 'pass_buy', DEFAULT_PAID_MODEL_ID, 'solana-bat');
  }

  return json({
    pass: {
      callsLeft: balance.left,
      expiresAt: new Date(balance.expiresAt).toISOString(),
      use: `Paste your secret into Brave Leo BYOM API key (Authorization: Bearer) on ${url.origin}/api/ai/v1/chat/completions, or send X-Passki-Pass with POST ${url.origin}${OPENROUTER_ROUTE_PATH}`,
    },
    paid: {
      rail: 'solana-spl-bat',
      txSignature: verified.txSignature,
      payer: verified.payer,
      recipient: verified.recipient,
      amountRaw: verified.receivedRaw.toString(),
      amountBat: formatBatAmount(verified.receivedRaw, BAT_SOLANA_DECIMALS),
      asset: BAT_SOLANA_MINT,
      network: 'solana:mainnet',
      explorer: verified.explorer,
    },
  });
}
