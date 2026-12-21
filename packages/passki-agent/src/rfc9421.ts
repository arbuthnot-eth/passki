/**
 * IETF RFC 9421 HTTP Message Signatures for Passki Know Your Agent (KYA), tag "passki-kya-v1".
 *
 * A Passki agent signs the canonical RFC 9421 signature base of an HTTP request with its post-quantum
 * ML-DSA-65 key (NIST FIPS 204). The keyid is the agent's public palias record,
 *   https://passki.xyz/api/pq/name/<palias>   (e.g. juno-agent.passki.eth)
 * so any bank, Cloudflare Worker, Visa TAP / Web Bot Auth style verifier, or Plaid KYA service can check the
 * attestation over plain HTTP without touching Sui.
 *
 * Covered components: "@method", "@authority", "@path", "@query" (when the URL has a query), and
 * "content-digest" (RFC 9530, when the request has a body), plus the trailing "@signature-params" line.
 * Signature parameters: created, expires (<= 300 s lifetime), nonce (128-bit base64url), keyid,
 * alg="ml-dsa-65", tag="passki-kya-v1", optional card="ac-..." (an ephemeral $-capped Agent Card id).
 *
 * The Signature value carries the Sui serialized ML-DSA-65 signature (0x07 || sig3309 || pubkey1952), so the
 * public key travels with the signature. The palias registry stores only the Sui address
 * BLAKE2b-256(0x07 || pubkey); binding is checked by deriving that address from the embedded public key.
 * Raw 3309-byte signatures are also accepted when resolvePublicKey returns the public key itself.
 *
 * This module is pure and offline-testable: verification takes a pluggable resolvePublicKey(keyid).
 */

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  MLDSA65_FLAG,
  MLDSA65_PUBLIC_KEY_SIZE,
  MLDSA65_SERIALIZED_SIGNATURE_SIZE,
  MLDSA65_SIGNATURE_SIZE,
  mlDsa65PublicKeyToSuiAddress,
} from '../../../src/sui-pq.js';

export const PASSKI_KYA_TAG = 'passki-kya-v1' as const;
export const PASSKI_KYA_ALG = 'ml-dsa-65' as const;
export const PASSKI_KYA_SIGNATURE_LABEL = 'passki';
export const PASSKI_KYA_KEYID_PREFIX = 'https://passki.xyz/api/pq/name/';
/** Maximum signature lifetime (expires - created), seconds. */
export const PASSKI_KYA_MAX_LIFETIME_S = 300;
/** Default signature lifetime, seconds. */
export const PASSKI_KYA_DEFAULT_LIFETIME_S = 120;
/** Allowed clock skew between signer and verifier, seconds. */
export const PASSKI_KYA_DEFAULT_MAX_SKEW_S = 30;
/** Upper bound on any signature header length we will parse. */
const MAX_HEADER_LEN = 8192;
/** Upper bound on a request body we will digest (16 MiB). */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const CARD_RE = /^ac-[A-Za-z0-9_-]{1,80}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const METHOD_RE = /^[A-Z]{1,16}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: false });

// ── base64 helpers ──────────────────────────────────────────────────────────

export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array | null {
  if (typeof b64 !== 'string' || b64.length === 0 || b64.length % 4 !== 0 || !B64_RE.test(b64)) return null;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(s: string): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || s.length > 256) return null;
  for (let i = 0; i < s.length; i++) if (B64URL_ALPHABET.indexOf(s.charAt(i)) < 0) return null;
  const std = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  return base64ToBytes(padded);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

// ── palias / keyid / card validation ────────────────────────────────────────

/** Bare palias label from "juno-agent", "juno-agent.passki.eth" or "@juno-agent"; null if malformed. */
export function kyaPaliasLabel(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim().toLowerCase().replace(/^@+/, '');
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  if (raw.length < 1 || raw.length > 63 || !LABEL_RE.test(raw)) return null;
  return raw;
}

/** Canonical RFC 9421 keyid for a palias: https://passki.xyz/api/pq/name/<label>.passki.eth */
export function kyaKeyIdForPalias(palias: string): string {
  const label = kyaPaliasLabel(palias);
  if (!label) throw new Error('invalid palias for KYA keyid');
  return PASSKI_KYA_KEYID_PREFIX + label + '.passki.eth';
}

