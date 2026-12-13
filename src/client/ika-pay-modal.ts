/**
 * Ika button → USDC-paid sponsored dWallet sheet.
 *
 * Recipient mode (the Ika "Create" button):
 *   1. create a voucher (exact USDC amount, 30-minute pay window)
 *   2. wallet already holds enough USDC → one "Pay" tap (fee-free USDC send)
 *      otherwise / or → QR of the 1-tap pay URL for another device or a friend
 *   3. poll until the USDC lands (pending → funded), then run the local DKG
 *      (sponsoredProvision) automatically — no further clicks.
 *
 * Payer mode (someone opened passki.xyz/?ikaPay=<voucherId> from the QR):
 *   amount + destination prefilled; one "Pay" tap from their connected wallet.
 */

import {
  createIkaVoucher,
  getIkaVoucher,
  payIkaVoucherFromWallet,
  pollIkaVoucher,
  usdcBalanceMicro,
  type IkaVoucherCurve,
  type IkaVoucherView,
} from './ika-voucher.js';

export interface IkaPaySheetDeps {
  /** Renders a QR SVG for a URL (ui.ts getQrSvg — reuses the bundled qrcode lib). */
  qrSvg: (url: string) => Promise<string>;
  /** Connected wallet address ('' when none). */
  address: () => string;
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  toast: (msg: string) => void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const dollars = (v: IkaVoucherView) => `$${Number(v.usdcAmount).toFixed(2)}`;

function openSheet(): { root: HTMLDivElement; body: HTMLDivElement; close: () => void; onClose: (fn: () => void) => void } {
  const root = document.createElement('div');
  root.className = 'ika-pay-overlay';
  root.setAttribute('role', 'dialog');
  root.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.6)';
  root.innerHTML = `<div class="ika-pay-sheet" style="background:#0b1020;color:#e5e7eb;border:1px solid #1f2a44;border-radius:16px;padding:20px;width:min(360px,92vw);font:14px Inter,system-ui,sans-serif;text-align:center;position:relative">
    <button type="button" class="ika-pay-close" aria-label="Close" style="position:absolute;top:8px;right:10px;background:none;border:0;color:#94a3b8;font-size:18px;cursor:pointer">\u2715</button>
    <div class="ika-pay-body"></div></div>`;
  document.body.appendChild(root);
  const closers: Array<() => void> = [];
  const close = () => { closers.forEach((f) => f()); root.remove(); };
  root.querySelector('.ika-pay-close')!.addEventListener('click', close);
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  return { root, body: root.querySelector('.ika-pay-body') as HTMLDivElement, close, onClose: (fn) => closers.push(fn) };
}

const btn = (id: string, label: string, primary = true) =>
  `<button type="button" id="${id}" style="width:100%;margin-top:10px;padding:11px;border-radius:10px;border:${primary ? '0' : '1px solid #334155'};background:${primary ? '#22c55e' : 'transparent'};color:${primary ? '#03130a' : '#e5e7eb'};font-weight:600;cursor:pointer">${esc(label)}</button>`;

/**
 * Recipient flow. Resolves with the voucher id once funded and `onFunded`
 * (the auto-DKG) has finished; rejects if closed before that.
 */
