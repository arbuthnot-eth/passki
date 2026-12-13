import { describe, expect, test } from 'bun:test';
import { payerSessionKey, withReceiveAddress } from './private-pay.js';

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
  test('payer session: valid client token wins; else hashed IP+name (raw IP never stored)', async () => {
    expect(await payerSessionKey('abcDEF0123456789_-', '1.2.3.4', 'alice')).toBe('s:abcDEF0123456789_-');
    const k = await payerSessionKey('bad token!', '1.2.3.4', 'alice');
    expect(k.startsWith('h:')).toBe(true);
    expect(k).not.toContain('1.2.3.4');
    expect(await payerSessionKey(null, '1.2.3.4', 'alice')).toBe(k);
    expect(await payerSessionKey(null, '1.2.3.4', 'bob')).not.toBe(k);
  });
});
