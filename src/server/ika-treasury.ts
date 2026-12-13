/**
 * Self-funding Sui treasury for USDC-paid sponsored dWallets.
 *
 * A paid voucher must never fail at redeem with "Treasury has no IKA". Before the DKG runs, the
 * treasury (ultron, VOUCHER_PAY_TO) tops itself up from what it already holds:
 *
 *   direct     an IKA coin >= maxIkaMist and SUI >= DKG fee + DKG gas  → no extra tx
 *   swap-sui   enough SUI → treasury-signed Cetus CLMM SUI → IKA swap, then DKG
 *   swap-usdc  >= 0.05 SUI for gas + native Sui USDC → one PTB: DeepBook v3 USDC → SUI,
 *              Cetus SUI → IKA, then DKG
 *   empty      cannot fund a DKG right now (POST /api/ika/voucher refuses to sell)
 *
 * Slippage: every swap is "spend at most X, receive at least Y, or abort":
 *  - Cetus SUI → IKA spends a bounded SUI amount (1.5x spot, >= 0.01 SUI, <= 1 SUI) and the PTB splits
 *    maxIkaMist out of the merged IKA (then merges it back) so it aborts unless the treasury ends with
 *    an IKA coin that covers the DKG.
 *  - DeepBook USDC → SUI passes min_base_out (the SUI we need, at least the pool's 1 SUI min size), so it
 *    aborts instead of filling at a bad price; USDC in is bounded at spot + 5%.
 * An aborted swap only costs gas; the voucher stays funded and redeem can be retried.
 *
 * Cetus pool orientation (verified on-chain): Pool<IKA, SUI> — IKA is coin A, SUI is coin B,
 * so SUI → IKA is a_to_b = false with the max sqrt price limit; receive A = IKA out, B = SUI dust.
 * DeepBook SUI_USDC: SUI is base, USDC is quote → USDC → SUI is swap_exact_quote_for_base.
 */

import { IKA_DKG_FEE_SUI_MIST } from './sponsor-policy.js';

export const TREASURY_ADDRESS = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
export const SUI_TYPE = '0x2::sui::SUI';
export const IKA_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
export const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

export const CETUS_ROUTER = '0xb2db7142fa83210a7d78d9c12ac49c043b3cbbd482224fea6e3da00aa5a5ae2d';
export const CETUS_GLOBAL_CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
export const CETUS_IKA_SUI_POOL = '0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789';
export const CETUS_MAX_SQRT_PRICE = '79226673515401279992447579055';
export const DB_PACKAGE = '0x337f4f4f6567fcd778d5454f27c16c70e2f274cc6377ea6249ddf491482ef497';
export const DB_SUI_USDC_POOL = '0xe05dafb5133bcffb8d59f4e12465dc0e9faeaa05e3e342a08fe135800e3e4407';
export const DB_SUI_USDC_POOL_ISV = 389750322;
export const DB_DEEP_TYPE = '0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP';

/** DKG transaction gas budget (mirrors ika-voucher-routes DEFAULT_GAS_BUDGET_MIST). */
export const DKG_GAS_BUDGET_MIST = 50_000_000n;
/** SUI a DKG needs on the treasury: 0.1 SUI fee + 0.05 SUI gas budget. */
export const DKG_SUI_NEED_MIST = IKA_DKG_FEE_SUI_MIST + DKG_GAS_BUDGET_MIST;
/** Gas budget of the treasury's own swap PTB. */
export const SWAP_GAS_BUDGET_MIST = 30_000_000n;
/** Swap-usdc needs at least this much SUI already on hand to pay the swap gas. */
export const MIN_GAS_FOR_USDC_SWAP_MIST = 50_000_000n;
export const MIN_SWAP_SUI_MIST = 10_000_000n; // 0.01 SUI floor
export const MAX_SWAP_SUI_MIST = 1_000_000_000n; // never spend more than 1 SUI on one IKA top-up
export const SUI_FOR_IKA_BUFFER_BPS = 15_000n; // 1.5x spot
export const USDC_FOR_SUI_BUFFER_BPS = 10_500n; // spot + 5%
export const DB_SUI_MIN_SIZE_MIST = 1_000_000_000n; // DeepBook SUI_USDC min_size (1 SUI)
export const DB_SUI_LOT_MIST = 100_000_000n; // DeepBook SUI_USDC lot_size (0.1 SUI)

