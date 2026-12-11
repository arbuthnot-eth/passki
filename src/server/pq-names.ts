/**
 * Post-quantum universal usernames.
 *
 * A `.passki.eth` name's `passki.pq` text record holds `ml-dsa-65:<address>`, where the
 * address is Sui's BLAKE2b-256(0x07 ‖ ML-DSA-65 public key). Every serialized signature
 * carries its public key, so the address alone is enough to check a signature against
 * the name — from any app, via ENS or GET /api/pq/name/:name.
 */
import { verifySuiPersonalMessageMlDsa65 } from '../sui-pq.js';

export type PqRecord = { scheme: 'ml-dsa-65'; address: string };

export function parsePqRecord(value: string | null | undefined): PqRecord | null {
  const m = /^ml-dsa-65:(0x[0-9a-f]{64})$/i.exec((value || '').trim());
  return m ? { scheme: 'ml-dsa-65', address: m[1].toLowerCase() } : null;
}

export function verifyNameSignature(
  record: string | null | undefined,
  message: string,
  signatureB64: string,
): { ok: true; address: string } | { ok: false; error: string } {
  const pq = parsePqRecord(record);
  if (!pq) return { ok: false, error: 'No post-quantum key is bound to this name' };
  try {
    const v = verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(message), signatureB64, pq.address);
    return { ok: true, address: v.address };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid signature' };
  }
}

/** Accepts `brando`, `brando.passki.eth`, `brando.sui` → `brando`. */
export function pqNameLabel(raw: string): string {
  return raw.trim().toLowerCase().replace(/^@+/, '').replace(/\.(passki\.eth|sui)$/, '');
}

/** Sui's ML-DSA-65 rollout, stated plainly so nobody funds a 0x07 address on mainnet too early. */
export const SUI_MLDSA65_STATUS =
  'Sui signature flag 0x07 (ML-DSA-65): live on testnet; mainnet targeted for Q1 2027. Use the address as an identity key, not a mainnet deposit address, until then.';
