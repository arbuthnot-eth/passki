/**
 * Web Bot Auth verifier (draft-ietf-webbotauth-httpsig-protocol-01): the open standard that declared agents and
 * crawlers use to sign HTTP requests. RFC 9421 signature, tag "web-bot-auth", Ed25519, with the public key published at
 * the HTTPS URL named in Signature-Agent.
 *
 * A valid signature proves one thing: whoever controls that URL signed this message. It does not say the operator is
 * honest or allowed to do what the request asks, so callers must still apply their own policy.
 *
 * Three outcomes, kept apart as the draft asks (Appendix C.1):
 *   verified    signature and published key both check out
 *   invalid     the signature, covered components or freshness are wrong
 *   unverified  not enough information, for example the key directory could not be read
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base64ToBytes, bytesToBase64, headersToObject, verifyContentDigest, type BodyInput, type HeaderSource } from '../../packages/passki-agent/src/rfc9421.js';

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const WEB_BOT_AUTH_WELL_KNOWN = '/.well-known/http-message-signatures-directory';
const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
/** The draft recommends that expires is at most 24 hours after created. */
const MAX_LIFETIME_S = 24 * 3600;
const MAX_SKEW_S = 60;
const MAX_HEADER = 8192;
const MAX_SIGNATURES = 3;
const MAX_COMPONENTS = 32;
const MAX_DIRECTORY_BYTES = 64 * 1024;
const MAX_DIRECTORY_KEYS = 32;
const FETCH_TIMEOUT_MS = 3_000;
const CACHE_MAX_MS = 10 * 60_000;
const CACHE_MIN_MS = 60_000;
const FAILURE_CACHE_MS = 60_000;
const CACHE_ENTRIES = 1000;
/** Limits per host name, so one name cannot push others out of the cache or be flooded with fetches through us. */
const HOST_CACHE_ENTRIES = 16;
const HOST_FETCHES_PER_MINUTE = 20;
/** RFC 9421 Appendix B.1.4 example key. Its private half is public, so it proves nothing. */
const KNOWN_TEST_KEYS = new Set(['poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U']);

export interface WebBotAuthRequest { method: string; url: string; headers?: HeaderSource; body?: BodyInput }

export interface DirectoryKey { keyid: string; publicKey: Uint8Array; notBefore: number | null; expires: number | null }
/** Published Ed25519 keys at a Signature-Agent URL, or null when they could not be read. */
/** mayFetch is asked only before fetching a directory that is not known yet; false means it is reported as unavailable. */
/** requestOrigin is the Worker request URL, used to recognize this deployment's own directory. */
export type DirectoryResolver = (agentUrl: string, mayFetch?: () => boolean, requestOrigin?: string) => Promise<DirectoryKey[] | null>;

/** Durable Object binding that stores Passki's public Web Bot Auth keys. */
export interface WebBotAuthDirectoryHub {
  idFromName(name: string): unknown;
  get(id: unknown): { webBotAuthListKeys(): Promise<Array<{ x: string }>> };
}

export type LocalDirectoryLoader = () => Promise<unknown> | unknown;

const PASSKI_DIRECTORY_HOSTS = new Set(['passki.xyz', 'www.passki.xyz']);

export interface WebBotAuthDeps {
  resolveDirectory: DirectoryResolver;
  /** Atomic single-use check for a signature that carries a nonce. */
  consumeNonce?: (key: string, expiresAtMs: number) => boolean | Promise<boolean>;
  now?: number;
  /** Tests only: accept the published example key and its far-future expiry. */
  allowTestVectors?: boolean;
}

export interface WebBotAuthResult {
  outcome: 'verified' | 'invalid' | 'unverified';
  reason: string;
  /** Verified identity: the normalized URL whose keys verified the request. Null unless verified. */
  agentUrl: string | null;
  /** What the caller claims. Never attach policy to it. */
  claimedAgent: string | null;
  keyid: string | null;
  /** True when the signature covers this method and this exact path and query, not only the host. */
  requestBound: boolean;
  /** True when the signature also covers the body (or there is none). */
  bodyBound: boolean;
  replayChecked: boolean;
}

// ── structured field parsing (the RFC 8941 subset these headers use) ────────

interface Param { key: string; value: string | number | true }
interface Component { name: string; params: Param[]; raw: string }
interface SignatureInput { label: string; components: Component[]; params: Map<string, string | number | true>; raw: string }

const KEY_RE = /^[a-z*][a-z0-9_\-.*]*/;

