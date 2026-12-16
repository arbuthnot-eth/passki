import { describe, expect, test } from 'bun:test';
import { CCTP_FORWARD_HOOK, buildSuiBurnPlan, buildSuiBurnTransaction, FINALITY_STANDARD } from '../cctp-v2.js';
import { explainSuiBurnError, isEvmAddress, quoteSuiToBase, sendUsdcSuiToBase, waitForBase } from './usdc-out.js';
import { parseSendIntent } from './send-intent.js';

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
    expect(isEvmAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBe(true);
    expect(isEvmAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02914')).toBe(false); // typo
    expect(isEvmAddress(ME)).toBe(false);
  });
});

describe('send and wait', () => {
  test('signs once, then waits until Circle reports the mint on Base', async () => {
    let polls = 0, signed = 0;
    const s = server((u) => u.endsWith('/quote') ? quoteReply('52645')
      : ++polls < 3 ? { ok: true, status: 'pending', messages: [] } : { ok: true, status: 'complete', messages: [{ toChain: 'base', forwardState: 'COMPLETE', destinationTxHash: '0xabc' }] });
    const r = await sendUsdcSuiToBase({ sender: ME, recipient: TO, amountMicro: 5_000_000n, shownFeeMicro: 52_645n, fetch: s.f, build: async () => new Uint8Array([1]), signAndExecute: async () => { signed++; return { digest: 'D1' }; } });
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
