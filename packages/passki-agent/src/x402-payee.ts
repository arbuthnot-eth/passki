/**
 * Preflight check for x402 v2 payee identity.
 *
 * Before an agent signs a payment it inspects `extensions.bazaar` (when present)
 * and `accepts[].extra.palias` / `payeeBinding`, resolves the claimed Passki
 * palias, and refuses a `payTo` that does not belong to that identity.
 */

import { kyaPaliasLabel } from './rfc9421.js';

const SUI_ADDR = /^0x[0-9a-f]{64}$/i;
const EVM_ADDR = /^0x[0-9a-f]{40}$/i;
const PASSKI_RESOLVE_HOSTS = new Set(['passki.xyz', 'www.passki.xyz']);

export interface X402PayeeAccept {
  scheme?: string;
  network: string;
  amount?: string;
  asset?: string;
  payTo: string;
  extra?: Record<string, unknown>;
}

export interface X402PayeeChallenge {
  x402Version?: number;
  resource?: { url?: string; description?: string };
  accepts: X402PayeeAccept[];
  extensions?: { bazaar?: unknown };
}

export interface ResolvedPayee {
  palias: string;
  sui?: string | null;
  base?: string | null;
  eth?: string | null;
}

export type PayeeResolver = (palias: string) => Promise<ResolvedPayee | null>;

export interface VerifyX402PayeeOptions {
  resolve: PayeeResolver;
  /** When set, the challenge binding must name this palias. */
  expectedPalias?: string;
  /** Which accept to check (default: first). */
  acceptIndex?: number;
}

export interface VerifyX402PayeeResult {
  ok: boolean;
  reason?: 'missing_binding' | 'palias_mismatch' | 'unknown_palias' | 'payto_mismatch' | 'bad_challenge' | 'resolve_failed' | 'stealth_unbound';
  palias?: string;
  payTo?: string;
  network?: string;
  bazaar?: boolean;
}

function claimedPalias(extra: Record<string, unknown> | undefined): string | null {
  if (!extra) return null;
  const binding = extra.payeeBinding;
  const fromBinding = binding && typeof binding === 'object' && !Array.isArray(binding)
    ? (binding as { palias?: unknown }).palias
    : undefined;
  const raw = typeof extra.palias === 'string' ? extra.palias : typeof fromBinding === 'string' ? fromBinding : null;
  if (!raw) return null;
  const label = kyaPaliasLabel(raw);
  return label ? label + '.passki.eth' : null;
}

function expectedFull(palias: string | undefined): string | null {
  if (!palias) return null;
  const label = kyaPaliasLabel(palias);
  return label ? label + '.passki.eth' : null;
}

function addressesForNetwork(resolved: ResolvedPayee, network: string): string[] {
  const n = network.trim().toLowerCase();
  const out: string[] = [];
  const push = (v: string | null | undefined) => { if (typeof v === 'string' && v) out.push(v); };
  if (n.startsWith('sui:')) push(resolved.sui);
  else if (n === 'eip155:8453' || n === 'eip155:84532' || n === 'base') {
    push(resolved.base);
    push(resolved.eth);
  } else if (n.startsWith('eip155:')) {
    push(resolved.eth);
    push(resolved.base);
  }
  return out;
}

