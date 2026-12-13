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
 *
 * Chain pills (Sui | Base | Solana | Ethereum) let the payer use USDC wherever
 * they hold it: Sui transfer, Solana Pay QR, or Base/Ethereum via Circle CCTP V2
 * (native burn on the source chain, 1:1 mint on Sui, your Sui wallet claims it for ≈0.005 SUI gas; Passki holds no Sui key).
 * With an injected Solana wallet (Brave Wallet / Phantom), Solana is one tap too: a CCTP V2 burn Passki prepares,
 * the wallet signs, and Passki co-signs as fee payer when gasless sponsorship is on (0 SOL needed).
 */

import {
  IKA_PAY_CHAINS,
  createIkaVoucher,
  getIkaVoucher,
  payIkaVoucherFromWallet,
  payIkaVoucherWithEvm,
  payIkaVoucherWithSolana,
  hasSolanaWallet,
  solanaGaslessActive,
  mintUsdcOnSuiFromWallet,
  pollIkaVoucher,
  usdcBalanceMicro,
  type IkaPayChain,
  type IkaVoucherCurve,
  type IkaVoucherView,
} from './ika-voucher.js';

const CHAIN_LABEL: Record<IkaPayChain, string> = { sui: 'Sui', base: 'Base', solana: 'Solana', ethereum: 'Ethereum' };
const hasEvmWallet = () => typeof (globalThis as { ethereum?: unknown }).ethereum === 'object' && !!(globalThis as { ethereum?: unknown }).ethereum;

const pills = (active: IkaPayChain) => `<div class="ika-pay-chains" role="tablist" style="display:flex;gap:6px;justify-content:center;margin:2px 0 10px">${
  IKA_PAY_CHAINS.map((c) => `<button type="button" role="tab" data-chain="${c}" aria-selected="${c === active}" style="padding:5px 10px;border-radius:999px;border:1px solid ${c === active ? '#22c55e' : '#334155'};background:${c === active ? '#052e16' : 'transparent'};color:${c === active ? '#86efac' : '#cbd5e1'};font-size:12px;cursor:pointer">${CHAIN_LABEL[c]}</button>`).join('')
}</div>`;

/** Amount the payer actually sends on the selected chain (CCTP burns include the max Fast fee). */
const chainAmount = (v: IkaVoucherView) => v.pay?.cctp && (v.pay.chain === 'base' || v.pay.chain === 'ethereum') ? (v.pay.cctp.usdcAmount ?? (Number(v.pay.cctp.amountMicro) / 1e6).toFixed(2)) : v.usdcAmount;

export interface IkaPaySheetDeps {
  /** Renders a QR SVG for a URL (ui.ts getQrSvg — reuses the bundled qrcode lib). */
  qrSvg: (url: string) => Promise<string>;
  /** Connected wallet address ('' when none). */
  address: () => string;
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  toast: (msg: string) => void;
}

/** The connected Sui wallet claims bridged USDC on Sui (it pays the ≈0.005 SUI gas; Passki holds no key). */
const suiClaimer = (deps: IkaPaySheetDeps) => {
  const who = deps.address();
  return who ? (message: string, attestation: string) => mintUsdcOnSuiFromWallet(message, attestation, who, deps.signAndExecute) : undefined;
};

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** "$1.60" — voucher amounts are whole cents (legacy vouchers keep their exact six decimals so nothing is under-sent). */
const dollars = (v: IkaVoucherView) => `$${v.usdcAmount}`;
/** "$1.61" \u2014 the exact Solana CCTP burn for a voucher (price + worst-case Circle fee, whole cents). */
const solCctpDollars = (v: IkaVoucherView) => {
  const c = v.pay?.cctp;
  return '$' + (c ? (c.usdcAmount ?? (Number(c.amountMicro) / 1e6).toFixed(2)) : v.usdcAmount);
};
const solOneTapLabel = (v: IkaVoucherView, gasless: boolean) => `Pay ${solCctpDollars(v)} USDC (${gasless ? 'gasless ' : ''}Solana \u2192 Sui)`;

