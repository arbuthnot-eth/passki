import { describe, expect, test } from 'bun:test';
import {
  CETUS_IKA_SUI_POOL,
  CETUS_ROUTER,
  DB_PACKAGE,
  DB_SUI_MIN_SIZE_MIST,
  DKG_SUI_NEED_MIST,
  IKA_TYPE,
  MAX_SWAP_SUI_MIST,
  MIN_SWAP_SUI_MIST,
  SUI_TYPE,
  SWAP_GAS_BUDGET_MIST,
  USDC_TYPE,
  buildTreasurySwapTransaction,
  cetusPriceFromSqrt,
  createTreasuryReadinessChecker,
  deepbookSuiTarget,
  planTreasuryFunding,
  suiForIka,
  usdcForSui,
  type TreasurySnapshot,
} from '../ika-treasury.js';

const IKA = 1_000_000_000n; // 1 IKA in mist
const SUI = 1_000_000_000n;
const MAX_IKA = 5n * IKA;
const PRICE = 0.000746; // SUI per IKA (live Cetus spot, Dec 2026)
const snap = (o: Partial<TreasurySnapshot>): TreasurySnapshot => ({ suiMist: 0n, ikaMist: 0n, usdcMicro: 0n, ikaPriceSui: PRICE, suiUsd: 0.58, ...o });

describe('planTreasuryFunding — direct / swap-sui / swap-usdc / empty', () => {
  test('direct: an IKA coin covers maxIka and SUI covers DKG fee + gas → no swap', () => {
    const p = planTreasuryFunding(snap({ suiMist: DKG_SUI_NEED_MIST, ikaMist: MAX_IKA }), MAX_IKA);
    expect(p).toMatchObject({ mode: 'direct', swapSuiInMist: 0n, usdcInMicro: 0n });
  });

  test('swap-sui: ~2 SUI and no IKA → bounded Cetus SUI → IKA swap', () => {
    const p = planTreasuryFunding(snap({ suiMist: 2n * SUI }), MAX_IKA);
    expect(p.mode).toBe('swap-sui');
    expect(p.needIkaMist).toBe(MAX_IKA);
    expect(p.swapSuiInMist).toBe(MIN_SWAP_SUI_MIST); // 5 IKA ≈ 0.0037 SUI → 0.01 SUI floor
    expect(p.usdcInMicro).toBe(0n);
  });

  test('swap-sui only buys the missing IKA (partial balance) and covers fragmented coins', () => {
    const partial = planTreasuryFunding(snap({ suiMist: 2n * SUI, ikaMist: 3n * IKA, maxIkaCoinMist: 3n * IKA, ikaPriceSui: 0.01 }), MAX_IKA);
    // 2 IKA × 0.01 SUI × 1.5 = 0.03 SUI
    expect(partial).toMatchObject({ mode: 'swap-sui', needIkaMist: 2n * IKA, swapSuiInMist: 30_000_000n });
    const frag = planTreasuryFunding(snap({ suiMist: 2n * SUI, ikaMist: 6n * IKA, maxIkaCoinMist: 2n * IKA }), MAX_IKA);
    expect(frag.mode).toBe('swap-sui'); // merges every IKA coin into one
    expect(frag.swapSuiInMist).toBe(MIN_SWAP_SUI_MIST);
  });

  test('swap-sui needs swap amount + swap gas + DKG fee + DKG gas', () => {
    const need = MIN_SWAP_SUI_MIST + SWAP_GAS_BUDGET_MIST + DKG_SUI_NEED_MIST;
    expect(planTreasuryFunding(snap({ suiMist: need }), MAX_IKA).mode).toBe('swap-sui');
    expect(planTreasuryFunding(snap({ suiMist: need - 1n }), MAX_IKA).mode).toBe('empty');
  });

  test('swap-usdc: SUI only covers gas, USDC buys >= 1 SUI on DeepBook, then Cetus', () => {
    const p = planTreasuryFunding(snap({ suiMist: 60_000_000n, usdcMicro: 1_600_000n }), MAX_IKA);
    expect(p.mode).toBe('swap-usdc');
    expect(p.minSuiOutMist).toBe(DB_SUI_MIN_SIZE_MIST); // pool min size
    expect(p.swapSuiInMist).toBe(MIN_SWAP_SUI_MIST);
    // 1 SUI × $0.58 × 1.05 = 0.609 USDC
    expect(p.usdcInMicro).toBe(609_000n);
  });

  test('swap-usdc with IKA already present only buys SUI (no Cetus leg)', () => {
    const p = planTreasuryFunding(snap({ suiMist: 60_000_000n, ikaMist: MAX_IKA, usdcMicro: 5_000_000n }), MAX_IKA);
    expect(p).toMatchObject({ mode: 'swap-usdc', swapSuiInMist: 0n, needIkaMist: 0n });
  });

  test('empty: today\'s treasury (0.0099 SUI, 0 IKA, 0 USDC)', () => {
    const p = planTreasuryFunding(snap({ suiMist: 9_892_240n }), MAX_IKA);
    expect(p.mode).toBe('empty');
    expect(p.reason).toContain('gas minimum');
  });

  test('empty: USDC but no SUI for gas; not enough USDC; unknown SUI price; absurd IKA price', () => {
    expect(planTreasuryFunding(snap({ suiMist: 10_000_000n, usdcMicro: 50_000_000n }), MAX_IKA).mode).toBe('empty');
    expect(planTreasuryFunding(snap({ suiMist: 60_000_000n, usdcMicro: 100_000n }), MAX_IKA).mode).toBe('empty');
    expect(planTreasuryFunding(snap({ suiMist: 60_000_000n, usdcMicro: 50_000_000n, suiUsd: null }), MAX_IKA)).toMatchObject({ mode: 'empty', reason: 'SUI price unavailable' });
    expect(planTreasuryFunding(snap({ suiMist: 100n * SUI, ikaPriceSui: 10 }), MAX_IKA).mode).toBe('empty'); // 5 IKA would cost > 1 SUI
    expect(planTreasuryFunding(snap({ suiMist: 100n * SUI, ikaPriceSui: null }), MAX_IKA).mode).toBe('empty');
  });
});

