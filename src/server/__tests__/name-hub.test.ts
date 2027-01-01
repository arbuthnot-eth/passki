/**
 * Name hub, owner dashboard, homepage story, and discovery stay one product.
 * These checks failed before the hub pass and must stay green.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderHandleProfileHtml, renderLlmsTxt, type HandleProfileData } from '../handle-profile.js';
import { renderDevelopersPageHtml } from '../developers-page.js';
import { renderOwnerDashboardHtml } from '../owner-dashboard-page.js';
import { renderInboxLandingHtml, renderOwnerInboxHtml, renderUnknownPostageHtml } from '../paid-inbox.js';
import { renderCallableSettingsHtml } from '../callable-names-page.js';
import { renderCallSchemaHtml } from '../callable-names-page.js';
import { renderMandatesPageHtml } from '../spend-mandate-page.js';
import { renderShowsPageHtml } from '../shows-page.js';
import { CAPABILITIES } from '../capabilities.js';
import { SITEMAP_PATHS } from '../sitemap.js';
import { CALLABLE_SEEDS, publicCallableSchema } from '../callable-names.js';

const SAMPLE: HandleProfileData = {
  label: 'brando',
  ensName: 'brando.passki.eth',
  suinsName: 'brando.sui',
  registered: true,
  suiAddress: '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28',
  ethAddress: '0xc78c5f862c96da46077b2af3b810640067adc327',
  solAddress: null,
  btcAddress: null,
  tronAddress: null,
  xHandle: null,
  paidInbox: 'brando@passki.xyz',
  url: 'https://passki.xyz/u/brando',
  roster: ['brando'],
  chains: [],
};

describe('name profile is the hub', () => {
  test('shows Call my agent, Email me, and My shows, with relative links', () => {
    const html = renderHandleProfileHtml(SAMPLE, null, {
      callable: {
        description: "Ask brando's agent a short question.",
        priceUsdcMicros: 5000,
        priceMist: 10_000_000,
        handler: 'ai',
        call: 'https://passki.xyz/call/brando',
      },
      postageUsdc: '50000',
    });
    expect(html).toContain('Call my agent');
    expect(html).toContain('0.005 USDC');
    expect(html).toContain('Email me');
    expect(html).toContain('brando@passki.xyz');
    expect(html).toContain('$0.05');
    expect(html).toContain('My shows');
    expect(html).toContain('href="/call/brando"');
    expect(html).toContain('href="/inbox/brando"');
    expect(html).toContain('href="/shows"');
    expect(html).not.toContain('href="https://passki.xyz/call/brando"');
    expect(html).toContain('id="owner-hub"');
    expect(html).toContain('href="/call/brando/settings"');
    expect(html).toContain('href="/mandates"');
    expect(html).toContain('href="/me"');
    const hubAt = html.indexOf('id="name-hub"');
    const rosterAt = html.indexOf('Handle Roster');
    expect(hubAt).toBeGreaterThan(0);
    expect(rosterAt).toBeGreaterThan(hubAt);
  });

  test('owner controls stay hidden until the signed-in name matches', () => {
    const html = renderHandleProfileHtml(SAMPLE, null, { postageUsdc: '50000' });
    expect(html).toContain('id="owner-hub"');
    expect(html).toMatch(/id="owner-hub"[^>]*hidden/);
    expect(html).toContain('ski:passki-eth:');
  });
});

describe('owner dashboard', () => {
  test('/me page signs in and lists call, inbox, shows, license, and mandates', () => {
    const html = renderOwnerDashboardHtml();
    expect(html).toContain('Your Passki');
    expect(html).toContain('/api/call/');
    expect(html).toContain('/api/email/inbox/');
    expect(html).toContain('/api/mandates/owner/');
    expect(html).toContain('/api/license/');
    expect(html).toContain('/api/shows');
    expect(html).toContain('/call/');
    expect(html).toContain('/inbox/');
    expect(html).toContain('/mandates');
    expect(html).toContain('#f29bd4');
    expect(html).not.toContain('innerHTML');
  });
});

describe('homepage and developers tell the combined story', () => {
  test('homepage names identity, getting paid, and spend limits, with working feature links', () => {
    const html = readFileSync(new URL('../../../public/index.html', import.meta.url), 'utf8');
    expect(html).toMatch(/get paid/i);
    expect(html).toMatch(/spend/i);
    expect(html).toContain('href="/u/brando"');
    expect(html).toContain('href="/call/brando"');
    expect(html).toContain('href="/inbox/brando"');
    expect(html).toContain('href="/shows"');
    expect(html).toContain('href="/mandates"');
    expect(html).toContain('href="/me"');
    expect(html).toContain('href="/ai"');
    expect(html).not.toMatch(/testimonial|10,000 users|trusted by/i);
  });

  test('developers page covers call, inbox, mandates, and shows', () => {
    const html = renderDevelopersPageHtml();
    expect(html).toContain('href="/call/brando"');
    expect(html).toContain('href="/inbox/brando"');
    expect(html).toContain('href="/mandates"');
    expect(html).toContain('href="/shows"');
    expect(html).toContain('href="/me"');
    expect(html).toContain('/llms.txt');
    expect(html).not.toContain('/api/pq/name/brando');
    expect(html).toMatch(/get paid/i);
  });
});

describe('discovery stays accurate', () => {
  test('llms.txt names inbox pages, dashboard, call, shows, and mandates', () => {
    const llms = renderLlmsTxt();
    expect(llms).toContain('/inbox/{handle}');
    expect(llms).toContain('/me');
    expect(llms).toContain('/call/{name}');
    expect(llms).toContain('/shows');
    expect(llms).toContain('/mandates');
    expect(llms).toContain('/pay/email/');
  });

  test('capabilities mention the inbox page and owner dashboard', () => {
    const inbox = CAPABILITIES.find((c) => c.id === 'inbox.postage');
    expect(inbox?.summary).toContain('/inbox/');
    const dash = CAPABILITIES.find((c) => c.id === 'identity.owner-dashboard');
    expect(dash).toBeDefined();
    expect(dash?.endpoints.some((e) => e.path === '/me')).toBe(true);
  });

  test('sitemap lists mandates, inbox, and the owner dashboard', () => {
    expect(SITEMAP_PATHS).toContain('/mandates');
    expect(SITEMAP_PATHS).toContain('/inbox');
    expect(SITEMAP_PATHS).toContain('/me');
  });
});

describe('journey bugs on the new surfaces', () => {
  test('/inbox with no name asks which inbox, and does not invent you@passki.xyz', () => {
    const html = renderInboxLandingHtml();
    expect(html).toContain('Which inbox');
    expect(html).not.toContain('you@passki.xyz');
    expect(html).toContain('/inbox/');
  });

  test('owner inbox wraps long names and explains a cancelled sign-in', () => {
    const html = renderOwnerInboxHtml('brando');
    expect(html).toContain('overflow-wrap:anywhere');
    expect(html).toContain('Sign-in cancelled');
    expect(html).toContain('href="/u/brando"');
    expect(html).toContain('href="/me"');
  });

  test('unknown postage links are a real page, not plain text', () => {
    const html = renderUnknownPostageHtml();
    expect(html).toContain('Unknown postage link');
    expect(html).toContain('href="/"');
    expect(html).toContain('#f29bd4');
  });

  test('call settings show the current public price before sign-in', () => {
    const html = renderCallableSettingsHtml('brando');
    expect(html).toContain('id="public-price"');
    expect(html).toContain('/api/call/');
    expect(html).toContain('Sign-in cancelled');
    expect(html).toContain('href="/me"');
  });

  test('browser GET /call/:name can render a human schema page', () => {
    const html = renderCallSchemaHtml('brando', publicCallableSchema('brando', CALLABLE_SEEDS.brando!));
    expect(html).toContain('Call my agent');
    expect(html).toContain('0.005 USDC');
    expect(html).toContain('payeeBinding');
    expect(html).toContain('href="/u/brando"');
    expect(html).toContain('white-space:pre-wrap');
  });

  test('mandates page uses plain labels and a header', () => {
    const html = renderMandatesPageHtml();
    expect(html).toContain('Your name');
    expect(html).toContain('Agent name');
    expect(html).toContain('href="/me"');
    expect(html).toContain('1 USDC = 1000000');
    expect(html).not.toContain('placeholder="brando"');
  });

  test('shows page keeps the score column reachable on a phone', () => {
    const html = renderShowsPageHtml();
    expect(html).toContain('table-scroll');
    expect(html).toMatch(/min-width:\s*640px|overflow-x:\s*auto/);
    expect(html).toContain('swipe the table sideways');
    expect(html).toContain('Sign-in cancelled');
  });
});
