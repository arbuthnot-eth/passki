/**
 * Passki Know Your Agent (KYA) Risk Gate.
 *
 * Classifies any incoming HTTP request into one of four postures, in the spirit of Plaid KYA,
 * Visa Trusted Agent Protocol and Cloudflare Web Bot Auth:
 *
 *   declared_verified   valid RFC 9421 ML-DSA-65 signature (tag passki-kya-v1) + palias binding + fresh
 *                       timestamps + non-replayed nonce               -> allow (step_up above a $ threshold)
 *   declared_web_bot_auth valid Web Bot Auth signature (tag web-bot-auth): we know which URL signed it, not a palias
 *                       -> allow plain reads; step_up for anything that changes state or carries a $ amount
 *   declared_unverified claims to be an agent (Signature / Signature-Input / X-Passki-Agent) but the
 *                       attestation is invalid, expired, tampered, unbound or replayed -> deny (fail closed)
 *   undeclared_agent    no valid attestation, but automation / undeclared-agent signals fire
 *                                                                     -> challenge or step_up, risk 0-100
 *   human_browser       consistent browser navigation headers, low automation score -> allow
 *
 * Pure and deterministic given its inputs; state (nonce replay, velocity) is injected by the caller.
 */

import {
  headersToObject,
  kyaPaliasLabel,
  verifyHttpRequestRfc9421,
  type BodyInput,
  type HeaderSource,
  type KyaKeyResolver,
  type KyaNonceConsumer,
  type Rfc9421FailureReason,
} from '../../packages/passki-agent/src/rfc9421.js';
import { humanLinkView, type HumanLink } from './agent-human.js';
import { onlyWebBotAuth, verifyWebBotAuth, type DirectoryResolver } from './web-bot-auth.js';

export type KyaPosture = 'declared_verified' | 'declared_web_bot_auth' | 'declared_unverified' | 'undeclared_agent' | 'human_browser';
export type KyaDecision = 'allow' | 'step_up' | 'challenge' | 'deny';

export interface KyaSignal {
  code: string;
  weight: number;
  detail: string;
}

export interface KyaRequestDescriptor {
  method: string;
  url: string;
  headers?: HeaderSource;
  body?: BodyInput;
}

export interface KyaGatePolicy {
  /** $ amount above which a verified agent must get a human passkey step-up. */
  maxAutonomousUsd?: number;
  /** Undeclared risk score at/above which the decision is step_up instead of challenge (default 70). */
  stepUpRiskScore?: number;
  /** Undeclared risk score at/above which a request is treated as an undeclared agent (default 40). */
  undeclaredRiskScore?: number;
}

export interface KyaVelocityInfo {
  /** Requests seen from the same client fingerprint inside the window. */
  count: number;
  windowSeconds: number;
}

export interface KyaGateDeps {
  resolvePublicKey: KyaKeyResolver;
  consumeNonce?: KyaNonceConsumer;
  /** Reads Web Bot Auth key directories. Without it those signatures stay unverified. */
  resolveDirectory?: DirectoryResolver;
  /** Recent request velocity for this client (optional). */
  velocity?: KyaVelocityInfo | null;
  now?: number;
}

export interface KyaGateResult {
  posture: KyaPosture;
  decision: KyaDecision;
  riskScore: number;
  signals: KyaSignal[];
  palias: string | null;
  keyid: string | null;
  cardId: string | null;
  /** Verified Web Bot Auth identity: the URL that publishes the signing key. */
  agentUrl?: string;
  reason: string;
  amountUsd: number | null;
  maxAutonomousUsd: number | null;
  replayChecked: boolean;
  signatureReason?: Rfc9421FailureReason;
}

