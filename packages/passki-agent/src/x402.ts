import { enforceUsdCap } from './usd.js';
/**
 * x402 auto-pay for Passki agents: read an HTTP 402's payment requirements (the v2 PAYMENT-REQUIRED header or a
 * JSON body), pick a Sui option (USDC preferred, SUI accepted), pay it from the agent's own wallet, and retry with
 * PAYMENT-SIGNATURE. Chain-agnostic plumbing only: the actual transfer is the caller's `pay` function, so this file
 * is pure and fully testable. No spending-policy engine: an isolated agent wallet's balance is its limit, and the
 * only guard is an optional per-request price ceiling (a typo/malicious-quote backstop).
 */

export type SuiNetwork = 'sui:mainnet' | 'sui:testnet';
export type X402AssetKind = 'USDC' | 'SUI';

/** Native Circle USDC on Sui. */
export const SUI_USDC_COIN: Record<SuiNetwork, string> = {
  'sui:mainnet': '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  'sui:testnet': '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
};
export const SUI_COIN = '0x2::sui::SUI';

/** Default per-request price ceilings (base units): 1 USDC, 0.1 SUI. Override per call. */
export const DEFAULT_MAX_PRICE: Record<X402AssetKind, bigint> = { USDC: 1_000_000n, SUI: 100_000_000n };

/** One x402 payment option, as listed in `accepts`. v1 servers send maxAmountRequired instead of amount. */
export interface X402Accept {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxAmountRequired?: string;
  resource?: string;
  description?: string;
  extra?: Record<string, unknown>;
}

export interface X402PaymentRequired {
  x402Version: number;
  accepts: X402Accept[];
  error?: string;
  resource?: unknown;
  extensions?: unknown;
  /** Where the requirements came from. */
  source: 'header' | 'body';
}

export interface X402Choice {
  accept: X402Accept;
  kind: X402AssetKind;
  network: SuiNetwork;
  amount: bigint;
  payTo: string;
  coinType: string;
}

const SUI_ADDR = /^0x[0-9a-f]{64}$/i;

