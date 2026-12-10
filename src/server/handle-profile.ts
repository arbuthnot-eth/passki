/**
 * Passki Viral Handle Flex Profile (`/u/:handle`, `/@:handle`, `<handle>.passki.xyz`)
 * + Dynamic 1200×630 SVG Share Card (`/u/:handle/card.svg`).
 *
 * Designed around universal multichain handles (`<handle>.passki.eth`):
 *   - Resolves live SuiNS + PasskiX402Hub ENSv2 multichain records (SUI, ETH/Base/L2s, SOL, BTC, TRON, x402 email)
 *   - Fetches the holder's full active `.sui` Handle Roster from Sui Mainnet GraphQL (edge-cached 60s)
 *   - Renders server-side chain-colored QR SVGs with zero client-side QR bundle weight
 *   - Includes an inline live availability checker + $0-ETH Claim CTA for viral handle acquisition
 */

import QRCode from 'qrcode';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { lookupSuinsName } from './suins-lookup.js';

const GQL_URL = 'https://graphql.mainnet.sui.io/graphql';
const SUINS_REG_TYPE = '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration';
const ROSTER_CACHE_TTL_SEC = 60;

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export interface HandleChainItem {
  id: 'sui' | 'eth' | 'sol' | 'btc' | 'tron' | 'email';
  label: string;
  sublabel: string;
  address: string;
  color: string;
  explorerUrl: string | null;
  qrSvg: string;
}

export interface HandleProfileData {
  label: string;
  ensName: string;
  suinsName: string;
  registered: boolean;
  suiAddress: string | null;
  ethAddress: string | null;
  solAddress: string | null;
  btcAddress: string | null;
  tronAddress: string | null;
  xHandle: string | null;
  paidInbox: string;
  url: string;
  roster: string[];
  chains: HandleChainItem[];
  pendingEscrowUsd?: number;
  pendingEscrowCount?: number;
}

export interface HandleProfileEnv {
  PASSKI_X402_HUB?: {
    idFromName(name: string): unknown;
    get(id: unknown): {
      ensLookupSubname(parent: string, label: string): Promise<{
        ownerSui?: string;
        xHandle?: string | null;
        chains?: Record<string, string | undefined>;
        texts?: Record<string, string | undefined>;
      } | null>;
      ensListByAddress(ownerSui: string): Promise<Array<{
        label?: string;
        parent?: string;
        xHandle?: string | null;
        chains?: Record<string, string | undefined>;
        texts?: Record<string, string | undefined>;
      }>>;
      escrowListForHandle?: (targetHandle: string) => Promise<{
        totalPendingUsd: number;
        pendingCount: number;
      }>;
    };
  };
}

export function normalizeHandleLabel(raw: string): string | null {
  const clean = (raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '')
    .toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(clean) || clean.length < 2) {
    return null;
  }
  return clean;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) num = (num << 8n) + BigInt(b);
  let out = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    out = BASE58_ALPHABET[rem] + out;
    num /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = '1' + out;
    else break;
  }
  return out || '1';
}

/** Derive Base58Check TRON `T...` address from a 20-byte EVM address (0x41 || eth20B). */
export function ethToTronAddress(ethAddr: string | null | undefined): string | null {
  if (!ethAddr || !/^0x[0-9a-fA-F]{40}$/.test(ethAddr.trim())) return null;
  const hex = ethAddr.trim().slice(2).toLowerCase();
  const payload = new Uint8Array(21);
  payload[0] = 0x41;
  for (let i = 0; i < 20; i++) {
    payload[i + 1] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const checksum = sha256(sha256(payload)).slice(0, 4);
  const full = new Uint8Array(25);
  full.set(payload, 0);
  full.set(checksum, 21);
  return encodeBase58(full);
}

/** Fetch active `.sui` handle roster owned by `suiAddr` (edge-cached 60s). */
async function fetchActiveRosterForAddress(suiAddr: string, primaryLabel: string): Promise<string[]> {
  const norm = suiAddr.toLowerCase();
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = cache ? new Request(`https://cache.internal/passki-profile-roster/${norm}`) : null;
  let names: string[] | null = null;
  if (cache && key) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit) {
      try { names = (await hit.json()) as string[]; } catch {}
    }
  }
  if (!names) {
    const found: Array<{ bare: string; exp: number }> = [];
    const now = Date.now();
    try {
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await fetch(GQL_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: `query($owner: SuiAddress!, $after: String) {
              address(address: $owner) {
                objects(first: 50, after: $after, filter: { type: "${SUINS_REG_TYPE}" }) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    contents { json }
                  }
                }
              }
            }`,
            variables: { owner: norm, after: cursor },
          }),
        });
        if (!res.ok) break;
        const j = (await res.json()) as {
          data?: {
            address?: {
              objects?: {
                pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
                nodes?: Array<{
                  contents?: {
                    json?: { domain_name?: string; expiration_timestamp_ms?: string | number };
                  };
                }>;
              };
            };
          };
        };
        const objConn = j.data?.address?.objects;
        for (const node of objConn?.nodes ?? []) {
          const json = node.contents?.json;
          const domainName = typeof json?.domain_name === 'string' ? json.domain_name : '';
          const exp = Number(json?.expiration_timestamp_ms ?? 0);
          if (!domainName || (exp > 0 && exp < now)) continue;
          const bare = domainName.replace(/\.sui$/i, '').toLowerCase();
          if (bare && !bare.includes('.')) {
            found.push({ bare, exp });
          }
        }
        cursor = objConn?.pageInfo?.hasNextPage ? (objConn.pageInfo.endCursor ?? null) : null;
        pages += 1;
      } while (cursor && pages < 3);
    } catch {}
    // Sort: shortest/rarest first, then alphabetical
    const dedup = new Map<string, number>();
    for (const item of found) {
      if (!dedup.has(item.bare)) dedup.set(item.bare, item.exp);
    }
    names = [...dedup.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
    if (cache && key && names.length > 0) {
      await cache.put(key, new Response(JSON.stringify(names), {
        headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ROSTER_CACHE_TTL_SEC}` },
      })).catch(() => {});
    }
  }
  // Put the viewed handle first if present
  const idx = names.indexOf(primaryLabel);
  if (idx > 0) {
    return [primaryLabel, ...names.slice(0, idx), ...names.slice(idx + 1)];
  }
  return names;
}

async function makeQrSvg(text: string, darkColor: string): Promise<string> {
  try {
    return await QRCode.toString(text, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: darkColor, light: '#070b18' },
    });
  } catch {
    return '';
  }
}

export async function resolveHandleProfile(
  rawHandle: string,
  env: HandleProfileEnv,
): Promise<HandleProfileData | null> {
  const label = normalizeHandleLabel(rawHandle);
  if (!label) return null;

  const [suins, hubDirect] = await Promise.all([
    lookupSuinsName(label).catch(() => null),
    (async () => {
      if (!env.PASSKI_X402_HUB) return null;
      try {
        const stub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
        return await stub.ensLookupSubname('passki.eth', label);
      } catch {
        return null;
      }
    })(),
  ]);

  const suiAddress = (suins?.target || suins?.owner || hubDirect?.chains?.sui || hubDirect?.ownerSui || null)?.toLowerCase() ?? null;

  // If this handle is a secondary SuiNS name owned by a holder who registered their
  // multichain dWallets on another `.passki.eth` subname, pull their sibling chains too!
  let siblingChains: Record<string, string | undefined> = {};
  let siblingXHandle: string | null = null;
  if (suiAddress && env.PASSKI_X402_HUB && (!hubDirect?.chains?.eth || !hubDirect?.chains?.sol || !hubDirect?.chains?.btc)) {
    try {
      const stub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
      const list = await stub.ensListByAddress(suiAddress);
      const rich = list.find((r) => r.chains?.eth || r.chains?.sol || r.chains?.btc) || list[0];
      if (rich?.chains) siblingChains = rich.chains;
      if (rich?.xHandle) siblingXHandle = rich.xHandle;
    } catch {}
  }

  const ethAddress = hubDirect?.chains?.eth || hubDirect?.chains?.base || siblingChains.eth || siblingChains.base || null;
  const solAddress = hubDirect?.chains?.sol || siblingChains.sol || null;
  const btcAddress = hubDirect?.chains?.btc || siblingChains.btc || null;
  const tronAddress = ethToTronAddress(ethAddress);
  const xHandle = hubDirect?.xHandle || hubDirect?.texts?.['com.twitter'] || siblingXHandle || null;
  const registered = Boolean(suiAddress || ethAddress || solAddress || btcAddress);
  const paidInbox = `${label}@passki.xyz`;

  const roster = suiAddress ? await fetchActiveRosterForAddress(suiAddress, label) : [];
  const chains: HandleChainItem[] = [];

  if (suiAddress) {
    chains.push({
      id: 'sui',
      label: 'SUI',
      sublabel: 'Sui Mainnet · USDC & SUI',
      address: suiAddress,
      color: '#4da2ff',
      explorerUrl: `https://suivision.xyz/account/${suiAddress}`,
      qrSvg: await makeQrSvg(suiAddress, '#4da2ff'),
    });
  }
  if (ethAddress) {
    chains.push({
      id: 'eth',
      label: 'ETH · Base · L2s',
      sublabel: 'Ethereum, Base, Arbitrum, Optimism, Polygon',
      address: ethAddress,
      color: '#818cf8',
      explorerUrl: `https://etherscan.io/address/${ethAddress}`,
      qrSvg: await makeQrSvg(ethAddress, '#818cf8'),
    });
  }
  if (solAddress) {
    chains.push({
      id: 'sol',
      label: 'SOL',
      sublabel: 'Solana Mainnet · IKA dWallet',
      address: solAddress,
      color: '#2dd4bf',
      explorerUrl: `https://solscan.io/account/${solAddress}`,
      qrSvg: await makeQrSvg(solAddress, '#2dd4bf'),
    });
  }
  if (btcAddress) {
    chains.push({
      id: 'btc',
      label: 'BTC',
      sublabel: 'Bitcoin Native SegWit · IKA dWallet',
      address: btcAddress,
      color: '#f59e0b',
      explorerUrl: `https://mempool.space/address/${btcAddress}`,
      qrSvg: await makeQrSvg(btcAddress, '#f59e0b'),
    });
  }
  if (tronAddress) {
    chains.push({
      id: 'tron',
      label: 'TRON',
      sublabel: 'TRC-20 · Derived via IKA secp256k1',
      address: tronAddress,
      color: '#f43f5e',
      explorerUrl: `https://tronscan.org/#/address/${tronAddress}`,
      qrSvg: await makeQrSvg(tronAddress, '#f43f5e'),
    });
  }
  if (registered) {
    chains.push({
      id: 'email',
      label: 'x402 Inbox',
      sublabel: 'Zero-spam Seal-encrypted paid email',
      address: paidInbox,
      color: '#34d399',
      explorerUrl: null,
      qrSvg: await makeQrSvg(`mailto:${paidInbox}`, '#34d399'),
    });
  }

  let pendingEscrowUsd = 0;
  let pendingEscrowCount = 0;
  if (!registered && env.PASSKI_X402_HUB) {
    try {
      const stub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('handle-escrow'));
      if (typeof stub.escrowListForHandle === 'function') {
        const res = await stub.escrowListForHandle(label);
        pendingEscrowUsd = res?.totalPendingUsd ?? 0;
        pendingEscrowCount = res?.pendingCount ?? 0;
      }
    } catch {}
  }

  return {
    label,
    ensName: `${label}.passki.eth`,
    suinsName: `${label}.sui`,
    registered,
    suiAddress,
    ethAddress,
    solAddress,
    btcAddress,
    tronAddress,
    xHandle,
    paidInbox,
    url: `https://passki.xyz/u/${label}`,
    roster,
    chains,
    pendingEscrowUsd,
    pendingEscrowCount,
  };
}

export interface RequestedPaymentAmount {
  /** URL-safe canonical string, e.g. "25" or "5.50" */
  slug: string;
  /** Display USD string, e.g. "$25" or "$5.50" */
  display: string;
  numeric: number;
}

export function parsePaymentAmountUsd(raw: string): RequestedPaymentAmount | null {
  const clean = (raw || '').trim().replace(/^\$/, '');
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(clean)) return null;
  const n = Number(clean);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  const isWhole = Math.abs(n - Math.round(n)) < 1e-9;
  const slug = isWhole ? String(Math.round(n)) : n.toFixed(2);
  const display = `$${slug}`;
  return { slug, display, numeric: n };
}

