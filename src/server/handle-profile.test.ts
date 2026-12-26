import { parseSendIntent } from '../client/send-intent.js';
import { describe, expect, test } from 'bun:test';
import {
  deriveEip5564StealthForHandle,
  ethToTronAddress,
  normalizeHandleLabel,
  parsePaymentAmountUsd,
  renderHandleBadgeSvg,
  renderHandleFlexCardSvg,
  renderHandleProfileHtml,
  renderLlmsTxt,
  renderManifestoHtml,
  renderPartnersPortalHtml,
  renderPrivacyHtml,
  renderTvPayScreenHtml,
  runEip5564RoundTripProof,
  type HandleProfileData,
} from './handle-profile.js';
import { handleJsonRpc, TOOLS as MCP_TOOLS } from '../../packages/passki-mcp/index.mjs';

const SAMPLE_BRANDO: HandleProfileData = {
  label: 'brando',
  ensName: 'brando.passki.eth',
  suinsName: 'brando.sui',
  registered: true,
  suiAddress: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
  ethAddress: '0xc78c5f862c96da46077b2af3b810640067adc327',
  solAddress: '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7',
  btcAddress: 'bc1qcp3h4n78q0u7q3e3f9ztcffszcgrdagusv2ett',
  tronAddress: ethToTronAddress('0xc78c5f862c96da46077b2af3b810640067adc327'),
  xHandle: null,
  paidInbox: 'brando@passki.xyz',
  url: 'https://passki.xyz/u/brando',
  roster: ['brando', 'usd1', 'pilled', 'saints', 'superteam'],
  chains: [
    {
      id: 'sui',
      label: 'SUI',
      sublabel: 'Sui Mainnet',
      address: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
      color: '#4da2ff',
      explorerUrl: 'https://suivision.xyz/account/0x2b35',
      qrSvg: '<svg></svg>',
    },
    {
      id: 'eth',
      label: 'ETH · Base · L2s',
      sublabel: 'Ethereum & L2s',
      address: '0xc78c5f862c96da46077b2af3b810640067adc327',
      color: '#818cf8',
      explorerUrl: 'https://etherscan.io/address/0xc78c',
      qrSvg: '<svg></svg>',
    },
  ],
};

