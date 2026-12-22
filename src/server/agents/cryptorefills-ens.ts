/**
 * Cryptorefills × Passki ENS (`.eth` & `.passki.eth`) Agent Commerce Bridge
 *
 * Bridges any Ethereum mainnet `.eth` name (e.g. `arbuthnot.eth`, `vitalik.eth`)
 * OR any `$0`-gas `.passki.eth` / `.waap.eth` CCIP-Read subname directly into
 * Cryptorefills' keyless MCP catalog (10,500+ brands, 180+ countries) and
 * BAT / x402 v2 settlement rails (Base USDC EIP-3009, Solana USDC SPL).
 *
 * Key properties:
 *   - Zero API keys, zero accounts, zero static wallet secrets.
 *   - Resolves `.eth` + `.passki.eth` → ETH/Base, SOL, BTC, SUI + live BAT & x402 USDC balances.
 *   - Maps Cryptorefills `by_email` voucher delivery to ENS `text("email")` or
 *     `<label>@passki.xyz` (Seal-encrypted Walrus inbox — no plaintext PIN leaks).
 *   - Verifies Cryptorefills' `X-Payment-Required-Signature` ES256 JWS attestation
 *     via WebCrypto before any client or IKA dWallet signs a payment.
 */

import { encodeFunctionData, decodeFunctionResult, namehash, hexToBytes } from 'viem';
import { base58 } from '@scure/base';
import type { EnsSubnameRecord } from './ens-subnames.js';

export const CRYPTOREFILLS_MCP_URL = 'https://api.cryptorefills.com/mcp/http';
export const CRYPTOREFILLS_X402_BASE_HOST = 'https://x402.cryptorefills.com';
export const CRYPTOREFILLS_X402_SOL_HOST = 'https://solana.x402.cryptorefills.com';

const ENS_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';
const DEFAULT_ETH_RPC = 'https://ethereum-rpc.publicnode.com';
const BASE_RPC = 'https://mainnet.base.org';
const DEFAULT_SOL_RPC = 'https://api.mainnet-beta.solana.com';

// Token contracts
export const ETH_BAT_CONTRACT = '0x0d8775f648430679a709e98d2b0cb6250d2887ef';
export const BASE_USDC_CONTRACT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL_BAT_MINT = 'EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz';

const ENS_REGISTRY_ABI = [
  {
    name: 'resolver',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'node', type: 'bytes32' }],
    outputs: [{ name: '', type: 'address' }],
  },
] as const;

const ENS_RESOLVER_ABI = [
  {
    name: 'addr',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'node', type: 'bytes32' }],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    name: 'addr',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'coinType', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bytes' }],
  },
  {
    name: 'text',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'node', type: 'bytes32' },
      { name: 'key', type: 'string' },
    ],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

export interface EnsCommerceTarget {
  ok: true;
  name: string;
  source: 'passki-subname' | 'ens-mainnet';
  resolved: boolean;
  addresses: {
    eth?: string;
    base?: string;
    sol?: string;
    btc?: string;
    sui?: string;
  };
  texts: {
    email?: string;
    twitter?: string;
  };
  /** Seal-encrypted Passki inbox or explicit ENS email record for voucher delivery. */
  deliveryEmail: string;
  deliveryMode: 'ens-email-record' | 'passki-seal-inbox';
  balances: {
    batEth: number;
    batSol: number;
    baseUsdc: number;
    solUsdc: number;
  };
  recommendedRail: {
    id: 'x402-base-usdc' | 'x402-solana-usdc' | 'bat-eth';
    label: string;
    reason: string;
    zeroNativeGas: boolean;
  };
  x402Hosts: {
    base: string;
    solana: string;
    mcp: string;
  };
}

export interface CryptorefillsBrandSummary {
  brand: string;
  family: string;
  category: string;
  kind: string;
  countryCode: string;
  min: string;
  max: string;
  logoUrl: string;
  outOfStock: boolean;
}

export interface CryptorefillsProductQuote {
  productId: string;
  brand: string;
  denomination: string;
  coin: string;
  coinAmount: string;
  paymentMethod: string;
  deliveryType: string;
  faceValueUsd: string | null;
  currencyCode: string | null;
  isDynamic: boolean;
}

