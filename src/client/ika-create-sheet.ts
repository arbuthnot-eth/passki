/**
 * Ika "Create" sheet. The user pays for their own dWallet; Passki holds no key and pays nothing.
 *
 *   Create with my wallet → one Sui transaction from the connected wallet: about 0.06 SUI gas, plus 4 IKA,
 *                           or a few cents of USDC that the same transaction swaps for IKA on DeepBook (and the
 *                           0.1 SUI DKG fee if the wallet is low on SUI). See provisionDWallet in ika.ts.
 *   USDC on Solana        → the Solana wallet burns it via Circle CCTP V2 to the user's own Sui address (it pays
 *                           ~0.004 SOL), the Sui wallet claims it (≈0.005 SUI gas), then the same create runs.
 */

import { bridgeSolanaUsdcToSui, hasSolanaWallet, mintUsdcOnSuiFromWallet, pendingSolBurn } from './usdc-bridge.js';

export type DWalletCurveName = 'secp256k1' | 'ed25519';

export interface IkaCreateSheetDeps {
  /** Connected wallet address ('' when none). */
  address: () => string;
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  toast: (msg: string) => void;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
function openSheet(canClose: () => boolean = () => true): { root: HTMLDivElement; body: HTMLDivElement; close: () => void; onClose: (fn: () => void) => void } {
  const root = document.createElement('div');
  root.className = 'ika-pay-overlay';
  root.setAttribute('role', 'dialog');
  root.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.6)';
  root.innerHTML = `<div class="ika-pay-sheet" style="background:#0b1020;color:#e5e7eb;border:1px solid #1f2a44;border-radius:16px;padding:20px;width:min(360px,92vw);font:14px Inter,system-ui,sans-serif;text-align:center;position:relative">
    <button type="button" class="ika-pay-close" aria-label="Close" style="position:absolute;top:8px;right:10px;background:none;border:0;color:#94a3b8;font-size:18px;cursor:pointer">\u2715</button>
    <div class="ika-pay-body"></div></div>`;
  document.body.appendChild(root);
  const closers: Array<() => void> = [];
  const close = () => { if (!canClose()) return; closers.forEach((f) => f()); root.remove(); };
  root.querySelector('.ika-pay-close')!.addEventListener('click', close);
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  return { root, body: root.querySelector('.ika-pay-body') as HTMLDivElement, close, onClose: (fn) => closers.push(fn) };
}

const btn = (id: string, label: string, primary = true) =>
  `<button type="button" id="${id}" style="width:100%;margin-top:10px;padding:11px;border-radius:10px;border:${primary ? '0' : '1px solid #334155'};background:${primary ? '#22c55e' : 'transparent'};color:${primary ? '#03130a' : '#e5e7eb'};font-weight:600;cursor:pointer">${esc(label)}</button>`;

const MIN_BRIDGE_MICRO = 100_000n; // Circle CCTP minimum Passki prepares (0.10 USDC)

/** "1.5" → 1_500_000n; null for anything that is not a positive USDC amount with at most 6 decimals. */
export function parseUsdcMicro(raw: string): bigint | null {
  const s = raw.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) return null;
  const [w, d = ''] = s.split('.');
  const v = BigInt(w) * 1_000_000n + BigInt((d + '000000').slice(0, 6));
  return v > 0n ? v : null;
}

/**
 * Open the sheet. `create` is the self-paid dWallet creation (provisionDWallet); it gets a status callback.
 * Resolves when the dWallet exists or the sheet is closed.
 */
export async function openIkaCreateSheet(
  recipient: string,
  curve: DWalletCurveName,
  deps: IkaCreateSheetDeps,
  create: (status: (msg: string) => void) => Promise<void>,
): Promise<void> {
  let running = false;
  const sheet = openSheet(() => !running);
  const ctl = new AbortController();
  sheet.onClose(() => ctl.abort());
  const label = curve === 'ed25519' ? 'Solana' : 'BTC + ETH';
  const solWallet = await hasSolanaWallet().catch(() => false);
  const unclaimed = pendingSolBurn(recipient);
  sheet.body.innerHTML = `
    <h3 style="margin:4px 0 6px;font-size:16px">Create your ${label} dWallet</h3>
    <p style="margin:0 0 8px;color:#94a3b8">Your wallet pays for it in one transaction: about 0.06 SUI of gas, plus 4 IKA,
      or a few cents of USDC that the same transaction swaps for IKA (and for the 0.1 SUI fee if you are low on SUI).</p>
    ${btn('ika-create-wallet', 'Create with my wallet')}
    ${solWallet || unclaimed ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #1f2a44;text-align:left">
      ${unclaimed
        ? `<div style="color:#94a3b8;font-size:12px">You already sent USDC from Solana that has not been claimed on Sui yet. Claim it with this wallet (≈0.005 SUI), then create.</div>
      ${btn('ika-create-sol', 'Claim my USDC from Solana, then create', false)}`
        : `<div style="color:#94a3b8;font-size:12px">Your USDC is on Solana? Move it to this Sui address first. Your Solana wallet pays ~0.004 SOL, and this wallet claims it on Sui (≈0.005 SUI).</div>
      <div style="display:flex;gap:6px;align-items:center;margin-top:8px"><input id="ika-create-sol-amt" inputmode="decimal" value="1" aria-label="USDC amount" style="flex:1;padding:8px;border-radius:8px;border:1px solid #334155;background:#111a30;color:#e5e7eb"><span style="color:#94a3b8">USDC</span></div>
      ${btn('ika-create-sol', 'Bring USDC from Solana, then create', false)}`}</div>` : ''}
    <p class="ika-create-status" style="margin:12px 0 0;color:#60a5fa"></p>`;
  const status = (msg: string) => { const el = sheet.body.querySelector('.ika-create-status'); if (el) el.textContent = msg; };
  const buttons = () => sheet.body.querySelectorAll<HTMLButtonElement>('#ika-create-wallet,#ika-create-sol');
  const busy = (on: boolean) => { running = on; buttons().forEach((b) => { b.disabled = on; }); };

  return new Promise<void>((resolve) => {
    sheet.onClose(resolve);
    const run = async (work: () => Promise<void>) => {
      busy(true);
      try { await work(); busy(false); sheet.close(); }
      catch (err) { busy(false); status(''); deps.toast(err instanceof Error ? err.message : 'Failed'); }
    };
    sheet.body.querySelector('#ika-create-wallet')?.addEventListener('click', () => void run(() => create(status)));
    sheet.body.querySelector('#ika-create-sol')?.addEventListener('click', () => void run(async () => {
      const amt = unclaimed ? 0n : parseUsdcMicro((sheet.body.querySelector('#ika-create-sol-amt') as HTMLInputElement | null)?.value ?? '');
      if (!unclaimed && (amt === null || amt < MIN_BRIDGE_MICRO)) throw new Error('Enter at least 0.10 USDC');
      const who = deps.address();
      if (!who) throw new Error('Connect your Sui wallet first: it claims the USDC on Sui');
      await bridgeSolanaUsdcToSui({
        recipientSui: recipient, amountMicro: amt ?? 0n, signal: ctl.signal, onStatus: status,
        mint: (message, attestation) => mintUsdcOnSuiFromWallet(message, attestation, who, deps.signAndExecute),
      });
      status('USDC is on Sui. Creating your dWallet\u2026');
      await create(status);
    }));
  });
}
