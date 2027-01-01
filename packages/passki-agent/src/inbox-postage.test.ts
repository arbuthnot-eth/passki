import { describe, expect, test } from 'bun:test';
import { payInboxPostage } from './inbox-postage.js';

const PAY_TO = '0x' + '1a'.repeat(32);
const OTHER = '0x' + '3c'.repeat(32);

function challenge(payTo = PAY_TO) {
  return {
    x402Version: 2,
    resource: { url: 'https://passki.xyz/pay/email/bond_abc' },
    accepts: [{
      scheme: 'exact', network: 'sui:mainnet', amount: '50000',
      asset: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
      payTo,
      extra: {
        bondId: 'bond_abc',
        signMessage: 'Release Passki email bond bond_abc',
        palias: 'alice.passki.eth',
        payeeBinding: { palias: 'alice.passki.eth', resolve: 'https://passki.xyz/api/agent/resolve/alice', spec: 'passki-palias-v1' },
      },
    }],
  };
}

describe('payInboxPostage', () => {
  test('refuses a payTo that does not belong to the bound palias', async () => {
    await expect(payInboxPostage({
      challenge: challenge(OTHER),
      resolvePayee: async () => ({ palias: 'alice.passki.eth', sui: PAY_TO }),
      pay: async () => { throw new Error('must not pay'); },
      signBond: async () => 'sig',
      release: async () => ({ ok: true }),
    })).rejects.toThrow(/payee/i);
  });

  test('refuses postage when the agent mandate does not allow inbox spend', async () => {
    const f = (async (url: string) => {
      if (String(url).includes('/api/mandates/agent/')) {
        return Response.json({
          ok: true, agentPalias: 'juno-agent.passki.eth',
          mandate: {
            version: 'passki-spend-mandate/v1', ownerPalias: 'brando.passki.eth', agentPalias: 'juno-agent.passki.eth',
            agentKeyId: '0x' + 'ab'.repeat(32), asset: 'USDC', dailyCap: '10000', totalCap: '20000',
            allowedPayees: ['alice.passki.eth'], allowedCategories: ['ai'], expiresAt: '2027-06-01T00:00:00.000Z', nonce: 'abcdefghijklmnop',
          },
        });
      }
      return Response.json({ ok: false, allowed: false, reason: 'category_not_allowed', error: 'route category is not allowed by this mandate' }, { status: 403 });
    }) as unknown as typeof fetch;
    await expect(payInboxPostage({
      challenge: challenge(),
      resolvePayee: async () => ({ palias: 'alice.passki.eth', sui: PAY_TO }),
      pay: async () => { throw new Error('must not pay'); },
      signBond: async () => 'sig',
      release: async () => ({ ok: true }),
      agent: { fullName: 'juno-agent.passki.eth', address: '0x' + 'ab'.repeat(32) },
      fetch: f,
    })).rejects.toThrow(/mandate/);
  });

  test('pays the bound owner and releases the bond', async () => {
    const paid: string[] = [];
    const result = await payInboxPostage({
      challenge: challenge(),
      resolvePayee: async () => ({ palias: 'alice.passki.eth', sui: PAY_TO }),
      pay: async (choice) => { paid.push(choice.payTo); return 'Digest1111111111111111111111111111111111111'; },
      signBond: async (msg) => { expect(msg).toBe('Release Passki email bond bond_abc'); return 'payer-sig'; },
      release: async (proof) => {
        expect(proof.txDigest).toBe('Digest1111111111111111111111111111111111111');
        expect(proof.signature).toBe('payer-sig');
        expect(proof.bondId).toBe('bond_abc');
        return { ok: true, receipt: { receiptHash: 'abc' } };
      },
      payer: '0x' + 'bb'.repeat(32),
    });
    expect(paid).toEqual([PAY_TO]);
    expect(result.ok).toBe(true);
  });
});
