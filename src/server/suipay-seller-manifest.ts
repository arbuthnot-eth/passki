/**
 * Prepared Sui Agent Payments seller manifest for Passki (GET /.well-known/suipay-seller).
 *
 * The Sui Agent Payments console reads this document to prefill a seller draft. Serving it registers nothing.
 * Registration needs an owner session on the gateway and payTo must be that session's wallet; going live is a
 * separate owner action. See docs/suipay-catalog-listing.md.
 */
export function suiPaySellerManifest(origin = 'https://passki.xyz') {
  const usdc = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
  return {
    version: 'passki-suipay-seller/v1',
    name: 'Passki',
    origin,
    status: 'prepared-not-registered',
    note:
      'Draft for review. Passki is not listed in the Sui Agent Payments catalog. Managed listing puts the gateway in front of these routes, '
      + 'and the gateway only forwards to origins the operator has allowlisted. Passki already answers SuiPay 402s itself on these routes.',
    payTo: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
    payToNote: 'brando.passki.eth payout address. Registration requires the owner session wallet to equal payTo.',
    network: 'sui:mainnet',
    asset: usdc,
    decimals: 6,
    services: [
      {
        id: 'passki-call-brando',
        name: 'Call brando\'s agent',
        description: "Ask brando's agent a short question.",
        method: 'POST',
        path: '/call/brando',
        upstream: origin + '/call/brando',
        price: '5000',
        priceLabel: '0.005 USDC',
        rail: 'delegate',
        dialects: ['mpp'],
        mimeType: 'application/json',
        requestSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } }, additionalProperties: false },
      },
      {
        id: 'passki-returns-ep2',
        name: 'Passki Returns, episode 2',
        description: 'Come back for episode 2: A real person came back',
        method: 'GET',
        path: '/api/shows/passki-returns/episodes/ep2',
        upstream: origin + '/api/shows/passki-returns/episodes/ep2',
        price: '10000',
        priceLabel: '0.01 USDC',
        rail: 'delegate',
        dialects: ['mpp'],
        mimeType: 'text/plain',
        caveat: 'A paid return is counted only with the viewer\'s passkey sign-in, which a gateway forward may not carry.',
      },
    ],
    notListed: [
      { route: '/api/email/bond/:bondId', reason: 'Inbox postage is created per received email, so there is no fixed path to register.' },
    ],
  };
}
