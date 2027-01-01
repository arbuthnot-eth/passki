/**
 * Paid inbox HTTP helpers: public bond view, postage page, owner login.
 * Held bodies never leave the inbox store through these views.
 */
import { escapeHtml } from './handle-profile.js';
import { formatUsdc, type StoredEmailRecord } from './agents/email-paywall.js';
import { verifyPasskiLogin, type NameAddressResolver } from './passki-login.js';
import { bazaarForHttp } from './x402-bazaar.js';
import { buildPasskiSuiPayChallenge, suiPayX402Accept } from './suipay-verify.js';
import type { SuiPayOffer } from '../suipay.js';

export { postageReceiptHash, type PostageReceipt, type SignedPostageReceipt } from './postage-receipt.js';

export const BOND_ID_RE = /^bond_[0-9a-f]{24}$/;

export interface PublicBondView {
  bondId: string;
  handle: string;
  sender: string;
  subject: string;
  amountUsdc: string;
  amountUsd: string;
  status: string;
  payTo: string;
  payUrl: string;
  challenge: StoredEmailRecord['challenge'];
}

export function publicBondView(record: StoredEmailRecord, baseUrl = 'https://passki.xyz'): PublicBondView | null {
  if (!record.bondAmountUsdc || !record.challenge) return null;
  const payTo = record.challenge.accepts[0]?.payTo ?? '';
  return {
    bondId: record.id,
    handle: record.handle,
    sender: record.senderEmail,
    subject: record.subject,
    amountUsdc: record.bondAmountUsdc,
    amountUsd: formatUsdc(record.bondAmountUsdc),
    status: record.status,
    payTo,
    payUrl: `${baseUrl.replace(/\/+$/, '')}/pay/email/${record.id}`,
    challenge: record.challenge,
  };
}

export async function verifyInboxOwnerLogin(
  login: { message?: unknown; signature?: unknown },
  handle: string,
  resolveName: NameAddressResolver,
): Promise<{ ok: true; address: string; name: string } | { ok: false; error: string }> {
  const result = await verifyPasskiLogin(
    { message: login.message, signature: login.signature, domain: 'passki.xyz' },
    resolveName,
  );
  if (!result.ok) return result;
  const label = result.name.replace(/\.passki\.eth$/, '');
  if (label !== handle.trim().toLowerCase()) return { ok: false, error: 'This login is not the owner of that inbox' };
  return { ok: true, address: result.address, name: result.name };
}

export function bondChallengeHeaders(view: PublicBondView, suipayOffer?: SuiPayOffer | null): Record<string, string> {
  const challenge = {
    ...view.challenge,
    ...(suipayOffer && Array.isArray(view.challenge?.accepts)
      ? { accepts: [...(view.challenge?.accepts ?? []), suiPayX402Accept(suipayOffer)] }
      : {}),
    extensions: {
      bazaar: bazaarForHttp({ method: 'GET', outputExample: { ok: true, bondId: view.bondId, status: 'delivered' } }),
    },
  };
  const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(challenge))));
  return {
    'PAYMENT-REQUIRED': encoded,
    'X-Passki-X402': encoded,
    'cache-control': 'no-store',
  };
}

export async function suiPayChallengeForBond(view: PublicBondView): Promise<{ wwwAuthenticate: string; offer: SuiPayOffer }> {
  return buildPasskiSuiPayChallenge({
    resource: view.payUrl,
    description: `Inbox postage for ${view.handle}@passki.xyz`,
    amount: view.amountUsdc,
    payTo: view.payTo,
    challengeId: view.bondId,
  });
}

