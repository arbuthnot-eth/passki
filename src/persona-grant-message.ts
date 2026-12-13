/**
 * Persona grants — an owner (human passkey wallet or a Grok Build operator) lets a
 * delegate agent claim several free names (<label>.passki.eth, served at <label>.passki.xyz)
 * under one shared, revocable allowance.
 *
 * Shared by the Worker routes and @passki/agent, so the text the owner signs is built
 * byte for byte the same on both sides. "persona" is deliberately distinct from
 * "alias" (alias-vault.ts / alias.move), which binds keys, not names.
 */

/** Highest max_claims one grant can carry. */
export const PERSONA_GRANT_MAX_CLAIMS = 100;
/** Longest a grant can live. */
export const PERSONA_GRANT_MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export interface PersonaGrantTerms {
  ownerSui: string;
  delegateSui: string;
  /** Every label claimed under the grant must start with this (null = any label). */
  prefix: string | null;
  maxClaims: number;
  /** Unix ms after which the grant stops working. */
  expiresAt: number;
  /** Owner-chosen, single use per owner (replay protection). */
  nonce: string;
}

const SUI_ADDR = /^0x[0-9a-f]{64}$/;

export function normalizePersonaPrefix(raw: unknown): string | null {
  if (raw == null) return null;
  const p = String(raw).trim().toLowerCase().replace(/_/g, '-');
  if (!p || p === '*') return null;
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(p)) {
    throw new Error('Prefix must be 1–32 characters: letters, digits, hyphens, starting with a letter or digit');
  }
  return p;
}

/** Validate + canonicalize grant terms. Throws a readable error on anything off. */
export function normalizePersonaGrantTerms(raw: {
  ownerSui?: unknown;
  delegateSui?: unknown;
  prefix?: unknown;
  maxClaims?: unknown;
  expiresAt?: unknown;
  nonce?: unknown;
}, now = Date.now()): PersonaGrantTerms {
  const ownerSui = String(raw.ownerSui ?? '').trim().toLowerCase();
  const delegateSui = String(raw.delegateSui ?? '').trim().toLowerCase();
  if (!SUI_ADDR.test(ownerSui)) throw new Error('Valid 64-hex owner Sui address required');
  if (!SUI_ADDR.test(delegateSui)) throw new Error('Valid 64-hex delegate Sui address required');
  if (ownerSui === delegateSui) throw new Error('Delegate must be a different address than the owner');
  const maxClaims = Number(raw.maxClaims);
  if (!Number.isInteger(maxClaims) || maxClaims < 1 || maxClaims > PERSONA_GRANT_MAX_CLAIMS) {
    throw new Error('maxClaims must be a whole number from 1 to ' + PERSONA_GRANT_MAX_CLAIMS);
  }
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isInteger(expiresAt) || expiresAt <= now) throw new Error('expiresAt must be a future Unix time in milliseconds');
  if (expiresAt > now + PERSONA_GRANT_MAX_TTL_MS) throw new Error('A persona grant can last at most 365 days');
  const nonce = String(raw.nonce ?? '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) throw new Error('nonce must be 8–64 letters, digits, "-" or "_"');
  return { ownerSui, delegateSui, prefix: normalizePersonaPrefix(raw.prefix), maxClaims, expiresAt, nonce };
}

/** Message the OWNER signs (Sui personal message) to create a grant. */
export function buildPersonaGrantMessage(t: PersonaGrantTerms & { timestamp: number }): string {
  return [
    'Passki Persona Grant',
    'Owner: ' + t.ownerSui.toLowerCase(),
    'Delegate: ' + t.delegateSui.toLowerCase(),
    'Prefix: ' + (t.prefix ?? '*'),
    'Max claims: ' + t.maxClaims,
    'Expires: ' + t.expiresAt,
    'Nonce: ' + t.nonce,
    'Timestamp: ' + t.timestamp,
  ].join('\n');
}

/** Message the OWNER signs to revoke a grant (cascade = also mark its names revoked). */
export function buildPersonaRevokeMessage(p: { ownerSui: string; grantId: string; cascade: boolean; timestamp: number }): string {
  return [
    'Passki Persona Revoke',
    'Owner: ' + p.ownerSui.toLowerCase(),
    'Grant: ' + p.grantId,
    'Cascade: ' + (p.cascade ? 'yes' : 'no'),
    'Timestamp: ' + p.timestamp,
  ].join('\n');
}

/** Deterministic grant id: owner + nonce, so a client knows the id before the server answers. */
export async function personaGrantId(ownerSui: string, nonce: string): Promise<string> {
  const data = new TextEncoder().encode('passki-persona-grant:' + ownerSui.trim().toLowerCase() + ':' + nonce.trim());
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return 'pg_' + Array.from(hash.slice(0, 16)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function isPersonaGrantId(id: unknown): id is string {
  return typeof id === 'string' && /^pg_[0-9a-f]{32}$/.test(id);
}