export type TreasuryMode = 'direct' | 'swap-sui' | 'swap-usdc' | 'empty';

export interface TreasurySnapshot {
  suiMist: bigint;
  ikaMist: bigint;
  usdcMicro: bigint;
  /** Largest single IKA coin (the DKG splits its fee from one coin). Defaults to ikaMist. */
  maxIkaCoinMist?: bigint;
  /** Cetus spot price: SUI mist per IKA mist (both 9 decimals). null = unknown. */
  ikaPriceSui: number | null;
  /** SUI in USD (USDC). null = unknown. */
  suiUsd: number | null;
}

export interface FundingPlan {
  mode: TreasuryMode;
  /** IKA still missing for the DKG (0 when an IKA coin already covers it). */
  needIkaMist: bigint;
  /** SUI the Cetus leg spends (0 = no Cetus leg). */
  swapSuiInMist: bigint;
  /** USDC the DeepBook leg spends (0 = no DeepBook leg). */
  usdcInMicro: bigint;
  /** DeepBook min_base_out. */
  minSuiOutMist: bigint;
  reason?: string;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const toMicroUnits = (x: number, scale: number) => BigInt(Math.ceil(x * scale));

/** SUI to spend on Cetus for needIka IKA: 1.5x spot, floored at 0.01 SUI. null when the price is unknown/absurd. */
export function suiForIka(needIkaMist: bigint, ikaPriceSui: number | null): bigint | null {
  if (needIkaMist <= 0n) return 0n;
  if (ikaPriceSui === null || !Number.isFinite(ikaPriceSui) || ikaPriceSui <= 0) return null;
  // price scaled by 1e12 to keep precision in bigint math
  const p12 = toMicroUnits(ikaPriceSui, 1e12);
  const spot = ceilDiv(needIkaMist * p12, 1_000_000_000_000n);
  const withBuf = ceilDiv(spot * SUI_FOR_IKA_BUFFER_BPS, 10_000n);
  const amt = withBuf < MIN_SWAP_SUI_MIST ? MIN_SWAP_SUI_MIST : withBuf;
  return amt > MAX_SWAP_SUI_MIST ? null : amt;
}

/** DeepBook min_base_out for a SUI shortfall: at least the pool min size, rounded up to whole lots. */
export function deepbookSuiTarget(shortMist: bigint): bigint {
  const t = shortMist < DB_SUI_MIN_SIZE_MIST ? DB_SUI_MIN_SIZE_MIST : shortMist;
  return ceilDiv(t, DB_SUI_LOT_MIST) * DB_SUI_LOT_MIST;
}

/** USDC (micro) to buy suiMist SUI at spot + 5%. null when the SUI price is unknown. */
export function usdcForSui(suiMist: bigint, suiUsd: number | null): bigint | null {
  if (suiMist <= 0n) return 0n;
  if (suiUsd === null || !Number.isFinite(suiUsd) || suiUsd <= 0) return null;
  const priceMicro = toMicroUnits(suiUsd, 1e6); // micro-USDC per whole SUI
  return ceilDiv(suiMist * priceMicro * USDC_FOR_SUI_BUFFER_BPS, 1_000_000_000n * 10_000n);
}

/** Pick how the treasury funds one DKG of maxIkaMist IKA. Pure — unit tested. */
export function planTreasuryFunding(s: TreasurySnapshot, maxIkaMist: bigint, dkgSuiMist: bigint = DKG_SUI_NEED_MIST): FundingPlan {
  const maxCoin = s.maxIkaCoinMist ?? s.ikaMist;
  const ikaOk = maxCoin >= maxIkaMist;
  const needIkaMist = ikaOk ? 0n : (maxIkaMist > s.ikaMist ? maxIkaMist - s.ikaMist : 0n);
  const none = { needIkaMist, swapSuiInMist: 0n, usdcInMicro: 0n, minSuiOutMist: 0n };
  if (ikaOk && s.suiMist >= dkgSuiMist) return { mode: 'direct', ...none };

  // Cetus leg size (also used when IKA is only fragmented: the swap PTB merges every IKA coin).
  // A fragmented IKA balance (needIkaMist = 0, no single coin big enough) still buys the floor amount so the
  // swap PTB can merge every IKA coin into one.
  const swapSui = ikaOk ? 0n : suiForIka(needIkaMist > 0n ? needIkaMist : 1n, s.ikaPriceSui);
  if (swapSui === null) return { mode: 'empty', ...none, reason: 'IKA price unavailable or out of bounds' };

  if (!ikaOk && s.suiMist >= swapSui + SWAP_GAS_BUDGET_MIST + dkgSuiMist) {
    return { mode: 'swap-sui', needIkaMist, swapSuiInMist: swapSui, usdcInMicro: 0n, minSuiOutMist: 0n };
  }

  if (s.suiMist >= MIN_GAS_FOR_USDC_SWAP_MIST && s.usdcMicro > 0n) {
    const want = swapSui + SWAP_GAS_BUDGET_MIST + dkgSuiMist;
    const short = want > s.suiMist ? want - s.suiMist : 0n;
    const minSuiOut = deepbookSuiTarget(short);
    const usdcIn = usdcForSui(minSuiOut, s.suiUsd);
    if (usdcIn === null) return { mode: 'empty', ...none, reason: 'SUI price unavailable' };
    if (usdcIn <= s.usdcMicro) {
      return { mode: 'swap-usdc', needIkaMist, swapSuiInMist: swapSui, usdcInMicro: usdcIn, minSuiOutMist: minSuiOut };
    }
    return { mode: 'empty', ...none, reason: 'Not enough SUI or USDC on the treasury' };
  }
  return { mode: 'empty', ...none, reason: s.suiMist < MIN_GAS_FOR_USDC_SWAP_MIST ? 'Treasury SUI is below the swap gas minimum' : 'Not enough SUI or USDC on the treasury' };
}

// ── Swap PTB ──────────────────────────────────────────────────────────

export interface CoinRef { objectId: string; version: string; digest: string }

/**
 * Treasury-signed swap PTB for a swap-sui / swap-usdc plan. Every output lands back on the treasury;
 * the IKA output is merged with the treasury's existing IKA coins into one coin, and the PTB aborts
 * unless that coin holds >= maxIkaMist.
 */
export async function buildTreasurySwapTransaction(p: {
  treasury: string;
  plan: FundingPlan;
  maxIkaMist: bigint;
  gasCoins: CoinRef[];
  ikaCoins: CoinRef[];
  usdcCoins: CoinRef[];
  gasBudgetMist?: bigint;
}) {
  const { Transaction } = await import('@mysten/sui/transactions');
  const { plan } = p;
  if (plan.mode !== 'swap-sui' && plan.mode !== 'swap-usdc') throw new Error('No swap needed for mode ' + plan.mode);
  if (!p.gasCoins.length) throw new Error('Treasury has no SUI for gas');
  const tx = new Transaction();
  tx.setSender(p.treasury);
  tx.setGasOwner(p.treasury);
  tx.setGasBudget(p.gasBudgetMist ?? SWAP_GAS_BUDGET_MIST);
  tx.setGasPayment(p.gasCoins.slice(0, 3));
  const toTreasury: Parameters<typeof tx.transferObjects>[0] = [];

  // SUI source for the Cetus leg: the gas coin (swap-sui) or DeepBook's SUI output (swap-usdc).
  let suiSource: ReturnType<typeof tx.splitCoins>[number] | typeof tx.gas = tx.gas;
  if (plan.mode === 'swap-usdc') {
    if (!p.usdcCoins.length) throw new Error('Treasury has no USDC');
    if (plan.usdcInMicro <= 0n || plan.minSuiOutMist <= 0n) throw new Error('Invalid swap-usdc plan');
    const usdc = tx.objectRef(p.usdcCoins[0]);
    if (p.usdcCoins.length > 1) tx.mergeCoins(usdc, p.usdcCoins.slice(1).map((c) => tx.objectRef(c)));
    const [usdcIn] = tx.splitCoins(usdc, [tx.pure.u64(plan.usdcInMicro)]);
    const [zeroDeep] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [DB_DEEP_TYPE] });
    const [suiOut, usdcChange, deepChange] = tx.moveCall({
      target: DB_PACKAGE + '::pool::swap_exact_quote_for_base',
      typeArguments: [SUI_TYPE, USDC_TYPE],
      arguments: [
        tx.sharedObjectRef({ objectId: DB_SUI_USDC_POOL, initialSharedVersion: DB_SUI_USDC_POOL_ISV, mutable: true }),
        usdcIn, zeroDeep, tx.pure.u64(plan.minSuiOutMist), tx.object.clock(),
      ],
    });
    toTreasury.push(usdcChange, deepChange);
    suiSource = suiOut;
  }

  if (plan.swapSuiInMist > 0n) {
    const [suiIn] = tx.splitCoins(suiSource, [tx.pure.u64(plan.swapSuiInMist)]);
    const [suiValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [SUI_TYPE], arguments: [suiIn] });
    const [zeroIka] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [IKA_TYPE] });
    const [ikaOut, suiDust] = tx.moveCall({
      target: CETUS_ROUTER + '::router::swap',
      typeArguments: [IKA_TYPE, SUI_TYPE],
      arguments: [
        tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
        zeroIka, suiIn,
        tx.pure.bool(false), // a_to_b = false: SUI (B) → IKA (A)
        tx.pure.bool(true), // by_amount_in
        suiValue,
        tx.pure.u128(CETUS_MAX_SQRT_PRICE),
        tx.pure.bool(false),
        tx.object.clock(),
      ],
    });
    if (p.ikaCoins.length) tx.mergeCoins(ikaOut, p.ikaCoins.map((c) => tx.objectRef(c)));
    // Slippage guard: aborts unless the merged IKA coin covers the DKG fee.
    const [guard] = tx.splitCoins(ikaOut, [tx.pure.u64(p.maxIkaMist)]);
    tx.mergeCoins(ikaOut, [guard]);
    toTreasury.push(ikaOut, suiDust);
  }
  if (plan.mode === 'swap-usdc') toTreasury.push(suiSource as never);
  tx.transferObjects(toTreasury, tx.pure.address(p.treasury));
  return tx;
}

