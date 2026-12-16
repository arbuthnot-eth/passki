/**
 * Client-side Multi-Login Aliasing & Relinquish Control PTB Builder
 *
 * Scans a connected Sui address for:
 *   - IKA `DWalletCap` objects (transfers permanent ETH/Base/BTC/SOL/SUI custody!)
 *   - SuiNS `SuinsRegistration` NFTs & `SubnameCap`s
 *   - Fungible Coin objects (USDC, NS, WAL, DEEP, IKA, etc.)
 *   - SUI gas balance (sweeps 100% of remaining SUI after gas via `tx.gas`)
 *
 * Builds ONE atomic Sui PTB via `grpcClient` (Protocol 145+ safe) to hand off
 * all assets & capabilities to a fresh Sui key (WaaP or PQ ML-DSA-65 Passkey),
 * and syncs with `/api/alias/*` (`PasskiX402Hub` SQLite alias registry).
 */

import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { GQL_URL, grpcClient } from '../rpc.js';
import { isRetiredCoin } from './retired-coins.js';

export interface RelinquishObjectItem {
  objectId: string;
  type: string;
  label: string;
  category: 'dwallet_cap' | 'suins_nft' | 'subname_cap' | 'coin';
}

export interface RelinquishInventory {
  owner: string;
  dwalletCaps: RelinquishObjectItem[];
  suinsNfts: RelinquishObjectItem[];
  subnameCaps: RelinquishObjectItem[];
  otherCoins: RelinquishObjectItem[];
  suiCoinCount: number;
  suiBalanceMist: bigint;
}

export interface AliasVaultApiRecord {
  vaultId: string;
  primaryAddress: string;
  ensName: string | null;
  onChainVaultId: string | null;
  ikaAddresses: {
    eth?: string;
    base?: string;
    sol?: string;
    btc?: string;
    sui?: string;
  };
  aliases: Array<{
    address: string;
    provider: string;
    label: string;
    addedAt: number;
  }>;
  epoch: number;
  lastRelinquishDigest: string | null;
  /** Ika user-share handoffs for linked logins (multi-login dWallet access). */
  shareHandoffs?: import('./ika-share-handoff.js').ShareHandoffView[];
}

const SUINS_REG_FRAGMENT = '::suins_registration::SuinsRegistration';
const SUBNAME_CAP_FRAGMENT = '::subdomains::SubnameCap';
const DWALLET_CAP_FRAGMENT = '::dwallet_cap::DWalletCap';
const SUI_COIN_TYPE = '0x2::coin::Coin<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI>';
const SUI_COIN_SHORT = '0x2::coin::Coin<0x2::sui::SUI>';

/** Scan all transferable DWalletCaps, SuiNS NFTs, SubnameCaps, Coins, and SUI owned by `rawAddress`. */
export async function scanRelinquishInventory(rawAddress: string): Promise<RelinquishInventory> {
  const owner = normalizeSuiAddress(rawAddress);
  const dwalletCaps: RelinquishObjectItem[] = [];
  const suinsNfts: RelinquishObjectItem[] = [];
  const subnameCaps: RelinquishObjectItem[] = [];
  const otherCoins: RelinquishObjectItem[] = [];
  let suiCoinCount = 0;
  let suiBalanceMist = 0n;

  let cursor: string | null = null;
  let pages = 0;
  do {
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `
          query($owner: SuiAddress!, $after: String) {
            address(address: $owner) {
              objects(first: 50, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  address
                  asMoveObject {
                    contents {
                      type { repr }
                      json
                    }
                  }
                }
              }
            }
          }
        `,
        variables: { owner, after: cursor },
      }),
    });
    if (!res.ok) throw new Error(`Sui GraphQL HTTP ${res.status}`);
    const j = (await res.json()) as {
      data?: {
        address?: {
          objects?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<{
              address?: string;
              asMoveObject?: {
                contents?: {
                  type?: { repr?: string };
                  json?: Record<string, unknown>;
                };
              };
            }>;
          };
        };
      };
    };
    const objConn = j.data?.address?.objects;
    for (const node of objConn?.nodes ?? []) {
      const id = node.address;
      const typeRepr = node.asMoveObject?.contents?.type?.repr || '';
      const json = node.asMoveObject?.contents?.json || {};
      if (!id || !typeRepr) continue;

      if (typeRepr === SUI_COIN_TYPE || typeRepr === SUI_COIN_SHORT || typeRepr.endsWith('::sui::SUI>')) {
        suiCoinCount += 1;
        try {
          suiBalanceMist += BigInt(String(json.balance ?? '0'));
        } catch {}
        continue;
      }
      if (typeRepr.includes(DWALLET_CAP_FRAGMENT)) {
        dwalletCaps.push({
          objectId: id,
          type: typeRepr,
          label: `DWalletCap (${id.slice(0, 8)}…)`,
          category: 'dwallet_cap',
        });
      } else if (typeRepr.includes(SUINS_REG_FRAGMENT)) {
        const domainName = typeof json.domain_name === 'string' ? json.domain_name : id.slice(0, 10);
        suinsNfts.push({
          objectId: id,
          type: typeRepr,
          label: domainName,
          category: 'suins_nft',
        });
      } else if (typeRepr.includes(SUBNAME_CAP_FRAGMENT)) {
        subnameCaps.push({
          objectId: id,
          type: typeRepr,
          label: `SubnameCap (${id.slice(0, 8)}…)`,
          category: 'subname_cap',
        });
      } else if (typeRepr.startsWith('0x2::coin::Coin<') || typeRepr.includes('::coin::Coin<')) {
        const inner = typeRepr.match(/Coin<([^>]+)>/)?.[1] || typeRepr;
        const sym = inner.split('::').pop() || 'COIN';
        if (isRetiredCoin(inner)) continue;
        otherCoins.push({
          objectId: id,
          type: typeRepr,
          label: sym,
          category: 'coin',
        });
      }
    }
    cursor = objConn?.pageInfo?.hasNextPage ? (objConn.pageInfo.endCursor ?? null) : null;
    pages += 1;
  } while (cursor && pages < 6);

  return {
    owner,
    dwalletCaps,
    suinsNfts,
    subnameCaps,
    otherCoins,
    suiCoinCount,
    suiBalanceMist,
  };
}