describe('slippage bounds', () => {
  test('suiForIka: 1.5x spot, 0.01 SUI floor, 1 SUI cap', () => {
    expect(suiForIka(0n, PRICE)).toBe(0n);
    expect(suiForIka(MAX_IKA, PRICE)).toBe(MIN_SWAP_SUI_MIST);
    expect(suiForIka(100n * IKA, 0.001)).toBe(150_000_000n); // 0.1 SUI spot → 0.15
    expect(suiForIka(600n * IKA, 0.001)).toBe(900_000_000n);
    expect(suiForIka(700n * IKA, 0.001)).toBeNull(); // 1.05 SUI > cap
    expect(MAX_SWAP_SUI_MIST).toBe(SUI);
    expect(suiForIka(MAX_IKA, 0)).toBeNull();
    expect(suiForIka(MAX_IKA, Number.NaN)).toBeNull();
  });

  test('deepbookSuiTarget: >= 1 SUI min size, whole 0.1 SUI lots', () => {
    expect(deepbookSuiTarget(0n)).toBe(SUI);
    expect(deepbookSuiTarget(SUI + 1n)).toBe(1_100_000_000n);
    expect(deepbookSuiTarget(2_350_000_000n)).toBe(2_400_000_000n);
  });

  test('usdcForSui: spot + 5%, rounded up', () => {
    expect(usdcForSui(SUI, 1)).toBe(1_050_000n);
    expect(usdcForSui(SUI, 0.58)).toBe(609_000n);
    expect(usdcForSui(SUI, null)).toBeNull();
    expect(usdcForSui(0n, null)).toBe(0n);
  });

  test('cetusPriceFromSqrt reads the Q64.64 sqrt price', () => {
    const p = cetusPriceFromSqrt('503890171378087226')!;
    expect(p).toBeGreaterThan(0.0007);
    expect(p).toBeLessThan(0.0008);
    expect(cetusPriceFromSqrt('junk')).toBeNull();
    expect(cetusPriceFromSqrt('0')).toBeNull();
  });
});

