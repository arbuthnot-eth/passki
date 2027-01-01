/**
 * Outbound-request sanitizers for the passki-agent CLI.
 *
 * Values that originate from a local agent key file (name label, parent, Sui address, ML-DSA-65 signature)
 * are strictly validated and then rebuilt character by character from constant allowlists before they are
 * placed into outbound request URLs or headers. Any value that is not well formed is rejected (null), so
 * arbitrary local file contents can never reach an HTTP request (CWE-200 / js/file-access-to-http,
 * CodeQL #149 and #151).
 */

const LABEL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789-';
/** Same rule the server applies to X-Passki-Name and palias labels. */
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Supported agent name parents, mapped to constant strings. */
const PARENTS: Readonly<Record<string, 'passki.eth' | 'whelm.eth' | 'waap.eth'>> = Object.freeze({
  'passki.eth': 'passki.eth',
  'whelm.eth': 'whelm.eth',
  'waap.eth': 'waap.eth',
});
const HEX_ALPHABET = '0123456789abcdef';
const ADDRESS_RE = /^0x[0-9a-f]{64}$/;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** Upper bound for a base64 ML-DSA-65 serialized signature (flag byte + sig + public key is ~5.3 KB decoded). */
const MAX_SIGNATURE_B64_LENGTH = 16384;
const DIGIT_ALPHABET = '0123456789';

export type SafeAgentParent = 'passki.eth' | 'whelm.eth' | 'waap.eth';

/** Rebuild s from a constant alphabet; null if any character is outside it. */
function rebuild(s: string, alphabet: string): string | null {
  let safe = '';
  for (let i = 0; i < s.length; i++) {
    const idx = alphabet.indexOf(s.charAt(i));
    if (idx < 0) return null;
    safe += alphabet.charAt(idx);
  }
  return safe;
}

/** Bare agent name label (lowercase a-z, 0-9, inner hyphens, 1-63 chars), rebuilt from the allowlist. */
export function sanitizeAgentLabel(label: unknown): string | null {
  if (typeof label !== 'string') return null;
  const raw = label.trim().toLowerCase();
  if (raw.length < 1 || raw.length > 63 || !LABEL_RE.test(raw)) return null;
  return rebuild(raw, LABEL_ALPHABET);
}

/** Agent name parent: exactly one of passki.eth, whelm.eth, waap.eth (returned as a constant string). */
export function sanitizeAgentParent(parent: unknown): SafeAgentParent | null {
  if (typeof parent !== 'string') return null;
  const raw = parent.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PARENTS, raw) ? PARENTS[raw]! : null;
}

/** 0x-prefixed 32-byte Sui address, lowercased and rebuilt from the hex allowlist. */
export function sanitizeSuiAddress(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const raw = address.trim().toLowerCase();
  if (!ADDRESS_RE.test(raw)) return null;
  const body = rebuild(raw.slice(2), HEX_ALPHABET);
  return body == null ? null : '0x' + body;
}

/** Base64 serialized signature, rebuilt from the base64 allowlist. */
export function sanitizeBase64Signature(signature: unknown): string | null {
  if (typeof signature !== 'string') return null;
  const raw = signature.trim();
  if (raw.length < 4 || raw.length > MAX_SIGNATURE_B64_LENGTH || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) return null;
  return rebuild(raw, BASE64_ALPHABET);
}

/** Unix-millisecond timestamp (exactly 13 digits), rebuilt from the digit allowlist. */
export function sanitizeTimestampMs(timestamp: unknown): string | null {
  if (typeof timestamp !== 'string' || !/^\d{13}$/.test(timestamp)) return null;
  return rebuild(timestamp, DIGIT_ALPHABET);
}

/**
 * Validate that an API base is an http:// or https:// URL and return it unchanged.
 * Throws on anything else (file:, javascript:, data:, relative paths, garbage).
 */
export function requireHttpApiBase(api: unknown, label = 'API base'): string {
  const raw = typeof api === 'string' ? api.trim() : '';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(label + ' must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(label + ' must use http:// or https://');
  }
  return raw;
}

export interface AgentNameLookup {
  name: string | null;
  parent: string;
}

