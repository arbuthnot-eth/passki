/**
 * @passki/verify: which AI agent is calling your site?
 *
 *   const agent = await verifyAgent(request, { origin: 'https://shop.example' });
 *   if (agent.decision === 'allow') console.log(agent.name ?? agent.agentUrl, agent.human);
 *
 * Unsigned requests, which is nearly everyone, are answered locally: nothing is sent and nothing waits.
 * For signed ones, Passki gets the method, the URL, the headers the signature needs and the body.
 * Cookies and authorization headers are never sent.
 */
const API = 'https://passki.xyz';
const MAX_BODY = 64 * 1024;
const PRIVATE = new Set(['cookie', 'authorization', 'proxy-authorization', 'x-api-key']);
const NEEDED = ['signature', 'signature-input', 'signature-agent', 'content-digest', 'x-passki-agent', 'user-agent'];
const DECISIONS = new Set(['allow', 'step_up', 'challenge', 'deny']);

const result = (signed, decision, reason, more = {}) => ({ signed, decision, reason, name: null, agentUrl: null, human: signed ? null : false, ...more });

function siteOrigin(origin) {
  let u;
  try { u = new URL(origin); } catch { /* reported below */ }
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== String(origin).replace(/\/$/, '')) {
    throw new Error("@passki/verify needs your site's own address, e.g. { origin: 'https://shop.example' }");
  }
  return u.origin;
}

function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
}

/** Reads at most MAX_BODY bytes from a copy of the request, so your handler can still read it. */
async function bodyOf(request) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.clone().body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY) { reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** readBody returns the bytes, null when too large, or a string naming why it cannot be read. */
async function check(method, target, header, readBody, options) {
  const origin = siteOrigin(options.origin); // first, so a missing address shows up on the first request, signed or not
  if (header('signature') == null && header('signature-input') == null && header('x-passki-agent') == null) return result(false, 'none', 'not_signed');

  const headers = {};
  const covered = [...(header('signature-input') ?? '').matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);
  for (const name of new Set([...NEEDED, ...covered])) {
    const value = header(name);
    if (value == null) continue;
    if (PRIVATE.has(name)) return result(true, 'challenge', 'signature_covers_private_header');
    headers[name] = value;
  }
  // The price comes from you. An agent's own claim about it is not passed on.
  delete headers['x-passki-amount-usd'];
  if (options.amountUsd != null) headers['x-passki-amount-usd'] = String(options.amountUsd);

  const body = await readBody();
  if (body === null) return result(true, 'challenge', 'body_too_large');
  if (typeof body === 'string') return result(true, 'challenge', body);

  try {
    const res = await (options.fetch ?? fetch)(new URL('/api/kya/verify', options.api ?? API).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // Your address, not the Host header: a signature made for another site must not work on yours.
      body: JSON.stringify({ method, url: origin + target, headers, ...(body.length ? { bodyBase64: base64(body) } : {}), ...(options.maxAutonomousUsd != null ? { maxAutonomousUsd: options.maxAutonomousUsd } : {}) }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 3000),
    });
    const r = await res.json();
    if (!DECISIONS.has(r?.decision)) return result(true, 'challenge', 'check_unavailable');
    const verified = r.posture === 'declared_verified' || r.posture === 'declared_web_bot_auth';
    return result(true, r.decision, String(r.reason ?? ''), {
      name: r.posture === 'declared_verified' ? r.palias ?? null : null,
      agentUrl: r.posture === 'declared_web_bot_auth' ? r.agentUrl ?? null : null,
      // null means it could not be checked.
      human: !verified || r.human === null ? null : r.human?.humanApproved === true,
    });
  } catch {
    return result(true, 'challenge', 'check_unavailable');
  }
}

/** Checks a standard Request: Workers, Next.js, Hono, Bun, Deno. Never throws for anything a caller sends. */
export async function verifyAgent(request, options = {}) {
  const u = new URL(request.url);
  return check(request.method, u.pathname + u.search, (n) => request.headers.get(n), async () => (request.bodyUsed ? 'body_already_read' : bodyOf(request)), options);
}

/** Why a request should be refused, or null to let it in. */
function refusal(agent, options) {
  const no = (status, error) => ({ status, body: { error, reason: agent.reason } });
  if (agent.decision === 'none') return options.unsigned === 'allow' ? null : no(401, 'This page is for signed AI agents. See https://passki.xyz/developers');
  if (agent.reason === 'check_unavailable') return no(503, 'The agent could not be checked. Try again.');
  if (agent.decision === 'deny') return no(403, 'The agent signature is not valid.');
  if (agent.decision === 'step_up') return no(403, 'This needs a person to approve it.');
  if (agent.decision !== 'allow') return no(401, 'The agent could not be verified.');
  if (options.human && agent.human === null) return no(503, 'The approval behind this agent could not be checked. Try again.');
  if (options.human && !agent.human) return no(403, 'A person must approve this agent first: passki-agent human request <agent>');
  return null;
}

/** Wraps a fetch-style handler: handler(request, agent, ...rest) runs only for agents you accept. */
export function requireAgent(handler, options = {}) {
  siteOrigin(options.origin);
  return async (request, ...rest) => {
    const agent = await verifyAgent(request, options);
    const no = refusal(agent, options);
    return no ? Response.json(no.body, { status: no.status, headers: { 'cache-control': 'no-store' } }) : handler(request, agent, ...rest);
  };
}

/** Express middleware. Sets req.agent. Signed requests with a body also need req.rawBody (see the README). */
export function expressAgent(options = {}) {
  siteOrigin(options.origin);
  return async (req, res, next) => {
    try {
      const header = (n) => { const v = req.headers[n]; return v == null ? null : Array.isArray(v) ? v.join(', ') : v; };
      const hasBody = Number(header('content-length') ?? 0) > 0 || header('transfer-encoding') != null;
      const agent = await check(req.method, req.originalUrl ?? req.url, header, async () => {
        if (!hasBody) return new Uint8Array(0);
        if (!req.rawBody) return 'raw_body_needed';
        const b = typeof req.rawBody === 'string' ? new TextEncoder().encode(req.rawBody) : req.rawBody;
        return b.length > MAX_BODY ? null : b;
      }, options);
      const no = refusal(agent, options);
      if (no) return void res.status(no.status).set('cache-control', 'no-store').json(no.body);
      req.agent = agent;
      next();
    } catch (e) { next(e); }
  };
}
