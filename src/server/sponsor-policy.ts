/**
 * What ultron will co-sign as gas sponsor on /api/sponsor-gas.
 *
 * A sponsor signature authorizes the whole transaction to spend the gas
 * coin, and if ultron were the sender, everything ultron owns. So before
 * signing we decode the bytes and require:
 *
 *   1. sender is set and is NOT ultron
 *   2. gas owner IS ultron (otherwise the signature has no business here)
 *   3. gas budget ≤ MAX_SPONSOR_BUDGET_MIST
 *   4. the gas coin is only ever used as the source of SplitCoins with
 *      literal amounts totalling ≤ MAX_GAS_SPLIT_MIST (Pyth oracle fees on
 *      sponsored SuiNS registration). Any other use (transfer, merge,
 *      move-call argument, vector) is refused.
 *   5. if the caller skipped the SuiNS gate (no senderAddress), the tx must
 *      be a single Thunder IOU claim/recall call; with a senderAddress, it
 *      must match the tx sender.
 */

import { Transaction } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { fromBase64, normalizeSuiAddress } from '@mysten/sui/utils';

export const MAX_SPONSOR_BUDGET_MIST = 500_000_000n; // 0.5 SUI
export const MAX_GAS_SPLIT_MIST = 1_000_000n; // 0.001 SUI

const THUNDER_IOU_PACKAGE = normalizeSuiAddress('0x5a80b9753d6ccce11dc1f9a5039d9430d3e43a216f82f957ef11df9cb5c4dc79');
const UNGATED_IOU_FUNCTIONS = new Set(['claim', 'recall']);

export type SponsorDecision =
  | { ok: true; sender: string; gated: boolean; budgetMist: bigint }
  | { ok: false; reason: string };

type Arg = { $kind: string; Input?: number; Result?: number; NestedResult?: [number, number] };

function isGas(a: Arg | undefined): boolean {
  return !!a && a.$kind === 'GasCoin';
}

export function evaluateSponsorTx(
  txBytes: Uint8Array,
  sponsorAddress: string,
  claimedSender?: string,
): SponsorDecision {
  let data: ReturnType<Transaction['getData']>;
  try {
    data = Transaction.from(txBytes).getData();
  } catch {
    return { ok: false, reason: 'Unparseable transaction' };
  }

  const sponsor = normalizeSuiAddress(sponsorAddress);
  if (!data.sender) return { ok: false, reason: 'Transaction has no sender' };
  const sender = normalizeSuiAddress(data.sender);
  if (sender === sponsor) return { ok: false, reason: 'Sponsor cannot be the sender' };

  const owner = data.gasData.owner ? normalizeSuiAddress(data.gasData.owner) : sender;
  if (owner !== sponsor) return { ok: false, reason: 'Gas owner is not the sponsor' };

  let budget: bigint;
  try { budget = BigInt(data.gasData.budget ?? -1); } catch { budget = -1n; }
  if (budget < 0n) return { ok: false, reason: 'Gas budget not set' };
  if (budget > MAX_SPONSOR_BUDGET_MIST) return { ok: false, reason: 'Gas budget exceeds sponsor limit' };

  const pureU64 = (a: Arg): bigint | null => {
    if (a.$kind !== 'Input' || a.Input === undefined) return null;
    const input = data.inputs[a.Input] as { $kind?: string; Pure?: { bytes: string } } | undefined;
    if (!input || input.$kind !== 'Pure' || !input.Pure) return null;
    try {
      const raw = fromBase64(input.Pure.bytes);
      if (raw.length !== 8) return null;
      return BigInt(bcs.u64().parse(raw));
    } catch { return null; }
  };

  let gasSplitTotal = 0n;
  for (const cmd of data.commands as Array<Record<string, any>>) {
    switch (cmd.$kind) {
      case 'SplitCoins': {
        const { coin, amounts } = cmd.SplitCoins as { coin: Arg; amounts: Arg[] };
        if (amounts.some(isGas)) return { ok: false, reason: 'Gas coin used as split amount' };
        if (isGas(coin)) {
          for (const amt of amounts) {
            const v = pureU64(amt);
            if (v === null) return { ok: false, reason: 'Gas coin split by a non-literal amount' };
            gasSplitTotal += v;
          }
          if (gasSplitTotal > MAX_GAS_SPLIT_MIST) return { ok: false, reason: 'Gas coin split exceeds sponsor limit' };
        }
        break;
      }
      case 'TransferObjects': {
        const { objects, address } = cmd.TransferObjects as { objects: Arg[]; address: Arg };
        if (objects.some(isGas) || isGas(address)) return { ok: false, reason: 'Gas coin cannot be transferred' };
        break;
      }
      case 'MergeCoins': {
        const { destination, sources } = cmd.MergeCoins as { destination: Arg; sources: Arg[] };
        if (isGas(destination) || sources.some(isGas)) return { ok: false, reason: 'Gas coin cannot be merged' };
        break;
      }
      case 'MoveCall': {
        const args = (cmd.MoveCall.arguments ?? []) as Arg[];
        if (args.some(isGas)) return { ok: false, reason: 'Gas coin cannot be passed to a Move call' };
        break;
      }
      case 'MakeMoveVec': {
        const els = (cmd.MakeMoveVec.elements ?? []) as Arg[];
        if (els.some(isGas)) return { ok: false, reason: 'Gas coin cannot be put in a vector' };
        break;
      }
      case 'Publish':
      case 'Upgrade':
        break;
      default:
        return { ok: false, reason: `Unsupported command ${String(cmd.$kind)}` };
    }
  }

  if (!claimedSender) {
    // Ungated path: permissionless Thunder IOU claim/recall only.
    const cmds = data.commands as Array<Record<string, any>>;
    const only = cmds.length === 1 && cmds[0].$kind === 'MoveCall' ? cmds[0].MoveCall : null;
    const allowed = !!only
      && normalizeSuiAddress(only.package) === THUNDER_IOU_PACKAGE
      && only.module === 'iou'
      && UNGATED_IOU_FUNCTIONS.has(only.function);
    if (!allowed) return { ok: false, reason: 'senderAddress required for this transaction' };
    return { ok: true, sender, gated: false, budgetMist: budget };
  }

  if (normalizeSuiAddress(claimedSender) !== sender) {
    return { ok: false, reason: 'senderAddress does not match transaction sender' };
  }
  return { ok: true, sender, gated: true, budgetMist: budget };
}