export function renderPostagePayPageHtml(view: PublicBondView): string {
  const sender = escapeHtml(view.sender);
  const subject = escapeHtml(view.subject);
  const handle = escapeHtml(view.handle);
  const price = escapeHtml('$' + view.amountUsd);
  const bondId = escapeHtml(view.bondId);
  const payTo = escapeHtml(view.payTo);
  const sendHref = escapeHtml(`/?send=${encodeURIComponent(view.handle + '.passki.eth')}&amount=${encodeURIComponent(view.amountUsd)}&coin=USDC`);
  const challengeJson = escapeHtml(JSON.stringify(view.challenge));
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Pay postage to ${handle}@passki.xyz</title>
  <meta name="robots" content="noindex">
  <link rel="icon" href="/assets/diamond-192.png" type="image/png">
  <style>
    :root{color-scheme:dark}*{box-sizing:border-box}
    body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;
      background:radial-gradient(60% 50% at 85% -5%,rgba(242,155,212,.18),transparent 70%),#0d0b0e}
    main{max-width:560px;margin:0 auto;padding:48px 20px}
    .card{padding:24px;border-radius:18px;background:#1a161b;border:1px solid rgba(210,211,214,.28)}
    h1{margin:0 0 8px;font-size:1.45rem} p{color:#d2d3d6}
    .meta{font:13px ui-monospace,monospace;color:#a2a4aa;overflow-wrap:anywhere}
    .price{font-size:2rem;color:#f29bd4;margin:12px 0}
    button,a.btn{display:block;width:100%;min-height:46px;margin-top:10px;border:0;border-radius:12px;
      font:inherit;font-weight:600;cursor:pointer;text-align:center;line-height:46px;text-decoration:none}
    a.btn,button.pay{background:#f29bd4;color:#131013}
    button.alt{background:transparent;color:#e6e6e8;border:1px solid rgba(242,155,212,.35)}
    input{width:100%;margin-top:8px;padding:10px;border-radius:10px;border:1px solid rgba(162,164,170,.3);background:#120f13;color:#fff}
    #msg{min-height:1.4em} #msg.err{color:#fca5a5}
  </style>
</head>
<body><main><div class="card">
  <p class="meta">Held for ${handle}@passki.xyz</p>
  <h1>${subject}</h1>
  <p>From <strong>${sender}</strong></p>
  <div class="price">${price} USDC postage</div>
  <p>Paying releases this message to the owner's inbox. If they reply, the postage is credited back to you.</p>
  <a class="btn" id="pay-passki" href="${sendHref}">Pay with Passki</a>
  <button class="alt" id="pay-x402" type="button">Pay with x402</button>
  <button class="alt" id="pay-suipay" type="button">Pay with SuiPay USDC</button>
  <p class="meta">Pay to ${payTo}</p>
  <label class="meta">Sui transaction digest<input id="digest" autocomplete="off" spellcheck="false"></label>
  <label class="meta">Paying Sui address<input id="payer" autocomplete="off" spellcheck="false"></label>
  <label class="meta">Signature of the bond message<input id="sig" autocomplete="off" spellcheck="false"></label>
  <label class="meta">SuiPay Authorization<input id="suipay" autocomplete="off" spellcheck="false" placeholder="Payment …"></label>
  <button class="pay" id="release" type="button">Release with this payment</button>
  <p id="msg" role="status"></p>
  <pre class="meta" id="challenge" hidden>${challengeJson}</pre>
</div></main>
<script>
(() => {
  const BOND = ${JSON.stringify(view.bondId)};
  const HANDLE = ${JSON.stringify(view.handle)};
  const say = (t, err) => { const m = document.getElementById('msg'); m.textContent = t; m.className = err ? 'err' : ''; };
  document.getElementById('pay-x402').onclick = () => {
    document.getElementById('challenge').hidden = false;
    say('Send the USDC on Sui to the address above, then paste the digest, payer and bond signature.');
  };
  document.getElementById('pay-suipay').onclick = async () => {
    const r = await fetch('/api/email/bond/' + BOND + '?rail=suipay');
    const offer = r.headers.get('www-authenticate') || '';
    document.getElementById('challenge').hidden = false;
    document.getElementById('challenge').textContent = offer || 'SuiPay offer unavailable';
    say('Pay the SuiPay USDC offer, then paste the Authorization: Payment value.');
  };
  document.getElementById('release').onclick = async () => {
    const digest = document.getElementById('digest').value.trim();
    const payer = document.getElementById('payer').value.trim();
    const signature = document.getElementById('sig').value.trim();
    const suipay = document.getElementById('suipay').value.trim();
    const headers = { 'content-type': 'application/json' };
    let paymentId = digest;
    let payPayer = payer;
    if (suipay) {
      headers.Authorization = suipay.toLowerCase().startsWith('payment ') ? suipay : 'Payment ' + suipay;
      try {
        const token = headers.Authorization.slice(headers.Authorization.indexOf(' ') + 1).trim().replace(/-/g, '+').replace(/_/g, '/');
        const parsed = JSON.parse(atob(token));
        if (parsed && parsed.payload && parsed.payload.digest) paymentId = parsed.payload.digest;
        if (parsed && parsed.payload && parsed.payload.payer) payPayer = parsed.payload.payer;
      } catch (e) {}
    }
    const res = await fetch('/api/email/bond/release', {
      method: 'POST', headers,
      body: JSON.stringify({ handle: HANDLE, bondId: BOND, autoAllowlist: false, proof: {
        paymentId, txDigest: paymentId, network: 'sui:mainnet', amountUsdc: ${JSON.stringify(view.amountUsdc)}, payer: payPayer, signature, bondId: BOND
      }}),
    });
    const j = await res.json().catch(() => ({}));
    if (j.ok) say('Postage paid. The message is in the inbox.');
    else say(j.reason || j.error || 'Payment was not accepted', true);
  };
})();
</script>
</body></html>`;
}

export function renderInboxLandingHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Paid inbox · Passki</title>
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;background:#0d0b0e}
main{max-width:640px;margin:0 auto;padding:36px 18px} a{color:#f29bd4}
input,button{font:inherit} input{width:100%;padding:10px;border-radius:10px;border:1px solid rgba(162,164,170,.3);background:#120f13;color:#fff;margin:8px 0}
button{min-height:42px;padding:0 14px;border:0;border-radius:10px;background:#c4278a;color:#fff;font-weight:700;cursor:pointer}
</style></head><body><main>
<p><a href="/">passki.xyz</a> · <a href="/me">Dashboard</a> · <a href="/llms.txt">llms.txt</a></p>
<h1>Which inbox?</h1>
<p>Each Passki name has a paid inbox at <code>name@passki.xyz</code>. Strangers pay postage; the owner sets the price.</p>
<form id="go"><label>Name<input id="name" placeholder="brando" autocomplete="username"></label>
<button type="submit">Open inbox</button></form>
<p>Example: <a href="/inbox/brando">brando@passki.xyz</a></p>
</main>
<script>
document.getElementById('go').onsubmit = function (ev) {
  ev.preventDefault();
  var v = (document.getElementById('name').value || '').trim().toLowerCase().replace(/^@/, '').replace(/\\.passki\\.eth$/, '');
  if (v) location.href = '/inbox/' + encodeURIComponent(v);
};
</script>
</body></html>`;
}

export function renderUnknownPostageHtml(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Unknown postage link · Passki</title>
<link rel="icon" href="/assets/diamond-192.png" type="image/png">
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;background:#0d0b0e}
main{max-width:560px;margin:0 auto;padding:48px 18px} a{color:#f29bd4}
</style></head><body><main>
<h1>Unknown postage link</h1>
<p>This postage link is missing or already used. Ask the sender for a fresh Passki inbox payment link, or open a name page to see that person's inbox.</p>
<p><a href="/">passki.xyz</a> · <a href="/inbox">Find an inbox</a></p>
</main></body></html>`;
}

export function renderOwnerInboxHtml(rawHandle?: string | null): string {
  const handle = (rawHandle || '').trim().replace(/^@+/, '').replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!handle) return renderInboxLandingHtml();
  const safeEmail = escapeHtml(`${handle}@passki.xyz`);
  const safeHandle = escapeHtml(handle);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Inbox — ${safeEmail}</title>
  <meta name="description" content="Paid inbox for ${safeEmail}. Strangers pay USDC postage; approved senders get through free.">
  <link rel="canonical" href="https://passki.xyz/inbox/${encodeURIComponent(handle)}">
  <link rel="icon" href="/assets/diamond-192.png" type="image/png">
  <style>
    :root{color-scheme:dark}*{box-sizing:border-box}
    body{margin:0;min-height:100vh;font:16px/1.55 Inter,system-ui,sans-serif;color:#f1f5f9;
      background:radial-gradient(60% 50% at 85% -5%,rgba(242,155,212,.18),transparent 70%),#0d0b0e}
    main{max-width:720px;margin:0 auto;padding:48px 20px}
    h1{margin:.2em 0;overflow-wrap:anywhere} p,li{color:#d2d3d6} a{color:#f29bd4}
    .card{padding:20px;border-radius:16px;background:#1a161b;border:1px solid rgba(210,211,214,.28);margin:14px 0}
    label{display:block;margin:12px 0 0}
    input,textarea{width:100%;margin:6px 0;padding:10px;border-radius:10px;border:1px solid rgba(162,164,170,.3);background:#120f13;color:#fff}
    input[type=checkbox]{width:auto;margin:0 8px 0 0;vertical-align:middle}
    button{min-height:42px;padding:0 14px;border:0;border-radius:10px;background:#f29bd4;color:#131013;font-weight:600;cursor:pointer;margin-top:12px}
    .note{color:#a2a4aa;font-size:.9rem}
  </style>
</head>
<body><main>
  <p><a href="/u/${safeHandle}">${safeHandle}.passki.eth</a> · <a href="/me">Dashboard</a> · <a href="/">passki.xyz</a></p>
  <h1>${safeEmail}</h1>
  <p>Strangers pay a small USDC postage to land here. If you reply, that postage is credited back to the sender. Approved senders and contacts get through free.</p>
  <p class="note">Settings and the payment page work now. Email Routing stays off until inbound mail is ready for passki.xyz.</p>
  <div class="card">
    <h2>Owner settings</h2>
    <p class="note">Sign in with Passki as ${safeHandle}.passki.eth. Only the name owner can change postage, the free allowlist, and auto-approve.</p>
    <button type="button" id="signin">Sign in with Passki</button>
    <label>Postage (USDC)<input id="postage" inputmode="decimal" placeholder="0.05"></label>
    <label><input type="checkbox" id="auto"> Auto-approve contacts I have replied to</label>
    <label>Allow address, domain, or *.passki.eth name<input id="allow" placeholder="bob@example.com"></label>
    <button type="button" id="save">Save settings</button>
    <p id="allowlist" class="note"></p>
    <p id="msg" role="status"></p>
  </div>
  <div class="card">
    <h2>Messages</h2>
    <div id="list" class="note">Sign in to load this inbox.</div>
  </div>
  <p><a href="/">&larr; passki.xyz</a> · <a href="/llms.txt">llms.txt</a></p>
</main>
<script src="/login.js"></script>
<script>
(() => {
  const HANDLE = ${JSON.stringify(handle)};
  let login = null;
  const say = (t) => { document.getElementById('msg').textContent = t; };
  document.getElementById('signin').onclick = async () => {
    try {
      login = await Passki.signIn({ nonce: crypto.randomUUID().replace(/-/g, '').slice(0, 16) });
      say('Signed in as ' + (login.name || HANDLE));
      await load();
    } catch (e) { say(e && (e.message === 'closed' || e.message === 'cancelled') ? 'Sign-in cancelled.' : (e.message || 'Sign-in failed')); }
  };
  async function api(path, body) {
    const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify({ ...body, login }) : undefined });
    return r.json();
  }
  async function load() {
    if (!login) return;
    const s = await api('/api/email/inbox/' + HANDLE + '/settings', { login });
    if (s.settings) {
      document.getElementById('postage').value = (Number(s.settings.postageUsdc) / 1e6).toString();
      document.getElementById('auto').checked = !!s.settings.autoApproveReplied;
    }
    document.getElementById('allowlist').textContent = (s.entries || []).map((e) => e.senderEmail).join(', ') || 'No free senders yet.';
    const m = await api('/api/email/inbox/' + HANDLE + '/owner-messages', { login });
    const list = document.getElementById('list');
    list.textContent = '';
    (m.messages || []).forEach((row) => {
      const p = document.createElement('p');
      p.textContent = row.status + ' · ' + row.senderEmail + ' · ' + row.subject;
      if (row.status === 'delivered' || row.status === 'refunded') {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = 'Reply';
        b.onclick = async () => {
          const text = prompt('Reply (postage is credited back to the sender)');
          if (!text) return;
          const out = await api('/api/email/inbox/' + HANDLE + '/reply', { login, bondId: row.id, text });
          say(out.ok ? (out.credited ? 'Replied and credited the postage.' : 'Reply recorded.') : (out.error || 'Could not reply'));
        };
        p.appendChild(document.createTextNode(' ')); p.appendChild(b);
      }
      list.appendChild(p);
    });
    if (!(m.messages || []).length) list.textContent = 'No messages yet.';
  }
  document.getElementById('save').onclick = async () => {
    if (!login) return say('Sign in first');
    const postage = document.getElementById('postage').value.trim() || '0.05';
    const micros = Math.round(Number(postage) * 1e6);
    const allow = document.getElementById('allow').value.trim();
    const out = await api('/api/email/inbox/' + HANDLE + '/settings', {
      login, postageUsdc: String(micros), autoApproveReplied: document.getElementById('auto').checked, allow,
    });
    say(out.ok ? 'Settings saved.' : (out.error || 'Could not save'));
  };
})();
</script>
</body></html>`;
}
