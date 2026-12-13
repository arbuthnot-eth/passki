/**
 * Circle CCTP V2 USDC bridge — server side, mounted at /api/bridge/usdc.
 *
 *   GET  /chains                          supported chains, domains, USDC + CCTP addresses, Forwarding Service status
 *   POST /quote                           { fromChain, toChain, amountUsdcMicro, recipient, fast? } -> quote + ready-to-sign burn payload
 *   GET  /status/:sourceChain/:txHash     Iris V2 attestation status (not_found / pending / complete) + Sui mint readiness
 *   POST /complete                        { sourceChain, txHash, voucherId? } -> verify the Iris attestation; if Sui has not
 *                                         received it yet, return { status: 'ready_to_mint', message, attestation } for the
 *                                         caller's own wallet to mint (it pays ≈0.005 SUI gas). Once Sui's used-nonce table
 *                                         shows it received, report 'minted' and fund the voucher when the burn paid it.
 *                                         The server never signs a Sui transaction: no Sui key on the Worker.
 *   POST /solana/prepare                  { owner, voucherId? | amountMicro + recipientSui } -> a ready-to-sign Solana
 *                                         deposit_for_burn tx (Solana USDC -> native USDC on Sui). Voucher burns are
 *                                         gasless (Passki's SOLANA_SPONSOR_KEY pays fee + event rent) when the key is set;
 *                                         otherwise, and for non-voucher burns, the owner pays (~0.004 SOL rent + fee).
 *   POST /solana/submit                   { signedTxBase64, voucherId? } -> fail-closed policy check, sponsor co-sign
 *                                         (gasless only), broadcast; answers with the /complete call to poll.
 *
 * Attestations are always fetched server-side from Circle's Iris API (never
 * taken from the caller), and the attested message is decoded and checked
 * (source domain, Sui destination, native-USDC burn token, recipient, amount)
 * before anything is minted or a voucher is funded.
 *
 * Sources: https://developers.circle.com/api-reference/cctp/all/get-messages-v2
 *          https://developers.circle.com/api-reference/cctp/all/get-burn-usdc-fees
 *          https://developers.circle.com/cctp/quickstarts/transfer-usdc-sui-arc (Sui receive PTB)
 */

import { Hono } from 'hono';
import {
  CCTP_CHAINS,
  CCTP_DOMAIN,
  CCTP_V2,
  IRIS_API,
  addressToBytes32,
  buildBurnPayload,
  buildQuote,
  bytes32ToAddress,
  chainForDomain,
  decodeCctpMessage,
  formatUsdcMicro,
  voucherBurnAmountMicro,
  isCctpChain,
  isValidRecipient,
  usdcBytes32,
  type CctpChain,
  type DecodedCctpMessage,
  type IrisFeeRow,
} from '../cctp-v2.js';
import type { SponsorVoucher, StoreResult, PaymentRail } from './ika-voucher-store.js';
import { isIkaVoucherId } from '../ika-voucher-message.js';
import { FALLBACK_FAST_FEE_BPS, FINALITY_FAST, maxFeeFor, hexToBytes } from '../cctp-v2.js';
import {
  SUI_CCTP_DOMAIN,
  buildSolanaCctpBurnTx,
  evaluateSolanaCctpSponsorTx,
  isSolanaPubkey,
  parseSolanaSigner,
  signMessage,
  txSignature,
  withSignature,
} from '../solana-cctp.js';
import { base64 as b64 } from '@scure/base';

// ── Iris V2 ───────────────────────────────────────────────────────────

const IRIS_TIMEOUT_MS = 5_000;

async function withTimeout(f: typeof fetch, url: string, ms = IRIS_TIMEOUT_MS): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { return await f(url, { signal: ctl.signal, headers: { accept: 'application/json' } }); } finally { clearTimeout(t); }
}

/** GET /v2/burn/USDC/fees/{src}/{dst}; null when Circle is unreachable or answers garbage (caller falls back). */
export async function fetchIrisFees(sourceDomain: number, destDomain: number, f: typeof fetch = fetch): Promise<IrisFeeRow[] | null> {
  try {
    const res = await withTimeout(f, IRIS_API + '/v2/burn/USDC/fees/' + sourceDomain + '/' + destDomain);
    if (!res.ok) return null;
    const j = (await res.json()) as unknown;
    if (!Array.isArray(j)) return null;
    const rows = j
      .map((r) => ({ finalityThreshold: Number((r as IrisFeeRow).finalityThreshold), minimumFee: Number((r as IrisFeeRow).minimumFee) }))
      .filter((r) => Number.isFinite(r.finalityThreshold) && Number.isFinite(r.minimumFee));
    return rows.length ? rows : null;
  } catch { return null; }
}