// ── Non-gas input ownership (exfiltration guard) ─────────────────────
//
// Sui verifies owned inputs against the transaction's signers (sender AND
// gas owner), so a sponsor signature can also authorize spending any
// *other* object the sponsor owns that the caller slips in as a regular
// input — an IKA coin, a spare SUI coin, a cap — and then transfers or
// passes to an arbitrary Move call. The gas-coin rules above cannot see
// that. So before co-signing we look up the owner of every owned/receiving
// input and refuse if any belongs to the sponsor. Fails closed: if an
// owner can't be resolved, nothing is signed.

type TxData = ReturnType<Transaction['getData']>;
type InputEntry = { $kind?: string; Object?: Record<string, any>; UnresolvedObject?: { objectId: string } };

/** Owner of each object id (lowercase address), or null for shared / immutable / object-owned. */
export type OwnerLookup = (objectIds: string[]) => Promise<Map<string, string | null>>;

/** Object ids of every input the signers must own (ImmOrOwned, Receiving, unresolved). */
export function ownedInputIds(data: TxData): string[] {
  const ids: string[] = [];
  for (const raw of data.inputs as InputEntry[]) {
    if (raw?.$kind === 'Object' && raw.Object) {
      const o = raw.Object;
      if (o.$kind === 'ImmOrOwnedObject') ids.push(normalizeSuiAddress(o.ImmOrOwnedObject.objectId));
      else if (o.$kind === 'Receiving') ids.push(normalizeSuiAddress(o.Receiving.objectId));
    } else if (raw?.$kind === 'UnresolvedObject' && raw.UnresolvedObject) {
      ids.push(normalizeSuiAddress(raw.UnresolvedObject.objectId));
    }
  }
  return ids;
}

/**
 * Refuse any non-gas input owned by the sponsor. `sponsorAddresses` should
 * list every address the sponsor key controls (canonical + legacy ultron).
 */