const AUTOMATION_UA_TOKENS: ReadonlyArray<[string, string]> = [
  ['python-requests', 'python-requests'], ['python-urllib', 'python-urllib'], ['aiohttp', 'aiohttp'], ['httpx', 'httpx'],
  ['curl/', 'curl'], ['wget/', 'wget'], ['go-http-client', 'go-http-client'], ['okhttp', 'okhttp'], ['java/', 'java'],
  ['node-fetch', 'node-fetch'], ['undici', 'undici'], ['axios', 'axios'], ['got (', 'got'],
  ['playwright', 'playwright'], ['puppeteer', 'puppeteer'], ['headlesschrome', 'headless chrome'], ['selenium', 'selenium'],
  ['phantomjs', 'phantomjs'], ['scrapy', 'scrapy'],
  ['openai', 'openai'], ['anthropic', 'anthropic'], ['claude', 'claude'], ['langchain', 'langchain'], ['gptbot', 'gptbot'],
  ['chatgpt', 'chatgpt'], ['perplexity', 'perplexity'], ['mcp', 'mcp client'], ['agent', 'agent'],
];

const FINANCIAL_PATH_TOKENS = ['/pay', '/api/', '/x402', '/checkout', '/transfer', '/send', '/mcp', '/license', '/spend', '/withdraw', '/purchase', '/order'];
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const USD_RE = /^\$?\d{1,9}(?:\.\d{1,6})?$/;

/** Parse a $ amount header/field ("0.05", "$0.05", 0.05). Returns null when absent, NaN when malformed. */
export function parseUsdAmount(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : NaN;
  if (typeof v !== 'string' || v.length > 20) return NaN;
  const s = v.trim();
  if (!USD_RE.test(s)) return NaN;
  return Number(s.replace(/^\$/, ''));
}

function isFinancialPath(pathname: string): boolean {
  const p = pathname.toLowerCase();
  return FINANCIAL_PATH_TOKENS.some((t) => p.includes(t));
}

/** Multi-signal automation scoring for requests without a valid RFC 9421 attestation. */
export function scoreUndeclaredSignals(
  method: string,
  pathname: string,
  h: Record<string, string>,
  velocity?: KyaVelocityInfo | null,
): KyaSignal[] {
  const signals: KyaSignal[] = [];
  const m = method.toUpperCase();
  const financial = isFinancialPath(pathname);
  const ua = (h['user-agent'] ?? '').toLowerCase();

  if (!ua) signals.push({ code: 'missing_user_agent', weight: 20, detail: 'no User-Agent header' });
  else {
    const hit = AUTOMATION_UA_TOKENS.find(([tok]) => ua.includes(tok));
    if (hit) signals.push({ code: 'automation_user_agent', weight: 45, detail: 'User-Agent matches automation token "' + hit[1] + '"' });
    else if (!ua.includes('mozilla/')) signals.push({ code: 'non_browser_user_agent', weight: 20, detail: 'User-Agent is not a browser UA' });
  }

  const hasSecFetch = ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest'].some((k) => h[k] != null);
  if (!hasSecFetch) {
    signals.push({ code: 'missing_sec_fetch', weight: financial ? 15 : 8, detail: 'no Sec-Fetch-* headers' + (financial ? ' on an API/financial path' : '') });
  } else {
    const site = h['sec-fetch-site'];
    const mode = h['sec-fetch-mode'];
    const dest = h['sec-fetch-dest'];
    const sites = ['cross-site', 'same-origin', 'same-site', 'none'];
    if ((site && !sites.includes(site)) || (mode && !/^[a-z-]{1,32}$/.test(mode)) || (dest && !/^[a-z-]{0,32}$/.test(dest))) {
      signals.push({ code: 'inconsistent_sec_fetch', weight: 15, detail: 'Sec-Fetch-* headers have unexpected values' });
    } else if (!site || !mode || dest == null) {
      signals.push({ code: 'inconsistent_sec_fetch', weight: 10, detail: 'partial Sec-Fetch-* headers' });
    }
  }

  if (h['accept-language'] == null) {
    signals.push({ code: 'missing_accept_language', weight: financial && m !== 'GET' ? 12 : 6, detail: 'no Accept-Language header' });
  }

  if (STATE_CHANGING.has(m) && h['origin'] == null && h['referer'] == null) {
    signals.push({ code: 'missing_origin_referer', weight: 15, detail: m + ' without Origin or Referer' });
  }

  const accept = h['accept'];
  if (accept != null && financial && accept.trim() === '*/*' && !hasSecFetch) {
    signals.push({ code: 'generic_accept', weight: 5, detail: 'Accept: */* from a non-browser client' });
  }

  if (velocity && velocity.count > 0) {
    if (velocity.count >= 60) signals.push({ code: 'robotic_burst', weight: 30, detail: velocity.count + ' requests in ' + velocity.windowSeconds + ' s from the same client' });
    else if (velocity.count >= 20) signals.push({ code: 'high_velocity', weight: 18, detail: velocity.count + ' requests in ' + velocity.windowSeconds + ' s from the same client' });
  }
  return signals;
}