function b64decode(s: string): string {
  const std = s.trim().replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function b64encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Decode a base64 (or base64url) JSON x402 header such as PAYMENT-REQUIRED / PAYMENT-RESPONSE. Null if it isn't one. */
export function decodeX402Header(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const v = JSON.parse(b64decode(value));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function normalizeAccepts(raw: unknown): X402Accept[] {
  if (!Array.isArray(raw)) return [];
  const out: X402Accept[] = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object') continue;
    const r = a as Record<string, unknown>;
    const amount = r.amount ?? r.maxAmountRequired;
    if (typeof r.scheme !== 'string' || typeof r.network !== 'string' || typeof r.asset !== 'string' || typeof r.payTo !== 'string') continue;
    if (typeof amount !== 'string' && typeof amount !== 'number') continue;
    out.push({ ...(r as unknown as X402Accept), amount: String(amount) });
  }
  return out;
}

/**
 * Payment requirements of a 402 response, or null when it is not an x402 challenge. Reads the v2
 * PAYMENT-REQUIRED header first, then a JSON body with `accepts`. Does not consume `res` (reads a clone).
 */
export async function readPaymentRequired(res: Response): Promise<X402PaymentRequired | null> {
  if (res.status !== 402) return null;
  const header = decodeX402Header(res.headers.get('payment-required'));
  if (header && Array.isArray(header.accepts)) {
    return { x402Version: Number(header.x402Version ?? 2), accepts: normalizeAccepts(header.accepts), error: header.error as string | undefined, resource: header.resource, extensions: header.extensions, source: 'header' };
  }
  const body = (await res.clone().json().catch(() => null)) as Record<string, unknown> | null;
  if (body && Array.isArray(body.accepts)) {
    return { x402Version: Number(body.x402Version ?? 1), accepts: normalizeAccepts(body.accepts), error: body.error as string | undefined, resource: body.resource, extensions: body.extensions, source: 'body' };
  }
  return null;
}

/** Which Sui asset an option asks for (USDC or SUI on that network), or null if it's anything else. */
export function suiAssetKind(asset: string, network: string): X402AssetKind | null {
  if (network !== 'sui:mainnet' && network !== 'sui:testnet') return null;
  const a = asset.trim().toLowerCase();
  if (a === SUI_COIN.toLowerCase() || a === '0x' + '0'.repeat(63) + '2::sui::sui') return 'SUI';
  if (a === SUI_USDC_COIN[network].toLowerCase()) return 'USDC';
  return null;
}

/**
 * The option this agent should pay: scheme "exact" on Sui, USDC or SUI, mainnet before testnet, then `prefer`
 * (default USDC). Null when nothing payable is offered.
 */
export function selectSuiPayment(accepts: X402Accept[], opts: { prefer?: X402AssetKind } = {}): X402Choice | null {
  const prefer = opts.prefer ?? 'USDC';
  const choices: X402Choice[] = [];
  for (const accept of accepts) {
    if (accept.scheme !== 'exact') continue;
    const kind = suiAssetKind(accept.asset, accept.network);
    if (!kind || !SUI_ADDR.test(accept.payTo) || !/^\d+$/.test(accept.amount)) continue;
    const network = accept.network as SuiNetwork;
    choices.push({ accept, kind, network, amount: BigInt(accept.amount), payTo: accept.payTo.toLowerCase(), coinType: kind === 'SUI' ? SUI_COIN : SUI_USDC_COIN[network] });
  }
  const rank = (c: X402Choice) => (c.network === 'sui:mainnet' ? 0 : 2) + (c.kind === prefer ? 0 : 1);
  return choices.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** The PAYMENT-SIGNATURE value for a Sui payment the agent already sent (x402 v2, scheme "exact", payload {digest}). */
export function encodePaymentSignature(p: { network: string; digest: string; scheme?: string }): string {
  return b64encode(JSON.stringify({ x402Version: 2, scheme: p.scheme ?? 'exact', network: p.network, payload: { digest: p.digest } }));
}

/** The server's settlement receipt (PAYMENT-RESPONSE, or legacy X-PAYMENT-RESPONSE), decoded. */
export function readPaymentResponse(res: Response): Record<string, unknown> | null {
  return decodeX402Header(res.headers.get('payment-response') ?? res.headers.get('x-payment-response'));
}

export interface X402FetchOptions {
  /** Sends the payment and returns its Sui digest. */
  pay: (choice: X402Choice) => Promise<string>;
  fetch?: typeof fetch;
  prefer?: X402AssetKind;
  /** Per-request ceilings in base units (defaults: DEFAULT_MAX_PRICE). */
  maxPrice?: Partial<Record<X402AssetKind, bigint>>;
  /** Extra headers that sign the payment header (e.g. X-Passki-* for a named agent). */
  signHeaders?: (paymentHeader: string) => Promise<Record<string, string>>;
  /** Retries while the server hasn't indexed the payment yet (default 5, 1.5 s apart). */
  retries?: number;
  retryDelayMs?: number;
  onPaying?: (choice: X402Choice) => void | Promise<void>;
  /** Per-request ceiling in US dollars (USDC exact; SUI via the live SUI/USD price, failing closed if unavailable). */
  maxPriceUsd?: number;
  /** SUI/USD price lookup override (tests). Defaults to the cached Coinbase spot lookup. */
  getSuiUsdPrice?: () => Promise<number | null>;
  /**
   * When the 402 advertises a palias payee binding, verify payTo before paying.
   * Default true. Set false only in tests that use unbound fixtures.
   */
  verifyPayee?: boolean;
  expectedPalias?: string;
  resolvePayee?: (palias: string) => Promise<{ palias: string; sui?: string | null; base?: string | null; eth?: string | null } | null>;
}

export interface X402FetchResult {
  status: number;
  ok: boolean;
  data: unknown;
  headers: Record<string, string>;
  /** What this call paid, or null when the resource was free / not x402. */
  paid: null | { digest: string; network: SuiNetwork; asset: X402AssetKind; coinType: string; amount: string; payTo: string; amountUsd?: number; amountUsdFormatted?: string };
  receipt: Record<string, unknown> | null;
}

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => '');
  try { return text ? JSON.parse(text) : null; } catch { return text; }
}