export interface IrisMessage {
  status: 'pending' | 'complete';
  message: string | null;
  attestation: string | null;
  eventNonce: string | null;
  decoded: DecodedCctpMessage | null;
}
export type IrisLookup = { found: false } | { found: true; messages: IrisMessage[] };

/** GET /v2/messages/{sourceDomain}?transactionHash= — 404 / empty means Iris has not indexed the burn yet. */
export async function fetchIrisMessages(sourceDomain: number, txHash: string, f: typeof fetch = fetch): Promise<IrisLookup> {
  const res = await withTimeout(f, IRIS_API + '/v2/messages/' + sourceDomain + '?transactionHash=' + encodeURIComponent(txHash));
  if (res.status === 404) return { found: false };
  if (!res.ok) throw new Error('Iris V2 returned HTTP ' + res.status);
  const j = (await res.json()) as { messages?: Array<Record<string, unknown>> };
  const list = Array.isArray(j.messages) ? j.messages : [];
  if (!list.length) return { found: false };
  return {
    found: true,
    messages: list.map((m) => {
      const message = typeof m.message === 'string' && /^0x[0-9a-fA-F]+$/.test(m.message) && m.message.length > 2 ? m.message : null;
      const att = typeof m.attestation === 'string' && /^0x[0-9a-fA-F]+$/.test(m.attestation) ? m.attestation : null;
      let decoded: DecodedCctpMessage | null = null;
      if (message) { try { decoded = decodeCctpMessage(message); } catch { decoded = null; } }
      const complete = m.status === 'complete' && !!att && !!message;
      return { status: complete ? 'complete' as const : 'pending' as const, message, attestation: complete ? att : null, eventNonce: m.eventNonce == null ? null : String(m.eventNonce), decoded };
    }),
  };
}

/** Source transaction id per chain: EVM 0x-hash, Solana signature (base58), Sui digest (base58). */
export function normalizeTxHash(chain: CctpChain, h: unknown): string | null {
  if (typeof h !== 'string') return null;
  if (chain === 'ethereum' || chain === 'base') return /^0x[0-9a-fA-F]{64}$/.test(h) ? h.toLowerCase() : null;
  if (chain === 'solana') return /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(h) ? h : null;
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(h) ? h : null;
}

// ── Message checks ────────────────────────────────────────────────────

export type MessageCheck =
  | { ok: true; sourceChain: CctpChain; toChain: CctpChain; receivedMicro: bigint; mintRecipient: string }
  | { ok: false; error: string };

/** Is this attested message a native-USDC burn from sourceChain? Returns the net amount the recipient gets. */
export function checkBurnMessage(d: DecodedCctpMessage, sourceChain: CctpChain): MessageCheck {
  if (d.version !== 1) return { ok: false, error: 'Not a CCTP V2 message' };
  if (d.sourceDomain !== CCTP_DOMAIN[sourceChain]) return { ok: false, error: 'Message source domain does not match ' + sourceChain };
  const toChain = chainForDomain(d.destinationDomain);
  if (!toChain) return { ok: false, error: 'Unsupported destination domain ' + d.destinationDomain };
  if (d.burn.burnToken.toLowerCase() !== usdcBytes32(sourceChain).toLowerCase()) return { ok: false, error: 'Burn token is not native USDC' };
  if (d.burn.feeExecuted > d.burn.amount) return { ok: false, error: 'Fee exceeds amount' };
  // A non-zero destinationCaller means only that caller can mint it, so a user's wallet never could.
  if (!/^0x0{64}$/i.test(d.destinationCaller)) return { ok: false, error: 'Burn names a destination caller, so only that caller can mint it on Sui' };
  let mintRecipient: string;
  try { mintRecipient = bytes32ToAddress(toChain, d.burn.mintRecipient); } catch { return { ok: false, error: 'Bad mint recipient' }; }
  return { ok: true, sourceChain, toChain, receivedMicro: d.burn.amount - d.burn.feeExecuted, mintRecipient };
}

// ── Sui receive (mint) ────────────────────────────────────────────────