class Cursor {
  i = 0;
  constructor(readonly s: string) {}
  get done() { return this.i >= this.s.length; }
  ws() { while (this.s[this.i] === ' ' || this.s[this.i] === '\t') this.i++; }
  eat(ch: string): boolean { if (this.s[this.i] === ch) { this.i++; return true; } return false; }
  need(ch: string) { if (!this.eat(ch)) throw new Error('expected ' + ch); }
  key(): string { const m = KEY_RE.exec(this.s.slice(this.i)); if (!m) throw new Error('bad key'); this.i += m[0].length; return m[0]; }
  string(): string {
    this.need('"');
    let out = '';
    for (;;) {
      const c = this.s[this.i++];
      if (c === undefined) throw new Error('unterminated string');
      if (c === '"') return out;
      if (c === '\\') { const n = this.s[this.i++]; if (n !== '"' && n !== '\\') throw new Error('bad escape'); out += n; continue; }
      if (c < ' ' || c > '~') throw new Error('bad character');
      out += c;
    }
  }
  params(): Param[] {
    const out: Param[] = [];
    while (this.eat(';')) {
      this.ws();
      const key = this.key();
      let value: string | number | true = true;
      if (this.eat('=')) {
        if (this.s[this.i] === '"') value = this.string();
        else { const m = /^-?\d{1,15}(?![\d.])/.exec(this.s.slice(this.i)); if (!m) throw new Error('bad parameter'); this.i += m[0].length; value = Number(m[0]); }
      }
      if (out.some((p) => p.key === key)) throw new Error('duplicate parameter');
      out.push({ key, value });
    }
    return out;
  }
  /** Move to the next dictionary member; false at the end. */
  next(): boolean {
    this.ws();
    if (this.done) return false;
    this.need(',');
    this.ws();
    if (this.done) throw new Error('trailing comma');
    return true;
  }
}

function parseSignatureInputs(header: string): SignatureInput[] {
  const c = new Cursor(header.trim());
  const out: SignatureInput[] = [];
  do {
    const label = c.key();
    c.need('=');
    const start = c.i;
    c.need('(');
    const components: Component[] = [];
    for (;;) {
      while (c.eat(' ')) { /* inner list separator */ }
      if (c.eat(')')) break;
      const from = c.i;
      const name = c.string();
      const params = c.params();
      components.push({ name, params, raw: c.s.slice(from, c.i) });
      if (components.length > MAX_COMPONENTS) throw new Error('too many components');
      if (c.s[c.i] !== ' ' && c.s[c.i] !== ')') throw new Error('bad inner list');
    }
    const params = new Map(c.params().map((p) => [p.key, p.value]));
    if (out.some((x) => x.label === label)) throw new Error('duplicate label');
    out.push({ label, components, params, raw: c.s.slice(start, c.i) });
  } while (c.next());
  return out;
}

function parseSignatures(header: string): Map<string, Uint8Array> {
  const c = new Cursor(header.trim());
  const out = new Map<string, Uint8Array>();
  do {
    const label = c.key();
    c.need('=');
    c.need(':');
    const end = c.s.indexOf(':', c.i);
    const bytes = end < 0 ? null : base64ToBytes(c.s.slice(c.i, end));
    if (!bytes || out.has(label)) throw new Error('bad signature value');
    c.i = end + 1;
    c.params();
    out.set(label, bytes);
  } while (c.next());
  return out;
}

/** Signature-Agent members by label. The older bare-string form is one member under the empty label. */
function parseSignatureAgent(header: string): Map<string, string> {
  const c = new Cursor(header.trim());
  const out = new Map<string, string>();
  if (c.s[0] === '"') {
    const v = c.string();
    if (!c.done) throw new Error('bad Signature-Agent');
    return out.set('', v);
  }
  do {
    const label = c.key();
    c.need('=');
    const v = c.string();
    const params = c.params();
    if (out.has(label)) throw new Error('duplicate Signature-Agent member');
    if (!params.length) out.set(label, v); // The draft says to ignore members that carry parameters.
  } while (c.next());
  return out;
}

// ── key directory ───────────────────────────────────────────────────────────

/**
 * The URL to fetch and the identifier it stands for, or null when it is not a public https URL. Older signers send
 * only their origin, which earlier drafts resolved at the well-known path; draft-01 fetches the value as sent.
 */