/** Parse a Passki KYA keyid. Only https://passki.xyz/api/pq/name/<label>[.passki.eth] is accepted. */
export function parseKyaKeyId(keyid: unknown): { label: string; palias: string } | null {
  if (typeof keyid !== 'string' || keyid.length > 160 || !keyid.startsWith(PASSKI_KYA_KEYID_PREFIX)) return null;
  const rest = keyid.slice(PASSKI_KYA_KEYID_PREFIX.length);
  if (!rest || rest.includes('/') || rest.includes('?') || rest.includes('#') || rest.includes('%')) return null;
  const label = kyaPaliasLabel(rest);
  if (!label) return null;
  const lower = rest.toLowerCase();
  if (lower !== label && lower !== label + '.passki.eth') return null;
  return { label, palias: label + '.passki.eth' };
}

/** True when id looks like an ephemeral Agent Card id (ac-...). */
export function isKyaCardId(id: unknown): id is string {
  return typeof id === 'string' && CARD_RE.test(id);
}

// ── Content-Digest (RFC 9530) ───────────────────────────────────────────────

export type BodyInput = string | Uint8Array | ArrayBuffer | null | undefined;

export function bodyToBytes(body: BodyInput): Uint8Array | null {
  if (body == null) return null;
  if (typeof body === 'string') return body.length ? te.encode(body) : null;
  if (body instanceof Uint8Array) return body.length ? body : null;
  if (body instanceof ArrayBuffer) return body.byteLength ? new Uint8Array(body) : null;
  throw new Error('body must be a string, Uint8Array, ArrayBuffer or null');
}

/** RFC 9530 Content-Digest value for a body: sha-256=:<base64 sha256>: */
export function computeContentDigest(body: string | Uint8Array | ArrayBuffer): string {
  const bytes = typeof body === 'string' ? te.encode(body) : body instanceof Uint8Array ? body : new Uint8Array(body);
  if (bytes.length > MAX_BODY_BYTES) throw new Error('body too large for Content-Digest');
  return 'sha-256=:' + bytesToBase64(sha256(bytes)) + ':';
}

/** Parse a Content-Digest header and return the sha-256 digest bytes, or null if absent/malformed/unsupported. */
export function parseContentDigest(header: unknown): Uint8Array | null {
  if (typeof header !== 'string' || header.length > 512) return null;
  // Dictionary members separated by commas; we require exactly one sha-256 member.
  const members = header.split(',').map((m) => m.trim()).filter((m) => m.length > 0);
  if (members.length !== 1) return null;
  const m = members[0]!;
  if (!m.startsWith('sha-256=:') || !m.endsWith(':')) return null;
  const bytes = base64ToBytes(m.slice('sha-256=:'.length, -1));
  return bytes && bytes.length === 32 ? bytes : null;
}

/** True when the Content-Digest header matches the body. */
export function verifyContentDigest(header: unknown, body: BodyInput): boolean {
  const claimed = parseContentDigest(header);
  if (!claimed) return false;
  const bytes = bodyToBytes(body) ?? new Uint8Array(0);
  if (bytes.length > MAX_BODY_BYTES) return false;
  return constantTimeEqual(claimed, sha256(bytes));
}

// ── request descriptor + components ─────────────────────────────────────────

export type HeaderSource = Record<string, string | string[] | undefined> | Headers | Array<[string, string]>;

export interface Rfc9421RequestDescriptor {
  method: string;
  /** Absolute http(s) URL of the request. */
  url: string;
  headers?: HeaderSource;
  body?: BodyInput;
}

/** Lowercased header lookup over any supported header source; duplicate values are joined with ", ". */
export function headerGetter(src: HeaderSource | undefined): (name: string) => string | null {
  const map = new Map<string, string>();
  const put = (k: unknown, v: unknown) => {
    if (typeof k !== 'string' || v == null) return;
    const key = k.toLowerCase();
    const val = Array.isArray(v) ? v.map(String).join(', ') : String(v);
    map.set(key, map.has(key) ? map.get(key) + ', ' + val : val);
  };
  if (src) {
    // Duck-type Headers: bun test mocks the global Headers in some suites, which breaks instanceof across modules.
    const maybe = src as unknown as { forEach?: unknown; get?: unknown };
    if (!Array.isArray(src) && typeof maybe.forEach === 'function' && typeof maybe.get === 'function') {
      (src as Headers).forEach((v, k) => put(k, v));
    } else if (Array.isArray(src)) {
      for (const pair of src) if (Array.isArray(pair)) put(pair[0], pair[1]);
    } else if (typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) put(k, v);
    }
  }
  return (name) => {
    const v = map.get(name.toLowerCase());
    return v == null ? null : v;
  };
}

