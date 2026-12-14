/**
 * Make an existing Sui address post-quantum via Sui's native address aliases
 * (0x2::address_alias, mainnet protocol 145, `address_aliases` + `mldsa65_auth` on).
 *
 *   enable(&mut AddressAliasState @0xa)   → creates AddressAliases {aliases: [you]}, owned by you
 *   add(&mut AddressAliases, pqAddress)   → transactions signed by the ML-DSA-65 key may use
 *                                            YOUR address as sender (validators look the list up)
 *
 * The address, its coins, NFTs and names never move. Removing the classical key from the
 * list is a separate, deliberate step and is not done here.
 */
import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { deriveObjectID, normalizeSuiAddress } from '@mysten/sui/utils';

export const ADDRESS_ALIAS_STATE_ID = '0xa';
export const MAX_ADDRESS_ALIASES = 8;
const GQL = 'https://graphql.mainnet.sui.io/graphql';

/** The AddressAliases object id for `owner` (derived from @0xa + AliasKey(owner)). */
export function aliasObjectId(owner: string): string {
  return deriveObjectID(ADDRESS_ALIAS_STATE_ID, '0x2::address_alias::AliasKey', bcs.Address.serialize(normalizeSuiAddress(owner)).toBytes());
}

export type AliasStatus = { objectId: string; enabled: boolean; aliases: string[] };

export async function fetchAliasStatus(owner: string, fetchImpl: typeof fetch = fetch): Promise<AliasStatus> {
  const objectId = aliasObjectId(owner);
  const res = await fetchImpl(GQL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: `{ object(address:"${objectId}"){ asMoveObject{ contents{ json } } } }` }),
  });
  const j = (await res.json()) as { data?: { object?: { asMoveObject?: { contents?: { json?: { aliases?: { contents?: string[] } } } } } | null } };
  const obj = j.data?.object;
  if (!obj) return { objectId, enabled: false, aliases: [] };
  const aliases = (obj.asMoveObject?.contents?.json?.aliases?.contents ?? []).map((a) => normalizeSuiAddress(a));
  return { objectId, enabled: true, aliases };
}

export function buildEnableAliasesTx(sender: string): Transaction {
  const tx = new Transaction();
  tx.setSender(normalizeSuiAddress(sender));
  tx.moveCall({ target: '0x2::address_alias::enable', arguments: [tx.object(ADDRESS_ALIAS_STATE_ID)] });
  return tx;
}

export function buildAddAliasTx(sender: string, pqAddress: string): Transaction {
  const tx = new Transaction();
  tx.setSender(normalizeSuiAddress(sender));
  tx.moveCall({
    target: '0x2::address_alias::add',
    arguments: [tx.object(aliasObjectId(sender)), tx.pure.address(normalizeSuiAddress(pqAddress))],
  });
  return tx;
}

/** Stop `alias` from signing as `sender` (0x2::address_alias::remove). Use when revoking a linked login. */
export function buildRemoveAliasTx(sender: string, alias: string): Transaction {
  const tx = new Transaction();
  tx.setSender(normalizeSuiAddress(sender));
  tx.moveCall({
    target: '0x2::address_alias::remove',
    arguments: [tx.object(aliasObjectId(sender)), tx.pure.address(normalizeSuiAddress(alias))],
  });
  return tx;
}

/** Smallest real proof: the PQ key signs a tx whose SENDER is the classical address (1 MIST to self). */
export function buildPqAliasProofTx(sender: string): Transaction {
  const tx = new Transaction();
  const me = normalizeSuiAddress(sender);
  tx.setSender(me);
  const [c] = tx.splitCoins(tx.gas, [1]);
  tx.transferObjects([c], me);
  return tx;
}