describe('buildTreasurySwapTransaction', () => {
  const T = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
  const ref = (n: number) => ({ objectId: '0x' + n.toString(16).padStart(64, '0'), version: '1', digest: '11111111111111111111111111111111' });
  const moveCalls = (tx: { getData(): { commands: Array<Record<string, any>> } }) =>
    tx.getData().commands.filter((c) => c.MoveCall).map((c) => ({ target: c.MoveCall.package + '::' + c.MoveCall.module + '::' + c.MoveCall.function, types: c.MoveCall.typeArguments }));
  const norm = (s: string) => s.replace(/0x0+(?=[0-9a-f])/g, '0x');

  test('swap-sui: Cetus Pool<IKA, SUI> with a_to_b = false, merges IKA, guards >= maxIka, returns everything to the treasury', async () => {
    const plan = planTreasuryFunding(snap({ suiMist: 2n * SUI, ikaMist: IKA, maxIkaCoinMist: IKA }), MAX_IKA);
    const tx = await buildTreasurySwapTransaction({ treasury: T, plan, maxIkaMist: MAX_IKA, gasCoins: [ref(1)], ikaCoins: [ref(2)], usdcCoins: [] });
    const calls = moveCalls(tx as never);
    const swap = calls.find((c) => c.target.endsWith('::router::swap'))!;
    expect(norm(swap.target)).toBe(norm(CETUS_ROUTER + '::router::swap'));
    expect(swap.types.map(norm)).toEqual([norm(IKA_TYPE), norm(SUI_TYPE)]);
    expect(calls.some((c) => c.target.includes('::pool::'))).toBe(false); // no DeepBook leg
    const data = (tx as any).getData();
    const kinds = data.commands.map((c: Record<string, unknown>) => Object.keys(c).find((k) => k !== '$kind'));
    expect(kinds.filter((k: string) => k === 'SplitCoins').length).toBe(2); // SUI in + IKA guard
    expect(kinds.filter((k: string) => k === 'MergeCoins').length).toBe(2); // existing IKA + guard back
    expect(kinds.at(-1)).toBe('TransferObjects');
    expect(data.gasData.budget).toBe(String(SWAP_GAS_BUDGET_MIST));
    expect(data.gasData.owner).toBe(T);
    // a_to_b = false must be an input
    const pool = data.inputs.find((i: any) => i.UnresolvedObject?.objectId === CETUS_IKA_SUI_POOL);
    expect(pool).toBeTruthy();
  });

  test('swap-usdc: DeepBook swap_exact_quote_for_base(SUI, USDC) with min_base_out, then Cetus', async () => {
    const plan = planTreasuryFunding(snap({ suiMist: 60_000_000n, usdcMicro: 2_000_000n }), MAX_IKA);
    const tx = await buildTreasurySwapTransaction({ treasury: T, plan, maxIkaMist: MAX_IKA, gasCoins: [ref(1)], ikaCoins: [], usdcCoins: [ref(3), ref(4)] });
    const calls = moveCalls(tx as never);
    const db = calls.find((c) => c.target.endsWith('::pool::swap_exact_quote_for_base'))!;
    expect(norm(db.target)).toBe(norm(DB_PACKAGE + '::pool::swap_exact_quote_for_base'));
    expect(db.types.map(norm)).toEqual([norm(SUI_TYPE), norm(USDC_TYPE)]);
    const order = calls.map((c) => c.target.split('::').slice(1).join('::'));
    expect(order.indexOf('pool::swap_exact_quote_for_base')).toBeLessThan(order.indexOf('router::swap'));
    const pures = (tx as any).getData().inputs.filter((i: any) => i.Pure).map((i: any) => i.Pure.bytes);
    const u64 = (n: bigint) => { const b = new Uint8Array(8); let x = n; for (let i = 0; i < 8; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return btoa(String.fromCharCode(...b)); };
    expect(pures).toContain(u64(plan.minSuiOutMist)); // min_base_out
    expect(pures).toContain(u64(plan.usdcInMicro)); // bounded USDC in
    expect(pures).toContain(u64(MAX_IKA)); // IKA guard
  });

  test('refuses direct / empty plans and missing coins', async () => {
    const direct = planTreasuryFunding(snap({ suiMist: SUI, ikaMist: MAX_IKA }), MAX_IKA);
    await expect(buildTreasurySwapTransaction({ treasury: T, plan: direct, maxIkaMist: MAX_IKA, gasCoins: [ref(1)], ikaCoins: [], usdcCoins: [] })).rejects.toThrow();
    const usdc = planTreasuryFunding(snap({ suiMist: 60_000_000n, usdcMicro: 2_000_000n }), MAX_IKA);
    await expect(buildTreasurySwapTransaction({ treasury: T, plan: usdc, maxIkaMist: MAX_IKA, gasCoins: [ref(1)], ikaCoins: [], usdcCoins: [] })).rejects.toThrow('no USDC');
    const sui = planTreasuryFunding(snap({ suiMist: 2n * SUI }), MAX_IKA);
    await expect(buildTreasurySwapTransaction({ treasury: T, plan: sui, maxIkaMist: MAX_IKA, gasCoins: [], ikaCoins: [], usdcCoins: [] })).rejects.toThrow('no SUI');
  });
});

describe('createTreasuryReadinessChecker — cached GraphQL read', () => {
  const gql = (bal: { sui?: string; ika?: string; usdc?: string }) => {
    let calls = 0;
    const f = (async (url: string | URL | Request) => {
      calls++;
      if (String(url).includes('deepbook-indexer')) return new Response(JSON.stringify({ SUI_USDC: { last_price: 0.58 } }));
      const nodes = [
        bal.sui && { coinType: { repr: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI' }, totalBalance: bal.sui },
        bal.ika && { coinType: { repr: IKA_TYPE }, totalBalance: bal.ika },
        bal.usdc && { coinType: { repr: USDC_TYPE }, totalBalance: bal.usdc },
      ].filter(Boolean);
      return new Response(JSON.stringify({ data: { address: { balances: { nodes } }, object: { asMoveObject: { contents: { json: { current_sqrt_price: '503890171378087226' } } } } } }));
    }) as unknown as typeof fetch;
    return { f, calls: () => calls };
  };

  test('empty today; cached for the TTL; refreshed after it', async () => {
    let t = 1_000;
    const g = gql({ sui: '9892240' });
    const check = createTreasuryReadinessChecker({ fetch: g.f, now: () => t, ttlMs: 20_000 });
    const r = await check(MAX_IKA);
    expect(r).toMatchObject({ ready: false, mode: 'empty', suiMist: '9892240', ikaMist: '0', usdcMicro: '0' });
    await check(MAX_IKA);
    expect(g.calls()).toBe(1);
    t += 20_001;
    await check(MAX_IKA);
    expect(g.calls()).toBe(2);
  });

  test('direct / swap-sui / swap-usdc from balances', async () => {
    expect((await createTreasuryReadinessChecker({ fetch: gql({ sui: '2000000000', ika: '9000000000' }).f })(MAX_IKA)).mode).toBe('direct');
    expect((await createTreasuryReadinessChecker({ fetch: gql({ sui: '2000000000' }).f })(MAX_IKA))).toMatchObject({ ready: true, mode: 'swap-sui' });
    expect((await createTreasuryReadinessChecker({ fetch: gql({ sui: '60000000', usdc: '1600000' }).f })(MAX_IKA))).toMatchObject({ ready: true, mode: 'swap-usdc', usdcMicro: '1600000' });
  });

  test('lookup failure reads as unknown (ready) and is retried quickly', async () => {
    let t = 0;
    let n = 0;
    const f = (async () => { n++; throw new Error('down'); }) as unknown as typeof fetch;
    const check = createTreasuryReadinessChecker({ fetch: f, now: () => t });
    expect(await check(MAX_IKA)).toMatchObject({ ready: true, mode: 'unknown' });
    t += 6_000;
    await check(MAX_IKA);
    expect(n).toBe(2);
  });
});
