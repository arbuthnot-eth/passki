/**
 * RFC 9421 Web Bot Auth signing for Passki agents (Cloudflare profile).
 *
 * Signs outbound HTTP requests with an Ed25519 key using Web Crypto only
 * (zero new runtime dependencies). Headers:
 *   Signature-Agent: "https://passki.xyz/.well-known/http-message-signatures-directory"
 *   Signature-Input: sig1=("@authority" "signature-agent");created=...;expires=...;keyid="...";nonce="...";tag="web-bot-auth"
 *   Signature: sig1=:...:
 *
 * The private key stays on the agent machine. Passki Workers never hold it.
 */

export const WEB_BOT_AUTH_TAG = 'web-bot-auth' as const;
export const WEB_BOT_AUTH_LABEL = 'sig1' as const;
export const PASSKI_WEB_BOT_AUTH_DIRECTORY = 'https://passki.xyz/.well-known/http-message-signatures-directory';
export const WEB_BOT_AUTH_DEFAULT_LIFETIME_S = 60;
export const WEB_BOT_AUTH_MAX_LIFETIME_S = 300;

const te = new TextEncoder();
const X_RE = /^[A-Za-z0-9_-]{43}$/;

export interface WebBotAuthKeyPair {
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  /** Base64url Ed25519 public key (JWK `x`). */
  x: string;
  /** RFC 7638 / RFC 8037 JWK thumbprint. */
  keyid: string;
  jwk: { kty: 'OKP'; crv: 'Ed25519'; x: string; kid: string; use: 'sig' };
}

export interface SignWebBotAuthOptions {
  method: string;
  url: string;
  privateKey: CryptoKey | JsonWebKey | Uint8Array;
  publicKey?: CryptoKey | JsonWebKey | Uint8Array | string;
  /** Directory URL placed in Signature-Agent. Must be https. */
  directoryUrl?: string;
  lifetimeSeconds?: number;
  now?: number;
  nonce?: string;
}

