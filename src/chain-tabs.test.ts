import { describe, expect, test } from 'bun:test';
import { chainTabsFor, effectiveNetworkView } from './chain-tabs.js';

describe('chain tabs beside the QR', () => {
  test('before Rumble: Sui plus one squid, no BTC/SOL/ETH logos', () => {
    expect(chainTabsFor({ btc: '', eth: '', sol: '' })).toEqual(['sui', 'squid']);
  });

  test('after Rumble: Sui, BTC, SOL, ETH', () => {
    expect(chainTabsFor({ btc: 'bc1q…', eth: '0xabc', sol: 'So1…' })).toEqual(['sui', 'btc', 'sol', 'eth']);
  });

  test('only chains that actually have an IKA address get a tab', () => {
    expect(chainTabsFor({ btc: 'bc1q…', eth: '0xabc', sol: '' })).toEqual(['sui', 'btc', 'eth', 'squid']);
  });

  test('a saved BTC/SOL/ETH preference falls back to Sui when that address does not exist', () => {
    // Regression: the ETH/SOL tab showed the Sui address, inviting ETH sent to a Sui address.
    expect(effectiveNetworkView('eth', { btc: '', eth: '', sol: '' })).toBe('sui');
    expect(effectiveNetworkView('sol', { btc: '', eth: '', sol: '' })).toBe('sui');
    expect(effectiveNetworkView('btc', { btc: 'bc1q…', eth: '', sol: '' })).toBe('btc');
    expect(effectiveNetworkView('sui', { btc: '', eth: '', sol: '' })).toBe('sui');
  });
});
