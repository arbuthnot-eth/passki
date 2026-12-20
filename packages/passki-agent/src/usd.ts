/**
 * US dollar ($) measurement for Passki agent micropayments.
 *
 * Zero-dependency helpers that turn on-chain base units into human $ amounts and enforce per-request
 * spending caps expressed in US dollars:
 *   - USDC (Sui, Base, SuiPay): 6 decimals, so $ is exact (1 USDC = $1).
 *   - SUI: 9 decimals (MIST), converted with a live SUI/USD spot price (Coinbase, cached 60 s).
 *
 * The price lookup never throws: if the feed is offline it returns null, and callers that only *display*
 * $ amounts fall back to the native amount. A caller that explicitly asked for a USD cap on a SUI payment
 * fails closed instead (see enforceUsdCap).
 */

/** USDC has 6 decimals on Sui and Base. */
export const USDC_DECIMALS = 6;
/** SUI has 9 decimals (1 SUI = 1e9 MIST). */
export const SUI_DECIMALS = 9;
/** Coinbase spot price endpoint for SUI/USD. */
export const SUI_USD_PRICE_URL = 'https://api.coinbase.com/v2/prices/SUI-USD/spot';
/** How long a fetched SUI/USD price is reused. */
export const SUI_USD_PRICE_TTL_MS = 60_000;
/** Abort the price lookup after this long so a slow feed never stalls a payment. */
export const SUI_USD_PRICE_TIMEOUT_MS = 2_500;

const DECIMAL_RE = /^\+?(?:\d+(?:\.\d*)?|\.\d+)$/;

/** Parse a non-negative decimal (number or string, no exponent) into an exact scaled bigint, or null if it has more than `scale` decimals. */
function decimalToScaled(value: number | string, scale: number, what: string): bigint {
  let s: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(what + ' must be a finite number');
    if (value < 0) throw new RangeError(what + ' must not be negative');
    // Drop binary floating-point noise (e.g. 0.1 + 0.2) beyond 15 significant digits before exact scaling.
    s = expandExponent(Number(value.toPrecision(15)));
  } else if (typeof value === 'string') {
    s = value.trim().replace(/^\$/, '').trim();
    if (!DECIMAL_RE.test(s)) {
      if (/^-/.test(s)) throw new RangeError(what + ' must not be negative');
      throw new RangeError(what + ' must be a plain decimal number');
    }
    s = s.replace(/^\+/, '');
  } else {
    throw new TypeError(what + ' must be a number or decimal string');
  }
  const [intPart, fracRaw = ''] = s.split('.');
  const frac = fracRaw.replace(/0+$/, '');
  if (frac.length > scale) throw new RangeError(what + ' has more than ' + scale + ' decimal places');
  return BigInt(intPart || '0') * 10n ** BigInt(scale) + BigInt((frac + '0'.repeat(scale)).slice(0, scale) || '0');
}

/** Number → plain decimal string without exponent notation. */
function expandExponent(n: number): string {
  const s = String(n);
  if (!/e/i.test(s)) return s;
  const [mant, expRaw] = s.toLowerCase().split('e');
  const exp = Number(expRaw);
  const neg = mant.startsWith('-');
  const digits = mant.replace('-', '').replace('.', '');
  const [ip = ''] = mant.replace('-', '').split('.');
  const point = ip.length + exp; // digits before the decimal point
  let out: string;
  if (point <= 0) out = '0.' + '0'.repeat(-point) + digits;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = digits.slice(0, point) + '.' + digits.slice(point);
  return (neg ? '-' : '') + out;
}

function parseBaseUnits(v: bigint | string | number, what: string): bigint {
  let n: bigint;
  if (typeof v === 'bigint') n = v;
  else if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new RangeError(what + ' must be an integer');
    n = BigInt(v);
  } else if (typeof v === 'string' && /^\d+$/.test(v.trim())) n = BigInt(v.trim());
  else throw new RangeError(what + ' must be a non-negative integer in base units');
  if (n < 0n) throw new RangeError(what + ' must not be negative');
  return n;
}

/** Exact decimal string of baseUnits / 10^decimals, trailing zeros trimmed. */
function unitsToDecimalString(units: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const int = units / base;
  const frac = (units % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? int + '.' + frac : int.toString();
}

/**
 * Format a USD amount for humans. Zero is "$0.00"; amounts of $0.01 or more keep at least two decimals
 * ("$0.25", "$1.00", "$12.50"); sub-cent micropayments keep every significant decimal ("$0.003", "$0.00065").
 * Never uses scientific notation. Negative amounts get a leading "-" ("-$0.003").
 */
export function formatUsd(amountUsd: number): string {
  if (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd)) throw new RangeError('formatUsd expects a finite number');
  const neg = amountUsd < 0;
  // Drop binary floating-point noise (0.1 + 0.2, MIST × price products) beyond 12 significant digits.
  const v = Math.abs(Number(amountUsd.toPrecision(12)));
  if (v === 0) return '$0.00';
  let s = expandExponent(v);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  // Very small values that expandExponent rounded away: fall back to full precision.
  if (s === '0') s = v.toFixed(100).replace(/0+$/, '').replace(/\.$/, '');
  let [int, frac = ''] = s.split('.');
  if (v >= 0.01) frac = frac.padEnd(2, '0');
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + '$' + int + (frac ? '.' + frac : '');
}

