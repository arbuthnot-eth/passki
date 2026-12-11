/**
 * Verify a "Sign in with Passki" login for any relying site.
 *   1. message parses and is inside its validity window (max 24h)
 *   2. signature is valid for the message's Address — alias-aware, so a post-quantum passkey
 *      listed in the address's Sui AddressAliases signs as that address
 *   3. the name currently resolves to that address (SuiNS owner wins, else the .passki.eth record)
 * Domain and nonce checks belong to the relying site: we return them, and check them if given.
 */
import { parsePasskiLoginMessage } from '../passki-login-message.js';
import { verifyPersonalMessageSignaturePQ, MLDSA65_FLAG } from '../sui-pq.js';

/** Addresses the name currently points at / is owned by. Empty → name not live. */
export type NameAddressResolver = (label: string) => Promise<string[]>;

export type PasskiLoginResult =
  | {
      ok: true;
      name: string; address: string; domain: string; uri: string; nonce: string;
      issuedAt: string; expiresAt: string;
      postQuantum: boolean; scheme: string;
    }
  | { ok: false; error: string };

const SCHEMES: Record<number, string> = { 0: 'ed25519', 1: 'secp256k1', 2: 'secp256r1', 3: 'multisig', 5: 'zklogin', 6: 'passkey', 7: 'ml-dsa-65' };
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function verifyPasskiLogin(
  input: { message?: unknown; signature?: unknown; domain?: unknown; nonce?: unknown },
  resolveName: NameAddressResolver,
  now = Date.now(),
): Promise<PasskiLoginResult> {
  if (typeof input.message !== 'string' || typeof input.signature !== 'string') return { ok: false, error: 'message and signature are required' };
  const f = parsePasskiLoginMessage(input.message);
  if (!f) return { ok: false, error: 'Not a valid Sign in with Passki message' };
  if (typeof input.domain === 'string' && input.domain && input.domain !== f.domain) return { ok: false, error: 'Domain mismatch' };
  if (typeof input.nonce === 'string' && input.nonce && input.nonce !== f.nonce) return { ok: false, error: 'Nonce mismatch' };
  const iat = Date.parse(f.issuedAt), exp = Date.parse(f.expirationTime);
  if (exp <= iat || exp - iat > MAX_WINDOW_MS) return { ok: false, error: 'Invalid validity window' };
  if (now > exp) return { ok: false, error: 'Login expired' };
  if (now < iat - 5 * 60 * 1000) return { ok: false, error: 'Login not yet valid' };

  let flag: number;
  try {
    const v = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(input.message), input.signature, { address: f.address });
    flag = v.flag();
  } catch {
    return { ok: false, error: 'Signature is not valid for this address' };
  }
  const label = f.name.replace(/\.passki\.eth$/, '');
  const allowed = (await resolveName(label).catch(() => [])).map((a) => a.toLowerCase());
  if (!allowed.includes(f.address)) return { ok: false, error: `${f.name} does not belong to this address` };

  return {
    ok: true,
    name: f.name, address: f.address, domain: f.domain, uri: f.uri, nonce: f.nonce,
    issuedAt: f.issuedAt, expiresAt: f.expirationTime,
    postQuantum: flag === MLDSA65_FLAG,
    scheme: SCHEMES[flag] ?? `flag-${flag}`,
  };
}