function toResult(res: Response, data: unknown, paid: X402FetchResult['paid']): X402FetchResult {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { status: res.status, ok: res.ok, data, headers, paid, receipt: readPaymentResponse(res) };
}

/**
 * fetch() that settles an x402 402 on its own: request → 402 → choose a Sui USDC/SUI option → `pay` →
 * retry with PAYMENT-SIGNATURE (+ signHeaders). Request bodies must be replayable (string / bytes / undefined).
 */
export async function x402Fetch(url: string, init: RequestInit = {}, opts: X402FetchOptions): Promise<X402FetchResult> {
  const f = opts.fetch ?? fetch;
  const first = await f(url, init);
  if (first.status !== 402) return toResult(first, await bodyOf(first), null);
  const required = await readPaymentRequired(first);
  if (!required) return toResult(first, await bodyOf(first), null);
  const choice = selectSuiPayment(required.accepts, { prefer: opts.prefer });
  if (!choice) {
    const offered = required.accepts.map((a) => a.network + ' ' + a.asset).join(', ') || 'nothing';
    throw new Error('No Sui USDC/SUI payment option offered (offered: ' + offered + ')');
  }
  if (opts.verifyPayee !== false) {
    const extra = choice.accept.extra;
    const bound = extra && (typeof extra.palias === 'string' || (extra.payeeBinding && typeof extra.payeeBinding === 'object'));
    if (bound) {
      const { verifyX402Payee, createPasskiPayeeResolver } = await import('./x402-payee.js');
      const idx = required.accepts.indexOf(choice.accept);
      const checked = await verifyX402Payee(
        { x402Version: required.x402Version, accepts: required.accepts, resource: required.resource as { url?: string } | undefined, extensions: required.extensions as { bazaar?: unknown } | undefined },
        { resolve: opts.resolvePayee ?? createPasskiPayeeResolver(), expectedPalias: opts.expectedPalias, acceptIndex: idx >= 0 ? idx : 0 },
      );
      if (!checked.ok) throw new Error('x402 payee verification failed: ' + (checked.reason ?? 'rejected'));
    }
  }
  const max = opts.maxPrice?.[choice.kind] ?? DEFAULT_MAX_PRICE[choice.kind];
  if (choice.amount > max) throw new Error('Price ' + choice.amount + ' (' + choice.kind + ' base units) is over the ceiling of ' + max + ' for this request');
  await enforceUsdCap({ asset: choice.kind, amount: choice.amount, maxPriceUsd: opts.maxPriceUsd, getSuiUsdPrice: opts.getSuiUsdPrice });
  await opts.onPaying?.(choice);
  const digest = await opts.pay(choice);
  const payment = encodePaymentSignature({ network: choice.network, digest, scheme: choice.accept.scheme });
  const paid = { digest, network: choice.network, asset: choice.kind, coinType: choice.coinType, amount: choice.amount.toString(), payTo: choice.payTo };
  const base = new Headers(init.headers);
  const retries = opts.retries ?? 5;
  // The server's indexer can lag finality by a moment: retry briefly while it says "not found yet".
  for (let i = 0; ; i++) {
    const headers = new Headers(base);
    headers.set('payment-signature', payment);
    if (opts.signHeaders) for (const [k, v] of Object.entries(await opts.signHeaders(payment))) headers.set(k, v);
    const res = await f(url, { ...init, headers });
    const data = await bodyOf(res);
    const err = data && typeof data === 'object' ? String((data as Record<string, unknown>).error ?? '') : String(data ?? '');
    const notYet = res.status === 402 && /not found yet|not finalized|not indexed/i.test(err);
    if (!notYet || i >= retries) return toResult(res, data, paid);
    await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1500));
  }
}
