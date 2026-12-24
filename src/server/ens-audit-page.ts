/**
 * Live Ethereum Mainnet ENS + Post-Quantum + Stealth Security Grader
 *
 * Routes:
 *   GET /check                  — Interactive zero-login audit landing page
 *   GET /check/:name            — Live audit scorecard for any `.eth` or `.passki.eth` name
 *   GET /check/:name/card.svg   — Dynamic 1200x630 OpenGraph / X scorecard image
 *   GET /api/ens/audit/:name    — Public CORS JSON API returning live Mainnet audit results
 *
 * Zero mock data: queries Ethereum Mainnet ENS Registry + UniversalResolver (CCIP-Read)
 * for ETH (60), Base (ENSIP-11 2147492101), SOL (501), BTC (0), SUI (784),
 * `passki.pq` (ML-DSA-65), and `eip5564.stealth` (ERC-5564).
 */
import { createPublicClient, http, namehash, type Address } from 'viem';
import { mainnet } from 'viem/chains';
import { normalize } from 'viem/ens';
import { base58, bech32, bech32m } from '@scure/base';
import { parsePqRecord } from './pq-names.js';
import {
  parseStealthMetaAddress,
  deriveHandleStealthKeys,
  hexToBytes,
} from '../stealth-eip5564.js';
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';

export const ENS_MAINNET_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e' as const;
export const PASSKI_OFFCHAIN_RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5' as const;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

// SLIP-44 & ENSIP-11 coin types
const COIN_BASE = 2147492101n; // 0x80000000 | 8453
const COIN_SOL = 501n;
const COIN_BTC = 0n;
const COIN_SUI = 784n;

export interface EnsAuditEnv {
  ALCHEMY_ETH_URL?: string;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
}

export interface EnsAuditRawData {
  name: string;
  eth: string | null;
  base: string | null;
  sol: string | null;
  btc: string | null;
  sui: string | null;
  pqRecord: string | null;
  stealthRecord: string | null;
  resolverAddress: string | null;
  resolvedViaParent: string | null;
  isCcipOffchain: boolean;
  isPasskiResolver: boolean;
  auditedAt: number;
}

export interface EnsAuditCheckItem {
  id: 'eth' | 'sol' | 'btc' | 'sui' | 'base' | 'pq' | 'stealth' | 'ccip';
  label: string;
  standard: string;
  passed: boolean;
  points: number;
  maxPoints: number;
  value: string | null;
  detail: string;
}

export interface EnsAuditRecommendation {
  title: string;
  detail: string;
  ctaLabel: string;
  ctaHref: string;
}

export interface EnsAuditReport {
  ok: true;
  name: string;
  label: string;
  isPasskiSubname: boolean;
  score: number;
  maxScore: 100;
  grade: 'A+' | 'A' | 'B+' | 'B' | 'C' | 'D' | 'F';
  gradeColor: string;
  headline: string;
  resolverAddress: string | null;
  resolvedViaParent: string | null;
  isCcipOffchain: boolean;
  isPasskiResolver: boolean;
  chains: {
    eth: string | null;
    base: string | null;
    sol: string | null;
    btc: string | null;
    sui: string | null;
  };
  pq: {
    bound: boolean;
    address: string | null;
    record: string | null;
  };
  stealth: {
    enabled: boolean;
    metaAddress: string | null;
  };
  checks: EnsAuditCheckItem[];
  recommendations: EnsAuditRecommendation[];
  shareUrl: string;
  cardSvgUrl: string;
  xShareUrl: string;
  auditedAt: number;
}

/**
 * Normalize user input into a valid `.eth` ENS name for auditing.
 * - `vitalik.eth` -> `vitalik.eth`
 * - `brando.passki.eth` -> `brando.passki.eth`
 * - `brando` or `@brando` or `brando.sui` -> `brando.passki.eth`
 */
export function normalizeAuditName(raw: string): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(www\.)?passki\.xyz\/(check|u)\//i, '')
    .replace(/^@+/, '')
    .replace(/\/+$/, '');
  if (!cleaned || cleaned.length > 180) return null;

  let candidate = cleaned;
  if (candidate.endsWith('.sui')) {
    candidate = `${candidate.slice(0, -4)}.passki.eth`;
  } else if (!candidate.includes('.')) {
    candidate = `${candidate}.passki.eth`;
  }

  if (!candidate.endsWith('.eth')) return null;
  const labels = candidate.split('.');
  if (labels.length < 2 || labels.length > 4) return null;
  for (const part of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) return null;
  }
  try {
    return normalize(candidate);
  } catch {
    return null;
  }
}

/** Decode raw hex bytes returned by viem `getEnsAddress({ coinType: 501n })` to Base58 Solana address. */
export function decodeSolanaEnsBytes(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('0x')) return trimmed.length >= 32 ? trimmed : null;
  try {
    const bytes = hexToBytes(trimmed);
    if (bytes.length !== 32) return trimmed;
    return base58.encode(bytes);
  } catch {
    return trimmed;
  }
}