/** All headers as a lowercased plain object (for heuristics). */
export function headersToObject(src: HeaderSource | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!src) return out;
  const get = headerGetter(src);
  const names: string[] = [];
  const maybe = src as unknown as { forEach?: unknown; get?: unknown };
  if (Array.isArray(src)) {
    for (const pair of src) if (Array.isArray(pair) && typeof pair[0] === 'string') names.push(pair[0]);
  } else if (typeof maybe.forEach === 'function' && typeof maybe.get === 'function') {
    (src as Headers).forEach((_v, k) => names.push(k));
  } else if (typeof src === 'object') {
    names.push(...Object.keys(src));
  }
  for (const n of names) {
    const v = get(n);
    if (v != null) out[n.toLowerCase()] = v;
  }
  return out;
}

interface TargetParts { method: string; authority: string; path: string; query: string | null }

function targetParts(method: unknown, url: unknown): TargetParts {
  if (typeof method !== 'string') throw new Error('method must be a string');
  const m = method.trim().toUpperCase();
  if (!METHOD_RE.test(m)) throw new Error('invalid HTTP method');
  if (typeof url !== 'string' || url.length === 0 || url.length > 4096) throw new Error('url must be an absolute http(s) URL');
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('url must be an absolute http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('url must use http:// or https://');
  if (u.username || u.password) throw new Error('url must not contain credentials');
  const qIdx = url.indexOf('?');
  const hashIdx = url.indexOf('#');
  let query: string | null = null;
  if (qIdx >= 0 && (hashIdx < 0 || qIdx < hashIdx)) {
    const end = hashIdx >= 0 ? hashIdx : url.length;
    query = '?' + url.slice(qIdx + 1, end);
  }
  return { method: m, authority: u.host.toLowerCase(), path: u.pathname || '/', query };
}

function componentValue(id: string, t: TargetParts, contentDigest: string | null): string {
  switch (id) {
    case '@method': return t.method;
    case '@authority': return t.authority;
    case '@path': return t.path;
    case '@query': return t.query ?? '?';
    case 'content-digest':
      if (contentDigest == null) throw new Error('content-digest is covered but the Content-Digest header is missing');
      return contentDigest.trim();
    default: throw new Error('unsupported covered component: ' + id);
  }
}

/**
 * Build the RFC 9421 signature base (Section 2.5). signatureParams is the exact serialization that follows
 * "<label>=" in Signature-Input.
 */
export function buildRfc9421SignatureBase(
  req: Rfc9421RequestDescriptor,
  covered: readonly string[],
  signatureParams: string,
  contentDigest: string | null,
): string {
  const t = targetParts(req.method, req.url);
  const lines: string[] = [];
  for (const id of covered) lines.push(JSON.stringify(id) + ': ' + componentValue(id, t, contentDigest));
  lines.push('"@signature-params": ' + signatureParams);
  return lines.join('\n');
}

// ── Signature-Input parsing ─────────────────────────────────────────────────

export interface ParsedSignatureInput {
  label: string;
  covered: string[];
  /** Exact serialization after "<label>=". */
  params: string;
  created?: number;
  expires?: number;
  nonce?: string;
  keyid?: string;
  alg?: string;
  tag?: string;
  card?: string;
}

class ParseError extends Error {}

/** Parse a single-label Signature-Input dictionary member. Throws ParseError on malformed input. */
export function parseSignatureInput(header: unknown): ParsedSignatureInput {
  if (typeof header !== 'string' || header.length === 0 || header.length > MAX_HEADER_LEN) throw new ParseError('missing or oversized Signature-Input');
  const s = header.trim();
  let i = 0;
  const eq = s.indexOf('=');
  if (eq <= 0) throw new ParseError('Signature-Input must be <label>=(...)');
  const label = s.slice(0, eq);
  if (label.length > 64) throw new ParseError('bad signature label');
  for (let k = 0; k < label.length; k++) {
    const c = label.charAt(k);
    if (!/[A-Za-z0-9_.*-]/.test(c) || (k === 0 && !/[A-Za-z*]/.test(c))) throw new ParseError('bad signature label');
  }
  i = eq + 1;
  if (s.charAt(i) !== '(') throw new ParseError('covered components must be an inner list');
  i++;
  const covered: string[] = [];
  for (;;) {
    while (s.charAt(i) === ' ') i++;
    if (s.charAt(i) === ')') { i++; break; }
    if (s.charAt(i) !== '"') throw new ParseError('covered component must be a quoted string');
    i++;
    let id = '';
    while (i < s.length && s.charAt(i) !== '"') {
      const c = s.charAt(i);
      if (c === '\\') throw new ParseError('escapes are not allowed in covered components');
      id += c;
      i++;
      if (id.length > 128) throw new ParseError('covered component too long');
    }
    if (s.charAt(i) !== '"') throw new ParseError('unterminated covered component');
    i++;
    // Component parameters (e.g. ;sf) are not supported by this profile.
    if (s.charAt(i) === ';') throw new ParseError('component parameters are not supported');
    if (covered.includes(id)) throw new ParseError('duplicate covered component');
    covered.push(id);
    if (covered.length > 16) throw new ParseError('too many covered components');
    if (s.charAt(i) === ' ') continue;
    if (s.charAt(i) === ')') { i++; break; }
    throw new ParseError('bad covered components list');
  }
  const out: ParsedSignatureInput = { label, covered, params: s.slice(eq + 1) };
  const seen = new Set<string>();
  while (i < s.length) {
    if (s.charAt(i) !== ';') throw new ParseError('expected ";" before signature parameter');
    i++;
    let name = '';
    while (i < s.length && s.charAt(i) !== '=') { name += s.charAt(i); i++; }
    if (s.charAt(i) !== '=') throw new ParseError('signature parameters must have values');
    i++;
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) throw new ParseError('bad signature parameter name');
    if (seen.has(name)) throw new ParseError('duplicate signature parameter');
    seen.add(name);
    let value: string | number;
    if (s.charAt(i) === '"') {
      i++;
      let v = '';
      while (i < s.length && s.charAt(i) !== '"') {
        const c = s.charAt(i);
        if (c === '\\') {
          const n = s.charAt(i + 1);
          if (n !== '"' && n !== '\\') throw new ParseError('bad escape in string');
          v += n; i += 2; continue;
        }
        v += c; i++;
      }
      if (s.charAt(i) !== '"') throw new ParseError('unterminated string');
      i++;
      value = v;
    } else {
      let v = '';
      while (i < s.length && s.charAt(i) !== ';') { v += s.charAt(i); i++; }
      if (!/^-?\d{1,15}$/.test(v)) throw new ParseError('unsupported signature parameter value');
      value = Number(v);
    }
    if (name === 'created' || name === 'expires') {
      if (typeof value !== 'number' || value < 0) throw new ParseError(name + ' must be a non-negative integer');
      out[name] = value;
    } else if (name === 'nonce' || name === 'keyid' || name === 'alg' || name === 'tag' || name === 'card') {
      if (typeof value !== 'string') throw new ParseError(name + ' must be a string');
      out[name] = value;
    }
    // Unknown parameters are kept in the signed params string but otherwise ignored.
  }
  return out;
}