export interface SignedWebBotAuthHeaders {
  headers: {
    'signature-agent': string;
    'signature-input': string;
    signature: string;
  };
  signatureAgent: string;
  signatureInput: string;
  signature: string;
  keyid: string;
  created: number;
  expires: number;
  nonce: string;
  signatureBase: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(s: string): Uint8Array | null {
  if (typeof s !== 'string' || !X_RE.test(s) && !/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

/** RFC 8037 Appendix A.3 thumbprint of an Ed25519 public key. */
export async function webBotAuthThumbprint(x: string): Promise<string> {
  if (!X_RE.test(x)) throw new Error('Ed25519 JWK x must be 43-char base64url');
  const digest = await sha256Bytes(te.encode('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}'));
  return bytesToBase64Url(digest);
}

function randomNonce(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

function requireHttpsDirectory(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('Signature-Agent directory must be an https URL'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash) {
    throw new Error('Signature-Agent directory must be an https URL');
  }
  return u.href.replace(/\/$/, '') === u.origin ? u.origin : u.href;
}

async function importPrivateKey(privateKey: CryptoKey | JsonWebKey | Uint8Array): Promise<CryptoKey> {
  if (typeof CryptoKey !== 'undefined' && privateKey instanceof CryptoKey) return privateKey;
  if (privateKey instanceof Uint8Array) {
    if (privateKey.length !== 32 && privateKey.length !== 64) throw new Error('Ed25519 private key must be 32 or 64 bytes');
    const pkcs8 = privateKey.length === 32 ? await seedToPkcs8(privateKey) : privateKey;
    return crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
  }
  const jwk = privateKey as JsonWebKey;
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.d !== 'string' || typeof jwk.x !== 'string') {
    throw new Error('Ed25519 private JWK must have kty OKP, crv Ed25519, x and d');
  }
  return crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x, d: jwk.d }, { name: 'Ed25519' }, false, ['sign']);
}

/** PKCS#8 wrapping of a 32-byte Ed25519 seed (RFC 8410). */
async function seedToPkcs8(seed: Uint8Array): Promise<Uint8Array> {
  const prefix = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
  const out = new Uint8Array(prefix.length + 32);
  out.set(prefix, 0);
  out.set(seed, prefix.length);
  return out;
}

async function publicX(opts: SignWebBotAuthOptions): Promise<string> {
  const pub = opts.publicKey;
  if (typeof pub === 'string' && X_RE.test(pub)) return pub;
  if (pub instanceof Uint8Array) {
    if (pub.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
    return bytesToBase64Url(pub);
  }
  if (pub && typeof pub === 'object' && !(typeof CryptoKey !== 'undefined' && pub instanceof CryptoKey)) {
    const jwk = pub as JsonWebKey;
    if (typeof jwk.x === 'string' && X_RE.test(jwk.x)) return jwk.x;
  }
  if (typeof CryptoKey !== 'undefined' && pub instanceof CryptoKey) {
    const jwk = await crypto.subtle.exportKey('jwk', pub);
    if (typeof jwk.x === 'string' && X_RE.test(jwk.x)) return jwk.x;
  }
  if (opts.privateKey && typeof opts.privateKey === 'object' && !(opts.privateKey instanceof Uint8Array) && !(typeof CryptoKey !== 'undefined' && opts.privateKey instanceof CryptoKey)) {
    const jwk = opts.privateKey as JsonWebKey;
    if (typeof jwk.x === 'string' && X_RE.test(jwk.x)) return jwk.x;
  }
  if (typeof CryptoKey !== 'undefined' && opts.privateKey instanceof CryptoKey) {
    try {
      const jwk = await crypto.subtle.exportKey('jwk', opts.privateKey);
      if (typeof jwk.x === 'string' && X_RE.test(jwk.x)) return jwk.x;
    } catch { /* non-extractable */ }
  }
  throw new Error('signWebBotAuthHeaders needs the Ed25519 public key (JWK x)');
}

/** Generate an extractable Ed25519 key pair for Web Bot Auth. */
export async function generateWebBotAuthKey(): Promise<WebBotAuthKeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (typeof jwk.x !== 'string' || !X_RE.test(jwk.x)) throw new Error('Ed25519 public key export failed');
  const keyid = await webBotAuthThumbprint(jwk.x);
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    x: jwk.x,
    keyid,
    jwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid: keyid, use: 'sig' },
  };
}

/**
 * Build Cloudflare Web Bot Auth headers for one HTTP request.
 * Covers `@authority` and `signature-agent`, tag `web-bot-auth`.
 */