/** Manual-entry helper: the exact amount and destination, each with a copy button. Only for rails where a plain transfer settles (Sui, Solana). */
const copyRows = (amount: string, dest: string, chain: IkaPayChain) => chain === 'sui' || chain === 'solana'
  ? `<div class="ika-pay-copyrows" style="margin-top:10px;text-align:left;font-size:12px;color:#94a3b8">Or type it in any ${CHAIN_LABEL[chain]} wallet \u2014 send exactly:
      <div style="display:flex;gap:6px;align-items:center;margin-top:6px"><code style="flex:1;padding:6px 8px;background:#111a30;border-radius:8px;color:#e5e7eb;font-size:13px">${esc(amount)} USDC</code><button type="button" class="ika-pay-copy" data-copy="${esc(amount)}" style="padding:6px 10px;border-radius:8px;border:1px solid #334155;background:transparent;color:#cbd5e1;cursor:pointer">Copy amount</button></div>
      <div style="display:flex;gap:6px;align-items:center;margin-top:6px"><code style="flex:1;padding:6px 8px;background:#111a30;border-radius:8px;color:#e5e7eb;font-size:11px;word-break:break-all">${esc(dest)}</code><button type="button" class="ika-pay-copy" data-copy="${esc(dest)}" style="padding:6px 10px;border-radius:8px;border:1px solid #334155;background:transparent;color:#cbd5e1;cursor:pointer">Copy address</button></div>
      <div style="margin-top:6px;color:#64748b">${chain === 'solana' ? 'Detected automatically. Use the exact amount (or the button above, which tags it).' : 'Detected automatically \u2014 use the exact amount shown so it matches your payment.'}</div></div>`
  : '';