/**
 * Build an atomic Sui PTB transferring ALL DWalletCaps, SuiNS NFTs, SubnameCaps,
 * non-SUI coins, and remaining SUI (via `tx.gas`) to `newOwnerRaw`.
 * Capped at 120 objects per PTB to stay well under Sui's max input-object limit.
 */
export async function buildRelinquishSweepTx(
  senderRaw: string,
  newOwnerRaw: string,
  inventory: RelinquishInventory,
  sweepRemainingSui = true,
): Promise<{ txBytes: Uint8Array; tx: Transaction; transferredCount: number }> {
  const sender = normalizeSuiAddress(senderRaw);
  const newOwner = normalizeSuiAddress(newOwnerRaw);
  if (sender === newOwner) {
    throw new Error('New owner address must be different from the current wallet');
  }

  const ordered = [
    ...inventory.dwalletCaps,
    ...inventory.suinsNfts,
    ...inventory.subnameCaps,
    ...inventory.otherCoins,
  ].slice(0, 120);

  const tx = new Transaction();
  tx.setSender(sender);

  if (ordered.length > 0) {
    const refs = ordered.map((item) => tx.object(item.objectId));
    tx.transferObjects(refs, tx.pure.address(newOwner));
  }

  if (sweepRemainingSui && inventory.suiBalanceMist > 25_000_000n) {
    // Transferring `tx.gas` as the final command sweeps 100% of remaining SUI
    // after gas deduction cleanly to the new owner with zero dust left behind.
    tx.transferObjects([tx.gas], tx.pure.address(newOwner));
  } else if (ordered.length === 0) {
    throw new Error('No transferable DWalletCaps, SuiNS NFTs, coins, or sweepable SUI found');
  }

  const txBytes = (await tx.build({ client: grpcClient as never })) as Uint8Array & { tx?: Transaction };
  txBytes.tx = tx;
  return { txBytes, tx, transferredCount: ordered.length };
}

export function buildClientAliasActionMsg(params: {
  action: 'link' | 'revoke' | 'relinquish' | 'share-key' | 'share-reencrypt' | 'share-accept';
  actorAddress: string;
  targetAddress: string;
  timestamp: number;
  provider?: string;
  sweepDigest?: string;
  curve?: string;
  dwalletId?: string;
  shareId?: string;
}): string {
  const actor = normalizeSuiAddress(params.actorAddress).toLowerCase();
  const target = normalizeSuiAddress(params.targetAddress).toLowerCase();
  const lines = [
    `Passki Alias ${params.action}`,
    `Actor: ${actor}`,
    `Target: ${target}`,
    `Timestamp: ${params.timestamp}`,
  ];
  if (params.provider) {
    const clean = params.provider.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32) || 'passki';
    lines.push(`Provider: ${clean}`);
  }
  if (params.sweepDigest) lines.push(`SweepDigest: ${params.sweepDigest.trim()}`);
  if (params.curve) lines.push(`Curve: ${params.curve.trim().toLowerCase()}`);
  if (params.dwalletId) lines.push(`DWallet: ${params.dwalletId.trim().toLowerCase()}`);
  if (params.shareId) lines.push(`Share: ${params.shareId.trim().toLowerCase()}`);
  return lines.join('\n');
}

export async function fetchAliasVault(address: string): Promise<AliasVaultApiRecord | null> {
  try {
    const res = await fetch(`/api/alias/resolve/${encodeURIComponent(address)}`);
    if (!res.ok) return null;
    const j = (await res.json()) as { ok?: boolean; alias?: AliasVaultApiRecord | null; vault?: AliasVaultApiRecord | null };
    return j.ok ? (j.alias ?? j.vault ?? null) : null;
  } catch {
    return null;
  }
}
