/**
 * Cloudflare Worker boundary KYA policy for the open-model gateway (/api/ai/v1).
 *
 * "Give every agent request an identity, then enforce policy at the boundary." Every /api/ai/v1 request is
 * classified by the RFC 9421 KYA Risk Gate (src/server/kya-gate.ts) at the Cloudflare edge, and the outcome is
 * attached as response headers:
 *
 *   X-Passki-KYA-Decision    allow | step_up | challenge | deny
 *   X-Passki-KYA-Agent       verified palias (RFC 9421 keyid, or a verified X-Passki-Name ML-DSA-65 signature), else "undeclared"
 *   X-Passki-KYA-Risk-Score  0-100
 *   X-Passki-KYA-Posture     declared_verified | declared_web_bot_auth | declared_unverified | undeclared_agent | human_browser
 *
 * Non-breaking by default: unsigned callers are served exactly as before. A caller (or merchant policy) can opt in
 * with "X-Passki-Require-KYA: strict", which requires a declared, verified ML-DSA-65 identity:
 *   - a valid RFC 9421 ML-DSA-65 signature (tag passki-kya-v1), or
 *   - the gateway's native X-Passki-Name / -Address / -Timestamp / -Signature ML-DSA-65 request signature.
 * Otherwise the boundary answers 401 with a KYA challenge. Without strict mode nothing is refused here: a request
 * that declares an identity but fails verification is still served as before, with X-Passki-KYA-Decision: deny
 * (the gateway's own X-Passki signature check still returns its usual 401). In strict mode a declared-but-invalid
 * attestation fails closed with 403.
 */

import { evaluateKyaRequest, type KyaGateDeps, type KyaGateResult } from './kya-gate.js';
import { resolveWeb4Auth, type NameAddressResolver } from './web4-open-models.js';

export interface AiBoundaryDeps {
  kya: KyaGateDeps;
  /** Resolves addresses allowed to act for a palias (same rule as the gateway's signed requests). */
  resolveName: NameAddressResolver;
}

export interface AiBoundaryOutcome {
  decision: KyaGateResult['decision'];
  posture: KyaGateResult['posture'];
  riskScore: number;
  agent: string;
  identity: 'rfc9421' | 'passki-name-signature' | 'none';
  strict: boolean;
  reason: string;
  /** Set when the boundary refuses the request. */
  block: { status: 401 | 403; error: string; type: string } | null;
}

export function isStrictKya(headers: Headers): boolean {
  return (headers.get('x-passki-require-kya') || '').trim().toLowerCase() === 'strict';
}

function declaresRfc9421(h: Headers): boolean {
  return h.has('signature') || h.has('signature-input') || h.has('x-passki-agent');
}

function hasNativeAiSignature(h: Headers): boolean {
  return h.has('x-passki-name') || h.has('x-passki-address') || h.has('x-passki-timestamp') || h.has('x-passki-signature');
}

/** Evaluate the boundary policy for one /api/ai/v1 request. `bodyText` is the exact body ('' for GET). */
export async function evaluateAiBoundary(request: Request, bodyText: string, deps: AiBoundaryDeps): Promise<AiBoundaryOutcome> {
  const strict = isStrictKya(request.headers);
  const result = await evaluateKyaRequest(
    { method: request.method, url: request.url, headers: request.headers, body: bodyText },
    {},
    deps.kya,
  );
  let out: AiBoundaryOutcome = {
    decision: result.decision,
    posture: result.posture,
    riskScore: result.riskScore,
    agent: result.posture === 'declared_verified' && result.palias ? result.palias : 'undeclared',
    identity: result.posture === 'declared_verified' ? 'rfc9421' : 'none',
    strict,
    reason: result.reason,
    block: null,
  };

  if (declaresRfc9421(request.headers)) {
    if (result.posture !== 'declared_verified') {
      if (strict) out.block = { status: 403, error: 'Declared RFC 9421 KYA identity failed verification: ' + result.reason, type: 'kya_declared_unverified' };
    } else if (strict && result.decision !== 'allow') {
      out.block = { status: 401, error: 'KYA strict mode: ' + result.reason, type: 'kya_required' };
    }
    return out;
  }

  // No RFC 9421 attestation: the gateway's native ML-DSA-65 request signature also counts as a declared identity.
  if (hasNativeAiSignature(request.headers)) {
    const auth = await resolveWeb4Auth(request.headers, bodyText, deps.resolveName);
    if (auth.ok && auth.auth.mode === 'passki-name' && auth.auth.postQuantum && auth.auth.verifiedHandle) {
      return { ...out, decision: 'allow', posture: 'declared_verified', riskScore: 0, agent: auth.auth.verifiedHandle, identity: 'passki-name-signature', reason: 'passki_name_signature_verified' };
    }
    if (auth.ok && auth.auth.mode === 'passki-name' && auth.auth.verifiedHandle) {
      out = { ...out, agent: auth.auth.verifiedHandle, reason: 'passki_name_signature_not_post_quantum' };
    } else {
      out = { ...out, decision: 'deny', posture: 'declared_unverified', riskScore: 100, reason: auth.ok ? 'passki_name_signature_invalid' : auth.error };
      if (strict) out.block = { status: 403, error: 'Declared X-Passki ML-DSA-65 identity failed verification', type: 'kya_declared_unverified' };
      return out;
    }
  }

  if (strict) {
    out.block = { status: 401, error: 'KYA strict mode requires a declared ML-DSA-65 identity: sign with RFC 9421 (Signature + Signature-Input, tag passki-kya-v1) or the X-Passki-Name/-Address/-Timestamp/-Signature headers', type: 'kya_required' };
  }
  return out;
}