/** Parse "label=:<base64>:" and return the signature bytes. */
export function parseSignatureHeader(header: unknown, label: string): Uint8Array | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > MAX_HEADER_LEN) return null;
  const s = header.trim();
  const prefix = label + '=:';
  if (!s.startsWith(prefix) || !s.endsWith(':')) return null;
  const inner = s.slice(prefix.length, -1);
  if (inner.includes(':') || inner.includes(',')) return null; // exactly one signature
  return base64ToBytes(inner);
}

// ── signing ─────────────────────────────────────────────────────────────────

/** Anything that can produce a raw ML-DSA-65 signature and expose its public key (e.g. a PasskiAgent). */
export interface Rfc9421Signer {
  signMlDsa65Raw(message: Uint8Array): Uint8Array;
  mlDsa65PublicKey(): Uint8Array;
  /** Optional palias, e.g. juno-agent.passki.eth. */
  readonly fullName?: string | null;
}

export interface SignRfc9421Options {
  /** Palias to put in keyid (default signer.fullName). */
  palias?: string;
  /** Ephemeral $-capped Agent Card id (ac-...). */
  card?: string;
  /** Signature lifetime in seconds (1..300, default 120). */
  lifetimeSeconds?: number;
  /** Unix milliseconds (default Date.now()). */
  now?: number;
  /** Fixed nonce for tests (22-char base64url). */
  nonce?: string;
  /** Extra headers to include in the returned header set (e.g. content-type). */
  headers?: HeaderSource;
}

export interface SignedRfc9421Request {
  headers: Record<string, string>;
  signatureInput: string;
  signature: string;
  contentDigest: string | null;
  signatureBase: string;
  keyid: string;
  palias: string;
  nonce: string;
  created: number;
  expires: number;
  cardId: string | null;
}