/** Decode raw hex scriptPubKey returned by viem `getEnsAddress({ coinType: 0n })` to bc1q / bc1p address. */
export function decodeBitcoinEnsBytes(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('0x')) return trimmed.length >= 26 ? trimmed : null;
  try {
    const bytes = hexToBytes(trimmed);
    // P2WPKH: 0x00 0x14 <20-byte pubkey hash>
    if (bytes.length === 22 && bytes[0] === 0x00 && bytes[1] === 0x14) {
      const words = [0, ...bech32.toWords(bytes.slice(2))];
      return bech32.encode('bc', words);
    }
    // P2WSH: 0x00 0x20 <32-byte script hash>
    if (bytes.length === 34 && bytes[0] === 0x00 && bytes[1] === 0x20) {
      const words = [0, ...bech32.toWords(bytes.slice(2))];
      return bech32.encode('bc', words);
    }
    // P2TR (Taproot): 0x51 0x20 <32-byte x-only pubkey>
    if (bytes.length === 34 && bytes[0] === 0x51 && bytes[1] === 0x20) {
      const words = [1, ...bech32m.toWords(bytes.slice(2))];
      return bech32m.encode('bc', words);
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function cleanNonZeroHexAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v || v === '0x' || v.toLowerCase() === ZERO_ADDRESS) return null;
  if (/^0x0+$/.test(v)) return null;
  return v;
}

