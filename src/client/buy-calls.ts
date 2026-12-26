/**
 * The "Buy 100 calls" dialog (passki.xyz/?buy=deepseek): one $0.50 payment from the connected wallet loads 100
 * DeepSeek calls onto a secret made in this browser.
 *
 * The secret is saved before any money moves, and the payment is saved before it is signed. If the tab closes or the
 * wallet loses its connection, opening the dialog again finishes that purchase instead of paying twice.
 *
 * The saved payment is the only thing that can redeem it, so it is removed only when its calls have arrived or when
 * it is certain nothing was paid. A payment that can't be redeemed now is set aside and tried again on every visit.
 */
import { buildForAnyWallet } from '../gasless-send.js';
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

/** `skew`: how far this device's clock is ahead of Passki's. `aside`: don't let it hold up another purchase. */
export interface Payment { offer: SuiPayOffer; skew: number; payer: string; digests: string[]; aside?: 'cancelled' | 'refused' }
interface Saved { secret: string; payments: Payment[] }
export interface Offered { offer: SuiPayOffer; skew: number }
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
  if (!s || !/^[0-9a-f]{64}$/.test(s.secret) || !Array.isArray(s.payments)) throw new Error('The saved pass in this browser could not be read, so nothing was bought.');
  return s;
}
const NOT_SAVED = 'This browser will not save your secret, so nothing was bought. Turn off private browsing or free some space, then try again.';
const save = (store: Store, s: Saved, message: string) => {
  const text = JSON.stringify(s);
  try { store.setItem(STORE_KEY, text); } catch { /* checked below */ }
  if (store.getItem(STORE_KEY) !== text) throw new Error(message);
};
/** Changes the saved payments, starting from what is saved now: another tab may have written since. */
function update(store: Store, secret: string, change: (p: Payment[]) => Payment[], message: string) {
  const now = readSaved(store);
  if (now?.secret !== secret) throw new Error(message);
  save(store, { secret, payments: change(now.payments) }, message);
}
const same = (a: Payment, b: Payment) => a.offer.challengeId === b.offer.challengeId;
/** Tidying up after the money has moved. If it fails, the payment stays saved and is simply tried again next time. */
const tidy = (store: Store, secret: string, change: (p: Payment[]) => Payment[]) => { try { update(store, secret, change, ''); } catch { /* see above */ } };
/** Once an offer has run out, Sui refuses the payment. Measured on Passki's clock, since this device's may be wrong. */
const ranOut = (o: Offered, n: Net, graceMs: number) => (n.now ?? Date.now)() - o.skew > o.offer.expiresAt + graceMs;

/** Gets the offer for this browser's pass and checks it is exactly what the dialog shows. */
export async function getOffer(from: string, n: Net): Promise<Offered> {
  let saved = readSaved(n.store);
  if (!saved) save(n.store, saved = { secret: hex(crypto.getRandomValues(new Uint8Array(32))), payments: [] }, NOT_SAVED);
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
  return { offer, skew: (n.now ?? Date.now)() - offer.issuedAt };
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
  return Object.assign(await buildForAnyWallet(tx, grpcClient), { tx });
}

type Claim = { pass: Balance } | { refused: string } | { later: true };

/** Turns a payment that is on Sui into calls. Safe to repeat: the same payment only ever loads once. */
async function claim(p: Payment, digest: string, n: Net, tries = 10): Promise<Claim> {
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, n.waitMs ?? 2_000));
    const res = await n.fetch(p.offer.resource!, { method: 'POST', headers: { authorization: encodeSuiPayProof({ offer: p.offer, payer: p.payer, txDigest: digest }) } }).catch(() => null);
    const j = await res?.json().catch(() => null) as { pass?: Balance; price?: string; error?: string } | null;
    if (res?.ok && j?.pass) return { pass: j.pass };
    // Only Passki's own answer about this payment counts as a no. Rate limits, error pages and lost connections don't.
    if ((res?.status === 402 || res?.status === 409) && j?.price && typeof j.error === 'string' && !/not found yet/i.test(j.error)) return { refused: j.error };
  }
  return { later: true };
}

