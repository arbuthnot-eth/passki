/**
 * Private receiving, wallet side. One fingerprint derives a batch of post-quantum
 * receive addresses and publishes them (public addresses only, owner-signed). Payers of
 * `you.passki.eth` each get a different one. Spending signs straight from those
 * addresses with fee-free USDC transfers, so they never need SUI and nothing ever
 * funds them from a common source.
 */
import {
  POOL_BATCH,
  POOL_REFILL_AT,
  buildReceivePoolMessage,
  pickPoolSources,
  receiveAddressesFromPrf,
  withReceiveKeypair,
  type PoolEntry,
} from '../receive-pool.js';
import { signSuiPersonalMessageMlDsa65, signSuiTransactionMlDsa65, type MlDsa65KeypairMaterial } from '../sui-pq.js';
import { GASLESS_USDC_TYPE, MIN_GASLESS_AMOUNT } from '../gasless-send.js';

export interface StoredPool { ensName: string; entries: PoolEntry[] }
export type PasskeySecret = { prf: Uint8Array; main: MlDsa65KeypairMaterial };
export type WithSecret = <T>(fn: (s: PasskeySecret) => Promise<T>) => Promise<T>;
type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const key = (owner: string) => `ski:receive-pool:${owner.toLowerCase()}`;

export function loadPool(storage: KV, owner: string): StoredPool | null {
  try {
    const p = JSON.parse(storage.getItem(key(owner)) || 'null') as StoredPool | null;
    return p && Array.isArray(p.entries) && p.entries.length > 0 ? p : null;
  } catch { return null; }
}

function savePool(storage: KV, owner: string, pool: StoredPool): void {
  try { storage.setItem(key(owner), JSON.stringify(pool)); } catch {}
}

/** Turn on (or refill) private receiving. Exactly one passkey prompt. */
export async function enablePrivateReceiving(o: {
  owner: string;
  ensName: string;
  withSecret: WithSecret;
  fetch?: typeof fetch;
  storage: KV;
  now?: () => number;
}): Promise<{ unused: number; total: number }> {
  const f = o.fetch ?? fetch;
  const fullName = o.ensName.toLowerCase();
  const dot = fullName.indexOf('.');
  if (dot <= 0) throw new Error('Claim a .passki.eth name first');
  const existing = loadPool(o.storage, o.owner);
  const from = existing && existing.ensName === fullName ? Math.max(...existing.entries.map((e) => e.index)) + 1 : 0;
  const timestamp = (o.now ?? Date.now)();
  const { entries, signature } = await o.withSecret(async ({ prf, main }) => {
    const entries = await receiveAddressesFromPrf(prf, from, POOL_BATCH);
    const msg = await buildReceivePoolMessage({ fullName, ownerSui: o.owner, entries, timestamp });
    const { signature } = signSuiPersonalMessageMlDsa65(new TextEncoder().encode(msg), main.secretKey, main.publicKey);
    return { entries, signature };
  });
  const res = await f('/api/ens/receive-pool', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: fullName.slice(0, dot), parent: fullName.slice(dot + 1), ownerSui: o.owner.toLowerCase(), entries, timestamp, signature }),
  });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; unused?: number; total?: number };
  if (!res.ok || !j.ok) throw new Error(j.error || 'Could not turn on private receiving');
  const prior = existing && existing.ensName === fullName ? existing.entries : [];
  savePool(o.storage, o.owner, { ensName: fullName, entries: [...prior, ...entries] });
  return { unused: Number(j.unused ?? entries.length), total: Number(j.total ?? entries.length) };
}

/** Which receive addresses pay `amount` USDC (fee-free minimum respected). */
export function planPrivateSend(
  pool: StoredPool,
  balances: { address: string; amount: bigint }[],
  amount: bigint,
): { index: number; address: string; amount: bigint }[] | null {
  const parts = pickPoolSources(balances, amount, MIN_GASLESS_AMOUNT);
  if (!parts) return null;
  return parts.map((p) => ({ ...p, index: pool.entries.find((e) => e.address === p.address)!.index }));
}

export async function poolUsdcBalances(pool: StoredPool): Promise<{ address: string; amount: bigint }[]> {
  const { grpcClient } = await import('../rpc.js');
  return Promise.all(pool.entries.map(async (e) => {
    const r = await grpcClient.core.getBalance({ owner: e.address, coinType: GASLESS_USDC_TYPE }).catch(() => null);
    return { address: e.address, amount: BigInt(r?.balance?.balance ?? 0) };
  }));
}