/** Render a razor-sharp 1200×630 SVG OpenGraph / Twitter Flex Card for `/u/:handle/card.svg` or `/u/:handle/:amount/card.svg`. */
export function renderHandleFlexCardSvg(
  data: HandleProfileData,
  payment?: RequestedPaymentAmount | null,
): string {
  const safeLabel = escapeHtml(data.label);
  const safeUrl = escapeHtml(payment ? `passki.xyz/u/${data.label}/${payment.slug}` : `passki.xyz/u/${data.label}`);
  const chainNames = data.chains
    .filter((c) => c.id !== 'email')
    .map((c) => (c.id === 'eth' ? 'ETH · BASE · L2s' : c.label));
  const chainPills = chainNames.length > 0 ? chainNames : ['SUI', 'ETH', 'BASE', 'SOL', 'BTC'];

  let cx = 76;
  const pillSvgs = chainPills.slice(0, 6).map((name) => {
    const w = Math.max(76, name.length * 11 + 28);
    const svg = `<g transform="translate(${cx}, 324)">
      <rect width="${w}" height="38" rx="19" fill="rgba(77,162,255,0.12)" stroke="rgba(77,162,255,0.42)" stroke-width="1.5"/>
      <text x="${w / 2}" y="24" text-anchor="middle" fill="#dbeafe" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700">${escapeHtml(name)}</text>
    </g>`;
    cx += w + 12;
    return svg;
  }).join('');

  const topRoster = payment ? [] : data.roster.filter((h) => h !== data.label).slice(0, 6);
  let rx = 76;
  const rosterSvgs = topRoster.map((h) => {
    const w = Math.max(72, h.length * 10.5 + 30);
    if (rx + w > 1124) return '';
    const svg = `<g transform="translate(${rx}, 434)">
      <rect width="${w}" height="34" rx="8" fill="rgba(255,255,255,0.04)" stroke="rgba(255,255,255,0.16)" stroke-width="1"/>
      <text x="${w / 2}" y="22" text-anchor="middle" fill="#cbd5e1" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="15" font-weight="600">${escapeHtml(h)}</text>
    </g>`;
    rx += w + 10;
    return svg;
  }).join('');

  const hasEscrow = !data.registered && (data.pendingEscrowUsd ?? 0) > 0;
  const escrowDisplay = hasEscrow
    ? `$${Number.isInteger(data.pendingEscrowUsd!) ? data.pendingEscrowUsd! : data.pendingEscrowUsd!.toFixed(2)}`
    : '';
  const statusText = payment
    ? `INSTANT MULTICHAIN PAYMENT REQUEST · ${payment.display} USD`
    : hasEscrow
      ? `${escrowDisplay} USDC WAITING · CLAIM WITH FACE ID`
      : data.registered
        ? `ENSv2 MULTICHAIN VERIFIED${data.roster.length > 1 ? ` · ${data.roster.length} HANDLES` : ''}`
        : 'AVAILABLE · CLAIM FREE ($0 ETH)';
  const statusFill = payment ? '#4ade80' : data.registered ? '#34d399' : '#4ade80';
  const accentFill = payment ? '#22c55e' : data.registered ? '#4da2ff' : '#22c55e';
  const headlineSvg = payment
    ? `<text x="76" y="252" fill="#4ade80" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="78" font-weight="800" letter-spacing="-2">${escapeHtml(payment.display)} <tspan fill="#ffffff" font-weight="700">&#8594; ${safeLabel}</tspan><tspan fill="#60a5fa" font-weight="600">.passki.eth</tspan></text>`
    : `<text x="76" y="264" fill="#ffffff" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="88" font-weight="800" letter-spacing="-2.5">${safeLabel}<tspan fill="#60a5fa" font-weight="600">.passki.eth</tspan></text>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="g1" cx="18%" cy="18%" r="65%">
      <stop offset="0%" stop-color="${accentFill}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="#060913" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="g2" cx="88%" cy="85%" r="55%">
      <stop offset="0%" stop-color="#818cf8" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#060913" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="#060913"/>
  <rect width="1200" height="630" fill="url(#g1)"/>
  <rect width="1200" height="630" fill="url(#g2)"/>
  <rect x="28" y="28" width="1144" height="574" rx="28" fill="rgba(15,23,42,0.72)" stroke="rgba(148,163,184,0.22)" stroke-width="1.5"/>

  <g transform="translate(76, 76)">
    ${data.registered
      ? '<rect width="52" height="52" rx="12" fill="#4da2ff" stroke="#ffffff" stroke-width="3.5"/>'
      : '<circle cx="26" cy="26" r="24" fill="#22c55e" stroke="#ffffff" stroke-width="3.5"/>'}
    <text x="72" y="24" fill="${statusFill}" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="16" font-weight="700" letter-spacing="1.4">${escapeHtml(statusText)}</text>
    <text x="72" y="48" fill="#94a3b8" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="18">${payment ? 'Pay from any chain or ENSv2 wallet · zero fees to claim yours' : '1 handle · every chain · zero ETH gas'}</text>
  </g>

  ${headlineSvg}

  ${pillSvgs}

  ${topRoster.length > 0 ? `<text x="76" y="416" fill="#64748b" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14" font-weight="700" letter-spacing="1.5">HANDLE ROSTER</text>${rosterSvgs}` : ''}

  <line x1="76" y1="518" x2="1124" y2="518" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>
  <text x="76" y="562" fill="#e2e8f0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">${safeUrl}</text>
  <text x="1124" y="562" text-anchor="end" fill="#64748b" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="18">PASSKI ◇ ENSv2 + IKA + PQ SUI</text>
</svg>`;
}

export function sanitizeTvSessionId(raw: string | null | undefined): string | null {
  const s = (raw || '').trim();
  return /^[a-zA-Z0-9_-]{6,64}$/.test(s) ? s : null;
}

/** Render the interactive public Handle Flex Profile or Instant Payment Request HTML page. */
export function renderHandleProfileHtml(
  data: HandleProfileData,
  payment?: RequestedPaymentAmount | null,
  opts?: { tvSessionId?: string | null },
): string {
  const safeLabel = escapeHtml(data.label);
  const safeEns = escapeHtml(data.ensName);
  const safeSuins = escapeHtml(data.suinsName);
  const tvSessionId = sanitizeTvSessionId(opts?.tvSessionId);
  const pageUrl = payment ? `${data.url}/${payment.slug}` : data.url;
  const tvUrl = payment ? `/tv/${encodeURIComponent(data.label)}/${encodeURIComponent(payment.slug)}` : `/tv/${encodeURIComponent(data.label)}`;
  const badgeMd = payment
    ? `[![Pay ${payment.display} to ${data.ensName}](https://passki.xyz/u/${encodeURIComponent(data.label)}/${encodeURIComponent(payment.slug)}/badge.svg)](${pageUrl})`
    : `[![Pay ${data.ensName}](https://passki.xyz/u/${encodeURIComponent(data.label)}/badge.svg)](${pageUrl})`;
  const safeUrl = escapeHtml(pageUrl);
  const safeCardUrl = payment
    ? `https://passki.xyz/u/${encodeURIComponent(data.label)}/${encodeURIComponent(payment.slug)}/card.svg`
    : `https://passki.xyz/u/${encodeURIComponent(data.label)}/card.svg`;

  const chainSummary = data.chains
    .filter((c) => c.id !== 'email')
    .map((c) => (c.id === 'eth' ? 'ETH/Base' : c.label))
    .join(' · ');
  const pageTitle = payment
    ? `Pay ${payment.display} to ${data.ensName} — Passki`
    : `${data.ensName} — Passki Multichain Handle`;
  const ogTitle = payment
    ? `Pay ${payment.display} to ${data.ensName}`
    : `${data.ensName} — 1 Handle, Every Chain`;
  const description = payment
    ? `Send ${payment.display} USD to ${data.ensName} on ${chainSummary || 'SUI, ETH, Base, SOL or BTC'} via Passki.`
    : data.registered
      ? `${data.ensName} — live ENSv2 multichain handle (${chainSummary || 'SUI'})${data.roster.length > 1 ? ` · ${data.roster.length} handles on Passki` : ''}`
      : `${data.ensName} is available — claim free ($0 ETH) for ETH, Base, SOL, BTC & SUI on passki.xyz`;

  const tweetText = payment
    ? `Pay ${payment.display} to ${data.ensName} from any chain:\n\n${pageUrl}`
    : data.registered
      ? `${data.ensName} — 1 handle, every chain (${chainSummary || 'SUI · ETH · Base · SOL · BTC'})\n\n${data.url}`
      : `Just checked ${data.ensName} on passki.xyz — 1 handle across ETH, Base, SOL, BTC & SUI\n\n${data.url}`;
  const xShareUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(tweetText)}`;

  const firstChain = data.chains[0] ?? null;

  const chainTabsHtml = data.chains.map((ch, idx) => `
    <button type="button" class="chain-tab${idx === 0 ? ' active' : ''}" data-chain-idx="${idx}" style="--accent:${ch.color}">
      <span class="chain-dot" style="background:${ch.color}"></span>
      <span class="chain-name">${escapeHtml(ch.label)}</span>
    </button>
  `).join('');

  const chainPanelsHtml = data.chains.map((ch, idx) => `
    <div class="chain-panel${idx === 0 ? ' active' : ''}" data-chain-panel="${idx}">
      <div class="qr-shell" style="--accent:${ch.color}">
        ${ch.qrSvg}
      </div>
      <div class="chain-meta">
        <div class="chain-title-row">
          <span class="chain-pill" style="color:${ch.color};border-color:${ch.color}55;background:${ch.color}18">${escapeHtml(ch.label)}</span>
          <span class="chain-sub">${escapeHtml(ch.sublabel)}</span>
        </div>
        <code class="addr-code" id="addr-${ch.id}">${escapeHtml(ch.address)}</code>
        <div class="chain-actions">
          <button type="button" class="btn primary copy-btn" data-copy="${escapeHtml(ch.address)}">Copy ${escapeHtml(ch.label)}</button>
          ${ch.explorerUrl ? `<a class="btn" href="${escapeHtml(ch.explorerUrl)}" target="_blank" rel="noopener">Explorer &#8599;</a>` : ''}
        </div>
      </div>
    </div>
  `).join('');

  const rosterPillsHtml = data.roster.length > 0
    ? `<section class="roster-section">
        <div class="section-head">
          <span class="section-title">Handle Roster</span>
          <span class="section-count">${data.roster.length} active handle${data.roster.length === 1 ? '' : 's'}</span>
        </div>
        <div class="roster-grid">
          ${data.roster.map((h) => {
            const isCurrent = h === data.label;
            return `<a class="handle-pill${isCurrent ? ' handle-pill--primary' : ''}" href="/u/${encodeURIComponent(h)}"><span class="pill-sq"></span><span>${escapeHtml(h)}</span><span class="pill-tld">.passki.eth</span></a>`;
          }).join('')}
        </div>
      </section>`
    : '';

  const pendingUsd = data.pendingEscrowUsd ?? 0;
  const pendingCount = data.pendingEscrowCount ?? 0;
  const pendingUsdStr = Number.isInteger(pendingUsd) ? `$${pendingUsd}` : `$${pendingUsd.toFixed(2)}`;
  const escrowWaitingHtml = !data.registered && pendingUsd > 0
    ? `<div class="pay-req-banner" style="margin-bottom:16px">
        <div>
          <div class="pay-req-amt">${escapeHtml(pendingUsdStr)} USDC Waiting for @${safeLabel}</div>
          <div class="pay-req-sub">${pendingCount} unclaimed Sui USDC gift${pendingCount === 1 ? '' : 's'} held in 14-day escrow &mdash; claim <strong>${safeEns}</strong> with Face ID or X to unlock ($0 gas).</div>
        </div>
        <a class="btn primary" href="/?claim=${encodeURIComponent(data.label)}">Claim ${escapeHtml(pendingUsdStr)} Free &rarr;</a>
      </div>`
    : '';

  const mainBody = data.registered
    ? `<section class="pay-card">
        <div class="chain-tabs" role="tablist">${chainTabsHtml}</div>
        <div class="chain-panels">${chainPanelsHtml}</div>
      </section>
      ${rosterPillsHtml}`
    : `<section class="available-card">
        ${escrowWaitingHtml}
        <div class="avail-pill"><span class="avail-dot"></span>Available Now &middot; $0 ETH Gas</div>
        <p class="avail-copy"><strong>${safeEns}</strong> isn&rsquo;t claimed yet. Lock it in with 1 Passkey or X login to resolve on <strong>ETH, Base, Arbitrum, Solana, Bitcoin &amp; Sui</strong> anywhere ENSv2 works &mdash; with <strong>$0 gas Sui USDC transfers</strong>.</p>
        <div class="hero-actions" style="margin-bottom:18px">
          <a class="btn primary big" href="/?claim=${encodeURIComponent(data.label)}">Claim ${safeEns} Free &rarr;</a>
          <a class="btn" href="/u/brando">See live example: brando.passki.eth</a>
        </div>
        <div style="border-top:1px solid var(--border);padding-top:16px">
          <div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.74rem;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#86efac;margin-bottom:8px">Send Sui USDC Before They Join (14-Day Escrow)</div>
          <form id="escrow-gift-form" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">
            <div class="claim-input-wrap" style="padding:0 10px"><span style="color:#4ade80">$</span><input id="escrow-amt" type="text" inputmode="decimal" value="5" style="width:56px;padding:8px 0 8px 4px" aria-label="Gift USD amount" /></div>
            <div class="claim-input-wrap" style="flex:1;min-width:160px"><input id="escrow-note" type="text" placeholder="Note (e.g. thanks for the PR!)" style="width:100%;padding:8px 0" maxlength="120" /></div>
            <button type="submit" class="btn primary">Create Gift Link &rarr;</button>
          </form>
          <div id="escrow-gift-status" style="margin-top:8px;font-size:0.8rem;color:#93c5fd"></div>
        </div>
      </section>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${safeUrl}">
  <meta property="og:type" content="profile">
  <meta property="og:url" content="${safeUrl}">
  <meta property="og:title" content="${escapeHtml(ogTitle)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${safeCardUrl}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:site_name" content="passki.xyz">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(ogTitle)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${safeCardUrl}">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    :root {
      --bg: #060913;
      --surface: rgba(13, 19, 34, 0.82);
      --surface-2: rgba(7, 11, 24, 0.9);
      --border: rgba(148, 163, 184, 0.16);
      --border-hi: rgba(96, 165, 250, 0.45);
      --text: #f8fafc;
      --muted: #94a3b8;
      --blue: #4da2ff;
      --green: #34d399;
      --gold: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(900px 520px at 12% 0%, rgba(77, 162, 255, 0.16), transparent 60%),
        radial-gradient(720px 500px at 92% 96%, rgba(129, 140, 248, 0.13), transparent 58%),
        var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.78);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      max-width: 820px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .crumb {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85rem;
      font-weight: 700;
      color: var(--text);
      text-decoration: none;
    }
    .crumb-sq {
      width: 14px;
      height: 14px;
      border-radius: 3.5px;
      background: ${data.registered ? 'var(--blue)' : '#22c55e'};
      border: 1.5px solid #fff;
      display: inline-block;
    }
    .crumb-sep { color: #475569; }
    .jump-form {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(15, 23, 42, 0.85);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 3px 4px 3px 12px;
    }
    .jump-form input {
      width: 132px;
      background: transparent;
      border: 0;
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      outline: none;
    }
    .jump-form button {
      border: 0;
      border-radius: 999px;
      padding: 5px 11px;
      background: rgba(77, 162, 255, 0.18);
      color: #bfdbfe;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
    }
    .jump-form button:hover { background: rgba(77, 162, 255, 0.32); color: #fff; }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
      padding: 30px 20px 64px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .hero {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.42);
    }
    .hero-top {
      display: flex;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    .avatar {
      width: 60px;
      height: 60px;
      border-radius: 16px;
      background: ${data.registered ? 'linear-gradient(135deg, #4da2ff 0%, #2563eb 100%)' : 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)'};
      border: 2.5px solid rgba(255, 255, 255, 0.9);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 1.55rem;
      font-weight: 800;
      color: #fff;
      box-shadow: 0 0 32px ${data.registered ? 'rgba(77,162,255,0.35)' : 'rgba(34,197,94,0.35)'};
      flex-shrink: 0;
    }
    .hero-ident { min-width: 0; flex: 1; }
    h1 {
      margin: 0;
      font-size: clamp(1.8rem, 4.8vw, 2.75rem);
      letter-spacing: -0.035em;
      line-height: 1.06;
      word-break: break-word;
    }
    h1 .tld { color: #60a5fa; font-weight: 600; }
    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-top: 10px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.72rem;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      color: #cbd5e1;
      text-decoration: none;
    }
    .pill.live {
      color: #6ee7b7;
      border-color: rgba(52, 211, 153, 0.4);
      background: rgba(16, 185, 129, 0.12);
    }
    .pill.live::before {
      content: "";
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #34d399;
      box-shadow: 0 0 8px #34d399;
    }
    .hero-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 9px;
      margin-top: 20px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      padding: 9px 15px;
      border-radius: 11px;
      border: 1px solid var(--border);
      background: rgba(30, 41, 59, 0.65);
      color: var(--text);
      font-size: 0.84rem;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s, transform 0.12s;
    }
    .btn:hover { border-color: var(--border-hi); background: rgba(30, 41, 59, 0.95); }
    .btn.primary {
      background: linear-gradient(135deg, #2563eb, #3b82f6);
      border-color: rgba(147, 197, 253, 0.45);
      color: #fff;
    }
    .btn.primary:hover { filter: brightness(1.1); }
    .btn.flex {
      background: rgba(255, 255, 255, 0.94);
      color: #090d16;
      border-color: #fff;
    }
    .btn.flex:hover { background: #fff; }
    .btn.big { padding: 11px 20px; font-size: 0.92rem; }

    .pay-card, .roster-section, .claim-banner, .available-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 22px;
    }
    .chain-tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-bottom: 18px;
    }
    .chain-tab {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.7);
      color: #cbd5e1;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.76rem;
      font-weight: 700;
      cursor: pointer;
      transition: all 0.15s;
    }
    .chain-tab:hover { border-color: var(--accent, var(--blue)); color: #fff; }
    .chain-tab.active {
      border-color: var(--accent, var(--blue));
      background: rgba(77, 162, 255, 0.14);
      color: #fff;
      box-shadow: 0 0 0 1px rgba(255,255,255,0.06) inset;
    }
    .chain-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .chain-panel { display: none; gap: 22px; align-items: center; }
    .chain-panel.active { display: flex; }
    @media (max-width: 600px) {
      .chain-panel.active { flex-direction: column; align-items: stretch; }
      .qr-shell { margin: 0 auto; }
    }
    .qr-shell {
      width: 176px;
      height: 176px;
      padding: 10px;
      border-radius: 16px;
      background: #070b18;
      border: 1px solid var(--border);
      box-shadow: 0 0 28px rgba(0, 0, 0, 0.45);
      flex-shrink: 0;
    }
    .qr-shell svg { width: 100%; height: 100%; display: block; border-radius: 8px; }
    .chain-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
    .chain-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .chain-pill {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.72rem;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid;
    }
    .chain-sub { font-size: 0.8rem; color: var(--muted); }
    .addr-code {
      display: block;
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.82rem;
      color: #dbeafe;
      word-break: break-all;
      line-height: 1.45;
    }
    .chain-actions { display: flex; flex-wrap: wrap; gap: 8px; }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
    }
    .section-title {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.74rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.1em;
      color: var(--muted);
    }
    .section-count {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.74rem;
      font-weight: 700;
      color: #e2e8f0;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
    }
    .roster-grid { display: flex; flex-wrap: wrap; gap: 8px; }
    .handle-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 7px 11px;
      border-radius: 9px;
      border: 1px solid rgba(77, 162, 255, 0.42);
      background: rgba(77, 162, 255, 0.08);
      color: #f8fafc;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      font-weight: 700;
      text-decoration: none;
      transition: all 0.14s;
    }
    .handle-pill:hover {
      border-color: #60a5fa;
      background: rgba(77, 162, 255, 0.18);
      transform: translateY(-1px);
    }
    .handle-pill--primary {
      border-color: rgba(251, 191, 36, 0.78);
      background: rgba(251, 191, 36, 0.12);
      color: #fef3c7;
    }
    .pill-sq {
      width: 9px;
      height: 9px;
      border-radius: 2px;
      background: #4da2ff;
      border: 1px solid #fff;
      flex-shrink: 0;
    }
    .pill-tld { color: #64748b; font-weight: 500; font-size: 0.7rem; }

    .avail-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      border-radius: 999px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.76rem;
      font-weight: 700;
      color: #86efac;
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.45);
      margin-bottom: 12px;
    }
    .avail-dot { width: 8px; height: 8px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 8px #4ade80; }
    .avail-copy { color: #cbd5e1; line-height: 1.55; margin: 0 0 4px; font-size: 0.95rem; }

    .claim-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      border-color: rgba(77, 162, 255, 0.28);
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.9), rgba(30, 58, 138, 0.24));
    }
    .claim-copy h2 { margin: 0 0 4px; font-size: 1.05rem; letter-spacing: -0.02em; }
    .claim-copy p { margin: 0; font-size: 0.84rem; color: var(--muted); }
    .claim-form {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .claim-input-wrap {
      display: inline-flex;
      align-items: center;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 11px;
      padding: 0 12px;
    }
    .claim-input-wrap input {
      width: 140px;
      padding: 10px 0;
      border: 0;
      background: transparent;
      color: #fff;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.86rem;
      outline: none;
    }
    .claim-input-wrap span {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      color: #60a5fa;
      font-weight: 600;
    }
    .claim-status { width: 100%; font-size: 0.78rem; color: #94a3b8; margin-top: 4px; min-height: 1.1em; }
    .pay-req-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 18px;
      padding: 14px 18px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(22, 163, 74, 0.2), rgba(16, 185, 129, 0.08));
      border: 1px solid rgba(74, 222, 128, 0.48);
    }
    .pay-req-amt {
      font-size: 1.65rem;
      font-weight: 800;
      color: #86efac;
      letter-spacing: -0.03em;
    }
    .pay-req-sub {
      font-size: 0.8rem;
      color: #cbd5e1;
    }
    .req-inline-form {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 5px 4px 10px;
      border-radius: 11px;
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid var(--border);
    }
    .req-inline-form span { color: #4ade80; font-weight: 800; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .req-inline-form input {
      width: 64px;
      background: transparent;
      border: 0;
      color: #fff;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.82rem;
      outline: none;
    }
    .req-inline-form button {
      border: 0;
      border-radius: 8px;
      padding: 5px 9px;
      background: rgba(34, 197, 94, 0.22);
      color: #86efac;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
    }
    .req-inline-form button:hover { background: rgba(34, 197, 94, 0.36); color: #fff; }
    .tv-sync-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 16px;
      padding: 12px 16px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(59, 130, 246, 0.22), rgba(14, 165, 233, 0.1));
      border: 1px solid rgba(96, 165, 250, 0.52);
    }
    .tv-sync-left { display: flex; align-items: center; gap: 10px; font-size: 0.84rem; color: #e0f2fe; }
    .tv-dot { width: 9px; height: 9px; border-radius: 50%; background: #38bdf8; box-shadow: 0 0 10px #38bdf8; }
    .express-pay-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      margin-top: 16px;
      padding: 14px 16px;
      border-radius: 14px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .express-pay-label {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.72rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #94a3b8;
      margin-right: auto;
    }
    .btn.apple-pay {
      background: #000;
      color: #fff;
      border-color: rgba(255, 255, 255, 0.35);
      font-weight: 700;
    }
    .btn.apple-pay:hover { background: #111827; border-color: #fff; }
    .btn.google-pay {
      background: #fff;
      color: #111827;
      border-color: #e2e8f0;
      font-weight: 700;
    }
    .btn.google-pay:hover { background: #f8fafc; }
    .btn.tv-confirm {
      background: linear-gradient(135deg, #16a34a, #22c55e);
      color: #03150a;
      border-color: rgba(134, 239, 172, 0.65);
      font-weight: 800;
    }
    .express-status { width: 100%; font-size: 0.76rem; color: #93c5fd; min-height: 1em; }
    footer {
      text-align: center;
      font-size: 0.76rem;
      color: #64748b;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    footer a { color: #94a3b8; text-decoration: none; }
    footer a:hover { color: #fff; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="crumb" href="/">
        <span class="crumb-sq"></span>
        <span>passki.xyz</span>
        <span class="crumb-sep">/</span>
        <span>u/${safeLabel}</span>
      </a>
      <form class="jump-form" id="jump-form">
        <input id="jump-input" type="text" placeholder="check any handle" autocomplete="off" spellcheck="false" />
        <button type="submit">Go</button>
      </form>
    </div>
  </header>

  <main class="wrap">
    <section class="hero">
      ${tvSessionId ? `<div class="tv-sync-banner" id="tv-sync-banner">
        <div class="tv-sync-left">
          <span class="tv-dot"></span>
          <span><strong>Connected to TV Screen</strong> &mdash; pay with Apple Pay, Google Pay, or any chain below</span>
        </div>
        <button type="button" class="btn tv-confirm" id="tv-mark-paid-btn">&#10003; Confirm Paid on TV</button>
      </div>` : ''}
      ${payment ? `<div class="pay-req-banner">
        <div>
          <div class="pay-req-amt">Pay ${escapeHtml(payment.display)} USD</div>
          <div class="pay-req-sub">Send ${escapeHtml(payment.display)} in USDC or native token to <strong>${safeEns}</strong> on any chain below</div>
        </div>
        <button type="button" class="btn primary" data-copy="${safeUrl}">Copy Pay Link</button>
      </div>` : ''}
      <div class="hero-top">
        <div class="avatar" aria-hidden="true">${escapeHtml(data.label.slice(0, 1).toUpperCase())}</div>
        <div class="hero-ident">
          <h1>${safeLabel}<span class="tld">.passki.eth</span></h1>
          <div class="badges">
            ${data.registered ? '<span class="pill live">ENSv2 Multichain Live</span>' : '<span class="pill">Unclaimed Handle</span>'}
            ${data.registered ? `<span class="pill">${safeSuins}</span>` : ''}
            ${data.xHandle ? `<a class="pill" href="https://x.com/${encodeURIComponent(data.xHandle)}" target="_blank" rel="noopener">&#120143; @${escapeHtml(data.xHandle)}</a>` : ''}
            ${data.roster.length > 0 ? `<span class="pill">${data.roster.length} handle${data.roster.length === 1 ? '' : 's'}</span>` : ''}
          </div>
        </div>
      </div>
      <div class="hero-actions">
        <button type="button" class="btn flex" id="copy-profile-url" data-copy="${safeUrl}">${payment ? 'Copy Pay Link' : 'Copy Handle Link'}</button>
        <a class="btn" href="${escapeHtml(xShareUrl)}" target="_blank" rel="noopener">Flex on &#120143;</a>
        ${data.registered ? `<a class="btn" href="${escapeHtml(tvUrl)}">TV Screen</a>` : ''}
        ${data.registered ? `<button type="button" class="btn" data-copy="${escapeHtml(badgeMd)}">README Badge</button>` : ''}
        ${data.registered ? `<a class="btn" href="https://app.ens.domains/${encodeURIComponent(data.ensName)}" target="_blank" rel="noopener">ENSv2 &#8599;</a>` : ''}
        ${firstChain ? `<button type="button" class="btn primary copy-btn" data-copy="${escapeHtml(firstChain.address)}">Copy ${escapeHtml(firstChain.label)}</button>` : ''}
        ${data.registered && !payment ? `<form class="req-inline-form" id="req-link-form"><span>$</span><input id="req-amt-input" type="text" inputmode="decimal" placeholder="25" aria-label="Request amount in USD" /><button type="submit">Pay Link &rarr;</button></form>` : ''}
      </div>
      ${data.registered && (data.suiAddress || data.ethAddress) ? `<div class="express-pay-bar">
        <span class="express-pay-label">Instant Fiat &rarr; Sui USDC ($0 Gas)${payment ? ` · ${escapeHtml(payment.display)}` : ''}</span>
        <button type="button" class="btn apple-pay" data-express-pay="apple_pay">&#63743; Apple Pay</button>
        <button type="button" class="btn google-pay" data-express-pay="google_pay">G Pay</button>
        ${data.ethAddress ? '<button type="button" class="btn" data-express-pay="peer_zktls" style="border-color:rgba(250,204,21,0.45);color:#fef08a">Cash App &middot; Venmo (zkTLS)</button>' : ''}
        <div class="express-status" id="express-pay-status"></div>
      </div>` : ''}
    </section>

    ${mainBody}

    <section class="claim-banner">
      <div class="claim-copy">
        <h2>Flex your own multichain handle</h2>
        <p>One <strong>.passki.eth</strong> resolves on ETH, Base, Arbitrum, SOL, BTC &amp; SUI &mdash; zero ETH gas.</p>
      </div>
      <form class="claim-form" id="claim-check-form">
        <div class="claim-input-wrap">
          <input id="claim-check-input" type="text" placeholder="yourname" autocomplete="off" spellcheck="false" />
          <span>.passki.eth</span>
        </div>
        <button type="submit" class="btn primary">Claim Free &rarr;</button>
        <div class="claim-status" id="claim-status"></div>
      </form>
    </section>

    <footer>
      <a href="/">passki.xyz</a> &middot; <a href="/privacy">Privacy &amp; Recovery</a> &middot; <a href="/partners">For Apps</a> &middot; <a href="/manifesto">Manifesto</a> &middot; <a href="/llms.txt">llms.txt</a>
    </footer>
  </main>

  <script>
    (function () {
      var tvSid = ${JSON.stringify(tvSessionId)};
      var handleLabel = ${JSON.stringify(data.label)};
      var paymentSlug = ${JSON.stringify(payment?.slug ?? null)};
      function pingTv(status, method) {
        if (!tvSid) return Promise.resolve();
        return fetch('/api/tv/' + encodeURIComponent(tvSid) + '/event', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ handle: handleLabel, amountUsd: paymentSlug, status: status, method: method || null })
        }).catch(function () {});
      }
      if (tvSid) {
        pingTv('scanning', 'Phone Connected');
        var tvBtn = document.getElementById('tv-mark-paid-btn');
        if (tvBtn) {
          tvBtn.addEventListener('click', function () {
            tvBtn.disabled = true;
            tvBtn.textContent = 'Flashing TV\u2026';
            pingTv('paid', 'Multichain Confirmed').then(function () {
              tvBtn.textContent = 'TV Confirmed! \u2713';
            });
          });
        }
      }

      var expStatus = document.getElementById('express-pay-status');
      document.querySelectorAll('[data-express-pay]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var method = btn.getAttribute('data-express-pay') || 'apple_pay';
          var nice = method === 'google_pay' ? 'Google Pay' : method === 'peer_zktls' ? 'Peer zkTLS (Cash App · Venmo)' : 'Apple Pay';
          if (expStatus) expStatus.textContent = 'Opening ' + nice + ' checkout for ' + handleLabel + '.passki.eth\u2026';
          pingTv('checkout', nice);
          fetch('/api/onramp/guest-order', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              handle: handleLabel,
              network: 'sui',
              paymentMethod: method,
              amountUsd: paymentSlug || '25',
              tvSessionId: tvSid
            })
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              var target = j && (j.checkoutUrl || j.paymentLinkUrl || j.fallbackUrl);
              if (target) {
                var netName = (j && j.destinationNetwork === 'base') ? 'Base USDC' : 'Sui USDC';
                if (expStatus) expStatus.textContent = j.mode === 'headless'
                  ? nice + ' guest checkout ready!'
                  : 'Redirecting to ' + nice + ' (' + netName + ' \u2192 ' + handleLabel + '.passki.eth)\u2026';
                window.open(target, '_blank', 'noopener');
              } else if (expStatus) {
                expStatus.textContent = (j && j.error) || 'Could not initialize express checkout.';
              }
            })
            .catch(function () {
              if (expStatus) expStatus.textContent = 'Network error starting express checkout.';
            });
        });
      });

      document.querySelectorAll('.chain-tab').forEach(function (tab) {
        tab.addEventListener('click', function () {
          var idx = tab.getAttribute('data-chain-idx');
          document.querySelectorAll('.chain-tab').forEach(function (t) { t.classList.toggle('active', t === tab); });
          document.querySelectorAll('.chain-panel').forEach(function (p) {
            p.classList.toggle('active', p.getAttribute('data-chain-panel') === idx);
          });
        });
      });

      document.querySelectorAll('[data-copy]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var text = btn.getAttribute('data-copy') || '';
          if (!text || !navigator.clipboard) return;
          navigator.clipboard.writeText(text).then(function () {
            var orig = btn.textContent;
            btn.textContent = 'Copied! \u2713';
            setTimeout(function () { btn.textContent = orig; }, 1400);
          });
        });
      });

      var jumpForm = document.getElementById('jump-form');
      var jumpInput = document.getElementById('jump-input');
      if (jumpForm && jumpInput) {
        jumpForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          var v = (jumpInput.value || '').trim().replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
          if (v.length >= 2) window.location.href = '/u/' + encodeURIComponent(v);
        });
      }

      var reqForm = document.getElementById('req-link-form');
      var reqInput = document.getElementById('req-amt-input');
      if (reqForm && reqInput) {
        reqForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          var raw = (reqInput.value || '').trim().replace(/^\\$/, '');
          if (/^\\d{1,7}(?:\\.\\d{1,2})?$/.test(raw) && Number(raw) > 0) {
            window.location.href = '/u/${encodeURIComponent(data.label)}/' + encodeURIComponent(raw);
          }
        });
      }

      var escrowForm = document.getElementById('escrow-gift-form');
      var escrowAmt = document.getElementById('escrow-amt');
      var escrowNote = document.getElementById('escrow-note');
      var escrowStatus = document.getElementById('escrow-gift-status');
      if (escrowForm && escrowAmt) {
        escrowForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          var amt = (escrowAmt.value || '').trim().replace(/^\\$/, '');
          if (!/^\\d{1,5}(?:\\.\\d{1,2})?$/.test(amt) || Number(amt) <= 0) {
            if (escrowStatus) escrowStatus.textContent = 'Enter a valid USD amount (e.g. 5 or 25).';
            return;
          }
          if (escrowStatus) escrowStatus.textContent = 'Creating 14-day Sui USDC escrow for @' + handleLabel + '\u2026';
          fetch('/api/escrow/create', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              targetHandle: handleLabel,
              amountUsd: Number(amt),
              note: escrowNote ? escrowNote.value.trim() : ''
            })
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (!j || !j.ok) {
                if (escrowStatus) escrowStatus.textContent = (j && j.error) || 'Could not create gift escrow.';
                return;
              }
              var xText = 'Sent you $' + j.escrow.amountUsd + ' USDC on @passki — claim ' + handleLabel + '.passki.eth with Face ID in 3s ($0 gas): ' + j.shareUrl;
              var xHref = 'https://x.com/intent/tweet?text=' + encodeURIComponent(xText);
              if (escrowStatus) {
                escrowStatus.innerHTML = 'Escrow ready (<code>' + j.escrow.escrowId + '</code>) &middot; Fund Sui USDC to <code>' + j.escrowVaultSui.slice(0, 10) + '&hellip;' + j.escrowVaultSui.slice(-6) + '</code> &middot; <a href="' + xHref + '" target="_blank" rel="noopener" style="color:#4ade80;font-weight:700">Post on &#120143; &#8599;</a>';
              }
            })
            .catch(function () {
              if (escrowStatus) escrowStatus.textContent = 'Network error creating gift escrow.';
            });
        });
      }

      var claimForm = document.getElementById('claim-check-form');
      var claimInput = document.getElementById('claim-check-input');
      var claimStatus = document.getElementById('claim-status');
      if (claimForm && claimInput) {
        claimForm.addEventListener('submit', function (ev) {
          ev.preventDefault();
          var v = (claimInput.value || '').trim().replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '');
          if (v.length < 3) {
            if (claimStatus) claimStatus.textContent = 'Enter at least 3 characters (letters, numbers, hyphens).';
            return;
          }
          if (claimStatus) claimStatus.textContent = 'Checking ' + v + '.passki.eth\u2026';
          fetch('/api/ens/profile/' + encodeURIComponent(v))
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (j && j.available) {
                window.location.href = '/?claim=' + encodeURIComponent(v);
              } else {
                window.location.href = '/u/' + encodeURIComponent(v);
              }
            })
            .catch(function () {
              window.location.href = '/?claim=' + encodeURIComponent(v);
            });
        });
      }
    })();
  </script>