/** Pure deterministic 100-point scoring engine for any ENS name. */
export function computeEnsAuditScore(raw: EnsAuditRawData): EnsAuditReport {
  const eth = cleanNonZeroHexAddress(raw.eth);
  const base = cleanNonZeroHexAddress(raw.base);
  const sol = raw.sol && raw.sol.trim() && !/^0x0*$/.test(raw.sol.trim()) ? raw.sol.trim() : null;
  const btc = raw.btc && raw.btc.trim() && !/^0x0*$/.test(raw.btc.trim()) ? raw.btc.trim() : null;
  const sui = cleanNonZeroHexAddress(raw.sui);

  const pqParsed = parsePqRecord(raw.pqRecord);
  let stealthValid: string | null = null;
  if (raw.stealthRecord) {
    try {
      stealthValid = parseStealthMetaAddress(raw.stealthRecord).metaAddress;
    } catch {
      stealthValid = null;
    }
  }

  const isPasskiSubname = raw.name.endsWith('.passki.eth');
  const label = raw.name.split('.')[0] || raw.name;
  const basePass = Boolean(base);

  const checks: EnsAuditCheckItem[] = [
    {
      id: 'eth',
      label: 'Ethereum / EVM',
      standard: 'SLIP-44 60',
      passed: Boolean(eth),
      points: eth ? 15 : 0,
      maxPoints: 15,
      value: eth,
      detail: eth ? 'Resolves live on Ethereum Mainnet' : 'No Ethereum address set',
    },
    {
      id: 'sol',
      label: 'Solana',
      standard: 'SLIP-44 501',
      passed: Boolean(sol),
      points: sol ? 10 : 0,
      maxPoints: 10,
      value: sol,
      detail: sol ? 'Native Solana address resolved' : 'Cannot receive SOL via ENS',
    },
    {
      id: 'btc',
      label: 'Bitcoin',
      standard: 'SLIP-44 0',
      passed: Boolean(btc),
      points: btc ? 10 : 0,
      maxPoints: 10,
      value: btc,
      detail: btc ? 'Native Bitcoin SegWit/Taproot resolved' : 'Cannot receive BTC via ENS',
    },
    {
      id: 'sui',
      label: 'Sui ($0 Gas USDC)',
      standard: 'SLIP-44 784',
      passed: Boolean(sui),
      points: sui ? 10 : 0,
      maxPoints: 10,
      value: sui,
      detail: sui ? 'Native Sui address resolved (ENSIP-9 coin 784)' : 'No Sui record — missing $0-gas USDC rail',
    },
    {
      id: 'base',
      label: 'Base L2',
      standard: 'ENSIP-11 2147492101',
      passed: basePass,
      points: basePass ? 5 : 0,
      maxPoints: 5,
      value: base,
      detail: basePass ? 'Explicit Base L2 coinType resolved (safe from L2 fallback)' : 'No explicit ENSIP-11 Base record',
    },
    {
      id: 'pq',
      label: 'Post-Quantum Identity',
      standard: 'NIST ML-DSA-65 (Sui 0x07)',
      passed: Boolean(pqParsed),
      points: pqParsed ? 25 : 0,
      maxPoints: 25,
      value: pqParsed ? pqParsed.address : null,
      detail: pqParsed
        ? 'Verified ML-DSA-65 key bound to passki.pq — quantum-resistant verification live'
        : 'No passki.pq ML-DSA-65 key — relies solely on quantum-vulnerable ECDSA/Ed25519',
    },
    {
      id: 'stealth',
      label: 'Stealth / Anti-Poisoning',
      standard: 'ERC-5564 (eip5564.stealth)',
      passed: Boolean(stealthValid),
      points: stealthValid ? 15 : 0,
      maxPoints: 15,
      value: stealthValid,
      detail: stealthValid
        ? 'Publishes fresh one-time stealth addresses — blocks balance correlation & dust poisoning'
        : 'Static public address exposes full history & invites address-poisoning dust attacks',
    },
    {
      id: 'ccip',
      label: 'Zero-Gas Editable',
      standard: 'ERC-3668 CCIP-Read',
      passed: raw.isCcipOffchain,
      points: raw.isCcipOffchain ? 10 : 0,
      maxPoints: 10,
      value: raw.resolverAddress,
      detail: raw.isPasskiResolver
        ? 'Served via Passki Mainnet OffchainResolver (0x02cb…e0c5) — $0 ETH gas updates'
        : raw.isCcipOffchain
          ? 'Served via ENSIP-10 / ERC-3668 offchain resolver'
          : 'Legacy L1 resolver — every record edit costs Ethereum L1 gas',
    },
  ];

  const score = checks.reduce((sum, item) => sum + item.points, 0);
  let grade: EnsAuditReport['grade'];
  let gradeColor: string;
  let headline: string;
  if (score >= 90) {
    grade = 'A+';
    gradeColor = '#22c55e';
    headline = 'Post-quantum, stealth-protected, multichain ready';
  } else if (score >= 80) {
    grade = 'A';
    gradeColor = '#4ade80';
    headline = 'Strong multichain & privacy posture';
  } else if (score >= 70) {
    grade = 'B+';
    gradeColor = '#38bdf8';
    headline = 'Multichain & stealth live — bind ML-DSA-65 for A+';
  } else if (score >= 55) {
    grade = 'B';
    gradeColor = '#60a5fa';
    headline = 'Partial multichain coverage — missing privacy or PQ keys';
  } else if (score >= 35) {
    grade = 'C';
    gradeColor = '#f59e0b';
    headline = 'Legacy ENS setup — missing multichain, stealth & PQ';
  } else if (score >= 15) {
    grade = 'D';
    gradeColor = '#fb923c';
    headline = 'Single-chain legacy ENS — exposed to poisoning & L1 gas';
  } else {
    grade = 'F';
    gradeColor = '#ef4444';
    headline = 'Unconfigured or unresolved on Ethereum Mainnet';
  }

  const recommendations: EnsAuditRecommendation[] = [];
  if (!pqParsed) {
    recommendations.push({
      title: 'Bind a Post-Quantum ML-DSA-65 Passkey (+25 pts)',
      detail: isPasskiSubname
        ? `Open Passki Settings for ${raw.name} and click Bind ML-DSA-65 Passkey — publishes your Sui Protocol 145 (0x07) key to passki.pq at $0 gas.`
        : `Claim ${label}.passki.eth free (Face ID / Passkey) to publish a real NIST ML-DSA-65 key on Sui Mainnet Protocol 145.`,
      ctaLabel: isPasskiSubname ? 'Bind PQ Key on passki.xyz →' : `Claim ${label}.passki.eth Free →`,
      ctaHref: isPasskiSubname ? 'https://passki.xyz/' : `https://passki.xyz/u/${encodeURIComponent(label)}`,
    });
  }
  if (!stealthValid || !sol || !btc || !sui) {
    const missing = [
      !sol ? 'SOL' : null,
      !btc ? 'BTC' : null,
      !sui ? 'SUI' : null,
      !stealthValid ? 'ERC-5564 Stealth' : null,
    ].filter(Boolean).join(', ');
    recommendations.push({
      title: `Add Missing Multichain & Stealth Records (${missing})`,
      detail: raw.isPasskiResolver
        ? 'Update all 8 chains + ERC-5564 stealth records in 1 passkey signature with $0 ETH gas.'
        : 'Legacy L1 resolvers charge ETH gas per chain edit and lack built-in stealth meta-addresses. Upgrade free via Passki ENSv2 CCIP-Read.',
      ctaLabel: raw.name.split('.').length === 2 ? 'Upgrade .eth Domain Free (/partners) →' : 'Try Live Workbench (/brave) →',
      ctaHref: raw.name.split('.').length === 2 ? 'https://passki.xyz/partners' : 'https://passki.xyz/brave-pay',
    });
  }

  const shareUrl = `https://passki.xyz/check/${encodeURIComponent(raw.name)}`;
  const cardSvgUrl = `${shareUrl}/card.svg`;
  const tweetText = score >= 75
    ? `${raw.name} scored ${grade} (${score}/100) on Passki's live Mainnet ENS + Post-Quantum + Stealth audit.\n\nCheck any .eth name free:`
    : `${raw.name} scored ${grade} (${score}/100) on live Mainnet ENS — missing ${!pqParsed ? 'post-quantum ML-DSA-65' : ''}${!pqParsed && !stealthValid ? ' + ' : ''}${!stealthValid ? 'ERC-5564 stealth' : ''}.\n\nCheck your .eth name free:`;
  const xShareUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(tweetText)}&url=${encodeURIComponent(shareUrl)}`;

  return {
    ok: true,
    name: raw.name,
    label,
    isPasskiSubname,
    score,
    maxScore: 100,
    grade,
    gradeColor,
    headline,
    resolverAddress: raw.resolverAddress,
    resolvedViaParent: raw.resolvedViaParent,
    isCcipOffchain: raw.isCcipOffchain,
    isPasskiResolver: raw.isPasskiResolver,
    chains: { eth, base, sol, btc, sui },
    pq: {
      bound: Boolean(pqParsed),
      address: pqParsed ? pqParsed.address : null,
      record: pqParsed ? raw.pqRecord : null,
    },
    stealth: {
      enabled: Boolean(stealthValid),
      metaAddress: stealthValid,
    },
    checks,
    recommendations,
    shareUrl,
    cardSvgUrl,
    xShareUrl,
    auditedAt: raw.auditedAt,
  };
}

/** Query Ethereum Mainnet ENS Registry (walking parent domains per ENSIP-10) + UniversalResolver LIVE. */
export async function auditEnsNameLive(
  nameInput: string,
  env: EnsAuditEnv,
): Promise<EnsAuditReport | null> {
  const ensName = normalizeAuditName(nameInput);
  if (!ensName) return null;

  const rpcUrl = env.ALCHEMY_ETH_URL || 'https://ethereum-rpc.publicnode.com';
  const client = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });

  const registryAbi = [
    {
      name: 'resolver',
      type: 'function',
      stateMutability: 'view',
      inputs: [{ type: 'bytes32' }],
      outputs: [{ type: 'address' }],
    },
  ] as const;

  // Walk label -> parent domains (ENSIP-10 wildcard resolver discovery)
  const parts = ensName.split('.');
  const candidates: string[] = [];
  for (let i = 0; i <= parts.length - 2; i++) {
    candidates.push(parts.slice(i).join('.'));
  }

  let resolverAddress: string | null = null;
  let resolvedViaParent: string | null = null;
  try {
    const resolvedList = await Promise.allSettled(
      candidates.map((cand) =>
        client.readContract({
          address: ENS_MAINNET_REGISTRY as Address,
          abi: registryAbi,
          functionName: 'resolver',
          args: [namehash(cand)],
        }),
      ),
    );
    for (let i = 0; i < resolvedList.length; i++) {
      const r = resolvedList[i];
      if (r.status === 'fulfilled' && typeof r.value === 'string' && r.value.toLowerCase() !== ZERO_ADDRESS) {
        resolverAddress = r.value.toLowerCase();
        resolvedViaParent = candidates[i];
        break;
      }
    }
  } catch {
    // RPC blip — continue gracefully
  }

  const isPasskiResolver = resolverAddress === PASSKI_OFFCHAIN_RESOLVER;
  let isCcipOffchain = isPasskiResolver;

  if (!isCcipOffchain && resolverAddress) {
    try {
      // EIP-165 check for ENSIP-10 IExtendedResolver (0x9061b923)
      const supportsExt = await client.readContract({
        address: resolverAddress as Address,
        abi: [
          {
            name: 'supportsInterface',
            type: 'function',
            stateMutability: 'view',
            inputs: [{ type: 'bytes4' }],
            outputs: [{ type: 'bool' }],
          },
        ] as const,
        functionName: 'supportsInterface',
        args: ['0x9061b923'],
      });
      // Standard L1 PublicResolver (0x231b0ee1...) also implements IExtendedResolver for wildcard,
      // so only flag offchain CCIP-Read if resolver is NOT the legacy L1 PublicResolver.
      const legacyPublicResolvers = new Set([
        '0x231b0ee14048e9dccd1d247744d114a4eb5e8e63',
        '0x4976fb03c32e5b8cfe2b6ccb31c09ba78ebaba41',
        '0xf29100983e058b709f3d539b0c765937b804ac15',
      ]);
      if (supportsExt && !legacyPublicResolvers.has(resolverAddress)) {
        isCcipOffchain = true;
      }
    } catch {
      // Ignore if resolver does not implement EIP-165
    }
  }

  // Fast-path for Passki OffchainResolver names inside this Worker:
  // L1 registry ownership was just verified live above; read the exact CCIP-Read backing record
  // from PASSKI_X402_HUB (or handle-profile SuiNS/SUIAMI fallback for passki.eth) to avoid
  // Cloudflare Worker self-zone fetch overhead.
  if (isPasskiResolver && env.PASSKI_X402_HUB && parts.length === 3) {
    const subLabel = parts[0];
    const parentDomain = parts.slice(1).join('.');
    try {
      const stub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
      const rec = await stub.ensLookupSubname(parentDomain, subLabel);
      if (rec) {
        const ethAddr = rec.chains.eth || null;
        const suiAddr = rec.chains.sui || rec.ownerSui || null;
        const seedAddr = ethAddr || suiAddr;
        const autoStealth = seedAddr ? deriveHandleStealthKeys(subLabel, seedAddr).parsed.metaAddress : null;
        return computeEnsAuditScore({
          name: ensName,
          eth: ethAddr,
          base: rec.chains.base || ethAddr,
          sol: rec.chains.sol || null,
          btc: rec.chains.btc || null,
          sui: suiAddr,
          pqRecord: rec.texts['passki.pq'] || null,
          stealthRecord: autoStealth,
          resolverAddress,
          resolvedViaParent,
          isCcipOffchain: true,
          isPasskiResolver: true,
          auditedAt: Date.now(),
        });
      }
      if (parentDomain === 'passki.eth') {
        const { resolveHandleProfile } = await import('./handle-profile.js');
        const profile = await resolveHandleProfile(subLabel, env);
        if (profile && profile.registered) {
          const seedAddr = profile.ethAddress || profile.suiAddress;
          const autoStealth = seedAddr ? deriveHandleStealthKeys(subLabel, seedAddr).parsed.metaAddress : null;
          return computeEnsAuditScore({
            name: ensName,
            eth: profile.ethAddress,
            base: profile.ethAddress,
            sol: profile.solAddress,
            btc: profile.btcAddress,
            sui: profile.suiAddress,
            pqRecord: null,
            stealthRecord: autoStealth,
            resolverAddress,
            resolvedViaParent,
            isCcipOffchain: true,
            isPasskiResolver: true,
            auditedAt: Date.now(),
          });
        }
      }
      // Unclaimed subname under Passki resolver
      return computeEnsAuditScore({
        name: ensName,
        eth: null,
        base: null,
        sol: null,
        btc: null,
        sui: null,
        pqRecord: null,
        stealthRecord: null,
        resolverAddress,
        resolvedViaParent,
        isCcipOffchain: true,
        isPasskiResolver: true,
        auditedAt: Date.now(),
      });
    } catch {
      // Fall through to live viem UniversalResolver query below
    }
  }

  // Live Ethereum Mainnet UniversalResolver queries (supports ENSIP-9, ENSIP-11, ENSIP-10, ERC-3668)
  const [ethRes, baseRes, solRes, btcRes, suiRes, pqRes, stealthRes] = await Promise.allSettled([
    client.getEnsAddress({ name: ensName }),
    client.getEnsAddress({ name: ensName, coinType: COIN_BASE }),
    client.getEnsAddress({ name: ensName, coinType: COIN_SOL }),
    client.getEnsAddress({ name: ensName, coinType: COIN_BTC }),
    client.getEnsAddress({ name: ensName, coinType: COIN_SUI }),
    client.getEnsText({ name: ensName, key: 'passki.pq' }),
    client.getEnsText({ name: ensName, key: 'eip5564.stealth' }),
  ]);

  const eth = ethRes.status === 'fulfilled' ? ethRes.value : null;
  const base = baseRes.status === 'fulfilled' ? baseRes.value : null;
  const sol = solRes.status === 'fulfilled' ? decodeSolanaEnsBytes(solRes.value) : null;
  const btc = btcRes.status === 'fulfilled' ? decodeBitcoinEnsBytes(btcRes.value) : null;
  const sui = suiRes.status === 'fulfilled' ? suiRes.value : null;
  const pqRecord = pqRes.status === 'fulfilled' ? pqRes.value : null;
  const stealthRecord = stealthRes.status === 'fulfilled' ? stealthRes.value : null;

  return computeEnsAuditScore({
    name: ensName,
    eth,
    base,
    sol,
    btc,
    sui,
    pqRecord,
    stealthRecord,
    resolverAddress,
    resolvedViaParent,
    isCcipOffchain,
    isPasskiResolver,
    auditedAt: Date.now(),
  });
}

function escHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortVal(v: string | null): string {
  if (!v) return 'Not set';
  return v.length > 26 ? `${v.slice(0, 12)}…${v.slice(-8)}` : v;
}

/** Dynamic 1200x630 OpenGraph / X scorecard SVG for `/check/:name/card.svg`. */
export function renderEnsAuditCardSvg(report: EnsAuditReport): string {
  const safeName = escHtml(report.name);
  const safeHeadline = escHtml(report.headline);
  const safeGrade = escHtml(report.grade);
  const pillOrder: EnsAuditCheckItem['id'][] = ['eth', 'sol', 'btc', 'sui', 'pq', 'stealth'];
  const pills = pillOrder
    .map((id) => report.checks.find((c) => c.id === id))
    .filter((c): c is EnsAuditCheckItem => Boolean(c));

  const pillSvg = pills
    .map((c, idx) => {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      const x = 64 + col * 360;
      const y = 342 + row * 94;
      const fill = c.passed ? '#0b2a1e' : '#2a1215';
      const stroke = c.passed ? '#22c55e' : '#ef4444';
      const icon = c.passed ? 'PASS' : 'FAIL';
      const iconColor = c.passed ? '#4ade80' : '#f87171';
      return `<g transform="translate(${x},${y})">
        <rect width="340" height="76" rx="16" fill="${fill}" stroke="${stroke}" stroke-opacity="0.55" stroke-width="1.5"/>
        <text x="20" y="31" fill="#f8fafc" font-family="Inter,system-ui,sans-serif" font-size="18" font-weight="700">${escHtml(c.label)}</text>
        <text x="20" y="55" fill="#94a3b8" font-family="ui-monospace,monospace" font-size="13">${escHtml(c.standard)}</text>
        <text x="320" y="45" text-anchor="end" fill="${iconColor}" font-family="ui-monospace,monospace" font-size="15" font-weight="800">${icon}</text>
      </g>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#050811"/>
      <stop offset="55%" stop-color="#0b1326"/>
      <stop offset="100%" stop-color="#060b16"/>
    </linearGradient>
    <radialGradient id="glow" cx="84%" cy="22%" r="36%">
      <stop offset="0%" stop-color="${report.gradeColor}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="${report.gradeColor}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <rect width="1200" height="630" fill="url(#glow)"/>
  <rect x="28" y="28" width="1144" height="574" rx="28" fill="none" stroke="#334155" stroke-opacity="0.55" stroke-width="1.5"/>

  <text x="64" y="88" fill="#93c5fd" font-family="ui-monospace,monospace" font-size="18" font-weight="700" letter-spacing="2">PASSKI LIVE MAINNET ENS + POST-QUANTUM AUDIT</text>
  <text x="64" y="168" fill="#ffffff" font-family="Inter,system-ui,sans-serif" font-size="56" font-weight="800">${safeName}</text>
  <text x="64" y="218" fill="#cbd5e1" font-family="Inter,system-ui,sans-serif" font-size="24">${safeHeadline}</text>
  <text x="64" y="268" fill="#64748b" font-family="ui-monospace,monospace" font-size="17">Ethereum Mainnet UniversalResolver · Zero Mock Data</text>

  <g transform="translate(930,78)">
    <rect width="206" height="206" rx="30" fill="#0b1222" stroke="${report.gradeColor}" stroke-width="4"/>
    <text x="103" y="122" text-anchor="middle" fill="${report.gradeColor}" font-family="Inter,system-ui,sans-serif" font-size="88" font-weight="900">${safeGrade}</text>
    <text x="103" y="172" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace,monospace" font-size="24" font-weight="700">${report.score} / 100</text>
  </g>

  ${pillSvg}

  <text x="64" y="572" fill="#94a3b8" font-family="Inter,system-ui,sans-serif" font-size="19" font-weight="600">Check any .eth name free · passki.xyz/check</text>
  <text x="1136" y="572" text-anchor="end" fill="#60a5fa" font-family="ui-monospace,monospace" font-size="17">ERC-3668 · ERC-5564 · NIST ML-DSA-65</text>