function riskOf(signals: KyaSignal[]): number {
  return Math.max(0, Math.min(100, signals.reduce((a, s) => a + s.weight, 0)));
}

/** Evaluate one HTTP request against the KYA Risk Gate. */
export async function evaluateKyaRequest(
  req: KyaRequestDescriptor,
  policy: KyaGatePolicy = {},
  deps: KyaGateDeps,
): Promise<KyaGateResult> {
  const h = headersToObject(req.headers);
  const method = typeof req.method === 'string' ? req.method.trim().toUpperCase() : '';
  let pathname = '/';
  try { pathname = new URL(req.url).pathname || '/'; } catch { pathname = '/'; }

  const maxAutonomousUsd = policy.maxAutonomousUsd != null && Number.isFinite(policy.maxAutonomousUsd) && policy.maxAutonomousUsd >= 0
    ? policy.maxAutonomousUsd : null;
  const amountRaw = parseUsdAmount(h['x-passki-amount-usd']);
  const amountUsd = amountRaw == null || Number.isNaN(amountRaw) ? null : amountRaw;

  const base = { palias: null, keyid: null, cardId: null, amountUsd, maxAutonomousUsd, replayChecked: false };

  const declares = h['signature'] != null || h['signature-input'] != null || h['x-passki-agent'] != null;
  // X-Passki-Agent claims a palias, which only a passki-kya-v1 signature can prove. A request that also carries another
  // signature goes through the Passki check below, so adding a Web Bot Auth signature never hides a failed one.
  if (h['x-passki-agent'] == null && h['signature'] != null && onlyWebBotAuth(req.headers)) {
    if (!deps.resolveDirectory) {
      return {
        ...base, posture: 'declared_unverified', decision: 'challenge', riskScore: 50, reason: 'web_bot_auth_not_checked_here',
        signals: [{ code: 'web_bot_auth_not_checked_here', weight: 50, detail: 'this endpoint does not verify Web Bot Auth signatures' }],
      };
    }
    const w = await verifyWebBotAuth(
      { method, url: req.url, headers: req.headers, body: req.body },
      { resolveDirectory: deps.resolveDirectory, ...(deps.consumeNonce ? { consumeNonce: deps.consumeNonce } : {}), ...(deps.now != null ? { now: deps.now } : {}) },
    );
    const seen = { ...base, keyid: w.keyid, replayChecked: w.replayChecked };
    if (w.outcome !== 'verified') {
      const invalid = w.outcome === 'invalid';
      return {
        ...seen, posture: 'declared_unverified', decision: invalid ? 'deny' : 'challenge', riskScore: invalid ? 100 : 50,
        signals: [{ code: 'web_bot_auth_' + w.reason, weight: invalid ? 100 : 50, detail: 'Web Bot Auth signature is ' + w.outcome }],
        reason: 'web_bot_auth_' + w.reason,
      };
    }
    const signals: KyaSignal[] = [{ code: 'web_bot_auth_verified', weight: 0, detail: 'signed by a key published at ' + w.agentUrl }];
    if (!w.replayChecked) signals.push({ code: 'replay_not_checked', weight: 0, detail: 'the signature carries no nonce, or no replay store is configured' });
    if (!w.requestBound) signals.push({ code: 'signature_covers_host_only', weight: 0, detail: 'the signature could be reused for another path on this host until it expires' });
    if (!w.bodyBound) signals.push({ code: 'body_not_signed', weight: 0, detail: 'the signature does not cover the request body' });
    // Anyone can publish a key, so signing does not excuse a flood. A tool User-Agent and missing browser headers are
    // expected from a declared agent and do not count against it.
    signals.push(...scoreUndeclaredSignals(method, pathname, h, deps.velocity).filter((s) => s.code === 'robotic_burst' || s.code === 'high_velocity'));
    const read = (method === 'GET' || method === 'HEAD') && amountRaw == null;
    const riskScore = Math.min(100, (read ? 10 : 30) + riskOf(signals));
    const burst = riskScore >= (policy.undeclaredRiskScore ?? 40) && read;
    return {
      ...seen, posture: 'declared_web_bot_auth', decision: !read ? 'step_up' : burst ? 'challenge' : 'allow', riskScore, agentUrl: w.agentUrl!, signals,
      reason: !read ? 'web_bot_auth_needs_human_approval' : burst ? 'web_bot_auth_too_many_requests' : 'web_bot_auth_verified',
    };
  }
  if (declares) {
    if (h['signature'] == null || h['signature-input'] == null) {
      return {
        ...base, posture: 'declared_unverified', decision: 'deny', riskScore: 100,
        signals: [{ code: 'missing_signature', weight: 100, detail: 'request declares an agent but lacks Signature or Signature-Input' }],
        reason: 'missing_signature', signatureReason: 'missing_signature',
        ...(kyaPaliasLabel(h['x-passki-agent']) ? { palias: kyaPaliasLabel(h['x-passki-agent']) + '.passki.eth' } : {}),
      };
    }
    const v = await verifyHttpRequestRfc9421(
      { method, url: req.url, headers: req.headers, body: req.body },
      { resolvePublicKey: deps.resolvePublicKey, ...(deps.consumeNonce ? { consumeNonce: deps.consumeNonce } : {}), ...(deps.now != null ? { now: deps.now } : {}) },
    );
    const declaredPalias = kyaPaliasLabel(h['x-passki-agent']);
    if (v.ok && declaredPalias && v.palias !== declaredPalias + '.passki.eth') {
      return {
        ...base, posture: 'declared_unverified', decision: 'deny', riskScore: 100,
        signals: [{ code: 'agent_header_mismatch', weight: 100, detail: 'X-Passki-Agent does not match the signed keyid palias' }],
        palias: v.palias ?? null, keyid: v.keyid ?? null, cardId: v.cardId ?? null,
        reason: 'agent_header_mismatch', replayChecked: v.replayChecked,
      };
    }
    if (!v.ok) {
      return {
        ...base, posture: 'declared_unverified', decision: 'deny', riskScore: 100,
        signals: [{ code: v.reason ?? 'invalid_signature', weight: 100, detail: v.detail ?? 'attestation failed' }],
        palias: v.palias ?? null, keyid: v.keyid ?? null, cardId: v.cardId ?? null,
        reason: v.reason ?? 'invalid_signature', signatureReason: v.reason, replayChecked: v.replayChecked,
      };
    }
    const ok = {
      ...base, posture: 'declared_verified' as const, riskScore: 0,
      palias: v.palias ?? null, keyid: v.keyid ?? null, cardId: v.cardId ?? null, replayChecked: v.replayChecked,
    };
    if (Number.isNaN(amountRaw)) {
      return { ...ok, posture: 'declared_unverified', decision: 'deny', riskScore: 100, signals: [{ code: 'bad_amount', weight: 100, detail: 'X-Passki-Amount-Usd is malformed' }], reason: 'bad_amount' };
    }
    const signals: KyaSignal[] = [{ code: 'rfc9421_verified', weight: 0, detail: 'valid ML-DSA-65 RFC 9421 signature bound to ' + v.palias }];
    if (!v.replayChecked) signals.push({ code: 'replay_not_checked', weight: 0, detail: 'no nonce replay store configured' });
    if (maxAutonomousUsd != null && amountUsd != null && amountUsd > maxAutonomousUsd) {
      signals.push({ code: 'amount_above_autonomous_limit', weight: 0, detail: '$' + amountUsd.toFixed(2) + ' exceeds the $' + maxAutonomousUsd.toFixed(2) + ' autonomous limit; human passkey step-up required' });
      return { ...ok, decision: 'step_up', signals, reason: 'amount_above_autonomous_limit' };
    }
    return { ...ok, decision: 'allow', signals, reason: 'declared_verified' };
  }

  const signals = scoreUndeclaredSignals(method, pathname, h, deps.velocity);
  const riskScore = riskOf(signals);
  const undeclaredAt = policy.undeclaredRiskScore ?? 40;
  const stepUpAt = policy.stepUpRiskScore ?? 70;
  if (riskScore >= undeclaredAt) {
    const decision: KyaDecision = riskScore >= stepUpAt ? 'step_up' : 'challenge';
    return { ...base, posture: 'undeclared_agent', decision, riskScore, signals, reason: decision === 'step_up' ? 'undeclared_agent_high_risk' : 'undeclared_agent_suspected' };
  }
  const browserish = (h['user-agent'] ?? '').toLowerCase().includes('mozilla/') && h['accept-language'] != null
    && h['sec-fetch-mode'] != null;
  if (!browserish) {
    return {
      ...base, posture: 'undeclared_agent', decision: 'challenge', riskScore: Math.max(riskScore, undeclaredAt),
      signals: [...signals, { code: 'not_browser_consistent', weight: 0, detail: 'request lacks consistent browser navigation headers' }],
      reason: 'undeclared_agent_unclassified',
    };
  }
  return { ...base, posture: 'human_browser', decision: 'allow', riskScore, signals, reason: 'human_browser' };
}

