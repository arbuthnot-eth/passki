/**
 * Circle CCTP V2 USDC bridge — server side, mounted at /api/bridge/usdc.
 *
 *   GET  /chains                          supported chains, domains, USDC + CCTP addresses, Forwarding Service status
 *   POST /quote                           { fromChain, toChain, amountUsdcMicro, recipient, fast? } -> quote + ready-to-sign burn payload
 *   GET  /status/:sourceChain/:txHash     Iris V2 attestation status (not_found / pending / complete) + Sui mint readiness
 *   POST /complete                        { sourceChain, txHash, voucherId? } -> verify the Iris attestation, mint on Sui with
 *                                         ultron paying gas (user needs zero SUI), and fund the voucher when the burn paid it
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
  isCctpChain,
  isValidRecipient,
  usdcBytes32,
  type CctpChain,
  type DecodedCctpMessage,
  type IrisFeeRow,
} from '../cctp-v2.js';
import { evaluateCctpMintTx } from './sponsor-policy.js';
import type { SponsorVoucher, StoreResult, PaymentRail } from './ika-voucher-store.js';
import { isIkaVoucherId } from '../ika-voucher-message.js';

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
  let mintRecipient: string;
  try { mintRecipient = bytes32ToAddress(toChain, d.burn.mintRecipient); } catch { return { ok: false, error: 'Bad mint recipient' }; }
  return { ok: true, sourceChain, toChain, receivedMicro: d.burn.amount - d.burn.feeExecuted, mintRecipient };
}

// ── Sui receive (mint) ────────────────────────────────────────────────

export interface ObjectRefLike { objectId: string; version: string; digest: string }

/** Verified Sui CCTP V2 receive PTB (Circle's Sui quickstart, packages re-checked on mainnet). */
export async function buildSuiMintTransaction(p: {
  message: string; attestation: string; sponsor: string;
  gasCoins?: ObjectRefLike[]; gasBudgetMist?: bigint; gasPrice?: bigint;
  /** initialSharedVersion per shared object id: lets the PTB build offline (tests, pre-resolved callers). */
  sharedVersions?: Record<string, number>;
}) {
  const { Transaction } = await import('@mysten/sui/transactions');
  const { hexToBytes } = await import('../cctp-v2.js');
  const s = CCTP_V2.sui;
  const tx = new Transaction();
  tx.setSender(p.sponsor);
  tx.setGasOwner(p.sponsor);
  tx.setGasBudget(p.gasBudgetMist ?? SUI_MINT_GAS_BUDGET_MIST);
  if (p.gasPrice !== undefined) tx.setGasPrice(p.gasPrice);
  if (p.gasCoins?.length) tx.setGasPayment(p.gasCoins.slice(0, 3));
  const MUTABLE = new Set([s.objects.messageTransmitterState, s.objects.tokenMessengerMinterState, s.objects.usdcTreasury]);
  const obj = (id: string) => {
    const v = p.sharedVersions?.[id];
    return v === undefined ? tx.object(id) : tx.sharedObjectRef({ objectId: id, initialSharedVersion: v, mutable: MUTABLE.has(id) });
  };
  const [receipt] = tx.moveCall({
    target: s.packages.messageTransmitter + '::receive_message::receive_message',
    arguments: [tx.pure.vector('u8', Array.from(hexToBytes(p.message))), tx.pure.vector('u8', Array.from(hexToBytes(p.attestation))), obj(s.objects.messageTransmitterState)],
  });
  const [mintReceipt] = tx.moveCall({
    target: s.packages.tokenMessengerMinter + '::handle_receive_message::prepare_mint',
    typeArguments: [s.usdc],
    arguments: [receipt, obj(s.objects.tokenMessengerMinterState), obj(s.objects.clock)],
  });
  const [ticket] = tx.moveCall({
    target: s.packages.stablecoinHandler + '::handler::mint',
    arguments: [obj(s.objects.stablecoinHandlerState), mintReceipt, obj(s.objects.tokenMessengerMinterState), obj(s.objects.usdcTreasury), obj(s.objects.denyList)],
  });
  tx.moveCall({
    target: s.packages.tokenMessengerMinter + '::handle_receive_message::complete_mint',
    typeArguments: [s.usdc, s.packages.stablecoinHandler + '::handler::Auth'],
    arguments: [ticket, obj(s.objects.tokenMessengerMinterState), obj(s.objects.messageTransmitterState)],
  });
  return tx;
}