// ── Readiness (cached GraphQL read) ───────────────────────────────────

export interface TreasuryReadiness {
  ready: boolean;
  mode: TreasuryMode | 'unknown';
  suiMist: string;
  ikaMist: string;
  usdcMicro: string;
  checkedAt: number;
  reason?: string;
}

const SUI_GQL = 'https://graphql.mainnet.sui.io/graphql';
const norm = (t: string) => t.replace(/^0x0*/, '0x');

/** Cetus current_sqrt_price (Q64.64) → SUI mist per IKA mist. */
export function cetusPriceFromSqrt(sqrtX64: string | number | bigint): number | null {
  try {
    const s = Number(BigInt(sqrtX64)) / 2 ** 64;
    const p = s * s;
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch { return null; }
}

/** Treasury balances + Cetus IKA price in one GraphQL round trip. */
export async function fetchTreasurySnapshot(f: typeof fetch = fetch, treasury = TREASURY_ADDRESS): Promise<TreasurySnapshot> {
  const query = 'query($a: SuiAddress!, $p: SuiAddress!) { address(address: $a) { balances(first: 50) { nodes { coinType { repr } totalBalance } } } object(address: $p) { asMoveObject { contents { json } } } }';
  const res = await f(SUI_GQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { a: treasury, p: CETUS_IKA_SUI_POOL } }) });
  if (!res.ok) throw new Error('Sui GraphQL HTTP ' + res.status);
  const j = (await res.json()) as { data?: { address?: { balances?: { nodes?: Array<{ coinType?: { repr?: string }; totalBalance?: string }> } }; object?: { asMoveObject?: { contents?: { json?: { current_sqrt_price?: string } } } } }; errors?: unknown[] };
  if (!j.data) throw new Error('Sui GraphQL returned no data');
  const bal = (type: string) => {
    const n = (j.data?.address?.balances?.nodes ?? []).find((b) => norm(b.coinType?.repr ?? '') === norm(type));
    try { return BigInt(n?.totalBalance ?? '0'); } catch { return 0n; }
  };
  const sqrt = j.data.object?.asMoveObject?.contents?.json?.current_sqrt_price;
  return { suiMist: bal(SUI_TYPE), ikaMist: bal(IKA_TYPE), usdcMicro: bal(USDC_TYPE), ikaPriceSui: sqrt ? cetusPriceFromSqrt(sqrt) : null, suiUsd: null };
}

