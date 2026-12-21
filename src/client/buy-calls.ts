/**
 * The "Buy 100 calls" dialog (passki.xyz/?buy=deepseek): one $0.50 payment from the connected wallet loads 100
 * DeepSeek calls onto a secret made in this browser.
 *
 * The secret is saved before any money moves, and the payment is saved before it is signed. If the tab closes or the
 * wallet loses its connection, opening the dialog again finishes that purchase instead of paying twice.
 */
import type { Transaction } from '@mysten/sui/transactions';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';
import {
  SUIPAY_MAINNET, SUIPAY_USDC, buildSettleDirectTx, decodeSuiPayChallenge, encodeSuiPayProof,
  resolveSuiPayRecipientRegistry, suiPaySettlementShard, type SuiPayOffer,
} from '../suipay.js';
import { NotConfirmedError, isCancelled, lookupOnSui, signAndConfirm, type ConfirmOptions } from './sign-once.js';
import { explainSuiBurnError, topUpCoin, type TopUp } from './usdc-out.js';

export const CALLS_PATH = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
export const PRICE_MICRO = 500_000n;
export const STORE_KEY = 'passki:deepseek-pass';
export const BUY_INTENT_KEY = 'ski:buy-intent';

interface Pending { offer: SuiPayOffer; payer: string; digest: string }
interface Saved { secret: string; pending?: Pending }
export interface Balance { callsLeft: number; expiresAt: string }
export interface Store { getItem(k: string): string | null; setItem(k: string, v: string): void }
export interface Net { store: Store; origin: string; fetch: typeof fetch; lookup?: ConfirmOptions['lookup']; now?: () => number; waitMs?: number }

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const hashOf = async (secret: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));

export function readSaved(store: Store): Saved | null {
  const raw = store.getItem(STORE_KEY);
  if (!raw) return null;
  let s: Saved | null = null;
  try { s = JSON.parse(raw) as Saved; } catch { /* below */ }
  // Never write over something that may hold calls already paid for.
  if (!s || !/^[0-9a-f]{64}$/.test(s.secret)) throw new Error('The saved pass in this browser could not be read, so nothing was bought.');
  return s;
}
const save = (store: Store, s: Saved) => {
  const text = JSON.stringify(s);
  try { store.setItem(STORE_KEY, text); } catch { /* checked below */ }
  if (store.getItem(STORE_KEY) !== text) throw new Error('This browser will not save your secret, so nothing was bought. Turn off private browsing or free some space, then try again.');
};

/** Gets the offer for this browser's pass and checks it is exactly what the dialog shows. */
export async function getOffer(from: string, n: Net): Promise<SuiPayOffer> {
  let saved = readSaved(n.store);
  if (!saved) save(n.store, saved = { secret: hex(crypto.getRandomValues(new Uint8Array(32))) });
  const url = `${n.origin}${CALLS_PATH}/pass/${await hashOf(saved.secret)}`;
  const res = await n.fetch(url, { method: 'POST' });
  const offer = decodeSuiPayChallenge(res.headers.get('www-authenticate'));
  if (res.status !== 402 || !offer) {
    const j = await res.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(j?.error?.message ?? 'Could not get a price. Try again in a minute.');
  }
  if (offer.amount !== String(PRICE_MICRO) || offer.network !== 'sui:mainnet' || offer.resource !== url
    || normalizeStructTag(offer.asset) !== normalizeStructTag(SUIPAY_USDC['sui:mainnet'])
    || normalizeSuiAddress(offer.packageId ?? '') !== normalizeSuiAddress(SUIPAY_MAINNET.packageId)) throw new Error('The offer does not match the price shown, so nothing was bought.');
  if (normalizeSuiAddress(offer.payTo) === normalizeSuiAddress(from)) throw new Error('This wallet is the one that gets paid for these calls, so it can\u2019t buy them. Connect a different wallet.');
  return offer;
}