export interface EnsLookupHub {
  ensLookupSubname(parent: string, label: string): Promise<EnsSubnameRecord | null>;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init?: RequestInit,
  timeoutMs = 6000,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function evmCall(
  rpcUrl: string,
  to: string,
  data: `0x${string}`,
  fetchImpl: typeof fetch,
): Promise<`0x${string}` | null> {
  try {
    const res = await fetchWithTimeout(fetchImpl, rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to, data }, 'latest'],
      }),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { result?: string };
    if (typeof j.result === 'string' && j.result.startsWith('0x') && j.result.length > 2) {
      return j.result as `0x${string}`;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeTargetName(raw: string): { fullName: string; label: string; parent: string | null } {
  const clean = raw.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
  if (!clean) throw new Error('Enter an .eth name or .passki.eth subname');
  if (clean.endsWith('.passki.eth') || clean.endsWith('.waap.eth') || clean.endsWith('.whelm.eth')) {
    const parts = clean.split('.');
    const label = parts[0] || '';
    const parent = parts.slice(1).join('.');
    if (!/^[a-z0-9-]{2,63}$/.test(label)) throw new Error('Invalid subname label');
    return { fullName: `${label}.${parent}`, label, parent };
  }
  if (clean.endsWith('.eth')) {
    const label = clean.slice(0, -4).replace(/[^a-z0-9-]/g, '-');
    return { fullName: clean, label: label || 'user', parent: null };
  }
  if (/^[a-z0-9-]{2,63}$/.test(clean)) {
    return { fullName: `${clean}.passki.eth`, label: clean, parent: 'passki.eth' };
  }
  throw new Error('Provide a valid .eth name (e.g. arbuthnot.eth) or .passki.eth subname');
}

function decodeMulticoinBytes(coinType: bigint, rawHex: `0x${string}`): string | undefined {
  try {
    const bytes = hexToBytes(rawHex);
    if (!bytes.length) return undefined;
    if (coinType === 501n && bytes.length === 32) {
      return base58.encode(bytes);
    }
    if (coinType === 784n && bytes.length === 32) {
      return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readErc20Balance(
  rpcUrl: string,
  tokenContract: string,
  owner: string,
  decimals: number,
  fetchImpl: typeof fetch,
): Promise<number> {
  const padded = owner.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const hex = await evmCall(rpcUrl, tokenContract, `0x70a08231${padded}`, fetchImpl);
  if (!hex || hex.length < 66) return 0;
  try {
    return Number(BigInt(hex)) / 10 ** decimals;
  } catch {
    return 0;
  }
}

async function readSolSplBalance(
  solAddress: string,
  mint: string,
  heliusApiKey: string | undefined,
  fetchImpl: typeof fetch,
): Promise<number> {
  const rpcUrl = heliusApiKey
    ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusApiKey)}`
    : DEFAULT_SOL_RPC;
  try {
    const res = await fetchWithTimeout(fetchImpl, rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getTokenAccountsByOwner',
        params: [solAddress, { mint }, { encoding: 'jsonParsed' }],
      }),
    });
    if (!res.ok) return 0;
    const j = (await res.json()) as {
      result?: { value?: Array<{ account?: { data?: { parsed?: { info?: { tokenAmount?: { uiAmount?: number } } } } } }> };
    };
    let sum = 0;
    for (const acc of j.result?.value ?? []) {
      const ui = Number(acc?.account?.data?.parsed?.info?.tokenAmount?.uiAmount ?? 0);
      if (Number.isFinite(ui) && ui > 0) sum += ui;
    }
    return sum;
  } catch {
    return 0;
  }
}

export async function resolveEnsCommerceTarget(
  rawName: string,
  opts: {
    hub?: EnsLookupHub | null;
    ethRpcUrl?: string;
    heliusApiKey?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<EnsCommerceTarget> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const ethRpc = opts.ethRpcUrl || DEFAULT_ETH_RPC;
  const { fullName, label, parent } = normalizeTargetName(rawName);

  let source: 'passki-subname' | 'ens-mainnet' = parent ? 'passki-subname' : 'ens-mainnet';
  const addresses: EnsCommerceTarget['addresses'] = {};
  const texts: EnsCommerceTarget['texts'] = {};

  if (parent && opts.hub) {
    const rec = await opts.hub.ensLookupSubname(parent, label).catch(() => null);
    if (rec) {
      if (rec.chains.eth) addresses.eth = rec.chains.eth;
      if (rec.chains.base || rec.chains.eth) addresses.base = rec.chains.base || rec.chains.eth;
      if (rec.chains.sol) addresses.sol = rec.chains.sol;
      if (rec.chains.btc) addresses.btc = rec.chains.btc;
      if (rec.chains.sui || rec.ownerSui) addresses.sui = rec.chains.sui || rec.ownerSui;
      if (rec.texts.email) texts.email = rec.texts.email;
      if (rec.xHandle || rec.texts['com.twitter']) texts.twitter = rec.xHandle || rec.texts['com.twitter'];
    }
  }

  // Fallback / direct Ethereum Mainnet ENS lookup for top-level `.eth` names
  // (or subnames not yet stored in PasskiX402Hub).
  if (!addresses.eth && !addresses.sol && !addresses.sui) {
    const node = namehash(fullName);
    const resolverCalldata = encodeFunctionData({
      abi: ENS_REGISTRY_ABI,
      functionName: 'resolver',
      args: [node],
    });
    const resolverHex = await evmCall(ethRpc, ENS_REGISTRY, resolverCalldata, fetchImpl);
    let resolverAddr: string | null = null;
    if (resolverHex) {
      try {
        const decoded = decodeFunctionResult({
          abi: ENS_REGISTRY_ABI,
          functionName: 'resolver',
          data: resolverHex,
        }) as string;
        if (decoded && decoded !== '0x0000000000000000000000000000000000000000') {
          resolverAddr = decoded;
        }
      } catch {}
    }

    if (resolverAddr) {
      source = parent ? source : 'ens-mainnet';
      const [ethHex, solHex, suiHex, emailHex, twitterHex] = await Promise.all([
        evmCall(
          ethRpc,
          resolverAddr,
          encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'addr', args: [node] }),
          fetchImpl,
        ),
        evmCall(
          ethRpc,
          resolverAddr,
          encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'addr', args: [node, 501n] }),
          fetchImpl,
        ),
        evmCall(
          ethRpc,
          resolverAddr,
          encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'addr', args: [node, 784n] }),
          fetchImpl,
        ),
        evmCall(
          ethRpc,
          resolverAddr,
          encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'text', args: [node, 'email'] }),
          fetchImpl,
        ),
        evmCall(
          ethRpc,
          resolverAddr,
          encodeFunctionData({ abi: ENS_RESOLVER_ABI, functionName: 'text', args: [node, 'com.twitter'] }),
          fetchImpl,
        ),
      ]);

      if (ethHex) {
        try {
          const a = decodeFunctionResult({ abi: ENS_RESOLVER_ABI, functionName: 'addr', data: ethHex }) as string;
          if (a && a !== '0x0000000000000000000000000000000000000000') {
            addresses.eth = a.toLowerCase();
            addresses.base = a.toLowerCase();
          }
        } catch {}
      }
      if (solHex) {
        try {
          const b = decodeFunctionResult({
            abi: ENS_RESOLVER_ABI,
            functionName: 'addr',
            args: [node, 501n],
            data: solHex,
          }) as `0x${string}`;
          const sol = decodeMulticoinBytes(501n, b);
          if (sol) addresses.sol = sol;
        } catch {}
      }
      if (suiHex) {
        try {
          const b = decodeFunctionResult({
            abi: ENS_RESOLVER_ABI,
            functionName: 'addr',
            args: [node, 784n],
            data: suiHex,
          }) as `0x${string}`;
          const sui = decodeMulticoinBytes(784n, b);
          if (sui) addresses.sui = sui;
        } catch {}
      }
      if (emailHex) {
        try {
          const e = (
            decodeFunctionResult({
              abi: ENS_RESOLVER_ABI,
              functionName: 'text',
              args: [node, 'email'],
              data: emailHex,
            }) as string
          ).trim();
          if (e && e.includes('@')) texts.email = e;
        } catch {}
      }
      if (twitterHex) {
        try {
          const t = (
            decodeFunctionResult({
              abi: ENS_RESOLVER_ABI,
              functionName: 'text',
              args: [node, 'com.twitter'],
              data: twitterHex,
            }) as string
          )
            .trim()
            .replace(/^@+/, '');
          if (t) texts.twitter = t;
        } catch {}
      }
    }
  }

  const evmAddr = addresses.base || addresses.eth;
  const solAddr = addresses.sol;

  const [batEth, baseUsdc, solUsdc, batSol] = await Promise.all([
    evmAddr ? readErc20Balance(ethRpc, ETH_BAT_CONTRACT, evmAddr, 18, fetchImpl) : Promise.resolve(0),
    evmAddr ? readErc20Balance(BASE_RPC, BASE_USDC_CONTRACT, evmAddr, 6, fetchImpl) : Promise.resolve(0),
    solAddr ? readSolSplBalance(solAddr, SOL_USDC_MINT, opts.heliusApiKey, fetchImpl) : Promise.resolve(0),
    solAddr ? readSolSplBalance(solAddr, SOL_BAT_MINT, opts.heliusApiKey, fetchImpl) : Promise.resolve(0),
  ]);

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const balances = {
    batEth: round2(batEth),
    batSol: round2(batSol),
    baseUsdc: round2(baseUsdc),
    solUsdc: round2(solUsdc),
  };

  let recommendedRail: EnsCommerceTarget['recommendedRail'];
  if (balances.baseUsdc > 0) {
    recommendedRail = {
      id: 'x402-base-usdc',
      label: 'x402 Base USDC ($0 ETH gas)',
      reason: `Wallet holds $${balances.baseUsdc.toFixed(2)} USDC on Base — Cryptorefills relays EIP-3009 on-chain with zero ETH gas.`,
      zeroNativeGas: true,
    };
  } else if (balances.solUsdc > 0) {
    recommendedRail = {
      id: 'x402-solana-usdc',
      label: 'x402 Solana USDC SPL ($0 SOL gas)',
      reason: `Wallet holds $${balances.solUsdc.toFixed(2)} USDC SPL on Solana — CDP facilitator sponsors SOL gas.`,
      zeroNativeGas: true,
    };
  } else if (balances.batEth > 0 || balances.batSol > 0) {
    recommendedRail = {
      id: 'bat-eth',
      label: 'Brave Rewards BAT (Cryptorefills)',
      reason: `Wallet holds ${(balances.batEth + balances.batSol).toFixed(2)} BAT — spend directly across 6,600+ Cryptorefills brands.`,
      zeroNativeGas: false,
    };
  } else {
    recommendedRail = {
      id: 'x402-base-usdc',
      label: 'x402 Base USDC ($0 ETH gas)',
      reason: 'Default zero-gas x402 rail (Base EIP-3009 USDC — no ETH required; BAT & Solana USDC SPL also supported).',
      zeroNativeGas: true,
    };
  }

  const deliveryEmail = texts.email || `${label}@passki.xyz`;
  const deliveryMode = texts.email ? 'ens-email-record' : 'passki-seal-inbox';

  return {
    ok: true,
    name: fullName,
    source,
    resolved: Boolean(addresses.eth || addresses.base || addresses.sol || addresses.btc || addresses.sui),
    addresses,
    texts,
    deliveryEmail,
    deliveryMode,
    balances,
    recommendedRail,
    x402Hosts: {
      base: CRYPTOREFILLS_X402_BASE_HOST,
      solana: CRYPTOREFILLS_X402_SOL_HOST,
      mcp: CRYPTOREFILLS_MCP_URL,
    },
  };
}

async function cryptorefillsMcpToolCall(
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<any> {
  const res = await fetchWithTimeout(
    fetchImpl,
    CRYPTOREFILLS_MCP_URL,
    {
      method: 'POST',
      headers: {
        'user-agent': 'Cryptorefills-MCP/1.0',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    },
    8000,
  );
  if (!res.ok) {
    throw new Error(`Cryptorefills MCP HTTP ${res.status}`);
  }
  const j = (await res.json()) as {
    error?: { message?: string };
    result?: {
      structuredContent?: { result?: any };
      content?: Array<{ type?: string; text?: string }>;
    };
  };
  if (j.error) throw new Error(j.error.message || 'Cryptorefills MCP error');
  if (j.result?.structuredContent?.result !== undefined) {
    return j.result.structuredContent.result;
  }
  const text = j.result?.content?.[0]?.text;
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return null;
}

export async function searchCryptorefillsCatalog(
  query: string,
  countryCode = 'US',
  fetchImpl: typeof fetch = fetch,
): Promise<CryptorefillsBrandSummary[]> {
  const cc = (countryCode || 'US').trim().toUpperCase().slice(0, 2) || 'US';
  const q = (query || 'eSIM').trim().slice(0, 80);
  const raw = await cryptorefillsMcpToolCall('searchProducts', { country_code: cc, q }, fetchImpl);
  const out: CryptorefillsBrandSummary[] = [];
  const seen = new Set<string>();
  const cats = Array.isArray(raw?.categories) ? raw.categories : [];
  for (const cat of cats) {
    const brands = Array.isArray(cat?.brands) ? cat.brands : [];
    for (const b of brands) {
      const name = String(b?.brand || b?.family || '').trim();
      if (!name) continue;
      const key = `${name.toLowerCase()}::${cc}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        brand: name,
        family: String(b?.family || name),
        category: String(b?.category || cat?.category || 'giftcard'),
        kind: String(b?.kind || cat?.kind || 'giftcard'),
        countryCode: cc,
        min: String(b?.min || ''),
        max: String(b?.max || ''),
        logoUrl: String(b?.logo_url || ''),
        outOfStock: Boolean(b?.is_out_of_stock),
      });
      if (out.length >= 12) return out;
    }
  }
  return out;
}