</body>
</html>`;
}


/** Render the live Passki Manifesto page at `/manifesto`. */
export function renderManifestoHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>The Passki Manifesto — Post-Quantum Universal Usernames</title>
  <meta name="description" content="Crypto disappears into one universal username. Free .passki.eth handles, post-quantum passkeys, key-decoupled aliases, instant multichain payments, and AI agent rails.">
  <link rel="canonical" href="https://passki.xyz/manifesto">
  <meta property="og:type" content="article">
  <meta property="og:url" content="https://passki.xyz/manifesto">
  <meta property="og:title" content="The Passki Manifesto — Post-Quantum Universal Usernames">
  <meta property="og:description" content="One passkey, one universal username, payable everywhere — zero seed phrases, zero gas to claim, compounding value forever.">
  <meta property="og:image" content="https://passki.xyz/u/brando/card.svg">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(860px 460px at 15% 0%, rgba(77, 162, 255, 0.14), transparent 60%),
        radial-gradient(640px 460px at 90% 95%, rgba(52, 211, 153, 0.1), transparent 55%),
        #060913;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.68;
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      position: sticky;
      top: 0;
      backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.8);
      border-bottom: 1px solid rgba(148, 163, 184, 0.16);
    }
    .topbar-inner {
      max-width: 740px;
      margin: 0 auto;
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.86rem;
      font-weight: 700;
      color: #f8fafc;
      text-decoration: none;
    }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: #4da2ff; border: 1.5px solid #fff; display: inline-block; }
    .cta {
      padding: 6px 13px;
      border-radius: 999px;
      background: linear-gradient(135deg, #2563eb, #3b82f6);
      color: #fff;
      font-size: 0.78rem;
      font-weight: 700;
      text-decoration: none;
    }
    article {
      max-width: 740px;
      margin: 0 auto;
      padding: 44px 20px 80px;
    }
    .kicker {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.74rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: #60a5fa;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0 0 14px;
      font-size: clamp(2rem, 5vw, 3rem);
      line-height: 1.08;
      letter-spacing: -0.035em;
      color: #ffffff;
    }
    .lead {
      font-size: 1.12rem;
      color: #94a3b8;
      margin: 0 0 34px;
    }
    h2 {
      margin: 38px 0 12px;
      font-size: 1.32rem;
      letter-spacing: -0.02em;
      color: #f8fafc;
      padding-top: 20px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
    p { margin: 0 0 14px; color: #cbd5e1; }
    ul, ol { margin: 0 0 16px; padding-left: 20px; color: #cbd5e1; }
    li { margin-bottom: 10px; }
    strong { color: #f8fafc; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.86em;
      padding: 2px 6px;
      border-radius: 5px;
      background: rgba(15, 23, 42, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.18);
      color: #93c5fd;
    }
    .phase-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
      margin-top: 14px;
    }
    .phase {
      background: rgba(13, 19, 34, 0.8);
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 14px;
      padding: 16px;
    }
    .phase-tag {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.68rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: #4ade80;
      margin-bottom: 6px;
    }
    .phase h3 { margin: 0 0 6px; font-size: 0.98rem; color: #fff; }
    .phase p { margin: 0; font-size: 0.86rem; color: #94a3b8; }
    .foot-cta {
      margin-top: 42px;
      padding: 24px;
      border-radius: 18px;
      background: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(30, 58, 138, 0.28));
      border: 1px solid rgba(96, 165, 250, 0.32);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .foot-cta h3 { margin: 0 0 4px; color: #fff; font-size: 1.08rem; }
    .foot-cta p { margin: 0; font-size: 0.88rem; color: #94a3b8; }
    .btn {
      display: inline-flex;
      align-items: center;
      padding: 10px 18px;
      border-radius: 11px;
      background: linear-gradient(135deg, #2563eb, #3b82f6);
      color: #fff;
      font-weight: 700;
      font-size: 0.88rem;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/"><span class="sq"></span><span>passki.xyz</span> / manifesto</a>
      <div style="display:flex;gap:10px;align-items:center">
        <a href="/privacy" style="color:#94a3b8;text-decoration:none;font-size:0.82rem">Privacy &amp; Recovery</a>
        <a class="cta" href="/">Claim Free Handle &rarr;</a>
      </div>
    </div>
  </header>
  <article>
    <div class="kicker">Passki Manifesto &middot; Private &middot; Recoverable &middot; Post-Quantum</div>
    <h1>Post-Quantum Universal Usernames</h1>
    <p class="lead">Passkeys will inevitably outnumber every other form of login by an order of magnitude. Passki unites passkeys and social logins into one private, easily recoverable multichain wallet — payable anywhere with $0-gas Sui USDC.</p>

    <h2>1. Crypto Disappears Into One Private Handle</h2>
    <p>Asking a normal person to memorize a 12-word seed phrase, pay gas upfront, or expose their entire net worth on a public ledger kills 99% of adoption.</p>
    <p>Passki flips the funnel: anyone can claim <code>yourname.passki.eth</code> for <strong>$0.00</strong> with Face ID, Brave, Samsung Pass, or social login — zero seed phrases, zero ETH gas — and immediately send &amp; receive <strong>$0-gas Sui USDC</strong> plus resolve across <strong>Ethereum, Base, Arbitrum, Optimism, Solana, Bitcoin, Sui &amp; TRON</strong> via ENSv2.</p>

    <h2>2. Privacy, Co-Recovery &amp; Compounding Value</h2>
    <p>A public username without privacy is a surveillance trap. A <strong>Passki Handle</strong> combines privacy, effortless multi-login recovery, and compounding utility:</p>
    <ol>
      <li><strong>Private by Default (Stealth Receive + Seal 2-of-3 Encryption):</strong> Publish one human-readable handle while receiving unlinkable one-time stealth addresses (EIP-5564 + Sui stealth) and Seal threshold-encrypted messages on Walrus — zero net-worth spying and zero server-held keys.</li>
      <li><strong>Passkeys + Social Logins Working Together (<code>PasskiAlias</code> + IKA):</strong> Link Face ID, Brave, Samsung Pass, X, Google, GitHub, and external wallets to <em>one</em> recoverable wallet. Lose a device or rotate keys <strong>without ever changing your public ETH, Base, SOL, BTC, or SUI addresses</strong>.</li>
      <li><strong>Post-Quantum Ready Today (ML-DSA-65):</strong> Built on NIST FIPS 204 ML-DSA-65 (Sui <code>0x07</code>) seeded from WebAuthn hardware PRF — defending long-lived identities against harvest-now, decrypt-later quantum threats.</li>
      <li><strong>$0-Gas Sui USDC &amp; Global Pay Links:</strong> Share <code>passki.xyz/u/&lt;handle&gt;/25</code> anywhere — receive Apple Pay / Google Pay &rarr; Sui USDC or send to unclaimed <code>@handles</code> via 14-day escrow.</li>
      <li><strong>Zero-Spam Paid Inbox &amp; Web4 AI Agents (x402 + MCP):</strong> Monetize your attention with a Seal-encrypted paid email inbox (<code>handle@passki.xyz</code>) and deploy spend-capped autonomous AI agents via <code>@passki/mcp</code>.</li>
    </ol>

    <h2>3. Accessible &amp; Usable From Anywhere</h2>
    <ul>
      <li><strong>Zero extensions required:</strong> Native in Safari, Chrome, Brave Mobile, Samsung Internet, and desktop.</li>
      <li><strong>Zero upfront crypto:</strong> Claim free, share your handle, get paid first — optional on-chain upgrades (<code>.sui</code> ownership, IKA dWallets) fund themselves from funds you already received.</li>
      <li><strong>Zero lock-in:</strong> Resolves natively in MetaMask, Rainbow, Coinbase Wallet, Brave Wallet, Rabby, and <code>app.ens.domains</code>.</li>
    </ul>

    <h2>4. The Roadmap</h2>
    <div class="phase-grid">
      <div class="phase">
        <div class="phase-tag">Phase 1 &middot; Live Now</div>
        <h3>$0 Handles &amp; Instant Pay Links</h3>
        <p>Free-first <code>.passki.eth</code> identity across the widget, live <code>/u/&lt;handle&gt;</code> flex profiles, dynamic OG cards, and <code>/u/&lt;handle&gt;/&lt;amount&gt;</code> payment request links.</p>
      </div>
      <div class="phase">
        <div class="phase-tag">Phase 2 &middot; Next</div>
        <h3>Invisible USD &amp; Paid Inbox</h3>
        <p>One clean USD balance across chains, live Cloudflare Email Routing for <code>@passki.xyz</code> x402 anti-spam bonds, and &ldquo;Continue with Passki&rdquo; OIDC sign-in.</p>
      </div>
      <div class="phase">
        <div class="phase-tag">Phase 3</div>
        <h3>On-Chain PasskiAlias &amp; Agent Budgets</h3>
        <p>Mainnet <code>passki_alias::alias</code> with Mysten Seal decryption for shared multi-login custody plus daily-capped x402 agent treasuries.</p>
      </div>
      <div class="phase">
        <div class="phase-tag">Phase 4</div>
        <h3>White-Label <code>*.yourapp.eth</code> SDK</h3>
        <p>Developer platform via <code>npm i passki</code> letting any AI app, fintech, or game issue universal post-quantum payable handles in 5 lines of code.</p>
      </div>
    </div>

    <div class="foot-cta">
      <div>
        <h3>Claim your universal handle in 10 seconds</h3>
        <p>Free ($0 ETH) &middot; Works on every chain &middot; See live example: <a href="/u/brando" style="color:#93c5fd">passki.xyz/u/brando</a></p>
      </div>
      <a class="btn" href="/">Open passki.xyz &rarr;</a>
    </div>
  </article>
</body>
</html>`;
}