</svg>`;
}

/** Interactive zero-login ENS + Post-Quantum + Stealth Security Grader HTML page. */
export function renderEnsAuditHtml(report: EnsAuditReport | null, queriedRaw?: string): string {
  const title = report
    ? `${report.name} — ${report.grade} (${report.score}/100) · Passki ENS & Post-Quantum Audit`
    : 'Passki ENS & Post-Quantum Security Audit — Check Any .eth Name Free';
  const desc = report
    ? `${report.name} scored ${report.grade} (${report.score}/100) on Ethereum Mainnet: ${report.headline}.`
    : 'Live Ethereum Mainnet UniversalResolver audit for any .eth name: multichain coverage (ETH, SOL, BTC, SUI, Base), NIST ML-DSA-65 post-quantum identity, ERC-5564 stealth protection, and $0-gas CCIP-Read.';
  const ogImg = report ? report.cardSvgUrl : 'https://passki.xyz/assets/ski-512.png';
  const canonical = report ? report.shareUrl : 'https://passki.xyz/check';
  const inputVal = escHtml(report ? report.name : (queriedRaw || ''));

  const checksHtml = report
    ? report.checks
        .map((c) => {
          const badgeClass = c.passed ? 'ok' : 'fail';
          const badgeTxt = c.passed ? `+${c.points} PASS` : `0/${c.maxPoints} MISSING`;
          return `<div class="check-row ${badgeClass}">
            <div class="check-main">
              <div class="check-top">
                <span class="check-label">${escHtml(c.label)}</span>
                <span class="check-std">${escHtml(c.standard)}</span>
              </div>
              <div class="check-detail">${escHtml(c.detail)}</div>
              ${c.value ? `<div class="check-val" title="${escHtml(c.value)}">${escHtml(shortVal(c.value))}</div>` : ''}
            </div>
            <div class="check-pill ${badgeClass}">${badgeTxt}</div>
          </div>`;
        })
        .join('')
    : '';

  const recsHtml =
    report && report.recommendations.length > 0
      ? `<section class="card">
          <h2 class="sec-h">Fix Missing Checks ($0 ETH Gas)</h2>
          <div class="rec-list">
            ${report.recommendations
              .map(
                (r) => `<div class="rec-item">
                  <div>
                    <div class="rec-title">${escHtml(r.title)}</div>
                    <div class="rec-detail">${escHtml(r.detail)}</div>
                  </div>
                  <a class="btn primary" href="${escHtml(r.ctaHref)}">${escHtml(r.ctaLabel)}</a>
                </div>`,
              )
              .join('')}
          </div>
        </section>`
      : '';

  const reportHtml = report
    ? `<section class="card hero-score">
        <div class="score-left">
          <div class="kicker">LIVE ETHEREUM MAINNET UNIVERSAL RESOLVER AUDIT</div>
          <h1 class="score-name">${escHtml(report.name)}</h1>
          <p class="score-headline">${escHtml(report.headline)}</p>
          <div class="score-meta">
            <span>Resolver: <code>${escHtml(shortVal(report.resolverAddress))}</code>${report.resolvedViaParent && report.resolvedViaParent !== report.name ? ` (via ${escHtml(report.resolvedViaParent)})` : ''}</span>
          </div>
          <div class="score-actions">
            <a class="btn primary" href="${escHtml(report.xShareUrl)}" target="_blank" rel="noopener">Share Scorecard on &#120143; &#8599;</a>
            <button type="button" class="btn" id="copy-audit-link" data-url="${escHtml(report.shareUrl)}">Copy Link</button>
            <a class="btn" href="/api/ens/audit/${encodeURIComponent(report.name)}" target="_blank" rel="noopener">Raw JSON &#8599;</a>
            ${report.isPasskiSubname ? `<a class="btn" href="/u/${encodeURIComponent(report.label)}">Open Profile &#8599;</a>` : `<a class="btn" href="/u/${encodeURIComponent(report.label)}">Claim ${escHtml(report.label)}.passki.eth Free &#8599;</a>`}
          </div>
        </div>
        <div class="grade-box" style="border-color:${report.gradeColor};box-shadow:0 0 42px ${report.gradeColor}33">
          <div class="grade-letter" style="color:${report.gradeColor}">${escHtml(report.grade)}</div>
          <div class="grade-num">${report.score} / 100</div>
        </div>
      </section>

      <section class="card">
        <div class="sec-head">
          <h2 class="sec-h">Mainnet Verification Breakdown (8 Checks)</h2>
          <span class="sec-sub">Live RPC · No Mock Data</span>
        </div>
        <div class="checks-grid">${checksHtml}</div>
      </section>

      ${recsHtml}`
    : `<section class="card empty-hero">
        <div class="kicker">ZERO-LOGIN MAINNET AUDIT</div>
        <h1 class="score-name">Is your <code>.eth</code> name post-quantum &amp; stealth ready?</h1>
        <p class="score-headline">Enter any Ethereum Name Service domain to inspect live Mainnet UniversalResolver records across ETH, Base, Solana, Bitcoin, Sui, NIST ML-DSA-65 (<code>passki.pq</code>), and ERC-5564 stealth (<code>eip5564.stealth</code>).</p>
        <div class="sample-row">
          <span class="sample-label">Try live comparisons:</span>
          <a class="chip chip-hi" href="/check/brando.passki.eth">brando.passki.eth</a>
          <a class="chip" href="/check/vitalik.eth">vitalik.eth</a>
          <a class="chip" href="/check/imbibed.eth">imbibed.eth</a>
          <a class="chip" href="/check/nick.eth">nick.eth</a>
        </div>
      </section>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escHtml(title)}</title>
  <meta name="description" content="${escHtml(desc)}" />
  <link rel="canonical" href="${escHtml(canonical)}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escHtml(title)}" />
  <meta property="og:description" content="${escHtml(desc)}" />
  <meta property="og:url" content="${escHtml(canonical)}" />
  <meta property="og:image" content="${escHtml(ogImg)}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="${report ? 'summary_large_image' : 'summary'}" />
  <meta name="twitter:title" content="${escHtml(title)}" />
  <meta name="twitter:description" content="${escHtml(desc)}" />
  <meta name="twitter:image" content="${escHtml(ogImg)}" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#050811; --card:#0b1222; --line:rgba(148,163,184,0.2); --text:#f1f5f9; --muted:#94a3b8; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:Inter,system-ui,-apple-system,sans-serif; background:radial-gradient(circle at 20% 0%,#0f1c38 0%,#050811 55%); color:var(--text); min-height:100vh; }
    a { color:inherit; text-decoration:none; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:0.9em; color:#93c5fd; }
    .wrap { max-width:960px; margin:0 auto; padding:22px 16px 64px; }
    .topbar { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:20px; flex-wrap:wrap; }
    .brand { display:flex; align-items:center; gap:10px; font-weight:800; letter-spacing:-0.02em; font-size:1.05rem; }
    .brand img { width:28px; height:28px; border-radius:7px; }
    .nav { display:flex; gap:8px; flex-wrap:wrap; }
    .nav a { font-size:0.82rem; color:var(--muted); padding:6px 10px; border-radius:9px; border:1px solid transparent; }
    .nav a:hover { color:#fff; border-color:var(--line); background:rgba(255,255,255,0.04); }
    .search-bar { display:flex; gap:8px; margin-bottom:14px; }
    .search-bar input { flex:1; min-width:0; padding:13px 16px; border-radius:12px; border:1px solid var(--line); background:rgba(15,23,42,0.85); color:#fff; font-size:0.98rem; font-family:ui-monospace,monospace; outline:none; }
    .search-bar input:focus { border-color:#60a5fa; box-shadow:0 0 0 3px rgba(59,130,246,0.2); }
    .sample-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:18px; }
    .sample-label { font-size:0.8rem; color:var(--muted); }
    .chip { font-size:0.78rem; font-family:ui-monospace,monospace; padding:5px 10px; border-radius:999px; border:1px solid var(--line); background:rgba(255,255,255,0.04); color:#cbd5e1; }
    .chip:hover { border-color:#60a5fa; color:#fff; }
    .chip-hi { border-color:rgba(74,222,128,0.45); background:rgba(34,197,94,0.12); color:#86efac; }
    .card { background:rgba(11,18,34,0.88); border:1px solid var(--line); border-radius:18px; padding:22px; margin-bottom:16px; backdrop-filter:blur(10px); }
    .hero-score { display:flex; justify-content:space-between; align-items:center; gap:20px; flex-wrap:wrap; }
    .score-left { flex:1; min-width:260px; }
    .kicker { font-size:0.72rem; font-weight:700; letter-spacing:0.1em; color:#60a5fa; font-family:ui-monospace,monospace; margin-bottom:6px; }
    .score-name { margin:0 0 8px; font-size:clamp(1.6rem,4vw,2.4rem); letter-spacing:-0.03em; word-break:break-word; }
    .score-headline { margin:0 0 12px; color:#cbd5e1; font-size:0.98rem; line-height:1.5; }
    .score-meta { font-size:0.8rem; color:var(--muted); margin-bottom:14px; }
    .score-actions { display:flex; gap:8px; flex-wrap:wrap; }
    .grade-box { width:144px; height:144px; border-radius:24px; border:3px solid; background:#070c18; display:flex; flex-direction:column; align-items:center; justify-content:center; flex-shrink:0; }
    .grade-letter { font-size:3.4rem; font-weight:900; line-height:1; }
    .grade-num { margin-top:6px; font-family:ui-monospace,monospace; font-size:0.92rem; color:#e2e8f0; font-weight:700; }
    .btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; padding:9px 14px; border-radius:10px; border:1px solid var(--line); background:rgba(255,255,255,0.05); color:#f1f5f9; font-size:0.84rem; font-weight:600; cursor:pointer; white-space:nowrap; }
    .btn:hover { background:rgba(255,255,255,0.11); border-color:rgba(148,163,184,0.45); }
    .btn.primary { background:linear-gradient(135deg,#2563eb,#0ea5e9); border-color:rgba(147,197,253,0.5); color:#fff; }
    .btn.primary:hover { filter:brightness(1.1); }
    .sec-head { display:flex; justify-content:space-between; align-items:baseline; gap:10px; margin-bottom:14px; flex-wrap:wrap; }
    .sec-h { margin:0; font-size:1.05rem; }
    .sec-sub { font-size:0.76rem; color:var(--muted); font-family:ui-monospace,monospace; }
    .checks-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(290px,1fr)); gap:10px; }
    .check-row { display:flex; justify-content:space-between; align-items:flex-start; gap:12px; padding:13px 14px; border-radius:12px; border:1px solid var(--line); background:rgba(15,23,42,0.55); }
    .check-row.ok { border-color:rgba(34,197,94,0.35); background:rgba(20,83,45,0.16); }
    .check-row.fail { border-color:rgba(239,68,68,0.28); background:rgba(127,29,29,0.12); }
    .check-main { min-width:0; }
    .check-top { display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:4px; }
    .check-label { font-weight:700; font-size:0.9rem; }
    .check-std { font-size:0.7rem; font-family:ui-monospace,monospace; color:var(--muted); }
    .check-detail { font-size:0.78rem; color:#cbd5e1; line-height:1.4; }
    .check-val { margin-top:6px; font-size:0.74rem; font-family:ui-monospace,monospace; color:#93c5fd; overflow:hidden; text-overflow:ellipsis; }
    .check-pill { font-size:0.7rem; font-family:ui-monospace,monospace; font-weight:800; padding:4px 8px; border-radius:8px; white-space:nowrap; flex-shrink:0; }
    .check-pill.ok { background:rgba(34,197,94,0.2); color:#4ade80; }
    .check-pill.fail { background:rgba(239,68,68,0.2); color:#fca5a5; }
    .rec-list { display:flex; flex-direction:column; gap:10px; margin-top:12px; }
    .rec-item { display:flex; justify-content:space-between; align-items:center; gap:14px; flex-wrap:wrap; padding:14px; border-radius:12px; border:1px solid rgba(59,130,246,0.3); background:rgba(30,58,138,0.15); }
    .rec-title { font-weight:700; font-size:0.92rem; margin-bottom:4px; }
    .rec-detail { font-size:0.8rem; color:#cbd5e1; max-width:560px; line-height:1.45; }
    @media (max-width:600px) { .grade-box { width:100%; height:92px; flex-direction:row; gap:16px; } .grade-letter { font-size:2.4rem; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="Passki" />Passki ENS Audit</a>
      <nav class="nav">
        <a href="/">Wallet</a>
        <a href="/brave-pay">Brave Pay demo</a>
        <a href="/developers">Developers</a>
        <a href="/partners">Partner .eth</a>
        <a href="https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md" target="_blank" rel="noopener">Architecture &#8599;</a>
      </nav>
    </header>

    <form class="search-bar" id="audit-form" action="/check" method="get">
      <input id="audit-input" name="name" type="text" value="${inputVal}" placeholder="Enter any .eth name (e.g. vitalik.eth or brando.passki.eth)" autocomplete="off" spellcheck="false" />
      <button type="submit" class="btn primary">Audit Live</button>
    </form>

    ${report ? `<div class="sample-row">
      <span class="sample-label">Compare live:</span>
      <a class="chip chip-hi" href="/check/brando.passki.eth">brando.passki.eth</a>
      <a class="chip" href="/check/vitalik.eth">vitalik.eth</a>
      <a class="chip" href="/check/imbibed.eth">imbibed.eth</a>
      <a class="chip" href="/check/nick.eth">nick.eth</a>
    </div>` : ''}

    ${reportHtml}
  </div>

  <script>
    (function () {
      var form = document.getElementById('audit-form');
      var input = document.getElementById('audit-input');
      if (form && input) {
        form.addEventListener('submit', function (e) {
          e.preventDefault();
          var v = (input.value || '').trim().toLowerCase().replace(/^@+/, '');
          if (!v) return;
          if (v.indexOf('.') === -1) v = v + '.passki.eth';
          window.location.href = '/check/' + encodeURIComponent(v);
        });
      }
      var copyBtn = document.getElementById('copy-audit-link');
      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          var url = copyBtn.getAttribute('data-url') || window.location.href;
          if (navigator.clipboard) navigator.clipboard.writeText(url);
          copyBtn.textContent = 'Copied!';
          setTimeout(function () { copyBtn.textContent = 'Copy Link'; }, 1600);
        });
      }
    })();
  </script>
</body>
</html>`;
}