export async function enforceSponsorInputOwnership(
  txBytes: Uint8Array,
  sponsorAddresses: string[],
  lookupOwners: OwnerLookup,
): Promise<{ ok: true } | { ok: false; reason: string; status: 403 | 503 }> {
  let data: TxData;
  try { data = Transaction.from(txBytes).getData(); } catch { return { ok: false, reason: 'Unparseable transaction', status: 403 }; }
  const sponsors = new Set(sponsorAddresses.map((a) => normalizeSuiAddress(a)));
  const gasIds = new Set((data.gasData.payment ?? []).map((p) => normalizeSuiAddress(p.objectId)));
  const ids = ownedInputIds(data);
  for (const id of ids) {
    if (gasIds.has(id)) return { ok: false, reason: 'Gas payment coin used as a regular input', status: 403 };
  }
  if (!ids.length) return { ok: true };
  let owners: Map<string, string | null>;
  try { owners = await lookupOwners([...new Set(ids)]); } catch { return { ok: false, reason: 'Could not verify input ownership', status: 503 }; }
  for (const id of ids) {
    if (!owners.has(id)) return { ok: false, reason: 'Could not verify input ownership', status: 503 };
    const owner = owners.get(id);
    if (owner && sponsors.has(normalizeSuiAddress(owner))) {
      return { ok: false, reason: 'Transaction spends a sponsor-owned object', status: 403 };
    }
  }
  return { ok: true };
}

/** Default OwnerLookup over Sui JSON-RPC (sui_multiGetObjects, showOwner). */
export function rpcOwnerLookup(rpcUrl: string, fetchImpl: typeof fetch = fetch): OwnerLookup {
  return async (ids) => {
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sui_multiGetObjects', params: [ids, { showOwner: true }] }),
    });
    if (!res.ok) throw new Error(`owner lookup HTTP ${res.status}`);
    const json = (await res.json()) as { result?: Array<{ data?: { objectId: string; owner?: unknown } }> };
    const out = new Map<string, string | null>();
    for (const r of json.result ?? []) {
      if (!r?.data?.objectId) continue;
      const owner = r.data.owner as { AddressOwner?: string; ConsensusAddressOwner?: { owner: string } } | string | undefined;
      const addr = typeof owner === 'object' && owner
        ? owner.AddressOwner ?? owner.ConsensusAddressOwner?.owner ?? null
        : null;
      out.set(normalizeSuiAddress(r.data.objectId), addr ? normalizeSuiAddress(addr) : null);
    }
    return out;
  };
}

// ── Circle CCTP V2 sponsored Sui mint (PR 3) ──────────────────────────

export interface CctpMintScope {
  sponsor: string;
  messageTransmitterPackage: string;
  tokenMessengerMinterPackage: string;
  stablecoinHandlerPackage: string;
  usdcType: string;
  /** Shared objects the mint may touch: MT state, TMM state, handler state, USDC treasury, deny list, clock. */
  allowedSharedObjects: string[];
  maxBudgetMist?: bigint;
}

/**
 * Allow ultron to pay gas for exactly one CCTP V2 receive on Sui:
 *   receive_message(message, attestation, mt_state)
 *   -> prepare_mint<USDC>(receipt, tmm_state, clock)
 *   -> handler::mint(handler_state, mint_receipt, tmm_state, treasury, deny_list)
 *   -> complete_mint<USDC, handler::Auth>(ticket, tmm_state, mt_state)
 * Nothing else: no owned inputs (ultron's coins can never enter), no splits,
 * merges or transfers, the gas coin is never an argument, every package and
 * shared object is pinned to Circle's verified mainnet IDs. The minted USDC
 * goes to the mintRecipient the attested message names (enforced on chain).
 */