function sameAddress(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function payToLooksValid(payTo: string, network: string): boolean {
  const n = network.trim().toLowerCase();
  if (n.startsWith('sui:')) return SUI_ADDR.test(payTo);
  if (n.startsWith('eip155:') || n === 'base') return EVM_ADDR.test(payTo);
  return SUI_ADDR.test(payTo) || EVM_ADDR.test(payTo);
}

/** Resolve a palias on passki.xyz. Host and label are allowlisted before the request. */
export function createPasskiPayeeResolver(opts: { api?: string; fetch?: typeof fetch } = {}): PayeeResolver {
  const f = opts.fetch ?? fetch;
  let origin = 'https://passki.xyz';
  if (opts.api) {
    let u: URL;
    try { u = new URL(opts.api); } catch { throw new Error('Passki API must be a valid http(s) URL'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Passki API must use http:// or https://');
    if (u.protocol === 'https:' && !PASSKI_RESOLVE_HOSTS.has(u.hostname.toLowerCase()) && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
      throw new Error('payee resolver only fetches passki.xyz (or localhost in tests)');
    }
    origin = u.origin;
  }
  return async (palias: string) => {
    const label = kyaPaliasLabel(palias);
    if (!label) return null;
    const res = await f(origin + '/api/agent/resolve/' + label, { headers: { accept: 'application/json' }, redirect: 'manual' });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null) as { ok?: boolean; ensName?: string; chains?: { sui?: string | null; base?: string | null; eth?: string | null } } | null;
    if (!j || j.ok !== true || !j.chains) return null;
    return {
      palias: typeof j.ensName === 'string' ? j.ensName : label + '.passki.eth',
      sui: j.chains.sui ?? null,
      base: j.chains.base ?? j.chains.eth ?? null,
      eth: j.chains.eth ?? null,
    };
  };
}

/**
 * Verify that the chosen `payTo` belongs to the claimed Passki palias.
 * Fail-closed: missing binding, unknown palias, or address mismatch returns ok:false.
 */
export async function verifyX402Payee(challenge: X402PayeeChallenge, opts: VerifyX402PayeeOptions): Promise<VerifyX402PayeeResult> {
  if (!challenge || !Array.isArray(challenge.accepts) || challenge.accepts.length === 0) {
    return { ok: false, reason: 'bad_challenge' };
  }
  const bazaar = !!(challenge.extensions && typeof challenge.extensions === 'object' && challenge.extensions.bazaar);
  const idx = opts.acceptIndex ?? 0;
  const accept = challenge.accepts[idx];
  if (!accept || typeof accept.payTo !== 'string' || typeof accept.network !== 'string') {
    return { ok: false, reason: 'bad_challenge', bazaar };
  }
  const palias = claimedPalias(accept.extra);
  if (!palias) return { ok: false, reason: 'missing_binding', payTo: accept.payTo, network: accept.network, bazaar };
  const expected = expectedFull(opts.expectedPalias);
  if (opts.expectedPalias && !expected) return { ok: false, reason: 'palias_mismatch', palias, bazaar };
  if (expected && expected !== palias) return { ok: false, reason: 'palias_mismatch', palias, payTo: accept.payTo, network: accept.network, bazaar };

  let resolved: ResolvedPayee | null;
  try { resolved = await opts.resolve(palias); } catch { return { ok: false, reason: 'resolve_failed', palias, bazaar }; }
  if (!resolved) return { ok: false, reason: 'unknown_palias', palias, payTo: accept.payTo, network: accept.network, bazaar };

  const payTo = accept.payTo.trim();
  if (!payToLooksValid(payTo, accept.network)) {
    return { ok: false, reason: 'payto_mismatch', palias, payTo, network: accept.network, bazaar };
  }

  const stealth = accept.extra && typeof accept.extra.stealth === 'object' && accept.extra.stealth !== null;
  if (stealth) {
    // One-time EIP-5564 payTo is not the palias wallet. Bind identity, not the ephemeral address.
    return { ok: true, palias, payTo: payTo.toLowerCase(), network: accept.network, bazaar };
  }

  const allowed = addressesForNetwork(resolved, accept.network);
  if (!allowed.some((a) => sameAddress(a, payTo))) {
    return { ok: false, reason: 'payto_mismatch', palias, payTo, network: accept.network, bazaar };
  }
  const normalized = EVM_ADDR.test(payTo) ? payTo.toLowerCase() : payTo.toLowerCase();
  return { ok: true, palias, payTo: normalized, network: accept.network, bazaar };
}