import { SUI_MINT_GAS_BUDGET_MIST } from '../cctp-v2.js';
export { SUI_MINT_GAS_BUDGET_MIST };

export const CCTP_MINT_SCOPE_BASE = {
  messageTransmitterPackage: CCTP_V2.sui.packages.messageTransmitter,
  tokenMessengerMinterPackage: CCTP_V2.sui.packages.tokenMessengerMinter,
  stablecoinHandlerPackage: CCTP_V2.sui.packages.stablecoinHandler,
  usdcType: CCTP_V2.sui.usdc,
  allowedSharedObjects: [
    CCTP_V2.sui.objects.messageTransmitterState, CCTP_V2.sui.objects.tokenMessengerMinterState,
    CCTP_V2.sui.objects.stablecoinHandlerState, CCTP_V2.sui.objects.usdcTreasury,
    CCTP_V2.sui.objects.denyList, CCTP_V2.sui.objects.clock,
  ],
  maxBudgetMist: SUI_MINT_GAS_BUDGET_MIST,
};

export interface BridgeEnv {
  SPONSOR_RATE_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  PASSKI_OPERATOR_TOKEN?: string;
  /** Solana fee payer for gasless voucher burns (base58 64-byte keypair, JSON byte array, or hex/base64 seed). */
  SOLANA_SPONSOR_KEY?: string;
  HELIUS_API_KEY?: string;
  [k: string]: unknown;
}

/** Sui CCTP MessageTransmitter `used_nonces` table (Table<u256, bool> inside State 0x0c06…230c). */
export const SUI_USED_NONCES_TABLE = '0xbba37efd54bae90f23dd707f8189970c7c80d9fc36aa15d2d48afa61a14fc338';
const SUI_GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';

/** BCS of a u256 key: the 32-byte nonce, little-endian, base64. */
export function nonceU256Bcs(nonceHex: string): string {
  const v = BigInt(nonceHex);
  const b = new Uint8Array(32);
  for (let i = 0, x = v; i < 32; i++, x >>= 8n) b[i] = Number(x & 0xffn);
  let s = ''; for (const c of b) s += String.fromCharCode(c);
  return btoa(s);
}

/** Has Sui's MessageTransmitter received this nonce (i.e. the USDC was minted, by anyone)? Read-only GraphQL. */
export async function defaultNonceUsedOnSui(nonceHex: string, f: typeof fetch = fetch): Promise<boolean> {
  const query = `query($b: Base64!) { address(address: "${SUI_USED_NONCES_TABLE}") { dynamicField(name: { type: "u256", bcs: $b }) { name { json } } } }`;
  const res = await f(SUI_GRAPHQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { b: nonceU256Bcs(nonceHex) } }) });
  const j = (await res.json()) as { data?: { address?: { dynamicField?: unknown } | null }; errors?: unknown[] };
  if (!res.ok || j.errors?.length || !j.data) throw new Error('Sui GraphQL nonce lookup failed');
  return !!j.data.address?.dynamicField;
}

// ── Voucher funding hook ──────────────────────────────────────────────

export interface BridgeVoucherBackend {
  get(id: string): Promise<SponsorVoucher | null>;
  fund(id: string, p: { rail: PaymentRail; ref: string; paidMicro: number }): Promise<StoreResult>;
}

export interface UsdcBridgeDeps {
  now?: () => number;
  fetch?: typeof fetch;
  fetchFees?: (sourceDomain: number, destDomain: number) => Promise<IrisFeeRow[] | null>;
  fetchMessages?: (sourceDomain: number, txHash: string) => Promise<IrisLookup>;
  /** Defaults to a GraphQL read of Sui's used-nonce table. */
  nonceUsedOnSui?: (nonceHex: string) => Promise<boolean>;
  voucherBackend?: (env: BridgeEnv) => BridgeVoucherBackend;
  /** Voucher treasury on Sui (mintRecipient that funds vouchers). */
  treasury?: string;
  publicVoucher?: (v: SponsorVoucher, origin: string) => unknown;
  /** Solana JSON-RPC (getLatestBlockhash, sendTransaction). Defaults to Helius when HELIUS_API_KEY is set, else publicnode. */
  solanaRpc?: (env: BridgeEnv, method: string, params: unknown[]) => Promise<unknown>;
}

