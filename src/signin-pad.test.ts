import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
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

  test('social, email and phone sit in one dropdown, with Google, X and GitHub first', () => {
    const html = buildSigninPadHtml(base());
    const open = html.indexOf('<details class="ski-sp-drop"');
    const close = html.indexOf('</details>');
    const at = ['google', 'twitter', 'github', 'discord', 'email', 'phone'].map((m) => html.indexOf(`data-new-passki-waap="${m}"`));
    expect(open).toBeGreaterThan(html.indexOf('data-new-passki-brave'));
    expect(at.every((i) => i > open && i < close)).toBe(true);
    expect(at).toEqual([...at].sort((x, y) => x - y));
    for (const label of ['Google', 'X', 'GitHub', 'Discord', 'Email', 'Phone']) expect(html).toContain(`<span>${label}</span>`);
  });

  test('the closed dropdown says what is inside and that it is free', () => {
    const html = buildSigninPadHtml(base());
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    expect(summary).toContain('Social, email or phone');
    expect(summary).toContain('6 ways to sign in, all free');
    for (const icon of [icons.google, icons.x, icons.github, icons.discord, icons.email, icons.phone]) expect(summary).toContain(icon);
  });

  test('there is no separate More view', () => {
    expect(buildSigninPadHtml(base())).not.toContain('data-new-passki-cat="more"');
  });

  test('main view keeps the wallet row and import link', () => {
    const html = buildSigninPadHtml(base());
    expect(html).toContain('data-new-passki-cat="wallet"');
    expect(html).toContain('data-new-passki-import');
    expect(html).toContain('Import a key (advanced)');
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

describe('sign-in pad inside the menu', () => {
  test('the menu leaves clicks on the New Passki card alone, so the dropdown can open', () => {
    const src = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
    const start = src.indexOf("const clickedDetailHeader = ");
    const block = src.slice(start, src.indexOf("if ((e.target as HTMLElement).closest('a')) return;", start));
    expect(block.indexOf('dataset.detailCreateWaap')).toBeGreaterThan(-1);
    expect(block.indexOf('dataset.detailCreateWaap')).toBeLessThan(block.indexOf('e.preventDefault()'));
  });

  test('on phones the page steps aside only while a signed-out visitor has the menu or photo card open', () => {
    const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const hides = [...css.matchAll(/([^{}]*(?:ski-pitch-dismissed|ski-idle-active:not)[^{}]*)\{[^}]*display:\s*none/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim()));
    const parts = ['.passki-pitch', '.passki-quick-dock', '.passki-shipped'];
    const menu = 'body.ski-pitch-dismissed:not(.ski-has-wallet):has(.ski-modal-overlay.open)';
    const photoCard = 'body.ski-idle-active:not(.ski-has-wallet)';
    expect(hides.sort()).toEqual([menu, photoCard].flatMap((s) => parts.map((p) => `${s} ${p}`)).sort());
  });

  test('closing the menu with the SKI button counts as using it, so no empty gap is left', () => {
    const src = readFileSync(new URL('./ski.ts', import.meta.url), 'utf8');
    const line = src.split('\n').find((l) => l.includes("closest?.('#ski-modal,") && l.includes('ski-pitch-dismissed'));
    expect(line).toContain('#ski-btn');
  });
});

test('the passkey button is a dark pink outline with a see-through middle', () => {
  const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const rule = css.match(/\n\.ski-sp-primary \{([^}]*)\}/)?.[1] ?? '';
  expect(rule).toContain('background: transparent;');
  expect(rule).toContain('border: 2px solid var(--squid-pink-deep);');
  expect(rule).not.toContain('box-shadow');
  expect(css).toContain('--squid-pink-deep: #b0247a;');
});
