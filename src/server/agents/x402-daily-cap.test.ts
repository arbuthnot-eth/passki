import { describe, expect, test } from 'bun:test';
import { BASE_MAINNET_NETWORK, BASE_MAINNET_USDC_ADDRESS, HEADER_PAYMENT_SIGNATURE, createPasskiX402Fetch } from './email-paywall.js';

const accepts = [{ scheme: 'exact', network: BASE_MAINNET_NETWORK, asset: BASE_MAINNET_USDC_ADDRESS, maxAmountRequired: '600000', payTo: '0x' + 'c'.repeat(40), maxTimeoutSeconds: 120 }];

/** $1 daily cap, $0.60 price: a second payment only fits if the first was given back. */
function payer(paidAnswer: () => Response, signPayment = async () => ({ paymentSignature: { ok: true } as Record<string, unknown> })) {
  let sent = 0;
  const fetchFn = (async (_u: unknown, init?: RequestInit) => {
    if (!new Headers(init?.headers).get(HEADER_PAYMENT_SIGNATURE)) return Response.json({ x402Version: 1, accepts }, { status: 402 });
    sent++;
    return paidAnswer();
  }) as unknown as typeof fetch;
  const f = createPasskiX402Fetch({ agentHandle: 'a', ownerEmail: 'a@b.c', autoApproveCapUsdc: 1_000_000n, maxPerRequestUsdc: 1_000_000n, dailyCapUsdc: 1_000_000n, fetchFn, signPayment });
  return { go: () => f('https://seller.example/x'), sent: () => sent };
}

describe('daily cap counts every signature a seller has received', () => {
  for (const status of [402, 500, 503]) {
    test(`HTTP ${status} after paying keeps the amount reserved`, async () => {
      const p = payer(() => new Response('{}', { status }));
      expect((await p.go()).status).toBe(status);
      await expect(p.go()).rejects.toThrow(/daily cap/);
      expect(p.sent()).toBe(1);
    });
  }
  test('a dropped connection after paying keeps the amount reserved', async () => {
    const p = payer(() => { throw new TypeError('connection reset'); });
    await expect(p.go()).rejects.toThrow(/connection reset/);
    await expect(p.go()).rejects.toThrow(/daily cap/);
    expect(p.sent()).toBe(1);
  });
  test('a signing failure sent nothing, so the amount is given back', async () => {
    let n = 0;
    const p = payer(() => Response.json({}), async () => { if (n++ === 0) throw new Error('ika down'); return { paymentSignature: { ok: true } }; });
    await expect(p.go()).rejects.toThrow(/ika down/);
    expect((await p.go()).status).toBe(200);
  });
});
