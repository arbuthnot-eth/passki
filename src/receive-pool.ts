/**
 * Private receiving — a pool of post-quantum receive addresses derived from the same
 * passkey PRF secret as the main Passki PQ wallet. One fingerprint derives the whole
 * batch; nothing is stored; the server only ever sees public addresses.
 *
 * These addresses never need SUI: stables arrive and leave via Sui's fee-free
 * transfers, so no gas top-up ever links them to each other or to the main wallet.
 */
import { deriveMlDsa65Keypair } from './sui-pq.js';

export const POOL_BATCH = 20;
export const POOL_REFILL_AT = 5;
const RECEIVE_INFO = 'passki/sui-mldsa65/v1/receive/';
const HKDF_SALT = 'passki-sui-pq';

export interface PoolEntry { index: number; address: string }

/** 32-byte ML-DSA-65 seed for receive address `index` (HKDF-SHA-256, distinct info per index). */
export async function deriveReceiveSeed(prfOutput: Uint8Array, index: number): Promise<Uint8Array> {
  if (!Number.isInteger(index) || index < 0) throw new Error('Invalid receive index');
  const ikm = await crypto.subtle.importKey('raw', prfOutput as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode(HKDF_SALT), info: new TextEncoder().encode(RECEIVE_INFO + index) },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

/** Run `fn` with the keypair for receive address `index`; key material is wiped afterwards. */
export async function withReceiveKeypair<T>(
  prfOutput: Uint8Array,
  index: number,
  fn: (kp: ReturnType<typeof deriveMlDsa65Keypair>) => T | Promise<T>,
): Promise<T> {
  const seed = await deriveReceiveSeed(prfOutput, index);
  const kp = deriveMlDsa65Keypair(seed);
  seed.fill(0);
  try { return await fn(kp); } finally { kp.wipe(); }
}

export async function receiveAddressesFromPrf(prfOutput: Uint8Array, from: number, count: number): Promise<PoolEntry[]> {
  const out: PoolEntry[] = [];
  for (let i = from; i < from + count; i++) {
    out.push({ index: i, address: await withReceiveKeypair(prfOutput, i, (kp) => kp.address.toLowerCase()) });
  }
  return out;
}

/** SHA-256 over `index:address` lines — commits the signature to the exact pool. */
export async function poolDigest(entries: PoolEntry[]): Promise<string> {
  const text = entries.map((e) => `${e.index}:${e.address.toLowerCase()}`).join('\n');
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Message the owner's main wallet signs to publish (or refill) its receive pool. */
export async function buildReceivePoolMessage(p: { fullName: string; ownerSui: string; entries: PoolEntry[]; timestamp: number }): Promise<string> {
  const idx = p.entries.map((e) => e.index);
  return [
    'Passki Private Receiving',
    `Name: ${p.fullName.toLowerCase()}`,
    `Owner: ${p.ownerSui.toLowerCase()}`,
    `Range: ${Math.min(...idx)}-${Math.max(...idx)}`,
    `Pool: sha256:${await poolDigest(p.entries)}`,
    `Timestamp: ${p.timestamp}`,
  ].join('\n');
}

/**
 * Pick which receive addresses pay `amount`: one address if any covers it (the smallest
 * that does, so big balances stay intact), otherwise the fewest, largest first. Parts
 * below `min` (the fee-free minimum) are never produced.
 */
export function pickPoolSources(
  balances: { address: string; amount: bigint }[],
  amount: bigint,
  min = 0n,
): { address: string; amount: bigint }[] | null {
  const usable = balances.filter((b) => b.amount > 0n && b.amount >= min);
  const asc = (a: { amount: bigint }, b: { amount: bigint }) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0);
  const covers = usable.filter((b) => b.amount >= amount).sort(asc);
  // Never strand dust: a remainder below `min` can only move with paid gas (SUI).
  const clean = (b: { amount: bigint }) => b.amount === amount || b.amount - amount >= min;
  const single = covers.find(clean) ?? covers[0];
  if (single) return [{ address: single.address, amount }];
  const parts: { address: string; amount: bigint }[] = [];
  let left = amount;
  for (const b of [...usable].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0))) {
    if (left <= 0n) break;
    let take = b.amount < left ? b.amount : left;
    const rest = left - take;
    if (rest > 0n && rest < min) take = left - min; // leave a sendable remainder
    if (take < min || take <= 0n) continue;
    parts.push({ address: b.address, amount: take });
    left -= take;
  }
  return left === 0n ? parts : null;
}