function randomNonce(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

function serializeParams(covered: readonly string[], p: { created: number; expires: number; nonce: string; keyid: string; card?: string }): string {
  let s = '(' + covered.map((c) => JSON.stringify(c)).join(' ') + ')';
  s += ';created=' + p.created + ';expires=' + p.expires + ';nonce="' + p.nonce + '"';
  s += ';keyid="' + p.keyid + '";alg="' + PASSKI_KYA_ALG + '";tag="' + PASSKI_KYA_TAG + '"';
  if (p.card) s += ';card="' + p.card + '"';
  return s;
}

/** Sign an HTTP request descriptor with RFC 9421 + ML-DSA-65 (Passki KYA profile passki-kya-v1). */
export function signHttpRequestRfc9421(signer: Rfc9421Signer, req: Rfc9421RequestDescriptor, opts: SignRfc9421Options = {}): SignedRfc9421Request {
  const paliasInput = opts.palias ?? signer.fullName ?? null;
  const label = kyaPaliasLabel(paliasInput);
  if (!label) throw new Error('KYA signing needs the agent palias (e.g. juno-agent.passki.eth)');
  const keyid = PASSKI_KYA_KEYID_PREFIX + label + '.passki.eth';
  if (opts.card != null && !isKyaCardId(opts.card)) throw new Error('card must be an Agent Card id like ac-...');
  const lifetime = opts.lifetimeSeconds ?? PASSKI_KYA_DEFAULT_LIFETIME_S;
  if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > PASSKI_KYA_MAX_LIFETIME_S) {
    throw new Error('lifetimeSeconds must be an integer between 1 and ' + PASSKI_KYA_MAX_LIFETIME_S);
  }
  const nonce = opts.nonce ?? randomNonce();
  if (!NONCE_RE.test(nonce)) throw new Error('nonce must be a 128-bit base64url string (22 chars)');
  const created = Math.floor((opts.now ?? Date.now()) / 1000);
  const expires = created + lifetime;

  const t = targetParts(req.method, req.url);
  const body = bodyToBytes(req.body);
  const contentDigest = body ? computeContentDigest(body) : null;
  const existing = headerGetter(req.headers)('content-digest');
  if (existing != null && (!contentDigest || !verifyContentDigest(existing, body))) {
    throw new Error('Content-Digest header does not match the request body');
  }
  const covered = ['@method', '@authority', '@path'];
  if (t.query != null) covered.push('@query');
  if (contentDigest) covered.push('content-digest');
  const params = serializeParams(covered, { created, expires, nonce, keyid, ...(opts.card ? { card: opts.card } : {}) });
  const signatureBase = buildRfc9421SignatureBase(req, covered, params, contentDigest);

  const raw = signer.signMlDsa65Raw(te.encode(signatureBase));
  if (raw.length !== MLDSA65_SIGNATURE_SIZE) throw new Error('signer returned an invalid ML-DSA-65 signature');
  const pk = signer.mlDsa65PublicKey();
  if (pk.length !== MLDSA65_PUBLIC_KEY_SIZE) throw new Error('signer returned an invalid ML-DSA-65 public key');
  const ser = new Uint8Array(MLDSA65_SERIALIZED_SIGNATURE_SIZE);
  ser[0] = MLDSA65_FLAG;
  ser.set(raw, 1);
  ser.set(pk, 1 + MLDSA65_SIGNATURE_SIZE);
  const signature = PASSKI_KYA_SIGNATURE_LABEL + '=:' + bytesToBase64(ser) + ':';
  const signatureInput = PASSKI_KYA_SIGNATURE_LABEL + '=' + params;
  const headers: Record<string, string> = {
    ...headersToObject(opts.headers),
    ...(contentDigest ? { 'content-digest': contentDigest } : {}),
    'signature-input': signatureInput,
    signature,
  };
  return {
    headers, signatureInput, signature, contentDigest, signatureBase, keyid, palias: label + '.passki.eth',
    nonce, created, expires, cardId: opts.card ?? null,
  };
}

// ── verification ────────────────────────────────────────────────────────────

export type KyaResolvedKey =
  | null
  | undefined
  | string
  | Uint8Array
  | {
      /** Raw ML-DSA-65 public key (1952 bytes) if the resolver has it. */
      publicKey?: string | Uint8Array | null;
      /** Sui ML-DSA-65 address bound to the palias (passki.pq), if known. */
      pqAddress?: string | null;
      /** Whether the palias exists and is bound to an ML-DSA-65 key. */
      bound?: boolean;
    };

export type KyaKeyResolver = (keyid: string) => KyaResolvedKey | Promise<KyaResolvedKey>;

/** Atomically records a nonce; returns false if it was already used. */
export type KyaNonceConsumer = (nonceKey: string, expiresAtMs: number) => boolean | Promise<boolean>;