/** The caller's name, only when the boundary verified its identity (post-quantum); otherwise null. */
export function verifiedAgentName(o: AiBoundaryOutcome | null): string | null {
  return o && o.posture === 'declared_verified' && o.agent !== 'undeclared' ? o.agent : null;
}

export function boundaryHeaders(o: AiBoundaryOutcome): Record<string, string> {
  return {
    'x-passki-kya-decision': o.decision,
    'x-passki-kya-agent': o.agent,
    'x-passki-kya-risk-score': String(o.riskScore),
    'x-passki-kya-posture': o.posture,
  };
}

export function boundaryBlockResponse(o: AiBoundaryOutcome): Response {
  const b = o.block!;
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...boundaryHeaders(o),
  };
  if (b.status === 401) headers['www-authenticate'] = 'Passki-KYA realm="passki.xyz/api/ai/v1", alg="ML-DSA-65", rfc9421="tag=passki-kya-v1"';
  return new Response(JSON.stringify({
    error: { message: b.error, type: b.type },
    kya: { decision: o.decision, posture: o.posture, riskScore: o.riskScore, agent: o.agent, strict: o.strict, reason: o.reason },
    challenge: {
      rfc9421: { headers: ['Signature-Input', 'Signature'], tag: 'passki-kya-v1', alg: 'ML-DSA-65', jwks: 'https://passki.xyz/api/kya/jwks/<palias>' },
      passkiNameSignature: { headers: ['X-Passki-Name', 'X-Passki-Address', 'X-Passki-Timestamp', 'X-Passki-Signature'] },
    },
  }, null, 2) + '\n', { status: b.status, headers });
}

/**
 * Wrap an /api/ai/v1 handler with boundary KYA. The handler receives the original request untouched
 * (the body is read from a clone). Adds the KYA headers to every response.
 */
export async function withAiBoundaryKya(
  request: Request,
  deps: AiBoundaryDeps,
  /** Gets the verdict the request was judged by (null if judging failed), so it can act on a verified identity. */
  handler: (outcome: AiBoundaryOutcome | null) => Promise<Response>,
): Promise<Response> {
  let bodyText = '';
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    try { bodyText = await request.clone().text(); } catch { bodyText = ''; }
  }
  let outcome: AiBoundaryOutcome;
  try {
    outcome = await evaluateAiBoundary(request, bodyText, deps);
  } catch (err) {
    console.error('[ai-boundary-kya] evaluation failed:', err);
    // Enrichment must never break the gateway; strict callers fail closed.
    if (!isStrictKya(request.headers)) return handler(null);
    outcome = { decision: 'deny', posture: 'declared_unverified', riskScore: 100, agent: 'undeclared', identity: 'none', strict: true, reason: 'kya_evaluation_error', block: { status: 403, error: 'KYA evaluation failed', type: 'kya_error' } };
  }
  const res = outcome.block ? boundaryBlockResponse(outcome) : await handler(outcome);
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(boundaryHeaders(outcome))) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
}