function wireCopy(root: HTMLElement, toast: (msg: string) => void) {
  root.querySelectorAll<HTMLButtonElement>('.ika-pay-copy').forEach((b) => b.addEventListener('click', async () => {
    const text = b.dataset.copy ?? '';
    try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast(text); }
  }));
}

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

  const label = curve === 'ed25519' ? 'Solana' : 'BTC + ETH';
  const balance = await usdcBalanceMicro(recipient, v.coinType).catch(() => 0n);
  let chain: IkaPayChain = 'sui';
  const status = (msg: string) => { const el = sheet.body.querySelector('.ika-pay-status'); if (el) el.textContent = msg; };
  const [solWallet, solGasless] = await Promise.all([hasSolanaWallet().catch(() => false), solanaGaslessActive().catch(() => false)]);

  const render = async () => {
    const qr = await deps.qrSvg(v.qrPayload || v.payUrl).catch(() => '');
    const canPayHere = chain === 'sui' && balance >= BigInt(v.usdcAmountMicro);
    const amt = chainAmount(v);
    let action = '';
    let hint = '';
    if (chain === 'sui') {
      action = canPayHere ? btn('ika-pay-here', `Pay ${dollars(v)} USDC from this wallet`) : '';
      hint = canPayHere ? 'or scan to pay from another wallet / a friend' : 'Scan to pay from any Sui wallet \u2014 amount is prefilled';
    } else if (chain === 'solana') {
      action = (solWallet && v.pay?.cctp ? btn('ika-pay-sol1', solOneTapLabel(v, solGasless)) : '')
        + (v.pay?.solanaPayUri ? `<a href="${esc(v.pay.solanaPayUri)}" style="display:block;text-decoration:none">${btn('ika-pay-sol', `Open in Solana wallet (${dollars(v)} USDC)`, !solWallet)}</a>` : '');
      hint = solWallet ? 'One tap: native USDC via Circle CCTP, burned on Solana and minted 1:1 on Sui. Or scan with any Solana wallet (Solana Pay).' : 'Scan with Phantom, Brave or any Solana wallet (Solana Pay)';
    } else {
      action = hasEvmWallet() ? btn('ika-pay-evm', `Pay ${amt} USDC on ${CHAIN_LABEL[chain]} (Brave Wallet)`) : '';
      hint = `Native USDC via Circle CCTP: burned on ${CHAIN_LABEL[chain]}, minted 1:1 on Sui. Scan to open on a device with an EVM wallet.`;
    }
    const dest = chain === 'solana' ? (v.pay?.payTo ?? v.payTo) : v.payTo;
    sheet.body.innerHTML = `
      <h3 style="margin:4px 0 6px;font-size:16px">Create your ${label} dWallet</h3>
      <p style="margin:0 0 8px;color:#94a3b8">One-time ${esc(dollars(v))} USDC. Passki covers the SUI gas and IKA fees.</p>
      ${pills(chain)}
      ${action}
      <p style="margin:12px 0 6px;color:#64748b">${esc(hint)}</p>
      <div class="ika-pay-qr" style="width:200px;height:200px;margin:8px auto;background:#fff;border-radius:12px;padding:6px">${qr}</div>
      <div style="font:12px ui-monospace,monospace;color:#cbd5e1;word-break:break-all">${esc(amt)} USDC (${CHAIN_LABEL[chain]}) \u2192 ${esc(short(dest))}</div>
      ${copyRows(amt, dest, chain)}
      <p class="ika-pay-status" style="margin:12px 0 0;color:#60a5fa">Waiting for payment\u2026</p>
      ${opts.onFreePath ? btn('ika-pay-free', 'Create with my wallet (a few cents of USDC + SUI gas)', false) : ''}`;

    sheet.body.querySelectorAll<HTMLButtonElement>('.ika-pay-chains button').forEach((b) => b.addEventListener('click', async () => {
      const next = b.dataset.chain as IkaPayChain;
      if (next === chain) return;
      chain = next;
      v = await getIkaVoucher(v.voucherId, fetch, chain).catch(() => v);
      await render();
    }));
    wireCopy(sheet.body, deps.toast);
    sheet.body.querySelector('#ika-pay-free')?.addEventListener('click', () => { sheet.close(); opts.onFreePath?.(); });
    sheet.body.querySelector('#ika-pay-here')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Paying\u2026';
      try { await payIkaVoucherFromWallet(v, recipient, deps.signAndExecute); status('Payment sent \u2014 confirming\u2026'); }
      catch (err) { b.disabled = false; b.textContent = `Pay ${dollars(v)} USDC from this wallet`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
    sheet.body.querySelector('#ika-pay-sol')?.addEventListener('click', () => status('Approve in your Solana wallet \u2014 detected automatically\u2026'));
    sheet.body.querySelector('#ika-pay-sol1')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Opening Solana wallet\u2026';
      try { await payIkaVoucherWithSolana(v, { signal: ctl.signal, onStatus: status, mint: suiClaimer(deps) }); status('Bridged \u2014 confirming\u2026'); }
      catch (err) { b.disabled = false; b.textContent = solOneTapLabel(v, solGasless); deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
    sheet.body.querySelector('#ika-pay-evm')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Opening wallet\u2026';
      try { await payIkaVoucherWithEvm(v, { signal: ctl.signal, onStatus: status, mint: suiClaimer(deps) }); status('Bridged \u2014 confirming\u2026'); }
      catch (err) { b.disabled = false; b.textContent = `Pay ${amt} USDC on ${CHAIN_LABEL[chain]} (Brave Wallet)`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
  };
  await render();

  const funded = await pollIkaVoucher(v.voucherId, { signal: ctl.signal, chain: () => chain }).catch((e) => { throw e; });
  if (funded.status === 'expired') { status('Payment window expired \u2014 close and try again.'); return; }
  const qrEl = sheet.body.querySelector('.ika-pay-qr') as HTMLElement | null;
  if (qrEl) qrEl.style.display = 'none';
  sheet.body.querySelectorAll('#ika-pay-here,#ika-pay-free,#ika-pay-sol,#ika-pay-sol1,#ika-pay-evm,.ika-pay-chains,.ika-pay-copyrows').forEach((n) => n.remove());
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
  // (Base/Ethereum payers go through a CCTP burn, so there is no plain-transfer address to copy or EIP-681 URI to build.)
  const sheet = openSheet();
  sheet.body.innerHTML = '<p style="margin:24px 0">Loading payment\u2026</p>';
  let v: IkaVoucherView;
  const urlChain = (() => { try { return new URLSearchParams(location.search).get('chain'); } catch { return null; } })();
  const payerChain: IkaPayChain = urlChain === 'base' || urlChain === 'ethereum' || urlChain === 'solana' ? urlChain : 'sui';
  try { v = await getIkaVoucher(voucherId, fetch, payerChain); } catch (e) { sheet.body.innerHTML = `<p>${esc(e instanceof Error ? e.message : 'Voucher not found')}</p>`; return; }
  const [solWallet, solGasless] = payerChain === 'solana'
    ? await Promise.all([hasSolanaWallet().catch(() => false), solanaGaslessActive().catch(() => false)])
    : [false, false];
  const render = async () => {
    if (v.status !== 'pending') {
      sheet.body.innerHTML = `<h3 style="margin:4px 0 8px">${v.status === 'expired' ? 'This payment link expired' : 'Already paid \u2713'}</h3>
        <p style="color:#94a3b8">dWallet for ${esc(short(v.recipient))}</p>`;
      return;
    }
    const who = deps.address();
    const dest = payerChain === 'solana' ? (v.pay?.payTo ?? v.payTo) : v.payTo;
    const qr = payerChain === 'solana' && v.pay?.solanaPayUri ? await deps.qrSvg(v.pay.qrPayload || v.pay.solanaPayUri).catch(() => '') : '';
    sheet.body.innerHTML = `
      <h3 style="margin:4px 0 6px;font-size:16px">Sponsor a dWallet</h3>
      <p style="margin:0 0 4px;color:#94a3b8">for ${esc(short(v.recipient))} (${v.curve === 'ed25519' ? 'Solana' : 'BTC + ETH'})</p>
      <div style="font-size:28px;font-weight:700;margin:10px 0">${esc(dollars(v))} <span style="font-size:14px;color:#94a3b8">USDC</span></div>
      ${payerChain === 'sui'
        ? (who ? btn('ika-payer-pay', `Pay ${dollars(v)} USDC`) : '<p style="color:#fbbf24">Connect a Sui wallet to pay in one tap.</p>')
        : payerChain === 'solana'
          ? (solWallet && v.pay?.cctp ? btn('ika-payer-sol1', solOneTapLabel(v, solGasless)) + '<p class="ika-pay-status" style="margin:8px 0 0;color:#60a5fa;font-size:12px"></p>' : '')
            + (v.pay?.solanaPayUri ? `<a href="${esc(v.pay.solanaPayUri)}" style="display:block;text-decoration:none">${btn('ika-payer-sol', 'Pay with a Solana wallet', !solWallet)}</a>` : '')
          : (hasEvmWallet() ? btn('ika-payer-evm', `Pay ${chainAmount(v)} USDC on ${CHAIN_LABEL[payerChain]}`) : '<p style="color:#fbbf24">Open in Brave or a browser with an EVM wallet to pay.</p>')}
      ${qr ? `<div class="ika-pay-qr" style="width:180px;height:180px;margin:10px auto 0;background:#fff;border-radius:12px;padding:6px">${qr}</div><p style="margin:6px 0 0;color:#64748b;font-size:12px">Scan with Phantom, Brave or any Solana wallet</p>` : ''}
      ${copyRows(chainAmount(v), dest, payerChain)}`;
    wireCopy(sheet.body, deps.toast);
    sheet.body.querySelector('#ika-payer-evm')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Opening wallet\u2026';
      try { await payIkaVoucherWithEvm(v, { onStatus: (m) => { b.textContent = m; }, mint: suiClaimer(deps) }); v = await getIkaVoucher(v.voucherId, fetch, payerChain); await render(); deps.toast('Paid \u2014 their dWallet is being created'); }
      catch (err) { b.disabled = false; b.textContent = `Pay ${chainAmount(v)} USDC on ${CHAIN_LABEL[payerChain]}`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
    sheet.body.querySelector('#ika-payer-sol1')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      const st = (m: string) => { const el = sheet.body.querySelector('.ika-pay-status'); if (el) el.textContent = m; };
      b.disabled = true; b.textContent = 'Opening Solana wallet\u2026';
      try { await payIkaVoucherWithSolana(v, { onStatus: st, mint: suiClaimer(deps) }); v = await getIkaVoucher(v.voucherId, fetch, payerChain); await render(); deps.toast('Paid \u2014 their dWallet is being created'); }
      catch (err) { b.disabled = false; b.textContent = solOneTapLabel(v, solGasless); deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
    sheet.body.querySelector('#ika-payer-pay')?.addEventListener('click', async (e) => {
      const b = e.currentTarget as HTMLButtonElement;
      b.disabled = true; b.textContent = 'Paying\u2026';
      try { v = await payIkaVoucherFromWallet(v, who, deps.signAndExecute); await render(); deps.toast('Paid \u2014 their dWallet is being created'); }
      catch (err) { b.disabled = false; b.textContent = `Pay ${dollars(v)} USDC`; deps.toast(err instanceof Error ? err.message : 'Payment failed'); }
    });
  };
  await render();
}
