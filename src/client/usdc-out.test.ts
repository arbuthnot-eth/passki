import { describe, expect, test } from 'bun:test';
import { CCTP_FORWARD_HOOK, buildSuiBurnPlan, buildSuiBurnTransaction, FINALITY_STANDARD } from '../cctp-v2.js';
import { explainSuiBurnError, isEvmAddress, planTopUp, quoteSuiToBase, sendUsdcSuiToBase, waitForBase } from './usdc-out.js';
import { parseSendIntent } from './send-intent.js';
import { NotConfirmedError, signAndConfirm, type SuiOutcome } from './sign-once.js';

const ME = '0x' + '2b'.repeat(32);
const TO = '0x1111111111111111111111111111111111111111';
const quoteReply = (maxFee: string, amount = '5000000') => ({ ok: true, quote: { amountMicro: amount, maxFeeMicro: maxFee, minReceivedMicro: (BigInt(amount) - BigInt(maxFee)).toString(), minFinalityThreshold: 2000, forwarded: true } });
const server = (reply: (u: string, body: any) => unknown, status = 200) => {
  const calls: Array<{ u: string; body: any }> = [];
  const f = (async (u: string, init?: RequestInit) => { const body = init?.body ? JSON.parse(String(init.body)) : null; calls.push({ u, body }); return new Response(JSON.stringify(reply(u, body)), { status }); }) as typeof fetch;
  return { f, calls };
};

describe('Circle forwarding hook', () => {
  test('matches the hook on a real forwarded Sui burn (mainnet 7xxQBBiNsRs6PdHG23rpHeT2rNGpp7HUG9Q9dsygsqYY)', () => {
    expect(CCTP_FORWARD_HOOK).toBe('0x636374702d666f72776172640000000000000000000000000000000000000000');
  });
  test('the Sui burn carries the hook and maxFee; without a hook it stays empty', async () => {
    const a = { fromChain: 'sui' as const, toChain: 'base' as const, amountMicro: 5_000_000n, recipient: TO, maxFeeMicro: 52_645n, minFinalityThreshold: FINALITY_STANDARD };
    expect(buildSuiBurnPlan({ ...a, hookData: CCTP_FORWARD_HOOK }).calls[0].arguments).toContain('vector<u8> hookData=' + CCTP_FORWARD_HOOK);
    expect(buildSuiBurnPlan(a).calls[0].arguments).toContain('vector<u8> hookData=[]');
    const pures = async (hookData?: string) => {
      const tx = await buildSuiBurnTransaction({ ...a, sender: ME, hookData });
      return tx.getData().inputs.flatMap((i: any) => i.Pure ? [Buffer.from(i.Pure.bytes, 'base64').toString('hex')] : []);
    };
    expect(await pures(CCTP_FORWARD_HOOK)).toContain('20' + CCTP_FORWARD_HOOK.slice(2)); // vector<u8>: length 32 + bytes
    expect(await pures()).toContain('00');
  });
});

describe('Sui to Base quote', () => {
  test('asks for forwarding and returns what arrives', async () => {
    const s = server(() => quoteReply('52645'));
    expect(await quoteSuiToBase(5_000_000n, TO, s.f)).toEqual({ amountMicro: 5_000_000n, feeMicro: 52_645n, arrivesMicro: 4_947_355n });
    expect(s.calls[0]).toEqual({ u: '/api/bridge/usdc/quote', body: { fromChain: 'sui', toChain: 'base', amountUsdcMicro: '5000000', recipient: TO, forward: true } });
  });
  test('refuses a fee over $1, a quote for another amount, and an answer without forwarding', async () => {
    await expect(quoteSuiToBase(50_000_000n, TO, server(() => quoteReply('1000001', '50000000')).f)).rejects.toThrow(/fee/);
    await expect(quoteSuiToBase(5_000_000n, TO, server(() => quoteReply('52645', '6000000')).f)).rejects.toThrow();
    const noFwd = quoteReply('0'); delete (noFwd.quote as any).forwarded;
    await expect(quoteSuiToBase(5_000_000n, TO, server(() => noFwd).f)).rejects.toThrow();
  });
  test('only a real EVM address is accepted, including the checksum', () => {
    expect(isEvmAddress(TO)).toBe(true);
    expect(isEvmAddress('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045')).toBe(true);
    expect(isEvmAddress('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96046')).toBe(false); // typo
    expect(isEvmAddress(ME)).toBe(false);
  });
});

