import { describe, expect, test } from 'bun:test';
import {
  resolveEnsCommerceTarget,
  searchCryptorefillsCatalog,
  quoteCryptorefillsBrand,
  verifyCryptorefills402Attestation,
  BASE_USDC_CONTRACT,
  ETH_BAT_CONTRACT,
} from './cryptorefills-ens.js';

function b64u(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

describe('Cryptorefills × Passki ENS (.eth & .passki.eth) Commerce Bridge', () => {
  test('resolves a .passki.eth subname with live Base USDC + BAT balances & Seal inbox', async () => {
    const mockHub = {
      async ensLookupSubname(parent: string, label: string) {
        if (parent === 'passki.eth' && label === 'waap') {
          return {
            parent: 'passki.eth',
            label: 'waap',
            fullName: 'waap.passki.eth',
            ownerSui: '0x' + '2b'.repeat(32),
            xUserId: null,
            xHandle: 'waap_xyz',
            chains: {
              sui: '0x' + '2b'.repeat(32),
              eth: '0xc78c0000000000000000000000000000000adc327'.slice(0, 42),
              base: '0xc78c0000000000000000000000000000000adc327'.slice(0, 42),
              sol: '8faqZQ111111111111111111111111111111115P7yz7',
            },
            texts: {},
            createdAt: 1,
            updatedAt: 1,
          };
        }
        return null;
      },
    };

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body || '{}'));
      if (u.includes('ethereum-rpc.publicnode.com')) {
        const to = String(body.params?.[0]?.to || '').toLowerCase();
        if (to === ETH_BAT_CONTRACT) {
          // 150 BAT (18 decimals)
          return new Response(JSON.stringify({ result: '0x' + (150n * 10n ** 18n).toString(16).padStart(64, '0') }));
        }
      }
      if (u.includes('mainnet.base.org')) {
        const to = String(body.params?.[0]?.to || '').toLowerCase();
        if (to === BASE_USDC_CONTRACT) {
          // $25.50 Base USDC (6 decimals)
          return new Response(JSON.stringify({ result: '0x' + (25_500_000n).toString(16).padStart(64, '0') }));
        }
      }
      if (u.includes('solana.com')) {
        return new Response(JSON.stringify({ result: { value: [] } }));
      }
      return new Response(JSON.stringify({ result: '0x' }));
    }) as unknown as typeof fetch;

    const target = await resolveEnsCommerceTarget('waap.passki.eth', {
      hub: mockHub,
      fetchImpl: mockFetch,
    });

    expect(target.ok).toBe(true);
    expect(target.name).toBe('waap.passki.eth');
    expect(target.source).toBe('passki-subname');
    expect(target.resolved).toBe(true);
    expect(target.deliveryEmail).toBe('waap@passki.xyz');
    expect(target.deliveryMode).toBe('passki-seal-inbox');
    expect(target.balances.batEth).toBe(150);
    expect(target.balances.baseUsdc).toBe(25.5);
    expect(target.recommendedRail.id).toBe('x402-base-usdc');
    expect(target.recommendedRail.zeroNativeGas).toBe(true);
  });

  test('parses Cryptorefills MCP searchProducts and BAT listProductsForCountry responses', async () => {
    const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.params?.name === 'searchProducts') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              structuredContent: {
                result: {
                  categories: [
                    {
                      kind: 'mobile_recharge',
                      category: 'e-sim',
                      brands: [
                        {
                          brand: 'eSIM',
                          family: 'eSIM',
                          category: 'e-sim',
                          kind: 'mobile_recharge',
                          min: '1 GB 3 days',
                          max: 'Unlimited 30 days',
                          logo_url: 'https://cdn.cryptorefills.com/logos_v2/esim.webp',
                          is_out_of_stock: false,
                        },
                      ],
                    },
                  ],
                },
              },
            },
          }),
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            structuredContent: {
              result: [
                {
                  products: [
                    {
                      product_id: 'prod-1',
                      localized_denomination: '1 GB 3 Days',
                      coin: 'BAT',
                      coin_amount: '37.98',
                      payment_method: 'BAT-ETH',
                      delivery_type: 'by_email',
                      face_value: { currency_code: 'USD', amount: { fixed: { price: '1.4' } } },
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
    }) as unknown as typeof fetch;

    const brands = await searchCryptorefillsCatalog('eSIM', 'US', mockFetch);
    expect(brands).toHaveLength(1);
    expect(brands[0].brand).toBe('eSIM');

    const quotes = await quoteCryptorefillsBrand('eSIM', 'US', 'BAT', mockFetch);
    expect(quotes).toHaveLength(1);
    expect(quotes[0].coin).toBe('BAT');
    expect(quotes[0].coinAmount).toBe('37.98');
    expect(quotes[0].faceValueUsd).toBe('1.4');
  });

  test('verifies Cryptorefills X-Payment-Required-Signature ES256 JWS attestation', async () => {
    const kp = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const paymentRequired = b64u(new TextEncoder().encode('{"x402Version":2}'));
    const prSha = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(paymentRequired))));

    const headerB64 = b64u(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', typ: 'JWT' })));
    const payloadB64 = b64u(
      new TextEncoder().encode(
        JSON.stringify({
          iss: 'https://x402.cryptorefills.com',
          sid: 'sess-123',
          pr_sha256: prSha,
          pay_to: '0x1111111111111111111111111111111111111111',
          network: 'eip155:8453',
          exp: 2_000_000_000,
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        kp.privateKey,
        new TextEncoder().encode(`${headerB64}.${payloadB64}`),
      ),
    );
    const jws = `${headerB64}.${payloadB64}.${b64u(sig)}`;

    const ok = await verifyCryptorefills402Attestation({
      jws,
      paymentRequiredHeader: paymentRequired,
      sessionId: 'sess-123',
      expectedOrigin: 'https://x402.cryptorefills.com',
      expectedPayTo: '0x1111111111111111111111111111111111111111',
      expectedNetwork: 'eip155:8453',
      publicJwk: pubJwk,
      nowSec: 1_900_000_000,
    });
    expect(ok.ok).toBe(true);

    const badPayTo = await verifyCryptorefills402Attestation({
      jws,
      paymentRequiredHeader: paymentRequired,
      sessionId: 'sess-123',
      expectedOrigin: 'https://x402.cryptorefills.com',
      expectedPayTo: '0x2222222222222222222222222222222222222222',
      expectedNetwork: 'eip155:8453',
      publicJwk: pubJwk,
      nowSec: 1_900_000_000,
    });
    expect(badPayTo.ok).toBe(false);
  });
});