export function resolveAgentUrl(value: string): { fetchUrl: string; id: string } | null {
  if (value.length > 2048) return null;
  let u: URL;
  try { u = new URL(value); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  // Public DNS names only: no IP literals, single-label or internal names.
  if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/.test(host)) return null;
  if (/\.(?:local|localhost|internal|intranet|lan|home|corp|arpa|onion)$/.test(host)) return null;
  u.hostname = host;
  // One spelling per path (RFC 3986 6.2.2), or an agent could mint a new identity with every escape.
  u.pathname = u.pathname.replace(/%([0-9a-f]{2})/gi, (_m, x: string) => { const c = String.fromCharCode(parseInt(x, 16)); return /[A-Za-z0-9._~-]/.test(c) ? c : '%' + x.toUpperCase(); });
  if (u.pathname === '/' && !u.search) u.pathname = WEB_BOT_AUTH_WELL_KNOWN;
  return { fetchUrl: u.href, id: u.origin + u.pathname };
}

/**
 * True when Signature-Agent names this Worker's own well-known directory: passki.xyz, www.passki.xyz,
 * or the incoming request's host. Those keys live in the Durable Object, so they must not be fetched over HTTP.
 */
export function isLocalWebBotAuthDirectory(agentUrl: string, requestOrigin?: string | null): boolean {
  const target = resolveAgentUrl(agentUrl);
  if (!target) return false;
  const u = new URL(target.fetchUrl);
  if (u.pathname !== WEB_BOT_AUTH_WELL_KNOWN || u.search) return false;
  if (PASSKI_DIRECTORY_HOSTS.has(u.hostname)) return true;
  if (!requestOrigin) return false;
  try {
    return u.hostname === new URL(requestOrigin).hostname.toLowerCase().replace(/\.$/, '');
  } catch { return false; }
}

/** Same Durable Object read that serves GET /.well-known/http-message-signatures-directory. */
export async function readPasskiWebBotAuthDirectory(hub?: WebBotAuthDirectoryHub | null): Promise<{ keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; x: string }> }> {
  let keys: Array<{ kty: 'OKP'; crv: 'Ed25519'; x: string }> = [];
  if (hub) {
    try {
      const listed = await hub.get(hub.idFromName('web-bot-auth-directory')).webBotAuthListKeys();
      keys = listed.map((k) => ({ kty: 'OKP' as const, crv: 'Ed25519' as const, x: k.x }));
    } catch { keys = []; }
  }
  return { keys };
}

const b64url = (b: Uint8Array) => bytesToBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** RFC 8037 Appendix A.3 thumbprint of an Ed25519 key. */
export function ed25519Thumbprint(x: string): string {
  return b64url(sha256(new TextEncoder().encode('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}')));
}

/** Ed25519 signing keys of a JWK Set. keyid is always computed here; the directory's own labels are not trusted. */
export function parseDirectory(json: unknown): DirectoryKey[] | null {
  const keys = (json as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length > MAX_DIRECTORY_KEYS) return null;
  const out: DirectoryKey[] = [];
  for (const k of keys as Array<Record<string, unknown> | null>) {
    if (!k || k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(k.x)) continue;
    if (k.use !== undefined && k.use !== 'sig') continue;
    const publicKey = base64ToBytes(k.x.replace(/-/g, '+').replace(/_/g, '/') + '=');
    if (!publicKey || publicKey.length !== 32 || b64url(publicKey) !== k.x) continue;
    if ((k.nbf !== undefined && typeof k.nbf !== 'number') || (k.exp !== undefined && typeof k.exp !== 'number')) continue;
    out.push({ keyid: ed25519Thumbprint(k.x), publicKey, notBefore: (k.nbf as number | undefined) ?? null, expires: (k.exp as number | undefined) ?? null });
  }
  return out;
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all);
}

/**
 * Fetch key directories with the draft's limits: https only, no redirects, 200 only, bounded size, keys and time.
 * A host is fetched at most a few times a minute per Worker instance. Results are cached per URL, concurrent fetches are shared, and a failed refresh keeps the last good copy for a while.
 */
