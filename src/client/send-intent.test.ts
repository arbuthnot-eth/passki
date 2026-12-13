import { describe, expect, test } from 'bun:test';
import { SEND_COINS, parseRecipient, parseSendIntent, resolveSendTarget, toBaseUnits } from './send-intent.js';

const AGENT = '0x8559d10ba082f5c8be0f146c1436aba5f39cd8c90b1a923ffd617e60eb8298fd';
const q = (o: Record<string, string>) => new URLSearchParams(o);

describe('send links', () => {
  test('SUI uses the long type form buildSendTx matches for the gas-coin path', () => {
    // Regression: '0x2::sui::SUI' made buildSendTx treat SUI as a token and pass the
    // wallet's SUI coins as inputs, so gas selection found only dust.
    expect(SEND_COINS.SUI.type).toBe('0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI');
  });

  test('exact decimal amounts', () => {
    expect(toBaseUnits('0.2', 9)).toBe(200_000_000n);
    expect(toBaseUnits('1', 6)).toBe(1_000_000n);
    expect(toBaseUnits('0.0000001', 6)).toBeNull(); // more decimals than USDC has
    expect(toBaseUnits('-1', 9)).toBeNull();
    expect(toBaseUnits('1e3', 9)).toBeNull();
  });

  test('recipients: .passki.eth, bare label, @label, 0x address', () => {
    expect(parseRecipient('demo-agent.passki.eth')).toEqual({ kind: 'name', label: 'demo-agent' });
    expect(parseRecipient('@Demo-Agent')).toEqual({ kind: 'name', label: 'demo-agent' });
    expect(parseRecipient(AGENT.toUpperCase().replace('0X', '0x'))).toEqual({ kind: 'address', address: AGENT });
    expect(parseRecipient('0x1234')).toBeNull();
    expect(parseRecipient('bad name!')).toBeNull();
  });

  test('intent parsing, defaults to SUI, enforces link limits', () => {
    expect(parseSendIntent(q({ send: 'demo-agent.passki.eth', amount: '0.2' }))).toEqual({ to: 'demo-agent.passki.eth', amount: '0.2', coin: 'SUI' });
    expect(parseSendIntent(q({ send: 'x', amount: '5', coin: 'usdc' }))?.coin).toBe('USDC');
    expect(parseSendIntent(q({ send: 'x', amount: '101' }))).toBeNull(); // over 100 SUI
    expect(parseSendIntent(q({ send: 'x', amount: '0' }))).toBeNull();
    expect(parseSendIntent(q({ send: 'x', amount: '1', coin: 'DOGE' }))).toBeNull();
    expect(parseSendIntent(q({ amount: '1' }))).toBeNull();
  });

  test('name resolution uses the registered Sui address only', async () => {
    const f = (async (url: string) => {
      if (new URL(url, 'https://x').pathname.endsWith('/demo-agent')) return new Response(JSON.stringify({ registered: true, ensName: 'demo-agent.passki.eth', chains: { sui: AGENT } }));
      return new Response(JSON.stringify({ registered: false, chains: { sui: null } }));
    }) as typeof fetch;
    expect(await resolveSendTarget('demo-agent.passki.eth', f)).toEqual({ address: AGENT, name: 'demo-agent.passki.eth' });
    await expect(resolveSendTarget('nobody', f)).rejects.toThrow('has no Sui address');
    expect(await resolveSendTarget(AGENT, f)).toEqual({ address: AGENT, name: null });
  });
});