export async function buildBuyBytes(from: string, offer: SuiPayOffer, topUp?: TopUp): Promise<Uint8Array & { tx?: unknown }> {
  const { grpcClient } = await import('../rpc.js');
  const d = SUIPAY_MAINNET;
  const shard = await suiPaySettlementShard({ challengeId: offer.challengeId, amount: offer.amount, coinType: offer.asset, recipient: offer.payTo });
  const recipientRegistryId = await resolveSuiPayRecipientRegistry({ directoryId: d.exclusionDirectoryId, packageId: d.packageId, recipient: offer.payTo, shard });
  if (!recipientRegistryId) throw new Error('Could not prepare the payment. Nothing has moved. Try again.');
  const tx: Transaction = buildSettleDirectTx({
    sender: from, recipient: offer.payTo, coinType: offer.asset, amount: offer.amount, challengeId: offer.challengeId, recipientRegistryId, expiresAtMs: offer.expiresAt,
    ...(topUp ? { coin: (t: Transaction) => topUpCoin(t, from, BigInt(offer.amount), topUp) } : {}),
  });
  return Object.assign(await tx.build({ client: grpcClient as never }), { tx });
}

/** Turns a payment that is on Sui into calls. Safe to repeat: the same payment only ever loads once. */
async function claim(p: Pending, n: Net): Promise<Balance> {
  let problem = '';
  for (let i = 0; i < 10; i++) {
    if (i) await new Promise((r) => setTimeout(r, n.waitMs ?? 2_000));
    const res = await n.fetch(p.offer.resource!, { method: 'POST', headers: { authorization: encodeSuiPayProof({ offer: p.offer, payer: p.payer, txDigest: p.digest }) } }).catch(() => null);
    const j = await res?.json().catch(() => null) as { pass?: Balance; error?: string | { message?: string } } | null;
    if (res?.ok && j?.pass) return j.pass;
    problem = (typeof j?.error === 'string' ? j.error : j?.error?.message) ?? '';
    // Sui can take a few seconds to show a payment. Anything else in the 400s will not change.
    if (res && res.status < 500 && !/not found yet/i.test(problem)) throw Object.assign(new Error(`You paid, but the calls were not added: ${problem || res.status}. Contact Passki with Sui transaction ${p.digest}`), { final: true });
  }
  throw new Error('You paid, but Passki has not added your calls yet. Your payment is saved in this browser: press Check again. Do this within 24 hours.');
}

/** Finishes a purchase that was cut off. Null when there is none, or when it is certain that nothing was paid. */
export async function resume(n: Net): Promise<Balance | null> {
  const saved = readSaved(n.store), p = saved?.pending;
  if (!saved || !p) return null;
  const clear = () => save(n.store, { secret: saved.secret });
  const onSui = await (n.lookup ?? lookupOnSui)(p.digest);
  if (onSui === 'failed') { clear(); return null; }
  if (onSui === 'unknown') {
    // Once the offer has run out Sui refuses the payment, so it can no longer go through.
    if ((n.now ?? Date.now)() > p.offer.expiresAt + 120_000) { clear(); return null; }
    throw new Error(`Your last payment may still go through, so don\u2019t pay again yet. Check again after ${new Date(p.offer.expiresAt + 120_000).toLocaleTimeString()}.`);
  }
  try {
    const b = await claim(p, n);
    clear();
    return b;
  } catch (e) { if ((e as { final?: boolean }).final) clear(); throw e; }
}