// ── Worker handlers ─────────────────────────────────────────────────────────

export interface KyaRouteDeps {
  /** The human approval behind a verified Passki agent. Reported only; it never changes the decision. */
  humanLink?: (label: string) => Promise<HumanLink | null>;
  resolvePublicKey: KyaKeyResolver;
  /** Atomic nonce consume (existing PASSKI_X402_HUB replay store). Null = unavailable. */
  consumeNonce: KyaNonceConsumer | null;
  resolveDirectory?: DirectoryResolver;
  /** Velocity tracker keyed by client fingerprint (optional, isolate-local). */
  velocity?: (fingerprint: string) => KyaVelocityInfo;
  now?: number;
}

const KYA_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};
const MAX_VERIFY_BODY = 128 * 1024;
/** Web Bot Auth checks can fetch a caller-named URL, so each caller gets a small budget. */
const KYA_NEW_DIRECTORIES_PER_MINUTE = 60;
const MAX_DESCRIBED_BODY = 64 * 1024;

export function kyaOptions(): Response {
  return new Response(null, { status: 204, headers: KYA_CORS });
}

function kyaJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2) + '\n', { status, headers: { 'content-type': 'application/json; charset=utf-8', ...KYA_CORS } });
}

function clientFingerprint(request: Request, described: Record<string, string>): string {
  const ip = request.headers.get('cf-connecting-ip') ?? '';
  const ua = described['user-agent'] ?? '';
  return (ip + '|' + ua).slice(0, 512);
}