const DEFAULT_SOLANA_RPC = 'https://solana-rpc.publicnode.com';
export async function defaultSolanaRpc(env: BridgeEnv, method: string, params: unknown[], f: typeof fetch = fetch): Promise<unknown> {
  const url = env.HELIUS_API_KEY ? 'https://mainnet.helius-rpc.com/?api-key=' + encodeURIComponent(env.HELIUS_API_KEY) : DEFAULT_SOLANA_RPC;
  const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await res.json().catch(() => ({}))) as { result?: unknown; error?: { message?: string } };
  if (j.error) throw new Error(j.error.message ?? method + ' failed');
  if (!res.ok) throw new Error('Solana RPC HTTP ' + res.status);
  return j.result;
}

/** The configured gasless sponsor, or null (never throws, never echoes the secret). */
export const solanaSponsorOf = (env: BridgeEnv | undefined) => parseSolanaSigner(env?.SOLANA_SPONSOR_KEY);
/** Largest legacy Solana transaction (packet data size). */
const SOLANA_TX_MAX_BYTES = 1232;


export function chainsView() {
  return CCTP_CHAINS.map((c) => {
    const i = CCTP_V2[c];
    const base = { chain: c, name: i.name, domain: i.domain, kind: i.kind, usdcDecimals: 6, usdc: i.usdc, fastTransfer: i.fastTransfer, forwardingService: i.forwardingService };
    if (i.kind === 'evm') return { ...base, chainId: i.chainId, contracts: { tokenMessengerV2: i.tokenMessenger, messageTransmitterV2: i.messageTransmitter, tokenMinterV2: i.tokenMinter } };
    if (i.kind === 'solana') return { ...base, programs: { tokenMessengerMinterV2: i.tokenMessengerMinter, messageTransmitterV2: i.messageTransmitter } };
    return { ...base, packages: i.packages, objects: i.objects, claimedBy: 'receiver wallet (pays ≈0.005 SUI gas)' };
  });
}

function micro(v: unknown): bigint | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return BigInt(v);
  if (typeof v === 'string' && /^[1-9][0-9]{0,15}$/.test(v)) return BigInt(v);
  return null;
}

