/**
 * Stealth SuiPay (Sui Agent Payments): pay a merchant from an app-scoped post-quantum ML-DSA-65 address instead of
 * the agent's main palias address.
 *
 *   - The stealth signer is this agent's existing per-app identity (PasskiAgent.forApp(scope): HKDF-SHA256 of the
 *     agent seed with scope = the merchant host, e.g. suipay-gateway.sui.io). No new crypto and no key file: it is
 *     re-derived from the agent's seed whenever needed, and it is unnamed.
 *   - The spend-account owner delegates a SuiPay grant to the stealth address; the stealth key signs the delegate
 *     settlement. With Passki-sponsored gas (--sponsor-gas) the stealth address never needs SUI, so no gas-funding
 *     transfer from the main wallet links the two on chain.
 *   - Receipts: stealth receipts carry palias '' and agentAddress = the stealth address, signed by the stealth key.
 *     The main palias is only attached when the caller explicitly opts in (revealPalias); such a receipt is marked
 *     localOnly because it links the stealth address to the palias.
 */
import { normalizeAppScope } from './stealth.js';
import type { PasskiAgent } from './index.js';

/** Scope marker of one-time fresh stealth identities: "<scope>:fresh:<16 hex>". Keep it to re-derive the key. */
export const FRESH_SCOPE_MARKER = ':fresh:';

export interface StealthSuiPayOption {
  /** true = scope defaults to the target URL's host; a string = explicit scope (domain, URL or short id). */
  stealth?: boolean | string;
  /** Explicit scope; implies stealth. */
  stealthScope?: string;
  /** One-time identity: adds a random suffix to the scope (returned as stealth.scope so it can be re-derived). */
  fresh?: boolean;
  /** A scope returned earlier by a fresh identity (re-derives that one-time identity). */
  freshScope?: string;
}

export interface StealthSuiIdentity {
  /** Normalized scope the key was derived for (includes the :fresh: suffix for one-time identities). */
  scope: string;
  /** The stealth ML-DSA-65 Sui address. */
  address: string;
  fresh: boolean;
  /** Unnamed PasskiAgent holding the stealth key. */
  signer: PasskiAgent;
}

const randomHex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');

/** Host of a URL (https://suipay-gateway.sui.io/v1/x -> suipay-gateway.sui.io), normalized as an app scope. */
export function stealthScopeForUrl(url: string): string {
  let host: string;
  try { host = new URL(url).host; } catch { throw new Error('Cannot derive a stealth scope from "' + url + '" (pass stealthScope)'); }
  return normalizeAppScope(host);
}

/**
 * Resolve the stealth scope for a request. `target` is the request URL (fetch) or a default scope (grant).
 * Returns null when stealth is not requested.
 */
export function resolveStealthScope(opt: StealthSuiPayOption, target?: string): { scope: string; fresh: boolean } | null {
  const explicit = opt.stealthScope ?? (typeof opt.stealth === 'string' && opt.stealth ? opt.stealth : undefined);
  const wanted = opt.stealth === true || explicit != null || opt.fresh === true || opt.freshScope != null;
  if (!wanted) return null;
  if (opt.freshScope != null) {
    const s = normalizeAppScope(opt.freshScope);
    if (!s.includes(FRESH_SCOPE_MARKER)) throw new Error('freshScope must be a scope returned by a previous fresh stealth identity');
    return { scope: s, fresh: true };
  }
  let base: string;
  if (explicit != null) base = normalizeAppScope(explicit);
  else if (target) base = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? stealthScopeForUrl(target) : normalizeAppScope(target);
  else throw new Error('stealth needs a scope (a target URL or stealthScope)');
  if (opt.fresh) return { scope: normalizeAppScope(base + FRESH_SCOPE_MARKER + randomHex(8)), fresh: true };
  return { scope: base, fresh: false };
}

/** Derive the agent's stealth Sui identity for a resolved scope. */
export function stealthSuiIdentityFor(agent: PasskiAgent, scope: string, fresh = false): StealthSuiIdentity {
  const signer = agent.forApp(scope);
  return { scope: normalizeAppScope(scope), address: signer.address, fresh, signer };
}

export interface StealthPaymentInfo {
  enabled: true;
  scope: string;
  address: string;
  fresh: boolean;
  /** The palias that owns this stealth identity; only present when revealPalias was set. */
  ownerPalias?: string | null;
}

/** Returned view of a stealth payment: never includes the main address or palias unless revealed. */
export function stealthPaymentInfo(id: StealthSuiIdentity, ownerPalias?: string | null, revealPalias = false): StealthPaymentInfo {
  return { enabled: true, scope: id.scope, address: id.address, fresh: id.fresh, ...(revealPalias ? { ownerPalias: ownerPalias ?? null } : {}) };
}

/**
 * Replace every occurrence of the main palias or main address in a JSON-ish value (the palias becomes "stealth",
 * the address becomes the stealth address). Used on receipts returned to the caller in stealth mode.
 */
export function redactMainIdentity<T>(value: T, main: { palias?: string | null; address: string }, stealthAddress: string): T {
  const rules: Array<[string, string]> = [];
  if (main.palias && main.palias.length >= 3) rules.push([main.palias.toLowerCase(), 'stealth']);
  rules.push([main.address.toLowerCase(), stealthAddress]);
  const bare = main.address.replace(/^0x/, '').toLowerCase();
  if (bare.length >= 16) rules.push([bare, stealthAddress.replace(/^0x/, '')]);
  const replaceAll = (input: string): string => {
    let s = input;
    for (const [needle, to] of rules) {
      let lower = s.toLowerCase();
      let i = lower.indexOf(needle);
      while (i >= 0) {
        s = s.slice(0, i) + to + s.slice(i + needle.length);
        lower = s.toLowerCase();
        i = lower.indexOf(needle, i + to.length);
      }
    }
    return s;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return replaceAll(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}
