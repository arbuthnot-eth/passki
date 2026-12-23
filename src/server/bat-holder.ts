/**
 * BAT Holder Tier for Passki AI (`/api/ai/v1/chat/completions` & `GET /api/ai/v1/bat/status`).
 *
 * Checks whether an Ethereum address (ERC-20 BAT), Solana address (SPL-BAT),
 * or `.passki.eth` alias holds at least `BAT_HOLDER_MIN_BAT` (10 BAT) across
 * Ethereum or Solana, and unlocks a 3x boosted free daily token quota.
 */
import {
  BAT_ETH_CONTRACT,
  BAT_ETH_DECIMALS,
  BAT_HOLDER_MIN_BAT,
  BAT_HOLDER_MIN_ETH_RAW,
  BAT_HOLDER_MIN_SOL_RAW,
  BAT_HOLDER_QUOTA_MULTIPLIER,
  BAT_SOLANA_DECIMALS,
  BAT_SOLANA_MINT,
  batRawToNumber,
  formatBatAmount,
  isValidEthAddress,
  isValidSolanaAddress,
} from '../bat-tokens.js';
import { resolveAiCaps, type AiCapEnv } from './ai-metering.js';
import { resolveSolanaRpcUrl } from './bat-solana.js';

export const DEFAULT_ETH_RPC_URL = 'https://ethereum-rpc.publicnode.com';
export const BAT_HOLDER_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_ENTRIES = 512;

interface CacheEntry {
  raw: bigint;
  expiresAt: number;
}

const balanceCache = new Map<string, CacheEntry>();

export function clearBatHolderCache(): void {
  balanceCache.clear();
}

function cacheGet(key: string, now: number): bigint | null {
  const hit = balanceCache.get(key);
  if (!hit) return null;
  if (now >= hit.expiresAt) {
    balanceCache.delete(key);
    return null;
  }
  return hit.raw;
}

function cacheSet(key: string, raw: bigint, now: number, ttlMs = BAT_HOLDER_CACHE_TTL_MS): void {
  if (balanceCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = balanceCache.keys().next().value;
    if (oldest !== undefined) balanceCache.delete(oldest);
  }
  balanceCache.set(key, { raw, expiresAt: now + ttlMs });
}

export interface AliasChains {
  eth?: string | null;
  sol?: string | null;
}

export type AliasChainsResolver = (label: string) => Promise<AliasChains | null>;

export interface BatHolderEnv extends AiCapEnv {
  ALCHEMY_ETH_URL?: string;
  ETH_RPC_URL?: string;
  HELIUS_API_KEY?: string;
  SOLANA_RPC_URL?: string;
}

export interface BatHolderDeps {
  resolveAliasChains?: AliasChainsResolver;
  fetch?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
}

export interface BatHolderStatus {
  isHolder: boolean;
  thresholdBat: number;
  quotaMultiplier: number;
  alias: string | null;
  ethAddress: string | null;
  solAddress: string | null;
  ethRaw: string;
  solRaw: string;
  ethBat: string;
  solBat: string;
  totalBat: number;
  cached: boolean;
}

export function normalizePasskiAlias(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^@/, '').replace(/\.passki\.eth$/, '');
  return /^[a-z0-9-]{2,63}$/.test(cleaned) ? cleaned : null;
}

/** Read ERC-20 BAT balance via `eth_call` `balanceOf(address)` (selector `0x70a08231`). */
export async function fetchEthBatBalanceRaw(
  ethAddress: string,
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<bigint> {
  const padded = ethAddress.trim().slice(2).toLowerCase().padStart(64, '0');
  const data = `0x70a08231${padded}`;
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: BAT_ETH_CONTRACT, data }, 'latest'],
    }),
  });
  if (!res.ok) throw new Error(`ETH RPC returned HTTP ${res.status}`);
  const json = (await res.json()) as { result?: string; error?: { message?: string } };
  if (json.error) throw new Error(json.error.message || 'ETH RPC error');
  const hex = json.result;
  if (!hex || hex === '0x' || !/^0x[0-9a-fA-F]+$/.test(hex)) return 0n;
  return BigInt(hex);
}