export async function buy(p: {
  from: string; offer: SuiPayOffer; topUp?: TopUp;
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  build?: typeof buildBuyBytes; digestOf?: ConfirmOptions['digestOf'];
}, n: Net): Promise<Balance> {
  const saved = readSaved(n.store);
  if (!saved || p.offer.resource !== `${n.origin}${CALLS_PATH}/pass/${await hashOf(saved.secret)}`) throw new Error('Your saved secret changed. Nothing was bought. Close this and try again.');
  let digest: string;
  try {
    const bytes = await (p.build ?? buildBuyBytes)(p.from, p.offer, p.topUp);
    const digestOf = p.digestOf ?? (await import('@mysten/sui/transactions')).TransactionDataBuilder.getDigestFromBytes;
    if (readSaved(n.store)?.pending) throw new Error('Another purchase is open in this browser. Close this and try again.');
    save(n.store, { secret: saved.secret, pending: { offer: p.offer, payer: p.from, digest: digestOf(bytes) } });
    try {
      ({ digest } = await signAndConfirm(bytes, p.signAndExecute, { lookup: n.lookup, digestOf, intervalMs: n.waitMs }));
    } catch (e) {
      if (!(e instanceof NotConfirmedError)) save(n.store, { secret: saved.secret });
      throw e;
    }
  } catch (e) {
    if (e instanceof NotConfirmedError || isCancelled(e)) throw e;
    throw new Error(/InsufficientCoinBalance/i.test(String(e)) ? 'This wallet doesn\u2019t have enough for this. Nothing was bought.' : explainSuiBurnError(e, p.topUp));
  }
  const pending = { offer: p.offer, payer: p.from, digest };
  save(n.store, { secret: saved.secret, pending });
  try {
    const b = await claim(pending, n);
    save(n.store, { secret: saved.secret });
    return b;
  } catch (e) { if ((e as { final?: boolean }).final) save(n.store, { secret: saved.secret }); throw e; }
}

export async function balance(n: Net): Promise<Balance | null> {
  const saved = readSaved(n.store);
  if (!saved) return null;
  const res = await n.fetch(`${n.origin}${CALLS_PATH}/pass`, { headers: { 'x-passki-pass': saved.secret } }).catch(() => null);
  return res?.ok ? ((await res.json()) as { pass: Balance }).pass : null;
}