/** SUI/USD: DeepBook SUI_USDC last price (the pool we swap on), then Pyth Hermes. */
export async function fetchSuiUsd(f: typeof fetch = fetch): Promise<number | null> {
  try {
    const r = await f('https://deepbook-indexer.mainnet.mystenlabs.com/ticker', { signal: AbortSignal.timeout(4000) });
    const d = (await r.json()) as Record<string, { last_price?: number }>;
    const p = Number(d.SUI_USDC?.last_price);
    if (Number.isFinite(p) && p > 0) return p;
  } catch { /* fallback */ }
  try {
    const r = await f('https://hermes.pyth.network/v2/updates/price/latest?ids[]=0x23d7315113f5b1d3ba7a83604c44b94d79f4fd69af77f804fc7f920a6dc65744', { signal: AbortSignal.timeout(4000) });
    const d = (await r.json()) as { parsed?: Array<{ price?: { price?: string; expo?: number } }> };
    const p = d.parsed?.[0]?.price;
    if (p?.price) { const v = Number(p.price) * 10 ** Number(p.expo ?? 0); if (Number.isFinite(v) && v > 0) return v; }
  } catch { /* exhausted */ }
  return null;
}

/** Snapshot (+ SUI price only when the USDC path matters) → plan. */
export async function readTreasuryPlan(maxIkaMist: bigint, f: typeof fetch = fetch): Promise<{ snapshot: TreasurySnapshot; plan: FundingPlan }> {
  const snapshot = await fetchTreasurySnapshot(f);
  let plan = planTreasuryFunding(snapshot, maxIkaMist);
  if (plan.mode === 'empty' && snapshot.usdcMicro > 0n && snapshot.suiMist >= MIN_GAS_FOR_USDC_SWAP_MIST) {
    snapshot.suiUsd = await fetchSuiUsd(f);
    plan = planTreasuryFunding(snapshot, maxIkaMist);
  }
  return { snapshot, plan };
}

