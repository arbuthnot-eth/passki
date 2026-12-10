/**
 * Multi-Chain Portfolio & Stables Aggregator for `.eth` / `.passki.eth` Records
 *
 * Sums live USD balances across every chain record bound to a user's `.passki.eth`
 * (or `.eth` / dWallet) identity:
 *   - Sui:      SUI + USDC + iUSD + USDT (via Sui GraphQL)
 *   - Ethereum: ETH + USDC + USDT (via public EVM JSON-RPC)
 *   - Base:     ETH + USDC (via Base public JSON-RPC)
 *   - Solana:   SOL + SPL USDC + SPL USDT (via Helius or public Solana RPC)
 *   - Bitcoin:  BTC confirmed + mempool (via mempool.space API)
 *
 * Designed for Worker edge latency: all chains & spot prices run in parallel
 * with tight timeouts so one slow upstream never blocks the total.
 */

export interface ChainBalanceSummary {
  address: string;
  nativeSymbol: string;
  nativeAmount: number;
  nativeUsd: number;
  stablesUsd: number;
  totalUsd: number;
}

export interface MultiChainBalanceResult {
  ok: true;
  ensName: string | null;
  totalUsd: number;
  stablesUsd: number;
  nativeUsd: number;
  prices: { sui: number; eth: number; sol: number; btc: number };
  chains: {
    sui?: ChainBalanceSummary;
    eth?: ChainBalanceSummary;
    base?: ChainBalanceSummary;
    sol?: ChainBalanceSummary;
    btc?: ChainBalanceSummary;
  };
  updatedAt: number;
}

export interface MultiChainBalanceInput {
  ensName?: string | null;
  sui?: string | null;
  eth?: string | null;
  base?: string | null;
  sol?: string | null;
  btc?: string | null;
  heliusApiKey?: string;
  ethRpcUrl?: string;
  fetchImpl?: typeof fetch;
}

const SUI_GQL = 'https://graphql.mainnet.sui.io/graphql';
const DEFAULT_ETH_RPC = 'https://ethereum-rpc.publicnode.com';
const BASE_RPC = 'https://mainnet.base.org';
const DEFAULT_SOL_RPC = 'https://api.mainnet-beta.solana.com';
const MEMPOOL_API = 'https://mempool.space/api/address';

// Sui coin types (lowercased for case-insensitive GraphQL comparison)
const SUI_CT = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::sui';
const SUI_USDC_CT = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::usdc';
const SUI_IUSD_CT = '0x2c5653668edefe2a782bf755e02bda56149e7b65b56f6245fb75b718941d2ec9::iusd::iusd';
const SUI_USDT_CT = '0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::usdt';
const SUI_WUSDC_CT = '0x5d4b302506645c37ff133b98c4b50a5ae14841659738d6d733d59d0d217a93bf::coin::coin';

// EVM ERC-20 stables
const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const ETH_USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

// Solana SPL stables
const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const FALLBACK_PRICES = { sui: 1.5, eth: 1500, sol: 85, btc: 70000 };
let _priceCache: { prices: typeof FALLBACK_PRICES; ts: number } | null = null;
const PRICE_CACHE_TTL_MS = 60_000;

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init?: RequestInit,
  timeoutMs = 4500,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSpotPricesUsd(
  fetchImpl: typeof fetch = fetch,
): Promise<{ sui: number; eth: number; sol: number; btc: number }> {
  if (_priceCache && Date.now() - _priceCache.ts < PRICE_CACHE_TTL_MS) {
    return _priceCache.prices;
  }
  const coins = 'coingecko:sui,coingecko:ethereum,coingecko:solana,coingecko:bitcoin';
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `https://coins.llama.fi/prices/current/${coins}`,
      undefined,
      3500,
    );
    if (res.ok) {
      const j = (await res.json()) as { coins?: Record<string, { price?: number }> };
      const c = j.coins ?? {};
      const prices = {
        sui: Number(c['coingecko:sui']?.price) || FALLBACK_PRICES.sui,
        eth: Number(c['coingecko:ethereum']?.price) || FALLBACK_PRICES.eth,
        sol: Number(c['coingecko:solana']?.price) || FALLBACK_PRICES.sol,
        btc: Number(c['coingecko:bitcoin']?.price) || FALLBACK_PRICES.btc,
      };
      _priceCache = { prices, ts: Date.now() };
      return prices;
    }
  } catch {}
  return _priceCache?.prices ?? FALLBACK_PRICES;
}

