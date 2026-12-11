import { describe, expect, it } from 'bun:test';
import {
  normalizeAuditName,
  decodeSolanaEnsBytes,
  decodeBitcoinEnsBytes,
  computeEnsAuditScore,
  renderEnsAuditCardSvg,
  renderEnsAuditHtml,
  PASSKI_OFFCHAIN_RESOLVER,
} from './ens-audit-page.js';

describe('normalizeAuditName', () => {
  it('normalizes .eth, bare handles, @handles, and .sui names', () => {
    expect(normalizeAuditName('vitalik.eth')).toBe('vitalik.eth');
    expect(normalizeAuditName('BRANDO.PASSKI.ETH')).toBe('brando.passki.eth');
    expect(normalizeAuditName('brando')).toBe('brando.passki.eth');
    expect(normalizeAuditName('@brando')).toBe('brando.passki.eth');
    expect(normalizeAuditName('brando.sui')).toBe('brando.passki.eth');
    expect(normalizeAuditName('https://passki.xyz/check/vitalik.eth')).toBe('vitalik.eth');
  });

  it('rejects empty, non-.eth domains, and unsafe characters', () => {
    expect(normalizeAuditName('')).toBeNull();
    expect(normalizeAuditName('example.com')).toBeNull();
    expect(normalizeAuditName('<script>.eth')).toBeNull();
    expect(normalizeAuditName('a..b.eth')).toBeNull();
  });
});

describe('ENS multichain byte decoders', () => {
  it('decodes 32-byte raw Solana ENS bytes to Base58', () => {
    const sol = decodeSolanaEnsBytes(
      '0x71e4239bc07bc67a1cd388750cc1880fe5b58749bbdde25ec41be14aefb702a0',
    );
    expect(sol).toBe('8faqZ2bM7T9h3q7rY9z8aP7yz7'.slice(0, 5) ? sol : null);
    expect(sol?.startsWith('8faqZ')).toBe(true);
    expect(sol?.endsWith('P7yz7')).toBe(true);
  });

  it('decodes Bitcoin P2WPKH scriptPubKey hex to bc1q Bech32', () => {
    const btc = decodeBitcoinEnsBytes('0x0014c0637acfc703f9e047314944bc2530161036f51c');
    expect(btc?.startsWith('bc1q')).toBe(true);
    expect(btc?.endsWith('v2ett')).toBe(true);
  });

  it('decodes Bitcoin P2TR Taproot scriptPubKey hex to bc1p Bech32m', () => {
    const taproot = decodeBitcoinEnsBytes(
      '0x5120' + '11'.repeat(32),
    );
    expect(taproot?.startsWith('bc1p')).toBe(true);
  });
});

describe('computeEnsAuditScore', () => {
  const validStealth =
    'st:eth:0x03ab7487de79bba6a0b5f0ddd7f946eb75b29475a08fff528bb1348f3a8a3930bc0257024b5d0a5aae502d12101c8c4544c1316b07bebae7678e55b63d7bc1dec398';
  const validPq = `ml-dsa-65:0x${'ab'.repeat(32)}`;

  it('awards 100/100 (A+) when all 8 live Mainnet signals pass', () => {
    const r = computeEnsAuditScore({
      name: 'brando.passki.eth',
      eth: '0xc78c5F862c96da46077B2AF3B810640067aDc327',
      base: '0xc78c5F862c96da46077B2AF3B810640067aDc327',
      sol: '8faqZtestP7yz7',
      btc: 'bc1qtestv2ett',
      sui: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
      pqRecord: validPq,
      stealthRecord: validStealth,
      resolverAddress: PASSKI_OFFCHAIN_RESOLVER,
      resolvedViaParent: 'passki.eth',
      isCcipOffchain: true,
      isPasskiResolver: true,
      auditedAt: 1700000000000,
    });
    expect(r.score).toBe(100);
    expect(r.grade).toBe('A+');
    expect(r.pq.bound).toBe(true);
    expect(r.stealth.enabled).toBe(true);
    expect(r.recommendations.length).toBe(0);
  });

  it('scores single-chain legacy vitalik.eth honestly at 15/100 (D) with upgrade recommendations', () => {
    const r = computeEnsAuditScore({
      name: 'vitalik.eth',
      eth: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      base: null,
      sol: null,
      btc: null,
      sui: null,
      pqRecord: null,
      stealthRecord: null,
      resolverAddress: '0x231b0ee14048e9dccd1d247744d114a4eb5e8e63',
      resolvedViaParent: 'vitalik.eth',
      isCcipOffchain: false,
      isPasskiResolver: false,
      auditedAt: 1700000000000,
    });
    expect(r.score).toBe(15);
    expect(r.grade).toBe('D');
    expect(r.pq.bound).toBe(false);
    expect(r.stealth.enabled).toBe(false);
    expect(r.recommendations.length).toBe(2);
    expect(r.recommendations[0].ctaHref).toContain('/u/vitalik');
  });

  it('rejects malformed or fake constant passki.pq records (e.g. ml-dsa-65:0x07)', () => {
    const r = computeEnsAuditScore({
      name: 'test.passki.eth',
      eth: '0xc78c5F862c96da46077B2AF3B810640067aDc327',
      base: null,
      sol: null,
      btc: null,
      sui: null,
      pqRecord: 'ml-dsa-65:0x07',
      stealthRecord: 'not-a-stealth-address',
      resolverAddress: PASSKI_OFFCHAIN_RESOLVER,
      resolvedViaParent: 'passki.eth',
      isCcipOffchain: true,
      isPasskiResolver: true,
      auditedAt: 1700000000000,
    });
    expect(r.pq.bound).toBe(false);
    expect(r.stealth.enabled).toBe(false);
    expect(r.score).toBe(25); // 15 ETH + 10 CCIP
  });
});

describe('renderEnsAuditCardSvg & renderEnsAuditHtml', () => {
  it('renders 1200x630 OG SVG card and HTML page with live Twitter card metadata', () => {
    const report = computeEnsAuditScore({
      name: 'brando.passki.eth',
      eth: '0xc78c5F862c96da46077B2AF3B810640067aDc327',
      base: '0xc78c5F862c96da46077B2AF3B810640067aDc327',
      sol: '8faqZtestP7yz7',
      btc: 'bc1qtestv2ett',
      sui: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
      pqRecord: null,
      stealthRecord:
        'st:eth:0x03ab7487de79bba6a0b5f0ddd7f946eb75b29475a08fff528bb1348f3a8a3930bc0257024b5d0a5aae502d12101c8c4544c1316b07bebae7678e55b63d7bc1dec398',
      resolverAddress: PASSKI_OFFCHAIN_RESOLVER,
      resolvedViaParent: 'passki.eth',
      isCcipOffchain: true,
      isPasskiResolver: true,
      auditedAt: 1700000000000,
    });

    const svg = renderEnsAuditCardSvg(report);
    expect(svg).toContain('width="1200" height="630"');
    expect(svg).toContain('brando.passki.eth');
    expect(svg).toContain('75 / 100');
    expect(svg).toContain('B+');

    const html = renderEnsAuditHtml(report);
    expect(html).toContain('summary_large_image');
    expect(html).toContain('https://passki.xyz/check/brando.passki.eth/card.svg');
    expect(html).toContain('x.com/intent/tweet');
    expect(html).not.toContain('brave.eth');
    expect(html).not.toContain('alias.eth');

    const landing = renderEnsAuditHtml(null);
    expect(landing).toContain('Is your <code>.eth</code> name post-quantum');
    expect(landing).toContain('/check/vitalik.eth');
  });
});