export async function signWebBotAuthHeaders(opts: SignWebBotAuthOptions): Promise<SignedWebBotAuthHeaders> {
  const method = String(opts.method ?? '').trim().toUpperCase();
  if (!/^[A-Z]{1,16}$/.test(method)) throw new Error('method must be an HTTP method');
  let target: URL;
  try { target = new URL(opts.url); } catch { throw new Error('url must be an absolute http(s) URL'); }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') throw new Error('url must use http:// or https://');
  if (target.username || target.password) throw new Error('url must not contain credentials');

  const directory = requireHttpsDirectory(opts.directoryUrl ?? PASSKI_WEB_BOT_AUTH_DIRECTORY);
  const lifetime = opts.lifetimeSeconds ?? WEB_BOT_AUTH_DEFAULT_LIFETIME_S;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > WEB_BOT_AUTH_MAX_LIFETIME_S) {
    throw new Error('lifetimeSeconds must be an integer between 1 and ' + WEB_BOT_AUTH_MAX_LIFETIME_S);
  }
  const created = Math.floor((opts.now ?? Date.now()) / 1000);
  const expires = created + lifetime;
  const nonce = opts.nonce ?? randomNonce();
  if (typeof nonce !== 'string' || nonce.length < 1 || nonce.length > 128 || /["\\\r\n]/.test(nonce)) {
    throw new Error('nonce must be a short quoted-safe string');
  }

  const x = await publicX(opts);
  const keyid = await webBotAuthThumbprint(x);
  const signatureAgent = '"' + directory + '"';
  const params = '("@authority" "signature-agent");created=' + created + ';expires=' + expires + ';keyid="' + keyid + '";nonce="' + nonce + '";tag="' + WEB_BOT_AUTH_TAG + '"';
  const signatureBase = [
    '"@authority": ' + target.host.toLowerCase(),
    '"signature-agent": ' + signatureAgent,
    '"@signature-params": ' + params,
  ].join('\n');

  const key = await importPrivateKey(opts.privateKey);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, te.encode(signatureBase)));
  if (sig.length !== 64) throw new Error('Ed25519 signature must be 64 bytes');
  const signatureInput = WEB_BOT_AUTH_LABEL + '=' + params;
  const signature = WEB_BOT_AUTH_LABEL + '=:' + bytesToBase64(sig) + ':';
  return {
    headers: {
      'signature-agent': signatureAgent,
      'signature-input': signatureInput,
      signature,
    },
    signatureAgent,
    signatureInput,
    signature,
    keyid,
    created,
    expires,
    nonce,
    signatureBase,
  };
}

async function verifySignedLocally(opts: {
  url: string;
  headers: SignedWebBotAuthHeaders['headers'];
  publicKey: CryptoKey;
  signatureBase: string;
  now: number;
  expires: number;
}): Promise<boolean> {
  if (opts.headers['signature-agent'] !== '"' + PASSKI_WEB_BOT_AUTH_DIRECTORY + '"') return false;
  if (!opts.headers['signature-input'].includes('tag="web-bot-auth"')) return false;
  if (Math.floor(opts.now / 1000) > opts.expires) return false;
  const raw = opts.headers.signature;
  if (!raw.startsWith('sig1=:') || !raw.endsWith(':')) return false;
  let sig: Uint8Array;
  try {
    const bin = atob(raw.slice('sig1=:'.length, -1));
    sig = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) sig[i] = bin.charCodeAt(i);
  } catch { return false; }
  if (sig.length !== 64) return false;
  try {
    return await crypto.subtle.verify({ name: 'Ed25519' }, opts.publicKey, sig, te.encode(opts.signatureBase));
  } catch { return false; }
}

/** Offline self-test: ephemeral key signs, a local verify succeeds, tamper and expiry fail. */
export async function webBotAuthSelfTest(): Promise<{ ok: boolean; tamperRejected: boolean; expiredRejected: boolean; keyid: string }> {
  const key = await generateWebBotAuthKey();
  const now = Date.now();
  const url = 'https://passki.xyz/api/capabilities.json';
  const signed = await signWebBotAuthHeaders({
    method: 'GET', url, privateKey: key.privateKey, publicKey: key.publicKey, now, lifetimeSeconds: 60,
  });
  const good = await verifySignedLocally({ url, headers: signed.headers, publicKey: key.publicKey, signatureBase: signed.signatureBase, now, expires: signed.expires });
  const tamperedHeaders = {
    ...signed.headers,
    signature: signed.headers.signature.replace(/[A-Za-z]/, (c) => (c === 'A' ? 'B' : 'A')),
  };
  const tamperRejected = !(await verifySignedLocally({ url, headers: tamperedHeaders, publicKey: key.publicKey, signatureBase: signed.signatureBase, now, expires: signed.expires }));
  const expiredRejected = !(await verifySignedLocally({ url, headers: signed.headers, publicKey: key.publicKey, signatureBase: signed.signatureBase, now: now + 120_000, expires: signed.expires }));
  return { ok: good && tamperRejected && expiredRejected, tamperRejected, expiredRejected, keyid: key.keyid };
}

export { base64UrlToBytes };
