/**
 * "Sign in with Passki" consent screen (passki.xyz/?passki_login=1&origin=…&nonce=…[&return_to=…]).
 * Opened by /login.js either in a popup (opener.postMessage) or as a same-tab redirect
 * (return_to on the same origin, storing the signed result in sessionStorage).
 * The signed message names the requesting origin and bound nonce, so a login made for one
 * site or action cannot be replayed for another.
 */
import { getState, subscribe, signPersonalMessage, getSuiWallets, onWalletsChanged, connect } from '../wallet.js';
import { getAppState, openModal } from '../ui.js';
import { buildPasskiLoginMessage } from '../passki-login-message.js';
import { LOGIN_RESULT_KEY, parseLoginPopupParams } from './passki-login-params.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

function currentName(): string {
  const app = getAppState() as { suinsName?: string; passkiEthName?: string };
  const bare = (app.passkiEthName || '').replace(/\.passki\.eth$/i, '') || (app.suinsName || '').replace(/\.sui$/i, '');
  return bare ? `${bare.toLowerCase()}.passki.eth` : '';
}

function findWaapWallet() {
  return getSuiWallets().find((w) => /waap/i.test(w.name)) ?? null;
}

function waitForWaapWallet(timeoutMs = 8000): Promise<ReturnType<typeof findWaapWallet>> {
  const existing = findWaapWallet();
  if (existing) return Promise.resolve(existing);
  void import('../waap.js').then((m) => m.registerWaaP()).catch(() => {});
  return new Promise((resolve) => {
    let settled = false;
    const finish = (w: ReturnType<typeof findWaapWallet>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsub();
      resolve(w);
    };
    const unsub = onWalletsChanged(() => {
      const w = findWaapWallet();
      if (w) finish(w);
    });
    const timer = setTimeout(() => finish(findWaapWallet()), timeoutMs);
  });
}