/** Pay `to` from the private addresses: build every transfer first, then one passkey prompt signs them all. */
export async function sendPrivately(o: { owner: string; to: string; amount: bigint; withSecret: WithSecret; storage: KV }): Promise<string[]> {
  const pool = loadPool(o.storage, o.owner);
  if (!pool) throw new Error('Private receiving is off');
  const plan = planPrivateSend(pool, await poolUsdcBalances(pool), o.amount);
  if (!plan) throw new Error('Not enough USDC in your private addresses');
  const { grpcClient, raceExecuteTransaction } = await import('../rpc.js');
  const { buildGaslessStableSendTx } = await import('../gasless-send.js');
  const built = await Promise.all(plan.map(async (p) => ({ ...p, bytes: await buildGaslessStableSendTx(p.address, o.to, GASLESS_USDC_TYPE, p.amount, grpcClient) })));
  const signed = await o.withSecret(async ({ prf }) => Promise.all(built.map((b) =>
    withReceiveKeypair(prf, b.index, (kp) => {
      if (kp.address.toLowerCase() !== b.address) throw new Error('Receive address does not match this passkey');
      return signSuiTransactionMlDsa65(b.bytes, kp.secretKey, kp.publicKey).signature;
    }).then((signature) => ({ bytes: b.bytes, signature })),
  )));
  const digests: string[] = [];
  for (const s of signed) digests.push((await raceExecuteTransaction(s.bytes, [s.signature])).digest);
  return digests;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Small panel under LOCKIN on a Passki PQ wallet. */
export function mountPrivateReceive(el: HTMLElement, o: { owner: string; ensName: string; withSecret: WithSecret; toast: (m: string) => void }): void {
  const storage = localStorage;
  const render = async () => {
    const pool = loadPool(storage, o.owner);
    if (!o.ensName) {
      el.innerHTML = `<div class="ski-pr"><span class="ski-pr-t">Private receiving</span><span class="ski-pr-s">Claim your .passki.eth name to turn it on</span></div>`;
      return;
    }
    if (!pool || pool.ensName !== o.ensName.toLowerCase()) {
      el.innerHTML = `<div class="ski-pr"><span class="ski-pr-t">Private receiving</span><span class="ski-pr-s">Every payer gets a different address</span><button type="button" class="ski-pr-btn" data-pr-on>Turn on</button></div>`;
      return;
    }
    el.innerHTML = `<div class="ski-pr"><span class="ski-pr-t">Private receiving · on</span><span class="ski-pr-s" data-pr-bal>${pool.entries.length} private addresses</span></div>`;
    const bals = await poolUsdcBalances(pool).catch(() => null);
    if (!bals || !el.isConnected) return;
    const total = bals.reduce((a, b) => a + b.amount, 0n);
    const used = bals.filter((b) => b.amount > 0n).length;
    const refill = pool.entries.length - used <= POOL_REFILL_AT;
    el.innerHTML = `<div class="ski-pr"><span class="ski-pr-t">Private receiving · on</span>
      <span class="ski-pr-s">$${esc((Number(total) / 1e6).toFixed(2))} USDC across ${used} of ${pool.entries.length} private addresses</span>
      ${total > 0n ? `<form class="ski-pr-send" data-pr-send><input name="to" placeholder="name or 0x…" aria-label="Send to" autocomplete="off"><input name="amt" inputmode="decimal" placeholder="USDC" aria-label="Amount in USDC"><button type="submit" class="ski-pr-btn">Send</button></form>` : ''}
      ${refill ? `<button type="button" class="ski-pr-btn" data-pr-on>Add 20 more</button>` : ''}</div>`;
  };
  el.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement).closest('[data-pr-on]') as HTMLButtonElement | null;
    if (!btn) return;
    btn.disabled = true;
    try {
      const r = await enablePrivateReceiving({ owner: o.owner, ensName: o.ensName, withSecret: o.withSecret, storage });
      o.toast(`Private receiving on — ${r.unused} fresh addresses ready`);
    } catch (err) {
      o.toast(err instanceof Error ? err.message : 'Could not turn on private receiving');
    }
    void render();
  });
  el.addEventListener('submit', async (ev) => {
    const form = (ev.target as HTMLElement).closest('[data-pr-send]') as HTMLFormElement | null;
    if (!form) return;
    ev.preventDefault();
    const fd = new FormData(form);
    try {
      const { resolveSendTarget, toBaseUnits } = await import('./send-intent.js');
      const amount = toBaseUnits(String(fd.get('amt') || '').trim(), 6);
      if (!amount || amount < MIN_GASLESS_AMOUNT) throw new Error('Enter at least 0.01 USDC');
      const { address } = await resolveSendTarget(String(fd.get('to') || '').trim());
      const digests = await sendPrivately({ owner: o.owner, to: address, amount, withSecret: o.withSecret, storage });
      o.toast(`Sent privately (${digests.length} transfer${digests.length > 1 ? 's' : ''}, $0 fees)`);
    } catch (err) {
      o.toast(err instanceof Error ? err.message : 'Private send failed');
    }
    void render();
  });
  void render();
}