export const SUI_MINT_GAS_BUDGET_MIST = 30_000_000n; // 0.03 SUI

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

export class CctpMintError extends Error {
  constructor(message: string, readonly onChain: boolean, readonly alreadyReceived = false) { super(message); this.name = 'CctpMintError'; }
}

export interface BridgeEnv {
  SPONSOR_RATE_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  PASSKI_OPERATOR_TOKEN?: string;
  CCTP_MIN_SPONSORED_MINT_MICRO?: string;
  [k: string]: unknown;
}

/** ultron signs and pays gas for the mint; the policy check runs on the exact bytes it signs. */
async function defaultExecuteSuiMint(env: BridgeEnv, message: string, attestation: string): Promise<{ digest: string }> {
  const { ultronKeypair } = await import('./ultron-key.js');
  const { SuiGrpcClient } = await import('@mysten/sui/grpc');
  const { handleSuiJsonRpc } = await import('./sui-jsonrpc-shim.js');
  const keypair = ultronKeypair(env as never);
  const sponsor = keypair.toSuiAddress();
  const coins = (await handleSuiJsonRpc('suix_getCoins', [sponsor, '0x2::sui::SUI', null, 5])) as { data: Array<{ coinObjectId: string; version: string; digest: string }> };
  if (!coins.data?.length) throw new CctpMintError('Treasury has no SUI for gas', false);
  const tx = await buildSuiMintTransaction({
    message, attestation, sponsor,
    gasCoins: coins.data.map((c) => ({ objectId: c.coinObjectId, version: c.version, digest: c.digest })),
  });
  const client = new SuiGrpcClient({ network: 'mainnet', baseUrl: 'https://fullnode.mainnet.sui.io:443' });
  let txBytes: Uint8Array;
  try { txBytes = await tx.build({ client: client as never }); } catch (e) { throw new CctpMintError('Build failed: ' + String(e), false); }
  const policy = evaluateCctpMintTx(txBytes, { sponsor, ...CCTP_MINT_SCOPE_BASE });
  if (!policy.ok) throw new CctpMintError('Policy refused CCTP mint: ' + policy.reason, false);
  const { signature } = await keypair.signTransaction(txBytes);
  let b = ''; for (const x of txBytes) b += String.fromCharCode(x);
  const res = (await handleSuiJsonRpc('sui_executeTransactionBlock', [btoa(b), [signature], { showEffects: true }, 'WaitForLocalExecution'])
    .catch((e: unknown) => { throw new CctpMintError('Submit failed: ' + String(e), false, isNonceUsed(String(e))); })) as { digest?: string; effects?: { status?: { status?: string; error?: string } } };
  if (!res.digest) throw new CctpMintError('Mint tx returned no digest', false);
  if (res.effects?.status?.status !== 'success') {
    const err = res.effects?.status?.error ?? 'unknown';
    throw new CctpMintError('Mint tx failed: ' + err, true, isNonceUsed(err));
  }
  return { digest: res.digest };
}

/** MessageTransmitterV2 aborts when a nonce was already received (someone else completed the mint). */
export const isNonceUsed = (err: string) => /nonce.*(used|already)|already.*(received|used)|ENonceAlreadyUsed|EUsedNonce/i.test(err);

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
  executeSuiMint?: (env: BridgeEnv, message: string, attestation: string) => Promise<{ digest: string }>;
  voucherBackend?: (env: BridgeEnv) => BridgeVoucherBackend;
  /** Voucher treasury on Sui (mintRecipient that funds vouchers). */
  treasury?: string;
  publicVoucher?: (v: SponsorVoucher, origin: string) => unknown;
}