export function startLoginPopup(): void {
  const { origin, nonce, returnTo, valid } = parseLoginPopupParams(location.search, location.origin);
  const opener = window.opener as Window | null;
  const redirectMode = Boolean(!opener && returnTo);

  const root = document.createElement('div');
  root.className = 'pk-login';
  document.body.appendChild(root);
  const started = Date.now();
  let busy = false;
  let done = false;
  let pickingWallet = false;

  const post = (data: Record<string, unknown>) => {
    if (redirectMode && returnTo) {
      try { sessionStorage.setItem(LOGIN_RESULT_KEY, JSON.stringify({ ...data, nonce })); } catch {}
      location.replace(returnTo);
      return;
    }
    try { if (opener && origin) opener.postMessage({ type: 'passki:login', ...data }, origin); } catch {}
  };
  if (!redirectMode) {
    window.addEventListener('beforeunload', () => { if (!done) post({ error: 'closed' }); });
  }

  const card = (inner: string) => { root.innerHTML = `<div class="pk-login-card"><div class="pk-login-brand">passki</div>${inner}</div>`; };
  const showErr = (msg: string) => {
    root.querySelector('.pk-login-card')?.insertAdjacentHTML('beforeend', `<p class="pk-login-err">${esc(msg.slice(0, 140))}</p>`);
  };

  async function connectWaaP() {
    busy = true;
    card(`<p class="pk-login-sub">Opening WaaP sign-in…</p>`);
    try {
      const waap = await waitForWaapWallet();
      if (!waap) {
        busy = false;
        render();
        showErr('WaaP sign-in is still loading. Try again or choose Other wallets.');
        return;
      }
      await connect(waap, { skipSilent: true });
      busy = false;
      lastKey = '';
      refresh();
    } catch (err) {
      busy = false;
      render();
      const m = err instanceof Error ? err.message : String(err);
      if (!/cancel|reject|denied|closed/i.test(m)) showErr(m);
    }
  }

  function openOtherWallets() {
    pickingWallet = true;
    root.style.display = 'none';
    openModal(true);
  }

  function render() {
    if (done || busy || pickingWallet) return;
    if (!valid || !origin) { card(`<p class="pk-login-err">This sign-in link is invalid.</p>`); return; }
    if (!opener && !redirectMode) { card(`<p class="pk-login-err">Open this from a site's <b>Sign in with Passki</b> button.</p>`); return; }
    const host = new URL(origin).host;
    const ws = getState();
    if (!ws.address) {
      card(`<h1>Sign in to <span class="pk-login-host">${esc(host)}</span></h1>
        <p class="pk-login-sub">Connect your Passki (WaaP with X, Google, email, or another wallet) to continue.</p>
        <button class="pk-login-go" id="pk-login-connect" type="button">Connect</button>
        <button class="pk-login-cancel" id="pk-login-other" type="button">Other wallets</button>
        <button class="pk-login-cancel" id="pk-login-cancel" type="button">Cancel</button>`);
      document.getElementById('pk-login-connect')?.addEventListener('click', () => void connectWaaP());
      document.getElementById('pk-login-other')?.addEventListener('click', openOtherWallets);
    } else {
      const name = currentName();
      if (!name) {
        card(Date.now() - started < 8000
          ? `<p class="pk-login-sub">Loading your name…</p>`
          : `<p class="pk-login-err">This wallet has no Passki name yet.</p><a class="pk-login-go" href="/" target="_blank" rel="noopener">Claim one free</a>
             <button class="pk-login-cancel" id="pk-login-cancel" type="button">Cancel</button>`);
      } else {
        card(`<h1>Sign in to <span class="pk-login-host">${esc(host)}</span></h1>
          <div class="pk-login-who"><b>${esc(name)}</b><span>${esc(short(ws.address))}</span></div>
          <p class="pk-login-sub">${esc(host)} will see your name and address. Nothing is spent and nothing moves.</p>
          <button class="pk-login-go" id="pk-login-sign" type="button">Sign in</button>
          <button class="pk-login-cancel" id="pk-login-cancel" type="button">Cancel</button>`);
        document.getElementById('pk-login-sign')?.addEventListener('click', () => void sign(host, name, ws.address!));
      }
    }
    document.getElementById('pk-login-cancel')?.addEventListener('click', () => {
      done = true;
      post({ error: 'cancelled' });
      if (!redirectMode) window.close();
    });
  }

  async function sign(host: string, name: string, address: string) {
    busy = true;
    card(`<p class="pk-login-sub">Approve in your wallet…</p>`);
    try {
      const now = new Date();
      const message = buildPasskiLoginMessage({
        domain: host, name, address, uri: origin!, nonce,
        issuedAt: now.toISOString(), expirationTime: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
      });
      const { signature } = await signPersonalMessage(new TextEncoder().encode(message));
      done = true;
      post({ message, signature, name, address: address.toLowerCase() });
      if (!redirectMode) {
        card(`<h1>✓ Signed in</h1><p class="pk-login-sub">You can close this window.</p>`);
        setTimeout(() => window.close(), 600);
      }
    } catch (err) {
      busy = false;
      render();
      const m = err instanceof Error ? err.message : String(err);
      if (!/cancel|reject|denied|NotAllowed/i.test(m)) showErr(m);
    }
  }

  // Redraw when what the card depends on changes: address, name, or the 8s "no name" timeout.
  let lastKey = '';
  const key = () => `${getState().address || ''}|${currentName()}|${Date.now() - started >= 8000}`;
  const refresh = () => {
    if (done || busy) return;
    if (pickingWallet) {
      const modalOpen = Boolean(document.querySelector('.ski-modal-active'));
      if (getState().address || !modalOpen) {
        pickingWallet = false;
        root.style.display = '';
        lastKey = '';
      } else {
        return;
      }
    }
    const k = key();
    if (k !== lastKey) { lastKey = k; render(); }
  };
  subscribe(refresh);
  const tick = setInterval(() => { if (done) clearInterval(tick); else refresh(); }, 500);
  refresh();
}