async function fetchSuiChainBalance(
  address: string,
  suiPrice: number,
  fetchImpl: typeof fetch,
): Promise<ChainBalanceSummary> {
  let nativeAmount = 0;
  let stablesUsd = 0;
  try {
    const res = await fetchWithTimeout(fetchImpl, SUI_GQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ address(address: "${address}") { balances(first: 50) { nodes { coinType { repr } totalBalance } } } }`,
      }),
    });
    if (res.ok) {
      const j = (await res.json()) as {
        data?: { address?: { balances?: { nodes?: Array<{ coinType?: { repr?: string }; totalBalance?: string }> } } };
      };
      for (const node of j.data?.address?.balances?.nodes ?? []) {
        const ct = (node.coinType?.repr || '').toLowerCase();
        const raw = BigInt(node.totalBalance || '0');
        if (ct === SUI_CT) nativeAmount += Number(raw) / 1e9;
        else if (ct === SUI_USDC_CT || ct === SUI_USDT_CT || ct === SUI_WUSDC_CT) stablesUsd += Number(raw) / 1e6;
        else if (ct === SUI_IUSD_CT) stablesUsd += Number(raw) / 1e9;
      }
    }
  } catch {}
  const nativeUsd = nativeAmount * suiPrice;
  return {
    address,
    nativeSymbol: 'SUI',
    nativeAmount: round6(nativeAmount),
    nativeUsd: round2(nativeUsd),
    stablesUsd: round2(stablesUsd),
    totalUsd: round2(nativeUsd + stablesUsd),
  };
}

async function evmRpcCall(rpcUrl: string, method: string, params: unknown[], fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(fetchImpl, rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { result?: string };
    return typeof j.result === 'string' ? j.result : null;
  } catch {
    return null;
  }
}

async function fetchEvmChainBalance(
  address: string,
  rpcUrl: string,
  ethPrice: number,
  stableContracts: string[],
  fetchImpl: typeof fetch,
): Promise<ChainBalanceSummary> {
  const padded = address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const balanceOfData = `0x70a08231${padded}`;
  const [nativeHex, ...stableHexes] = await Promise.all([
    evmRpcCall(rpcUrl, 'eth_getBalance', [address, 'latest'], fetchImpl),
    ...stableContracts.map((token) =>
      evmRpcCall(rpcUrl, 'eth_call', [{ to: token, data: balanceOfData }, 'latest'], fetchImpl),
    ),
  ]);
  const nativeAmount = nativeHex && nativeHex !== '0x' ? Number(BigInt(nativeHex)) / 1e18 : 0;
  let stablesUsd = 0;
  for (const hex of stableHexes) {
    if (hex && hex !== '0x' && hex.length >= 66) {
      stablesUsd += Number(BigInt(hex)) / 1e6;
    }
  }
  const nativeUsd = nativeAmount * ethPrice;
  return {
    address,
    nativeSymbol: 'ETH',
    nativeAmount: round6(nativeAmount),
    nativeUsd: round2(nativeUsd),
    stablesUsd: round2(stablesUsd),
    totalUsd: round2(nativeUsd + stablesUsd),
  };
}

async function fetchSolChainBalance(
  address: string,
  solPrice: number,
  heliusApiKey: string | undefined,
  fetchImpl: typeof fetch,
): Promise<ChainBalanceSummary> {
  const rpcUrl = heliusApiKey
    ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusApiKey)}`
    : DEFAULT_SOL_RPC;
  let nativeAmount = 0;
  let stablesUsd = 0;
  const solRpc = async (method: string, params: unknown[]) => {
    try {
      const res = await fetchWithTimeout(fetchImpl, rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) return null;
      return (await res.json()) as { result?: any };
    } catch {
      return null;
    }
  };

  const [balRes, usdcRes, usdtRes] = await Promise.all([
    solRpc('getBalance', [address]),
    solRpc('getTokenAccountsByOwner', [address, { mint: SOL_USDC_MINT }, { encoding: 'jsonParsed' }]),
    solRpc('getTokenAccountsByOwner', [address, { mint: SOL_USDT_MINT }, { encoding: 'jsonParsed' }]),
  ]);

  if (typeof balRes?.result?.value === 'number') {
    nativeAmount = balRes.result.value / 1e9;
  }
  for (const tokRes of [usdcRes, usdtRes]) {
    const accounts = tokRes?.result?.value;
    if (Array.isArray(accounts)) {
      for (const acc of accounts) {
        const uiAmt = Number(acc?.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0);
        if (Number.isFinite(uiAmt) && uiAmt > 0) stablesUsd += uiAmt;
      }
    }
  }
  const nativeUsd = nativeAmount * solPrice;
  return {
    address,
    nativeSymbol: 'SOL',
    nativeAmount: round6(nativeAmount),
    nativeUsd: round2(nativeUsd),
    stablesUsd: round2(stablesUsd),
    totalUsd: round2(nativeUsd + stablesUsd),
  };
}

async function fetchBtcChainBalance(
  address: string,
  btcPrice: number,
  fetchImpl: typeof fetch,
): Promise<ChainBalanceSummary> {
  let nativeAmount = 0;
  try {
    const res = await fetchWithTimeout(fetchImpl, `${MEMPOOL_API}/${encodeURIComponent(address)}`);
    if (res.ok) {
      const j = (await res.json()) as {
        chain_stats?: { funded_txo_sum?: number; spent_txo_sum?: number };
        mempool_stats?: { funded_txo_sum?: number; spent_txo_sum?: number };
      };
      const confirmed = (j.chain_stats?.funded_txo_sum ?? 0) - (j.chain_stats?.spent_txo_sum ?? 0);
      const unconfirmed = (j.mempool_stats?.funded_txo_sum ?? 0) - (j.mempool_stats?.spent_txo_sum ?? 0);
      nativeAmount = Math.max(0, confirmed + unconfirmed) / 1e8;
    }
  } catch {}
  const nativeUsd = nativeAmount * btcPrice;
  return {
    address,
    nativeSymbol: 'BTC',
    nativeAmount: round6(nativeAmount),
    nativeUsd: round2(nativeUsd),
    stablesUsd: 0,
    totalUsd: round2(nativeUsd),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export async function aggregateMultiChainBalances(
  input: MultiChainBalanceInput,
): Promise<MultiChainBalanceResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const prices = await fetchSpotPricesUsd(fetchImpl);

  const suiAddr = input.sui && /^0x[0-9a-fA-F]{64}$/.test(input.sui) ? input.sui.toLowerCase() : null;
  const ethAddr = input.eth && /^0x[0-9a-fA-F]{40}$/.test(input.eth) ? input.eth.toLowerCase() : null;
  const baseAddr = input.base && /^0x[0-9a-fA-F]{40}$/.test(input.base) ? input.base.toLowerCase() : ethAddr;
  const solAddr = input.sol && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(input.sol) ? input.sol : null;
  const btcAddr = input.btc && /^(bc1[a-zA-HJ-NP-Z0-9]{25,87}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(input.btc)
    ? input.btc
    : null;

  const [suiRes, ethRes, baseRes, solRes, btcRes] = await Promise.all([
    suiAddr ? fetchSuiChainBalance(suiAddr, prices.sui, fetchImpl) : Promise.resolve(undefined),
    ethAddr ? fetchEvmChainBalance(ethAddr, input.ethRpcUrl || DEFAULT_ETH_RPC, prices.eth, [ETH_USDC, ETH_USDT], fetchImpl) : Promise.resolve(undefined),
    baseAddr ? fetchEvmChainBalance(baseAddr, BASE_RPC, prices.eth, [BASE_USDC], fetchImpl) : Promise.resolve(undefined),
    solAddr ? fetchSolChainBalance(solAddr, prices.sol, input.heliusApiKey, fetchImpl) : Promise.resolve(undefined),
    btcAddr ? fetchBtcChainBalance(btcAddr, prices.btc, fetchImpl) : Promise.resolve(undefined),
  ]);

  const chains: MultiChainBalanceResult['chains'] = {};
  if (suiRes) chains.sui = suiRes;
  if (ethRes) chains.eth = ethRes;
  if (baseRes) chains.base = baseRes;
  if (solRes) chains.sol = solRes;
  if (btcRes) chains.btc = btcRes;

  const all = [suiRes, ethRes, baseRes, solRes, btcRes].filter(Boolean) as ChainBalanceSummary[];
  const nativeUsd = round2(all.reduce((acc, c) => acc + c.nativeUsd, 0));
  const stablesUsd = round2(all.reduce((acc, c) => acc + c.stablesUsd, 0));
  const totalUsd = round2(nativeUsd + stablesUsd);

  return {
    ok: true,
    ensName: input.ensName ?? null,
    totalUsd,
    stablesUsd,
    nativeUsd,
    prices,
    chains,
    updatedAt: Date.now(),
  };
}