export interface VerifyRfc9421Options {
  resolvePublicKey: KyaKeyResolver;
  /** Replay protection. When omitted, replay is not checked (replayChecked=false). */
  consumeNonce?: KyaNonceConsumer;
  now?: number;
  maxSkewSeconds?: number;
  maxLifetimeSeconds?: number;
}

export type Rfc9421FailureReason =
  | 'missing_signature'
  | 'malformed_signature'
  | 'unsupported_component'
  | 'missing_required_component'
  | 'bad_tag'
  | 'bad_alg'
  | 'bad_keyid'
  | 'bad_card'
  | 'bad_nonce'
  | 'missing_created'
  | 'created_in_future'
  | 'missing_expires'
  | 'expired'
  | 'lifetime_too_long'
  | 'bad_url'
  | 'content_digest_missing'
  | 'content_digest_mismatch'
  | 'content_digest_unexpected'
  | 'unknown_key'
  | 'key_mismatch'
  | 'palias_unbound'
  | 'invalid_signature'
  | 'replayed_nonce'
  | 'replay_check_unavailable'
  | 'key_resolution_failed';

export interface VerifyRfc9421Result {
  ok: boolean;
  reason?: Rfc9421FailureReason;
  detail?: string;
  keyid?: string;
  palias?: string;
  cardId?: string | null;
  nonce?: string;
  created?: number;
  expires?: number;
  signerAddress?: string;
  boundAddress?: string | null;
  covered?: string[];
  replayChecked: boolean;
}

function fail(reason: Rfc9421FailureReason, detail: string, extra: Partial<VerifyRfc9421Result> = {}): VerifyRfc9421Result {
  return { ok: false, reason, detail, replayChecked: false, ...extra };
}

function normalizeResolved(r: KyaResolvedKey): { publicKey: Uint8Array | null; pqAddress: string | null; bound: boolean | null } | null {
  if (r == null) return null;
  if (r instanceof Uint8Array) return { publicKey: r, pqAddress: null, bound: null };
  if (typeof r === 'string') {
    if (/^0x[0-9a-fA-F]{64}$/.test(r)) return { publicKey: null, pqAddress: r.toLowerCase(), bound: true };
    const pk = base64ToBytes(r);
    return pk ? { publicKey: pk, pqAddress: null, bound: null } : null;
  }
  if (typeof r === 'object') {
    let publicKey: Uint8Array | null = null;
    if (r.publicKey instanceof Uint8Array) publicKey = r.publicKey;
    else if (typeof r.publicKey === 'string') publicKey = base64ToBytes(r.publicKey);
    const pqAddress = typeof r.pqAddress === 'string' && /^0x[0-9a-fA-F]{64}$/.test(r.pqAddress) ? r.pqAddress.toLowerCase() : null;
    const bound = typeof r.bound === 'boolean' ? r.bound : null;
    return { publicKey, pqAddress, bound };
  }
  return null;
}

/**
 * Verify an RFC 9421 Passki KYA signature on a request descriptor. Pure and fail-closed: any parse error,
 * missing parameter, skew/expiry violation, digest mismatch, key-binding failure, bad signature or replay
 * returns ok:false with a reason code.
 */