export function evaluateCctpMintTx(txBytes: Uint8Array, scope: CctpMintScope): { ok: true; budgetMist: bigint } | { ok: false; reason: string } {
  let data: TxData;
  try { data = Transaction.from(txBytes).getData(); } catch { return { ok: false, reason: 'Unparseable transaction' }; }
  const sponsor = normalizeSuiAddress(scope.sponsor);
  const maxBudget = scope.maxBudgetMist ?? 50_000_000n;
  if (!data.sender || normalizeSuiAddress(data.sender) !== sponsor) return { ok: false, reason: 'CCTP mint must be sent by the sponsor' };
  const owner = data.gasData.owner ? normalizeSuiAddress(data.gasData.owner) : sponsor;
  if (owner !== sponsor) return { ok: false, reason: 'Gas owner is not the sponsor' };
  let budget: bigint;
  try { budget = BigInt(data.gasData.budget ?? -1); } catch { budget = -1n; }
  if (budget < 0n || budget > maxBudget) return { ok: false, reason: 'Gas budget missing or over the CCTP mint limit' };

  const allowedShared = new Set(scope.allowedSharedObjects.map((x) => normalizeSuiAddress(x)));
  const inputs = data.inputs as Array<InputEntry & { Pure?: { bytes: string } }>;
  for (const inp of inputs) {
    if (inp?.$kind === 'Pure') continue;
    if (inp?.$kind === 'Object' && inp.Object?.$kind === 'SharedObject') {
      if (!allowedShared.has(normalizeSuiAddress(inp.Object.SharedObject.objectId))) return { ok: false, reason: 'Shared object is not a verified CCTP object' };
      continue;
    }
    return { ok: false, reason: 'CCTP mint may not take owned or receiving objects' };
  }

  const MT = normalizeSuiAddress(scope.messageTransmitterPackage);
  const TMM = normalizeSuiAddress(scope.tokenMessengerMinterPackage);
  const H = normalizeSuiAddress(scope.stablecoinHandlerPackage);
  const normType = (t: string) => t.replace(/^0x[0-9a-fA-F]+/, (a) => normalizeSuiAddress(a));
  const USDC = normType(scope.usdcType);
  const AUTH = H + '::handler::Auth';
  const expected: Array<{ target: string; types: string[]; argc: number }> = [
    { target: MT + '::receive_message::receive_message', types: [], argc: 3 },
    { target: TMM + '::handle_receive_message::prepare_mint', types: [USDC], argc: 3 },
    { target: H + '::handler::mint', types: [], argc: 5 },
    { target: TMM + '::handle_receive_message::complete_mint', types: [USDC, AUTH], argc: 3 },
  ];
  const cmds = data.commands as Array<Record<string, any>>;
  if (cmds.length !== expected.length) return { ok: false, reason: 'CCTP mint must be exactly receive_message, prepare_mint, handler::mint, complete_mint' };
  const isPure = (a: Arg | undefined) => !!a && a.$kind === 'Input' && a.Input !== undefined && inputs[a.Input]?.$kind === 'Pure';
  const isShared = (a: Arg | undefined) => !!a && a.$kind === 'Input' && a.Input !== undefined && inputs[a.Input]?.$kind === 'Object';
  const resultOf = (a: Arg | undefined): number | null => {
    if (!a) return null;
    if (a.$kind === 'Result' && a.Result !== undefined) return a.Result;
    if (a.$kind === 'NestedResult' && a.NestedResult) return a.NestedResult[0];
    return null;
  };
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i];
    if (cmd.$kind !== 'MoveCall') return { ok: false, reason: 'CCTP mint may only contain Move calls' };
    const mc = cmd.MoveCall;
    const target = normalizeSuiAddress(mc.package) + '::' + mc.module + '::' + mc.function;
    const want = expected[i];
    if (target !== want.target) return { ok: false, reason: 'Unexpected Move call ' + target };
    const types = ((mc.typeArguments ?? []) as string[]).map(normType);
    if (types.length !== want.types.length || types.some((t, k) => t !== want.types[k])) return { ok: false, reason: 'Unexpected type arguments for ' + mc.function };
    const a = (mc.arguments ?? []) as Arg[];
    if (a.length !== want.argc || a.some(isGas)) return { ok: false, reason: 'Malformed ' + mc.function };
    if (i === 0 && !(isPure(a[0]) && isPure(a[1]) && isShared(a[2]))) return { ok: false, reason: 'receive_message must take message, attestation and the MT state' };
    if (i > 0) {
      // Each step consumes the previous step's hot-potato result; every other argument is a pinned shared object.
      const chained = i === 2 ? a[1] : a[0];
      if (resultOf(chained) !== i - 1) return { ok: false, reason: mc.function + ' must consume the previous CCTP step' };
      if (a.some((x) => x !== chained && !isShared(x))) return { ok: false, reason: mc.function + ' arguments must be verified CCTP objects' };
    }
  }
  return { ok: true, budgetMist: budget };
}