const LATER = 'You paid, but Passki has not added your calls yet. Your payment is saved in this browser: press Check again. Do this within 24 hours of paying.';
const refusal = (why: string, digest: string) => new Error(`You paid, but the calls were not added: ${why} Your payment is still saved here. Press Copy payment details and send them to Passki. Sui transaction ${digest}`);

/** Finishes purchases that were cut off. Null when there is nothing to add. Throws when it is too soon to pay again. */
export async function resume(n: Net): Promise<Balance | null> {
  const saved = readSaved(n.store);
  let got: Balance | null = null, wait: Error | null = null;
  for (const p of saved?.payments ?? []) {
    const drop = () => tidy(n.store, saved!.secret, (all) => all.filter((x) => !same(x, p)));
    // Passki takes a payment for 24 hours. Older ones stay saved for a person to look at.
    if (ranOut(p, n, 48 * 3_600_000)) continue;
    const seen = await Promise.all(p.digests.map(async (d) => ({ d, is: await (n.lookup ?? lookupOnSui)(d).catch(() => 'unknown' as const) })));
    const paid = seen.find((x) => x.is === 'success');
    if (paid) {
      const c = await claim(p, paid.d, n, p.aside ? 2 : 10);
      if ('pass' in c) { got = c.pass; drop(); }
      else if ('later' in c) wait ??= new Error(LATER);
      else if (!p.aside) { tidy(n.store, saved!.secret, (all) => all.map((x) => (same(x, p) ? { ...x, aside: 'refused' } : x))); wait ??= refusal(c.refused, paid.d); }
    } else if (seen.length > 0 && seen.every((x) => x.is === 'failed')) drop();
    else if (!ranOut(p, n, 120_000)) {
      if (!p.aside) wait ??= new Error(`Your last payment may still go through, so don\u2019t pay again yet. Check again after ${new Date(p.offer.expiresAt + p.skew + 120_000).toLocaleTimeString()}.`);
    } else if (p.aside === 'cancelled') drop(); // The wallet said no, Sui never saw it, and now it can't land.
  }
  if (wait) throw wait;
  return got;
}

/** Payments that could not be turned into calls, for Passki to look into. No secret in it. */
export const paymentDetails = (store: Store): string | null => {
  const list = readSaved(store)?.payments.filter((p) => p.aside !== 'cancelled') ?? [];
  return list.length ? JSON.stringify(list.map(({ offer, payer, digests }) => ({ offer, payer, digests }))) : null;
};