export async function quoteCryptorefillsBrand(
  brandName: string,
  countryCode = 'US',
  coin = 'BAT',
  fetchImpl: typeof fetch = fetch,
): Promise<CryptorefillsProductQuote[]> {
  const cc = (countryCode || 'US').trim().toUpperCase().slice(0, 2) || 'US';
  const normalizedCoin = (coin || 'BAT').trim().toUpperCase();
  const raw = await cryptorefillsMcpToolCall(
    'listProductsForCountry',
    { country_code: cc, brand_name: brandName.trim(), coin: normalizedCoin },
    fetchImpl,
  );
  const groups = Array.isArray(raw) ? raw : [];
  const quotes: CryptorefillsProductQuote[] = [];
  for (const grp of groups) {
    const prods = Array.isArray(grp?.products) ? grp.products : [];
    for (const p of prods) {
      const fv = p?.face_value;
      const priceStr =
        fv?.amount?.fixed?.price ??
        fv?.amount?.price ??
        (typeof fv?.amount?.min === 'string' ? `${fv.amount.min}-${fv.amount.max}` : null);
      quotes.push({
        productId: String(p?.product_id || ''),
        brand: brandName.trim(),
        denomination: String(p?.localized_denomination || p?.denomination || ''),
        coin: String(p?.coin || normalizedCoin),
        coinAmount: String(p?.coin_amount || ''),
        paymentMethod: String(p?.payment_method || normalizedCoin),
        deliveryType: String(p?.delivery_type || 'by_email'),
        faceValueUsd: priceStr ? String(priceStr) : null,
        currencyCode: fv?.currency_code ? String(fv.currency_code) : null,
        isDynamic: Boolean(p?.is_dynamic),
      });
      if (quotes.length >= 8) return quotes;
    }
  }
  return quotes;
}