const DEFAULT_MIN_SPONSORED_MINT_MICRO = 1_000_000n; // ultron pays Sui gas only for mints of 1 USDC or more

export function chainsView() {
  return CCTP_CHAINS.map((c) => {
    const i = CCTP_V2[c];
    const base = { chain: c, name: i.name, domain: i.domain, kind: i.kind, usdcDecimals: 6, usdc: i.usdc, fastTransfer: i.fastTransfer, forwardingService: i.forwardingService };
    if (i.kind === 'evm') return { ...base, chainId: i.chainId, contracts: { tokenMessengerV2: i.tokenMessenger, messageTransmitterV2: i.messageTransmitter, tokenMinterV2: i.tokenMinter } };
    if (i.kind === 'solana') return { ...base, programs: { tokenMessengerMinterV2: i.tokenMessengerMinter, messageTransmitterV2: i.messageTransmitter } };
    return { ...base, packages: i.packages, objects: i.objects, sponsoredMint: true };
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
  const executeSuiMint = deps.executeSuiMint ?? defaultExecuteSuiMint;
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

  app.get('/chains', (c) => c.json({
    ok: true,
    protocol: 'Circle CCTP V2',
    iris: IRIS_API,
    chains: chainsView(),
    notes: [
      'USDC is burned on the source chain and minted natively 1:1 on the destination (no wrapped tokens).',
      'Sui is a Standard-only source and is not a Circle Forwarding Service destination; Passki completes Sui mints itself and pays the SUI gas.',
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
        ? 'Sign the burn, then POST /api/bridge/usdc/complete { sourceChain, txHash }: Passki mints on Sui and pays the gas.'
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

    let backend: BridgeVoucherBackend | null = null;
    let voucher: SponsorVoucher | null = null;
    if (voucherId) {
      try { backend = await backendOf(c.env); } catch { return c.json({ ok: false, error: 'Voucher store unavailable' }, 503); }
      voucher = await backend.get(voucherId);
      if (!voucher) return c.json({ ok: false, error: 'Voucher not found' }, 404);
      if (voucher.payTo.toLowerCase() !== treasury.toLowerCase()) return c.json({ ok: false, error: 'Voucher is not payable to the treasury' }, 409);
      if (voucher.status === 'expired') return c.json({ ok: false, error: 'Voucher payment window has expired' }, 410);
      if (chk.receivedMicro < BigInt(voucher.usdcPriceMicro)) return c.json({ ok: false, error: 'Bridged amount ' + formatUsdcMicro(chk.receivedMicro) + ' USDC does not cover the voucher price ' + formatUsdcMicro(voucher.usdcPriceMicro) }, 402);
    } else {
      const min = (() => { try { return BigInt(String(c.env.CCTP_MIN_SPONSORED_MINT_MICRO ?? DEFAULT_MIN_SPONSORED_MINT_MICRO)); } catch { return DEFAULT_MIN_SPONSORED_MINT_MICRO; } })();
      if (chk.receivedMicro < min) return c.json({ ok: false, error: 'Passki sponsors Sui mints of ' + formatUsdcMicro(min) + ' USDC or more; mint smaller amounts yourself' }, 402);
      const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
      if (c.env.SPONSOR_RATE_LIMITER && !(await c.env.SPONSOR_RATE_LIMITER.limit({ key: 'cctp-mint:' + ip })).success) return c.json({ ok: false, error: 'Too many mint requests; try again in a minute' }, 429);
    }

    let digest: string | null = null;
    let alreadyReceived = false;
    try { ({ digest } = await executeSuiMint(c.env, pick.message, pick.attestation)); }
    catch (e) {
      if (e instanceof CctpMintError && e.alreadyReceived) alreadyReceived = true;
      else return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
    }

    const result: Record<string, unknown> = {
      ok: true, status: alreadyReceived ? 'already_minted' : 'minted', digest,
      sourceChain, txHash, toChain: 'sui', mintRecipient: chk.mintRecipient,
      receivedMicro: chk.receivedMicro.toString(), receivedUsdc: formatUsdcMicro(chk.receivedMicro),
    };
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

  return app;
}
