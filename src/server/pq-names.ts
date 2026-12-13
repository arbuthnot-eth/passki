/**
 * Post-quantum universal usernames.
 *
 * A `.passki.eth` name's `passki.pq` text record holds `ml-dsa-65:<address>`, where the
 * address is Sui's BLAKE2b-256(0x07 ‖ ML-DSA-65 public key). Every serialized signature
 * carries its public key, so the address alone is enough to check a signature against
 * the name — from any app, via ENS or GET /api/pq/name/:name.
 */
import { isMlDsa65SerializedSignature, verifySuiPersonalMessageMlDsa65 } from '../sui-pq.js';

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

/** Sui ML-DSA-65 status, checked against mainnet protocolConfigs (mldsa65_auth = true at protocol 145). */
export const SUI_MLDSA65_STATUS =
  'Sui signature flag 0x07 (ML-DSA-65) is enabled on mainnet (protocol 145, mldsa65_auth). The pqAddress is a real Sui account: it can hold funds and sign transactions. Not usable inside legacy multisig.';

/**
 * A claim signed by an ML-DSA-65 key (a Passki PQ passkey) already proves possession of
 * that key, so the name starts post-quantum: returns the `passki.pq` value, else null.
 */
export function pqRecordFromClaimSignature(message: Uint8Array, signatureB64: string): string | null {
  if (!isMlDsa65SerializedSignature(signatureB64)) return null;
  try {
    return `ml-dsa-65:${verifySuiPersonalMessageMlDsa65(message, signatureB64).address.toLowerCase()}`;
  } catch {
    return null;
  }
}
