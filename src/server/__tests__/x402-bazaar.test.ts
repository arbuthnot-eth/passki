import { describe, expect, test } from 'bun:test';
import { buildX402V2Challenge, decodePaymentRequiredHeader, HEADER_PAYMENT_REQUIRED } from '../mint/x402-v2-stealth.js';
import { buildLicenseChallenge } from '../creator-license.js';
import { LICENSE_CATALOG } from '../creator-license.js';

const BASE_PAYTO = '0x1111111111111111111111111111111111111111';
const SUI_PAYTO = '0x' + 'ab'.repeat(32);
const HEADER_LIMIT = 8192;

function headerBytes(challenge: { headers: Record<string, string> } | string): number {
  const value = typeof challenge === 'string' ? challenge : challenge.headers[HEADER_PAYMENT_REQUIRED]!;
  return new TextEncoder().encode(value).length;
}

describe('x402 v2 bazaar discovery + palias payee binding', () => {
  test('buildX402V2Challenge includes compact extensions.bazaar and palias binding, header under 8 KB', () => {
    const challenge = buildX402V2Challenge({
      resourceUrl: 'https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214',
      description: 'DeepSeek V4.1 Flash 1214',
      amountUsdc: 5000n,
      base: { payTo: BASE_PAYTO },
      sui: { payTo: SUI_PAYTO },
      payeePalias: 'brando.passki.eth',
      bazaarMethod: 'POST',
    });
    const decoded = decodePaymentRequiredHeader(challenge.headers[HEADER_PAYMENT_REQUIRED]);
    expect(decoded.extensions?.bazaar).toBeDefined();
    expect(decoded.extensions!.bazaar.info.input).toMatchObject({ type: 'http' });
    expect(decoded.extensions!.bazaar.info.output).toBeDefined();
    expect(decoded.extensions!.bazaar.schema).toBeDefined();
    for (const rail of decoded.accepts) {
      expect(rail.extra).toMatchObject({ palias: 'brando.passki.eth' });
      expect((rail.extra as { payeeBinding?: { palias?: string } }).payeeBinding?.palias).toBe('brando.passki.eth');
    }
    expect(headerBytes(challenge)).toBeLessThan(HEADER_LIMIT);
    expect(JSON.stringify(decoded).length).toBeLessThan(HEADER_LIMIT);
  });

  test('license 402 challenge carries bazaar metadata and brando palias binding', () => {
    const item = LICENSE_CATALOG.find((i) => i.creator === 'brando' && i.id === 'ep-1-notes') ?? LICENSE_CATALOG[0]!;
    const challenge = buildLicenseChallenge(item, SUI_PAYTO, 'https://passki.xyz/api/license/brando/ep-1-notes');
    expect(challenge.extensions?.bazaar.info.input).toMatchObject({ type: 'http', method: 'GET' });
    expect(challenge.accepts[0]!.extra).toMatchObject({ palias: `${item.creator}.passki.eth` });
    const header = Buffer.from(JSON.stringify(challenge), 'utf8').toString('base64');
    expect(header.length).toBeLessThan(HEADER_LIMIT);
  });

  test('mint dual-rail challenge stays under the 8 KB PAYMENT-REQUIRED limit', () => {
    const challenge = buildX402V2Challenge({
      resourceUrl: 'https://passki.xyz/api/mint/register/alice',
      description: 'Mint alice.sui (1y)',
      amountUsdc: 9_100_000n,
      base: { payTo: BASE_PAYTO },
      sui: { payTo: SUI_PAYTO },
    });
    expect(headerBytes(challenge)).toBeLessThan(HEADER_LIMIT);
    const decoded = decodePaymentRequiredHeader(challenge.headers[HEADER_PAYMENT_REQUIRED]);
    expect(decoded.extensions?.bazaar).toBeDefined();
  });
});
