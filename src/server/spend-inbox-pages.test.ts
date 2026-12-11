import { describe, expect, test } from 'bun:test';
import { renderInboxPageHtml, renderSpendPageHtml } from './spend-inbox-pages.js';

describe('Passki Closed-Loop /spend & /inbox Pages', () => {
  test('renders /spend wired to the CryptoRefills catalog and Peer, without claims the code cannot back', () => {
    const html = renderSpendPageHtml('@Brando');
    expect(html).toContain('brando.passki.eth');
    expect(html).toContain('/api/cryptorefills/catalog');
    expect(html).toContain('/api/cryptorefills/resolve');
    expect(html).toContain('checkout on CryptoRefills');
    expect(html).toContain('peer_zktls');
    // Guard against overclaims returning: no store counts, no Samsung tap-to-pay, no emailed PINs
    for (const banned of ['10,500', 'Samsung Wallet', 'PIN delivered', 'Seal-encrypted barcode', 'zero-KYC']) {
      expect(html).not.toContain(banned);
    }
  });

  test('renders /inbox paid-to-delete-spam page wired to live EmailPaywallEngine telemetry', () => {
    const html = renderInboxPageHtml('alice.passki.eth');
    expect(html).toContain('alice@passki.xyz');
    expect(html).toContain('Get paid cents to delete spam');
    expect(html).toContain('/api/email/inbox/');
    expect(html).toContain('/spend/alice');
  });
});
