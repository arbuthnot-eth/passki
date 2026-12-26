import { describe, expect, test } from 'bun:test';
import { verifyX402Payee, type X402PayeeChallenge } from './x402-payee.js';

const BRANDO_SUI = '0x' + 'ab'.repeat(32);
const BRANDO_BASE = '0x1111111111111111111111111111111111111111';
const SPOOF_SUI = '0x' + 'cd'.repeat(32);
const SPOOF_BASE = '0x2222222222222222222222222222222222222222';

function challenge(over: Partial<X402PayeeChallenge> = {}): X402PayeeChallenge {
  return {
    x402Version: 2,
    resource: { url: 'https://passki.xyz/api/license/brando/ep-1-notes', description: 'notes' },
    accepts: [{
      scheme: 'exact',
      network: 'sui:mainnet',
      amount: '10000000',
      asset: '0x2::sui::SUI',
      payTo: BRANDO_SUI,
      extra: {
        palias: 'brando.passki.eth',
        payeeBinding: { palias: 'brando.passki.eth', resolve: 'https://passki.xyz/api/agent/resolve/brando' },
      },
    }],
    extensions: {
      bazaar: {
        info: { input: { type: 'http', method: 'GET' }, output: { type: 'json', example: { ok: true } } },
        schema: { type: 'object', required: ['input'] },
      },
    },
    ...over,
  };
}

const resolve = async (palias: string) => {
  if (palias !== 'brando.passki.eth' && palias !== 'brando') return null;
  return { palias: 'brando.passki.eth', sui: BRANDO_SUI, base: BRANDO_BASE, eth: BRANDO_BASE };
};

describe('verifyX402Payee', () => {
  test('accepts a payTo that matches the claimed Passki palias', async () => {
    const r = await verifyX402Payee(challenge(), { resolve });
    expect(r).toMatchObject({ ok: true, palias: 'brando.passki.eth', payTo: BRANDO_SUI });
  });

  test('rejects a spoofed Sui payTo that does not belong to the claimed palias', async () => {
    const c = challenge();
    c.accepts[0]!.payTo = SPOOF_SUI;
    const r = await verifyX402Payee(c, { resolve });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('payto_mismatch');
  });

  test('rejects a spoofed Base payTo', async () => {
    const c = challenge({
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '5000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: SPOOF_BASE,
        extra: { palias: 'brando.passki.eth', payeeBinding: { palias: 'brando.passki.eth' } },
      }],
    });
    const r = await verifyX402Payee(c, { resolve, expectedPalias: 'brando.passki.eth' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('payto_mismatch');
  });

  test('accepts a Base payTo that matches the palias', async () => {
    const c = challenge({
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '5000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: BRANDO_BASE,
        extra: { palias: 'brando.passki.eth' },
      }],
    });
    expect(await verifyX402Payee(c, { resolve })).toMatchObject({ ok: true, payTo: BRANDO_BASE.toLowerCase() });
  });

  test('rejects when expected palias disagrees with the challenge binding', async () => {
    const r = await verifyX402Payee(challenge(), { resolve, expectedPalias: 'juno-agent.passki.eth' });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('palias_mismatch');
  });

  test('rejects a challenge with no palias binding', async () => {
    const c = challenge();
    c.accepts[0]!.extra = {};
    const r = await verifyX402Payee(c, { resolve });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('missing_binding');
  });
});
