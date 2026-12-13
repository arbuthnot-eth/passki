import { describe, expect, test } from 'bun:test';
import { buildSigninPadHtml, type SigninPadIcons, type SigninPadOptions } from './signin-pad.js';

const icons: SigninPadIcons = {
  passkey: '<i>pk</i>', google: '<i>g</i>', x: '<i>x</i>', discord: '<i>d</i>', github: '<i>gh</i>',
  email: '<i>e</i>', phone: '<i>p</i>', slush: '<i>s</i>', backpack: '<i>b</i>', suiet: '<i>su</i>',
};
const base = (o: Partial<SigninPadOptions> = {}): SigninPadOptions => ({
  waapWalletName: 'WaaP', extWallets: [], isMobile: false, walletHeading: 'Wallet', icons, ...o,
});

describe('passkey-first sign-in pad', () => {
  test('main view leads with passkey', () => {
    const html = buildSigninPadHtml(base());
    expect(html).toContain('data-new-passki-brave');
    expect(html).toContain('Continue with passkey');
    expect(html.indexOf('data-new-passki-brave')).toBeLessThan(html.indexOf('data-new-passki-waap="google"'));
  });

  test('main view has one-tap Google, More, wallet row, import link', () => {
    const html = buildSigninPadHtml(base());
    expect(html).toContain('data-new-passki-waap="google"');
    expect(html).toContain('data-new-passki-cat="more"');
    expect(html).toContain('data-new-passki-cat="wallet"');
    expect(html).toContain('data-new-passki-import');
    expect(html).toContain('Import a key (advanced)');
    expect(html).not.toContain('data-new-passki-waap="twitter"');
  });

  test('more view lists the rest', () => {
    const html = buildSigninPadHtml(base({ view: 'more' }));
    for (const m of ['twitter', 'discord', 'github', 'email', 'phone']) {
      expect(html).toContain(`data-new-passki-waap="${m}"`);
    }
    expect(html).toContain('data-new-passki-back');
  });

  test('wallet view lists detected wallets', () => {
    const html = buildSigninPadHtml(base({ view: 'wallet', extWallets: [{ name: 'Slush Wallet' }] }));
    expect(html).toContain('data-new-passki-ext="Slush Wallet"');
  });

  test('wallet view falls back to store links', () => {
    const html = buildSigninPadHtml(base({ view: 'wallet' }));
    expect(html.match(/data-new-passki-open-url=/g)?.length).toBe(3);
  });

  test('escapes wallet names', () => {
    const html = buildSigninPadHtml(base({ view: 'wallet', extWallets: [{ name: '<img src=x onerror=1>' }] }));
    expect(html).not.toContain('<img src=x');
  });
});
