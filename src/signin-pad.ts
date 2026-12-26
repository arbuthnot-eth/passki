/**
 * Passkey-first sign-in pad (spec: docs/superpowers/specs/2026-12-12-passkey-first-signin-design.md).
 *
 * Passkey (one tap) → a dropdown with all six free WaaP logins (Google, X and
 * GitHub lead) → existing wallets → import (advanced).
 * Pure HTML builder; click handling stays in ui.ts via the data-new-passki-* attributes.
 */

export type SigninPadView = 'main' | 'wallet';

export interface SigninPadIcons {
  passkey: string; google: string; x: string; discord: string; github: string;
  email: string; phone: string; slush: string; backpack: string; suiet: string;
}

export interface SigninPadOptions {
  waapWalletName: string;
  view?: SigninPadView;
  extWallets: { name: string; icon?: string }[];
  isMobile: boolean;
  walletHeading: string;
  icons: SigninPadIcons;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const CHEV = '<span class="ski-sp-chev" aria-hidden="true">›</span>';

export function buildSigninPadHtml(o: SigninPadOptions): string {
  const w = `data-waap-wallet="${esc(o.waapWalletName)}"`;
  const view = o.view ?? 'main';

  if (view === 'main') {
    const logins = [
      ['google', 'Google', o.icons.google],
      ['twitter', 'X', o.icons.x],
      ['github', 'GitHub', o.icons.github],
      ['discord', 'Discord', o.icons.discord],
      ['email', 'Email', o.icons.email],
      ['phone', 'Phone', o.icons.phone],
    ];
    return `<div class="ski-new-passki-pad ski-sp" ${w}>
  <button type="button" class="ski-sp-primary" data-new-passki-brave="true" ${w}>
    <span class="ski-sp-ico">${o.icons.passkey}</span><span>Continue with passkey</span>
  </button>
  <details class="ski-sp-drop">
    <summary>
      <span class="ski-sp-drop-t">Social, email or phone</span>${CHEV}
      <span class="ski-sp-drop-icons" aria-hidden="true">${logins.map(([, , icon]) => `<span class="ski-sp-ico">${icon}</span>`).join('')}</span>
      <span class="ski-sp-drop-s">${logins.length} ways to sign in, all free</span>
    </summary>
    <div class="ski-sp-socials" role="group" aria-label="Social, email or phone">
      ${logins.map(([method, label, icon]) => `<button type="button" class="ski-sp-social" data-new-passki-waap="${method}" ${w}><span class="ski-sp-ico">${icon}</span><span>${label}</span></button>`).join('')}
    </div>
  </details>
  <button type="button" class="ski-sp-wallet" data-new-passki-cat="wallet" ${w}>
    <span>I already have a wallet</span>${CHEV}
  </button>
  <button type="button" class="ski-sp-import" data-new-passki-import="true" ${w}>Import a key (advanced)</button>
</div>`;
  }

  const item = (attrs: string, label: string, icon: string) =>
    `<button type="button" class="ski-sp-item" ${attrs} ${w} aria-label="${esc(label)}"><span class="ski-sp-ico">${icon}</span><span>${esc(label)}</span></button>`;

  let items: string[];
  if (o.extWallets.length > 0) {
    items = o.extWallets.slice(0, 6).map((ew) => {
      const ico = ew.icon
        ? `<img src="${esc(ew.icon)}" alt="" class="ski-np-ext-img">`
        : `<span class="ski-np-ext-fallback">${esc(ew.name.slice(0, 2).toUpperCase())}</span>`;
      return item(`data-new-passki-ext="${esc(ew.name)}"`, ew.name.replace(/\s+Wallet$/i, ''), ico);
    });
  } else {
    const m = o.isMobile ? '1' : '0';
    items = [
      item(`data-new-passki-open-url="https://my.slush.app/" data-open-mobile="${m}"`, 'Slush', o.icons.slush),
      item(`data-new-passki-open-url="https://backpack.app/" data-open-mobile="${m}"`, 'Backpack', o.icons.backpack),
      item(`data-new-passki-open-url="https://suiet.app/" data-open-mobile="${m}"`, 'Suiet', o.icons.suiet),
    ];
  }

  return `<div class="ski-new-passki-pad ski-sp ski-sp--sub" ${w}>
  <div class="ski-sp-subhead">
    <button type="button" class="ski-sp-back" data-new-passki-back="true" ${w} aria-label="Back">&larr;</button>
    <span>${esc(o.walletHeading)}</span>
  </div>
  <div class="ski-sp-list" role="group" aria-label="${esc(o.walletHeading)}">${items.join('')}</div>
</div>`;
}