export function createDirectoryResolver(opts: { fetch?: typeof fetch; now?: () => number; loadLocalDirectory?: LocalDirectoryLoader } = {}): DirectoryResolver {
  const f = opts.fetch ?? ((i: RequestInfo | URL, init?: RequestInit) => fetch(i, init));
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { keys: DirectoryKey[] | null; fresh: number; fetchedAt: number }>();
  const recent = new Map<string, number[]>();
  const inflight = new Map<string, Promise<DirectoryKey[] | null>>();

  const loadLocal = async (): Promise<DirectoryKey[] | null> => {
    try {
      const raw = await opts.loadLocalDirectory!();
      if (raw == null) return null;
      const keys = Array.isArray(raw) ? raw : (raw as { keys?: unknown }).keys;
      return parseDirectory(buildWebBotAuthDirectory(keys ?? raw));
    } catch { return null; }
  };

  const load = async (url: string): Promise<{ keys: DirectoryKey[] | null; ttl: number }> => {
    try {
      const res = await f(url, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: DIRECTORY_MEDIA_TYPE + ', application/json;q=0.5' } });
      if (res.status !== 200) { await res.body?.cancel(); return { keys: null, ttl: FAILURE_CACHE_MS }; }
      const text = await readCapped(res, MAX_DIRECTORY_BYTES);
      const keys = text === null ? null : parseDirectory(JSON.parse(text));
      const age = /(?:^|[,\s])max-age=(\d{1,9})/.exec(res.headers.get('cache-control') ?? '');
      return { keys, ttl: keys ? Math.min(CACHE_MAX_MS, Math.max(CACHE_MIN_MS, age ? Number(age[1]) * 1000 : 0)) : FAILURE_CACHE_MS };
    } catch { return { keys: null, ttl: FAILURE_CACHE_MS }; }
  };

  return async (agentUrl, mayFetch, requestOrigin) => {
    if (opts.loadLocalDirectory && isLocalWebBotAuthDirectory(agentUrl, requestOrigin)) return loadLocal();
    const target = resolveAgentUrl(agentUrl);
    if (!target) return null;
    const url = target.fetchUrl;
    const hit = cache.get(url);
    if (hit && hit.fresh > now()) return hit.keys;
    let p = inflight.get(url);
    if (!p) {
      if (!hit?.keys && mayFetch && !mayFetch()) return null;
      const u = new URL(url);
      const host = u.host;
      // Only new, caller-chosen URLs use the budget. Refreshing a known directory or reading the well-known one is
      // already limited by the cache, and must go on when someone floods this host with junk.
      if (!hit?.keys && !(u.pathname === WEB_BOT_AUTH_WELL_KNOWN && !u.search)) {
        const bucket = host + (u.search ? '?' : '');
        const minute = now() - 60_000;
        const times = (recent.get(bucket) ?? []).filter((x) => x > minute);
        if (times.length >= HOST_FETCHES_PER_MINUTE) return null;
        times.push(now());
        recent.delete(bucket);
        recent.set(bucket, times);
        while (recent.size > CACHE_ENTRIES) recent.delete(recent.keys().next().value!);
      }
      p = load(url).then(({ keys, ttl }) => {
        const t = now();
        const old = cache.get(url);
        // An outage is not evidence that a key was removed, but do not rely on an old copy for more than an hour.
        const keep = !keys && old?.keys && t - old.fetchedAt < 3_600_000;
        cache.delete(url);
        cache.set(url, keep ? { ...old, fresh: t + ttl } : { keys, fresh: t + ttl, fetchedAt: t });
        // Over the host limit, drop failures first, then URLs with a query, then the oldest.
        const rank = (k: string) => (!cache.get(k)!.keys ? 0 : k.includes('?') ? 1 : 2);
        const same = [...cache.keys()].filter((k) => new URL(k).host === host).sort((x, y) => rank(x) - rank(y));
        for (const k of same.slice(0, Math.max(0, same.length - HOST_CACHE_ENTRIES))) cache.delete(k);
        // Drop failures before good entries.
        if (cache.size > CACHE_ENTRIES) for (const [k, v] of cache) if (!v.keys) { cache.delete(k); break; }
        while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
        return keep ? old.keys : keys;
      }).finally(() => { inflight.delete(url); });
      inflight.set(url, p);
    }
    return p;
  };
}

// ── verification ────────────────────────────────────────────────────────────

/** Is every signature on the request Web Bot Auth? Any other or malformed signature means no, so it gets the stricter check. */
export function onlyWebBotAuth(headers: HeaderSource | undefined): boolean {
  const input = headersToObject(headers)['signature-input'];
  if (!input || input.length > MAX_HEADER) return false;
  try { return parseSignatureInputs(input).every((s) => s.params.get('tag') === WEB_BOT_AUTH_TAG); } catch { return false; }
}

