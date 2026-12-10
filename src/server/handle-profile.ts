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
  };
}

/** Render a razor-sharp 1200×630 SVG OpenGraph / Twitter Flex Card for `/u/:handle/card.svg`. */
export function renderHandleFlexCardSvg(data: HandleProfileData): string {
  const safeLabel = escapeHtml(data.label);
  const safeUrl = escapeHtml(`passki.xyz/u/${data.label}`);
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

  const topRoster = data.roster.filter((h) => h !== data.label).slice(0, 6);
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

  const statusText = data.registered
    ? `ENSv2 MULTICHAIN VERIFIED${data.roster.length > 1 ? ` · ${data.roster.length} HANDLES` : ''}`
    : 'AVAILABLE · CLAIM FREE ($0 ETH)';
  const statusFill = data.registered ? '#34d399' : '#4ade80';
  const accentFill = data.registered ? '#4da2ff' : '#22c55e';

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
    <text x="72" y="48" fill="#94a3b8" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="18">1 handle · every chain · zero ETH gas</text>
  </g>

  <text x="76" y="264" fill="#ffffff" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="88" font-weight="800" letter-spacing="-2.5">${safeLabel}<tspan fill="#60a5fa" font-weight="600">.passki.eth</tspan></text>

  ${pillSvgs}

  ${topRoster.length > 0 ? `<text x="76" y="416" fill="#64748b" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="14" font-weight="700" letter-spacing="1.5">HANDLE ROSTER</text>${rosterSvgs}` : ''}

  <line x1="76" y1="518" x2="1124" y2="518" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>
  <text x="76" y="562" fill="#e2e8f0" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="22" font-weight="700">${safeUrl}</text>
  <text x="1124" y="562" text-anchor="end" fill="#64748b" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="18">PASSKI ◇ ENSv2 + IKA + PQ SUI</text>
</svg>`;
}

/** Render the interactive public Handle Flex Profile HTML page (`/u/:handle`). */
export function renderHandleProfileHtml(data: HandleProfileData): string {
  const safeLabel = escapeHtml(data.label);
  const safeEns = escapeHtml(data.ensName);
  const safeSuins = escapeHtml(data.suinsName);
  const safeUrl = escapeHtml(data.url);
  const safeCardUrl = `https://passki.xyz/u/${encodeURIComponent(data.label)}/card.svg`;

  const chainSummary = data.chains
    .filter((c) => c.id !== 'email')
    .map((c) => (c.id === 'eth' ? 'ETH/Base' : c.label))
    .join(' · ');
  const description = data.registered
    ? `${data.ensName} — live ENSv2 multichain handle (${chainSummary || 'SUI'})${data.roster.length > 1 ? ` · ${data.roster.length} handles on Passki` : ''}`
    : `${data.ensName} is available — claim free ($0 ETH) for ETH, Base, SOL, BTC & SUI on passki.xyz`;

  const tweetText = data.registered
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

  const mainBody = data.registered
    ? `<section class="pay-card">
        <div class="chain-tabs" role="tablist">${chainTabsHtml}</div>
        <div class="chain-panels">${chainPanelsHtml}</div>
      </section>
      ${rosterPillsHtml}`
    : `<section class="available-card">
        <div class="avail-pill"><span class="avail-dot"></span>Available Now &middot; $0 ETH Gas</div>
        <p class="avail-copy"><strong>${safeEns}</strong> isn&rsquo;t claimed yet. Lock it in with 1 Passkey or X login to resolve on <strong>ETH, Base, Arbitrum, Solana, Bitcoin &amp; Sui</strong> anywhere ENSv2 works.</p>
        <div class="hero-actions">
          <a class="btn primary big" href="/?claim=${encodeURIComponent(data.label)}">Claim ${safeEns} Free &rarr;</a>
          <a class="btn" href="/u/brando">See live example: brando.passki.eth</a>
        </div>
      </section>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${safeEns} — Passki Multichain Handle</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${safeUrl}">
  <meta property="og:type" content="profile">
  <meta property="og:url" content="${safeUrl}">
  <meta property="og:title" content="${safeEns} — 1 Handle, Every Chain">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:image" content="${safeCardUrl}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:site_name" content="passki.xyz">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeEns} — 1 Handle, Every Chain">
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
        <button type="button" class="btn flex" id="copy-profile-url" data-copy="${safeUrl}">Copy Handle Link</button>
        <a class="btn" href="${escapeHtml(xShareUrl)}" target="_blank" rel="noopener">Flex on &#120143;</a>
        ${data.registered ? `<a class="btn" href="https://app.ens.domains/${encodeURIComponent(data.ensName)}" target="_blank" rel="noopener">ENSv2 &#8599;</a>` : ''}
        ${firstChain ? `<button type="button" class="btn primary copy-btn" data-copy="${escapeHtml(firstChain.address)}">Copy ${escapeHtml(firstChain.label)}</button>` : ''}
      </div>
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
      <a href="/">passki.xyz</a> &middot; ENSv2 OffchainResolver <code>0x02cb&hellip;e0c5</code> &middot; <a href="/brave-pay">Brave Hub</a>
    </footer>
  </main>

  <script>
    (function () {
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