/** An IPv4 address, or the /64 network of an IPv6 one, since a single caller usually holds a whole /64. */
function callerNetwork(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return all.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

/**
 * POST /api/kya/verify — body is an HTTP request descriptor:
 *   { method, url, headers?, body?, maxAutonomousUsd? }
 * Returns the full KYA classification.
 */
export async function handleKyaVerifyPost(request: Request, deps: KyaRouteDeps): Promise<Response> {
  const len = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(len) && len > MAX_VERIFY_BODY) return kyaJson({ ok: false, error: 'request too large' }, 413);
  const text = await request.text();
  if (text.length > MAX_VERIFY_BODY) return kyaJson({ ok: false, error: 'request too large' }, 413);
  let body: unknown;
  try { body = JSON.parse(text); } catch { return kyaJson({ ok: false, error: 'body must be JSON' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return kyaJson({ ok: false, error: 'body must be a request descriptor object' }, 400);
  const d = body as Record<string, unknown>;
  const method = typeof d.method === 'string' ? d.method.trim().toUpperCase() : '';
  if (!/^[A-Z]{1,16}$/.test(method)) return kyaJson({ ok: false, error: 'method must be an HTTP method' }, 400);
  if (typeof d.url !== 'string' || d.url.length > 4096) return kyaJson({ ok: false, error: 'url must be an absolute http(s) URL' }, 400);
  try {
    const u = new URL(d.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('scheme');
  } catch { return kyaJson({ ok: false, error: 'url must be an absolute http(s) URL' }, 400); }

  let headers: Record<string, string> = {};
  if (d.headers != null) {
    if (typeof d.headers !== 'object' || Array.isArray(d.headers)) return kyaJson({ ok: false, error: 'headers must be an object' }, 400);
    const entries = Object.entries(d.headers as Record<string, unknown>);
    if (entries.length > 64) return kyaJson({ ok: false, error: 'too many headers' }, 400);
    for (const [k, v] of entries) {
      if (!/^[!#$%&'*+.^_\x60|~0-9A-Za-z-]{1,128}$/.test(k)) return kyaJson({ ok: false, error: 'invalid header name' }, 400);
      if (typeof v !== 'string' || v.length > 16384) return kyaJson({ ok: false, error: 'header values must be strings' }, 400);
      headers[k.toLowerCase()] = v;
    }
  }
  let described: string | null = null;
  if (d.body != null) {
    if (typeof d.body === 'string') described = d.body;
    else if (d.bodyBase64 != null) return kyaJson({ ok: false, error: 'use body or bodyBase64, not both' }, 400);
    else return kyaJson({ ok: false, error: 'body must be a string (use bodyBase64 for binary)' }, 400);
  }
  if (d.bodyBase64 != null) {
    if (typeof d.bodyBase64 !== 'string' || d.bodyBase64.length > MAX_DESCRIBED_BODY * 2) return kyaJson({ ok: false, error: 'bodyBase64 must be a base64 string' }, 400);
    try {
      const bin = atob(d.bodyBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const res = await evaluateDescriptor(method, d, headers, bytes, request, deps);
      return res;
    } catch { return kyaJson({ ok: false, error: 'bodyBase64 must be valid base64' }, 400); }
  }
  if (described != null && described.length > MAX_DESCRIBED_BODY) return kyaJson({ ok: false, error: 'described body too large' }, 413);
  return evaluateDescriptor(method, d, headers, described, request, deps);
}

async function evaluateDescriptor(
  method: string,
  d: Record<string, unknown>,
  headers: Record<string, string>,
  describedBody: string | Uint8Array | null,
  request: Request,
  deps: KyaRouteDeps,
): Promise<Response> {
  let maxAutonomousUsd: number | undefined;
  if (d.maxAutonomousUsd != null) {
    const n = parseUsdAmount(d.maxAutonomousUsd);
    if (n == null || Number.isNaN(n)) return kyaJson({ ok: false, error: 'maxAutonomousUsd must be a $ amount, e.g. 0.05' }, 400);
    maxAutonomousUsd = n;
  }
  const describedHeaders = headersToObject(headers);
  const declares = describedHeaders['signature'] != null || describedHeaders['signature-input'] != null;
  if (declares && !deps.consumeNonce) return kyaJson({ ok: false, error: 'KYA nonce replay store unavailable' }, 503);
  // Here the client is the site asking, not the agent, so a busy site must not make its signed agents look like a flood.
  const velocity = deps.velocity && !declares ? deps.velocity(clientFingerprint(request, describedHeaders)) : null;
  // Keyed on the caller's address alone: the described User-Agent is the caller's own text.
  const { resolveDirectory } = deps;
  const mayFetch = () => !deps.velocity || deps.velocity('web-bot-auth|' + callerNetwork(request.headers.get('cf-connecting-ip') ?? '')).count <= KYA_NEW_DIRECTORIES_PER_MINUTE;
  const result = await evaluateKyaRequest(
    { method, url: d.url as string, headers, body: describedBody },
    { ...(maxAutonomousUsd !== undefined ? { maxAutonomousUsd } : {}) },
    {
      resolvePublicKey: deps.resolvePublicKey,
      ...(deps.consumeNonce ? { consumeNonce: deps.consumeNonce } : {}),
      ...(resolveDirectory ? { resolveDirectory: (url: string) => resolveDirectory(url, mayFetch, request.url) } : {}),
      velocity,
      ...(deps.now != null ? { now: deps.now } : {}),
    },
  );
  let human: ReturnType<typeof humanLinkView> | null = null;
  const label = result.posture === 'declared_verified' && result.palias ? kyaPaliasLabel(result.palias) : null;
  if (label && deps.humanLink) human = await deps.humanLink(label).then(humanLinkView, () => null); // null: could not check
  const status = result.decision === 'deny' ? 403 : result.decision === 'allow' ? 200 : 202;
  return kyaJson({
    ok: result.decision !== 'deny',
    standard: 'IETF RFC 9421 HTTP Message Signatures: ML-DSA-65 (NIST FIPS 204) with tag passki-kya-v1, or Web Bot Auth (Ed25519, tag web-bot-auth)',
    ...result,
    ...(label && deps.humanLink ? { human } : {}),
  }, status);
}

/**
 * GET /api/kya/jwks/:name — key-resolution helper for KYA verifiers. The palias registry stores the Sui
 * ML-DSA-65 address (BLAKE2b-256(0x07 || pubkey)), not the 1,952-byte public key; Passki RFC 9421 signatures
 * carry the public key, and the verifier binds it by deriving this address.
 */
export async function handleKyaJwksGet(
  name: string,
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>,
): Promise<Response> {
  const label = kyaPaliasLabel(name);
  if (!label || label.length < 3) return kyaJson({ ok: false, error: 'invalid palias' }, 400);
  let reg: { claimed: boolean; pqAddress: string | null };
  try { reg = await lookupPq(label); } catch { return kyaJson({ ok: false, error: 'palias registry unavailable' }, 503); }
  const kid = 'https://passki.xyz/api/pq/name/' + label + '.passki.eth';
  if (!reg.claimed) return kyaJson({ ok: false, name: label + '.passki.eth', error: 'palias not claimed' }, 404);
  return kyaJson({
    ok: true,
    name: label + '.passki.eth',
    bound: !!reg.pqAddress,
    algorithmStandard: { standard: 'NIST FIPS 204', alg: 'ML-DSA-65', securityLevel: 'NIST Level 3', signatureFlag: '0x07' },
    keys: [{
      kid,
      kty: 'AKP',
      alg: 'ML-DSA-65',
      standard: 'NIST FIPS 204',
      securityLevel: 'NIST Level 3',
      use: 'sig',
      pqAddress: reg.pqAddress,
      addressDerivation: 'Sui address = 0x || hex(BLAKE2b-256(0x07 || ML-DSA-65 public key))',
      publicKeyTransport: 'embedded in the RFC 9421 Signature value as the Sui serialized ML-DSA-65 signature (0x07 || sig || pubkey)',
    }],
    verify: { method: 'POST', url: 'https://passki.xyz/api/kya/verify', body: { method: 'POST', url: '<request url>', headers: { 'signature-input': '<...>', signature: '<...>' }, body: '<optional>', maxAutonomousUsd: 0.05 } },
  }, reg.pqAddress ? 200 : 404);
}