/**
 * Build the live-record lookup URL used by `passki-agent whoami` from a key-file agent.
 * Returns null when the agent has no claimed name; throws when the stored name/parent is malformed.
 */
export function buildAgentNameLookupUrl(api: unknown, agent: AgentNameLookup): string | null {
  const base = requireHttpApiBase(api);
  if (!agent.name) return null;
  const label = sanitizeAgentLabel(agent.name);
  const parent = sanitizeAgentParent(agent.parent);
  if (!label || !parent) throw new Error('agent key file has an invalid name or parent; refusing to look it up');
  return parent === 'passki.eth'
    ? `${base}/api/pq/name/${label}`
    : `${base}/api/ens/profile/${label}?parent=${encodeURIComponent(parent)}`;
}

/**
 * Rebuild the signed AI gateway headers (x-passki-name / -address / -timestamp / -signature) from
 * allowlists. Throws when any header is missing or malformed.
 */
export function sanitizeSignedAiHeaders(headers: Record<string, string>): Record<string, string> {
  const name = sanitizeAgentLabel(headers['x-passki-name']);
  const address = sanitizeSuiAddress(headers['x-passki-address']);
  const timestamp = sanitizeTimestampMs(headers['x-passki-timestamp']);
  const signature = sanitizeBase64Signature(headers['x-passki-signature']);
  if (!name || !address || !timestamp || !signature) {
    throw new Error('agent produced malformed signed AI headers; refusing to send them');
  }
  return {
    'x-passki-name': name,
    'x-passki-address': address,
    'x-passki-timestamp': timestamp,
    'x-passki-signature': signature,
  };
}

/** URL for `passki-agent ai-usage` (`<api>/api/ai/v1/usage`), with the API base validated as http(s). */
export function buildAiUsageUrl(api: unknown): string {
  return `${requireHttpApiBase(api)}/api/ai/v1/usage`;
}

const DIGIT_BODY = '0123456789';
const PAYEE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789._:@-';
const PAYEE_RE = /^[a-z0-9][a-z0-9._:@-]{0,127}$/;
const AMOUNT_RE = /^[1-9][0-9]{0,19}$/;

/** Positive integer amount in base units, rebuilt from the digit allowlist. */
export function sanitizeMandateAmount(amount: unknown): string | null {
  if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) return null;
  return rebuild(amount, DIGIT_BODY);
}

/** Mandate payee (palias or 0x address), lowercased and rebuilt from the payee allowlist. */
export function sanitizeMandatePayee(payee: unknown): string | null {
  if (typeof payee !== 'string') return null;
  const raw = payee.trim().toLowerCase();
  if (!PAYEE_RE.test(raw)) return null;
  return rebuild(raw, PAYEE_ALPHABET);
}

/** Mandate asset: exactly USDC or SUI (returned as a constant string). */
export function sanitizeMandateAsset(asset: unknown): 'USDC' | 'SUI' | null {
  if (asset === 'USDC') return 'USDC';
  if (asset === 'SUI') return 'SUI';
  return null;
}

/** Mandate category: exactly ai, search, license, call, or inbox (returned as a constant string). */
export function sanitizeMandateCategory(category: unknown): 'ai' | 'search' | 'license' | 'call' | 'inbox' | null {
  if (category === 'ai') return 'ai';
  if (category === 'search') return 'search';
  if (category === 'license') return 'license';
  if (category === 'call') return 'call';
  if (category === 'inbox') return 'inbox';
  return null;
}

/** GET URL for an agent's spend mandate, with the palias rebuilt from the label allowlist. */
export function buildMandateAgentUrl(api: unknown, agentPalias: unknown): string | null {
  const base = requireHttpApiBase(api ?? 'https://passki.xyz').replace(/\/$/, '');
  let raw = typeof agentPalias === 'string' ? agentPalias.trim().toLowerCase() : '';
  if (raw.startsWith('@')) raw = raw.slice(1);
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  const label = sanitizeAgentLabel(raw);
  return label ? `${base}/api/mandates/agent/${label}` : null;
}

/** POST URL for a mandate spend check. */
export function buildMandateCheckUrl(api: unknown): string {
  return `${requireHttpApiBase(api ?? 'https://passki.xyz').replace(/\/$/, '')}/api/mandates/check`;
}