/** USDC base units (6 decimals) → USD (exact: 1 USDC = $1). */
export function usdcBaseUnitsToUsd(baseUnits: bigint | string): number {
  const n = parseBaseUnits(baseUnits, 'USDC base units');
  return Number(unitsToDecimalString(n, USDC_DECIMALS));
}

/** USD → USDC base units (exact, at most 6 decimals). Rejects negative, NaN, Infinity and sub-micro-dollar precision. */
export function usdToUsdcBaseUnits(usd: number | string): bigint {
  return decimalToScaled(usd, USDC_DECIMALS, 'USD amount');
}

function checkPrice(price: number): number {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) throw new RangeError('SUI/USD price must be a positive finite number');
  return price;
}

/** SUI MIST (9 decimals) → USD at the given SUI/USD price. */
export function suiMistToUsd(mist: bigint | string, suiUsdPrice: number): number {
  const n = parseBaseUnits(mist, 'SUI MIST');
  const p = checkPrice(suiUsdPrice);
  return Number(unitsToDecimalString(n, SUI_DECIMALS)) * p;
}

/** USD → SUI MIST at the given SUI/USD price, rounded down (so a converted ceiling never exceeds the USD cap). */
export function usdToSuiMist(usd: number | string, suiUsdPrice: number): bigint {
  const p = checkPrice(suiUsdPrice);
  const usdScaled = decimalToScaled(usd, 18, 'USD amount');
  const priceScaled = decimalToScaled(expandExponent(p), 18, 'SUI/USD price');
  if (priceScaled === 0n) throw new RangeError('SUI/USD price must be a positive finite number');
  return (usdScaled * 10n ** BigInt(SUI_DECIMALS)) / priceScaled;
}

/** Human SUI amount from MIST: 5000000n → "0.005". */
export function formatSuiAmount(mist: bigint | string): string {
  return unitsToDecimalString(parseBaseUnits(mist, 'SUI MIST'), SUI_DECIMALS);
}

/** Human USDC amount from base units: 250000n → "0.25". */
export function formatUsdcAmount(baseUnits: bigint | string): string {
  return unitsToDecimalString(parseBaseUnits(baseUnits, 'USDC base units'), USDC_DECIMALS);
}

let priceCache: { price: number; at: number } | null = null;

/** Clear the cached SUI/USD price (tests). */
export function resetSuiUsdPriceCache(): void {
  priceCache = null;
}

/**
 * Live SUI/USD spot price from Coinbase, cached for 60 s. Returns null (never throws) on any failure:
 * network error, timeout, non-200, or an unparseable / non-positive price.
 */