export async function verifyHttpRequestRfc9421(req: Rfc9421RequestDescriptor, opts: VerifyRfc9421Options): Promise<VerifyRfc9421Result> {
  const get = headerGetter(req.headers);
  const sigInputHeader = get('signature-input');
  const sigHeader = get('signature');
  if (!sigInputHeader || !sigHeader) return fail('missing_signature', 'Signature-Input and Signature headers are required');

  let parsed: ParsedSignatureInput;
  try { parsed = parseSignatureInput(sigInputHeader); } catch (e) {
    return fail('malformed_signature', e instanceof Error ? e.message : 'malformed Signature-Input');
  }
  const info: Partial<VerifyRfc9421Result> = { covered: parsed.covered };
  if (parsed.tag !== PASSKI_KYA_TAG) return fail('bad_tag', 'tag must be "' + PASSKI_KYA_TAG + '"', info);
  if (parsed.alg !== PASSKI_KYA_ALG) return fail('bad_alg', 'alg must be "' + PASSKI_KYA_ALG + '"', info);
  const kid = parseKyaKeyId(parsed.keyid);
  if (!kid) return fail('bad_keyid', 'keyid must be ' + PASSKI_KYA_KEYID_PREFIX + '<palias>', info);
  info.keyid = parsed.keyid;
  info.palias = kid.palias;
  if (parsed.card !== undefined) {
    if (!isKyaCardId(parsed.card)) return fail('bad_card', 'card must be an Agent Card id like ac-...', info);
    info.cardId = parsed.card;
  } else info.cardId = null;

  // Covered components.
  const allowed = new Set(['@method', '@authority', '@path', '@query', 'content-digest']);
  for (const c of parsed.covered) if (!allowed.has(c)) return fail('unsupported_component', 'unsupported covered component', info);
  for (const c of ['@method', '@authority', '@path']) {
    if (!parsed.covered.includes(c)) return fail('missing_required_component', 'signature must cover ' + c, info);
  }
  let t: TargetParts;
  try { t = targetParts(req.method, req.url); } catch (e) {
    return fail('bad_url', e instanceof Error ? e.message : 'bad request target', info);
  }
  if (t.query != null && !parsed.covered.includes('@query')) return fail('missing_required_component', 'signature must cover @query when the URL has a query', info);

  // Time: created, expires, lifetime, skew.
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const skew = opts.maxSkewSeconds ?? PASSKI_KYA_DEFAULT_MAX_SKEW_S;
  const maxLife = opts.maxLifetimeSeconds ?? PASSKI_KYA_MAX_LIFETIME_S;
  if (parsed.created === undefined) return fail('missing_created', 'created is required', info);
  if (parsed.expires === undefined) return fail('missing_expires', 'expires is required', info);
  info.created = parsed.created;
  info.expires = parsed.expires;
  if (parsed.created > now + skew) return fail('created_in_future', 'created is in the future beyond allowed clock skew', info);
  if (parsed.expires <= parsed.created) return fail('lifetime_too_long', 'expires must be after created', info);
  if (parsed.expires - parsed.created > maxLife) return fail('lifetime_too_long', 'signature lifetime exceeds ' + maxLife + ' s', info);
  if (now > parsed.expires + skew) return fail('expired', 'signature has expired', info);

  // Nonce.
  if (!parsed.nonce || !NONCE_RE.test(parsed.nonce) || base64UrlToBytes(parsed.nonce)?.length !== 16) {
    return fail('bad_nonce', 'nonce must be a 128-bit base64url string', info);
  }
  info.nonce = parsed.nonce;

  // Body integrity.
  let body: Uint8Array | null;
  try { body = bodyToBytes(req.body); } catch { return fail('content_digest_mismatch', 'unsupported body type', info); }
  const digestHeader = get('content-digest');
  const coversDigest = parsed.covered.includes('content-digest');
  if (body) {
    if (!coversDigest || digestHeader == null) return fail('content_digest_missing', 'request body must be covered by Content-Digest', info);
    if (!verifyContentDigest(digestHeader, body)) return fail('content_digest_mismatch', 'Content-Digest does not match the request body', info);
  } else if (coversDigest) {
    if (digestHeader == null) return fail('content_digest_missing', 'content-digest is covered but the header is missing', info);
    if (!verifyContentDigest(digestHeader, null)) return fail('content_digest_mismatch', 'Content-Digest does not match the empty body', info);
  } else if (digestHeader != null) {
    return fail('content_digest_unexpected', 'Content-Digest header present but not covered by the signature', info);
  }

  // Signature bytes: Sui serialized (0x07 || sig || pubkey) or raw 3309-byte ML-DSA-65.
  const sigBytes = parseSignatureHeader(sigHeader, parsed.label);
  if (!sigBytes) return fail('malformed_signature', 'Signature must be ' + parsed.label + '=:<base64>:', info);
  let rawSig: Uint8Array;
  let embeddedPk: Uint8Array | null = null;
  if (sigBytes.length === MLDSA65_SERIALIZED_SIGNATURE_SIZE && sigBytes[0] === MLDSA65_FLAG) {
    rawSig = sigBytes.subarray(1, 1 + MLDSA65_SIGNATURE_SIZE);
    embeddedPk = sigBytes.subarray(1 + MLDSA65_SIGNATURE_SIZE);
  } else if (sigBytes.length === MLDSA65_SIGNATURE_SIZE) {
    rawSig = sigBytes;
  } else {
    return fail('malformed_signature', 'signature length is not ML-DSA-65', info);
  }

  // Key resolution + palias binding.
  let resolved: ReturnType<typeof normalizeResolved>;
  try { resolved = normalizeResolved(await opts.resolvePublicKey(parsed.keyid!)); } catch {
    return fail('key_resolution_failed', 'could not resolve keyid', info);
  }
  if (!resolved) return fail('unknown_key', 'keyid did not resolve to a Passki palias key', info);
  if (resolved.bound === false || (resolved.bound === true && !resolved.pqAddress && !resolved.publicKey)) {
    return fail('palias_unbound', 'palias is not claimed or has no bound ML-DSA-65 key', info);
  }
  let pk: Uint8Array | null = embeddedPk;
  if (resolved.publicKey) {
    if (resolved.publicKey.length !== MLDSA65_PUBLIC_KEY_SIZE) return fail('unknown_key', 'resolved public key is not ML-DSA-65', info);
    if (embeddedPk && !constantTimeEqual(embeddedPk, resolved.publicKey)) return fail('key_mismatch', 'signature public key differs from resolved key', info);
    pk = resolved.publicKey;
  }
  if (!pk) return fail('unknown_key', 'no ML-DSA-65 public key available for keyid', info);
  const signerAddress = mlDsa65PublicKeyToSuiAddress(pk);
  info.signerAddress = signerAddress;
  info.boundAddress = resolved.pqAddress;
  if (resolved.pqAddress && resolved.pqAddress !== signerAddress.toLowerCase()) {
    return fail('key_mismatch', 'signing key is not the ML-DSA-65 key bound to ' + kid.palias, info);
  }
  if (!resolved.pqAddress && !resolved.publicKey) return fail('palias_unbound', 'palias has no bound ML-DSA-65 key', info);

  // Signature over the canonical base.
  let base: string;
  try { base = buildRfc9421SignatureBase(req, parsed.covered, parsed.params, digestHeader); } catch (e) {
    return fail('malformed_signature', e instanceof Error ? e.message : 'cannot build signature base', info);
  }
  let valid = false;
  try { valid = ml_dsa65.verify(rawSig, te.encode(base), pk); } catch { valid = false; }
  if (!valid) return fail('invalid_signature', 'ML-DSA-65 signature does not verify over the RFC 9421 signature base', info);

  // Replay (only after the signature is proven valid, so forged requests cannot burn nonces).
  let replayChecked = false;
  if (opts.consumeNonce) {
    const nonceKey = 'kya-rfc9421:' + kid.label + ':' + parsed.nonce;
    let fresh: boolean;
    try { fresh = await opts.consumeNonce(nonceKey, (parsed.expires + skew) * 1000); } catch {
      return fail('replay_check_unavailable', 'nonce replay store unavailable', info);
    }
    replayChecked = true;
    if (!fresh) return fail('replayed_nonce', 'nonce has already been used', { ...info, replayChecked });
  }
  return { ok: true, ...info, replayChecked };
}

