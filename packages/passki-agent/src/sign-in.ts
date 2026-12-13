/**
 * Sign in with Passki (SIWP) helpers for apps and agents receiving logins:
 *   1. createSignInChallenge — the relying side picks a domain-bound nonce and validity window
 *   2. the agent signs it (PasskiAgent.signIn, or signIn({ stealth: true }) for a per-app pseudonymous login)
 *   3. verifySignInLocally — checks message, window, domain, nonce and the ML-DSA-65 / Sui signature with the same
 *      verifier passki.xyz runs (src/server/passki-login.ts); pass resolveName to also check the name → address
 *      binding, or use verifySignIn (index.ts) to have passki.xyz resolve it.
 */
import { verifyPasskiLogin, type NameAddressResolver } from '../../../src/server/passki-login.js';
import { PSEUDONYMOUS_LOGIN_NAME } from '../../../src/passki-login-message.js';

export { PSEUDONYMOUS_LOGIN_NAME };

export interface SignInChallenge {
  domain: string;
  uri: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  /** Pass to verifySignInLocally / verifySignIn once the agent answers. */
  expect: { domain: string; nonce: string };
}

const NONCE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** A fresh random nonce (default 20 chars, ~117 bits). */
export function randomSignInNonce(length = 20): string {
  if (length < 8 || length > 128) throw new Error('nonce length must be 8..128');
  const out: string[] = [];
  // Rejection sampling keeps every character uniform.
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < 256 - (256 % NONCE_ALPHABET.length)) out.push(NONCE_ALPHABET[b % NONCE_ALPHABET.length]);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

export function normalizeSignInDomain(domain: string): string {
  const d = String(domain ?? '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(d) || (!d.includes('.') && !d.startsWith('localhost'))) throw new Error('domain must be a host like example.com');
  return d;
}

/** What a site or agent API hands out before a login: a domain-bound nonce, valid for ttlSeconds (default 5 min). */
export function createSignInChallenge(opts: { domain: string; uri?: string; ttlSeconds?: number; now?: number; nonce?: string }): SignInChallenge {
  const domain = normalizeSignInDomain(opts.domain);
  const uri = opts.uri ?? 'https://' + domain;
  if (new URL(uri).host !== domain) throw new Error('uri host must equal domain');
  const nonce = opts.nonce ?? randomSignInNonce();
  if (!/^[A-Za-z0-9]{8,128}$/.test(nonce)) throw new Error('nonce must be 8-128 letters/digits');
  const now = opts.now ?? Date.now();
  const ttl = Math.min(Math.max(opts.ttlSeconds ?? 300, 30), 24 * 60 * 60);
  return { domain, uri, nonce, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttl * 1000).toISOString(), expect: { domain, nonce } };
}

export type LocalSignInResult =
  | {
      ok: true;
      name: string | null;
      address: string;
      domain: string;
      nonce: string;
      expiresAt: string;
      postQuantum: boolean;
      scheme: string;
      /** A per-app stealth login: `address` is app-scoped and no name is claimed. */
      pseudonymous: boolean;
      /** True when the name → address binding was checked with resolveName. */
      nameVerified: boolean;
    }
  | { ok: false; error: string };

/**
 * Verify a Sign in with Passki login without calling passki.xyz. Domain and nonce are required (that's what stops
 * replay); resolveName(label, parent) returns the addresses a name points at, and without it the name is reported but
 * not verified (nameVerified: false). Pseudonymous (per-app stealth) logins pass only with allowPseudonymous.
 */
export async function verifySignInLocally(
  login: { message: string; signature: string },
  expect: { domain: string; nonce: string; now?: number; resolveName?: NameAddressResolver; allowPseudonymous?: boolean },
): Promise<LocalSignInResult> {
  if (!expect?.domain || !expect?.nonce) return { ok: false, error: 'expected domain and nonce are required' };
  let nameVerified = !!expect.resolveName;
  let claimedAddress = '';
  const resolver: NameAddressResolver = expect.resolveName ?? (async () => { nameVerified = false; return [claimedAddress]; });
  const m = /^Address: (0x[0-9a-f]{64})$/m.exec(login?.message ?? '');
  claimedAddress = m?.[1] ?? '';
  const r = await verifyPasskiLogin(
    { message: login?.message, signature: login?.signature, domain: expect.domain.toLowerCase(), nonce: expect.nonce, allowPseudonymous: expect.allowPseudonymous },
    resolver,
    expect.now,
  );
  if (!r.ok) return r;
  return {
    ok: true,
    name: r.pseudonymous ? null : r.name,
    address: r.address,
    domain: r.domain,
    nonce: r.nonce,
    expiresAt: r.expiresAt,
    postQuantum: r.postQuantum,
    scheme: r.scheme,
    pseudonymous: !!r.pseudonymous,
    nameVerified: r.pseudonymous ? false : nameVerified,
  };
}