export async function fetchSuiUsdPrice(
  fetchImpl?: typeof fetch,
  opts: { timeoutMs?: number; now?: () => number; url?: string } = {},
): Promise<number | null> {
  const now = (opts.now ?? Date.now)();
  if (priceCache && now - priceCache.at < SUI_USD_PRICE_TTL_MS && now >= priceCache.at) return priceCache.price;
  const f = fetchImpl ?? fetch;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs ?? SUI_USD_PRICE_TIMEOUT_MS) : null;
  try {
    const res = await f(opts.url ?? SUI_USD_PRICE_URL, { headers: { accept: 'application/json' }, ...(ctrl ? { signal: ctrl.signal } : {}) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { amount?: unknown } };
    const raw = body?.data?.amount;
    const price = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
    if (!Number.isFinite(price) || price <= 0) return null;
    priceCache = { price, at: now };
    return price;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type UsdAssetKind = 'USDC' | 'SUI';

/** Classify a paid asset: "USDC"/"SUI" labels or coin types (…::usdc::USDC, 0x2::sui::SUI, Base USDC contracts). */
export function usdAssetKind(asset: string): UsdAssetKind | null {
  const a = asset.trim();
  if (a.toUpperCase() === 'USDC') return 'USDC';
  if (a.toUpperCase() === 'SUI') return 'SUI';
  if (/::usdc::usdc$/i.test(a)) return 'USDC';
  if (/^(0x0*2)::sui::sui$/i.test(a)) return 'SUI';
  const lower = a.toLowerCase();
  if (lower === '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' || lower === '0x036cbd53842c5426634e7929541ec2318f3dcf7e') return 'USDC';
  return null;
}

/**
 * Human payment amount with $ where possible:
 *   USDC 5000n     → "$0.005 USDC"
 *   SUI 5000000n   → "~$0.003 (0.005 SUI)"  (price known)  or  "0.005 SUI"  (price unknown)
 */
export function formatPaymentAmountUsd(p: { asset: string; amount: bigint | string; suiUsdPrice?: number | null }): string {
  const kind = usdAssetKind(p.asset);
  if (kind === 'USDC') return formatUsd(usdcBaseUnitsToUsd(p.amount)) + ' USDC';
  if (kind === 'SUI') {
    const native = formatSuiAmount(p.amount) + ' SUI';
    const price = p.suiUsdPrice;
    if (price == null || !Number.isFinite(price) || price <= 0) return native;
    return '~' + formatUsd(suiMistToUsd(p.amount, price)) + ' (' + native + ')';
  }
  return String(p.amount) + ' ' + p.asset + ' base units';
}

/** Validate a maxPriceUsd option; returns undefined when unset. */
export function normalizeMaxPriceUsd(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = typeof v === 'string' ? Number(v.trim().replace(/^\$/, '')) : v;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) throw new RangeError('maxPriceUsd must be a non-negative finite dollar amount');
  return n;
}

export class UsdCapError extends Error {
  readonly code: 'over_usd_ceiling' | 'usd_price_unavailable';
  constructor(message: string, code: 'over_usd_ceiling' | 'usd_price_unavailable') {
    super(message);
    this.name = 'UsdCapError';
    this.code = code;
  }
}

/**
 * Enforce a USD per-request ceiling on a payment about to be made. No-op when maxPriceUsd is unset.
 * USDC: exact comparison in base units. SUI: needs a SUI/USD price; if none can be fetched, fails closed.
 * Returns the SUI/USD price used (or null for USDC / no cap) so callers can reuse it for display.
 */
export async function enforceUsdCap(p: {
  asset: string;
  amount: bigint | string;
  maxPriceUsd?: number | string | null;
  suiUsdPrice?: number | null;
  getSuiUsdPrice?: () => Promise<number | null>;
}): Promise<number | null> {
  const cap = normalizeMaxPriceUsd(p.maxPriceUsd);
  if (cap === undefined) return null;
  const kind = usdAssetKind(p.asset);
  const amount = parseBaseUnits(p.amount, 'payment amount');
  if (kind === 'USDC') {
    const capUnits = usdToUsdcBaseUnits(cap);
    if (amount > capUnits) {
      throw new UsdCapError('Price ' + formatUsd(usdcBaseUnitsToUsd(amount)) + ' USDC is over the USD ceiling of ' + formatUsd(cap) + ' for this request', 'over_usd_ceiling');
    }
    return null;
  }
  if (kind === 'SUI') {
    const price = p.suiUsdPrice ?? (await (p.getSuiUsdPrice ?? (() => fetchSuiUsdPrice()))());
    if (price == null || !Number.isFinite(price) || price <= 0) {
      throw new UsdCapError('A USD ceiling (' + formatUsd(cap) + ') was requested for a SUI payment, but the SUI/USD price could not be fetched; refusing to pay', 'usd_price_unavailable');
    }
    const usd = suiMistToUsd(amount, price);
    // Exact comparison: mist * price > cap  ⇔  mist * priceScaled > capScaled * 1e9 (both scaled by 1e18).
    const priceScaled = decimalToScaled(expandExponent(price), 18, 'SUI/USD price');
    const capScaled = decimalToScaled(cap, 18, 'USD amount');
    if (amount * priceScaled > capScaled * 10n ** BigInt(SUI_DECIMALS)) {
      throw new UsdCapError('Price ~' + formatUsd(usd) + ' (' + formatSuiAmount(amount) + ' SUI at $' + price + '/SUI) is over the USD ceiling of ' + formatUsd(cap) + ' for this request', 'over_usd_ceiling');
    }
    return price;
  }
  throw new UsdCapError('Cannot apply a USD ceiling to unsupported asset ' + p.asset, 'over_usd_ceiling');
}

export interface UsdAmountInfo { amountUsd?: number; amountUsdFormatted?: string }

/**
 * $ value of a paid amount for result reporting. USDC is exact; SUI uses the live price when available.
 * Returns {} when the asset is unknown or the SUI price is unavailable. Never throws.
 */
export async function usdAmountInfo(
  asset: string,
  amount: bigint | string,
  opts: { suiUsdPrice?: number | null; getSuiUsdPrice?: () => Promise<number | null> } = {},
): Promise<UsdAmountInfo> {
  try {
    const kind = usdAssetKind(asset);
    if (kind === 'USDC') {
      const usd = usdcBaseUnitsToUsd(amount);
      return { amountUsd: usd, amountUsdFormatted: formatUsd(usd) };
    }
    if (kind === 'SUI') {
      const price = opts.suiUsdPrice ?? (await (opts.getSuiUsdPrice ?? (() => fetchSuiUsdPrice()))());
      if (price == null || !Number.isFinite(price) || price <= 0) return {};
      const usd = suiMistToUsd(amount, price);
      return { amountUsd: usd, amountUsdFormatted: '~' + formatUsd(usd) };
    }
  } catch { /* reporting only */ }
  return {};
}
