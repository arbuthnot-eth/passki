/**
 * Send links: passki.xyz/?send=<name or 0x…>&amount=<n>&coin=SUI|USDC
 *             passki.xyz/?send=<Base address>&amount=<n>&coin=USDC&chain=base
 *
 * Opens a confirm dialog (once the wallet is connected) that shows who the
 * name resolves to before anything is signed. Names: <label>.passki.eth (or a
 * bare label), resolved with /api/agent/resolve; or a raw 0x Sui address.
 * Works with any connected wallet through the app's normal signer.
 */

import { isCancelled, NotConfirmedError } from './sign-once.js';
import { isEvmAddress, type BaseQuote } from './usdc-out.js';

export type SendCoin = 'SUI' | 'USDC';

export const SEND_COINS: Record<SendCoin, { type: string; decimals: number }> = {
  SUI: { type: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI', decimals: 9 },
  USDC: { type: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', decimals: 6 },
};

/** Largest amount a link may pre-fill. Links come from anywhere; keep the blast radius small. */
export const SEND_LINK_MAX: Record<SendCoin, bigint> = {
  SUI: 100n * 10n ** 9n,
  USDC: 1_000n * 10n ** 6n,
};

export interface SendIntent { to: string; amount: string; coin: SendCoin; /** Omitted for a send on Sui. */ chain?: 'base' }

export const SEND_INTENT_KEY = 'ski:send-intent';

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ADDR_RE = /^0x[0-9a-f]{64}$/;

/** Exact decimal → base units. Rejects more decimals than the coin has. */
export function toBaseUnits(amount: string, decimals: number): bigint | null {
  const m = /^(\d{0,12})(?:\.(\d*))?$/.exec(amount.trim());
  if (!m || !(m[1] || m[2])) return null; // ".5" and "5." are fine, "." is not
  const frac = m[2] ?? '';
  if (frac.length > decimals) return null;
  return BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** Normalize a recipient: `0x…` (64 hex) or a .passki.eth label. */
export function parseRecipient(raw: string): { kind: 'address'; address: string } | { kind: 'name'; label: string } | null {
  const s = raw.trim().toLowerCase();
  if (ADDR_RE.test(s)) return { kind: 'address', address: s };
  if (s.startsWith('0x')) return null; // a truncated or mistyped address, never a name
  const label = s.replace(/^@/, '').replace(/\.passki\.eth$/, '');
  return LABEL_RE.test(label) ? { kind: 'name', label } : null;
}

export function parseSendIntent(params: URLSearchParams): SendIntent | null {
  const to = (params.get('send') || '').trim();
  const coin = ((params.get('coin') || 'SUI').toUpperCase()) as SendCoin;
  if (!(coin in SEND_COINS)) return null;
  const chain = params.get('chain');
  if (chain !== null && chain !== 'sui' && chain !== 'base') return null;
  if (chain === 'base' ? coin !== 'USDC' || !isEvmAddress(to) : !parseRecipient(to)) return null;
  const amount = (params.get('amount') || '').trim();
  const units = toBaseUnits(amount, SEND_COINS[coin].decimals);
  if (units == null || units <= 0n || units > SEND_LINK_MAX[coin]) return null;
  return { to, amount, coin, ...(chain === 'base' ? { chain } : {}) };
}

/** Resolve to a Sui address. Names must be claimed .passki.eth names with a Sui address. */
export async function resolveSendTarget(to: string, f: typeof fetch = fetch): Promise<{ address: string; name: string | null }> {
  const r = parseRecipient(to);
  if (!r) throw new Error('Not a Sui address or .passki.eth name');
  if (r.kind === 'address') return { address: r.address, name: null };
  const res = await f(`/api/agent/resolve/${encodeURIComponent(r.label)}?intent=pay`);
  const j = (await res.json().catch(() => null)) as { registered?: boolean; ensName?: string; chains?: { sui?: string | null } } | null;
  const sui = j?.chains?.sui?.toLowerCase();
  if (!res.ok || !j?.registered || !sui || !ADDR_RE.test(sui)) throw new Error(`${r.label}.passki.eth has no Sui address`);
  return { address: sui, name: j.ensName || `${r.label}.passki.eth` };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Confirm dialog. `send` builds + signs + executes and returns the digest.
 * Resolves when the dialog closes.
 */
export function showSendIntentDialog(opts: {
  intent: SendIntent;
  from: string;
  send: (to: string, coinType: string, amount: bigint) => Promise<string>;
  /** Needed when intent.chain is 'base'. */
  base?: {
    quote: (amount: bigint, to: string) => Promise<BaseQuote>;
    send: (to: string, quote: BaseQuote) => Promise<string>;
    wait: (digest: string) => Promise<string>;
  };
  fetch?: typeof fetch;
  toast?: (msg: string) => void;
}): Promise<void> {
  const { intent, from } = opts;
  const toBase = intent.chain === 'base';
  const coin = SEND_COINS[intent.coin];
  const units = toBaseUnits(intent.amount, coin.decimals)!;
  return new Promise((done) => {
    const wrap = document.createElement('div');
    wrap.id = 'ski-send-intent';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(2,6,15,.72);font:15px/1.5 Inter,system-ui,sans-serif;color:#eef2f7';
    wrap.innerHTML = `
      <div style="width:min(420px,calc(100vw - 32px));background:#0d111b;border:1px solid rgba(148,163,184,.25);border-radius:16px;padding:20px">
        <div style="font:700 .72rem ui-monospace,monospace;letter-spacing:.1em;color:#7dd3a8;margin-bottom:8px">${toBase ? 'SEND TO BASE' : 'SEND LINK'}</div>
        <div style="font-size:1.6rem;font-weight:700;margin-bottom:12px">${esc(intent.amount)} ${esc(intent.coin)}</div>
        <div style="font-size:.85rem;color:#8f9bb0">To</div>
        <div id="ski-si-to" style="margin-bottom:4px">${esc(intent.to)}</div>
        <div id="ski-si-addr" style="font:.78rem ui-monospace,monospace;color:#8f9bb0;word-break:break-all;margin-bottom:12px">${toBase ? 'checking Circle\u2019s fee…' : 'resolving…'}</div>
        <div style="font-size:.85rem;color:#8f9bb0">From</div>
        <div style="font:.78rem ui-monospace,monospace;color:#8f9bb0;word-break:break-all;margin-bottom:16px">${esc(from)}</div>
        <div id="ski-si-status" style="font-size:.85rem;min-height:1.3em;margin-bottom:12px"></div>
        <div style="display:flex;gap:10px;justify-content:flex-end">
          <button type="button" id="ski-si-cancel" style="padding:10px 16px;border-radius:10px;border:1px solid rgba(148,163,184,.3);background:none;color:#eef2f7;cursor:pointer">Cancel</button>
          <button type="button" id="ski-si-send" disabled style="padding:10px 18px;border-radius:10px;border:0;background:#2f855a;color:#fff;font-weight:700;cursor:pointer;opacity:.5">Send</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const $ = (id: string) => wrap.querySelector(`#${id}`) as HTMLElement;
    const sendBtn = $('ski-si-send') as HTMLButtonElement;
    const status = $('ski-si-status');
    let target: string | null = null;
    const close = () => { wrap.remove(); done(); };
    $('ski-si-cancel').addEventListener('click', close);
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });

    let quote: BaseQuote | null = null;
    const usdc = (v: bigint) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0')}`.replace(/(\.\d\d\d*?)0+$/, '$1');
    const ready: Promise<{ address: string; name: string | null }> = toBase
      ? Promise.resolve().then(async () => {
          if (!opts.base) throw new Error('Sending to Base is not available here');
          quote = await opts.base.quote(units, intent.to);
          status.textContent = `${usdc(quote.arrivesMicro)} USDC arrives on Base. Circle\u2019s fee is ${usdc(quote.feeMicro)} USDC. The Sui network fee needs a little SUI.`
            + (quote.topUp ? ` You have ${usdc(quote.topUp.haveMicro)} USDC, so up to ${Number(quote.topUp.suiMist) / 1e9} SUI is converted to cover the rest.` : '');
          return { address: intent.to, name: 'Base address' };
        })
      : resolveSendTarget(intent.to, opts.fetch);
    ready.then(({ address, name }) => {
      if (address === from.toLowerCase()) throw new Error('That name points at this wallet');
      target = address;
      $('ski-si-to').textContent = name ?? 'Sui address';
      $('ski-si-addr').textContent = address;
      sendBtn.disabled = false;
      sendBtn.style.opacity = '1';
    }).catch((err) => {
      $('ski-si-addr').textContent = '';
      status.textContent = err instanceof Error ? err.message : String(err);
      status.style.color = '#f87171';
    });

    sendBtn.addEventListener('click', async () => {
      if (!target) return;
      sendBtn.disabled = true;
      sendBtn.textContent = 'Signing…';
      status.style.color = '#8f9bb0';
      status.textContent = 'Confirm in your wallet';
      try {
        if (toBase) {
          const burn = await opts.base!.send(target, quote!);
          sendBtn.textContent = 'Sent';
          ($('ski-si-cancel') as HTMLButtonElement).textContent = 'Close';
          // The USDC has left Sui: from here never offer Send again, whatever the wait says.
          status.innerHTML = `Sent from Sui. Waiting for Circle to deliver it on Base\u2026 <a href="https://suiscan.xyz/mainnet/tx/${esc(burn)}" target="_blank" rel="noopener" style="color:#9cc7ff">Track it on Sui</a>`;
          try {
            const hash = await opts.base!.wait(burn);
            status.style.color = '#7dd3a8';
            status.innerHTML = `Delivered on Base. <a href="https://basescan.org/tx/${esc(hash)}" target="_blank" rel="noopener" style="color:#9cc7ff">View transaction</a>`;
            opts.toast?.(`Sent ${intent.amount} USDC to Base`);
          } catch (err) { status.textContent = err instanceof Error ? err.message : String(err); }
          return;
        }
        const digest = await opts.send(target, coin.type, units);
        status.style.color = '#7dd3a8';
        // WaaP can report success with an empty digest; only link a real one.
        status.innerHTML = digest
          ? `Sent. <a href="https://suiscan.xyz/mainnet/tx/${esc(digest)}" target="_blank" rel="noopener" style="color:#9cc7ff">View transaction</a>`
          : 'Sent. Check your wallet activity for the transaction.';
        sendBtn.textContent = 'Sent';
        ($('ski-si-cancel') as HTMLButtonElement).textContent = 'Close';
        opts.toast?.(`Sent ${intent.amount} ${intent.coin} to ${intent.to}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        status.style.color = '#f87171';
        status.textContent = isCancelled(err) ? 'Cancelled in wallet' : msg;
        // It may still go through, so sending again could pay twice.
        if (err instanceof NotConfirmedError) { sendBtn.textContent = 'Not confirmed'; ($('ski-si-cancel') as HTMLButtonElement).textContent = 'Close'; return; }
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send';
      }
    });
  });
}