/** In-memory nonce consumer (tests, single-process verifiers). Entries expire with the signature. */
export function createMemoryNonceConsumer(nowFn: () => number = () => Date.now()): KyaNonceConsumer & { size(): number } {
  const seen = new Map<string, number>();
  const fn = ((key: string, expiresAtMs: number) => {
    const now = nowFn();
    if (seen.size > 10000) for (const [k, exp] of seen) if (exp <= now) seen.delete(k);
    const exp = seen.get(key);
    if (exp != null && exp > now) return false;
    seen.set(key, expiresAtMs);
    return true;
  }) as KyaNonceConsumer & { size(): number };
  fn.size = () => seen.size;
  return fn;
}

/**
 * Online key resolver: fetches the keyid's public palias record (GET https://passki.xyz/api/pq/name/<label>)
 * and returns its bound ML-DSA-65 address. The keyid is validated (fixed https://passki.xyz origin and path)
 * before any request is made, so a hostile Signature-Input can never steer the fetch elsewhere.
 */
export function createPasskiOnlineKeyResolver(opts: { api?: string; fetch?: typeof fetch } = {}): KyaKeyResolver {
  const f = opts.fetch ?? fetch;
  let origin = 'https://passki.xyz';
  if (opts.api) {
    let u: URL;
    try { u = new URL(opts.api); } catch { throw new Error('Passki API must be a valid http(s) URL'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Passki API must use http:// or https://');
    origin = u.origin;
  }
  return async (keyid: string) => {
    const kid = parseKyaKeyId(keyid);
    if (!kid) return null;
    const res = await f(origin + '/api/pq/name/' + kid.label, { headers: { accept: 'application/json' }, redirect: 'manual' });
    if (res.status === 404) return { bound: false };
    if (!res.ok) throw new Error('palias lookup failed: HTTP ' + res.status);
    const j = (await res.json().catch(() => null)) as { ok?: boolean; bound?: boolean; pqAddress?: string | null } | null;
    if (!j || j.ok !== true) return { bound: false };
    if (!j.bound || typeof j.pqAddress !== 'string') return { bound: false };
    return { bound: true, pqAddress: j.pqAddress };
  };
}

/** Decode a UTF-8 body for display/debug (never throws). */
export function decodeBodyUtf8(bytes: Uint8Array): string {
  return td.decode(bytes);
}