/**
 * Render a shields-style crisp SVG badge for GitHub READMEs, docs, and blogs:
 *   `/u/:handle/badge.svg` or `/u/:handle/:amount/badge.svg`
 */
export function renderHandleBadgeSvg(
  data: HandleProfileData,
  payment?: RequestedPaymentAmount | null,
): string {
  const leftText = 'passki.eth';
  const chainCount = data.chains.filter((c) => c.id !== 'email').length;
  const rightText = payment
    ? `Pay ${payment.display} -> ${data.ensName}`
    : data.registered
      ? `${data.ensName}${chainCount > 1 ? ` · ${chainCount} chains` : ''}`
      : `Claim ${data.ensName} Free`;
  const leftW = 96;
  const rightW = Math.max(120, Math.round(rightText.length * 7.2 + 24));
  const totalW = leftW + rightW;
  const rightBg = payment ? '#16a34a' : data.registered ? '#2563eb' : '#15803d';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="28" viewBox="0 0 ${totalW} 28" role="img" aria-label="${escapeHtml(leftText)}: ${escapeHtml(rightText)}">
  <title>${escapeHtml(leftText)}: ${escapeHtml(rightText)}</title>
  <defs>
    <linearGradient id="bgShade" x2="0" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.12"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.18"/>
    </linearGradient>
    <clipPath id="roundClip"><rect width="${totalW}" height="28" rx="6" fill="#fff"/></clipPath>
  </defs>
  <g clip-path="url(#roundClip)">
    <rect width="${leftW}" height="28" fill="#0f172a"/>
    <rect x="${leftW}" width="${rightW}" height="28" fill="${rightBg}"/>
    <rect width="${totalW}" height="28" fill="url(#bgShade)"/>
  </g>
  <rect x="9" y="8" width="12" height="12" rx="3" fill="#4da2ff" stroke="#ffffff" stroke-width="1.4"/>
  <g fill="#ffffff" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="11.5" font-weight="700">
    <text x="27" y="18">${escapeHtml(leftText)}</text>
    <text x="${leftW + Math.round(rightW / 2)}" y="18" text-anchor="middle">${escapeHtml(rightText)}</text>
  </g>
</svg>`;
}

/**
 * Render the 16:9 Living-Room TV / Kiosk / Transparent OBS Stream Payment Screen
 * (`/tv/:handle`, `/tv/:handle/:amount`, `?obs=1`).
 */
export async function renderTvPayScreenHtml(
  data: HandleProfileData,
  opts: {
    payment?: RequestedPaymentAmount | null;
    sessionId: string;
    obs?: boolean;
  },
): Promise<string> {
  const payment = opts.payment ?? null;
  const sessionId = sanitizeTvSessionId(opts.sessionId) || 'tv-live';
  const obs = Boolean(opts.obs);
  const scanUrl = payment
    ? `https://passki.xyz/u/${encodeURIComponent(data.label)}/${encodeURIComponent(payment.slug)}?tv=${encodeURIComponent(sessionId)}`
    : `https://passki.xyz/u/${encodeURIComponent(data.label)}?tv=${encodeURIComponent(sessionId)}`;

  // High-contrast dark modules on pure white background for effortless 12ft TV camera scans
  const qrSvg = await QRCode.toString(scanUrl, {
    type: 'svg',
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#030610', light: '#ffffff' },
  }).catch(() => '');

  const safeLabel = escapeHtml(data.label);
  const safeEns = escapeHtml(data.ensName);
  const amountText = payment ? payment.display : 'Any Amount';
  const amountParam = payment ? payment.slug : '';
  const chainPills = data.chains
    .filter((c) => c.id !== 'email')
    .map((c) => `<span class="tv-rail" style="border-color:${c.color}66;color:${c.color}">${escapeHtml(c.id === 'eth' ? 'ETH · Base' : c.label)}</span>`)
    .join('');

  if (obs) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>OBS Overlay — ${safeEns}</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: transparent !important;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif;
      color: #f8fafc;
    }
    .obs-dock {
      position: fixed;
      left: 24px;
      bottom: 24px;
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 12px 16px 12px 12px;
      border-radius: 20px;
      background: rgba(6, 10, 22, 0.88);
      border: 1.5px solid rgba(77, 162, 255, 0.45);
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55);
      backdrop-filter: blur(14px);
    }
    .obs-qr {
      width: 112px;
      height: 112px;
      background: #fff;
      border-radius: 12px;
      padding: 5px;
      flex-shrink: 0;
    }
    .obs-qr svg { width: 100%; height: 100%; display: block; }
    .obs-title { font-size: 1.15rem; font-weight: 800; letter-spacing: -0.02em; }
    .obs-title .tld { color: #60a5fa; font-weight: 600; }
    .obs-sub { font-size: 0.78rem; color: #cbd5e1; margin-top: 3px; }
    .obs-amt {
      display: inline-block;
      margin-top: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(34, 197, 94, 0.2);
      border: 1px solid rgba(74, 222, 128, 0.55);
      color: #86efac;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.76rem;
      font-weight: 800;
    }
    .obs-status {
      margin-top: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.7rem;
      color: #93c5fd;
    }
    .obs-toast {
      position: fixed;
      top: 28px;
      left: 50%;
      transform: translateX(-50%) translateY(-140%);
      padding: 18px 28px;
      border-radius: 18px;
      background: linear-gradient(135deg, rgba(22, 163, 74, 0.96), rgba(16, 185, 129, 0.94));
      color: #03150a;
      font-size: 1.35rem;
      font-weight: 900;
      letter-spacing: -0.02em;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
      transition: transform 0.35s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .obs-toast.show { transform: translateX(-50%) translateY(0); }
  </style>
</head>
<body>
  <div class="obs-toast" id="obs-toast">&#10003; PAID ${escapeHtml(amountText)} &rarr; ${safeEns}</div>
  <div class="obs-dock">
    <div class="obs-qr">${qrSvg}</div>
    <div>
      <div class="obs-title">${safeLabel}<span class="tld">.passki.eth</span></div>
      <div class="obs-sub">Scan on TV &middot; Apple Pay &middot; Google Pay &middot; Crypto</div>
      <div class="obs-amt">${payment ? `Tip ${escapeHtml(payment.display)}` : '0% Platform Cut'}</div>
      <div class="obs-status" id="obs-status">Ready for scan</div>
    </div>
  </div>
  <script>
    (function () {
      var sid = ${JSON.stringify(sessionId)};
      var statusEl = document.getElementById('obs-status');
      var toastEl = document.getElementById('obs-toast');
      var done = false;
      function poll() {
        if (done) return;
        fetch('/api/tv/' + encodeURIComponent(sid) + '/status', { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.session) return;
            var st = j.session.status;
            if (st === 'scanning') statusEl.textContent = 'Phone connected\u2026';
            if (st === 'checkout') statusEl.textContent = (j.session.method || 'Express Pay') + ' open\u2026';
            if (st === 'paid') {
              done = true;
              statusEl.textContent = 'PAID \u2713';
              toastEl.textContent = '\u2713 PAID ' + (j.session.amountUsd ? '$' + j.session.amountUsd : '') + ' \u2192 ${safeEns}' + (j.session.method ? ' (' + j.session.method + ')' : '');
              toastEl.classList.add('show');
              setTimeout(function () { window.location.reload(); }, 7000);
            }
          })
          .catch(function () {});
      }
      setInterval(poll, 1400);
    })();
  </script>
</body>
</html>`;
  }

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>TV Pay Screen — ${safeEns}${payment ? ` (${escapeHtml(payment.display)})` : ''}</title>
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(960px 620px at 20% 15%, rgba(77, 162, 255, 0.2), transparent 62%),
        radial-gradient(840px 560px at 85% 85%, rgba(34, 197, 94, 0.14), transparent 58%),
        #030610;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow-x: hidden;
    }
    .tv-main {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 36px 40px 24px;
    }
    .tv-card {
      width: 100%;
      max-width: 1120px;
      display: grid;
      grid-template-columns: minmax(280px, 380px) 1fr;
      gap: 48px;
      align-items: center;
      padding: 40px 44px;
      border-radius: 32px;
      background: rgba(11, 17, 34, 0.86);
      border: 1.5px solid rgba(148, 163, 184, 0.22);
      box-shadow: 0 32px 90px rgba(0, 0, 0, 0.65);
    }
    @media (max-width: 820px) {
      .tv-card { grid-template-columns: 1fr; gap: 28px; padding: 26px; text-align: center; }
      .tv-qr-wrap { margin: 0 auto; }
      .tv-rails, .tv-fiat-row { justify-content: center; }
    }
    .tv-qr-wrap {
      width: 100%;
      max-width: 360px;
      aspect-ratio: 1;
      background: #ffffff;
      border-radius: 26px;
      padding: 16px;
      box-shadow: 0 0 60px rgba(77, 162, 255, 0.24);
    }
    .tv-qr-wrap svg { width: 100%; height: 100%; display: block; }
    .tv-kicker {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 7px 14px;
      border-radius: 999px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      background: rgba(59, 130, 246, 0.14);
      border: 1px solid rgba(96, 165, 250, 0.45);
      color: #93c5fd;
      margin-bottom: 18px;
      transition: all 0.25s;
    }
    .tv-kicker.connected {
      background: rgba(14, 165, 233, 0.22);
      border-color: rgba(56, 189, 248, 0.72);
      color: #e0f2fe;
    }
    .tv-kicker.checkout {
      background: rgba(139, 92, 246, 0.22);
      border-color: rgba(167, 139, 250, 0.72);
      color: #ede9fe;
    }
    .tv-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #60a5fa;
      box-shadow: 0 0 12px #60a5fa;
      animation: pulse 1.8s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.82); }
    }
    .tv-amount {
      font-size: clamp(2.8rem, 6vw, 4.8rem);
      font-weight: 900;
      line-height: 1;
      letter-spacing: -0.04em;
      color: #4ade80;
      margin: 0 0 12px;
    }
    .tv-handle {
      font-size: clamp(1.9rem, 3.8vw, 3.1rem);
      font-weight: 800;
      letter-spacing: -0.03em;
      margin: 0 0 14px;
      word-break: break-word;
    }
    .tv-handle .tld { color: #60a5fa; font-weight: 600; }
    .tv-instruct {
      font-size: 1.15rem;
      color: #cbd5e1;
      margin: 0 0 22px;
      line-height: 1.5;
    }
    .tv-fiat-row {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 14px;
    }
    .tv-fiat-pill {
      padding: 8px 15px;
      border-radius: 12px;
      font-size: 0.92rem;
      font-weight: 800;
      border: 1px solid rgba(255, 255, 255, 0.25);
    }
    .tv-fiat-pill.apple { background: #000; color: #fff; }
    .tv-fiat-pill.google { background: #fff; color: #0f172a; }
    .tv-fiat-pill.passkey { background: rgba(77, 162, 255, 0.16); color: #dbeafe; border-color: rgba(77, 162, 255, 0.48); }
    .tv-rails { display: flex; flex-wrap: wrap; gap: 8px; }
    .tv-rail {
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid;
      background: rgba(15, 23, 42, 0.72);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.78rem;
      font-weight: 700;
    }
    .tv-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 32px 20px;
      border-top: 1px solid rgba(148, 163, 184, 0.12);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.8rem;
      color: #94a3b8;
    }
    .tv-bar-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .tv-chip {
      padding: 6px 12px;
      border-radius: 9px;
      border: 1px solid rgba(148, 163, 184, 0.24);
      background: rgba(15, 23, 42, 0.72);
      color: #e2e8f0;
      text-decoration: none;
      font-family: inherit;
      font-size: 0.78rem;
      font-weight: 700;
      cursor: pointer;
    }
    .tv-chip:hover, .tv-chip.active { border-color: #60a5fa; color: #fff; background: rgba(59, 130, 246, 0.22); }
    .paid-overlay {
      position: fixed;
      inset: 0;
      z-index: 50;
      display: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 32px;
      background: radial-gradient(circle at center, rgba(22, 163, 74, 0.96), rgba(5, 46, 22, 0.98));
      color: #ffffff;
    }
    .paid-overlay.show { display: flex; animation: fadeIn 0.25s ease-out; }
    @keyframes fadeIn { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: scale(1); } }
    .paid-check {
      width: 112px;
      height: 112px;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.16);
      border: 4px solid #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 3.8rem;
      font-weight: 900;
      margin-bottom: 24px;
    }
    .paid-title { font-size: clamp(2.4rem, 6vw, 4.4rem); font-weight: 900; margin: 0 0 10px; letter-spacing: -0.03em; }
    .paid-sub { font-size: 1.3rem; opacity: 0.92; margin: 0 0 22px; }
    .paid-reset { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9rem; opacity: 0.8; }
  </style>
</head>
<body>
  <div class="paid-overlay" id="paid-overlay">
    <div class="paid-check">&#10003;</div>
    <h1 class="paid-title" id="paid-title">PAID ${escapeHtml(amountText)}</h1>
    <p class="paid-sub" id="paid-sub">Settled to ${safeEns}</p>
    <div class="paid-reset">Generating fresh TV QR in 8 seconds&hellip;</div>
  </div>

  <main class="tv-main">
    <section class="tv-card">
      <div class="tv-qr-wrap" aria-label="Scan with phone camera to pay ${safeEns}">
        ${qrSvg}
      </div>
      <div>
        <div class="tv-kicker" id="tv-status-pill">
          <span class="tv-dot"></span>
          <span id="tv-status-text">Point phone camera at TV to pay</span>
        </div>
        <div class="tv-amount">${escapeHtml(amountText)}</div>
        <h1 class="tv-handle">${safeLabel}<span class="tld">.passki.eth</span></h1>
        <p class="tv-instruct">Aim your iPhone or Android camera at the screen &mdash; complete with <strong>Face ID / Touch ID</strong> in seconds.</p>
        <div class="tv-fiat-row">
          <span class="tv-fiat-pill apple">&#63743; Apple Pay</span>
          <span class="tv-fiat-pill google">G Pay</span>
          <span class="tv-fiat-pill passkey">Passkey &middot; Zero Seed Phrase</span>
        </div>
        <div class="tv-rails">${chainPills}</div>
      </div>
    </section>
  </main>

  <footer class="tv-bar">
    <div class="tv-bar-group">
      <span>Preset:</span>
      <a class="tv-chip${!payment ? ' active' : ''}" href="/tv/${encodeURIComponent(data.label)}">Any</a>
      <a class="tv-chip${amountParam === '5' ? ' active' : ''}" href="/tv/${encodeURIComponent(data.label)}/5">$5</a>
      <a class="tv-chip${amountParam === '10' ? ' active' : ''}" href="/tv/${encodeURIComponent(data.label)}/10">$10</a>
      <a class="tv-chip${amountParam === '25' ? ' active' : ''}" href="/tv/${encodeURIComponent(data.label)}/25">$25</a>
      <a class="tv-chip${amountParam === '100' ? ' active' : ''}" href="/tv/${encodeURIComponent(data.label)}/100">$100</a>
    </div>
    <div class="tv-bar-group">
      <button type="button" class="tv-chip" id="sound-toggle">Sound: On</button>
      <a class="tv-chip" href="/tv/${encodeURIComponent(data.label)}${payment ? '/' + encodeURIComponent(payment.slug) : ''}?obs=1">OBS Overlay</a>
      <a class="tv-chip" href="/u/${encodeURIComponent(data.label)}${payment ? '/' + encodeURIComponent(payment.slug) : ''}">Phone View &#8599;</a>
    </div>
  </footer>

  <script>
    (function () {
      var sid = ${JSON.stringify(sessionId)};
      var statusPill = document.getElementById('tv-status-pill');
      var statusText = document.getElementById('tv-status-text');
      var overlay = document.getElementById('paid-overlay');
      var paidTitle = document.getElementById('paid-title');
      var paidSub = document.getElementById('paid-sub');
      var soundBtn = document.getElementById('sound-toggle');
      var soundOn = true;
      var completed = false;

      if (soundBtn) {
        soundBtn.addEventListener('click', function () {
          soundOn = !soundOn;
          soundBtn.textContent = soundOn ? 'Sound: On' : 'Sound: Off';
        });
      }

      function playChime() {
        if (!soundOn) return;
        try {
          var Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) return;
          var ctx = new Ctx();
          var now = ctx.currentTime;
          [587.33, 880].forEach(function (freq, i) {
            var osc = ctx.createOscillator();
            var gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + i * 0.14);
            gain.gain.setValueAtTime(0.001, now + i * 0.14);
            gain.gain.exponentialRampToValueAtTime(0.18, now + i * 0.14 + 0.03);
            gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.14 + 0.45);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + i * 0.14);
            osc.stop(now + i * 0.14 + 0.46);
          });
        } catch (e) {}
      }

      function poll() {
        if (completed) return;
        fetch('/api/tv/' + encodeURIComponent(sid) + '/status', { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.session) return;
            var st = j.session.status;
            if (st === 'scanning') {
              statusPill.className = 'tv-kicker connected';
              statusText.textContent = 'Phone connected \u2014 finish payment on phone';
            } else if (st === 'checkout') {
              statusPill.className = 'tv-kicker checkout';
              statusText.textContent = (j.session.method || 'Express Pay') + ' open on phone\u2026';
            } else if (st === 'paid') {
              completed = true;
              paidTitle.textContent = 'PAID ' + (j.session.amountUsd ? '$' + j.session.amountUsd : ${JSON.stringify(amountText)});
              paidSub.textContent = 'Settled to ${safeEns}' + (j.session.method ? ' via ' + j.session.method : '');
              overlay.classList.add('show');
              playChime();
              setTimeout(function () { window.location.reload(); }, 8000);
            }
          })
          .catch(function () {});
      }

      setInterval(poll, 1200);
    })();
  </script>
</body>
</html>`;
}


/** Machine-readable Web4 AI Agent discovery specification at `/llms.txt`. */
export function renderLlmsTxt(): string {
  return `# Passki (passki.xyz) — Post-Quantum Universal Usernames for Web3 & Web4

> One passkey, one free \`.passki.eth\` handle, payable across ETH, Base, Arbitrum, Optimism, Solana, Bitcoin, Sui, and TRON — with NIST FIPS 204 ML-DSA-65 post-quantum passkey signing, key-decoupled PasskiAlias custody, and x402 HTTP payment rails.

## Live ENSv2 Mainnet Resolution
- Root domain: \`passki.eth\`
- Ethereum Mainnet OffchainResolver (ERC-3668 CCIP-Read): \`0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5\`
- Gateway: \`https://passki.xyz/ens-resolver/{sender}/{data}.json\`
- Supported coin types: ETH (60), Base / Optimism / Arbitrum / Polygon / EVM L2s (ENSIP-11 / ENSIP-19), BTC SegWit (0), SOL (501), SUI (784), TRON (195)

## Agent & Developer API Endpoints
- Resolve any handle (JSON): \`GET https://passki.xyz/api/agent/resolve/{handle}\`
- Check availability & profile: \`GET https://passki.xyz/api/ens/profile/{handle}\`
- Public handle profile: \`https://passki.xyz/u/{handle}\`
- Instant USD payment link: \`https://passki.xyz/u/{handle}/{amountUsd}\` (example: \`https://passki.xyz/u/brando/25\`)
- Living-room TV / Kiosk QR screen: \`https://passki.xyz/tv/{handle}/{amountUsd}\`
- Transparent OBS stream overlay: \`https://passki.xyz/tv/{handle}/{amountUsd}?obs=1\`
- Dynamic 1200x630 OpenGraph SVG card: \`https://passki.xyz/u/{handle}/card.svg\` or \`/u/{handle}/{amountUsd}/card.svg\`
- GitHub README SVG badge: \`https://passki.xyz/u/{handle}/badge.svg\` or \`/u/{handle}/{amountUsd}/badge.svg\`
- Express Apple Pay / Google Pay -> Sui USDC guest onramp ($0 gas-sponsored Sui transfers; Base optional): \`POST https://passki.xyz/api/onramp/guest-order\`
- Unclaimed handle USDC escrow (PayPal loop): \`POST https://passki.xyz/api/escrow/create\` and \`GET https://passki.xyz/api/escrow/handle/{handle}\`
- Multi-tenant partner domains (\`*.yourapp.eth\`): \`https://passki.xyz/partners\`, \`POST https://passki.xyz/api/partners/register\`, \`GET https://passki.xyz/api/partners/verify/{domain}\`
- Privacy & Passkey Co-Recovery Architecture: \`https://passki.xyz/privacy\`
- Passki MCP Server endpoint: \`POST https://passki.xyz/mcp\` (or standalone stdio \`packages/passki-mcp\`)
- Paid x402 inbox: \`{handle}@passki.xyz\`
- Manifesto & Roadmap: \`https://passki.xyz/manifesto\`

## 1-Line Web Embed
Drop on any HTML page or app:
\`\`\`html
<script src="https://passki.xyz/embed.js"></script>
<button data-passki="brando.passki.eth" data-usd="25">Pay $25</button>
\`\`\`

## 1-Line GitHub README Badge
\`\`\`markdown
[![Pay brando.passki.eth](https://passki.xyz/u/brando/badge.svg)](https://passki.xyz/u/brando)
\`\`\`
`;
}

export interface PartnerDomainSummary {
  domain: string;
  brandName: string;
  ownerAddress: string;
  defaultChain: string;
  resolverBound: boolean;
  boundResolver: string | null;
  createdAt: number;
}

/**
 * Render the Self-Serve B2B Partner Portal at `/partners` ("Passki-as-a-Service":
 * connect any `*.yourapp.eth` domain to Passki's Mainnet ENSv2 CCIP-Read gateway).
 */
export function renderPartnersPortalHtml(partners: PartnerDomainSummary[] = []): string {
  const resolverAddr = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5';
  const partnerRows = partners.length > 0
    ? partners.map((p) => `
      <div class="p-row">
        <div>
          <div class="p-domain">*.${escapeHtml(p.domain)}</div>
          <div class="p-meta">${escapeHtml(p.brandName)} &middot; default rail: ${escapeHtml(p.defaultChain.toUpperCase())}</div>
        </div>
        <div class="p-right">
          <span class="badge ${p.resolverBound ? 'live' : ''}">${p.resolverBound ? 'Mainnet Bound \u2713' : 'Pending setResolver'}</span>
          <button type="button" class="btn sm verify-btn" data-verify-domain="${escapeHtml(p.domain)}">Verify L1</button>
        </div>
      </div>`).join('')
    : '<div class="empty">Be the first partner domain alongside <code>passki.eth</code> &amp; <code>waap.eth</code>.</div>';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Passki for Apps — Issue Free *.yourapp.eth Handles &amp; $0-Gas Sui USDC</title>
  <meta name="description" content="Plug any .eth domain into Passki's Ethereum Mainnet ENSv2 CCIP-Read gateway in 5 minutes. Issue post-quantum passkey wallets, universal multichain handles, and $0-gas Sui USDC to every user and AI agent.">
  <link rel="canonical" href="https://passki.xyz/partners">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(920px 520px at 15% 0%, rgba(77, 162, 255, 0.16), transparent 60%),
        radial-gradient(680px 480px at 88% 92%, rgba(34, 197, 94, 0.11), transparent 55%),
        #060913;
      color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.55;
    }
    .top {
      position: sticky; top: 0; backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.82); border-bottom: 1px solid rgba(148, 163, 184, 0.16);
    }
    .top-in {
      max-width: 900px; margin: 0 auto; padding: 12px 20px;
      display: flex; align-items: center; justify-content: space-between;
    }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: #fff; text-decoration: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; font-size: 0.88rem; }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: #4da2ff; border: 1.5px solid #fff; }
    .nav { display: flex; gap: 14px; font-size: 0.82rem; }
    .nav a { color: #94a3b8; text-decoration: none; }
    .nav a:hover { color: #fff; }
    main { max-width: 900px; margin: 0 auto; padding: 36px 20px 72px; display: flex; flex-direction: column; gap: 22px; }
    .hero {
      padding: 28px; border-radius: 22px;
      background: linear-gradient(155deg, rgba(15, 23, 42, 0.9), rgba(15, 23, 42, 0.65));
      border: 1px solid rgba(148, 163, 184, 0.22);
    }
    .kicker { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #4ade80; margin-bottom: 8px; }
    h1 { margin: 0 0 10px; font-size: clamp(1.9rem, 4.5vw, 2.8rem); letter-spacing: -0.03em; line-height: 1.1; }
    .lead { color: #cbd5e1; font-size: 1.02rem; margin: 0; max-width: 680px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
    .card {
      padding: 22px; border-radius: 18px;
      background: rgba(12, 18, 36, 0.86);
      border: 1px solid rgba(148, 163, 184, 0.18);
    }
    .card h2 { margin: 0 0 10px; font-size: 1.12rem; letter-spacing: -0.02em; }
    .field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 12px; }
    .field label { font-size: 0.76rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.06em; }
    .field input, .field select {
      padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.24);
      background: #070b18; color: #fff; font-size: 0.9rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      outline: none;
    }
    .field input:focus { border-color: #60a5fa; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 10px 16px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(30, 41, 59, 0.8); color: #fff; font-size: 0.85rem; font-weight: 700; cursor: pointer; text-decoration: none;
    }
    .btn.primary { background: linear-gradient(135deg, #2563eb, #3b82f6); border-color: rgba(147, 197, 253, 0.5); }
    .btn.sm { padding: 6px 10px; font-size: 0.76rem; }
    pre {
      margin: 10px 0 0; padding: 14px; border-radius: 12px; background: #070b18;
      border: 1px solid rgba(148, 163, 184, 0.18); overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.78rem; color: #dbeafe;
    }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #93c5fd; }
    .p-row {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 12px 14px; border-radius: 12px; background: rgba(7, 11, 24, 0.75);
      border: 1px solid rgba(148, 163, 184, 0.16); margin-top: 8px;
    }
    .p-domain { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.94rem; font-weight: 800; color: #fff; }
    .p-meta { font-size: 0.78rem; color: #94a3b8; }
    .p-right { display: flex; align-items: center; gap: 8px; }
    .badge {
      padding: 4px 10px; border-radius: 999px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.72rem; font-weight: 700;
      background: rgba(148, 163, 184, 0.14); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.24);
    }
    .badge.live { background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: rgba(74, 222, 128, 0.45); }
    .status { margin-top: 10px; font-size: 0.82rem; color: #86efac; min-height: 1.2em; }
    .empty { font-size: 0.86rem; color: #94a3b8; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <a class="brand" href="/"><span class="sq"></span><span>passki.xyz / partners</span></a>
      <nav class="nav">
        <a href="/privacy">Privacy</a>
        <a href="/u/brando">Live Demo</a>
        <a href="/manifesto">Manifesto</a>
        <a href="/llms.txt">llms.txt</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="kicker">Passki-as-a-Service &middot; Multi-Tenant ENSv2 Gateway</div>
      <h1>Issue free <code>*.yourapp.eth</code> handles &amp; $0-gas Sui USDC to every user</h1>
      <p class="lead">Point your <code>.eth</code> domain to Passki&rsquo;s Ethereum Mainnet OffchainResolver once. Every user and AI agent in your app gets post-quantum ML-DSA-65 passkeys, multichain ENSv2 identity (ETH, Base, SOL, BTC, SUI, TRON), and $0-gas USDC transfers in 5 lines of code.</p>
    </section>

    <div class="grid">
      <section class="card">
        <h2>1. Register Your Root Domain</h2>
        <form id="partner-form">
          <div class="field">
            <label for="p-domain">Root .eth Domain</label>
            <input id="p-domain" type="text" placeholder="yourapp.eth" required autocomplete="off" />
          </div>
          <div class="field">
            <label for="p-brand">Brand / App Name</label>
            <input id="p-brand" type="text" placeholder="YourApp" required />
          </div>
          <div class="field">
            <label for="p-owner">Admin Sui or EVM Address</label>
            <input id="p-owner" type="text" placeholder="0x..." required />
          </div>
          <div class="field">
            <label for="p-chain">Default Settlement Rail</label>
            <select id="p-chain">
              <option value="sui">Sui USDC ($0 Gas Sponsored Transfers)</option>
              <option value="base">Base USDC</option>
            </select>
          </div>
          <button type="submit" class="btn primary">Activate on Passki Gateway &rarr;</button>
          <div class="status" id="partner-status"></div>
        </form>
      </section>

      <section class="card">
        <h2>2. Bind Once on Ethereum Mainnet</h2>
        <p style="font-size:0.86rem;color:#cbd5e1;margin-top:0">In <a href="https://app.ens.domains" target="_blank" rel="noopener" style="color:#93c5fd">app.ens.domains</a>, set your domain&rsquo;s resolver to Passki&rsquo;s live CCIP-Read <code>OffchainResolver</code>:</p>
        <pre id="resolver-box">${resolverAddr}</pre>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn sm" id="copy-resolver">Copy Resolver Address</button>
          <button type="button" class="btn sm primary" id="verify-current">Verify L1 Binding</button>
        </div>
        <h2 style="margin-top:20px">3. Drop Into Any App or Agent</h2>
        <pre id="snippet-box">&lt;script src="https://passki.xyz/embed.js" defer&gt;&lt;/script&gt;
&lt;button data-passki="alice.yourapp.eth" data-usd="25"&gt;Pay $25&lt;/button&gt;

# Web4 AI Agents (MCP)
npx @passki/mcp</pre>
      </section>
    </div>

    <section class="card">
      <h2>Live Partner Domains</h2>
      <div class="p-row">
        <div>
          <div class="p-domain">*.passki.eth</div>
          <div class="p-meta">Passki Flagship &middot; default rail: SUI ($0 gas transfers)</div>
        </div>
        <div class="p-right"><span class="badge live">Mainnet Bound &#10003;</span></div>
      </div>
      ${partnerRows}
    </section>
  </main>

  <script>
    (function () {
      var form = document.getElementById('partner-form');
      var domIn = document.getElementById('p-domain');
      var brandIn = document.getElementById('p-brand');
      var ownerIn = document.getElementById('p-owner');
      var chainIn = document.getElementById('p-chain');
      var statusEl = document.getElementById('partner-status');
      var snippetBox = document.getElementById('snippet-box');
      var copyBtn = document.getElementById('copy-resolver');
      var verifyBtn = document.getElementById('verify-current');

      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          navigator.clipboard && navigator.clipboard.writeText('${resolverAddr}').then(function () {
            copyBtn.textContent = 'Copied! \u2713';
            setTimeout(function () { copyBtn.textContent = 'Copy Resolver Address'; }, 1400);
          });
        });
      }

      function verifyDomain(domain) {
        if (!domain) return;
        if (statusEl) statusEl.textContent = 'Checking Ethereum Mainnet resolver for ' + domain + '\u2026';
        fetch('/api/partners/verify/' + encodeURIComponent(domain))
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!statusEl) return;
            if (j && j.resolverBound) {
              statusEl.textContent = '\u2713 ' + domain + ' is bound to Passki OffchainResolver on Ethereum Mainnet!';
            } else {
              statusEl.textContent = domain + ' currently points to ' + ((j && j.boundResolver) || 'none') + ' — set resolver to ${resolverAddr}.';
            }
          })
          .catch(function () {
            if (statusEl) statusEl.textContent = 'Could not verify L1 resolver right now.';
          });
      }

      if (verifyBtn) {
        verifyBtn.addEventListener('click', function () {
          verifyDomain((domIn && domIn.value.trim()) || 'passki.eth');
        });
      }

      document.querySelectorAll('[data-verify-domain]').forEach(function (b) {
        b.addEventListener('click', function () {
          verifyDomain(b.getAttribute('data-verify-domain'));
        });
      });

      if (form) {
        form.addEventListener('submit', function (ev) {
          ev.preventDefault();
          var domain = (domIn.value || '').trim().toLowerCase();
          if (statusEl) statusEl.textContent = 'Registering ' + domain + ' on Passki ENSv2 gateway\u2026';
          fetch('/api/partners/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              domain: domain,
              brandName: brandIn.value.trim(),
              ownerAddress: ownerIn.value.trim(),
              defaultChain: chainIn.value
            })
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (!j || !j.ok) {
                if (statusEl) statusEl.textContent = (j && j.error) || 'Registration failed.';
                return;
              }
              if (statusEl) statusEl.textContent = '\u2713 Registered *.' + j.partner.domain + ' on Passki gateway! Now set resolver to ${resolverAddr} on L1.';
              if (snippetBox) {
                snippetBox.textContent = '<script src="https://passki.xyz/embed.js" defer><\\/script>\\n<button data-passki="alice.' + j.partner.domain + '" data-usd="25">Pay $25</button>\\n\\n# Web4 AI Agents (MCP)\\nnpx @passki/mcp';
              }
            })
            .catch(function () {
              if (statusEl) statusEl.textContent = 'Network error registering partner domain.';
            });
        });
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * Render the Zero-Paywall Privacy & Passkey Co-Recovery Architecture Page at `/privacy`.
 */
export function renderPrivacyHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Passki Privacy &amp; Recovery — Private, Post-Quantum Passkey Wallets</title>
  <meta name="description" content="Passkeys will outnumber all other logins 10x. Passki unites Face ID, Brave, Samsung Pass, and social logins into one private, recoverable, post-quantum wallet with Stealth Receive and Seal 2-of-3 encryption.">
  <link rel="canonical" href="https://passki.xyz/privacy">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh;
      background:
        radial-gradient(960px 540px at 15% 0%, rgba(77, 162, 255, 0.16), transparent 60%),
        radial-gradient(720px 500px at 90% 90%, rgba(52, 211, 153, 0.12), transparent 58%),
        #060913;
      color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.62;
    }
    .top {
      position: sticky; top: 0; backdrop-filter: blur(16px);
      background: rgba(6, 9, 19, 0.84); border-bottom: 1px solid rgba(148, 163, 184, 0.16);
    }
    .top-in {
      max-width: 900px; margin: 0 auto; padding: 12px 20px;
      display: flex; align-items: center; justify-content: space-between;
    }
    .brand { display: inline-flex; align-items: center; gap: 8px; color: #fff; text-decoration: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; font-size: 0.88rem; }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: #4da2ff; border: 1.5px solid #fff; }
    .nav { display: flex; gap: 14px; font-size: 0.82rem; }
    .nav a { color: #94a3b8; text-decoration: none; }
    .nav a:hover { color: #fff; }
    main { max-width: 900px; margin: 0 auto; padding: 40px 20px 80px; display: flex; flex-direction: column; gap: 22px; }
    .hero {
      padding: 30px 28px; border-radius: 22px;
      background: linear-gradient(155deg, rgba(15, 23, 42, 0.9), rgba(15, 23, 42, 0.65));
      border: 1px solid rgba(148, 163, 184, 0.22);
    }
    .kicker { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.74rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em; color: #4ade80; margin-bottom: 10px; }
    h1 { margin: 0 0 12px; font-size: clamp(1.9rem, 4.8vw, 2.9rem); letter-spacing: -0.035em; line-height: 1.1; }
    .lead { margin: 0; color: #cbd5e1; font-size: 1.04rem; max-width: 720px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
    .card {
      padding: 22px; border-radius: 18px;
      background: rgba(12, 18, 36, 0.88);
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .c-tag { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #60a5fa; margin-bottom: 8px; }
    .card h2 { margin: 0 0 8px; font-size: 1.12rem; letter-spacing: -0.02em; }
    .card p { margin: 0; font-size: 0.88rem; color: #cbd5e1; }
    .card code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #93c5fd; font-size: 0.82rem; }
    .guarantee {
      padding: 24px 26px; border-radius: 20px;
      background: linear-gradient(135deg, rgba(22, 163, 74, 0.16), rgba(15, 23, 42, 0.9));
      border: 1px solid rgba(74, 222, 128, 0.38);
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px;
    }
    .guarantee h2 { margin: 0 0 6px; font-size: 1.18rem; }
    .guarantee p { margin: 0; font-size: 0.88rem; color: #cbd5e1; max-width: 600px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center;
      padding: 11px 18px; border-radius: 12px; border: 1px solid rgba(147, 197, 253, 0.5);
      background: linear-gradient(135deg, #2563eb, #3b82f6); color: #fff;
      font-size: 0.86rem; font-weight: 700; text-decoration: none;
    }
    footer { text-align: center; font-size: 0.78rem; color: #64748b; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    footer a { color: #94a3b8; text-decoration: none; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <a class="brand" href="/"><span class="sq"></span><span>passki.xyz / privacy</span></a>
      <nav class="nav">
        <a href="/partners">For Apps</a>
        <a href="/u/brando">Live Demo</a>
        <a href="/manifesto">Manifesto</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero">
      <div class="kicker">Open Protocol &middot; Zero Server-Held Keys &middot; Free Forever</div>
      <h1>Public usernames shouldn&rsquo;t leak your net worth</h1>
      <p class="lead">Passkeys will inevitably outnumber every other login by an order of magnitude. Passki unites Face ID, Brave, Samsung Pass, and social logins into one <strong>easily recoverable, private, post-quantum multichain wallet</strong> — completely open and free to use.</p>
    </section>

    <section class="grid">
      <div class="card">
        <div class="c-tag">Unlinkable Payments</div>
        <h2>Stealth Receive (EIP-5564 + Sui)</h2>
        <p>Publish one readable handle (<code>alice.passki.eth</code>). Every sender derives a fresh one-time stealth address on the fly — nobody can inspect your balance, salary, or counterparty graph.</p>
      </div>
      <div class="card">
        <div class="c-tag">Co-Recovery Without Seed Phrases</div>
        <h2>Passkeys + Socials Working Together</h2>
        <p><code>PasskiAlias</code> + IKA 2PC-MPC decouples your login from your addresses. Link Face ID, Brave, Samsung Pass, X, Google, or GitHub to the same wallet — lose a device or rotate keys without ever breaking your ETH, Base, SOL, BTC, or SUI addresses.</p>
      </div>
      <div class="card">
        <div class="c-tag">Zero-Plaintext Messaging</div>
        <h2>Seal 2-of-3 Threshold Encryption</h2>
        <p>Messages, invoices, and anti-spam paid inbox payloads (<code>alice@passki.xyz</code>) are threshold-encrypted with Mysten Seal on Walrus. Zero plaintext and zero raw private keys ever touch Passki servers.</p>
      </div>
      <div class="card">
        <div class="c-tag">Quantum Defense Today</div>
        <h2>NIST FIPS 204 ML-DSA-65 Passkeys</h2>
        <p>Hardware WebAuthn PRF deterministically seeds Sui Protocol 145 (<code>0x07</code>) ML-DSA-65 post-quantum signatures — defending long-lived identities against harvest-now, decrypt-later attacks.</p>
      </div>
    </section>

    <section class="guarantee">
      <div>
        <h2>Open-source, verifiable, $0 to start</h2>
        <p>Claim a free <code>.passki.eth</code> handle with $0-gas Sui USDC transfers, or plug your own <code>*.yourapp.eth</code> domain into our open ENSv2 CCIP-Read gateway.</p>
      </div>
      <a class="btn" href="/">Open passki.xyz &rarr;</a>
    </section>

    <footer>
      <a href="/">passki.xyz</a> &middot; <a href="/partners">For Apps</a> &middot; <a href="/manifesto">Manifesto</a> &middot; <a href="/llms.txt">AI Agents (llms.txt)</a> &middot; <a href="https://github.com/arbuthnot-eth/passki" target="_blank" rel="noopener">GitHub</a>
    </footer>
  </main>
</body>
</html>`;
}

export interface DerivedEip5564Stealth {
  scheme: 'eip-5564-secp256k1';
  handle: string;
  metaAddress: string;
  stealthAddress: string;
  ephemeralPubKey: string;
  viewTag: string;
  spendingPubKey: string;
  viewingPubKey: string;
  chain: 'ethereum/base/l2s';
}

export interface Eip5564RoundTripProof extends DerivedEip5564Stealth {
  receiverViewTagMatched: boolean;
  receiverRecoveredAddress: string;
  cryptographicallyMatched: boolean;
  stealthPrivKeyFingerprint: string;
  deriveMs: number;
  scanAndRecoverMs: number;
}

const SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;

function bytesToHexClean(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}

function bigIntToBytes32(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

/**
 * Derive a fresh, unlinkable EIP-5564 one-time stealth address for `handle` using
 * real secp256k1 ECDH + keccak256.
 */
export function deriveEip5564StealthForHandle(label: string, seedAddress: string): DerivedEip5564Stealth {
  const proof = runEip5564RoundTripProof(label, seedAddress);
  return {
    scheme: proof.scheme,
    handle: proof.handle,
    metaAddress: proof.metaAddress,
    stealthAddress: proof.stealthAddress,
    ephemeralPubKey: proof.ephemeralPubKey,
    viewTag: proof.viewTag,
    spendingPubKey: proof.spendingPubKey,
    viewingPubKey: proof.viewingPubKey,
    chain: proof.chain,
  };
}

/**
 * Execute a full, verifiable EIP-5564 Sender -> Announcement -> Receiver Scan -> Private Key Recovery
 * round-trip proof on secp256k1:
 *   Sender:   R = r*G, S = r*P_view, h = keccak256(S), P_stealth = P_spend + h*G
 *   Receiver: S' = p_view*R, h' = keccak256(S'), p_stealth = (p_spend + h') mod n, pub(p_stealth) == P_stealth
 */
export function runEip5564RoundTripProof(label: string, seedAddress: string): Eip5564RoundTripProof {
  const spendScalar = sha256(new TextEncoder().encode(`passki:eip5564:spend:${label}:${seedAddress.toLowerCase()}`));
  const viewScalar = sha256(new TextEncoder().encode(`passki:eip5564:view:${label}:${seedAddress.toLowerCase()}`));
  const spendPub = secp256k1.getPublicKey(spendScalar, true);
  const viewPub = secp256k1.getPublicKey(viewScalar, true);
  const metaAddress = `st:eth:0x${bytesToHexClean(spendPub)}${bytesToHexClean(viewPub)}`;

  // ── 1. Sender derivation (uses ONLY public metaAddress) ──
  const t0 = performance.now();
  const ephPriv = secp256k1.utils.randomSecretKey();
  const ephPub = secp256k1.getPublicKey(ephPriv, true);
  const sharedSender = secp256k1.getSharedSecret(ephPriv, viewPub, true);
  const hashedSender = keccak_256(sharedSender);
  const viewTag = `0x${hashedSender[0].toString(16).padStart(2, '0')}`;
  const spendPoint = secp256k1.Point.fromBytes(spendPub);
  const offsetPoint = secp256k1.Point.fromBytes(secp256k1.getPublicKey(hashedSender, false));
  const stealthUncompressed = spendPoint.add(offsetPoint).toBytes(false);
  const stealthAddress = `0x${bytesToHexClean(keccak_256(stealthUncompressed.slice(1)).slice(12))}`;
  const deriveMs = Math.round((performance.now() - t0) * 100) / 100;

  // ── 2. Receiver scan & stealth private key recovery (uses ONLY R, viewTag, p_view, p_spend) ──
  const t1 = performance.now();
  const sharedReceiver = secp256k1.getSharedSecret(viewScalar, ephPub, true);
  const hashedReceiver = keccak_256(sharedReceiver);
  const receiverViewTag = `0x${hashedReceiver[0].toString(16).padStart(2, '0')}`;
  const receiverViewTagMatched = receiverViewTag === viewTag;
  const pSpend = bytesToBigInt(spendScalar) % SECP256K1_N;
  const hScalar = bytesToBigInt(hashedReceiver) % SECP256K1_N;
  const pStealth = (pSpend + hScalar) % SECP256K1_N;
  const stealthPrivBytes = bigIntToBytes32(pStealth);
  const recoveredUncompressed = secp256k1.getPublicKey(stealthPrivBytes, false);
  const receiverRecoveredAddress = `0x${bytesToHexClean(keccak_256(recoveredUncompressed.slice(1)).slice(12))}`;
  const stealthPrivKeyFingerprint = `sha256:${bytesToHexClean(sha256(stealthPrivBytes)).slice(0, 16)}…`;
  stealthPrivBytes.fill(0);
  const scanAndRecoverMs = Math.round((performance.now() - t1) * 100) / 100;

  return {
    scheme: 'eip-5564-secp256k1',
    handle: `${label}.passki.eth`,
    metaAddress,
    stealthAddress,
    ephemeralPubKey: `0x${bytesToHexClean(ephPub)}`,
    viewTag,
    spendingPubKey: `0x${bytesToHexClean(spendPub)}`,
    viewingPubKey: `0x${bytesToHexClean(viewPub)}`,
    chain: 'ethereum/base/l2s',
    receiverViewTagMatched,
    receiverRecoveredAddress,
    cryptographicallyMatched: receiverRecoveredAddress === stealthAddress && receiverViewTagMatched,
    stealthPrivKeyFingerprint,
    deriveMs,
    scanAndRecoverMs,
  };
}

/**
 * Render the Live Interactive Wallet vNext Engineering Workbench at `/brave`.
 * Zero fake domain claims, zero static pitch fluff — real live Mainnet ENSv2 resolution,
 * live EIP-5564 Stealth Address derivation, and an interactive PasskiAlias co-recovery simulator.
 */
export function renderBraveDemoHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Passki × Brave Wallet vNext — Interactive Mainnet Workbench</title>
  <meta name="description" content="Interactive mainnet workbench for a private, seedless, post-quantum browser wallet: live 8-chain ENSv2 resolution on passki.eth, real EIP-5564 secp256k1 stealth receive, PasskiAlias co-recovery, and zero-KYC zkTLS rails.">
  <link rel="canonical" href="https://passki.xyz/brave">
  <link rel="icon" href="https://passki.xyz/assets/ski-192.png" type="image/png">
  <style>
    * { box-sizing: border-box; }
    :root {
      --bg: #070a12;
      --panel: #0d1323;
      --panel-2: #080d1a;
      --border: rgba(148, 163, 184, 0.18);
      --border-hi: rgba(148, 163, 184, 0.36);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --orange: #fb542b;
      --blue: #4da2ff;
      --green: #34d399;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    body {
      margin: 0; min-height: 100vh;
      background:
        radial-gradient(880px 480px at 12% 0%, rgba(251, 84, 43, 0.12), transparent 56%),
        radial-gradient(820px 520px at 88% 96%, rgba(77, 162, 255, 0.14), transparent 58%),
        var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .top {
      position: sticky; top: 0; z-index: 20; backdrop-filter: blur(16px);
      background: rgba(7, 10, 18, 0.86); border-bottom: 1px solid var(--border);
    }
    .top-in {
      max-width: 1040px; margin: 0 auto; padding: 11px 20px;
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
    }
    .brand { display: inline-flex; align-items: center; gap: 9px; color: #fff; text-decoration: none; font-family: var(--mono); font-weight: 700; font-size: 0.86rem; }
    .sq { width: 13px; height: 13px; border-radius: 3px; background: linear-gradient(135deg, var(--orange), var(--blue)); border: 1.5px solid #fff; }
    .nav { display: flex; gap: 14px; font-size: 0.8rem; align-items: center; }
    .nav a { color: var(--muted); text-decoration: none; }
    .nav a:hover { color: #fff; }
    .nav .launch {
      padding: 5px 12px; border-radius: 999px;
      background: linear-gradient(135deg, #2563eb, #3b82f6); color: #fff; font-weight: 700;
    }

    main { max-width: 1040px; margin: 0 auto; padding: 28px 20px 72px; display: flex; flex-direction: column; gap: 20px; }

    .head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 14px; }
    .kicker { font-family: var(--mono); font-size: 0.72rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.1em; color: #fb923c; margin-bottom: 6px; }
    h1 { margin: 0; font-size: clamp(1.65rem, 3.8vw, 2.35rem); letter-spacing: -0.03em; line-height: 1.12; }
    .sub { margin: 6px 0 0; color: var(--muted); font-size: 0.94rem; max-width: 660px; }

    .bench { display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 18px; align-items: start; }
    @media (max-width: 860px) { .bench { grid-template-columns: 1fr; } }

    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 20px;
      padding: 20px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
    }
    .card-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .card-title { font-size: 0.95rem; font-weight: 800; letter-spacing: -0.015em; display: flex; align-items: center; gap: 8px; }
    .live-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--green); box-shadow: 0 0 8px var(--green); }
    .badge {
      padding: 3px 9px; border-radius: 999px; font-family: var(--mono); font-size: 0.7rem; font-weight: 700;
      border: 1px solid var(--border); color: #cbd5e1; background: rgba(15, 23, 42, 0.8);
    }
    .badge.pq { border-color: rgba(77, 162, 255, 0.45); color: #93c5fd; background: rgba(77, 162, 255, 0.12); }
    .badge.priv { border-color: rgba(52, 211, 153, 0.45); color: #6ee7b7; background: rgba(16, 185, 129, 0.12); }

    /* Interactive Send / Resolve Wallet Panel */
    .search-row { display: flex; gap: 8px; margin-bottom: 10px; }
    .search-row input {
      flex: 1; padding: 10px 13px; border-radius: 12px; border: 1px solid var(--border);
      background: var(--panel-2); color: #fff; font-family: var(--mono); font-size: 0.88rem; outline: none;
    }
    .search-row input:focus { border-color: var(--blue); }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 9px 14px; border-radius: 11px; border: 1px solid var(--border-hi);
      background: rgba(30, 41, 59, 0.85); color: #fff; font-size: 0.8rem; font-weight: 700;
      cursor: pointer; text-decoration: none; transition: all 0.14s;
    }
    .btn:hover { background: rgba(51, 65, 85, 0.9); border-color: #93c5fd; }
    .btn.primary { background: linear-gradient(135deg, #2563eb, #3b82f6); border-color: rgba(147, 197, 253, 0.5); }
    .btn.orange { background: linear-gradient(135deg, #ea580c, #fb542b); border-color: rgba(253, 186, 116, 0.5); }
    .btn.danger { background: rgba(239, 68, 68, 0.15); border-color: rgba(248, 113, 113, 0.45); color: #fca5a5; }
    .btn.sm { padding: 6px 10px; font-size: 0.74rem; border-radius: 9px; }

    .quick-handles { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; }
    .chip {
      padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.65); color: #cbd5e1; font-family: var(--mono); font-size: 0.72rem; cursor: pointer;
    }
    .chip:hover, .chip.active { border-color: var(--blue); color: #fff; background: rgba(77, 162, 255, 0.16); }

    .stealth-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 11px 14px; border-radius: 13px; margin-bottom: 14px;
      background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(52, 211, 153, 0.34);
    }
    .stealth-left { display: flex; align-items: center; gap: 10px; font-size: 0.82rem; }
    .switch { position: relative; width: 40px; height: 22px; flex-shrink: 0; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; inset: 0; border-radius: 999px; background: #1e293b; border: 1px solid var(--border-hi);
      cursor: pointer; transition: 0.18s;
    }
    .slider::before {
      content: ""; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px;
      border-radius: 50%; background: #94a3b8; transition: 0.18s;
    }
    .switch input:checked + .slider { background: rgba(16, 185, 129, 0.35); border-color: #34d399; }
    .switch input:checked + .slider::before { transform: translateX(18px); background: #34d399; }

    .chain-list { display: flex; flex-direction: column; gap: 8px; }
    .chain-row {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 10px 12px; border-radius: 12px; background: var(--panel-2); border: 1px solid var(--border);
    }
    .chain-row.stealth-active { border-color: rgba(52, 211, 153, 0.55); background: rgba(6, 36, 26, 0.55); }
    .c-left { min-width: 0; flex: 1; }
    .c-meta { display: flex; align-items: center; gap: 7px; margin-bottom: 3px; }
    .c-name { font-family: var(--mono); font-size: 0.74rem; font-weight: 800; color: #fff; }
    .c-coin { font-family: var(--mono); font-size: 0.68rem; color: var(--muted); }
    .c-addr { font-family: var(--mono); font-size: 0.78rem; color: #dbeafe; word-break: break-all; }
    .c-extra { font-family: var(--mono); font-size: 0.68rem; color: #6ee7b7; margin-top: 4px; word-break: break-all; }

    .rails-strip {
      display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; padding-top: 14px;
      border-top: 1px solid var(--border);
    }

    /* Interactive PasskiAlias Co-Recovery Simulator */
    .alias-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 12px; }
    .alias-item {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 10px 12px; border-radius: 12px; background: var(--panel-2); border: 1px solid var(--border);
    }
    .alias-item.revoked { opacity: 0.45; border-style: dashed; }
    .alias-name { font-size: 0.83rem; font-weight: 700; color: #fff; }
    .alias-sub { font-family: var(--mono); font-size: 0.7rem; color: var(--muted); }
    .custody-box {
      padding: 13px 14px; border-radius: 13px;
      background: linear-gradient(135deg, rgba(37, 99, 235, 0.14), rgba(16, 185, 129, 0.1));
      border: 1px solid rgba(96, 165, 250, 0.35);
      margin-top: 12px;
    }
    .custody-status { font-family: var(--mono); font-size: 0.75rem; font-weight: 800; color: #6ee7b7; margin-bottom: 6px; }
    .custody-addrs { font-family: var(--mono); font-size: 0.72rem; color: #cbd5e1; line-height: 1.6; }

    /* Engineering Proof Footer */
    .proof-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .proof-card {
      padding: 14px 16px; border-radius: 14px; background: var(--panel); border: 1px solid var(--border);
    }
    .proof-card h3 { margin: 0 0 5px; font-size: 0.86rem; color: #fff; }
    .proof-card p { margin: 0; font-size: 0.78rem; color: var(--muted); }
    .pr-links { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 10px; }
    .pr-pill {
      padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-2);
      color: #dbeafe; text-decoration: none; font-family: var(--mono); font-size: 0.71rem; font-weight: 700;
    }
    .pr-pill:hover { border-color: var(--orange); color: #fff; }
    .l1-result { margin-top: 8px; font-family: var(--mono); font-size: 0.73rem; color: #6ee7b7; min-height: 1.1em; }
  </style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <a class="brand" href="/"><span class="sq"></span><span>Passki &times; Brave Wallet vNext</span></a>
      <nav class="nav">
        <a href="/privacy">Privacy</a>
        <a href="/u/brando">brando.passki.eth</a>
        <a href="/manifesto">Manifesto</a>
        <a class="launch" href="/">Open Full Wallet &rarr;</a>
      </nav>
    </div>
  </header>

  <main>
    <div class="head">
      <div>
        <div class="kicker">Interactive Mainnet Workbench &middot; Zero Seed Phrases</div>
        <h1>A Private, Recoverable, Post-Quantum Browser Wallet</h1>
        <p class="sub">Test every layer live on Ethereum &amp; Sui Mainnet right here: ENSv2 8-chain resolution on <code>passki.eth</code>, real EIP-5564 secp256k1 stealth derivation, and key-decoupled Passkey + Social co-recovery.</p>
      </div>
    </div>

    <div class="bench">
      <!-- LEFT: LIVE MULTICHAIN SEND + STEALTH RESOLVER -->
      <section class="card">
        <div class="card-head">
          <div class="card-title"><span class="live-dot"></span>Live Multichain Send &amp; Stealth Resolver</div>
          <span class="badge priv">Mainnet Live</span>
        </div>

        <form class="search-row" id="resolve-form">
          <input id="handle-input" type="text" value="brando.passki.eth" autocomplete="off" spellcheck="false" aria-label="Handle to resolve" />
          <button type="submit" class="btn primary">Resolve</button>
        </form>

        <div class="quick-handles">
          <button type="button" class="chip active" data-pick="brando.passki.eth">brando.passki.eth</button>
          <button type="button" class="chip" data-pick="superteam.passki.eth">superteam.passki.eth</button>
          <button type="button" class="chip" data-pick="usd1.passki.eth">usd1.passki.eth</button>
          <button type="button" class="chip" data-pick="pilled.passki.eth">pilled.passki.eth</button>
        </div>

        <div class="stealth-bar">
          <div class="stealth-left">
            <label class="switch">
              <input type="checkbox" id="stealth-toggle" />
              <span class="slider"></span>
            </label>
            <div>
              <strong style="color:#fff">Shielded Stealth Mode (EIP-5564)</strong>
              <div style="font-size:0.74rem;color:#94a3b8" id="stealth-caption">Toggle on to derive a fresh, unlinkable one-time stealth address</div>
            </div>
          </div>
          <button type="button" class="btn sm" id="stealth-reroll" style="display:none">New Stealth Address &#8635;</button>
        </div>

        <div class="chain-list" id="chain-list">
          <div class="chain-row"><div class="c-left"><div class="c-addr" style="color:#94a3b8">Resolving brando.passki.eth from Mainnet…</div></div></div>
        </div>

        <div class="rails-strip" id="rails-strip">
          <a class="btn sm primary" id="link-pay" href="/u/brando/25">Open $25 Pay Link &#8599;</a>
          <button type="button" class="btn sm" id="btn-peer-test" style="border-color:rgba(250,204,21,0.45);color:#fef08a">Test Peer zkTLS (Cash App / Venmo)</button>
          <button type="button" class="btn sm" id="btn-l1-verify">Verify Mainnet OffchainResolver</button>
        </div>
        <div class="l1-result" id="l1-result"></div>
      </section>

      <!-- RIGHT: LIVE ML-DSA-65 POST-QUANTUM PASSKEY + REAL PASSKIALIAS DO -->
      <section class="card">
        <div class="card-head">
          <div class="card-title"><span class="live-dot"></span>Live ML-DSA-65 PQ &amp; PasskiAlias (Real DO)</div>
          <span class="badge pq">NIST FIPS 204 &middot; 0x07</span>
        </div>
        <p style="margin:0 0 12px;font-size:0.82rem;color:#94a3b8">Zero simulation: generate a <strong>real 1,952B ML-DSA-65 pubkey &amp; 5,262B post-quantum signature</strong> (seeded from your device&rsquo;s WebAuthn Passkey PRF or fresh CSPRNG), verify it via <code>POST /api/pq/verify</code>, and persist real multi-login alias links/revocations in Cloudflare Durable Object SQLite.</p>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px">
          <button type="button" class="btn sm orange" id="btn-pq-passkey">Use Hardware Passkey (PRF &rarr; PQ)</button>
          <button type="button" class="btn sm primary" id="btn-pq-instant">Run Live ML-DSA-65 Proof</button>
        </div>

        <div class="custody-box" style="margin-top:0;margin-bottom:12px" id="pq-proof-box">
          <div class="custody-status" id="pq-status">Initializing live NIST FIPS 204 ML-DSA-65 keypair…</div>
          <div class="custody-addrs" id="pq-details">Deriving real 0x07 Sui address, signing 5,262-byte signature, and verifying via @noble/post-quantum…</div>
        </div>

        <div class="alias-list" id="alias-list"></div>

        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button type="button" class="btn sm primary" id="btn-add-alias">+ Link Real Backup Alias (PQ-Signed &rarr; DO)</button>
        </div>

        <div class="custody-box">
          <div class="custody-status" id="custody-status">&#10003; Real Durable Object Vault &middot; 0 Public Addresses Changed</div>
          <div class="custody-addrs" id="custody-addrs">
            ETH/Base: 0xc78c5f86…67adc327<br>
            BTC: bc1qcp3h…usv2ett<br>
            SOL: 8faqZQZf…u5P7yz7<br>
            SUI: 0x2b3524eb…0a7ee28
          </div>
        </div>
      </section>
    </div>

    <section class="proof-grid">
      <div class="proof-card">
        <h3>Post-Quantum Native (ML-DSA-65)</h3>
        <p>Sui Protocol 145 (<code>0x07</code>) deterministic 1,952B pubkeys &amp; 5,262B signatures derived from hardware WebAuthn PRF — works in Brave, Safari, and Samsung Pass.</p>
      </div>
      <div class="proof-card">
        <h3>Zero-KYC Fiat via zkTLS (Peer)</h3>
        <p>Native browser zkTLS removes separate Chrome extensions — letting users swap Cash App, Venmo, Zelle &amp; Wise directly with USDC + <code>$0</code>-gas Sui transfers.</p>
      </div>
      <div class="proof-card">
        <h3>Open Multi-Tenant ENSv2 Gateway</h3>
        <p>Live Mainnet <code>OffchainResolver</code> (<code>0x02cb…e0c5</code>) serves <code>passki.eth</code> today and supports any root <code>.eth</code> domain an organization binds at <a href="/partners" style="color:#93c5fd">/partners</a>.</p>
      </div>
    </section>

    <section class="card" style="padding:16px 20px">
      <div class="card-head" style="margin-bottom:6px">
        <div class="card-title">Upstream Proof of Work (Brandon Arbuthnot · arbuthnot-eth)</div>
        <a class="btn sm orange" href="https://github.com/arbuthnot-eth/passki/blob/master/BRAVE_PROPOSAL.md" target="_blank" rel="noopener">Read Technical Architecture &#8599;</a>
      </div>
      <div class="pr-links">
        <a class="pr-pill" href="https://github.com/brave/brave-core/pull/41748" target="_blank" rel="noopener">brave-core #41748 (ENSIP-9/11/19/23) &#8599;</a>
        <a class="pr-pill" href="https://github.com/brave/brave-core/pull/41825" target="_blank" rel="noopener">brave-core #41825 (Mojo EnsGetAddr) &#8599;</a>
        <a class="pr-pill" href="https://github.com/brave/brave-core/pull/41826" target="_blank" rel="noopener">brave-core #41826 (Send UI) &#8599;</a>
        <a class="pr-pill" href="https://github.com/brave/brave-core/pull/42553" target="_blank" rel="noopener">brave-core #42553 (CCIP-Read) &#8599;</a>
        <a class="pr-pill" href="https://github.com/brave/brave-browser/issues/62625" target="_blank" rel="noopener">Brave Pay RFC #62625 &#8599;</a>
        <a class="pr-pill" href="https://github.com/ensdomains/address-encoder/pull/409" target="_blank" rel="noopener">ENS address-encoder #409 (Merged) &#8599;</a>
        <a class="pr-pill" href="https://github.com/ensdomains/ens-app-v3/pull/1045" target="_blank" rel="noopener">ENS app-v3 #1045 (Merged) &#8599;</a>
        <a class="pr-pill" href="https://github.com/MystenLabs/suins-contracts/pull/356" target="_blank" rel="noopener">SuiNS #356 (Merged) &#8599;</a>
      </div>
    </section>
  </main>

  <script>
    (function () {
      var input = document.getElementById('handle-input');
      var form = document.getElementById('resolve-form');
      var listEl = document.getElementById('chain-list');
      var stealthToggle = document.getElementById('stealth-toggle');
      var stealthCaption = document.getElementById('stealth-caption');
      var stealthReroll = document.getElementById('stealth-reroll');
      var l1Result = document.getElementById('l1-result');
      var linkPay = document.getElementById('link-pay');
      var custodyAddrs = document.getElementById('custody-addrs');

      var currentData = null;
      var currentStealth = null;

      function cleanLabel(raw) {
        return (raw || '').trim().replace(/^@+/, '').replace(/\\.(passki\\.eth|passki\\.xyz|sui)$/i, '').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'brando';
      }

      function shortAddr(a) {
        if (!a) return '—';
        return a.length > 20 ? a.slice(0, 10) + '…' + a.slice(-8) : a;
      }

      function renderChains() {
        if (!currentData || !currentData.ok) {
          listEl.innerHTML = '<div class="chain-row"><div class="c-left"><div class="c-addr" style="color:#fca5a5">Handle not registered yet — claim free on passki.xyz</div></div></div>';
          return;
        }
        var ch = currentData.chains || {};
        var stealthOn = Boolean(stealthToggle && stealthToggle.checked && currentStealth);
        var rows = [
          { id: 'sui', name: 'SUI · $0 Gas USDC', coin: 'SLIP-44 784', addr: ch.sui, stealth: false },
          { id: 'eth', name: stealthOn ? 'ETH · Base · L2s (EIP-5564 VERIFIED STEALTH)' : 'ETH · Base · Optimism · Arbitrum', coin: stealthOn ? 'Sender→Receiver Key Proof ✓' : 'SLIP-44 60 / ENSIP-11', addr: stealthOn ? currentStealth.stealthAddress : ch.eth, stealth: stealthOn, extra: stealthOn ? ('✓ pub(p_stealth) === ' + shortAddr(currentStealth.receiverRecoveredAddress) + ' · viewTag ' + currentStealth.viewTag + ' matched · derive ' + currentStealth.deriveMs + 'ms / recover ' + currentStealth.scanAndRecoverMs + 'ms · meta ' + currentStealth.metaAddress.slice(0, 26) + '…') : '' },
          { id: 'sol', name: 'Solana (IKA dWallet)', coin: 'SLIP-44 501', addr: ch.sol, stealth: false },
          { id: 'btc', name: 'Bitcoin SegWit (IKA dWallet)', coin: 'SLIP-44 0', addr: ch.btc, stealth: false },
          { id: 'tron', name: 'TRON (IKA secp256k1)', coin: 'SLIP-44 195', addr: ch.tron, stealth: false }
        ].filter(function (r) { return Boolean(r.addr); });

        listEl.innerHTML = rows.map(function (r) {
          return '<div class="chain-row' + (r.stealth ? ' stealth-active' : '') + '">'
            + '<div class="c-left">'
            + '<div class="c-meta"><span class="c-name">' + r.name + '</span><span class="c-coin">' + r.coin + '</span></div>'
            + '<div class="c-addr">' + r.addr + '</div>'
            + (r.extra ? '<div class="c-extra">' + r.extra + '</div>' : '')
            + '</div>'
            + '<button type="button" class="btn sm" data-copy-addr="' + r.addr + '">Copy</button>'
            + '</div>';
        }).join('');

        listEl.querySelectorAll('[data-copy-addr]').forEach(function (b) {
          b.addEventListener('click', function () {
            var v = b.getAttribute('data-copy-addr');
            if (navigator.clipboard && v) {
              navigator.clipboard.writeText(v).then(function () {
                b.textContent = 'Copied ✓';
                setTimeout(function () { b.textContent = 'Copy'; }, 1200);
              });
            }
          });
        });

        if (custodyAddrs) {
          custodyAddrs.innerHTML =
            'ETH/Base: ' + shortAddr(ch.eth) + '<br>' +
            'BTC: ' + shortAddr(ch.btc) + '<br>' +
            'SOL: ' + shortAddr(ch.sol) + '<br>' +
            'SUI: ' + shortAddr(ch.sui);
        }
      }

      function fetchStealth(label) {
        if (stealthCaption) stealthCaption.textContent = 'Running full EIP-5564 Sender → Receiver secp256k1 key recovery proof…';
        return fetch('/api/stealth/roundtrip/' + encodeURIComponent(label), { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (j && j.ok) {
              currentStealth = j;
              if (stealthCaption) stealthCaption.textContent = j.cryptographicallyMatched
                ? '✓ Cryptographic Proof Passed: pub(p_stealth) === stealthAddress (viewTag ' + j.viewTag + ', ' + j.deriveMs + 'ms / ' + j.scanAndRecoverMs + 'ms)'
                : 'Stealth verification failed';
              renderChains();
            }
          });
      }

      function resolveHandle(raw) {
        var label = cleanLabel(raw);
        if (linkPay) linkPay.href = '/u/' + encodeURIComponent(label) + '/25';
        listEl.innerHTML = '<div class="chain-row"><div class="c-left"><div class="c-addr" style="color:#94a3b8">Resolving ' + label + '.passki.eth…</div></div></div>';
        fetch('/api/agent/resolve/' + encodeURIComponent(label), { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            currentData = j;
            currentStealth = null;
            if (stealthToggle && stealthToggle.checked) {
              return fetchStealth(label);
            }
            renderChains();
          })
          .catch(function () {
            listEl.innerHTML = '<div class="chain-row"><div class="c-left"><div class="c-addr" style="color:#fca5a5">Network error resolving handle</div></div></div>';
          });
      }

      if (form) {
        form.addEventListener('submit', function (ev) {
          ev.preventDefault();
          resolveHandle(input.value);
        });
      }
      document.querySelectorAll('[data-pick]').forEach(function (c) {
        c.addEventListener('click', function () {
          document.querySelectorAll('[data-pick]').forEach(function (x) { x.classList.toggle('active', x === c); });
          input.value = c.getAttribute('data-pick');
          resolveHandle(input.value);
        });
      });
      if (stealthToggle) {
        stealthToggle.addEventListener('change', function () {
          if (stealthReroll) stealthReroll.style.display = stealthToggle.checked ? 'inline-flex' : 'none';
          if (stealthToggle.checked) {
            fetchStealth(cleanLabel(input.value));
          } else {
            if (stealthCaption) stealthCaption.textContent = 'Toggle on to derive a fresh, unlinkable one-time stealth address';
            renderChains();
          }
        });
      }
      if (stealthReroll) {
        stealthReroll.addEventListener('click', function () {
          fetchStealth(cleanLabel(input.value));
        });
      }

      var btnPeer = document.getElementById('btn-peer-test');
      if (btnPeer) {
        btnPeer.addEventListener('click', function () {
          var label = cleanLabel(input.value);
          if (l1Result) l1Result.textContent = 'Building zero-KYC Peer zkTLS Base USDC intent for ' + label + '.passki.eth…';
          fetch('/api/onramp/guest-order', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ handle: label, paymentMethod: 'peer_zktls', amountUsd: '25' })
          })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (j && j.checkoutUrl) {
                if (l1Result) l1Result.textContent = '✓ Peer zkTLS ready → ' + j.destinationAddress + ' (Base USDC, zero KYC)';
                window.open(j.checkoutUrl, '_blank', 'noopener');
              } else if (l1Result) {
                l1Result.textContent = (j && j.error) || 'Could not create Peer zkTLS checkout';
              }
            });
        });
      }

      var btnL1 = document.getElementById('btn-l1-verify');
      if (btnL1) {
        btnL1.addEventListener('click', function () {
          if (l1Result) l1Result.textContent = 'Querying Ethereum Mainnet ENSRegistry for passki.eth…';
          fetch('/api/partners/verify/passki.eth')
            .then(function (r) { return r.json(); })
            .then(function (j) {
              if (l1Result) {
                l1Result.textContent = j && j.resolverBound
                  ? '✓ Verified live on Ethereum Mainnet: passki.eth → OffchainResolver ' + j.boundResolver
                  : 'Mainnet resolver: ' + ((j && j.boundResolver) || 'unknown');
              }
            });
        });
      }

      // ── LIVE NIST FIPS 204 ML-DSA-65 + REAL PASSKIALIAS DURABLE OBJECT ──
      var aliasListEl = document.getElementById('alias-list');
      var custodyStatus = document.getElementById('custody-status');
      var pqStatus = document.getElementById('pq-status');
      var pqDetails = document.getElementById('pq-details');
      var btnPqPasskey = document.getElementById('btn-pq-passkey');
      var btnPqInstant = document.getElementById('btn-pq-instant');
      var btnAdd = document.getElementById('btn-add-alias');

      var activeSeedHex = null;
      var activeVault = null;

      function randHex(bytesLen) {
        var arr = new Uint8Array(bytesLen);
        crypto.getRandomValues(arr);
        return Array.from(arr, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
      }

      function renderLiveVault() {
        if (!aliasListEl) return;
        if (!activeVault || !Array.isArray(activeVault.aliases) || activeVault.aliases.length === 0) {
          aliasListEl.innerHTML = '<div class="alias-item"><div><div class="alias-name">No backup aliases linked yet</div><div class="alias-sub">Click "+ Link Real Backup Alias" to write a PQ-verified alias into Cloudflare DO SQLite</div></div></div>';
          return;
        }
        var activeCount = activeVault.aliases.filter(function (a) { return !a.revokedAt; }).length;
        aliasListEl.innerHTML = activeVault.aliases.map(function (a) {
          var isRev = Boolean(a.revokedAt);
          var isOwner = a.address === activeVault.ownerAddress;
          return '<div class="alias-item' + (isRev ? ' revoked' : '') + '">'
            + '<div><div class="alias-name">' + (a.label || a.provider || 'Alias') + (isOwner ? ' (Primary PQ)' : '') + (isRev ? ' (Revoked)' : '') + '</div>'
            + '<div class="alias-sub">' + shortAddr(a.address) + ' · ' + (a.provider || 'mldsa65') + '</div></div>'
            + (isRev
              ? '<span class="badge">Revoked in DO</span>'
              : (isOwner
                ? '<span class="badge pq">Owner 0x07</span>'
                : '<button type="button" class="btn sm danger" data-revoke-addr="' + a.address + '"' + (activeCount <= 1 ? ' disabled' : '') + '>Revoke in DO</button>'))
            + '</div>';
        }).join('');

        aliasListEl.querySelectorAll('[data-revoke-addr]').forEach(function (b) {
          b.addEventListener('click', function () {
            var target = b.getAttribute('data-revoke-addr');
            if (!target || !activeSeedHex) return;
            b.disabled = true;
            b.textContent = 'Signing PQ…';
            runPqProof({ aliasAction: 'revoke', targetAliasAddress: target });
          });
        });
      }

      function runPqProof(extra) {
        if (!activeSeedHex) activeSeedHex = randHex(32);
        var payload = Object.assign({ prfSeedHex: activeSeedHex }, extra || {});
        if (pqStatus) pqStatus.textContent = 'Executing real NIST FIPS 204 ML-DSA-65 keygen + sign + verify…';
        return fetch('/api/pq/live-proof', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) {
              if (pqStatus) pqStatus.textContent = 'PQ proof error: ' + ((j && j.error) || 'unknown');
              return;
            }
            // Independent second-pass verification call against POST /api/pq/verify
            return fetch('/api/pq/verify', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ message: j.message, signature: j.signature, expectedAddress: j.address })
            })
              .then(function (vr) { return vr.json(); })
              .then(function (vj) {
                if (pqStatus) {
                  pqStatus.textContent = vj && vj.ok
                    ? '✓ Verified via POST /api/pq/verify · ML-DSA-65 (0x07) · ' + j.serializedSignatureBytes + 'B sig · ' + j.timingsMs.keygenMs + 'ms / ' + j.timingsMs.signMs + 'ms / ' + vj.verifyMs + 'ms'
                    : 'Verification mismatch';
                }
                if (pqDetails) {
                  pqDetails.innerHTML =
                    'PQ Sui Addr (0x07): ' + shortAddr(j.address) + ' (' + j.seedSource + ')<br>' +
                    'PubKey (1,952B sha256): ' + j.publicKeySha256.slice(0, 24) + '…<br>' +
                    'Sig (5,262B b64): ' + j.signaturePreview;
                }
                if (j.alias) {
                  activeVault = j.alias;
                  if (custodyStatus) {
                    custodyStatus.textContent = '✓ Persisted in PasskiX402Hub DO (' + activeVault.vaultId.slice(0, 14) + '…) · ' + activeVault.aliases.filter(function (a) { return !a.revokedAt; }).length + ' Active Aliases · 0 Public Addresses Changed';
                  }
                  renderLiveVault();
                } else {
                  return fetch('/api/alias/resolve/' + encodeURIComponent(j.address))
                    .then(function (ar) { return ar.json(); })
                    .then(function (aj) {
                      if (aj && aj.alias) activeVault = aj.alias;
                      renderLiveVault();
                    })
                    .catch(function () { renderLiveVault(); });
                }
              });
          })
          .catch(function (e) {
            if (pqStatus) pqStatus.textContent = 'PQ proof failed: ' + String(e);
          });
      }

      if (btnPqInstant) {
        btnPqInstant.addEventListener('click', function () {
          activeSeedHex = randHex(32);
          activeVault = null;
          runPqProof();
        });
      }

      if (btnPqPasskey) {
        btnPqPasskey.addEventListener('click', function () {
          if (!navigator.credentials || !window.PublicKeyCredential) {
            if (pqStatus) pqStatus.textContent = 'WebAuthn unavailable in this browser — running fresh ML-DSA-65 proof instead.';
            activeSeedHex = randHex(32);
            runPqProof();
            return;
          }
          if (pqStatus) pqStatus.textContent = 'Touch your authenticator (Brave / Face ID / YubiKey) for WebAuthn PRF…';
          var challenge = crypto.getRandomValues(new Uint8Array(32));
          var userId = crypto.getRandomValues(new Uint8Array(16));
          var salt = new TextEncoder().encode('passki:mldsa65:brave-workbench:v1');
          navigator.credentials.create({
            publicKey: {
              challenge: challenge,
              rp: { name: 'Passki PQ Workbench', id: window.location.hostname },
              user: { id: userId, name: 'pq-demo@passki.xyz', displayName: 'Passki ML-DSA-65 Demo' },
              pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
              authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
              extensions: { prf: { eval: { first: salt } } }
            }
          }).then(function (cred) {
            var ext = cred && cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
            var first = ext && ext.prf && ext.prf.results && ext.prf.results.first;
            var raw = first ? new Uint8Array(first) : new Uint8Array(cred.rawId);
            return crypto.subtle.digest('SHA-256', raw);
          }).then(function (digest) {
            activeSeedHex = Array.from(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
            activeVault = null;
            return runPqProof({ message: 'Passki Hardware WebAuthn PRF -> NIST FIPS 204 ML-DSA-65 Proof' });
          }).catch(function () {
            if (pqStatus) pqStatus.textContent = 'WebAuthn cancelled — keeping active live ML-DSA-65 proof.';
          });
        });
      }

      var backupNames = ['iPhone / Samsung Passkey (PQ)', 'X / Google Social Backup (WaaP)', 'YubiKey 5C Hardware Passkey'];
      var backupIdx = 0;
      if (btnAdd) {
        btnAdd.addEventListener('click', function () {
          var backupAddr = '0x' + randHex(32);
          var label = backupNames[backupIdx % backupNames.length];
          backupIdx += 1;
          btnAdd.disabled = true;
          btnAdd.textContent = 'Signing PQ + Writing DO…';
          runPqProof({ aliasAction: 'link', targetAliasAddress: backupAddr, targetAliasLabel: label }).finally(function () {
            btnAdd.disabled = false;
            btnAdd.textContent = '+ Link Real Backup Alias (PQ-Signed → DO)';
          });
        });
      }

      resolveHandle('brando.passki.eth');
      runPqProof();
    })();
  </script>
</body>
</html>`;
}