describe('send and wait', () => {
  test('signs once, then waits until Circle reports the mint on Base', async () => {
    let polls = 0, signed = 0;
    const s = server((u) => u.endsWith('/quote') ? quoteReply('52645')
      : ++polls < 3 ? { ok: true, status: 'pending', messages: [] } : { ok: true, status: 'complete', messages: [{ toChain: 'base', forwardState: 'COMPLETE', destinationTxHash: '0xabc' }] });
    const r = await sendUsdcSuiToBase({ sender: ME, recipient: TO, amountMicro: 5_000_000n, shownFeeMicro: 52_645n, fetch: s.f, build: async () => new Uint8Array([1]), signAndExecute: async () => { signed++; return { digest: 'D1' }; }, lookup: async () => 'success' });
    expect(r.digest).toBe('D1');
    expect(await waitForBase('D1', { fetch: s.f, intervalMs: 0 })).toBe('0xabc');
    expect(signed).toBe(1);
  });
  test('a fee that rose after the user saw it stops before signing', async () => {
    let signed = 0;
    await expect(sendUsdcSuiToBase({ sender: ME, recipient: TO, amountMicro: 5_000_000n, shownFeeMicro: 52_645n, fetch: server(() => quoteReply('90000')).f, build: async () => new Uint8Array([1]), signAndExecute: async () => { signed++; return { digest: 'D' }; } })).rejects.toThrow(/fee went up/);
    expect(signed).toBe(0);
  });
  test('a failed forward and a timeout say the money is not lost', async () => {
    const failed = server(() => ({ ok: true, status: 'complete', messages: [{ toChain: 'base', forwardState: 'FAILED' }] }));
    await expect(waitForBase('D', { fetch: failed.f, intervalMs: 0 })).rejects.toThrow(/can still be claimed/);
    const never = server(() => ({ ok: true, status: 'pending', messages: [] }));
    await expect(waitForBase('D', { fetch: never.f, intervalMs: 0, tries: 2 })).rejects.toThrow(/still on its way/);
  });
  test('no SUI for the network fee gets a plain message', () => {
    expect(explainSuiBurnError(new Error('No valid gas coins found for the transaction.'))).toMatch(/a little SUI/);
    expect(explainSuiBurnError(new Error('User rejected'))).toBe('User rejected');
  });
});

describe('short of USDC: SUI covers the rest', () => {
  const SUI = 1_000_000_000n;
  const wallet = (usdc: bigint, sui: bigint) => ({ core: { getBalance: async ({ coinType }: { coinType: string }) => ({ balance: { balance: String(coinType.endsWith('::usdc::USDC') ? usdc : sui) } }) } });
  /** $0.55 a SUI, a little worse for each SUI sold, less the 2% the quote allows for movement. */
  const market = (sold: bigint[] = []) => (async (_: unknown, p: { amount: bigint }) => { sold.push(p.amount); const n = Number(p.amount) / 1e9; const out = BigInt(Math.floor(n * (0.55 - n * 0.0005) * 1e6)); return { out, minOut: out * 98n / 100n }; }) as never;
  test('enough USDC sells nothing', async () => {
    const sold: bigint[] = [];
    expect(await planTopUp(wallet(6_000_000n, 0n), ME, 6_000_000n, market(sold))).toBeUndefined();
    expect(sold).toEqual([]);
  });
  test('sells just enough, even when a bigger sale gets a worse price', async () => {
    for (const amount of [510_000n, 6_000_000n, 40_000_000n]) {
      const t = (await planTopUp(wallet(509_452n, 134n * SUI), ME, amount, market()))!;
      expect(t.shortMicro).toBe(amount - 509_452n);
      const { minOut } = await (market() as any)(null, { amount: t.suiMist });
      expect(minOut).toBeGreaterThanOrEqual(t.shortMicro);
      expect(t.suiMist).toBeGreaterThanOrEqual(1_100_000_000n); // DeepBook's minimum, with its fee
      if (t.suiMist > 2n * SUI) expect(Number(t.suiMist) / 1e9 * 0.55).toBeLessThan(Number(t.shortMicro) / 1e6 * 1.15);
    }
  });
  test('too little SUI, counting the network fee, is refused before anything is signed', async () => {
    await expect(planTopUp(wallet(509_452n, 5n * SUI), ME, 6_000_000n, market())).rejects.toThrow(/You have 0.509452 USDC, and not enough SUI/);
    await expect(planTopUp(wallet(0n, SUI), ME, 100_000n, market())).rejects.toThrow(/not enough SUI/);
  });
  test('the shown conversion is what gets built, and a moved price says nothing was sent', async () => {
    const topUp = { suiMist: 11n * SUI, haveMicro: 509_452n, shortMicro: 5_490_548n };
    const s = server(() => quoteReply('52645', '6000000'));
    const send = (build: any) => sendUsdcSuiToBase({ sender: ME, recipient: TO, amountMicro: 6_000_000n, shownFeeMicro: 52_645n, topUp, fetch: s.f, build, signAndExecute: async () => ({ digest: 'D' }), lookup: async () => 'success' });
    expect((await send(async (_a: string, _b: string, q: any) => { expect(q.topUp).toEqual(topUp); return new Uint8Array([1]); })).digest).toBe('D');
    await expect(send(async () => { throw new Error('MoveAbort in pool::swap_exact_quantity, 12'); })).rejects.toThrow(/price moved.*Nothing has moved/);
  });
});