export async function openIkaPaySheet(
  recipient: string,
  curve: IkaVoucherCurve,
  deps: IkaPaySheetDeps,
  onFunded: (voucherId: string, status: (msg: string) => void) => Promise<void>,
  opts: { onFreePath?: () => void } = {},
): Promise<void> {
  const sheet = openSheet();
  const ctl = new AbortController();
  sheet.onClose(() => ctl.abort());
  sheet.body.innerHTML = '<p style="margin:24px 0">Preparing your dWallet\u2026</p>';

  let v: IkaVoucherView;
  try { v = await createIkaVoucher(recipient, curve); } catch (e) { sheet.close(); throw e; }

  const [qr, balance] = await Promise.all([
    deps.qrSvg(v.payUrl).catch(() => ''),
    usdcBalanceMicro(recipient, v.coinType).catch(() => 0n),
  ]);
  const canPayHere = balance >= BigInt(v.usdcAmountMicro);
  const label = curve === 'ed25519' ? 'Solana' : 'BTC + ETH';

  sheet.body.innerHTML = `
    <h3 style="margin:4px 0 6px;font-size:16px">Create your ${label} dWallet</h3>
    <p style="margin:0 0 10px;color:#94a3b8">One-time ${esc(dollars(v))} USDC. Passki covers the SUI gas and IKA fees.</p>
    ${canPayHere ? btn('ika-pay-here', `Pay ${dollars(v)} USDC from this wallet`) + '<p style="margin:12px 0 6px;color:#64748b">or scan to pay from another wallet / a friend</p>' : '<p style="margin:6px 0;color:#94a3b8">Scan to pay from any wallet \u2014 amount is prefilled</p>'}
    <div class="ika-pay-qr" style="width:200px;height:200px;margin:8px auto;background:#fff;border-radius:12px;padding:6px">${qr}</div>
    <div style="font:12px ui-monospace,monospace;color:#cbd5e1;word-break:break-all">${esc(v.usdcAmount)} USDC \u2192 ${esc(short(v.payTo))}</div>
    <p class="ika-pay-status" style="margin:12px 0 0;color:#60a5fa">Waiting for payment\u2026</p>
    ${opts.onFreePath ? btn('ika-pay-free', 'Have a SuiNS name? Create free', false) : ''}`;
  const status = (msg: string) => { const el = sheet.body.querySelector('.ika-pay-status'); if (el) el.textContent = msg; };

  sheet.body.querySelector('#ika-pay-free')?.addEventListener('click', () => { sheet.close(); opts.onFreePath?.(); });
  sheet.body.querySelector('#ika-pay-here')?.addEventListener('click', async (e) => {
    const b = e.currentTarget as HTMLButtonElement;
    b.disabled = true; b.textContent = 'Paying\u2026';
    try { await payIkaVoucherFromWallet(v, recipient, deps.signAndExecute); status('Payment sent \u2014 confirming\u2026'); }
    catch (err) { b.disabled = false; b.textContent = `Pay ${dollars(v)} USDC from this wallet`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
  });

  const funded = await pollIkaVoucher(v.voucherId, { signal: ctl.signal }).catch((e) => { throw e; });
  if (funded.status === 'expired') { status('Payment window expired \u2014 close and try again.'); return; }
  const qrEl = sheet.body.querySelector('.ika-pay-qr') as HTMLElement | null;
  if (qrEl) qrEl.style.display = 'none';
  sheet.body.querySelectorAll('#ika-pay-here,#ika-pay-free').forEach((n) => n.remove());
  status('Paid! Creating your dWallet\u2026');
  try {
    await onFunded(funded.voucherId, status);
    sheet.close();
  } catch (err) {
    status(`${err instanceof Error ? err.message : 'dWallet creation failed'} \u2014 your payment is saved; tap Create again to retry.`);
    try { localStorage.setItem(`ski:ika-voucher:${recipient}:${curve}`, funded.voucherId); } catch { /* private mode */ }
    throw err;
  }
}

/** Payer flow for passki.xyz/?ikaPay=<voucherId>. */
export async function openIkaPayerSheet(voucherId: string, deps: IkaPaySheetDeps): Promise<void> {
  const sheet = openSheet();
  sheet.body.innerHTML = '<p style="margin:24px 0">Loading payment\u2026</p>';
  let v: IkaVoucherView;
  try { v = await getIkaVoucher(voucherId); } catch (e) { sheet.body.innerHTML = `<p>${esc(e instanceof Error ? e.message : 'Voucher not found')}</p>`; return; }
  const render = () => {
    if (v.status !== 'pending') {
      sheet.body.innerHTML = `<h3 style="margin:4px 0 8px">${v.status === 'expired' ? 'This payment link expired' : 'Already paid \u2713'}</h3>
        <p style="color:#94a3b8">dWallet for ${esc(short(v.recipient))}</p>`;
      return;
    }
    const who = deps.address();
    sheet.body.innerHTML = `
      <h3 style="margin:4px 0 6px;font-size:16px">Sponsor a dWallet</h3>
      <p style="margin:0 0 4px;color:#94a3b8">for ${esc(short(v.recipient))} (${v.curve === 'ed25519' ? 'Solana' : 'BTC + ETH'})</p>
      <div style="font-size:28px;font-weight:700;margin:10px 0">${esc(dollars(v))} <span style="font-size:14px;color:#94a3b8">USDC</span></div>
      ${who ? btn('ika-payer-pay', `Pay ${dollars(v)} USDC`) : '<p style="color:#fbbf24">Connect a Sui wallet to pay in one tap.</p>'}
      <div style="margin-top:10px;font:12px ui-monospace,monospace;color:#64748b;word-break:break-all">or send exactly ${esc(v.usdcAmount)} USDC to ${esc(v.payTo)}</div>`;
    sheet.body.querySelector('#ika-payer-pay')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Paying\u2026';
      try { v = await payIkaVoucherFromWallet(v, who, deps.signAndExecute); render(); deps.toast('Paid \u2014 their dWallet is being created'); }
      catch (err) { b.disabled = false; b.textContent = `Pay ${dollars(v)} USDC`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
  };
  render();
}