export function createUsdcBridgeApp(deps: UsdcBridgeDeps = {}) {
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const fetchFees = deps.fetchFees ?? ((s: number, d: number) => fetchIrisFees(s, d, f));
  const fetchMessages = deps.fetchMessages ?? ((s: number, h: string) => fetchIrisMessages(s, h, f));
  const nonceUsedOnSui = deps.nonceUsedOnSui ?? ((n: string) => defaultNonceUsedOnSui(n, deps.fetch ?? fetch));
  const app = new Hono<{ Bindings: BridgeEnv }>();

  const treasuryOf = async () => deps.treasury ?? (await import('./ika-voucher-routes.js')).VOUCHER_PAY_TO;
  const backendOf = async (env: BridgeEnv): Promise<BridgeVoucherBackend> => {
    if (deps.voucherBackend) return deps.voucherBackend(env);
    const { durableVoucherBackend } = await import('./ika-voucher-routes.js');
    return durableVoucherBackend(env as never);
  };
  const viewOf = async (v: SponsorVoucher, origin: string) => {
    if (deps.publicVoucher) return deps.publicVoucher(v, origin);
    const { _publicVoucherForTesting } = await import('./ika-voucher-routes.js');
    return _publicVoucherForTesting(v, origin);
  };

  const solanaRpc = deps.solanaRpc ?? ((env: BridgeEnv, m: string, p: unknown[]) => defaultSolanaRpc(env, m, p, f));

  app.get('/chains', (c) => c.json({
    ok: true,
    protocol: 'Circle CCTP V2',
    solanaGasless: !!solanaSponsorOf(c.env),
    iris: IRIS_API,
    chains: chainsView(),
    notes: [
      'USDC is burned on the source chain and minted natively 1:1 on the destination (no wrapped tokens).',
      'Sui is a Standard-only source and is not a Circle Forwarding Service destination; the receiver claims Sui mints with their own wallet (≈0.005 SUI gas); Passki verifies and never signs.',
    ],
    sources: [
      'https://developers.circle.com/cctp/concepts/supported-chains-and-domains',
      'https://developers.circle.com/cctp/references/contract-addresses',
      'https://developers.circle.com/cctp/references/solana-programs',
      'https://developers.circle.com/cctp/references/sui-packages',
    ],
  }));

  app.post('/quote', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const { fromChain, toChain } = body;
    if (!isCctpChain(fromChain) || !isCctpChain(toChain)) return c.json({ ok: false, error: 'fromChain and toChain must be one of ' + CCTP_CHAINS.join(', ') }, 400);
    if (fromChain === toChain) return c.json({ ok: false, error: 'fromChain and toChain must differ' }, 400);
    const amount = micro(body.amountUsdcMicro);
    if (amount === null) return c.json({ ok: false, error: 'amountUsdcMicro must be a positive integer (6 decimals)' }, 400);
    if (!isValidRecipient(toChain, body.recipient)) return c.json({ ok: false, error: 'recipient is not a valid ' + toChain + ' address' }, 400);
    const fees = await fetchFees(CCTP_DOMAIN[fromChain], CCTP_DOMAIN[toChain]).catch(() => null);
    let quote;
    try { quote = buildQuote({ fromChain, toChain, amountMicro: amount, fast: body.fast === undefined ? true : !!body.fast, fees }); }
    catch (e) { return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400); }
    const owner = typeof body.sender === 'string' ? body.sender : undefined;
    const burn = buildBurnPayload({
      fromChain, toChain, amountMicro: amount, recipient: body.recipient as string,
      maxFeeMicro: BigInt(quote.maxFeeMicro), minFinalityThreshold: quote.minFinalityThreshold, owner,
    });
    return c.json({
      ok: true, quote, burn,
      amountUsdc: formatUsdcMicro(amount), minReceivedUsdc: formatUsdcMicro(BigInt(quote.minReceivedMicro)),
      next: toChain === 'sui'
        ? 'Sign the burn, then POST /api/bridge/usdc/complete { sourceChain, txHash }: when it answers ready_to_mint, claim on Sui with your own wallet (≈0.005 SUI gas).'
        : 'Sign the burn, poll GET /api/bridge/usdc/status/' + fromChain + '/<txHash>, then call receiveMessage on ' + CCTP_V2[toChain].name + ' with the attestation.',
    });
  });

  app.get('/status/:sourceChain/:txHash', async (c) => {
    const sourceChain = c.req.param('sourceChain');
    if (!isCctpChain(sourceChain)) return c.json({ ok: false, error: 'Unsupported sourceChain' }, 400);
    const txHash = normalizeTxHash(sourceChain, c.req.param('txHash'));
    if (!txHash) return c.json({ ok: false, error: 'txHash is not a valid ' + sourceChain + ' transaction id' }, 400);
    let lookup: IrisLookup;
    try { lookup = await fetchMessages(CCTP_DOMAIN[sourceChain], txHash); } catch (e) { return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
    if (!lookup.found) return c.json({ ok: true, status: 'not_found', sourceChain, txHash, messages: [], suiMintReady: false });
    const messages = lookup.messages.map((m) => {
      const chk = m.decoded ? checkBurnMessage(m.decoded, sourceChain) : null;
      return {
        status: m.status, eventNonce: m.eventNonce,
        toChain: chk?.ok ? chk.toChain : null,
        mintRecipient: chk?.ok ? chk.mintRecipient : null,
        amountMicro: m.decoded ? m.decoded.burn.amount.toString() : null,
        feeExecutedMicro: m.decoded ? m.decoded.burn.feeExecuted.toString() : null,
        receivedMicro: chk?.ok ? chk.receivedMicro.toString() : null,
        valid: !!chk?.ok, ...(chk && !chk.ok ? { invalidReason: chk.error } : {}),
        message: m.message, attestation: m.attestation,
      };
    });
    const status = messages.some((m) => m.status === 'complete') ? 'complete' : 'pending';
    return c.json({ ok: true, status, sourceChain, txHash, messages, suiMintReady: messages.some((m) => m.status === 'complete' && m.valid && m.toChain === 'sui') });
  });

  app.post('/complete', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const sourceChain = body.sourceChain;
    if (!isCctpChain(sourceChain) || sourceChain === 'sui') return c.json({ ok: false, error: 'sourceChain must be ethereum, base or solana (Sui mints are completed here)' }, 400);
    const txHash = normalizeTxHash(sourceChain, body.txHash);
    if (!txHash) return c.json({ ok: false, error: 'txHash is not a valid ' + sourceChain + ' transaction id' }, 400);
    const voucherId = body.voucherId === undefined || body.voucherId === null || body.voucherId === '' ? null : body.voucherId;
    if (voucherId !== null && !isIkaVoucherId(voucherId)) return c.json({ ok: false, error: 'Invalid voucherId' }, 400);
    const origin = new URL(c.req.url).origin;

    let lookup: IrisLookup;
    try { lookup = await fetchMessages(CCTP_DOMAIN[sourceChain], txHash); } catch (e) { return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
    if (!lookup.found) return c.json({ ok: true, status: 'not_found', retryAfterSec: 5 }, 202);

    const treasury = await treasuryOf();
    const treasuryB32 = addressToBytes32('sui', treasury);
    const toSui = lookup.messages.filter((m) => m.decoded && m.decoded.destinationDomain === CCTP_DOMAIN.sui);
    if (!toSui.length) return c.json({ ok: false, error: 'This burn does not mint on Sui; complete it on the destination chain' }, 422);
    const pick = voucherId ? toSui.find((m) => m.decoded!.burn.mintRecipient.toLowerCase() === treasuryB32) : toSui[0];
    if (!pick) return c.json({ ok: false, error: 'Burn does not pay the Passki treasury, so it cannot fund a voucher' }, 422);
    const chk = checkBurnMessage(pick.decoded!, sourceChain);
    if (!chk.ok) return c.json({ ok: false, error: chk.error }, 422);
    if (pick.status !== 'complete' || !pick.message || !pick.attestation) return c.json({ ok: true, status: 'pending', retryAfterSec: 5 }, 202);

    // Price checks first, so an underpaying burn never even gets a ready-to-mint payload for a voucher.
    let backend: BridgeVoucherBackend | null = null;
    let voucher: SponsorVoucher | null = null;
    if (voucherId) {
      try { backend = await backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
      voucher = await backend.get(voucherId);
      if (!voucher) return c.json({ ok: false, error: 'Voucher not found' }, 404);
      if (voucher.payTo.toLowerCase() !== treasury.toLowerCase()) return c.json({ ok: false, error: 'Voucher is not payable to the treasury' }, 409);
      if (voucher.status === 'expired') return c.json({ ok: false, error: 'Voucher payment window has expired' }, 410);
      if (chk.receivedMicro < BigInt(voucher.usdcPriceMicro)) return c.json({ ok: false, error: 'Bridged amount ' + formatUsdcMicro(chk.receivedMicro) + ' USDC does not cover the voucher price ' + formatUsdcMicro(voucher.usdcPriceMicro) }, 402);
      // Bind the burn to this voucher: it must carry exactly the amount this voucher asked for (the price tail is
      // unique per voucher), so a public treasury burn made for someone else's voucher cannot fund this one.
      if (pick.decoded!.burn.amount !== voucherBurnAmountMicro(BigInt(voucher.usdcPriceMicro))) {
        return c.json({ ok: false, error: 'This burn was not made for this voucher (amount ' + formatUsdcMicro(pick.decoded!.burn.amount) + ' USDC, expected ' + formatUsdcMicro(voucherBurnAmountMicro(BigInt(voucher.usdcPriceMicro))) + ')' }, 409);
      }
    }

    const base = {
      sourceChain, txHash, toChain: 'sui', mintRecipient: chk.mintRecipient,
      receivedMicro: chk.receivedMicro.toString(), receivedUsdc: formatUsdcMicro(chk.receivedMicro),
    };
    let received: boolean;
    try { received = await nonceUsedOnSui(pick.decoded!.nonce); } catch (e) { return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502); }
    if (!received) {
      return c.json({ ok: true, status: 'ready_to_mint', ...base, message: pick.message, attestation: pick.attestation, gas: 'caller pays Sui gas (≈0.005 SUI)' });
    }

    const result: Record<string, unknown> = { ok: true, status: 'minted', ...base };
    if (backend && voucher && voucherId) {
      const ref = 'cctp:' + pick.decoded!.sourceDomain + ':' + pick.decoded!.nonce.toLowerCase();
      let funded: StoreResult = voucher.status === 'pending'
        ? await backend.fund(voucherId, { rail: 'cctp', ref, paidMicro: Number(chk.receivedMicro) })
        : { ok: true, voucher };
      if (!funded.ok && funded.code === 'bad_state') {
        const now = await backend.get(voucherId);
        if (now && now.status !== 'pending' && now.status !== 'expired') funded = { ok: true, voucher: now };
      }
      if (!funded.ok) return c.json({ ...result, ok: false, error: funded.error, voucherError: funded.code }, 409);
      result.voucher = await viewOf(funded.voucher, origin);
    }
    return c.json(result);
  });

  // ── Solana -> Sui deposit_for_burn (1-tap, optionally gasless) ─────

  /** Pending voucher payable to the treasury, or an error response tuple. */
  const voucherFor = async (env: BridgeEnv, voucherId: unknown): Promise<{ voucher: SponsorVoucher; treasury: string } | { error: string; status: 400 | 404 | 409 | 410 | 503 }> => {
    if (!isIkaVoucherId(voucherId)) return { error: 'Invalid voucherId', status: 400 };
    let backend: BridgeVoucherBackend;
    try { backend = await backendOf(env); } catch { return { error: 'Voucher store unavailable', status: 503 }; }
    const voucher = await backend.get(voucherId);
    if (!voucher) return { error: 'Voucher not found', status: 404 };
    const treasury = await treasuryOf();
    if (voucher.payTo.toLowerCase() !== treasury.toLowerCase()) return { error: 'Voucher is not payable to the treasury', status: 409 };
    if (voucher.status === 'expired') return { error: 'Voucher payment window has expired', status: 410 };
    if (voucher.status !== 'pending') return { error: 'Voucher is already ' + voucher.status, status: 409 };
    return { voucher, treasury };
  };

  app.post('/solana/prepare', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const owner = body.owner;
    if (!isSolanaPubkey(owner)) return c.json({ ok: false, error: 'owner must be a Solana public key (base58)' }, 400);
    const voucherId = body.voucherId === undefined || body.voucherId === null || body.voucherId === '' ? null : body.voucherId;

    let amount: bigint, maxFee: bigint, minFinality: number, recipientSui: string;
    if (voucherId !== null) {
      const v = await voucherFor(c.env, voucherId);
      if ('error' in v) return c.json({ ok: false, error: v.error }, v.status);
      if (body.recipientSui !== undefined && String(body.recipientSui).toLowerCase() !== v.treasury.toLowerCase()) return c.json({ ok: false, error: 'Voucher burns always mint to the Passki treasury' }, 400);
      amount = voucherBurnAmountMicro(BigInt(v.voucher.usdcPriceMicro));
      maxFee = maxFeeFor(amount, FALLBACK_FAST_FEE_BPS);
      minFinality = FINALITY_FAST;
      recipientSui = v.treasury;
      const want = micro(body.amountMicro);
      if (body.amountMicro !== undefined && want !== amount) return c.json({ ok: false, error: 'Voucher burns must carry exactly ' + formatUsdcMicro(amount) + ' USDC' }, 400);
    } else {
      const a = micro(body.amountMicro);
      if (a === null) return c.json({ ok: false, error: 'amountMicro must be a positive integer (6 decimals)' }, 400);
      if (!isValidRecipient('sui', body.recipientSui)) return c.json({ ok: false, error: 'recipientSui must be a 0x + 64 hex Sui address' }, 400);
      const fees = await fetchFees(CCTP_DOMAIN.solana, CCTP_DOMAIN.sui).catch(() => null);
      let q;
      try { q = buildQuote({ fromChain: 'solana', toChain: 'sui', amountMicro: a, fast: true, fees }); }
      catch (e) { return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400); }
      amount = a; maxFee = BigInt(q.maxFeeMicro); minFinality = q.minFinalityThreshold; recipientSui = body.recipientSui as string;
    }
    if (amount < 100_000n) return c.json({ ok: false, error: 'Minimum Solana CCTP burn is 0.10 USDC' }, 400);

    const sponsor = solanaSponsorOf(c.env);
    // Passki pays SOL only for voucher burns (their USDC lands in Passki's treasury), never for arbitrary bridges.
    const gasless = !!sponsor && voucherId !== null && sponsor.publicKey !== owner;
    const payer = gasless ? sponsor!.publicKey : owner;

    let bh: { value?: { blockhash?: string; lastValidBlockHeight?: number } };
    try { bh = (await solanaRpc(c.env, 'getLatestBlockhash', [{ commitment: 'confirmed' }])) as typeof bh; }
    catch (e) { return c.json({ ok: false, error: 'Solana RPC: ' + (e instanceof Error ? e.message : String(e)) }, 502); }
    const blockhash = bh?.value?.blockhash;
    if (typeof blockhash !== 'string' || !isSolanaPubkey(blockhash)) return c.json({ ok: false, error: 'Solana RPC returned no blockhash' }, 502);

    const built = buildSolanaCctpBurnTx({
      owner, feePayer: payer, eventRentPayer: payer, recentBlockhash: blockhash,
      amountMicro: amount, mintRecipient: hexToBytes(addressToBytes32('sui', recipientSui)), maxFeeMicro: maxFee, minFinalityThreshold: minFinality,
    });
    return c.json({
      ok: true, gasless, txBase64: built.txBase64, feePayer: built.feePayer, eventRentPayer: built.eventRentPayer, owner,
      messageSentEventData: built.messageSentEventData, burnTokenAccount: built.burnTokenAccount,
      amountMicro: amount.toString(), usdcAmount: formatUsdcMicro(amount), maxFeeMicro: maxFee.toString(), minFinalityThreshold: minFinality,
      destinationDomain: SUI_CCTP_DOMAIN, recipientSui, ...(voucherId ? { voucherId } : {}),
      lastValidBlockHeight: bh.value?.lastValidBlockHeight ?? null,
      submitUrl: '/api/bridge/usdc/solana/submit', completeUrl: '/api/bridge/usdc/complete',
      ...(gasless ? {} : { note: 'Your wallet pays the Solana fee and the CCTP event rent (~0.004 SOL).' }),
    });
  });

  app.post('/solana/submit', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const raw = body.signedTxBase64;
    if (typeof raw !== 'string' || raw.length > 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return c.json({ ok: false, error: 'signedTxBase64 must be a base64 Solana transaction' }, 400);
    let bytes: Uint8Array;
    try { bytes = b64.decode(raw); } catch { return c.json({ ok: false, error: 'signedTxBase64 is not valid base64' }, 400); }
    if (bytes.length > SOLANA_TX_MAX_BYTES) return c.json({ ok: false, error: 'Transaction too large' }, 400);
    const voucherId = body.voucherId === undefined || body.voucherId === null || body.voucherId === '' ? null : body.voucherId;

    let expect: { expectMintRecipient?: Uint8Array; expectAmountMicro?: bigint } = {};
    if (voucherId !== null) {
      const v = await voucherFor(c.env, voucherId);
      if ('error' in v) return c.json({ ok: false, error: v.error }, v.status);
      expect = { expectMintRecipient: hexToBytes(addressToBytes32('sui', v.treasury)), expectAmountMicro: voucherBurnAmountMicro(BigInt(v.voucher.usdcPriceMicro)) };
    }
    const sponsor = solanaSponsorOf(c.env);
    const verdict = evaluateSolanaCctpSponsorTx(bytes, { sponsorPubkey: sponsor?.publicKey ?? null, ...expect });
    if (!verdict.ok) return c.json({ ok: false, error: verdict.error }, 403);

    let signed = bytes;
    if (verdict.sponsored) {
      if (!sponsor) return c.json({ ok: false, error: 'Gasless Solana sponsorship is not configured' }, 403);
      if (voucherId === null) return c.json({ ok: false, error: 'Passki only sponsors Solana burns that pay a dWallet voucher' }, 403);
      if (c.env.SPONSOR_RATE_LIMITER) {
        const { success } = await c.env.SPONSOR_RATE_LIMITER.limit({ key: 'sol-cctp:' + verdict.owner }).catch(() => ({ success: false }));
        if (!success) return c.json({ ok: false, error: 'Too many sponsored burns; try again shortly' }, 429);
      }
      signed = withSignature(bytes, sponsor.publicKey, signMessage(sponsor.seed, verdict.parsed.message));
    }
    const expectedSig = txSignature(signed);
    let sent: unknown;
    try { sent = await solanaRpc(c.env, 'sendTransaction', [b64.encode(signed), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }]); }
    catch (e) { return c.json({ ok: false, error: 'Solana rejected the burn: ' + (e instanceof Error ? e.message : String(e)) }, 502); }
    const signature = typeof sent === 'string' ? sent : expectedSig;
    return c.json({
      ok: true, signature, gasless: verdict.sponsored,
      amountMicro: verdict.params.amount.toString(), usdcAmount: formatUsdcMicro(verdict.params.amount),
      complete: { method: 'POST', url: '/api/bridge/usdc/complete', body: { sourceChain: 'solana', txHash: signature, ...(voucherId ? { voucherId } : {}) } },
    });
  });

  return app;
}