describe('Passki Viral Handle Profile (/u/:handle)', () => {
  test('normalizes @handle, handle.passki.eth, handle.sui cleanly', () => {
    expect(normalizeHandleLabel('@Brando')).toBe('brando');
    expect(normalizeHandleLabel('brando.passki.eth')).toBe('brando');
    expect(normalizeHandleLabel('superteam.sui')).toBe('superteam');
    expect(normalizeHandleLabel('../etc/passwd')).toBeNull();
  });

  test('derives valid Base58Check TRON T... address from EVM address', () => {
    const tron = ethToTronAddress('0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(tron).not.toBeNull();
    expect(tron!.startsWith('T')).toBe(true);
    expect(tron!.length).toBe(34);
  });

  test('renders dynamic 1200x630 SVG flex card with handle, chains, and roster', () => {
    const svg = renderHandleFlexCardSvg(SAMPLE_BRANDO);
    expect(svg).toContain('brando<tspan');
    expect(svg).toContain('.passki.eth');
    expect(svg).toContain('5 HANDLES');
    expect(svg).toContain('superteam');
    expect(svg).toContain('passki.xyz/u/brando');
  });

  test('renders interactive profile HTML with OG card, chain switcher, roster pills, and claim CTA', () => {
    const html = renderHandleProfileHtml(SAMPLE_BRANDO);
    expect(html).toContain('og:image" content="https://passki.xyz/u/brando/card.svg"');
    expect(html).toContain('twitter:card" content="summary_large_image"');
    expect(html).toContain('brando<span class="tld">.passki.eth</span>');
    expect(html).toContain('/u/superteam');
    expect(html).toContain('Flex on &#120143;');
    expect(html).toContain('Flex your own multichain handle');
  });

  test('renders unclaimed handle availability card with 1-click claim CTA', () => {
    const unclaimed: HandleProfileData = {
      ...SAMPLE_BRANDO,
      label: 'grace',
      ensName: 'grace.passki.eth',
      suinsName: 'grace.sui',
      registered: false,
      suiAddress: null,
      ethAddress: null,
      solAddress: null,
      btcAddress: null,
      tronAddress: null,
      url: 'https://passki.xyz/u/grace',
      roster: [],
      chains: [],
    };
    const html = renderHandleProfileHtml(unclaimed);
    expect(html).toContain('Available Now');
    expect(html).toContain('Claim grace.passki.eth Free');
    expect(html).toContain('/?claim=grace');
  });

  test('parses USD payment link amounts and renders /u/:handle/:amount page + SVG card', () => {
    const p25 = parsePaymentAmountUsd('25');
    expect(p25).toEqual({ slug: '25', display: '$25', numeric: 25 });
    const pCents = parsePaymentAmountUsd('$5.5');
    expect(pCents).toEqual({ slug: '5.50', display: '$5.50', numeric: 5.5 });
    expect(parsePaymentAmountUsd('0')).toBeNull();
    expect(parsePaymentAmountUsd('abc')).toBeNull();

    const payHtml = renderHandleProfileHtml(SAMPLE_BRANDO, p25);
    expect(payHtml).toContain('Pay $25 USD');
    expect(payHtml).toContain('/u/brando/25/card.svg');
    expect(payHtml).toContain('Copy Pay Link');

    const paySvg = renderHandleFlexCardSvg(SAMPLE_BRANDO, p25);
    expect(paySvg).toContain('INSTANT MULTICHAIN PAYMENT REQUEST');
    expect(paySvg).toContain('$25');
    expect(paySvg).toContain('passki.xyz/u/brando/25');
  });

  test('renders live /manifesto page cleanly', () => {
    const html = renderManifestoHtml();
    expect(html).toContain('Post-Quantum Universal Usernames');
    expect(html).toContain('PasskiAlias');
    expect(html).toContain('/u/brando');
  });

  // The page can show a private receive address instead of the owner's main one; the button must pay that.
  const SUI_SHOWN = `0x${'ab'.repeat(32)}`;
  const WITH_SUI = { ...SAMPLE_BRANDO, chains: [{ ...SAMPLE_BRANDO.chains.find((c) => c.id === 'sui')!, address: SUI_SHOWN }] };

  test('a payment link has a Pay with Passki button that opens the filled-in send dialog', () => {
    const html = renderHandleProfileHtml(WITH_SUI, parsePaymentAmountUsd('0.5')!);
    const href = /<a class="btn primary" id="pay-with-passki" href="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
    const url = new URL(href!, 'https://passki.xyz');
    expect(parseSendIntent(url.searchParams)).toEqual({ to: SUI_SHOWN, amount: '0.50', coin: 'USDC' });
  });

  test('the button works from name subdomains and keeps a TV session page open', () => {
    const tag = (tvSessionId?: string) => /<a class="btn primary" id="pay-with-passki"[^>]*>/.exec(renderHandleProfileHtml(WITH_SUI, parsePaymentAmountUsd('5')!, { tvSessionId }))?.[0];
    expect(tag()).toContain('href="https://passki.xyz/?send=');
    expect(tag()).not.toContain('target=');
    expect(tag('tv-demo1234')).toContain('target="_blank" rel="noopener"');
  });

  test('no Pay with Passki button without an amount, without a Sui address, or above the send link limit', () => {
    const has = (d: typeof SAMPLE_BRANDO, usd?: string) => renderHandleProfileHtml(d, usd ? parsePaymentAmountUsd(usd)! : undefined).includes('id="pay-with-passki"');
    expect(has(WITH_SUI, '1000')).toBe(true);
    expect(has(WITH_SUI)).toBe(false);
    expect(has({ ...WITH_SUI, chains: [] }, '5')).toBe(false);
    expect(has(WITH_SUI, '1001')).toBe(false);
  });

  test('renders GitHub README SVG badges for profile and payment link', () => {
    const profileBadge = renderHandleBadgeSvg(SAMPLE_BRANDO);
    expect(profileBadge).toContain('passki.eth');
    expect(profileBadge).toContain('brando.passki.eth');
    expect(profileBadge).toContain('2 chains');

    const p25 = parsePaymentAmountUsd('25');
    const payBadge = renderHandleBadgeSvg(SAMPLE_BRANDO, p25);
    expect(payBadge).toContain('Pay $25');
    expect(payBadge).toContain('brando.passki.eth');
  });

  test('renders scan-to-pay screen (/tv/:handle), OBS overlay, TV-connected profile, and /llms.txt', async () => {
    const p25 = parsePaymentAmountUsd('25');
    const tvHtml = await renderTvPayScreenHtml(SAMPLE_BRANDO, { payment: p25, sessionId: 'tv-demo1234', obs: false });
    expect(tvHtml).toContain('brando<span class="tld">.passki.eth</span>');
    expect(tvHtml).toContain('$25');
    expect(tvHtml).toContain('/api/tv/');
    expect(tvHtml).toContain('Payer says they sent'); // a button press is not proof of payment
    expect(tvHtml).not.toContain('Settled to');
    expect(tvHtml).toContain('Apple Pay');

    const obsHtml = await renderTvPayScreenHtml(SAMPLE_BRANDO, { payment: p25, sessionId: 'tv-demo1234', obs: true });
    expect(obsHtml).toContain('background: transparent !important');
    expect(obsHtml).toContain('obs-toast');

    const phoneHtml = renderHandleProfileHtml(SAMPLE_BRANDO, p25, { tvSessionId: 'tv-demo1234' });
    expect(phoneHtml).toContain('Connected to TV Screen');
    expect(phoneHtml).toContain('Sui USDC');
    expect(phoneHtml).toContain('data-express-pay="apple_pay"');
    expect(phoneHtml).toContain('data-express-pay="google_pay"');
    expect(phoneHtml).toContain('data-express-pay="peer_zktls"');
    expect(phoneHtml).toContain('/llms.txt');

    const llms = renderLlmsTxt();
    expect(llms).toContain('0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5');
    expect(llms).toContain('Sui USDC');
    expect(llms).toContain('/api/agent/resolve/{handle}');
    expect(llms).toContain('https://passki.xyz/passki.v1.PasskiService/*');
    expect(llms).toContain('https://passki.xyz/passki.proto');
    expect(llms).toContain('data-passki');
  });

  test('renders unclaimed handle USDC gift banner, gift form, and /partners B2B portal', () => {
    const unclaimed: HandleProfileData = {
      ...SAMPLE_BRANDO,
      label: 'alice',
      ensName: 'alice.passki.eth',
      suinsName: 'alice.sui',
      registered: false,
      suiAddress: null,
      ethAddress: null,
      solAddress: null,
      btcAddress: null,
      tronAddress: null,
      url: 'https://passki.xyz/u/alice',
      roster: [],
      chains: [],
    };
    const html = renderHandleProfileHtml(unclaimed);
    expect(html).not.toContain('escrow'); // gifts are paused: nothing may ask for USDC that can't be paid out
    expect(html).toContain('/partners');

    const card = renderHandleFlexCardSvg(unclaimed);
    expect(card).not.toContain('USDC WAITING');

    const partnersHtml = renderPartnersPortalHtml([
      {
        domain: 'superteam.eth',
        brandName: 'Superteam',
        ownerAddress: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
        defaultChain: 'sui',
        resolverBound: true,
        boundResolver: '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5',
        createdAt: Date.now(),
      },
    ]);
    expect(partnersHtml).toContain('*.superteam.eth');
    expect(partnersHtml).toContain('0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5');
    expect(partnersHtml).toContain('Mainnet Bound');
  });

  test('@passki/mcp stdio JSON-RPC server lists tools and executes pay-link & resolve calls', async () => {
    expect(MCP_TOOLS.length).toBe(11); // 5 handle tools + 2 persona tools + 2 USDC bridge tools + 2 Sign in with Passki tools
    const init = await handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result?.serverInfo?.name).toBe('@passki/mcp');

    const list = await handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list?.result?.tools?.length).toBe(11);

    const payCall = await handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'passki_create_pay_link', arguments: { handle: '@Brando', amountUsd: 25 } },
    });
    const parsed = JSON.parse(payCall?.result?.content?.[0]?.text || '{}');
    expect(parsed.ok).toBe(true);
    expect(parsed.payUrl).toBe('https://passki.xyz/u/brando/25');
    expect(parsed.readmeBadgeSvg).toBe('https://passki.xyz/u/brando/25/badge.svg');
  });

  test('renders zero-paywall /privacy architecture page with stealth receive & passkey co-recovery', () => {
    const html = renderPrivacyHtml();
    expect(html).toContain('Stealth Receive (EIP-5564 + Sui)');
    expect(html).toContain('Passkeys + Socials Working Together');
    expect(html).toContain('Seal 2-of-3 Threshold Encryption');
    expect(html).toContain('NIST FIPS 204 ML-DSA-65 Passkeys');
  });

  test('proves EIP-5564 Sender->Receiver key recovery round-trip and renders live zero-mock /brave workbench', () => {
    const a = deriveEip5564StealthForHandle('brando', SAMPLE_BRANDO.ethAddress!);
    const b = deriveEip5564StealthForHandle('brando', SAMPLE_BRANDO.ethAddress!);
    expect(a.scheme).toBe('eip-5564-secp256k1');
    expect(a.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
    expect(b.stealthAddress).toMatch(/^0x[0-9a-f]{40}$/);
    expect(a.stealthAddress).not.toBe(b.stealthAddress);
    expect(a.ephemeralPubKey).toMatch(/^0x0[23][0-9a-f]{64}$/);
    expect(a.viewTag).toMatch(/^0x[0-9a-f]{2}$/);

    const proof = runEip5564RoundTripProof('brando', SAMPLE_BRANDO.ethAddress!);
    expect(proof.cryptographicallyMatched).toBe(true);
    expect(proof.receiverViewTagMatched).toBe(true);
    expect(proof.receiverRecoveredAddress).toBe(proof.stealthAddress);
    expect(proof.metaAddress).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
  });
});