export async function buy(p: Offered & {
  from: string; topUp?: TopUp;
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  build?: typeof buildBuyBytes; digestOf?: ConfirmOptions['digestOf'];
}, n: Net): Promise<Balance> {
  const saved = readSaved(n.store);
  if (!saved || p.offer.resource !== `${n.origin}${CALLS_PATH}/pass/${await hashOf(saved.secret)}`) throw new Error('Your saved secret changed. Nothing was bought. Close this and try again.');
  if (ranOut(p, n, -60_000)) throw new Error('This price has timed out. Nothing was bought. Press Try again.');
  const { secret } = saved, payment: Payment = { offer: p.offer, skew: p.skew, payer: p.from, digests: [] };
  const change = (to: Payment | null) => (all: Payment[]) => [...all.filter((x) => !same(x, payment)), ...(to ? [to] : [])];
  try {
    const bytes = await (p.build ?? buildBuyBytes)(p.from, p.offer, p.topUp);
    const digestOf = p.digestOf ?? (await import('@mysten/sui/transactions')).TransactionDataBuilder.getDigestFromBytes;
    payment.digests = [digestOf(bytes)];
    update(n.store, secret, (all) => {
      if (all.some((x) => !x.aside && !ranOut(x, n, 120_000))) throw new Error('Another purchase is open in this browser. Close this and try again.');
      return change(payment)(all);
    }, NOT_SAVED);
    try {
      const { digest } = await signAndConfirm(bytes, async (b) => {
        const r = await p.signAndExecute(b);
        // A wallet can rebuild the payment, which changes its digest.
        if (r.digest && !payment.digests.includes(r.digest)) { payment.digests = [r.digest, ...payment.digests]; tidy(n.store, secret, change(payment)); }
        return r;
      }, { lookup: n.lookup, digestOf, intervalMs: n.waitMs });
      payment.digests = [digest, ...payment.digests.filter((d) => d !== digest)];
    } catch (e) {
      // Some wallets report a cancel after sending, so even that is kept until the offer has run out.
      if (isCancelled(e)) tidy(n.store, secret, change({ ...payment, aside: 'cancelled' }));
      else if (!(e instanceof NotConfirmedError)) tidy(n.store, secret, change(null)); // Sui says it failed
      throw e;
    }
  } catch (e) {
    if (e instanceof NotConfirmedError || isCancelled(e)) throw e;
    throw new Error(/InsufficientCoinBalance/i.test(String(e)) ? 'This wallet doesn\u2019t have enough for this. Nothing was bought.' : explainSuiBurnError(e, p.topUp));
  }
  const c = await claim(payment, payment.digests[0]!, n);
  if ('pass' in c) { tidy(n.store, secret, change(null)); return c.pass; }
  if ('later' in c) throw new Error(LATER);
  tidy(n.store, secret, change({ ...payment, aside: 'refused' }));
  throw refusal(c.refused, payment.digests[0]!);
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
      <div style="font-size:.85rem;color:#8f9bb0;margin-bottom:12px">Pay once on Sui. Good for 30 days. No account, no API key. Your calls are kept in this browser until you copy the secret.</div>
      <div id="ski-bc-have" style="margin-bottom:12px"></div>
      <div style="font-size:.85rem;color:#8f9bb0">From</div>
      <div style="font:.78rem ui-monospace,monospace;color:#8f9bb0;word-break:break-all;margin-bottom:12px">${esc(o.from)}</div>
      <div id="ski-bc-status" role="status" style="font-size:.85rem;min-height:1.3em;margin-bottom:12px"></div>
      <button type="button" id="ski-bc-details" hidden style="${btn};margin-bottom:12px">Copy payment details</button>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button type="button" id="ski-bc-close" style="${btn}">Close</button>
        <button type="button" id="ski-bc-buy" disabled style="padding:10px 18px;border-radius:10px;border:0;background:#2f855a;color:#fff;font-weight:700;cursor:pointer;opacity:.5">Buy 100 calls</button>
      </div>
    </div>`;
  document.body.appendChild(wrap);
  const $ = (id: string) => wrap.querySelector(`#${id}`) as HTMLElement;
  const buyBtn = $('ski-bc-buy') as HTMLButtonElement;
  let busy = false, signing = false;
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  const close = () => { if (!signing) { document.removeEventListener('keydown', onKey); wrap.remove(); } };
  document.addEventListener('keydown', onKey);
  $('ski-bc-close').addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });

  const say = (text: string, color = '#8f9bb0') => { $('ski-bc-status').textContent = text; $('ski-bc-status').style.color = color; };
  const button = (text: string, on: boolean) => { buyBtn.textContent = text; buyBtn.disabled = !on; buyBtn.style.opacity = on ? '1' : '.5'; };
  const copy = async (el: HTMLElement, text: string) => {
    const label = (el.dataset.label ??= el.textContent ?? '');
    try { await navigator.clipboard.writeText(text); el.textContent = 'Copied'; setTimeout(() => { el.textContent = label; }, 1_500); }
    catch { window.prompt('Copy this and keep it private', text); }
  };
  $('ski-bc-details').addEventListener('click', () => {
    let details = '';
    try { details = paymentDetails(n.store) ?? ''; } catch { /* unreadable storage */ }
    if (details) void copy($('ski-bc-details'), details);
  });
  const showDetails = () => { try { $('ski-bc-details').hidden = !paymentDetails(n.store); } catch { /* the message says it */ } };
  const problem = (e: unknown) => say(e instanceof Error ? e.message : String(e), '#f87171');

  /** What this browser already owns. The secret stays hidden until asked for: people share screens. */
  const showPass = (b: Balance, knownSecret?: string) => {
    let secret = knownSecret ?? '';
    if (!secret) {
      try { secret = readSaved(n.store)?.secret ?? ''; } catch { /* display balance without throwing */ }
    }
    const actions = secret
      ? `<div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" data-copy="secret" style="${btn}">Copy secret</button><button type="button" data-copy="curl" style="${btn}">Copy example command</button></div>`
      : '';
    $('ski-bc-have').innerHTML = `<div style="border:1px solid rgba(125,211,168,.4);border-radius:12px;padding:12px">
      <div style="font-weight:700;color:#7dd3a8">${Number(b.callsLeft)} calls ready</div>
      <div style="font-size:.85rem;color:#8f9bb0;margin-bottom:8px">Until ${esc(new Date(b.expiresAt).toLocaleDateString())}. Save your secret somewhere safe: it can\u2019t be recovered, and anyone who has it can use your calls.</div>
      ${actions}</div>`;
    if (secret) {
      for (const el of $('ski-bc-have').querySelectorAll<HTMLButtonElement>('[data-copy]')) el.addEventListener('click', () => void copy(el, el.dataset.copy === 'curl' ? curlFor(secret, n.origin) : secret));
    }
  };

  let next: () => Promise<void>;
  const run = async (f: () => Promise<void>) => { busy = true; try { await f(); } catch (e) { problem(e); } finally { busy = false; showDetails(); } };
  const checkAgain = async () => { button('Checking\u2026', false); try { await prepare(); } catch (e) { button('Check again', true); next = checkAgain; throw e; } };

  const prepare = async () => {
    say('Checking the price\u2026');
    const finished = await resume(n);
    const have = finished ?? await balance(n);
    if (have) showPass(have);
    if (finished) { say('Your last purchase is finished.', '#7dd3a8'); button('Buy 100 more', true); next = checkAgain; return; }
    const offered = await getOffer(o.from, n), topUp = await o.planTopUp(PRICE_MICRO);
    const secretAtOffer = readSaved(n.store)?.secret;
    say(topUp ? `You have ${Number(topUp.haveMicro) / 1e6} USDC, so up to ${Number(topUp.suiMist) / 1e9} SUI is converted to cover it. Any change stays in your wallet.` : 'The Sui network fee needs a little SUI, usually less than a cent.');
    button(have ? 'Buy 100 more' : 'Buy 100 calls', true);
    next = async () => {
      button('Confirm in your wallet', false);
      say('Approve the payment, and keep this open until your calls appear.');
      signing = true;
      try {
        showPass(await buy({ ...offered, from: o.from, topUp, signAndExecute: o.signAndExecute }, n), secretAtOffer);
        say('Paid. Your calls are ready.', '#7dd3a8');
        button('Buy 100 more', true);
      } catch (e) {
        let hasOpen = true;
        try { hasOpen = Boolean(readSaved(n.store)?.payments.some((x) => !x.aside)); } catch { /* default to Check again */ }
        button(hasOpen ? 'Check again' : 'Try again', true);
        next = checkAgain;
        throw isCancelled(e) ? new Error('Cancelled in your wallet. Nothing was bought.') : e;
      } finally { signing = false; }
      next = checkAgain;
    };
  };
  buyBtn.addEventListener('click', () => { if (!busy) void run(next); });
  void run(checkAgain);
}