/** Read Solana SPL-BAT balance via `getTokenAccountsByOwner` for `BAT_SOLANA_MINT`. */
export async function fetchSolBatBalanceRaw(
  solAddress: string,
  rpcUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<bigint> {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTokenAccountsByOwner',
      params: [
        solAddress.trim(),
        { mint: BAT_SOLANA_MINT },
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Solana RPC returned HTTP ${res.status}`);
  const json = (await res.json()) as {
    result?: {
      value?: Array<{
        account?: { data?: { parsed?: { info?: { tokenAmount?: { amount?: string } } } } };
      }>;
    };
    error?: { message?: string };
  };
  if (json.error) throw new Error(json.error.message || 'Solana RPC error');
  let total = 0n;
  for (const item of json.result?.value ?? []) {
    const amt = item.account?.data?.parsed?.info?.tokenAmount?.amount;
    if (amt && /^\d+$/.test(amt)) total += BigInt(amt);
  }
  return total;
}

export interface BatHolderLookupInput {
  address?: string | null;
  ethAddress?: string | null;
  solAddress?: string | null;
  alias?: string | null;
}

export async function checkBatHolder(
  input: BatHolderLookupInput,
  env: BatHolderEnv,
  deps: BatHolderDeps = {},
): Promise<BatHolderStatus> {
  const now = (deps.now ?? Date.now)();
  const ttlMs = deps.cacheTtlMs ?? BAT_HOLDER_CACHE_TTL_MS;
  const fetchImpl = deps.fetch ?? fetch;
  const ethRpc = env.ALCHEMY_ETH_URL?.trim() || env.ETH_RPC_URL?.trim() || DEFAULT_ETH_RPC_URL;
  const solRpc = resolveSolanaRpcUrl(env);

  let ethAddress = input.ethAddress?.trim() || null;
  let solAddress = input.solAddress?.trim() || null;
  let alias: string | null = null;

  const addr = input.address?.trim();
  if (addr) {
    if (isValidEthAddress(addr)) ethAddress = addr;
    else if (isValidSolanaAddress(addr)) solAddress = addr;
    else {
      const maybeAlias = normalizePasskiAlias(addr);
      if (maybeAlias) alias = maybeAlias;
    }
  }
  if (!alias && input.alias) {
    alias = normalizePasskiAlias(input.alias);
  }

  if (alias && deps.resolveAliasChains) {
    const resolved = await deps.resolveAliasChains(alias).catch(() => null);
    if (resolved) {
      if (!ethAddress && resolved.eth && isValidEthAddress(resolved.eth)) ethAddress = resolved.eth.trim();
      if (!solAddress && resolved.sol && isValidSolanaAddress(resolved.sol)) solAddress = resolved.sol.trim();
    }
  }

  let cached = false;
  let ethRaw = 0n;
  let solRaw = 0n;

  const tasks: Array<Promise<void>> = [];

  if (ethAddress && isValidEthAddress(ethAddress)) {
    const key = `eth:${ethAddress.toLowerCase()}`;
    const hit = cacheGet(key, now);
    if (hit !== null) {
      ethRaw = hit;
      cached = true;
    } else {
      tasks.push(
        fetchEthBatBalanceRaw(ethAddress, ethRpc, fetchImpl)
          .then((raw) => {
            ethRaw = raw;
            cacheSet(key, raw, now, ttlMs);
          })
          .catch(() => {
            ethRaw = 0n;
          }),
      );
    }
  }

  if (solAddress && isValidSolanaAddress(solAddress)) {
    const key = `sol:${solAddress}`;
    const hit = cacheGet(key, now);
    if (hit !== null) {
      solRaw = hit;
      cached = true;
    } else {
      tasks.push(
        fetchSolBatBalanceRaw(solAddress, solRpc, fetchImpl)
          .then((raw) => {
            solRaw = raw;
            cacheSet(key, raw, now, ttlMs);
          })
          .catch(() => {
            solRaw = 0n;
          }),
      );
    }
  }

  if (tasks.length > 0) await Promise.all(tasks);

  const ethBatNum = batRawToNumber(ethRaw, BAT_ETH_DECIMALS);
  const solBatNum = batRawToNumber(solRaw, BAT_SOLANA_DECIMALS);
  const totalBat = Number((ethBatNum + solBatNum).toFixed(6));
  const isHolder =
    ethRaw >= BAT_HOLDER_MIN_ETH_RAW ||
    solRaw >= BAT_HOLDER_MIN_SOL_RAW ||
    totalBat >= BAT_HOLDER_MIN_BAT;

  return {
    isHolder,
    thresholdBat: BAT_HOLDER_MIN_BAT,
    quotaMultiplier: isHolder ? BAT_HOLDER_QUOTA_MULTIPLIER : 1,
    alias: alias ? `${alias}.passki.eth` : null,
    ethAddress,
    solAddress,
    ethRaw: ethRaw.toString(),
    solRaw: solRaw.toString(),
    ethBat: formatBatAmount(ethRaw, BAT_ETH_DECIMALS),
    solBat: formatBatAmount(solRaw, BAT_SOLANA_DECIMALS),
    totalBat,
    cached,
  };
}

/** Extract optional BAT holder hint from request headers or authenticated `.passki.eth` label. */
export function extractBatHolderHint(request: Request, authLabel: string | null): BatHolderLookupInput | null {
  const address = request.headers.get('x-passki-bat-address')?.trim() || null;
  const alias = request.headers.get('x-passki-alias')?.trim() || authLabel || null;
  if (!address && !alias) return null;
  return { address, alias };
}

/** GET /api/ai/v1/bat/status?address=... or ?alias=... */
export async function handleBatStatusRequest(
  request: Request,
  env: BatHolderEnv,
  deps: BatHolderDeps = {},
): Promise<Response> {
  const url = new URL(request.url);
  const address = url.searchParams.get('address')?.trim() || request.headers.get('x-passki-bat-address')?.trim() || null;
  const alias = url.searchParams.get('alias')?.trim() || request.headers.get('x-passki-alias')?.trim() || null;

  if (!address && !alias) {
    return new Response(
      JSON.stringify({
        error: {
          message: 'Provide ?address=<0x... or Solana pubkey> or ?alias=<name.passki.eth>',
          type: 'invalid_request_error',
        },
      }),
      {
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
      },
    );
  }

  const status = await checkBatHolder({ address, alias }, env, deps);
  const caps = resolveAiCaps(env);
  const standardAnonCap = caps.anonTokensPerDay;
  const standardNamedCap = caps.namedTokensPerDay;

  return new Response(
    JSON.stringify(
      {
        ...status,
        contracts: {
          ethereum: { address: BAT_ETH_CONTRACT, decimals: BAT_ETH_DECIMALS },
          solana: { mint: BAT_SOLANA_MINT, decimals: BAT_SOLANA_DECIMALS },
        },
        quota: {
          standardAnonTokensPerDay: standardAnonCap,
          boostedAnonTokensPerDay: standardAnonCap * BAT_HOLDER_QUOTA_MULTIPLIER,
          standardNamedTokensPerDay: standardNamedCap,
          boostedNamedTokensPerDay: standardNamedCap * BAT_HOLDER_QUOTA_MULTIPLIER,
          activeMultiplier: status.quotaMultiplier,
        },
      },
      null,
      2,
    ),
    {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' },
    },
  );
}
