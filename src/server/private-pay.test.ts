import { describe, expect, test } from 'bun:test';
import { isPreviewBot, payerSessionKey, withReceiveAddress } from './private-pay.js';

const MAIN = '0x' + 'aa'.repeat(32);
const POOL = '0x' + 'bb'.repeat(32);
const data = {
  suiAddress: MAIN,
  chains: [
    { id: 'sui', label: 'SUI', sublabel: '', address: MAIN, color: '#4da2ff', explorerUrl: `https://suivision.xyz/account/${MAIN}`, qrSvg: 'qr-main' },
    { id: 'eth', label: 'ETH', sublabel: '', address: '0xeth', color: '#fff', explorerUrl: null, qrSvg: 'qr-eth' },
  ],
} as any;

describe('private pay surfaces', () => {
  test('swaps only the Sui payment entry to the pool address, including QR and explorer link', async () => {
    const out = await withReceiveAddress(data, POOL, async (t) => `qr:${t}`);
    expect(out.chains[0].address).toBe(POOL);
    expect(out.chains[0].qrSvg).toBe(`qr:${POOL}`);
    expect(out.chains[0].explorerUrl).not.toContain(MAIN);
    expect(out.chains[1]).toEqual(data.chains[1]);
    expect(JSON.stringify(out.chains)).not.toContain(MAIN);
  });
  test('does not mutate the shared profile object', async () => {
    await withReceiveAddress(data, POOL, async () => 'x');
    expect(data.chains[0].address).toBe(MAIN);
  });
  test('payer session: hashed IP+name only — client-chosen tokens cannot enumerate the pool', async () => {
    const k = await payerSessionKey('1.2.3.4', 'alice');
    expect(k.startsWith('h:')).toBe(true);
    expect(k).not.toContain('1.2.3.4');
    expect(await payerSessionKey('1.2.3.4', 'ALICE')).toBe(k);
    expect(await payerSessionKey('1.2.3.4', 'bob')).not.toBe(k);
    expect(await payerSessionKey('5.6.7.8', 'alice')).not.toBe(k);
  });
  test('link-preview bots and crawlers never take a pool address', () => {
    expect(isPreviewBot('Twitterbot/1.0')).toBe(true);
    expect(isPreviewBot('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(isPreviewBot('facebookexternalhit/1.1')).toBe(true);
    expect(isPreviewBot('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1')).toBe(false);
  });
});
