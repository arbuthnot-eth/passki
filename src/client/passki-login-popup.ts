/**
 * "Sign in with Passki" consent popup (passki.xyz/?passki_login=1&origin=…&nonce=…).
 * Opened by /login.js on a relying site. The signed result is posted ONLY to the requesting
 * origin, and the message names that origin, so a login made for one site can't be replayed
 * by another.
 */
import { getState, subscribe, signPersonalMessage } from '../wallet.js';
import { getAppState } from '../ui.js';
import { buildPasskiLoginMessage } from '../passki-login-message.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

function validOrigin(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.origin !== raw) return null;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname))) return u.origin;
  } catch {}
  return null;
}

function currentName(): string {
  const app = getAppState() as { suinsName?: string; passkiEthName?: string };
  const bare = (app.passkiEthName || '').replace(/\.passki\.eth$/i, '') || (app.suinsName || '').replace(/\.sui$/i, '');
  return bare ? `${bare.toLowerCase()}.passki.eth` : '';
}

export function startLoginPopup(): void {
  const q = new URLSearchParams(location.search);
  const origin = validOrigin(q.get('origin'));
  const nonce = q.get('nonce') || '';
  const opener = window.opener as Window | null;

  const root = document.createElement('div');
  root.className = 'pk-login';
  document.body.appendChild(root);
  const started = Date.now();
  let busy = false;
  let done = false;

  const post = (data: Record<string, unknown>) => { try { if (opener && origin) opener.postMessage({ type: 'passki:login', ...data }, origin); } catch {} };
  window.addEventListener('beforeunload', () => { if (!done) post({ error: 'closed' }); });

  const card = (inner: string) => { root.innerHTML = `<div class="pk-login-card"><div class="pk-login-brand">passki</div>${inner}</div>`; };

  function render() {
    if (done || busy) return;
    if (!origin || !/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) { card(`<p class="pk-login-err">This sign-in link is invalid.</p>`); return; }
    if (!opener) { card(`<p class="pk-login-err">Open this from a site's <b>Sign in with Passki</b> button.</p>`); return; }
    const host = new URL(origin).host;
    const ws = getState();
    if (!ws.address) {
      card(`<h1>Sign in to <span class="pk-login-host">${esc(host)}</span></h1>
        <p class="pk-login-sub">Connect your Passki to continue.</p>
        <button class="pk-login-go" id="pk-login-connect" type="button">Connect</button>
        <button class="pk-login-cancel" id="pk-login-cancel" type="button">Cancel</button>`);
      document.getElementById('pk-login-connect')?.addEventListener('click', () => window.dispatchEvent(new CustomEvent('ski:request-signin')));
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
    document.getElementById('pk-login-cancel')?.addEventListener('click', () => { done = true; post({ error: 'cancelled' }); window.close(); });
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
      card(`<h1>✓ Signed in</h1><p class="pk-login-sub">You can close this window.</p>`);
      setTimeout(() => window.close(), 600);
    } catch (err) {
      busy = false;
      render();
      const m = err instanceof Error ? err.message : String(err);
      if (!/cancel|reject|denied|NotAllowed/i.test(m)) root.querySelector('.pk-login-card')?.insertAdjacentHTML('beforeend', `<p class="pk-login-err">${esc(m.slice(0, 140))}</p>`);
    }
  }

  // Redraw when what the card depends on changes: address, name, or the 8s "no name" timeout.
  let lastKey = '';
  const key = () => `${getState().address || ''}|${currentName()}|${Date.now() - started >= 8000}`;
  const refresh = () => { if (done || busy) return; const k = key(); if (k !== lastKey) { lastKey = k; render(); } };
  subscribe(refresh);
  const tick = setInterval(() => { if (done) clearInterval(tick); else refresh(); }, 500);
  refresh();
}