export function readinessFrom(snapshot: TreasurySnapshot, plan: FundingPlan, now: number): TreasuryReadiness {
  return {
    ready: plan.mode !== 'empty', mode: plan.mode,
    suiMist: snapshot.suiMist.toString(), ikaMist: snapshot.ikaMist.toString(), usdcMicro: snapshot.usdcMicro.toString(),
    checkedAt: now, ...(plan.reason ? { reason: plan.reason } : {}),
  };
}

export const TREASURY_READY_TTL_MS = 20_000;
const TREASURY_ERROR_TTL_MS = 5_000;

/**
 * Cached readiness checker (20 s TTL; failures cached 5 s). A failed lookup reads as mode 'unknown',
 * ready: true — an RPC hiccup must not stop sales; redeem re-checks and self-funds anyway.
 */
export function createTreasuryReadinessChecker(opts: { fetch?: typeof fetch; now?: () => number; ttlMs?: number } = {}) {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? TREASURY_READY_TTL_MS;
  const cache = new Map<string, { at: number; ttl: number; value: Promise<TreasuryReadiness> }>();
  return (maxIkaMist: bigint): Promise<TreasuryReadiness> => {
    const key = maxIkaMist.toString();
    const t = now();
    const hit = cache.get(key);
    if (hit && t - hit.at < hit.ttl) return hit.value;
    const entry = { at: t, ttl, value: Promise.resolve() as unknown as Promise<TreasuryReadiness> };
    entry.value = readTreasuryPlan(maxIkaMist, opts.fetch ?? fetch)
      .then(({ snapshot, plan }) => readinessFrom(snapshot, plan, t))
      .catch((e): TreasuryReadiness => {
        entry.ttl = TREASURY_ERROR_TTL_MS;
        return { ready: true, mode: 'unknown', suiMist: '0', ikaMist: '0', usdcMicro: '0', checkedAt: t, reason: 'Treasury lookup failed: ' + (e instanceof Error ? e.message : String(e)) };
      });
    cache.set(key, entry);
    return entry.value;
  };
}
