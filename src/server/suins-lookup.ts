// SuiNS lookup for the ENS gateway's fallback: `{label}.passki.eth` resolves
// from `{label}.sui` when nobody has registered a record, and the SuiNS owner
// always wins over a conflicting claim.

import { SuiGraphQLClient } from '@mysten/sui/graphql';
import { isBrandReserved } from './reserved-names.js';
import { SuinsClient } from '@mysten/suins';

const GQL_URL = 'https://graphql.mainnet.sui.io/graphql';
const CACHE_TTL_SEC = 60;

export interface SuinsName {
  /** Address `{label}.sui` points at (its target), if set. */
  target: string | null;
  /** Address holding the registration NFT (kiosk owners walked up). */
  owner: string | null;
}

const norm = (a: string | null | undefined): string | null => {
  if (!a) return null;
  const hex = a.toLowerCase().replace(/^0x/, '');
  return /^[0-9a-f]{1,64}$/.test(hex) ? `0x${hex.padStart(64, '0')}` : null;
};

/** True when `addr` is the SuiNS target or NFT owner of the name. */
export function isSuinsHolder(name: SuinsName, addr: string | null | undefined): boolean {
  const a = norm(addr);
  return !!a && (a === name.target || a === name.owner);
}

async function nftOwner(nftId: string): Promise<string | null> {
  const res = await fetch(GQL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: `query($id: SuiAddress!) { object(address: $id) { owner { ... on AddressOwner { address { address } } ... on ObjectOwner { address { address asObject { owner { ... on AddressOwner { address { address } } } } } } } } }`,
      variables: { id: nftId },
    }),
  });
  const j = await res.json() as { data?: { object?: { owner?: { address?: { address?: string; asObject?: { owner?: { address?: { address?: string } } } } } } } };
  const o = j?.data?.object?.owner?.address;
  return norm(o?.asObject?.owner?.address?.address ?? o?.address ?? null);
}

async function lookupUncached(label: string): Promise<SuinsName | null> {
  const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
  const suins = new SuinsClient({ client: transport as never, network: 'mainnet' });
  const rec = await suins.getNameRecord(`${label}.sui`);
  if (!rec) return null;
  // Expired names belong to nobody; they can't win over a claim.
  if (rec.expirationTimestampMs && Number(rec.expirationTimestampMs) < Date.now()) return null;
  const owner = rec.nftId ? await nftOwner(rec.nftId).catch(() => null) : null;
  const target = norm(rec.targetAddress ?? null);
  if (!target && !owner) return null;
  return { target, owner };
}

const GRACE_MS = 30 * 24 * 60 * 60 * 1000;

type NameRecord = { expirationTimestampMs?: number | string | null } | null;
async function fetchNameRecord(label: string): Promise<NameRecord> {
  const transport = new SuiGraphQLClient({ url: GQL_URL, network: 'mainnet' });
  return await new SuinsClient({ client: transport as never, network: 'mainnet' }).getNameRecord(`${label}.sui`) as NameRecord;
}

/** True unless `{label}.sui` can be registered now. Throws when SuiNS can't be read: never guess "available". */
export async function isNameTaken(label: string, getRecord = fetchNameRecord): Promise<boolean> {
  let rec: NameRecord;
  try {
    rec = await getRecord(label);
  } catch (err) {
    if ((err as { code?: string })?.code === 'notFound') return false; // nobody has registered it
    throw err;
  }
  if (!rec) return false;
  return !rec.expirationTimestampMs || Number(rec.expirationTimestampMs) + GRACE_MS > Date.now();
}

/** `{label}.sui` target + owner, or null if unregistered or expired. Edge-cached 60 s. */
export async function lookupSuinsName(label: string): Promise<SuinsName | null> {
  const bare = label.toLowerCase();
  if (!/^[a-z0-9-]{3,63}$/.test(bare)) return null;
  // Buying brave.sui doesn't make you Brave: brand labels never inherit a passki name from SuiNS.
  if (isBrandReserved(bare)) return null;
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = cache ? new Request(`https://cache.internal/suins-lookup/${bare}`) : null;
  if (cache && key) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) return await hit.json() as SuinsName | null;
  }
  let out: SuinsName | null = null;
  try { out = await lookupUncached(bare); } catch { return null; } // don't cache errors
  if (cache && key) {
    await cache.put(key, new Response(JSON.stringify(out), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_TTL_SEC}` },
    })).catch(() => {});
  }
  return out;
}