export const curlFor = (secret: string, origin: string) =>
  `curl ${origin}${CALLS_PATH} \\\n  -H 'x-passki-pass: ${secret}' \\\n  -H 'content-type: application/json' \\\n  -d '{"prompt":"What is a passkey?"}'`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function showBuyCallsDialog(o: {
  from: string;
  planTopUp: (amountMicro: bigint) => Promise<TopUp | undefined>;
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
}): void {
  if (document.getElementById('ski-buy-calls')) return;
  const n: Net = { store: localStorage, origin: location.origin, fetch: (...a) => fetch(...a) };
  const wrap = document.createElement('div');
  wrap.id = 'ski-buy-calls';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-modal', 'true');
  wrap.setAttribute('aria-label', 'Buy 100 DeepSeek calls');
  wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(2,6,15,.72);font:15px/1.5 Inter,system-ui,sans-serif;color:#eef2f7';
  const btn = 'padding:10px 16px;border-radius:10px;border:1px solid rgba(148,163,184,.3);background:none;color:#eef2f7;cursor:pointer';
  wrap.innerHTML = `
    <div style="box-sizing:border-box;width:min(440px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;background:#0d111b;border:1px solid rgba(148,163,184,.25);border-radius:16px;padding:20px">
      <div style="font:700 .72rem ui-monospace,monospace;letter-spacing:.1em;color:#7dd3a8;margin-bottom:8px">DEEPSEEK V4.1 FLASH 1214</div>
      <div style="font-size:1.6rem;font-weight:700">100 calls for 0.50 USDC</div>
      <div style="font-size:.85rem;color:#8f9bb0;margin-bottom:12px">Pay once on Sui. Good for 30 days. No account, no API key.</div>
      <div id="ski-bc-have" style="margin-bottom:12px"></div>
      <div style="font-size:.85rem;color:#8f9bb0">From</div>
      <div style="font:.78rem ui-monospace,monospace;color:#8f9bb0;word-break:break-all;margin-bottom:12px">${esc(o.from)}</div>
      <div id="ski-bc-status" role="status" style="font-size:.85rem;min-height:1.3em;margin-bottom:12px"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button type="button" id="ski-bc-close" style="${btn}">Close</button>
        <button type="button" id="ski-bc-buy" disabled style="padding:10px 18px;border-radius:10px;border:0;background:#2f855a;color:#fff;font-weight:700;cursor:pointer;opacity:.5">Buy 100 calls</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const $ = (id: string) => wrap.querySelector(`#${id}`) as HTMLElement;
  const buyBtn = $('ski-bc-buy') as HTMLButtonElement;
  let busy = false;
  const close = () => { if (!busy) wrap.remove(); };
  $('ski-bc-close').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });

  const say = (text: string, color = '#8f9bb0') => { $('ski-bc-status').textContent = text; $('ski-bc-status').style.color = color; };
  const button = (text: string, on: boolean) => { buyBtn.textContent = text; buyBtn.disabled = !on; buyBtn.style.opacity = on ? '1' : '.5'; };
  const problem = (e: unknown) => say(e instanceof Error ? e.message : String(e), '#f87171');

  /** What this browser already owns. The secret stays hidden until asked for: people share screens. */
  const showPass = (b: Balance) => {
    const { secret } = readSaved(n.store)!;
    $('ski-bc-have').innerHTML = `<div style="border:1px solid rgba(125,211,168,.4);border-radius:12px;padding:12px">
      <div style="font-weight:700;color:#7dd3a8">${Number(b.callsLeft)} calls ready</div>
      <div style="font-size:.85rem;color:#8f9bb0;margin-bottom:8px">Until ${esc(new Date(b.expiresAt).toLocaleDateString())}. Save your secret somewhere safe: it can\u2019t be recovered, and anyone who has it can use your calls.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" data-copy="secret" style="${btn}">Copy secret</button><button type="button" data-copy="curl" style="${btn}">Copy example command</button></div></div>`;
    for (const el of $('ski-bc-have').querySelectorAll<HTMLButtonElement>('[data-copy]')) el.addEventListener('click', async () => {
      const label = el.textContent, text = el.dataset.copy === 'curl' ? curlFor(secret, n.origin) : secret;
      try { await navigator.clipboard.writeText(text); el.textContent = 'Copied'; setTimeout(() => { el.textContent = label; }, 1_500); }
      catch { window.prompt('Copy this and keep it private', text); }
    });
  };

  let next: () => Promise<void>;
  const run = async (f: () => Promise<void>) => { busy = true; try { await f(); } catch (e) { problem(e); } finally { busy = false; } };
  const checkAgain = async () => { button('Checking\u2026', false); try { await prepare(); } catch (e) { button('Check again', true); next = checkAgain; throw e; } };

  const prepare = async () => {
    say('Checking the price\u2026');
    const finished = await resume(n);
    const have = finished ?? await balance(n);
    if (have) showPass(have);
    if (finished) { say('Your last purchase is finished.', '#7dd3a8'); button('Buy 100 more', true); next = checkAgain; return; }
    const offer = await getOffer(o.from, n), topUp = await o.planTopUp(PRICE_MICRO);
    say(topUp ? `You have ${Number(topUp.haveMicro) / 1e6} USDC, so up to ${Number(topUp.suiMist) / 1e9} SUI is converted to cover it. Any change stays in your wallet.` : 'The Sui network fee needs a little SUI, usually less than a cent.');
    button(have ? 'Buy 100 more' : 'Buy 100 calls', true);
    next = async () => {
      button('Confirm in your wallet', false);
      say('Approve the payment, and keep this open until your calls appear.');
      try {
        showPass(await buy({ from: o.from, offer, topUp, signAndExecute: o.signAndExecute }, n));
        say('Paid. Your calls are ready.', '#7dd3a8');
        button('Buy 100 more', true);
      } catch (e) {
        button(readSaved(n.store)?.pending ? 'Check again' : 'Try again', true);
        next = checkAgain;
        throw isCancelled(e) ? new Error('Cancelled in your wallet. Nothing was bought.') : e;
      }
      next = checkAgain;
    };
  };
  buyBtn.addEventListener('click', () => { if (!busy) void run(next); });
  void run(checkAgain);
}