describe('send links to Base', () => {
  const q = (o: Record<string, string>) => parseSendIntent(new URLSearchParams(o));
  test('USDC with chain=base and an EVM address only', () => {
    expect(q({ send: TO, amount: '5', coin: 'USDC', chain: 'base' })).toEqual({ to: TO, amount: '5', coin: 'USDC', chain: 'base' });
    expect(q({ send: TO, amount: '5', coin: 'SUI', chain: 'base' })).toBeNull();
    expect(q({ send: ME, amount: '5', coin: 'USDC', chain: 'base' })).toBeNull();
    expect(q({ send: TO, amount: '5', coin: 'USDC' })).toBeNull(); // never a Sui send to an EVM address
    expect(q({ send: TO, amount: '5', coin: 'USDC', chain: 'doge' })).toBeNull();
  });
});

describe('one signature, one payment', () => {
  const run = (sign: () => Promise<{ digest: string }>, outcomes: SuiOutcome[], online = true) => {
    const asked: string[] = [];
    return { asked, done: signAndConfirm(new Uint8Array([1]), sign, { tries: 2, intervalMs: 0, digestOf: () => 'FROM_BYTES', lookup: async (d) => { asked.push(d); if (!online) throw new Error('Failed to fetch'); return outcomes.shift() ?? 'unknown'; } }) };
  };
  const dropped = async () => { throw new Error('connection lost'); };
  test('the wallet lost its connection but the payment went through: it counts as sent', async () => {
    const r = run(dropped, ['unknown', 'success']);
    expect(await r.done).toEqual({ digest: 'FROM_BYTES' });
    expect(r.asked).toEqual(['FROM_BYTES', 'FROM_BYTES']);
  });
  test('the wallet failed and nothing is known: never invites another send', async () => {
    await expect(run(dropped, []).done).rejects.toBeInstanceOf(NotConfirmedError);
  });
  test('a payment that failed on Sui is not reported as sent', async () => {
    await expect(run(async () => ({ digest: 'D' }), ['failed']).done).rejects.toThrow('failed on Sui');
  });
  test('saying no in the wallet can be tried again', async () => {
    await expect(run(async () => { throw new Error('User rejected the request'); }, []).done).rejects.toThrow('rejected');
  });
  test('a cancel while offline is not trusted, unless the wallet says the person refused', async () => {
    await expect(run(async () => { throw new Error('Request cancelled'); }, [], false).done).rejects.toBeInstanceOf(NotConfirmedError);
    await expect(run(async () => { throw Object.assign(new Error('User rejected'), { code: 4001 }); }, [], false).done).rejects.toThrow('User rejected');
  });
  test('a cancel that was already sent counts as sent', async () => {
    expect(await run(async () => { throw new Error('Request cancelled'); }, ['success']).done).toEqual({ digest: 'FROM_BYTES' });
  });
  test('"All promises were rejected" is a lost connection, not a cancel', async () => {
    await expect(run(async () => { throw new Error('All promises were rejected'); }, []).done).rejects.toBeInstanceOf(NotConfirmedError);
  });
  test('a wallet that gives no digest still gets one to track', async () => {
    expect(await run(async () => ({ digest: '' }), ['success']).done).toEqual({ digest: 'FROM_BYTES' });
  });
});