const paramText = (c: Component, key: string) => { const v = c.params.find((p) => p.key === key)?.value; return typeof v === 'string' ? v : null; };

/** Value of one covered component, or null when this verifier cannot reproduce it. */
function componentValue(c: Component, method: string, url: URL, h: Record<string, string>, agents: Map<string, string>): string | null {
  if (c.name === 'signature-agent' && c.params.length === 1 && c.params[0]!.key === 'key') {
    const v = agents.get(paramText(c, 'key') ?? '');
    return v === undefined ? null : '"' + v.replace(/(["\\])/g, '\\$1') + '"';
  }
  if (c.params.length) return null;
  switch (c.name) {
    case '@method': return method;
    case '@authority': return url.host.toLowerCase();
    case '@scheme': return url.protocol.slice(0, -1);
    case '@target-uri': return url.href;
    case '@path': return url.pathname;
    case '@query': return url.search || '?';
    default: return c.name.startsWith('@') || c.name !== c.name.toLowerCase() ? null : h[c.name]?.trim() ?? null;
  }
}

async function verifyOne(sig: SignatureInput, value: Uint8Array | undefined, req: WebBotAuthRequest, url: URL, h: Record<string, string>, agents: Map<string, string>, deps: WebBotAuthDeps): Promise<WebBotAuthResult> {
  const keyid = sig.params.get('keyid');
  const names = new Set(sig.components.filter((c) => !c.params.length).map((c) => c.name));
  const legacy = agents.has('');
  const claimed = agents.get(legacy ? '' : sig.label) ?? null;
  const hasBody = req.body != null && req.body !== '' && !(req.body instanceof Uint8Array && !req.body.length);
  const base: WebBotAuthResult = {
    outcome: 'invalid', reason: '', agentUrl: null, claimedAgent: claimed, keyid: typeof keyid === 'string' ? keyid.slice(0, 128) : null,
    requestBound: names.has('@method') && (names.has('@target-uri') || (names.has('@authority') && names.has('@path') && (names.has('@query') || !url.search))),
    bodyBound: !hasBody || names.has('content-digest'), replayChecked: false,
  };
  const end = (outcome: WebBotAuthResult['outcome'], reason: string): WebBotAuthResult => ({ ...base, outcome, reason });

  if (!value) return end('invalid', 'missing_signature');
  const created = sig.params.get('created'), expires = sig.params.get('expires');
  if (typeof keyid !== 'string' || typeof created !== 'number' || typeof expires !== 'number') return end('invalid', 'missing_parameter');
  const nowS = (deps.now ?? Date.now()) / 1000;
  if (created > nowS + MAX_SKEW_S) return end('invalid', 'created_in_future');
  if (expires <= nowS) return end('invalid', 'expired');
  if (expires <= created || (!deps.allowTestVectors && expires - created > MAX_LIFETIME_S)) return end('invalid', 'lifetime_too_long');
  if (new Set(sig.components.map((c) => c.raw)).size !== sig.components.length) return end('invalid', 'duplicate_component');
  if (!names.has('@authority') && !names.has('@target-uri')) return end('invalid', 'host_not_covered');
  const coversAgent = legacy ? names.has('signature-agent') : sig.components.some((c) => c.name === 'signature-agent' && paramText(c, 'key') === sig.label);
  if (!claimed || !coversAgent) return end('invalid', 'signature_agent_not_covered');
  const alg = sig.params.get('alg');
  if (alg !== undefined && alg !== 'ed25519') return end('unverified', 'unsupported_algorithm');
  if (!deps.allowTestVectors && KNOWN_TEST_KEYS.has(keyid)) return end('invalid', 'test_key');

  const lines: string[] = [];
  for (const c of sig.components) {
    const v = componentValue(c, req.method.toUpperCase(), url, h, agents);
    if (v === null) return end(c.params.length || c.name.startsWith('@') ? 'unverified' : 'invalid', 'component_unavailable');
    lines.push(c.raw + ': ' + v);
  }
  lines.push('"@signature-params": ' + sig.raw);
  if (names.has('content-digest') && hasBody && !verifyContentDigest(h['content-digest'], req.body)) return end('invalid', 'content_digest_mismatch');

  const target = resolveAgentUrl(claimed);
  if (!target) return end('invalid', 'bad_signature_agent_url');
  // Looked up by URL first, then key: a key learned from one URL never vouches for another.
  const keys = await deps.resolveDirectory(claimed);
  if (!keys) return end('unverified', 'directory_unavailable');
  const key = keys.find((k) => k.keyid === keyid);
  if (!key) return end('unverified', 'key_not_in_directory');
  if ((key.notBefore !== null && key.notBefore > nowS + MAX_SKEW_S) || (key.expires !== null && key.expires <= nowS)) return end('invalid', 'key_outside_validity');
  let ok = false;
  try { ok = value.length === 64 && ed25519.verify(value, new TextEncoder().encode(lines.join('\n')), key.publicKey, { zip215: false }); } catch { ok = false; }
  if (!ok) return end('invalid', 'bad_signature');

  const nonce = sig.params.get('nonce');
  if (typeof nonce === 'string' && nonce && deps.consumeNonce) {
    const digest = b64url(sha256(new TextEncoder().encode(target.id + '\n' + keyid + '\n' + nonce)));
    if (!(await deps.consumeNonce('web-bot-auth:' + digest, expires * 1000 + MAX_SKEW_S * 1000))) return end('invalid', 'replayed');
    base.replayChecked = true;
  }
  return { ...base, outcome: 'verified', reason: 'verified', agentUrl: target.id };
}

export interface WebBotAuthDirectoryJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid: string;
  use: 'sig';
}

export interface WebBotAuthDirectory {
  keys: WebBotAuthDirectoryJwk[];
}

const DIRECTORY_HEADERS = {
  'content-type': DIRECTORY_MEDIA_TYPE,
  'access-control-allow-origin': '*',
  'cache-control': 'public, max-age=300',
} as const;

/** Build a public JWK Set. Private material (`d`) and non-Ed25519 keys are dropped. kid is always the RFC 7638 thumbprint. */
export function buildWebBotAuthDirectory(keys: unknown): WebBotAuthDirectory {
  const list = Array.isArray(keys) ? keys : [];
  const out: WebBotAuthDirectoryJwk[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const k = raw as Record<string, unknown>;
    if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(k.x)) continue;
    const kid = ed25519Thumbprint(k.x);
    if (seen.has(kid)) continue;
    seen.add(kid);
    out.push({ kty: 'OKP', crv: 'Ed25519', x: k.x, kid, use: 'sig' });
    if (out.length >= MAX_DIRECTORY_KEYS) break;
  }
  return { keys: out };
}

/** HTTP response for GET /.well-known/http-message-signatures-directory. */
export function handleHttpMessageSignaturesDirectory(directory: { keys: unknown }): Response {
  const body = buildWebBotAuthDirectory(directory.keys);
  return new Response(JSON.stringify(body), { status: 200, headers: DIRECTORY_HEADERS });
}

/** Alias used by callers that verify an inbound Request-like object. */
export async function verifyWebBotAuthRequest(req: WebBotAuthRequest, deps: WebBotAuthDeps): Promise<WebBotAuthResult> {
  return verifyWebBotAuth(req, deps);
}

/** Verify the request's Web Bot Auth signatures. The first verified one wins; otherwise the first result is returned. */
export async function verifyWebBotAuth(req: WebBotAuthRequest, deps: WebBotAuthDeps): Promise<WebBotAuthResult> {
  const none = (reason: string): WebBotAuthResult => ({ outcome: 'invalid', reason, agentUrl: null, claimedAgent: null, keyid: null, requestBound: false, bodyBound: false, replayChecked: false });
  const h = headersToObject(req.headers);
  const input = h['signature-input'] ?? '', signature = h['signature'] ?? '', agent = h['signature-agent'] ?? '';
  if (!input || !signature || !agent) return none('missing_header');
  if (input.length > MAX_HEADER || signature.length > MAX_HEADER || agent.length > MAX_HEADER) return none('header_too_large');
  let url: URL, sigs: SignatureInput[], values: Map<string, Uint8Array>, agents: Map<string, string>;
  try {
    url = new URL(req.url);
    sigs = parseSignatureInputs(input).filter((s) => s.params.get('tag') === WEB_BOT_AUTH_TAG).slice(0, MAX_SIGNATURES);
    values = parseSignatures(signature);
    agents = parseSignatureAgent(agent);
  } catch { return none('malformed_header'); }
  let first: WebBotAuthResult | null = null;
  for (const s of sigs) {
    const r = await verifyOne(s, values.get(s.label), req, url, h, agents, deps);
    if (r.outcome === 'verified') return r;
    first ??= r;
  }
  return first ?? none('no_web_bot_auth_signature');
}