function base64UrlToBytes(input: string): Uint8Array {
  const pad = '='.repeat((4 - (input.length % 4)) % 4);
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Verifies Cryptorefills' `X-Payment-Required-Signature` compact ES256 JWS
 * per `Cryptorefills/agents` x402 protocol spec before any wallet signs `payTo`.
 */
export async function verifyCryptorefills402Attestation(params: {
  jws: string;
  paymentRequiredHeader: string;
  sessionId: string;
  expectedOrigin: string;
  expectedPayTo: string;
  expectedNetwork: string;
  publicJwk: JsonWebKey;
  nowSec?: number;
}): Promise<{ ok: true; claims: Record<string, unknown> } | { ok: false; error: string }> {
  const parts = params.jws.split('.');
  if (parts.length !== 3) return { ok: false, error: 'Malformed compact JWS' };
  const [headerB64, payloadB64, sigB64] = parts;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64))) as { alg?: string };
    if (header.alg !== 'ES256') return { ok: false, error: `Unsupported JWS alg: ${header.alg}` };

    const key = await crypto.subtle.importKey(
      'jwk',
      params.publicJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const sigBytes = base64UrlToBytes(sigB64);
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes as BufferSource,
      signingInput as BufferSource,
    );
    if (!valid) return { ok: false, error: 'Invalid ES256 signature' };

    const claims = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64))) as Record<string, unknown>;
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    if (claims.iss !== params.expectedOrigin) return { ok: false, error: 'Attestation issuer mismatch' };
    if (claims.sid !== params.sessionId) return { ok: false, error: 'Attestation session ID mismatch' };
    if (typeof claims.exp !== 'number' || claims.exp <= nowSec) return { ok: false, error: 'Attestation expired' };

    const prDigest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(params.paymentRequiredHeader)),
    );
    const expectedHash = bytesToBase64Url(prDigest);
    if (claims.pr_sha256 !== expectedHash) return { ok: false, error: 'PAYMENT-REQUIRED hash mismatch' };
    if (String(claims.pay_to || '').toLowerCase() !== params.expectedPayTo.toLowerCase()) {
      return { ok: false, error: 'pay_to mismatch' };
    }
    if (claims.network !== params.expectedNetwork) return { ok: false, error: 'network mismatch' };

    return { ok: true, claims };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Attestation verification error' };
  }
}
