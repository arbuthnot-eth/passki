import type { Context } from 'hono';
import { handleSigninStat } from './signin-stat.js';
import { limitReverseNames } from './name-index-privacy.js';
import { Hono } from 'hono';
import { agentsMiddleware } from 'hono-agents';
import { ultronKeypair, hasUltronKey, requireUltronSig, internalAuthToken, constantTimeEqual } from './ultron-key.js';
import { evaluateSponsorTx, enforceSponsorInputOwnership, rpcOwnerLookup, targetsSuiPayPackage, evaluateSuiPaySponsoredSettlement } from './sponsor-policy.js';
import { createUsdcBridgeApp } from './cctp-v2.js';
import { handleSuiJsonRpc, handleSuiJsonRpcBody } from './sui-jsonrpc-shim.js';
import { reserveSponsorBudget, sponsorSpentToday, reserveDailyBudgets } from './agents/sponsor-quota.js';
import { installSuiJsonRpcRedirect } from '../sui-jsonrpc-redirect.js';

// Public Sui JSON-RPC is shut down. Answer JSON-RPC calls aimed at the old
// endpoints in-process via gRPC-Web + GraphQL (see sui-jsonrpc-shim.ts).
installSuiJsonRpcRedirect(async (body) => new Response(
  JSON.stringify(await handleSuiJsonRpcBody(JSON.parse(body))),
  { headers: { 'content-type': 'application/json' } },
));
import { requireUltronAdmin, todayUtc } from './ultron-policy.js';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { raceJsonRpc } from './rpc.js';
import { createZkLoginApp } from './zklogin-proxy.js';
import { BRAVE_REWARDS_VERIFICATION_BODY, BRAVE_REWARDS_VERIFICATION_PATH } from './brave-rewards-verification.js';
import { BRAVE_CREATORS_TIP_PATH, PASSKI_TIP_LANDING_PATH } from '../brave-creators-tip.js';
import { ROBOTS_HEADERS, SITEMAP_HEADERS, robotsTxt, sitemapXml } from './sitemap.js';
import { encryptProxy } from './encrypt-proxy.js';
import mintRoutes from './mint/routes.js';
import { createPasskiMcpApp, PASSKI_MCP_PROTOCOL_VERSION, PASSKI_MCP_ALL_TOOLS } from './mcp.js';
import {
  resolveEnsCommerceTarget,
  searchCryptorefillsCatalog,
  quoteCryptorefillsBrand,
} from './agents/cryptorefills-ens.js';
import { createBraveSearchRouteApp } from './brave-search-route.js';
import { createEnsSubnameApp, createXOAuthSubnameApp } from './ens-subname-routes.js';
import { createAliasRoutesApp } from './alias-routes.js';
import {
  parsePasskiEmailHandle,
  BASE_MAINNET_NETWORK,
  SUI_MAINNET_NETWORK,
  type EmailMessageStatus,
  type PasskeyApprovalProof,
  type X402PaymentProof,
} from './agents/email-paywall.js';
import { planBravePaySweep } from './agents/brave-search-x402.js';
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';
import { verifyVectorIntent } from './vector-intent.js';
import { createPublicClient, http, erc20Abi, type Address } from 'viem';
import { mainnet } from 'viem/chains';
import { fetchSuiPriceUsd } from './sui-price.js';
import { isNameTaken } from './suins-lookup.js';
import { canAffordMint, standardNamePriceUsd } from '../name-price.js';

interface Env {
  ASSETS: Fetcher;
  /** Agent kit operator secret: skips daily .passki.eth claim limits only. */
  PASSKI_OPERATOR_TOKEN?: string;
  TreasuryAgents: DurableObjectNamespace;
  Chronicom: DurableObjectNamespace;
  TimestreamAgent: DurableObjectNamespace;
  NameIndex: DurableObjectNamespace;
  Pokedex: DurableObjectNamespace;
  UltronSigningAgent: DurableObjectNamespace;
  SneaselWatcherAgent: DurableObjectNamespace;
  WeavileScannerAgent: DurableObjectNamespace;
  WeavileAssuranceAgent: DurableObjectNamespace;
  AggronBatcher: DurableObjectNamespace;
  SuiInboundWatcher: DurableObjectNamespace;
  UltronPostal: DurableObjectNamespace;
  IntentRegistry: DurableObjectNamespace;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
  /** Open-model gateway: Workers AI + per-caller metering (Agents SDK DO). */
  AI?: import('./web4-open-models.js').WorkersAiBinding;
  PASSKI_AI_AGENT?: DurableObjectNamespace<import('./agents/passki-ai-agent.js').PasskiAiAgent>;
  AI_DAILY_TOKENS_ANON?: string;
  AI_DAILY_TOKENS_NAMED?: string;
  AI_DAILY_TOKENS_GLOBAL?: string;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<import('./agents/passki-license-ledger.js').PasskiLicenseLedger>;
  PASSKI_CALLABLE_NAME?: DurableObjectNamespace<import('./agents/passki-callable-name.js').PasskiCallableName>;
  LICENSE_SUI_NETWORK?: string;
  EMAIL?: { send(message: unknown): Promise<{ messageId?: string } | void> };
  ULTRON_STEALTH_META_ADDRESS?: string;
  ULTRON_SUI_RECEIVER?: string;
  BRAVE_SEARCH_API_KEY?: string; // Optional standard Brave Search subscription token (zero wallet private key)
  TRADEPORT_API_KEY: string;
  TRADEPORT_API_USER: string;
  SHADE_KEEPER_PRIVATE_KEY?: string; // ultron.sui signing key (legacy name — consume via ultronKeypair(env))
  ULTRON_PRIVATE_KEY?: string; // ultron.sui signing key (preferred name — consume via ultronKeypair(env))
  HELIUS_API_KEY?: string; // Solana RPC (Helius)
  OPENROUTER_API_KEY?: string; // OpenRouter key for the paid DeepSeek V4.1 Flash route (wrangler secret)
  HELIUS_WEBHOOK_SECRET?: string; // Validates incoming Helius webhook requests
  ALCHEMY_WEBHOOK_SECRET?: string; // Validates incoming Alchemy Address Activity webhooks
  ALCHEMY_ETH_URL?: string; // Alchemy ETH mainnet HTTPS endpoint (viem transport)
  ZKLOGIN_PROVER_URL?: string; // zkLogin prover upstream (devnet vampire / mainnet self-host)
  ENCRYPT_GRPC_URL?: string; // dWallet Encrypt upstream (pre-alpha devnet)
  ENCRYPT_GRPC_LIVE?: string; // set to "1" to call EncryptService/CreateInput
  CF_HMAC_SECRET?: string; // HMAC-SHA256 key for /api/cf-context signed envelopes
  CF_IP_SALT?: string; // SHA-256 salt for ipHash in CF edge context
  X_CLIENT_ID?: string; // X OAuth 2.0 PKCE client ID for free <handle>.passki.eth claims
  X_CLIENT_SECRET?: string; // Optional X OAuth 2.0 confidential client secret
  CDP_ACCESS_TOKEN?: string; // Optional Coinbase CDP v2 Onramp Bearer token for headless Apple Pay / Google Pay
  CDP_PROJECT_ID?: string; // Optional Coinbase CDP project ID for prefilled Onramp checkout URLs
  PEER_API_KEY?: string; // Optional Peer (peer.xyz / ZKP2P) Pay API key for zero-KYC Cash App/Venmo/Zelle zkTLS orders
  WALRUS_PUBLISHER_URL?: string; // Optional private authenticated Walrus mainnet publisher base URL
  WALRUS_PUBLISHER_TOKEN?: string; // Optional Bearer token for WALRUS_PUBLISHER_URL
  BASE_RPC_URL?: string; // Optional Base mainnet JSON-RPC URL for on-chain x402 USDC verification
  X402_FACILITATOR_URL?: string; // Optional HTTPS x402 v2 facilitator base URL (zero server wallet keys)
  X402_FACILITATOR_API_KEY?: string; // Optional Bearer token for X402_FACILITATOR_URL
  AI_BASE_PAYOUT_ADDRESS?: string; // Optional dedicated Base mainnet USDC payout address for AI gateway
  BAT_SOLANA_RECIPIENT?: string; // Optional dedicated Solana mainnet SPL-BAT payout address for Brave Leo BYOM passes (falls back to brando.passki.eth)
}

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
  console.error(`[passki] unhandled error on ${c.req.method} ${c.req.path}:`, err);
  const path = c.req.path;
  if (path.startsWith('/api/') || path === '/mcp' || path.startsWith('/.well-known/')) {
    return c.json(
      { error: { message: 'Internal server error', type: 'internal_error' } },
      500,
      { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' },
    );
  }
  return c.text('Internal Server Error', 500, { 'Cache-Control': 'no-store' });
});

// ── zkLogin prover proxy + Encrypt FHE bridge ───────────────────────
// Mounted early so rate-limit middleware still applies via /api/* prefix.
// zkLogin: vampire Mysten's free devnet prover, self-host for mainnet later.
// Encrypt: stub by default; ENCRYPT_GRPC_LIVE=1 calls CreateInput over gRPC-Web
// with Workers `cf.grpcWeb = "convert"` (see encrypt-proxy.ts).
app.route('/api/zklogin', createZkLoginApp());
app.route('/api/encrypt', encryptProxy);
// Gholdengo Make It Rain + Gold Rush — Mint x402 v2 dual-rail paywall
app.route('/api/mint', mintRoutes);
// Keyless Brave Search API over x402 gateway (search.agent.s.brave.app)
app.route('/api/search/brave', createBraveSearchRouteApp());
// Free `.passki.eth` ENS subnames (X OAuth 2.0 PKCE + Passki-signed multi-chain records)
app.route('/api/ens', createEnsSubnameApp());
app.route('/api/x', createXOAuthSubnameApp());
app.route('/api/alias', createAliasRoutesApp());
// Circle CCTP V2 native USDC bridge (Ethereum, Base, Solana <-> Sui): /api/bridge/usdc/chains|quote|status|complete
app.route('/api/bridge/usdc', createUsdcBridgeApp());
// Passki Streamable HTTP MCP endpoint (Brave Search x402, SuiNS, Mint, Brave Pay, MVR)
app.route('/mcp', createPasskiMcpApp({
  selfFetch: (req, env, ctx) => app.fetch(req, env as Env, ctx),
}));

// ── CF edge context for SUIAMI CF-history enrichment ────────────────
// Returns HMAC-signed CF metadata the client encrypts + uploads to
// Walrus. Read-only, no rate-limit concerns beyond the generic /api/*
// limiter below.
app.get('/api/cf-context', async (c) => {
  const { handleCfContext } = await import('./cf-context.js');
  return handleCfContext(c.req.raw, c.env as { CF_HMAC_SECRET?: string; CF_IP_SALT?: string });
});

// ── Rate limiting middleware ────────────────────────────────────────────
// Simple per-IP sliding window. Uses in-memory Map (resets on cold start).
// Sufficient for edge abuse prevention; not a substitute for CF Rate Limiting rules.
const _rateCounters = new Map<string, { count: number; resetAt: number }>();
const RATE_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_DEFAULT = 240; // 240 req/min per IP (4/s steady)
const RATE_LIMIT_WRITE = 120;   // 120 req/min for mutating endpoints
// Timestream storm routes (thunder send/fetch/delete/purge-all) are
// exempt from the write limiter entirely — they're pure user data
// flowing through the DO which enforces its own per-participant auth,
// and bulk operations like strike/purge can legitimately burst past
// the generic write cap in a single user gesture.
const RATE_LIMIT_EXEMPT_PREFIXES = ['/api/timestream/'];

app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  if (RATE_LIMIT_EXEMPT_PREFIXES.some(p => path.startsWith(p))) {
    return next();
  }
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  const isWrite = c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'DELETE';
  const limit = isWrite ? RATE_LIMIT_WRITE : RATE_LIMIT_DEFAULT;
  const key = `${ip}:${isWrite ? 'w' : 'r'}`;

  const now = Date.now();
  let entry = _rateCounters.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_WINDOW_MS };
    _rateCounters.set(key, entry);
  }

  entry.count++;
  if (entry.count > limit) {
    return c.json({ error: 'Rate limit exceeded' }, 429);
  }

  // Prune stale entries periodically (every 100 requests)
  if (entry.count === 1 && _rateCounters.size > 10000) {
    for (const [k, v] of _rateCounters) {
      if (now > v.resetAt) _rateCounters.delete(k);
    }
  }

  return next();
});

// ── Admin route auth gate ──────────────────────────────────────────────
// Ultron-only routes require x-treasury-auth header matching the keeper-derived token.
// This prevents external callers from triggering treasury operations directly.
// Every non-GET /api/cache/* route is admin-only: authedTreasuryStub attaches the
// internal token server-side, so anything reachable here acts as the server.
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use('/api/*', async (c, next) => {
  const path = new URL(c.req.url).pathname;
  const isCacheWrite = path.startsWith('/api/cache/') && !READ_METHODS.has(c.req.method);
  if (isCacheWrite) {
    const auth = c.req.header('x-treasury-auth') || c.req.header('authorization')?.replace('Bearer ', '');
    const expected = getTreasuryAuth(c.env);
    if (!expected || !constantTimeEqual(auth, expected)) {
      return c.json({ error: 'Unauthorized — admin route requires x-treasury-auth' }, 403);
    }
  }
  return next();
});

// ── Security headers middleware ─────────────────────────────────────────
app.use('*', async (c, next) => {
  await next();
  // Skip WebSocket upgrades and agent routes (handled by agents middleware)
  if (c.req.header('upgrade') === 'websocket') return;
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  // HSTS — passki is a WebAuthn relying party; browsers must never
  // downgrade to HTTP. 2-year max-age, include subdomains, preload-ready.
  c.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  // X-Frame-Options omitted — we use frame-ancestors (CSP) instead, which is
  // the modern replacement. XFO SAMEORIGIN conflicts with WaaP's cross-origin
  // iframe lifecycle in some browsers.
  c.header('Permissions-Policy', 'clipboard-read=()'); // block clipboard read prompts (WalletConnect w3m-input-address)
  // CSP: allow self + Sui RPCs + Walrus + CDN for /squids marked page.
  // WaaP (human.tech) needs explicit frame-src + connect-src entries for its
  // iframe-based wallet protocol. Without these, every WaaP auth/signing
  // iframe is silently blocked by the default-src 'self' fallback and the
  // whole wallet looks broken. The domains come from @human.tech/waap-constants.
  const WAAP_FRAME = [
    'https://waap.xyz',
    'https://*.waap.xyz',
    'https://*.silk-protector.com',
    'https://*.silk-protector-microservice-km.com',
    'https://*.silk-protector-microservice-pe.com',
    'https://*.silkwallet.net',
    'https://silksecure.net',
    'https://*.silksecure.net',
    'https://dashboard.silk.sc',
    'https://gastank.app-76797b4474a8.enclave.evervault.com',
  ].join(' ');
  const WAAP_CONNECT = [
    'https://*.waap.xyz',
    'https://prod-waap-ws-relay.fly.dev',
    'wss://prod-waap-ws-relay.fly.dev',
    'https://*.silk-protector.com',
    'https://*.silk-protector-microservice-km.com',
    'https://*.silk-protector-microservice-pe.com',
    'https://*.silkwallet.net',
    'https://silksecure.net',
    'https://*.silksecure.net',
    'https://gastank.app-76797b4474a8.enclave.evervault.com',
    'https://api.fpjs.io',
    'https://fpcdn.io',
  ].join(' ');
  // OAuth providers WaaP redirects to for social auth
  const OAUTH_FORMS = [
    'https://accounts.google.com',
    'https://api.twitter.com',
    'https://x.com',
    'https://twitter.com',
    'https://discord.com',
    'https://github.com',
  ].join(' ');
  c.header('Content-Security-Policy', [
    "default-src 'self'",
    // Inline script in index.html for shell restore — nonce would be ideal but
    // requires templating; unsafe-inline scoped to script-src is the pragmatic
    // first step (still blocks eval, data: URIs, and remote script injection).
    "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "img-src 'self' data: https:",
    `connect-src 'self' https://*.sui.io https://rpc-mainnet.suiscan.xyz https://sui-rpc.publicnode.com https://rpc.ankr.com https://*.blockvision.org https://*.walrus.space https://*.h2o-nodes.com https://*.mirai.cloud https://walrus-aggregator.stakely.io https://walrus-mainnet-aggregator.nami.cloud https://sui-walrus-mainnet-aggregator.bwarelabs.com ${WAAP_CONNECT}`,
    `frame-src 'self' ${WAAP_FRAME}`,
    // An approval page must never sit inside another page.
    c.req.path.startsWith('/agent-human/') || c.req.path === '/mandates' ? "frame-ancestors 'none'" : "frame-ancestors 'self' https://*.sui.ski https://*.passki.xyz",
    "base-uri 'self'",
    `form-action 'self' ${OAUTH_FORMS}`,
  ].join('; '));
});

/** Get the singleton TreasuryAgents DO stub. */
const treasuryStub = (c: { env: Env }) => {
  return c.env.TreasuryAgents.get(c.env.TreasuryAgents.idFromName('treasury'));
};

/**
 * Derive the internal auth token for TreasuryAgents requests.
 * Token = first 34 chars (0x + 32 hex) of ultron's derived Sui address.
 * Returns empty string if no keeper key configured.
 */
let _treasuryAuthCache: string | null = null;
function getTreasuryAuth(env: Env): string {
  if (_treasuryAuthCache !== null) return _treasuryAuthCache;
  if (!hasUltronKey(env)) { _treasuryAuthCache = ''; return ''; }
  _treasuryAuthCache = internalAuthToken(env);
  return _treasuryAuthCache;
}

/**
 * Auth-wrapping proxy for the treasury DO stub.
 * Returns an object with a .fetch() that auto-injects x-treasury-auth.
 */
/**
 * Treasury stub that attaches the internal token. Pass `asUltron` only when
 * this Worker route itself sets `callerAddress` to ultron; otherwise the DO
 * discards any `callerAddress` in the body (it may have come from a client).
 */
function authedTreasuryStub(c: { env: Env }, opts: { asUltron?: boolean } = {}) {
  const stub = treasuryStub(c);
  const auth = getTreasuryAuth(c.env);
  return {
    fetch(req: Request) {
      const headers = new Headers(req.headers);
      headers.set('x-treasury-auth', auth);
      headers.delete('x-ski-as-ultron');
      headers.delete('x-ski-as-admin');
      if (opts.asUltron) headers.set('x-ski-as-ultron', auth);
      if (!headers.has('x-partykit-room')) headers.set('x-partykit-room', 'treasury');
      return stub.fetch(new Request(req.url, {
        method: req.method,
        headers,
        body: req.body,
      }));
    },
  };
}

// hb.sui.ski should be handled by Hayabusa Worker — return 404 with CORS if it reaches here
app.use('*', async (c, next) => {
  const host = new URL(c.req.url).hostname;
  if (host === 'hb.sui.ski') {
    return new Response('', {
      status: 404,
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' },
    });
  }
  return next();
});

// Only browser-facing agents are reachable from the internet. Every other
// Durable Object (treasury, signing, watchers, ...) is server-internal:
// the Worker talks to it through its binding, never through /agents/*.
// Without this, anyone could open a WebSocket to e.g. TreasuryAgents and
// invoke its @callable methods directly.
const PUBLIC_AGENTS = new Set(['session-agent', 'splash-device-agent', 'sponsor-agent']);
app.use('/agents/*', async (c, next) => {
  const name = new URL(c.req.url).pathname.split('/')[2] ?? '';
  if (!PUBLIC_AGENTS.has(name)) return c.json({ error: 'Not found' }, 404);
  return next();
});
// Agents middleware handles WebSocket upgrades and RPC to /agents/*
app.use('/agents/*', agentsMiddleware());

// Health check
// Real dependency checks so an uptime monitor catches outages like the
// Sui JSON-RPC shutdown, a dead gRPC backend, or an empty gas sponsor.
// 200 = all good, 503 = degraded (body says which check failed).
const SPONSOR_LOW_SUI = 0.5;
app.get('/api/health', async (c) => {
  const blocked = await rpcRateCheck(c, 'rpc');
  if (blocked) return blocked;
  const checks: Record<string, { ok: boolean; detail: string; ms: number }> = {};
  const run = async (name: string, fn: () => Promise<string>) => {
    const t = Date.now();
    try { checks[name] = { ok: true, detail: await fn(), ms: Date.now() - t }; }
    catch (err) { checks[name] = { ok: false, detail: (err instanceof Error ? err.message : String(err)).slice(0, 160), ms: Date.now() - t }; }
  };
  await Promise.all([
    run('sui_grpc', async () => `reference gas price ${await handleSuiJsonRpc('suix_getReferenceGasPrice', [])}`),
    run('sui_graphql', async () => {
      const cp = await handleSuiJsonRpc('sui_getCheckpoint', ['0']) as { digest?: string };
      if (!cp?.digest) throw new Error('no checkpoint');
      return 'reachable';
    }),
    run('sponsor_balance', async () => {
      if (!hasUltronKey(c.env)) throw new Error('sponsor key not configured');
      const addr = ultronKeypair(c.env).toSuiAddress();
      const b = await handleSuiJsonRpc('suix_getBalance', [addr, '0x2::sui::SUI']) as { totalBalance: string };
      const sui = Number(b.totalBalance) / 1e9;
      if (sui < SPONSOR_LOW_SUI) throw new Error(`low: ${sui.toFixed(4)} SUI (min ${SPONSOR_LOW_SUI})`);
      return `${sui.toFixed(3)} SUI`;
    }),
    run('sponsor_quota', async () => {
      const q = await sponsorSpentToday(c.env as any);
      if (!q) throw new Error('quota store not bound');
      return `${(Number(q.spentMist) / 1e9).toFixed(3)} / ${(Number(q.capMist) / 1e9).toFixed(1)} SUI sponsored today`;
    }),
  ]);
  const ok = Object.values(checks).every(x => x.ok);
  c.header('Cache-Control', 'no-store');
  return c.json({ status: ok ? 'ok' : 'degraded', version: '2.0.0', checks }, ok ? 200 : 503);
});

// Credential Management — well-known change-password endpoint.
// Browsers + password managers probe `/.well-known/change-password`
// to route the user to the right place when they ask to rotate a
// credential. For a WebAuthn/passkey-first site, we redirect to the
// SKI idle overlay where the user can rotate their passkey. Spec:
// https://w3c.github.io/webappsec-change-password-url/
// RFC 9116 vulnerability disclosure. Expires is computed so it never
// goes stale (the RFC requires a date under a year out).
app.get('/.well-known/security.txt', (c) => {
  const expires = new Date(Date.now() + 180 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const origin = new URL(c.req.url).origin;
  c.header('Cache-Control', 'public, max-age=86400');
  return c.text([
    'Contact: https://github.com/arbuthnot-eth/passki/security/advisories/new',
    `Expires: ${expires}`,
    'Preferred-Languages: en',
    `Canonical: ${origin}/.well-known/security.txt`,
    'Policy: https://github.com/arbuthnot-eth/passki/blob/master/SECURITY.md',
    '',
  ].join('\n'));
});

app.get('/.well-known/change-password', (c) => c.redirect('/#settings', 303));

// Brave Creators publisher verification. Worker-first on /.well-known/*
// would otherwise 404 this path (Hono does not fall through to assets).
app.get(BRAVE_REWARDS_VERIFICATION_PATH, (c) => {
  c.header('Cache-Control', 'public, max-age=86400');
  return c.text(BRAVE_REWARDS_VERIFICATION_BODY);
});

// Agent & wallet auto-discovery for Passki's x402 v2 rails and MCP server.
app.get('/.well-known/suipay-seller', async (c) => c.json((await import('./suipay-seller-manifest.js')).suiPaySellerManifest(new URL(c.req.url).origin), 200, { 'cache-control': 'public, max-age=300' }));
app.get('/.well-known/x402.json', (c) => {
  const origin = new URL(c.req.url).origin;
  c.header('Cache-Control', 'public, max-age=300');
  c.header('Access-Control-Allow-Origin', '*');
  return c.json({
    x402Version: 2,
    provider: 'passki',
    homepage: origin,
    bravePayHub: `${origin}/brave-pay`,
    mcpEndpoint: `${origin}/mcp`,
    networks: ['eip155:8453', 'sui:mainnet'],
    keylessServer: true,
    endpoints: [
      {
        id: 'paid-ai-multi-model',
        method: 'POST',
        url: `${origin}/api/ai/v1/openrouter/chat/completions`,
        termsUrl: `${origin}/api/ai/v1/openrouter/chat/completions`,
        modelsUrl: `${origin}/api/ai/v1/models`,
        description:
          'Multi-model OpenAI-compatible AI gateway (DeepSeek V4.1 Flash 1214, GLM-5.3, Inkling 2 Small, Gemma 4, Claude, Grok, GPT) over Base Mainnet USDC x402 v2 or SuiPay MPP (from $0.005/call, $0.004 with RFC 9421 KYA; JSON & SSE streaming).',
        networks: ['eip155:8453', 'sui:mainnet'],
      },
      {
        id: 'paid-ai-deepseek',
        method: 'POST',
        url: `${origin}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214`,
        termsUrl: `${origin}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214`,
        description:
          'Metered DeepSeek V4.1 Flash 1214 completion ($0.005 USDC/call, $0.004 with RFC 9421 KYA) over Base Mainnet USDC x402 v2 (EIP-3009) or SuiPay MPP (zero server keys).',
        networks: ['eip155:8453', 'sui:mainnet'],
      },
      {
        id: 'paid-ai-prepaid-pass',
        method: 'POST',
        url: `${origin}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/{sha256}`,
        balanceUrl: `${origin}/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass`,
        redeemUrl: `${origin}/api/ai/v1/chat/completions`,
        description:
          'Prepaid 100-call DeepSeek V4.1 Flash pass ($0.50 USDC via Base x402 v2 or SuiPay MPP). Paste the secret into Authorization: Bearer (including Brave Leo BYOM) for 100 streaming calls with zero prompt retention.',
        networks: ['eip155:8453', 'sui:mainnet'],
      },
      {
        id: 'brave-search-x402',
        method: 'POST',
        url: `${origin}/api/search/brave`,
        upstream: 'https://search.agent.s.brave.app/res/v1/llm/context',
        description:
          'Keyless Brave Search API over x402 gateway (LLM Context & Web Search, ~$0.005 Base USDC/query via EIP-3009).',
        networks: ['eip155:8453'],
      },
      {
        id: 'brave-pay-stealth-sweep',
        method: 'POST',
        url: `${origin}/api/brave-pay/sweep-plan`,
        description:
          'Plans a non-custodial USDC sweep to a destination you choose, via a fresh EIP-5564 stealth address or a gas-sponsored Sui USDC transfer. Returns a plan; moves nothing.',
        networks: ['eip155:8453', 'sui:mainnet'],
      },
      {
        id: 'cryptorefills-ens-commerce',
        method: 'GET',
        url: `${origin}/api/cryptorefills/resolve?name=arbuthnot.eth`,
        catalogUrl: `${origin}/api/cryptorefills/catalog?q=eSIM&country=US&coin=BAT`,
        upstream: 'https://api.cryptorefills.com/mcp/http',
        description:
          'Resolve any .eth name or $0-gas .passki.eth subname into multi-chain addresses, live BAT/Base USDC/Solana USDC balances, and live Cryptorefills BAT/x402 gift card & eSIM quotes.',
        networks: ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'eip155:1'],
      },
    ],
  });
});

// Web Bot Auth key directory (RFC 9421 / Cloudflare). Public Ed25519 keys only; no Worker private keys.
app.get('/.well-known/http-message-signatures-directory', async (c) => {
  const { handleHttpMessageSignaturesDirectory, readPasskiWebBotAuthDirectory } = await import('./web-bot-auth.js');
  return handleHttpMessageSignaturesDirectory(await readPasskiWebBotAuthDirectory(c.env.PASSKI_X402_HUB));
});

app.post('/api/web-bot-auth/keys', async (c) => {
  const { kyaPaliasLabel, verifyHttpRequestRfc9421, parseKyaKeyId } = await import('../../packages/passki-agent/src/rfc9421.js');
  const { ed25519Thumbprint } = await import('./web-bot-auth.js');
  const hub = c.env.PASSKI_X402_HUB;
  if (!hub) return c.json({ ok: false, error: 'directory unavailable' }, 503, { 'Access-Control-Allow-Origin': '*' });
  const raw = await c.req.text();
  if (raw.length > 2048) return c.json({ ok: false, error: 'body too large' }, 413, { 'Access-Control-Allow-Origin': '*' });
  let body: { palias?: unknown; x?: unknown } | null = null;
  try { body = JSON.parse(raw) as { palias?: unknown; x?: unknown }; } catch { body = null; }
  const label = kyaPaliasLabel(body?.palias);
  const x = typeof body?.x === 'string' ? body.x : '';
  if (!label || !/^[A-Za-z0-9_-]{43}$/.test(x)) return c.json({ ok: false, error: 'palias and Ed25519 public key x are required' }, 400, { 'Access-Control-Allow-Origin': '*' });
  const palias = label + '.passki.eth';
  const replay = hub.get(hub.idFromName('kya-rfc9421-replay'));
  const verified = await verifyHttpRequestRfc9421(
    { method: 'POST', url: c.req.url, headers: c.req.raw.headers, body: raw },
    {
      resolvePublicKey: async (keyid: string) => {
        const kid = parseKyaKeyId(keyid);
        if (!kid) return null;
        const { record, pq } = await _pqLookupName(c.env, kid.label);
        if (!record) return { bound: false };
        return pq?.address ? { bound: true, pqAddress: pq.address } : { bound: false };
      },
      consumeNonce: (key: string, expiresAtMs: number) => replay.replayConsume(key, { expiresAtMs, network: 'kya-rfc9421' }),
    },
  );
  if (!verified.ok || verified.palias !== palias) return c.json({ ok: false, error: 'KYA signature required to register a Web Bot Auth key' }, 401, { 'Access-Control-Allow-Origin': '*' });
  const kid = ed25519Thumbprint(x);
  const stored = await hub.get(hub.idFromName('web-bot-auth-directory')).webBotAuthRegisterKey({ kid, palias, x });
  if (!stored.ok) return c.json({ ok: false, error: stored.error }, 409, { 'Access-Control-Allow-Origin': '*' });
  return c.json({ ok: true, palias, kid, directory: `${new URL(c.req.url).origin}/.well-known/http-message-signatures-directory` }, 200, { 'Access-Control-Allow-Origin': '*' });
});

app.get('/.well-known/mcp.json', (c) => {
  const origin = new URL(c.req.url).origin;
  c.header('Cache-Control', 'public, max-age=300');
  c.header('Access-Control-Allow-Origin', '*');
  return c.json({
    name: 'passki-x402-mcp',
    version: '2.0.0',
    protocolVersion: PASSKI_MCP_PROTOCOL_VERSION,
    transport: 'streamable-http-jsonrpc',
    endpoint: `${origin}/mcp`,
    x402Discovery: `${origin}/.well-known/x402.json`,
    tools: PASSKI_MCP_ALL_TOOLS.map((t) => ({ name: t.name, description: t.description })),
  });
});

// Public sitemap + robots. These must be Worker-first: the SPA asset
// fallback would otherwise serve index.html for /sitemap.xml and
// /robots.txt (as it did before these routes existed).
app.get('/sitemap.xml', (c) => c.body(sitemapXml(), 200, SITEMAP_HEADERS));
app.get('/robots.txt', (c) => c.body(robotsTxt(), 200, ROBOTS_HEADERS));

// Passki Tip & Brave Pay landing. Worker-first on /tip so the SPA
// asset fallback does not serve index.html. Routes to /brave-pay#tip
// (live working Base USDC / Sui / Brave Rewards tip experience — zero 404).
app.get(BRAVE_CREATORS_TIP_PATH, (c) => c.redirect(PASSKI_TIP_LANDING_PATH, 302));


// ENS CCIP-read gateway — Beldum Iron Defense (#167). Serves
// wildcard `*.waap.eth` resolver callbacks from the on-chain
// OffchainResolver (EIP-3668 redirect target). See
// src/server/ens-resolver.ts.
app.options('/ens-resolver/*', (c) => {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type');
  return c.body(null, 204);
});
app.options('/ens-resolver', (c) => {
  c.header('Access-Control-Allow-Origin', '*');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type');
  return c.body(null, 204);
});
app.get('/ens-resolver/:sender/:data', async (c) => {
  const { handleEnsCcipRead } = await import('./ens-resolver.js');
  return handleEnsCcipRead(c);
});
app.post('/ens-resolver/:sender/:data', async (c) => {
  const { handleEnsCcipRead } = await import('./ens-resolver.js');
  return handleEnsCcipRead(c);
});
app.post('/ens-resolver', async (c) => {
  const { handleEnsCcipRead } = await import('./ens-resolver.js');
  return handleEnsCcipRead(c);
});
app.get('/api/ens-signer-address', async (c) => {
  const { handleEnsSignerAddress } = await import('./ens-resolver.js');
  return handleEnsSignerAddress(c);
});

// Multichain MVR + ENS universal-name contract registry.
app.get('/api/mvr/resolve', async (c) => {
  const { handleMvrResolve } = await import('./mvr-resolve.js');
  return handleMvrResolve(c);
});
app.post('/api/mvr/register', async (c) => {
  const { handleMvrRegister } = await import('./mvr-resolve.js');
  return handleMvrRegister(c);
});

// ── Passki Paid Inbox (`<handle>@passki.xyz`) & Brave Pay Sweep API ──

function isAdminRequest(c: Context<{ Bindings: Env }>): boolean {
  const auth =
    c.req.header('x-treasury-auth') ||
    c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  const expected = getTreasuryAuth(c.env);
  return Boolean(expected && constantTimeEqual(auth, expected));
}

function getEmailHubStub(env: Env, handle: string) {
  if (!env.PASSKI_X402_HUB) return null;
  return env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName(`inbox:${handle.toLowerCase()}`));
}

app.get('/api/email/identity/:address', (c) => {
  const raw = decodeURIComponent(c.req.param('address') || '');
  const identity = parsePasskiEmailHandle(raw);
  if (!identity) {
    return c.json({ ok: false, error: 'Invalid Passki email identity (expected <handle>@passki.xyz)' }, 400);
  }
  return c.json({ ok: true, identity });
});

app.get('/api/email/inbox/:handle/summary', async (c) => {
  const handle = (c.req.param('handle') || '').trim().toLowerCase();
  const identity = parsePasskiEmailHandle(`${handle}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const summary = await stub.getInboxSummary(identity.handle);
  return c.json({ ok: true, identity, summary });
});

app.get('/api/email/inbox/:handle/messages', async (c) => {
  if (!isAdminRequest(c)) return c.json({ error: 'Unauthorized' }, 403);
  const handle = (c.req.param('handle') || '').trim().toLowerCase();
  const identity = parsePasskiEmailHandle(`${handle}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const statusParam = c.req.query('status');
  const status =
    statusParam === 'held' || statusParam === 'delivered' || statusParam === 'rejected'
      ? (statusParam as EmailMessageStatus)
      : undefined;
  const messages = (await stub.listMessages(identity.handle, status)) as unknown[];
  return c.json({ ok: true, handle: identity.handle, count: messages.length, messages });
});

app.post('/api/email/bond/release', async (c) => {
  const bodyText = await c.req.text();
  let body: { handle?: string; bondId?: string; proof?: X402PaymentProof; autoAllowlist?: boolean };
  try {
    body = JSON.parse(bodyText) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const identity = body.handle ? parsePasskiEmailHandle(`${body.handle}@passki.xyz`) : null;
  if (!identity || !body.bondId || !body.proof) {
    return c.json({ error: 'handle, bondId, and proof are required' }, 400);
  }
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const { resolveWeb4Auth } = await import('./web4-open-models.js');
  const auth = await resolveWeb4Auth(c.req.raw.headers, bodyText, (label) => _loginNameAddresses(c.env, label));
  if (!auth.ok) return c.json({ error: auth.error }, auth.status);
  const record = await stub.getMessage(body.bondId);
  const { publicBondView } = await import('./paid-inbox.js');
  const view = record ? publicBondView(record) : null;
  if (auth.auth.verifiedHandle && view) {
    const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
    const denied = await enforceSignedAgentPayment(_spendMandateDeps(c.env), {
      agentPalias: auth.auth.verifiedHandle, agentKeyId: auth.auth.verifiedAddress,
      asset: 'USDC', amount: view.amountUsdc, payee: `${identity.handle}.passki.eth`, category: 'inbox',
    });
    if (denied) return denied;
  }
  const paymentSig = c.req.header('PAYMENT-SIGNATURE');
  const authHeader = c.req.header('Authorization');
  const proof: X402PaymentProof = {
    ...body.proof,
    ...(paymentSig && !body.proof.signature ? { signature: paymentSig } : {}),
    ...(authHeader && /^Payment\s/i.test(authHeader.trim()) && !body.proof.authorization ? { authorization: authHeader } : {}),
  };
  const result = await stub.releaseHeldEmail(body.bondId, proof, body.autoAllowlist === true);
  if (result.ok) {
    if (auth.auth.verifiedHandle && view) {
      const { recordSignedAgentPayment } = await import('./spend-mandate.js');
      await recordSignedAgentPayment(_spendMandateDeps(c.env), { agentPalias: auth.auth.verifiedHandle, amount: view.amountUsdc });
    }
    const receipt = await stub.getPostageReceipt(body.bondId, 'payment');
    return c.json({ ...result, receipt }, 200);
  }
  return c.json(result, 402);
});

app.get('/pay/email/:bondId', async (c) => {
  const bondId = (c.req.param('bondId') || '').trim();
  const { BOND_ID_RE, publicBondView, renderPostagePayPageHtml, renderUnknownPostageHtml } = await import('./paid-inbox.js');
  const missing = () => new Response(renderUnknownPostageHtml(), { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  if (!BOND_ID_RE.test(bondId)) return missing();
  const handle = c.env.PASSKI_X402_HUB ? await c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('inbox-bond-index')).bondIndexGet(bondId) : null;
  if (!handle) return missing();
  const stub = getEmailHubStub(c.env, handle);
  const record = stub ? await stub.getMessage(bondId) : null;
  const view = record ? publicBondView(record) : null;
  if (!view) return missing();
  return new Response(renderPostagePayPageHtml(view), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
});

app.get('/api/email/bond/:bondId', async (c) => {
  const bondId = (c.req.param('bondId') || '').trim();
  const { BOND_ID_RE, publicBondView, bondChallengeHeaders, suiPayChallengeForBond } = await import('./paid-inbox.js');
  if (!BOND_ID_RE.test(bondId) || !c.env.PASSKI_X402_HUB) return c.json({ error: 'Unknown bond' }, 404);
  const handle = await c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('inbox-bond-index')).bondIndexGet(bondId);
  if (!handle) return c.json({ error: 'Unknown bond' }, 404);
  const stub = getEmailHubStub(c.env, handle);
  const record = stub ? await stub.getMessage(bondId) : null;
  const view = record ? publicBondView(record) : null;
  if (!view) return c.json({ error: 'Unknown bond' }, 404);
  if (view.status !== 'held') return c.json({ ok: true, ...view, challenge: undefined });
  // Both dialects of the same SuiPay offer: MPP in WWW-Authenticate, x402 in accepts[] / PAYMENT-REQUIRED.
  const offer = await suiPayChallengeForBond(view);
  if (c.req.query('rail') === 'suipay') {
    return c.json({ ...view, rail: 'suipay' }, 402, { 'WWW-Authenticate': offer.wwwAuthenticate, ...bondChallengeHeaders(view, offer.offer), 'cache-control': 'no-store' });
  }
  return c.json(view, 402, { ...bondChallengeHeaders(view, offer.offer), 'WWW-Authenticate': offer.wwwAuthenticate });
});

async function requireInboxOwner(c: Context<{ Bindings: Env }>, handle: string, login: { message?: unknown; signature?: unknown }) {
  const { verifyInboxOwnerLogin } = await import('./paid-inbox.js');
  return verifyInboxOwnerLogin(login, handle, (label, parent) => _loginNameAddresses(c.env, label, parent));
}

app.post('/api/email/inbox/:handle/settings', async (c) => {
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const body = await c.req.json().catch(() => ({})) as { login?: { message?: unknown; signature?: unknown }; postageUsdc?: string; autoApproveReplied?: boolean; allow?: string };
  const owner = await requireInboxOwner(c, identity.handle, body.login ?? {});
  if (!owner.ok) return c.json({ error: owner.error }, 403);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  try {
    const settings = await stub.setInboxSettings(identity.handle, {
      ...(body.postageUsdc ? { postageUsdc: body.postageUsdc } : {}),
      ...(typeof body.autoApproveReplied === 'boolean' ? { autoApproveReplied: body.autoApproveReplied } : {}),
    });
    const entries = body.allow ? await stub.addAllowlistEntry(identity.handle, body.allow) : await stub.listAllowlist(identity.handle);
    return c.json({ ok: true, settings, entries });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Could not save settings' }, 400);
  }
});

app.post('/api/email/inbox/:handle/owner-messages', async (c) => {
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const body = await c.req.json().catch(() => ({})) as { login?: { message?: unknown; signature?: unknown } };
  const owner = await requireInboxOwner(c, identity.handle, body.login ?? {});
  if (!owner.ok) return c.json({ error: owner.error }, 403);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const messages = ((await stub.listMessages(identity.handle)) as Array<{
    id: string; senderEmail: string; subject: string; status: string; createdAt: number; bodyText: string | null;
  }>).map((m) => ({
    id: m.id, senderEmail: m.senderEmail, subject: m.subject, status: m.status, createdAt: m.createdAt,
    bodyText: m.status === 'held' ? null : m.bodyText,
  }));
  return c.json({ ok: true, messages });
});

app.post('/api/email/inbox/:handle/reply', async (c) => {
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const body = await c.req.json().catch(() => ({})) as { login?: { message?: unknown; signature?: unknown }; bondId?: string; text?: string };
  const owner = await requireInboxOwner(c, identity.handle, body.login ?? {});
  if (!owner.ok) return c.json({ error: owner.error }, 403);
  if (!body.bondId || !body.text) return c.json({ error: 'bondId and text are required' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const result = await stub.recordOwnerReply(body.bondId, { text: body.text, signature: String(body.login?.signature ?? ''), signer: owner.address });
  return c.json(result, result.ok ? 200 : 400);
});

app.post('/api/email/bond/refund', async (c) => {
  if (!isAdminRequest(c)) return c.json({ error: 'Unauthorized' }, 403);
  let body: { handle?: string; bondId?: string };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const identity = body.handle ? parsePasskiEmailHandle(`${body.handle}@passki.xyz`) : null;
  if (!identity || !body.bondId) {
    return c.json({ error: 'handle and bondId are required' }, 400);
  }
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const result = await stub.refundBond(body.bondId);
  return c.json(result, result.ok ? 200 : 400);
});

app.get('/api/email/allowlist/:handle', async (c) => {
  if (!isAdminRequest(c)) return c.json({ error: 'Unauthorized' }, 403);
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const entries = await stub.listAllowlist(identity.handle);
  return c.json({ ok: true, handle: identity.handle, entries });
});

app.post('/api/email/allowlist/:handle', async (c) => {
  if (!isAdminRequest(c)) return c.json({ error: 'Unauthorized' }, 403);
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  let body: { senderEmail?: string };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if (!body.senderEmail) return c.json({ error: 'senderEmail required' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const entries = await stub.addAllowlistSender(identity.handle, body.senderEmail);
  return c.json({ ok: true, handle: identity.handle, entries });
});

app.delete('/api/email/allowlist/:handle', async (c) => {
  if (!isAdminRequest(c)) return c.json({ error: 'Unauthorized' }, 403);
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  if (!identity) return c.json({ error: 'Invalid Passki handle' }, 400);
  const senderEmail = c.req.query('senderEmail') || '';
  if (!senderEmail) return c.json({ error: 'senderEmail query param required' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const entries = await stub.removeAllowlistSender(identity.handle, senderEmail);
  return c.json({ ok: true, handle: identity.handle, entries });
});

app.get('/api/email/approval/:handle/:intentId', async (c) => {
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  const intentId = (c.req.param('intentId') || '').trim();
  if (!identity || !intentId) return c.json({ error: 'Invalid handle or intentId' }, 400);
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const approval = await stub.getSpendApproval(intentId);
  if (!approval) return c.json({ error: 'Approval intent not found' }, 404);
  return c.json({ ok: true, approval });
});

app.post('/api/email/approval/:handle/:intentId/approve', async (c) => {
  const identity = parsePasskiEmailHandle(`${c.req.param('handle') || ''}@passki.xyz`);
  const intentId = (c.req.param('intentId') || '').trim();
  if (!identity || !intentId) return c.json({ error: 'Invalid handle or intentId' }, 400);
  let proof: PasskeyApprovalProof;
  try {
    proof = (await c.req.json()) as PasskeyApprovalProof;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const stub = getEmailHubStub(c.env, identity.handle);
  if (!stub) return c.json({ error: 'Email hub unavailable' }, 503);
  const result = await stub.approveAgentSpend(intentId, proof);
  return c.json(result, result.ok ? 200 : 400);
});

app.get('/api/cryptorefills/resolve', async (c) => {
  const name = (c.req.query('name') || '').trim();
  if (!name) return c.json({ ok: false, error: 'Provide ?name=<name.eth|label.passki.eth>' }, 400);
  const hub = c.env.PASSKI_X402_HUB
    ? c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'))
    : null;
  try {
    const target = await resolveEnsCommerceTarget(name, {
      hub,
      ethRpcUrl: c.env.ALCHEMY_ETH_URL,
      heliusApiKey: c.env.HELIUS_API_KEY,
    });
    return c.json(target, 200, { 'cache-control': 'public, max-age=15' });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : 'ENS resolution failed' }, 400);
  }
});

app.get('/api/cryptorefills/catalog', async (c) => {
  const q = (c.req.query('q') || 'eSIM').trim();
  const country = (c.req.query('country') || 'US').trim().toUpperCase();
  const coin = (c.req.query('coin') || 'BAT').trim().toUpperCase() === 'USDC' ? 'USDC' : 'BAT';
  const brandOverride = (c.req.query('brand') || '').trim();
  try {
    const brands = await searchCryptorefillsCatalog(q, country);
    const selectedBrand = brandOverride || brands[0]?.brand || q;
    const quotes = await quoteCryptorefillsBrand(selectedBrand, country, coin).catch(() => []);
    return c.json(
      {
        ok: true,
        query: q,
        countryCode: country,
        coin,
        selectedBrand,
        brands,
        quotes,
      },
      200,
      { 'cache-control': 'public, max-age=30' },
    );
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : 'Cryptorefills catalog error' }, 502);
  }
});

app.post('/api/brave-pay/sweep-plan', async (c) => {
  let body: {
    availableUsdc?: string | number;
    minSweepUsdc?: string | number;
    network?: string;
    destination?: string;
    resolvedFromName?: string;
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  try {
    const plan = planBravePaySweep({
      availableUsdc: BigInt(String(body.availableUsdc ?? '0')),
      ...(body.minSweepUsdc !== undefined ? { minSweepUsdc: BigInt(String(body.minSweepUsdc)) } : {}),
      network: body.network === SUI_MAINNET_NETWORK ? SUI_MAINNET_NETWORK : BASE_MAINNET_NETWORK,
      destination: String(body.destination ?? ''),
      ...(body.resolvedFromName ? { resolvedFromName: body.resolvedFromName } : {}),
    });
    return c.json({ ok: true, plan: { ...plan, amountUsdc: plan.amountUsdc.toString() } });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// ── Wildcard SuiNS profile pages (<name>.passki.xyz) ──
const RESERVED_PASSKI_SUBDOMAINS = new Set(['www', 'api', 'hb', 't', 'd', 'dev', 'staging']);
const SUINS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function extractPasskiProfileLabel(hostname: string): string | null {
  const host = hostname.toLowerCase();
  if (!host.endsWith('.passki.xyz')) return null;
  const label = host.slice(0, -'.passki.xyz'.length);
  if (!label || RESERVED_PASSKI_SUBDOMAINS.has(label)) return null;
  if (!SUINS_LABEL_RE.test(label)) return null;
  return label;
}

function escapeProfileHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Privacy & Passkey Co-Recovery Architecture (`/privacy`) ──
app.get('/privacy', async () => {
  const { renderPrivacyHtml } = await import('./handle-profile.js');
  return new Response(renderPrivacyHtml(), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=120, s-maxage=300',
    },
  });
});

// ── Gift card catalog (`/spend`) & planned bonded inbox status page (`/inbox`) ──
app.get('/spend', async () => {
  const { renderSpendPageHtml } = await import('./spend-inbox-pages.js');
  return new Response(renderSpendPageHtml(null), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=120, s-maxage=300' },
  });
});
app.get('/spend/:handle', async (c) => {
  const { renderSpendPageHtml } = await import('./spend-inbox-pages.js');
  return new Response(renderSpendPageHtml(c.req.param('handle')), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=120, s-maxage=300' },
  });
});
app.get('/developers', async () => {
  const { renderDevelopersPageHtml } = await import('./developers-page.js');
  return new Response(renderDevelopersPageHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });
});
app.get('/me', async () => {
  const { renderOwnerDashboardHtml } = await import('./owner-dashboard-page.js');
  return new Response(renderOwnerDashboardHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
});
app.get('/demo', async () => {
  const { renderDemoPageHtml } = await import('./demo-page.js');
  return new Response(renderDemoPageHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' } });
});

app.get('/inbox', async () => {
  const { renderInboxPageHtml } = await import('./spend-inbox-pages.js');
  return new Response(renderInboxPageHtml(null), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
});
app.get('/inbox/:handle', async (c) => {
  const { renderInboxPageHtml } = await import('./spend-inbox-pages.js');
  return new Response(renderInboxPageHtml(c.req.param('handle')), {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
});

app.get('/api/stealth/derive/:handle', async (c) => {
  const { resolveHandleProfile, deriveEip5564StealthForHandle } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data || (!data.ethAddress && !data.suiAddress)) {
    return c.json({ ok: false, error: 'Handle not registered' }, 404, { 'access-control-allow-origin': '*' });
  }
  const derived = deriveEip5564StealthForHandle(data.label, (data.ethAddress || data.suiAddress)!);
  return c.json({ ok: true, ...derived }, 200, {
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
});

app.get('/api/stealth/roundtrip/:handle', async (c) => {
  const { resolveHandleProfile, runEip5564RoundTripProof } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data || (!data.ethAddress && !data.suiAddress)) {
    return c.json({ ok: false, error: 'Handle not registered' }, 404, { 'access-control-allow-origin': '*' });
  }
  const proof = runEip5564RoundTripProof(data.label, (data.ethAddress || data.suiAddress)!);
  return c.json({ ok: true, ...proof }, 200, {
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
});

// ── Post-quantum universal usernames ──
// Look up the ML-DSA-65 key bound to a name (owner-signed + PQ proof-of-possession via /api/ens/pq-bind).
async function _pqLookupName(env: Env, raw: string) {
  const { pqNameLabel, parsePqRecord } = await import('./pq-names.js');
  const label = pqNameLabel(raw);
  if (!/^[a-z0-9-]{3,63}$/.test(label) || !env.PASSKI_X402_HUB) return { label, record: null, pq: null };
  const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const record = await hub.ensLookupSubname('passki.eth', label).catch(() => null);
  return { label, record, pq: parsePqRecord(record?.texts?.['passki.pq']) };
}

// ── Sign in with Passki: any site verifies a name.passki.eth login (classical, passkey or PQ alias) ──
async function _loginNameAddresses(env: Env, label: string, parent = 'passki.eth'): Promise<string[]> {
  if (parent !== 'passki.eth') {
    // whelm.eth / waap.eth agent names live only in the ENS subname registry.
    const hub = env.PASSKI_X402_HUB;
    if (!hub) return [];
    const rec = await hub.get(hub.idFromName('ens-registry')).ensLookupSubname(parent, label).catch(() => null);
    return rec ? [rec.ownerSui, rec.chains?.sui].filter((a): a is string => !!a) : [];
  }
  const { lookupSuinsName } = await import('./suins-lookup.js');
  const suins = await lookupSuinsName(label).catch(() => null);
  if (suins) return [suins.owner, suins.target].filter((a): a is string => !!a); // SuiNS owner wins
  const { record } = await _pqLookupName(env, label);
  return record ? [record.ownerSui, record.chains?.sui].filter((a): a is string => !!a) : [];
}

app.options('/api/auth/verify', () => new Response(null, { status: 204, headers: {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type',
} }));
app.post('/api/auth/verify', async (c) => {
  const { verifyPasskiLogin } = await import('./passki-login.js');
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const result = await verifyPasskiLogin(body, (label, parent) => _loginNameAddresses(c.env, label, parent));
  return c.json(result, result.ok ? 200 : 401, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
});

// ── Open-model gateway (/ai, /api/ai/v1) — metered per caller by PasskiAiAgent ──
const AI_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, payment-signature, x-payment, x-payment-tx-hash, x-payment-salt, x-payment-binding, x-passki-name, x-passki-address, x-passki-timestamp, x-passki-signature, signature, signature-input, content-digest, x-passki-agent, x-passki-amount-usd, x-passki-require-kya, x-passki-pass, x-passki-bat-address, x-passki-alias, x-solana-tx-signature',
  'access-control-expose-headers': 'x-passki-tokens-remaining, x-passki-pass-calls-left, x-passki-bat-holder, x-passki-bat-multiplier, x-passki-kya-decision, x-passki-kya-agent, x-passki-kya-risk-score, x-passki-kya-posture, www-authenticate, payment-required, payment-response, payment-receipt',
};
const withAiCors = (res: Response) => {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(AI_CORS)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
};
app.options('/api/ai/v1/*', () => new Response(null, { status: 204, headers: AI_CORS }));
// Boundary KYA: classify every /api/ai/v1 request at the edge and attach X-Passki-KYA-* headers (strict opt-in via
// X-Passki-Require-KYA: strict). Nonce replay uses the existing PASSKI_X402_HUB store; no new bindings.
async function _aiBoundary(c: { req: { raw: Request }; env: Env }, handler: (kya: import('./ai-boundary-kya.js').AiBoundaryOutcome | null) => Promise<Response>): Promise<Response> {
  const { withAiBoundaryKya } = await import('./ai-boundary-kya.js');
  const hub = c.env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('kya-rfc9421-replay')) : null;
  const res = await withAiBoundaryKya(c.req.raw, {
    kya: {
      resolvePublicKey: async (keyid: string) => {
        const { parseKyaKeyId } = await import('../../packages/passki-agent/src/rfc9421.js');
        const kid = parseKyaKeyId(keyid);
        if (!kid) return null;
        const { record, pq } = await _pqLookupName(c.env, kid.label);
        if (!record) return { bound: false };
        return pq?.address ? { bound: true, pqAddress: pq.address } : { bound: false };
      },
      consumeNonce: stub ? (key: string, expiresAtMs: number) => stub.replayConsume(key, { expiresAtMs, network: 'kya-rfc9421' }) : undefined,
    },
    resolveName: (label) => _loginNameAddresses(c.env, label),
  }, handler);
  return withAiCors(res);
}
async function _payoutBaseAddress(env: Env, label = 'brando'): Promise<string | null> {
  if (!env.PASSKI_X402_HUB) return null;
  const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const rec = await hub.ensLookupSubname('passki.eth', label);
  return rec?.chains?.base || rec?.chains?.eth || null;
}
async function _payoutSolanaAddress(env: Env, label = 'brando'): Promise<string | null> {
  if (!env.PASSKI_X402_HUB) return null;
  const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const rec = await hub.ensLookupSubname('passki.eth', label);
  return rec?.chains?.sol || null;
}
async function _resolveAliasChains(env: Env, label: string): Promise<{ eth?: string | null; sol?: string | null } | null> {
  if (!env.PASSKI_X402_HUB) return null;
  const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const rec = await hub.ensLookupSubname('passki.eth', label).catch(() => null);
  if (!rec) return null;
  return { eth: rec.chains?.eth || rec.chains?.base || null, sol: rec.chains?.sol || null };
}
app.get('/api/capabilities.json', async (c) => {
  const { handleCapabilitiesRequest } = await import('./capabilities.js');
  const { callableStoreFromEnv, listCallableNames } = await import('./callable-names.js');
  const store = await callableStoreFromEnv(c.env);
  const names = store ? await listCallableNames(store) : [];
  return handleCapabilitiesRequest(names);
});
app.get('/api/ai/v1/models', async (c) => {
  const { handleModelsRequest } = await import('./web4-open-models.js');
  return _aiBoundary(c, async () => handleModelsRequest());
});
app.post('/api/ai/v1/chat/completions', async (c) => {
  const { handleChatCompletionsRequest } = await import('./web4-open-models.js');
  let waitUntil: ((p: Promise<unknown>) => void) | undefined;
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === 'function') waitUntil = (p) => ctx.waitUntil(p);
  } catch { /* test env without ExecutionContext */ }
  return _aiBoundary(c, () => handleChatCompletionsRequest(c.req.raw, c.env, (label) => _loginNameAddresses(c.env, label), undefined, { waitUntil, resolveAliasChains: (label) => _resolveAliasChains(c.env, label) }));
});
app.get('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214', async (c) => {
  const { handleOpenRouterTerms } = await import('./openrouter-suipay.js');
  return _aiBoundary(c, async () => handleOpenRouterTerms(c.env, new URL(c.req.url).origin));
});
app.post('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214', async (c) => {
  const { handleOpenRouterDeepSeek } = await import('./openrouter-suipay.js');
  // A verified agent identity gets the declared-agent price.
  const { verifiedAgentName } = await import('./ai-boundary-kya.js');
  return _aiBoundary(c, (kya) => handleOpenRouterDeepSeek(c.req.raw, c.env, {
    resolveName: (label) => _loginNameAddresses(c.env, label),
    resolveBasePayTo: () => _payoutBaseAddress(c.env),
    declaredAgent: verifiedAgentName(kya),
    mandates: _spendMandateDeps(c.env),
  }));
});
app.get('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass', async (c) => {
  const { handlePassBalance } = await import('./openrouter-suipay.js');
  return _aiBoundary(c, () => handlePassBalance(c.req.raw, c.env));
});
app.post('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash', async (c) => {
  const { handleBuyPass } = await import('./openrouter-suipay.js');
  const { verifiedAgentName } = await import('./ai-boundary-kya.js');
  return _aiBoundary(c, (kya) => handleBuyPass(c.req.raw, c.env, {
    resolveName: (label) => _loginNameAddresses(c.env, label),
    resolveBasePayTo: () => _payoutBaseAddress(c.env),
    declaredAgent: verifiedAgentName(kya),
    mandates: _spendMandateDeps(c.env),
  }));
});
app.post('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/:hash/bat', async (c) => {
  const { handleBuyPassWithBat } = await import('./bat-solana.js');
  return _aiBoundary(c, () => handleBuyPassWithBat(c.req.raw, c.env, {
    resolveSolanaPayTo: () => _payoutSolanaAddress(c.env),
  }));
});
app.get('/api/ai/v1/openrouter/chat/completions', async (c) => {
  const { handlePaidSwitcherTerms } = await import('./openrouter-suipay.js');
  return _aiBoundary(c, async () => handlePaidSwitcherTerms(c.env, new URL(c.req.url).origin));
});
app.post('/api/ai/v1/openrouter/chat/completions', async (c) => {
  const { handlePaidChatCompletions } = await import('./openrouter-suipay.js');
  const { verifiedAgentName } = await import('./ai-boundary-kya.js');
  return _aiBoundary(c, (kya) => handlePaidChatCompletions(c.req.raw, c.env, {
    resolveName: (label) => _loginNameAddresses(c.env, label),
    resolveBasePayTo: () => _payoutBaseAddress(c.env),
    declaredAgent: verifiedAgentName(kya),
    mandates: _spendMandateDeps(c.env),
  }));
});
app.get('/api/ai/v1/openrouter/*', async (c) => {
  const { handlePaidModelTerms, paidSlugFromPath, resolvePaidModel } = await import('./openrouter-suipay.js');
  const slug = paidSlugFromPath(new URL(c.req.url).pathname);
  const spec = slug ? resolvePaidModel(slug) : null;
  if (!spec) return _aiBoundary(c, async () => new Response(JSON.stringify({ error: { message: `Unknown paid model "${slug ?? ''}"`, type: 'not_found' } }), { status: 404, headers: { 'content-type': 'application/json; charset=utf-8' } }));
  return _aiBoundary(c, async () => handlePaidModelTerms(c.env, new URL(c.req.url).origin, spec));
});
app.post('/api/ai/v1/openrouter/*', async (c) => {
  const { handlePaidModelBySlug, paidSlugFromPath } = await import('./openrouter-suipay.js');
  const slug = paidSlugFromPath(new URL(c.req.url).pathname) ?? '';
  const { verifiedAgentName } = await import('./ai-boundary-kya.js');
  return _aiBoundary(c, (kya) => handlePaidModelBySlug(c.req.raw, c.env, {
    resolveName: (label) => _loginNameAddresses(c.env, label),
    resolveBasePayTo: () => _payoutBaseAddress(c.env),
    declaredAgent: verifiedAgentName(kya),
    mandates: _spendMandateDeps(c.env),
  }, slug));
});
app.get('/api/ai/v1/bat/status', async (c) => {
  const { handleBatStatusRequest } = await import('./bat-holder.js');
  return _aiBoundary(c, () => handleBatStatusRequest(c.req.raw, c.env, {
    resolveAliasChains: (label) => _resolveAliasChains(c.env, label),
  }));
});
app.get('/api/ai/v1/bat/pass', async (c) => {
  const { handleBatPassTerms } = await import('./bat-solana.js');
  return _aiBoundary(c, () => handleBatPassTerms(c.env, new URL(c.req.url).origin, {
    resolveSolanaPayTo: () => _payoutSolanaAddress(c.env),
  }, c.req.query('hash')));
});
app.get('/api/ai/v1/usage', async (c) => {
  const { handleUsageRequest } = await import('./web4-open-models.js');
  return _aiBoundary(c, () => handleUsageRequest(c.req.raw, c.env, (label) => _loginNameAddresses(c.env, label), undefined, {
    resolveAliasChains: (label) => _resolveAliasChains(c.env, label),
  }));
});
app.get('/ai', async (c) => {
  const [{ renderWeb4AiConsoleHtml }, { resolveBatSolanaRecipient }] = await Promise.all([
    import('./web4-open-models.js'),
    import('./bat-solana.js'),
  ]);
  const batRec = await resolveBatSolanaRecipient(c.env, () => _payoutSolanaAddress(c.env)).catch(() => ({ recipient: null, source: 'none' as const }));
  return c.html(renderWeb4AiConsoleHtml({ batSolanaRecipient: batRec.recipient }));
});

// ── Pay-per-use licensing demo (Sui testnet): agents pay creators over x402 ──
app.options('/api/license/*', () => new Response(null, { status: 204, headers: {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'authorization, payment-signature, x-payment, x-passki-name, x-passki-address, x-passki-timestamp, x-passki-signature',
  'access-control-expose-headers': 'payment-required, payment-response, www-authenticate, payment-receipt',
} }));
app.get('/api/license/catalog', async (c) => {
  const { handleLicenseCatalog } = await import('./creator-license.js');
  return handleLicenseCatalog(new URL(c.req.url).origin, c.env);
});
app.get('/api/license/:creator/ledger', async (c) => {
  const { handleLicenseLedger } = await import('./creator-license.js');
  return handleLicenseLedger(c.req.param('creator').toLowerCase(), c.env);
});
app.get('/api/license/:creator/:item', async (c) => {
  const { handleLicenseRequest } = await import('./creator-license.js');
  const res = await handleLicenseRequest(c.req.raw, c.req.param('creator').toLowerCase(), c.req.param('item'), c.env, {
    resolveName: (label) => _loginNameAddresses(c.env, label),
    mandates: _spendMandateDeps(c.env),
  });
  res.headers.set('access-control-expose-headers', 'payment-required, payment-response, www-authenticate, payment-receipt');
  return res;
});
app.get('/pay-per-use', async (c) => {
  const { renderLicenseDemoHtml } = await import('./creator-license-page.js');
  const { licenseNet } = await import('./creator-license.js');
  return c.html(renderLicenseDemoHtml(licenseNet(c.env)));
});

// ── Verified-human retention receipts (/shows) ──
async function _showsDeps(env: Env): Promise<import('./shows-retention.js').ShowsDeps> {
  const hub = env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('shows-retention')) : null;
  const replay = hub ? hub.get(hub.idFromName('shows-replay')) : null;
  return {
    store: stub ? {
      ensureDemo: (demo) => stub.showsEnsureDemo(demo),
      putSeries: (s) => stub.showsPutSeries(s),
      getSeries: (id) => stub.showsGetSeries(id),
      listSeries: () => stub.showsListSeries(),
      recordView: (v) => stub.showsRecordView(v),
      listViews: (id) => stub.showsListViews(id),
      hitRate: (palias, now, windowMs, limit) => stub.showsHitRate(palias, now, windowMs, limit),
      consumeDigest: (digest) => stub.showsConsumeDigest(digest),
      putReceipt: (row) => stub.showsPutReceipt(row),
      getReceipt: (id) => stub.showsGetReceipt(id),
    } : null,
    resolveName: (label: string) => _loginNameAddresses(env, label),
    consumeNonce: replay
      ? (nonce, palias) => replay.replayConsume('shows-login:' + palias + ':' + nonce, { expiresAtMs: Date.now() + 24 * 60 * 60 * 1000, network: 'shows-retention' })
      : async () => false,
    lookupPq: async (label) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
    licenseNetwork: env.LICENSE_SUI_NETWORK,
    walrusPublisherUrl: env.WALRUS_PUBLISHER_URL,
    walrusPublisherToken: env.WALRUS_PUBLISHER_TOKEN,
  };
}
app.options('/api/shows', async () => (await import('./shows-retention.js')).showsOptions());
app.options('/api/shows/*', async () => (await import('./shows-retention.js')).showsOptions());
app.all('/api/shows', async (c) => (await import('./shows-retention.js')).handleShowsRequest(c.req.raw, await _showsDeps(c.env)));
app.all('/api/shows/*', async (c) => (await import('./shows-retention.js')).handleShowsRequest(c.req.raw, await _showsDeps(c.env)));
app.get('/shows', async () => {
  const { renderShowsPageHtml } = await import('./shows-page.js');
  return new Response(renderShowsPageHtml(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
});
app.get('/shows.js', async () => {
  const { renderShowsEmbedJs } = await import('./shows-embed.js');
  return new Response(renderShowsEmbedJs(), { headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' } });
});

// ── Callable names: paid POST /call/:name, owner settings, discovery ──
async function _callableDeps(env: Env) {
  const { callableStoreFromEnv } = await import('./callable-names.js');
  const store = await callableStoreFromEnv(env);
  if (!store) return null;
  return {
    store,
    resolveName: (label: string) => _loginNameAddresses(env, label),
    mandates: _spendMandateDeps(env),
  };
}
app.options('/call/*', () => new Response(null, { status: 204, headers: {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, payment-signature, x-payment, x-passki-name, x-passki-address, x-passki-timestamp, x-passki-signature',
  'access-control-expose-headers': 'payment-required, payment-response, www-authenticate, payment-receipt',
} }));
app.options('/api/call/*', () => new Response(null, { status: 204, headers: {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
} }));
app.get('/call/:name/settings', async (c) => {
  const { normalizeCallableLabel } = await import('./callable-names.js');
  const { renderCallableSettingsHtml } = await import('./callable-names-page.js');
  const label = normalizeCallableLabel(c.req.param('name'));
  if (!label) return c.text('Invalid name', 400);
  return c.html(renderCallableSettingsHtml(label));
});
app.get('/call/:name', async (c) => {
  const { handleCallSchema } = await import('./callable-names.js');
  const deps = await _callableDeps(c.env);
  if (!deps) return c.json({ error: 'Callable names unavailable' }, 503);
  return handleCallSchema(c.req.raw, c.req.param('name'), c.env, deps);
});
app.post('/call/:name', async (c) => {
  const { handleCallRequest } = await import('./callable-names.js');
  const deps = await _callableDeps(c.env);
  if (!deps) return c.json({ error: 'Callable names unavailable' }, 503);
  const res = await handleCallRequest(c.req.raw, c.req.param('name'), c.env, deps);
  res.headers.set('access-control-expose-headers', 'payment-required, payment-response, www-authenticate, payment-receipt');
  return res;
});
app.get('/api/call/:name/challenge', async (c) => {
  const { handleCallChallenge } = await import('./callable-names.js');
  const deps = await _callableDeps(c.env);
  if (!deps) return c.json({ error: 'Callable names unavailable' }, 503);
  return handleCallChallenge(c.req.param('name'), deps);
});
app.get('/api/call/:name/config', async (c) => {
  const { handleCallableConfigGet } = await import('./callable-names.js');
  const deps = await _callableDeps(c.env);
  if (!deps) return c.json({ error: 'Callable names unavailable' }, 503);
  return handleCallableConfigGet(c.req.raw, c.req.param('name'), c.env, deps);
});
app.put('/api/call/:name/config', async (c) => {
  const { handleCallableConfigPut } = await import('./callable-names.js');
  const deps = await _callableDeps(c.env);
  if (!deps) return c.json({ error: 'Callable names unavailable' }, 503);
  return handleCallableConfigPut(c.req.raw, c.req.param('name'), c.env, deps);
});

app.get('/api/pq/name/:name', async (c) => {
  const { SUI_MLDSA65_STATUS } = await import('./pq-names.js');
  const { label, record, pq } = await _pqLookupName(c.env, c.req.param('name'));
  const h = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=30' };
  if (!record) return c.json({ ok: false, name: `${label}.passki.eth`, error: 'Name not claimed' }, 404, h);
  return c.json({
    ok: true,
    name: record.fullName,
    bound: !!pq,
    scheme: pq ? 'ml-dsa-65' : null,
    standard: 'NIST FIPS 204 ML-DSA-65',
    pqAddress: pq?.address ?? null,
    owner: record.ownerSui,
    ensTextKey: 'passki.pq',
    verify: { method: 'POST', url: 'https://passki.xyz/api/pq/verify', body: { name: record.fullName, message: '<utf-8 string>', signature: '<base64 Sui ML-DSA-65 serialized signature>' } },
    sui: SUI_MLDSA65_STATUS,
  }, 200, h);
});

// ── Server-verified ML-DSA-65 receipt batch anchor (passki-receipt-batch/v1) ──
// Storage: existing PASSKI_X402_HUB Durable Object binding, dedicated "receipt-batch-anchor" instance.
async function _receiptBatchAnchorDeps(env: Env) {
  const hub = env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('receipt-batch-anchor')) : null;
  return {
    store: stub ? {
      get: (id: string) => stub.receiptAnchorGet(id),
      insert: (r: import('./receipt-batch-anchor.js').AnchoredBatchRecord) => stub.receiptAnchorInsert(r),
      setWalrusBlobId: (id: string, blobId: string) => stub.receiptAnchorSetWalrusBlobId(id, blobId),
      listByAgent: (label: string, limit: number) => stub.receiptAnchorListByAgent(label, limit),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
    walrusPublisherUrl: env.WALRUS_PUBLISHER_URL,
    walrusPublisherToken: env.WALRUS_PUBLISHER_TOKEN,
  };
}
function _receiptLogDeps(env: Env): import('./receipt-log.js').ReceiptLogDeps {
  const hub = env.PASSKI_X402_HUB;
  // Spread over 16 stores by name, so one busy agent does not slow every other one. Never change this: it is where the data is.
  const at = (label: string) => hub!.get(hub!.idFromName('receipt-log-' + ([...label].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0) % 16)));
  return {
    store: hub ? {
      append: (label, e) => at(label).receiptLogAppend(label, e),
      get: (label, seq) => at(label).receiptLogGet(label, seq),
      list: (label, before) => at(label).receiptLogList(label, before),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
  };
}
app.post('/api/receipts/log', async (c) => (await import('./receipt-log.js')).handleReceiptLogPost(c.req.raw, _receiptLogDeps(c.env)));
app.get('/api/receipts/log/:name', async (c) => (await import('./receipt-log.js')).handleReceiptLogGet(c.req.raw, c.req.param('name'), undefined, _receiptLogDeps(c.env)));
app.get('/api/receipts/log/:name/:seq', async (c) => (await import('./receipt-log.js')).handleReceiptLogGet(c.req.raw, c.req.param('name'), c.req.param('seq'), _receiptLogDeps(c.env)));
app.options('/api/receipts/*', async () => (await import('./receipt-batch-anchor.js')).receiptBatchAnchorOptions());
app.post('/api/receipts/batch', async (c) => {
  const m = await import('./receipt-batch-anchor.js');
  return m.handleReceiptBatchAnchorPost(c.req.raw, await _receiptBatchAnchorDeps(c.env));
});
app.get('/api/receipts/batch/:batchId', async (c) => {
  const m = await import('./receipt-batch-anchor.js');
  return m.handleReceiptBatchAnchorGet(c.req.raw, c.req.param('batchId'), await _receiptBatchAnchorDeps(c.env));
});
app.post('/api/receipts/verify-disclosure', async (c) => {
  const m = await import('./receipt-batch-anchor.js');
  return m.handleStealthDisclosureVerify(c.req.raw, await _receiptBatchAnchorDeps(c.env));
});
app.get('/api/receipts/agent/:name', async (c) => {
  const m = await import('./receipt-batch-anchor.js');
  return m.handleReceiptBatchAgentList(c.req.raw, c.req.param('name'), await _receiptBatchAnchorDeps(c.env));
});

// ── Know Your Agent (KYA): RFC 9421 ML-DSA-65 HTTP Message Signatures + declared/undeclared risk gate ──
// Nonce replay uses the existing PASSKI_X402_HUB replay store (dedicated "kya-rfc9421-replay" instance); no new bindings.
const _kyaVelocity = new Map<string, number[]>();
function _kyaTrackVelocity(fingerprint: string): { count: number; windowSeconds: number } {
  const now = Date.now();
  const windowMs = 60_000;
  if (_kyaVelocity.size > 5000) {
    for (const [k, v] of _kyaVelocity) if (!v.length || v[v.length - 1]! < now - windowMs) _kyaVelocity.delete(k);
  }
  const hits = (_kyaVelocity.get(fingerprint) ?? []).filter((t) => t > now - windowMs);
  hits.push(now);
  _kyaVelocity.set(fingerprint, hits.slice(-200));
  return { count: hits.length, windowSeconds: windowMs / 1000 };
}
let _webBotAuthHub: Env['PASSKI_X402_HUB'];
let _webBotAuthDirectories: import('./web-bot-auth.js').DirectoryResolver | null = null;
app.options('/api/kya/*', async () => (await import('./kya-gate.js')).kyaOptions());
app.post('/api/kya/verify', async (c) => {
  const m = await import('./kya-gate.js');
  const wba = await import('./web-bot-auth.js');
  _webBotAuthHub = c.env.PASSKI_X402_HUB;
  _webBotAuthDirectories ??= wba.createDirectoryResolver({
    loadLocalDirectory: () => wba.readPasskiWebBotAuthDirectory(_webBotAuthHub),
  });
  const hub = c.env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('kya-rfc9421-replay')) : null;
  return m.handleKyaVerifyPost(c.req.raw, {
    resolvePublicKey: async (keyid: string) => {
      const { parseKyaKeyId } = await import('../../packages/passki-agent/src/rfc9421.js');
      const kid = parseKyaKeyId(keyid);
      if (!kid) return null;
      const { record, pq } = await _pqLookupName(c.env, kid.label);
      if (!record) return { bound: false };
      return pq?.address ? { bound: true, pqAddress: pq.address } : { bound: false };
    },
    consumeNonce: stub ? (key: string, expiresAtMs: number) => stub.replayConsume(key, { expiresAtMs, network: 'kya-rfc9421' }) : null,
    resolveDirectory: _webBotAuthDirectories,
    humanLink: async (label: string) => (await import('./agent-human.js')).currentHumanLink(label, _agentHumanDeps(c.env)),
    velocity: _kyaTrackVelocity,
  });
});
app.get('/api/kya/jwks/:name', async (c) => {
  const m = await import('./kya-gate.js');
  return m.handleKyaJwksGet(c.req.param('name'), async (label: string) => {
    const { record, pq } = await _pqLookupName(c.env, label);
    return { claimed: !!record, pqAddress: pq?.address ?? null };
  });
});
// ── Agents approved by a human's passkey (passki-agent-human/v1) ──
function _agentHumanDeps(env: Env): import('./agent-human.js').AgentHumanDeps {
  const hub = env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('agent-humans')) : null;
  return {
    store: stub ? {
      addRequest: (r, nowIso) => stub.agentHumanAddRequest(r, nowIso),
      getRequest: (id, nowIso) => stub.agentHumanGetRequest(id, nowIso),
      getPasskey: (id) => stub.agentHumanGetPasskey(id),
      approve: (i) => stub.agentHumanApprove(i),
      getLink: (label) => stub.agentHumanGetLink(label),
      unlink: (label, approvedAt) => stub.agentHumanUnlink(label, approvedAt),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
  };
}
app.options('/api/agent-human/*', async () => (await import('./agent-card.js')).agentCardOptions());
app.post('/api/agent-human/request', async (c) => (await import('./agent-human.js')).handleHumanLinkRequest(c.req.raw, _agentHumanDeps(c.env)));
app.post('/api/agent-human/request/view', async (c) => (await import('./agent-human.js')).handleHumanLinkRequestView(c.req.raw, _agentHumanDeps(c.env)));
app.post('/api/agent-human/approve', async (c) => (await import('./agent-human.js')).handleHumanLinkApprove(c.req.raw, _agentHumanDeps(c.env)));
app.post('/api/agent-human/unlink', async (c) => (await import('./agent-human.js')).handleHumanUnlink(c.req.raw, _agentHumanDeps(c.env)));
app.get('/api/agent-human/agent/:name', async (c) => (await import('./agent-human.js')).handleHumanLinkGet(c.req.raw, c.req.param('name'), _agentHumanDeps(c.env)));
// ── Passkey-signed spend mandates (passki-spend-mandate/v1) ──
function _spendMandateDeps(env: Env): import('./spend-mandate.js').SpendMandateDeps {
  const hub = env.PASSKI_X402_HUB;
  const storeForOwner = hub ? (ownerLabel: string) => {
    const stub = hub.get(hub.idFromName('mandate:' + ownerLabel));
    return {
      getPasskey: (o: string) => stub.mandateGetPasskey(o),
      putPasskey: (o: string, id: string, key: string, now: string) => stub.mandatePutPasskey(o, id, key, now),
      nonceUsed: (n: string) => stub.mandateNonceUsed(n),
      consumeLoginNonce: (n: string) => stub.mandateConsumeLoginNonce(n),
      create: (rec: import('./spend-mandate.js').SpendMandateRecord, now: string) => stub.mandateCreate(rec, now),
      listByOwner: (o: string) => stub.mandateListByOwner(o),
      get: (id: string) => stub.mandateGet(id),
      activeForAgent: (a: string) => stub.mandateActiveForAgent(a),
      ticks: (id: string, since: number) => stub.mandateTicks(id, since),
      revoke: (id: string, o: string, now: string) => stub.mandateRevoke(id, o, now),
      recordSpend: (id: string, amount: string, nowMs: number) => stub.mandateRecordSpend(id, amount, nowMs),
      linkGrant: (id: string, grantId: string, now: string) => stub.mandateLinkGrant(id, grantId, now),
      grantLink: (id: string) => stub.mandateGrantLink(id),
      unlinkGrant: (id: string) => stub.mandateUnlinkGrant(id),
    };
  } : null;
  const indexStub = hub ? hub.get(hub.idFromName('mandate-index')) : null;
  return {
    storeForOwner,
    index: indexStub ? {
      bind: (a, o, id) => indexStub.mandateIndexBind(a, o, id),
      lookup: (a) => indexStub.mandateIndexLookup(a),
      unbind: (a, id) => indexStub.mandateIndexUnbind(a, id),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
    resolveName: (label: string) => _loginNameAddresses(env, label),
  };
}
app.options('/api/mandates', async () => (await import('./spend-mandate.js')).mandateOptions());
app.options('/api/mandates/*', async () => (await import('./spend-mandate.js')).mandateOptions());
app.post('/api/mandates/challenge', async (c) => (await import('./spend-mandate.js')).handleMandateChallenge(c.req.raw, _spendMandateDeps(c.env)));
app.post('/api/mandates', async (c) => (await import('./spend-mandate.js')).handleMandateCreate(c.req.raw, _spendMandateDeps(c.env)));
app.post('/api/mandates/check', async (c) => (await import('./spend-mandate.js')).handleMandateCheck(c.req.raw, _spendMandateDeps(c.env)));
app.get('/api/mandates/owner/:owner', async (c) => (await import('./spend-mandate.js')).handleMandateListOwner(c.req.raw, c.req.param('owner'), _spendMandateDeps(c.env)));
app.get('/api/mandates/agent/:agent', async (c) => (await import('./spend-mandate.js')).handleMandateGetAgent(c.req.raw, c.req.param('agent'), _spendMandateDeps(c.env)));
app.post('/api/mandates/:id/revoke', async (c) => (await import('./spend-mandate.js')).handleMandateRevoke(c.req.raw, c.req.param('id'), _spendMandateDeps(c.env)));
app.post('/api/mandates/:id/suipay-grant/challenge', async (c) => (await import('./suipay-grant-link.js')).handleGrantLinkChallenge(c.req.raw, c.req.param('id'), _spendMandateDeps(c.env)));
app.post('/api/mandates/:id/suipay-grant', async (c) => (await import('./suipay-grant-link.js')).handleGrantLink(c.req.raw, c.req.param('id'), _spendMandateDeps(c.env)));
app.get('/api/mandates/:id/suipay-grant', async (c) => (await import('./suipay-grant-link.js')).handleGrantLinkGet(c.req.raw, c.req.param('id'), _spendMandateDeps(c.env)));
app.get('/api/accounts/:agent', async (c) => (await import('./agent-accounts.js')).handleAgentAccountApi(c.req.param('agent'), { mandates: _spendMandateDeps(c.env), lookupPq: async (label: string) => { const { record, pq } = await _pqLookupName(c.env, label); return { claimed: !!record, pqAddress: pq?.address ?? null }; } }));
app.get('/accounts/:agent', async (c) => (await import('./agent-accounts.js')).handleAgentAccountPage(c.req.param('agent'), { mandates: _spendMandateDeps(c.env), lookupPq: async (label: string) => { const { record, pq } = await _pqLookupName(c.env, label); return { claimed: !!record, pqAddress: pq?.address ?? null }; } }));
app.get('/mandates', async (c) => {
  const { renderMandatesPageHtml } = await import('./spend-mandate-page.js');
  return c.html(renderMandatesPageHtml(), 200, { 'cache-control': 'no-store' });
});

app.get('/agent-human/:name', async (c) => {
  const { sanitizeAgentCardPaliasLabel } = await import('./agent-card.js');
  const label = sanitizeAgentCardPaliasLabel(c.req.param('name'));
  if (!label) return c.text('Agent not found', 404);
  const { renderAgentHumanPageHtml } = await import('./agent-human-page.js');
  return c.html(renderAgentHumanPageHtml(label), 200, { 'cache-control': 'no-store' });
});

// ── Passkey step-up + ephemeral $-capped agent cards (passki-agent-card/v1) ──
// Storage: existing PASSKI_X402_HUB Durable Object binding, dedicated "agent-cards" instance.
async function _agentCardDeps(env: Env): Promise<import('./agent-card.js').AgentCardDeps> {
  const hub = env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('agent-cards')) : null;
  return {
    store: stub ? {
      getCard: (id) => stub.agentCardGet(id),
      insertCard: (r) => stub.agentCardInsert(r),
      revokeCard: (id, nowIso) => stub.agentCardRevoke(id, nowIso),
      authorize: (i) => stub.agentCardAuthorize(i),
      getStepUp: (id, nowMs) => stub.agentCardStepUpGet(id, nowMs),
      decideStepUp: (i) => stub.agentCardStepUpDecide(i),
      isFrozen: (id) => stub.agentCardIsFrozen(id),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
  };
}
app.options('/api/agent-cards', async () => (await import('./agent-card.js')).agentCardOptions());
app.options('/api/agent-cards/*', async () => (await import('./agent-card.js')).agentCardOptions());
app.post('/api/agent-cards', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleAgentCardMint(c.req.raw, await _agentCardDeps(c.env));
});
app.get('/api/agent-cards/step-up/:stepUpId', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleStepUpGet(c.req.raw, c.req.param('stepUpId'), await _agentCardDeps(c.env));
});
app.post('/api/agent-cards/step-up/:stepUpId/approve', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleStepUpApprove(c.req.raw, c.req.param('stepUpId'), await _agentCardDeps(c.env));
});
app.get('/api/agent-cards/:cardId', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleAgentCardGet(c.req.raw, c.req.param('cardId'), await _agentCardDeps(c.env));
});
app.post('/api/agent-cards/:cardId/revoke', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleAgentCardRevoke(c.req.raw, c.req.param('cardId'), await _agentCardDeps(c.env));
});
app.post('/api/agent-cards/:cardId/authorize', async (c) => {
  const m = await import('./agent-card.js');
  return m.handleAgentCardAuthorize(c.req.raw, c.req.param('cardId'), await _agentCardDeps(c.env));
});

// ── Agent recourse: loss limits and payment disputes (passki-agent-recourse/v1) ──
// Storage: existing PASSKI_X402_HUB Durable Object binding, the same "agent-cards" instance (atomic circuit breakers).
async function _recourseDeps(env: Env): Promise<import('./agent-recourse.js').RecourseDeps> {
  const hub = env.PASSKI_X402_HUB;
  const stub = hub ? hub.get(hub.idFromName('agent-cards')) : null;
  const anchor = hub ? hub.get(hub.idFromName('receipt-batch-anchor')) : null;
  const replay = hub ? hub.get(hub.idFromName('recourse-replay')) : null;
  const { fetchSuiPayTxFacts } = await import('./suipay-verify.js');
  return {
    cards: stub ? { getCard: (id) => stub.agentCardGet(id) } : null,
    store: stub ? {
      getPolicy: (id, nowMs) => stub.recoursePolicyGet(id, nowMs),
      configurePolicy: (id, cfg, nowMs) => stub.recoursePolicyConfigure(id, cfg, nowMs),
      setFrozen: (id, frozen, reason, nowMs) => stub.recoursePolicySetFrozen(id, frozen, reason, nowMs),
      insertDispute: (d) => stub.recourseDisputeInsert(d),
      getDispute: (id) => stub.recourseDisputeGet(id),
      listDisputesByAgent: (label, limit) => stub.recourseDisputeListByAgent(label, limit),
      resolveDispute: (id, i) => stub.recourseDisputeResolve(id, i),
    } : null,
    lookupPq: async (label: string) => {
      const { record, pq } = await _pqLookupName(env, label);
      return { claimed: !!record, pqAddress: pq?.address ?? null };
    },
    getAnchoredBatch: async (id: string) => (anchor ? anchor.receiptAnchorGet(id) : null),
    ...(stub ? { findApprovedSpend: (id: string, payee: string, micro: number, paidAtMs: number) => stub.recourseFindApprovedSpend(id, payee, micro, paidAtMs) } : {}),
    ...(replay ? { consumeNonce: (key: string, expiresAtMs: number) => replay.replayConsume(key, { expiresAtMs, network: 'recourse' }) } : {}),
    fetchTxFacts: (digest: string) => fetchSuiPayTxFacts(digest),
  };
}
app.options('/api/recourse/*', async () => (await import('./agent-recourse.js')).recourseOptions());
app.post('/api/recourse/disputes', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleDisputeOpen(c.req.raw, await _recourseDeps(c.env));
});
app.get('/api/recourse/disputes/:id', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleDisputeGet(c.req.raw, c.req.param('id'), await _recourseDeps(c.env));
});
app.post('/api/recourse/disputes/:id/resolve', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleDisputeResolve(c.req.raw, c.req.param('id'), await _recourseDeps(c.env));
});
app.get('/api/recourse/agent/:name', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleDisputesByAgent(c.req.raw, c.req.param('name'), await _recourseDeps(c.env));
});
app.get('/api/recourse/limits/:cardId', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleRecourseLimitsGet(c.req.raw, c.req.param('cardId'), await _recourseDeps(c.env));
});
app.post('/api/recourse/limits/:cardId', async (c) => {
  const m = await import('./agent-recourse.js');
  return m.handleRecourseLimitsPost(c.req.raw, c.req.param('cardId'), await _recourseDeps(c.env));
});


app.post('/api/pq/verify', async (c) => {
  const { verifySuiPersonalMessageMlDsa65, MLDSA65_PUBLIC_KEY_SIZE, MLDSA65_SIGNATURE_SIZE, MLDSA65_SERIALIZED_SIGNATURE_SIZE } = await import('../sui-pq.js');
  const body = await c.req.json().catch(() => ({})) as {
    message?: string;
    signature?: string;
    expectedAddress?: string;
    name?: string;
  };
  if (!body.message || !body.signature) {
    return c.json({ ok: false, error: 'message and signature are required' }, 400, { 'access-control-allow-origin': '*' });
  }
  // Verify against a USERNAME: the signer must hold the key bound to that name.
  let boundName: string | null = null;
  if (body.name) {
    const { record, pq } = await _pqLookupName(c.env, String(body.name));
    if (!pq || !record) {
      return c.json({ ok: false, error: 'No post-quantum key is bound to this name' }, 404, { 'access-control-allow-origin': '*' });
    }
    body.expectedAddress = pq.address;
    boundName = record.fullName;
  }
  const t0 = performance.now();
  try {
    const verified = verifySuiPersonalMessageMlDsa65(
      new TextEncoder().encode(body.message),
      body.signature,
      body.expectedAddress,
    );
    const verifyMs = Math.round((performance.now() - t0) * 100) / 100;
    return c.json({
      ok: true,
      standard: 'NIST FIPS 204 ML-DSA-65 (Sui signature flag 0x07)',
      ...(boundName ? { name: boundName } : {}),
      scheme: verified.scheme,
      flag: '0x07',
      address: verified.address,
      publicKeyBytes: MLDSA65_PUBLIC_KEY_SIZE,
      signatureBytes: MLDSA65_SIGNATURE_SIZE,
      serializedSignatureBytes: MLDSA65_SERIALIZED_SIGNATURE_SIZE,
      verifyMs,
    }, 200, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  } catch (err) {
    return c.json({
      ok: false,
      error: err instanceof Error ? err.message : 'ML-DSA-65 verification failed',
    }, 400, { 'access-control-allow-origin': '*' });
  }
});

app.post('/api/pq/live-proof', async (c) => {
  const {
    deriveMlDsa65Keypair,
    signSuiPersonalMessageMlDsa65,
    verifySuiPersonalMessageMlDsa65,
    MLDSA65_PUBLIC_KEY_SIZE,
    MLDSA65_SIGNATURE_SIZE,
    MLDSA65_SERIALIZED_SIGNATURE_SIZE,
  } = await import('../sui-pq.js');
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const body = await c.req.json().catch(() => ({})) as {
    prfSeedHex?: string;
    message?: string;
    aliasAction?: 'link' | 'revoke' | null;
    targetAliasAddress?: string;
    targetAliasLabel?: string;
  };
  // Use client-supplied WebAuthn PRF output (hashed to 32B) or fresh CSPRNG seed — wiped immediately after signing
  let seed32: Uint8Array;
  let seedSource: 'webauthn-prf' | 'ephemeral-csprng';
  if (typeof body.prfSeedHex === 'string' && /^[0-9a-fA-F]{64}$/.test(body.prfSeedHex.trim())) {
    seed32 = sha256(new TextEncoder().encode(`passki:mldsa65:prf:${body.prfSeedHex.trim().toLowerCase()}`));
    seedSource = 'webauthn-prf';
  } else {
    seed32 = crypto.getRandomValues(new Uint8Array(32));
    seedSource = 'ephemeral-csprng';
  }
  const tKey = performance.now();
  const kp = deriveMlDsa65Keypair(seed32);
  const keygenMs = Math.round((performance.now() - tKey) * 100) / 100;
  try {
    const message = (body.message && String(body.message).slice(0, 240)) || `Passki PQ Proof · ${kp.address} · ${new Date().toISOString()}`;
    const msgBytes = new TextEncoder().encode(message);
    const tSign = performance.now();
    const signed = signSuiPersonalMessageMlDsa65(msgBytes, kp.secretKey, kp.publicKey);
    const signMs = Math.round((performance.now() - tSign) * 100) / 100;
    const tVer = performance.now();
    const verified = verifySuiPersonalMessageMlDsa65(msgBytes, signed.signature, kp.address);
    const verifyMs = Math.round((performance.now() - tVer) * 100) / 100;
    const pubKeyHash = Array.from(sha256(kp.publicKey), (b) => b.toString(16).padStart(2, '0')).join('');

    // Optional: execute a REAL PasskiAlias Durable Object link/revoke authenticated by this PQ signature
    let aliasResult: unknown = null;
    if (c.env.PASSKI_X402_HUB && (body.aliasAction === 'link' || body.aliasAction === 'revoke') && body.targetAliasAddress) {
      const targetAddr = String(body.targetAliasAddress).trim().toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(targetAddr)) {
        const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('alias-vaults'));
        if (body.aliasAction === 'link') {
          aliasResult = await stub.aliasLink({
            actorAddress: kp.address,
            newAliasAddress: targetAddr,
            provider: 'passkey-mldsa65',
            label: body.targetAliasLabel || 'Backup PQ Passkey',
            actorProvider: seedSource === 'webauthn-prf' ? 'webauthn-prf-mldsa65' : 'mldsa65-live',
            actorLabel: seedSource === 'webauthn-prf' ? 'Hardware WebAuthn Passkey (PQ)' : 'Live ML-DSA-65 Passkey',
          });
        } else {
          aliasResult = await stub.aliasRevoke({
            actorAddress: kp.address,
            targetAddress: targetAddr,
          });
        }
      }
    }

    return c.json({
      ok: true,
      standard: 'NIST FIPS 204 ML-DSA-65 (Sui signature flag 0x07)',
      scheme: verified.scheme,
      flag: '0x07',
      seedSource,
      address: kp.address,
      publicKeySha256: pubKeyHash,
      publicKeyBytes: MLDSA65_PUBLIC_KEY_SIZE,
      signatureBytes: MLDSA65_SIGNATURE_SIZE,
      serializedSignatureBytes: MLDSA65_SERIALIZED_SIGNATURE_SIZE,
      signaturePreview: `${signed.signature.slice(0, 44)}…${signed.signature.slice(-16)}`,
      signature: signed.signature,
      message,
      verified: true,
      timingsMs: { keygenMs, signMs, verifyMs },
      alias: aliasResult,
    }, 200, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  } finally {
    kp.wipe();
    seed32.fill(0);
  }
});

// ── Passki-as-a-Service B2B Partner Portal (`/partners`, `/api/partners/*`) ──
const PASSKI_MAINNET_RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5';
const ENS_MAINNET_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';

app.get('/partners', async (c) => {
  const { renderPartnersPortalHtml } = await import('./handle-profile.js');
  let partners: Array<{
    domain: string;
    brandName: string;
    ownerAddress: string;
    defaultChain: string;
    resolverBound: boolean;
    boundResolver: string | null;
    createdAt: number;
  }> = [];
  if (c.env.PASSKI_X402_HUB) {
    try {
      const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'));
      partners = await stub.partnerListDomains();
    } catch {}
  }
  return new Response(renderPartnersPortalHtml(partners), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=30, s-maxage=60',
    },
  });
});

app.get('/api/partners/list', async (c) => {
  if (!c.env.PASSKI_X402_HUB) return c.json({ ok: true, partners: [] }, 200, { 'access-control-allow-origin': '*' });
  const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const partners = await stub.partnerListDomains();
  return c.json({ ok: true, resolver: PASSKI_MAINNET_RESOLVER, partners }, 200, { 'access-control-allow-origin': '*' });
});

app.post('/api/partners/register', async (c) => {
  if (!c.env.PASSKI_X402_HUB) return c.json({ ok: false, error: 'Hub unavailable' }, 503);
  const body = await c.req.json().catch(() => ({})) as {
    domain?: string;
    brandName?: string;
    ownerAddress?: string;
    webhookUrl?: string | null;
    defaultChain?: string;
  };
  const domain = String(body.domain || '').trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.eth$/.test(domain)) {
    return c.json({ ok: false, error: 'Enter a valid root .eth domain (e.g. yourapp.eth)' }, 400);
  }
  const brandName = String(body.brandName || '').trim();
  const ownerAddress = String(body.ownerAddress || '').trim();
  if (brandName.length < 2 || !/^0x[0-9a-fA-F]{40,64}$/.test(ownerAddress)) {
    return c.json({ ok: false, error: 'Provide a brand name and valid 0x Sui or EVM owner address' }, 400);
  }
  const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'));
  const partner = await stub.partnerRegisterDomain({
    domain,
    brandName,
    ownerAddress,
    webhookUrl: body.webhookUrl ?? null,
    defaultChain: body.defaultChain === 'base' ? 'base' : 'sui',
  });
  return c.json({
    ok: true,
    partner,
    nextStep: {
      setResolverTo: PASSKI_MAINNET_RESOLVER,
      verifyUrl: `https://passki.xyz/api/partners/verify/${encodeURIComponent(domain)}`,
    },
  });
});

app.get('/api/partners/verify/:domain', async (c) => {
  const domain = String(c.req.param('domain') || '').trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.eth$/.test(domain)) {
    return c.json({ ok: false, error: 'Invalid .eth domain' }, 400);
  }
  const { namehash } = await import('viem');
  const rpcUrl = c.env.ALCHEMY_ETH_URL || 'https://ethereum-rpc.publicnode.com';
  const client = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
  let boundResolver: string | null = null;
  try {
    const res = await client.readContract({
      address: ENS_MAINNET_REGISTRY as Address,
      abi: [{ name: 'resolver', type: 'function', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'address' }] }] as const,
      functionName: 'resolver',
      args: [namehash(domain)],
    });
    boundResolver = typeof res === 'string' && res !== '0x0000000000000000000000000000000000000000' ? res.toLowerCase() : null;
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : 'L1 RPC check failed' }, 502);
  }
  const resolverBound = boundResolver === PASSKI_MAINNET_RESOLVER;
  if (c.env.PASSKI_X402_HUB) {
    try {
      const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'));
      await stub.partnerSetVerified({ domain, resolverBound, boundResolver });
    } catch {}
  }
  return c.json({
    ok: true,
    domain,
    resolverBound,
    boundResolver,
    expectedResolver: PASSKI_MAINNET_RESOLVER,
  }, 200, { 'access-control-allow-origin': '*' });
});

// ── Unclaimed Handle USDC Escrow ("Pay Any @handle" PayPal Loop) ──
const PASSKI_ESCROW_SUI_VAULT = '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57';

app.get('/api/escrow/handle/:handle', async (c) => {
  const { normalizeHandleLabel } = await import('./handle-profile.js');
  const label = normalizeHandleLabel(c.req.param('handle'));
  if (!label) return c.json({ ok: false, error: 'Invalid handle' }, 400, { 'access-control-allow-origin': '*' });
  if (!c.env.PASSKI_X402_HUB) return c.json({ ok: true, targetHandle: label, totalPendingUsd: 0, pendingCount: 0, escrows: [] });
  const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('handle-escrow'));
  const summary = await stub.escrowListForHandle(label);
  return c.json({
    ok: true,
    ...summary,
    escrowVaultSui: c.env.ULTRON_SUI_RECEIVER || PASSKI_ESCROW_SUI_VAULT,
    claimUrl: `https://passki.xyz/u/${encodeURIComponent(label)}`,
  }, 200, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
});

// Gift links took USDC into Passki's wallet, never checked that it arrived, and had no way to pay it out.
// Off until gifts are held by a contract. Records stay readable above so any funded gift can be traced.
const giftsPaused = (c: Context) => c.json({ ok: false, error: 'Gift links are paused. Nothing was charged.' }, 503, { 'access-control-allow-origin': '*' });
app.post('/api/escrow/create', giftsPaused);
app.post('/api/escrow/claim', giftsPaused);

// ── Passki Manifesto (`/manifesto`) & Web4 AI Agent Spec (`/llms.txt`) ──
app.get('/manifesto', async () => {
  const { renderManifestoHtml } = await import('./handle-profile.js');
  return new Response(renderManifestoHtml(), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300, s-maxage=900',
    },
  });
});

app.get('/llms.txt', async (c) => {
  const { renderLlmsTxt } = await import('./handle-profile.js');
  const { callableStoreFromEnv, listCallableNames } = await import('./callable-names.js');
  const store = await callableStoreFromEnv(c.env);
  const names = store ? await listCallableNames(store) : [];
  return new Response(renderLlmsTxt(names), {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=300, s-maxage=900',
      'access-control-allow-origin': '*',
    },
  });
});

app.get('/.well-known/llms.txt', async (c) => {
  const { renderLlmsTxt } = await import('./handle-profile.js');
  const { callableStoreFromEnv, listCallableNames } = await import('./callable-names.js');
  const store = await callableStoreFromEnv(c.env);
  const names = store ? await listCallableNames(store) : [];
  return new Response(renderLlmsTxt(names), {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=300, s-maxage=900',
      'access-control-allow-origin': '*',
    },
  });
});

app.get('/passki.proto', async () => {
  const { handlePasskiProto } = await import('./passki-proto.js');
  return handlePasskiProto();
});

// ── Web4 AI Agent Multichain Handle Resolution JSON (`/api/agent/resolve/:handle`) ──
app.get('/api/agent/resolve/:handle', async (c) => {
  const { resolveHandleProfile } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) {
    return c.json({ ok: false, error: 'Invalid handle' }, 400, { 'access-control-allow-origin': '*' });
  }
  // intent=pay: the payer gets a fresh private receive address when the owner has a pool.
  let paySui: string | null = null;
  if (c.req.query('intent') === 'pay') {
    const limited = await rpcRateCheck(c, 'receive-pool');
    if (limited) return limited;
    paySui = (await privatePay(c, data)).address;
  }
  return c.json({
    ok: true,
    handle: data.label,
    ensName: data.ensName,
    suinsName: data.suinsName,
    registered: data.registered,
    xHandle: data.xHandle,
    paidInbox: data.paidInbox,
    chains: {
      sui: paySui ?? data.suiAddress,
      eth: data.ethAddress,
      base: data.ethAddress,
      optimism: data.ethAddress,
      arbitrum: data.ethAddress,
      sol: data.solAddress,
      btc: data.btcAddress,
      tron: data.tronAddress,
    },
    roster: data.roster,
    urls: {
      profile: data.url,
      payLinkTemplate: `${data.url}/{amountUsd}`,
      tvScreen: `https://passki.xyz/tv/${encodeURIComponent(data.label)}`,
      obsOverlay: `https://passki.xyz/tv/${encodeURIComponent(data.label)}?obs=1`,
      cardSvg: `${data.url}/card.svg`,
      badgeSvg: `${data.url}/badge.svg`,
    },
    resolver: {
      standard: 'ERC-3668 / ENSIP-10 / ENSIP-11 / ENSIP-19',
      network: 'ethereum-mainnet',
      contract: '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5',
      gateway: 'https://passki.xyz/ens-resolver/{sender}/{data}.json',
    },
  }, 200, {
    'access-control-allow-origin': '*',
    'cache-control': c.req.query('intent') === 'pay' ? 'no-store' : 'public, max-age=60, s-maxage=180',
  });
});

// ── Express Apple Pay / Google Pay -> Sui USDC Onramp (`POST /api/onramp/guest-order`) ──
// Sui is the default settlement rail (native gas-sponsored $0 transfers + instant day-1
// availability for every Passki handle); callers may pass `network: "base"` to override.
app.post('/api/onramp/guest-order', async (c) => {
  const { resolveHandleProfile, parsePaymentAmountUsd } = await import('./handle-profile.js');
  const body = await c.req.json().catch(() => ({})) as {
    handle?: string;
    paymentMethod?: string;
    amountUsd?: string | number;
    network?: string;
    email?: string;
    phoneNumber?: string;
    tvSessionId?: string | null;
  };
  const data = await resolveHandleProfile(String(body.handle || ''), c.env);
  if (!data || (!data.suiAddress && !data.ethAddress)) {
    return c.json({ ok: false, error: 'Handle has no Sui or EVM address registered yet' }, 404);
  }
  const methodRaw = String(body.paymentMethod || 'apple_pay').toLowerCase();

  // Zero-KYC Peer (ZKP2P) zkTLS Cash App / Venmo / Zelle / Wise -> Base USDC rail
  if (methodRaw === 'peer_zktls') {
    if (!data.ethAddress) {
      return c.json({ ok: false, error: 'Handle needs an EVM/Base address for Peer zkTLS USDC settlement' }, 404);
    }
    const parsedPeerAmt = parsePaymentAmountUsd(String(body.amountUsd ?? '25')) ?? { slug: '25', display: '$25', numeric: 25 };
    const peerFallback = `https://peer.xyz/?recipientAddress=${encodeURIComponent(data.ethAddress)}&inputAmount=${encodeURIComponent(parsedPeerAmt.slug)}&toToken=8453:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`;
    if (c.env.PEER_API_KEY) {
      try {
        const peerRes = await fetch('https://api.pay.peer.xyz/api/v1/orders', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${c.env.PEER_API_KEY}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            requestedUsdcAmount: parsedPeerAmt.numeric.toFixed(2),
            destinationChainId: 8453,
            destinationToken: 'USDC',
            destinationAddress: data.ethAddress,
          }),
        });
        const peerJson = await peerRes.json().catch(() => null) as Record<string, unknown> | null;
        if (peerRes.ok && peerJson) {
          const checkoutUrl = String(peerJson.checkoutUrl || peerJson.url || peerFallback);
          return c.json({
            ok: true,
            mode: 'peer_api',
            handle: data.ensName,
            destinationAddress: data.ethAddress,
            destinationNetwork: 'base',
            asset: 'USDC',
            zeroKycZkTls: true,
            amountUsd: parsedPeerAmt.slug,
            paymentMethod: 'PEER_ZKTLS',
            checkoutUrl,
            fallbackUrl: peerFallback,
            order: peerJson,
          });
        }
      } catch {}
    }
    return c.json({
      ok: true,
      mode: 'redirect',
      handle: data.ensName,
      destinationAddress: data.ethAddress,
      destinationNetwork: 'base',
      asset: 'USDC',
      zeroKycZkTls: true,
      amountUsd: parsedPeerAmt.slug,
      paymentMethod: 'PEER_ZKTLS',
      checkoutUrl: peerFallback,
      fallbackUrl: peerFallback,
    });
  }

  const reqNet = String(body.network || 'sui').toLowerCase();
  const useBase = (reqNet === 'base' && Boolean(data.ethAddress)) || !data.suiAddress;
  const destinationNetwork = useBase ? 'base' : 'sui';
  const destinationAddress = (useBase ? data.ethAddress : data.suiAddress)!;
  const parsedAmt = parsePaymentAmountUsd(String(body.amountUsd ?? '25')) ?? { slug: '25', display: '$25', numeric: 25 };
  const cdpMethod = methodRaw === 'google_pay' ? 'GUEST_CHECKOUT_GOOGLE_PAY' : 'GUEST_CHECKOUT_APPLE_PAY';
  const partnerOrderRef = `passki-${data.label}-${Date.now()}`;

  // Build prefilled Coinbase Pay Sui USDC (or Base override) redirect URL (works immediately with zero secrets)
  const fallbackParams = new URLSearchParams({
    addresses: JSON.stringify({ [destinationAddress]: [destinationNetwork] }),
    assets: JSON.stringify(['USDC']),
    defaultAsset: 'USDC',
    defaultNetwork: destinationNetwork,
    presetFiatAmount: parsedAmt.slug,
    fiatCurrency: 'USD',
    defaultPaymentMethod: methodRaw === 'google_pay' ? 'CARD' : 'APPLE_PAY',
  });
  if (c.env.CDP_PROJECT_ID) {
    fallbackParams.set('appId', c.env.CDP_PROJECT_ID);
  }
  const fallbackUrl = `https://pay.coinbase.com/buy/select-asset?${fallbackParams.toString()}`;

  // When CDP v2 Access Token + user email/phone are available, initiate native Headless Guest Checkout
  if (c.env.CDP_ACCESS_TOKEN && body.email && body.phoneNumber) {
    try {
      const cdpRes = await fetch('https://api.cdp.coinbase.com/platform/v2/onramp/orders', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${c.env.CDP_ACCESS_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          destinationAddress,
          destinationNetwork,
          partnerUserRef: `passki:${data.label}`,
          partnerOrderRef,
          paymentCurrency: 'USD',
          paymentMethod: cdpMethod,
          purchaseCurrency: 'USDC',
          paymentAmount: parsedAmt.numeric.toFixed(2),
          email: body.email,
          phoneNumber: body.phoneNumber,
          agreementAcceptedAt: new Date().toISOString(),
          isQuote: false,
        }),
      });
      const cdpJson = await cdpRes.json().catch(() => null) as Record<string, unknown> | null;
      if (cdpRes.ok && cdpJson) {
        const paymentLink = (cdpJson.paymentLink as { url?: string } | undefined)?.url || null;
        return c.json({
          ok: true,
          mode: 'headless',
          handle: data.ensName,
          destinationAddress,
          destinationNetwork,
          asset: 'USDC',
          gasSponsoredTransfers: destinationNetwork === 'sui',
          amountUsd: parsedAmt.slug,
          paymentMethod: cdpMethod,
          paymentLinkUrl: paymentLink,
          fallbackUrl,
          order: cdpJson,
        });
      }
    } catch {}
  }

  return c.json({
    ok: true,
    mode: 'redirect',
    handle: data.ensName,
    destinationAddress,
    destinationNetwork,
    asset: 'USDC',
    gasSponsoredTransfers: destinationNetwork === 'sui',
    amountUsd: parsedAmt.slug,
    paymentMethod: cdpMethod,
    checkoutUrl: fallbackUrl,
    fallbackUrl,
  });
});

// ── Live Screen / TV / OBS Payment Handoff (`/tv/:handle`, `/api/tv/:sessionId/*`) ──
app.get('/api/tv/:sessionId/status', async (c) => {
  const { sanitizeTvSessionId } = await import('./handle-profile.js');
  const sid = sanitizeTvSessionId(c.req.param('sessionId'));
  if (!sid) return c.json({ ok: false, error: 'Invalid sessionId' }, 400);
  if (!c.env.PASSKI_X402_HUB) return c.json({ ok: true, session: null }, 200, { 'cache-control': 'no-store' });
  const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('tv-sessions'));
  const session = await stub.tvGetSession(sid);
  return c.json({ ok: true, session }, 200, { 'cache-control': 'no-store' });
});

app.post('/api/tv/:sessionId/event', async (c) => {
  const { sanitizeTvSessionId, normalizeHandleLabel } = await import('./handle-profile.js');
  const sid = sanitizeTvSessionId(c.req.param('sessionId'));
  if (!sid) return c.json({ ok: false, error: 'Invalid sessionId' }, 400);
  if (!c.env.PASSKI_X402_HUB) return c.json({ ok: false, error: 'Hub unavailable' }, 503);
  const body = await c.req.json().catch(() => ({})) as {
    handle?: string;
    amountUsd?: string | null;
    status?: string;
    method?: string | null;
    txHash?: string | null;
    payerNote?: string | null;
  };
  const allowed = new Set(['waiting', 'scanning', 'checkout', 'paid']);
  const status = allowed.has(String(body.status || '')) ? (body.status as 'waiting' | 'scanning' | 'checkout' | 'paid') : 'scanning';
  const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('tv-sessions'));
  const session = await stub.tvUpdateSession({
    sessionId: sid,
    handle: normalizeHandleLabel(String(body.handle || '')) || undefined,
    amountUsd: body.amountUsd ?? undefined,
    status,
    method: body.method ?? undefined,
    txHash: body.txHash ?? undefined,
    payerNote: body.payerNote ?? undefined,
  });
  return c.json({ ok: true, session }, 200, { 'cache-control': 'no-store' });
});

app.get('/tv/:handle/:amount', async (c) => {
  const { resolveHandleProfile, renderTvPayScreenHtml, parsePaymentAmountUsd } = await import('./handle-profile.js');
  const payment = parsePaymentAmountUsd(c.req.param('amount'));
  if (!payment) return c.redirect(`/tv/${encodeURIComponent(c.req.param('handle'))}`, 302);
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.redirect('/', 302);
  const sessionId = `tv-${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  if (c.env.PASSKI_X402_HUB) {
    const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('tv-sessions'));
    await stub.tvCreateSession({ sessionId, handle: data.label, amountUsd: payment.slug }).catch(() => {});
  }
  const html = await renderTvPayScreenHtml((await privatePay(c, data)).data, {
    payment,
    sessionId,
    obs: c.req.query('obs') === '1',
  });
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
});

app.get('/tv/:handle', async (c) => {
  const { resolveHandleProfile, renderTvPayScreenHtml } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.redirect('/', 302);
  const sessionId = `tv-${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
  if (c.env.PASSKI_X402_HUB) {
    const stub = c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('tv-sessions'));
    await stub.tvCreateSession({ sessionId, handle: data.label, amountUsd: null }).catch(() => {});
  }
  const html = await renderTvPayScreenHtml((await privatePay(c, data)).data, {
    payment: null,
    sessionId,
    obs: c.req.query('obs') === '1',
  });
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
});

// ── Public Handle Flex Profiles (`/u/:handle`, `/u/:handle/:amount`, `/@:handle`, `<handle>.passki.xyz`) ──
// Dynamic shields-style GitHub README SVG badges (`/u/:handle/badge.svg`, `/u/:handle/:amount/badge.svg`)
app.get('/u/:handle/:amount/badge.svg', async (c) => {
  const { resolveHandleProfile, renderHandleBadgeSvg, parsePaymentAmountUsd } = await import('./handle-profile.js');
  const payment = parsePaymentAmountUsd(c.req.param('amount'));
  if (!payment) return c.text('Invalid amount', 400);
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.text('Invalid handle', 400);
  return new Response(renderHandleBadgeSvg(data, payment), {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=120, s-maxage=600',
    },
  });
});

app.get('/u/:handle/badge.svg', async (c) => {
  const { resolveHandleProfile, renderHandleBadgeSvg } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.text('Invalid handle', 400);
  return new Response(renderHandleBadgeSvg(data), {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=120, s-maxage=600',
    },
  });
});

// Dynamic 1200×630 SVG Payment Request Card (`/u/:handle/:amount/card.svg`)
app.get('/u/:handle/:amount/card.svg', async (c) => {
  const { resolveHandleProfile, renderHandleFlexCardSvg, parsePaymentAmountUsd } = await import('./handle-profile.js');
  const payment = parsePaymentAmountUsd(c.req.param('amount'));
  if (!payment) return c.text('Invalid amount', 400);
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.text('Invalid handle', 400);
  return new Response(renderHandleFlexCardSvg(data, payment), {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=60, s-maxage=300',
    },
  });
});

// Dynamic 1200×630 SVG Flex Card for X/Twitter/OpenGraph embeds
app.get('/u/:handle/card.svg', async (c) => {
  const { resolveHandleProfile, renderHandleFlexCardSvg } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.text('Invalid handle', 400);
  const svg = renderHandleFlexCardSvg(data);
  return new Response(svg, {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=60, s-maxage=300',
    },
  });
});

async function nameHubOpts(env: Env, label: string) {
  const { callableStoreFromEnv, listCallableNames } = await import('./callable-names.js');
  const store = await callableStoreFromEnv(env);
  const callable = store ? (await listCallableNames(store)).find((n) => n.label === label) ?? null : null;
  let postageUsdc: string | null = null;
  try {
    const stub = env.PASSKI_X402_HUB ? getEmailHubStub(env, label) : null;
    postageUsdc = stub ? (await stub.getInboxSettings(label)).postageUsdc : null;
  } catch { postageUsdc = null; }
  return { callable, postageUsdc };
}

// Instant Payment Request Page (`/u/:handle/:amount`, e.g. `/u/brando/25`)
app.get('/u/:handle/:amount', async (c) => {
  const { resolveHandleProfile, renderHandleProfileHtml, parsePaymentAmountUsd } = await import('./handle-profile.js');
  const payment = parsePaymentAmountUsd(c.req.param('amount'));
  if (!payment) return c.redirect(`/u/${encodeURIComponent(c.req.param('handle'))}`, 302);
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.redirect('/', 302);
  const priv = await privatePay(c, data);
  const tvSessionId = c.req.query('tv') || null;
  return new Response(renderHandleProfileHtml(priv.data, payment, { tvSessionId }), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': tvSessionId || priv.private ? 'no-store' : 'public, max-age=60, s-maxage=180',
    },
  });
});

app.get('/u/:handle', async (c) => {
  const { resolveHandleProfile, renderHandleProfileHtml } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(c.req.param('handle'), c.env);
  if (!data) return c.redirect('/', 302);
  const priv = await privatePay(c, data);
  const tvSessionId = c.req.query('tv') || null;
  const hub = await nameHubOpts(c.env, data.label);
  return new Response(renderHandleProfileHtml(priv.data, null, { tvSessionId, ...hub }), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': tvSessionId || priv.private ? 'no-store' : 'public, max-age=60, s-maxage=180',
    },
  });
});

// ── Live Ethereum Mainnet ENS + Post-Quantum + Stealth Security Grader (`/check`, `/api/ens/audit/:name`) ──
app.get('/api/ens/audit/:name', async (c) => {
  const { auditEnsNameLive } = await import('./ens-audit-page.js');
  const report = await auditEnsNameLive(c.req.param('name'), c.env);
  if (!report) {
    return c.json({ ok: false, error: 'Invalid .eth name (example: vitalik.eth or brando.passki.eth)' }, 400, {
      'access-control-allow-origin': '*',
    });
  }
  return c.json(report, 200, {
    'access-control-allow-origin': '*',
    'cache-control': 'public, max-age=60, s-maxage=180',
  });
});

app.get('/check/:name/card.svg', async (c) => {
  const { auditEnsNameLive, renderEnsAuditCardSvg } = await import('./ens-audit-page.js');
  const report = await auditEnsNameLive(c.req.param('name'), c.env);
  if (!report) return c.text('Invalid .eth name', 400);
  return new Response(renderEnsAuditCardSvg(report), {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=120, s-maxage=300',
    },
  });
});

app.get('/check/:name', async (c) => {
  const { auditEnsNameLive, renderEnsAuditHtml, normalizeAuditName } = await import('./ens-audit-page.js');
  const raw = c.req.param('name');
  const normalized = normalizeAuditName(raw);
  if (!normalized) {
    return new Response(renderEnsAuditHtml(null, raw), {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }
  if (normalized !== raw.toLowerCase()) {
    return c.redirect(`/check/${encodeURIComponent(normalized)}`, 302);
  }
  const report = await auditEnsNameLive(normalized, c.env);
  return new Response(renderEnsAuditHtml(report, normalized), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=60, s-maxage=180',
    },
  });
});

app.get('/check', async (c) => {
  const { normalizeAuditName, renderEnsAuditHtml } = await import('./ens-audit-page.js');
  const q = c.req.query('name') || c.req.query('q') || '';
  if (q) {
    const normalized = normalizeAuditName(q);
    if (normalized) return c.redirect(`/check/${encodeURIComponent(normalized)}`, 302);
  }
  return new Response(renderEnsAuditHtml(null, q), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  });
});

app.get('/:atHandle{@[^/]+}/:amount', (c) => {
  const clean = (c.req.param('atHandle') || '').replace(/^@+/, '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  const amount = (c.req.param('amount') || '').trim();
  if (!clean) return c.redirect('/', 302);
  if (!amount) return c.redirect(`/u/${encodeURIComponent(clean)}`, 302);
  return c.redirect(`/u/${encodeURIComponent(clean)}/${encodeURIComponent(amount)}`, 302);
});

app.get('/:atHandle{@[^/]+}', (c) => {
  const clean = (c.req.param('atHandle') || '').replace(/^@+/, '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!clean) return c.redirect('/', 302);
  return c.redirect(`/u/${encodeURIComponent(clean)}`, 302);
});

app.get('/', async (c) => {
  const url = new URL(c.req.url);
  const label = extractPasskiProfileLabel(url.hostname);
  if (!label) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  const { resolveHandleProfile, renderHandleProfileHtml } = await import('./handle-profile.js');
  const data = await resolveHandleProfile(label, c.env);
  if (!data) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  const priv = await privatePay(c, data);
  const hub = await nameHubOpts(c.env, data.label);
  return new Response(renderHandleProfileHtml(priv.data, null, hub), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': priv.private ? 'no-store' : 'public, max-age=60, s-maxage=180',
    },
  });
});

// /squids rendered a Walrus blob that has since expired; its subject (keyless agents) lives on /demo.
app.get('/squids', (c) => c.redirect('/demo', 301));

// ── JSON-RPC proxy (same-origin, avoids CORS for browser-side IKA SDK) ──
// Forwards to multiple Sui fullnodes with fallback.
const SUI_RPC_URLS = [
  'https://sui-rpc.publicnode.com',
  'https://fullnode.mainnet.sui.io:443',
];
// Shared rate limit gate for the generic RPC proxies. Reuses
// ENS_RATE_LIMITER (60 req/min) with a `rpc:` key prefix so an abusive
// client can't spend our whole budget by alternating between endpoints.
// RPC proxies get their own, roomier limiter: the browser routes all Sui
// JSON-RPC through /api/rpc, and building one transaction can take a burst
// of calls. ENS_RATE_LIMITER is the fallback if RPC_RATE_LIMITER isn't bound.
/** Private receiving: show this payer a fresh pool address instead of the public main one. */
async function privatePay<T extends import('./handle-profile.js').HandleProfileData>(c: Context, data: T): Promise<{ data: T; private: boolean; address: string | null }> {
  const { privatizePaySurface, payerSessionKey, isPreviewBot } = await import('./private-pay.js');
  if (isPreviewBot(c.req.header('user-agent'))) return { data, private: false, address: null };
  const { suiQrSvg } = await import('./handle-profile.js');
  const session = await payerSessionKey(c.req.header('cf-connecting-ip') || '', data.ensName || data.label);
  return privatizePaySurface(data, c.env as never, session, suiQrSvg);
}

async function rpcRateCheck(c: Context, scope: string): Promise<Response | null> {
  const rl = ((c.env as any).RPC_RATE_LIMITER ?? (c.env as any).ENS_RATE_LIMITER) as
    | { limit: (opts: { key: string }) => Promise<{ success: boolean }> }
    | undefined;
  if (!rl) return null;
  const ip = c.req.header('cf-connecting-ip')
    ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    ?? 'unknown';
  const { success } = await rl.limit({ key: `${scope}:${ip}` });
  if (!success) return c.json({ error: 'rate limit exceeded' }, 429);
  return null;
}

// Anonymous sign-in method counter (method name only) — src/server/signin-stat.ts
app.post('/api/signin-stat', async (c) => {
  const blocked = await rpcRateCheck(c, 'signin-stat');
  if (blocked) return blocked;
  const { status } = handleSigninStat(await c.req.text(), (c.env as any).USAGE_STATS);
  return c.body(null, status);
});

app.post('/api/rpc', async (c) => {
  const blocked = await rpcRateCheck(c, 'rpc');
  if (blocked) return blocked;
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  // Public Sui JSON-RPC is gone — translate to gRPC-Web + GraphQL.
  return c.json(await handleSuiJsonRpcBody(body));
});

// ── SuiNS ownership gate ────────────────────────────────────────────

const SUINS_REGISTRATION_TYPE = '0xd22b24490e0bae52676651b4f56660a5ff8022a2576e0089f79b3c88d44e08f0::suins_registration::SuinsRegistration';
const SUINS_GQL_URL = 'https://graphql.mainnet.sui.io/graphql';

/** Check if an address owns at least one SuiNS registration NFT. */
async function hasSuinsNft(address: string): Promise<boolean> {
  try {
    const res = await fetch(SUINS_GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($owner:SuiAddress!,$type:String!){
          address(address:$owner){
            objects(filter:{type:$type},first:1){
              nodes{ address }
            }
          }
        }`,
        variables: { owner: address, type: SUINS_REGISTRATION_TYPE },
      }),
    });
    const json = await res.json() as {
      data?: { address?: { objects?: { nodes?: unknown[] } } };
    };
    return (json?.data?.address?.objects?.nodes?.length ?? 0) > 0;
  } catch {
    return false;
  }
}

// ── Gas sponsorship via ultron ─────────────────────────────────

/**
 * POST /api/sponsor-gas
 * Body: { txBytes: string, senderAddress?: string } (base64-encoded transaction bytes)
 * Returns: { sponsorSig: string, sponsorAddress: string }
 *
 * Signs the transaction as gas sponsor using the ultron keypair.
 * The client must have built the tx with setGasOwner(sponsorAddress)
 * and setGasPayment pointing to ultron's SUI coins.
 *
 * When senderAddress is provided, requires the sender to own a SuiNS
 * registration NFT (403 if not).
 */
// Proxy JSON-RPC to PublicNode (avoids CORS from browser)
app.post('/api/sui-rpc', async (c) => {
  const blocked = await rpcRateCheck(c, 'sui-rpc');
  if (blocked) return blocked;
  const body = await c.req.text();
  const res = await fetch('https://sui-rpc.publicnode.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
});

app.post('/api/sponsor-gas', async (c) => {
  if (!hasUltronKey(c.env)) return c.json({ error: 'Gas sponsorship not configured' }, 503);

  const sponsorLimiter = (c.env as any).SPONSOR_RATE_LIMITER as
    | { limit: (opts: { key: string }) => Promise<{ success: boolean }> }
    | undefined;
  const overBudget = async (key: string) => !!sponsorLimiter && !(await sponsorLimiter.limit({ key })).success;
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  if (await overBudget(`ip:${ip}`)) return c.json({ error: 'Too many sponsorship requests — try again in a minute' }, 429);

  try {
    const { txBytes, senderAddress } = await c.req.json<{ txBytes: string; senderAddress?: string }>();
    if (!txBytes) return c.json({ error: 'Missing txBytes' }, 400);

    const keypair = ultronKeypair(c.env);
    const bytes = Uint8Array.from(atob(txBytes), ch => ch.charCodeAt(0));

    // Decode and police the tx before signing — see sponsor-policy.ts.
    // Any tx that calls the SuiPay package takes the strict, pinned SuiPay
    // settlement path (no SuiNS gate: agents are PQ paliases). It never falls
    // through to the general policy.
    let decision: { ok: true; sender: string; gated: boolean; budgetMist: bigint } | { ok: false; reason: string };
    if (targetsSuiPayPackage(bytes)) {
      const sp = evaluateSuiPaySponsoredSettlement(bytes, keypair.toSuiAddress(), senderAddress);
      decision = sp.ok ? { ok: true, sender: sp.sender, gated: false, budgetMist: sp.budgetMist } : sp;
    } else {
      decision = evaluateSponsorTx(bytes, keypair.toSuiAddress(), senderAddress);
    }
    if (!decision.ok) {
      console.warn('[sponsor-gas] refused:', decision.reason);
      return c.json({ error: `Sponsorship refused: ${decision.reason}` }, 403);
    }

    // Never co-sign a tx that spends any other sponsor-owned object (IKA, SUI, caps…).
    const ownership = await enforceSponsorInputOwnership(
      bytes,
      [keypair.toSuiAddress(), '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7', '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3'],
      rpcOwnerLookup(SUI_RPC_URLS[1]),
    );
    if (!ownership.ok) {
      console.warn('[sponsor-gas] refused:', ownership.reason);
      return c.json({ error: `Sponsorship refused: ${ownership.reason}` }, ownership.status);
    }

    // Per-sender budget, keyed on the sender decoded from the tx bytes (not
    // the client's claim), so rotating IPs doesn't buy more sponsored gas.
    if (await overBudget(`sender:${decision.sender}`)) {
      return c.json({ error: 'Too many sponsorship requests for this address — try again in a minute' }, 429);
    }

    // SuiNS gate: the (verified) tx sender must own a SuiNS registration NFT.
    if (decision.gated) {
      const hasNft = await hasSuinsNft(decision.sender);
      if (!hasNft) return c.json({ error: 'SuiNS name required for gas sponsorship' }, 403);
    }

    // Strict daily budget (per address + global), reserved before signing.
    const quota = await reserveSponsorBudget(c.env as any, decision.sender, decision.budgetMist);
    if (!quota.ok) return c.json({ error: quota.reason }, 429);

    const { signature } = await keypair.signTransaction(bytes);

    return c.json({ sponsorSig: signature, sponsorAddress: keypair.toSuiAddress() });
  } catch (err) {
    console.error('[sponsor-gas] error:', err);
    return c.json({ error: 'Sponsorship failed' }, 500);
  }
});

/**
 * GET /api/sponsor-info
 * Returns ultron's address and gas coins so clients can build sponsored txs.
 */
app.get('/api/sponsor-info', async (c) => {
  if (!hasUltronKey(c.env)) return c.json({ error: 'Gas sponsorship not configured' }, 503);

  try {
    const keypair = ultronKeypair(c.env);
    const sponsorAddress = keypair.toSuiAddress();

    // Fetch gas coins via GraphQL. The `coins` field on Address
    // doesn't exist in current mainnet GraphQL schema — use
    // `objects` filtered by Coin<SUI> type instead. Previous
    // version silently returned an empty list, breaking every
    // sponsored thunder send.
    const GQL_URL = 'https://graphql.mainnet.sui.io/graphql';
    const res = await fetch(GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($a:SuiAddress!){
          address(address:$a){
            objects(filter:{type:"0x2::coin::Coin<0x2::sui::SUI>"}, first:5){
              nodes{ address version digest contents { json } }
            }
          }
        }`,
        variables: { a: sponsorAddress },
      }),
    });
    const json = await res.json() as {
      data?: { address?: { objects?: { nodes?: Array<{ address: string; version: number | string; digest: string; contents?: { json?: { balance?: string } } }> } } };
    };
    const nodes = json?.data?.address?.objects?.nodes ?? [];
    // Sort by balance desc so the largest coin is first — matches
    // what tx.setGasPayment wants as primary.
    const sortedNodes = nodes
      .map(n => ({ n, bal: BigInt(n.contents?.json?.balance ?? '0') }))
      .sort((a, b) => (a.bal > b.bal ? -1 : 1))
      .map(({ n }) => n);
    const gasCoins = sortedNodes.map((n) => ({
      objectId: n.address,
      version: String(n.version),
      digest: n.digest,
    }));

    return c.json({ sponsorAddress, gasCoins });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

import { Transaction } from '@mysten/sui/transactions';
import { SuiGraphQLClient } from '@mysten/sui/graphql';


// ── SUI gas drip (ultron → user) for WaaP thunder claims ──────────────
// WaaP's signTransaction is broken (iframe re-serializes bytes), so the
// dual-sig sponsor flow can't work there. Workaround: drip just enough
// SUI to the user so they can pay gas themselves via signAndExecute.
// Gate: only drip if the user has < DRIP_MIN_MIST SUI, and only once
// per MIN_INTERVAL_MS per address. Fixed amount per drip.
const GAS_DRIP_MIST     = 100_000_000n; // 0.1 SUI — covers ~20 standard txs
const GAS_DRIP_MIN_MIST = 60_000_000n;  // drip only if below 0.06 SUI
// 60 s is enough to prevent drip spam but short enough that
// legitimate retries (sweep attempts, failed gas estimates) don't
// get stuck behind a cooldown wall. Was 60 min which left users
// unable to re-drip when a previous drip coin got spent elsewhere.
const GAS_DRIP_COOLDOWN_MS = 60 * 1000;
const _gasDripLog = new Map<string, number>(); // addr → last drip ts

// ── Giveaway budgets ────────────────────────────────────────────────
// fund-gas, ika/fund and the DKG routes spend ultron's SUI/IKA for free.
// Fresh addresses cost nothing (and SuiNS subnames almost nothing), so
// per-address checks alone can't bound spend: every giveaway also counts
// against a per-IP and a global daily cap in the SponsorQuota DO, and a
// per-IP rate limit. Fails closed.
type Giveaway = 'fund-gas' | 'ika-fund' | 'ika-dkg';
const GIVEAWAY_CAPS: Record<Giveaway, { unit: bigint; perAddress: bigint; perIp: bigint; global: bigint }> = {
  'fund-gas': { unit: GAS_DRIP_MIST, perAddress: 2n * GAS_DRIP_MIST, perIp: 3n * GAS_DRIP_MIST, global: 30n * GAS_DRIP_MIST },
  'ika-fund': { unit: 5_000_000_000n, perAddress: 5_000_000_000n, perIp: 10_000_000_000n, global: 100_000_000_000n },
  'ika-dkg':  { unit: 1n, perAddress: 2n, perIp: 3n, global: 20n },
};

async function giveawayGuard(c: Context, kind: Giveaway, address: string): Promise<Response | null> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  const limiter = (c.env as any).SPONSOR_RATE_LIMITER as { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined;
  if (limiter && !(await limiter.limit({ key: `${kind}:${ip}` })).success) {
    return c.json({ error: 'Too many requests' }, 429);
  }
  const cap = GIVEAWAY_CAPS[kind];
  const r = await reserveDailyBudgets(c.env as any, [
    { key: `${kind}:addr:${address.toLowerCase()}`, cap: cap.perAddress },
    { key: `${kind}:ip:${ip}`, cap: cap.perIp },
    { key: `${kind}:global`, cap: cap.global },
  ], cap.unit);
  if (!r.ok) return c.json({ error: r.key === 'unavailable' ? 'Temporarily unavailable' : 'Daily limit reached — try again tomorrow' }, r.key === 'unavailable' ? 503 : 429);
  return null;
}

app.post('/api/fund-gas', async (c) => {
  if (!hasUltronKey(c.env)) return c.json({ error: 'Not configured' }, 503);
  try {
    const { address } = await c.req.json<{ address: string }>();
    if (!address || !/^0x[0-9a-fA-F]{64}$/.test(address)) {
      return c.json({ error: 'Invalid address' }, 400);
    }
    const addrLower = address.toLowerCase();

    // Cooldown check
    const last = _gasDripLog.get(addrLower) ?? 0;
    if (Date.now() - last < GAS_DRIP_COOLDOWN_MS) {
      return c.json({ error: 'Cooldown — try again later', retryAfterMs: GAS_DRIP_COOLDOWN_MS - (Date.now() - last) }, 429);
    }

    // Balance check — skip drip if user already has enough gas
    const balRes = await fetch(SUINS_GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($a:SuiAddress!){
          address(address:$a){
            balance(coinType:"0x2::sui::SUI"){ totalBalance }
          }
        }`,
        variables: { a: address },
      }),
    });
    const balJson = await balRes.json() as { data?: { address?: { balance?: { totalBalance?: string } } } };
    const userBalance = BigInt(balJson?.data?.address?.balance?.totalBalance ?? '0');
    if (userBalance >= GAS_DRIP_MIN_MIST) {
      return c.json({ success: true, skipped: true, reason: 'already has gas', balance: userBalance.toString() });
    }

    const capped = await giveawayGuard(c, 'fund-gas', addrLower);
    if (capped) return capped;

    const keypair = ultronKeypair(c.env);
    const ultronAddress = keypair.toSuiAddress();

    // Build via a real SuiGraphQLClient and pin ultron's explicit
    // gas coin. A stub `{ url }` client throws
    // 'Cannot read properties of undefined (getCurrentSystemState)'
    // at tx.build time because the v2 build path calls client.core
    // for gas-price discovery.
    const graphql = new SuiGraphQLClient({ url: SUINS_GQL_URL, network: 'mainnet' });
    const ultronCoinsRes = await fetch(SUINS_GQL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `query($a:SuiAddress!){
          address(address:$a){
            objects(filter:{ type: "0x2::coin::Coin<0x2::sui::SUI>" }, first: 5) {
              nodes { address version digest contents { json } }
            }
          }
        }`,
        variables: { a: ultronAddress },
      }),
    });
    const ultronCoinsJson = await ultronCoinsRes.json() as {
      data?: { address?: { objects?: { nodes?: Array<{ address: string; version: string; digest: string; contents?: { json?: { balance?: string } } }> } } };
    };
    const ultronCoins = (ultronCoinsJson?.data?.address?.objects?.nodes ?? [])
      .map(n => ({
        objectId: n.address,
        version: n.version,
        digest: n.digest,
        balance: BigInt(n.contents?.json?.balance ?? '0'),
      }))
      .filter(cc => cc.balance > 0n)
      .sort((a, b) => (a.balance > b.balance ? -1 : 1));
    if (ultronCoins.length === 0) {
      return c.json({ error: 'Ultron has no SUI to drip' }, 503);
    }

    const tx = new Transaction();
    tx.setSender(ultronAddress);
    tx.setGasPayment([{
      objectId: ultronCoins[0].objectId,
      version: ultronCoins[0].version,
      digest: ultronCoins[0].digest,
    }]);
    const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(GAS_DRIP_MIST.toString())]);
    tx.transferObjects([coin], tx.pure.address(address));

    const txBytes = await tx.build({ client: graphql as never });
    const { signature } = await keypair.signTransaction(txBytes);
    const b64 = btoa(String.fromCharCode(...txBytes));

    const submitRes = await fetch(SUI_RPC_URLS[0], {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'sui_executeTransactionBlock',
        params: [b64, [signature], { showEffects: true }, 'WaitForLocalExecution'],
      }),
    });
    const submitJson = await submitRes.json() as { result?: { digest?: string }; error?: unknown };
    const digest = submitJson?.result?.digest;
    if (!digest) return c.json({ error: 'Drip failed', detail: submitJson?.error }, 500);

    _gasDripLog.set(addrLower, Date.now());
    return c.json({ success: true, digest, amountMist: GAS_DRIP_MIST.toString() });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

// ── Tradeport listing proxy ──────────────────────────────────────────

const TRADEPORT_GQL = 'https://graphql.tradeport.gg';
const SUINS_COLLECTION_ID = '060fe4fb-9a3e-4170-a494-a25e62aba689';

app.get('/api/tradeport/listing/:label', async (c) => {
  const label = c.req.param('label').toLowerCase().replace(/\.sui$/, '');
  if (label.length < 3) return c.json({ listing: null });
  const name = `${label}.sui`;
  try {
    const res = await fetch(TRADEPORT_GQL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-user': c.env.TRADEPORT_API_USER,
        'x-api-key': c.env.TRADEPORT_API_KEY,
      },
      body: JSON.stringify({
        query: `{ sui { nfts(where: { collection_id: { _eq: "${SUINS_COLLECTION_ID}" }, name: { _eq: "${name}" }, listed: { _eq: true } }, limit: 1) { token_id listings(where: { listed: { _eq: true } }) { id price seller market_name } } } }`,
      }),
    });
    type TpResult = { data?: { sui?: { nfts?: { token_id: string; listings: { id: string; price: number; seller: string; market_name: string }[] }[] } } };
    const json = await res.json() as TpResult;
    const nft = json?.data?.sui?.nfts?.[0];
    const listing = nft?.listings?.[0];
    if (!nft || !listing) return c.json({ listing: null });

    return c.json({
      listing: {
        listingId: listing.id,
        priceMist: String(listing.price),
        seller: listing.seller,
        nftTokenId: nft.token_id,
        marketName: listing.market_name,
      },
    });
  } catch {
    return c.json({ listing: null });
  }
});

// Debug: dump all Tradeport listings + activities for a name so we can
// spot-check whether a current asking price ever had a lower historical.
app.get('/api/tradeport/history/:label', async (c) => {
  const label = c.req.param('label').toLowerCase().replace(/\.sui$/, '');
  const name = `${label}.sui`;
  try {
    const res = await fetch(TRADEPORT_GQL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-user': c.env.TRADEPORT_API_USER,
        'x-api-key': c.env.TRADEPORT_API_KEY,
      },
      body: JSON.stringify({
        query: `{ sui { nfts(where: { collection_id: { _eq: "${SUINS_COLLECTION_ID}" }, name: { _eq: "${name}" } }, limit: 1) { token_id name listings(order_by: { price: asc }) { id price seller market_name listed block_time } actions(order_by: { block_time: desc }, limit: 20) { type price sender receiver market_name block_time } } } }`,
      }),
    });
    const json = await res.json() as any;
    return c.json(json);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'failed' }, 500);
  }
});

// ── SuiAMI identity proof verification ────────────────────────────
app.post('/api/suiami/verify', async (c) => {
  try {
    const { token } = await c.req.json<{ token: string }>();
    if (!token?.startsWith('suiami:')) return c.json({ valid: false, error: 'Invalid token format' }, 400);

    const body = token.slice(7);
    const dotIdx = body.lastIndexOf('.');
    if (dotIdx < 0) return c.json({ valid: false, error: 'Malformed token' }, 400);

    const msgB64 = body.slice(0, dotIdx);
    const signature = body.slice(dotIdx + 1);
    const message = JSON.parse(atob(msgB64));

    if (!message.suiami || !message.sui || !message.nftId) {
      return c.json({ valid: false, error: 'Missing required fields' }, 400);
    }

    const age = Date.now() - (message.timestamp ?? 0);
    if (age > 5 * 60 * 1000 || age < -30_000) {
      return c.json({ valid: false, error: 'Token expired or future-dated' }, 400);
    }

    let ownershipVerified = false;
    let nameVerified = false;
    let onChainError: string | undefined;

    try {
      const res = await fetch('https://graphql.mainnet.sui.io/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          query: `query($id: SuiAddress!) {
            object(address: $id) {
              owner { __typename ... on AddressOwner { address { address } } }
              asMoveObject { contents { type { repr } json } }
            }
          }`,
          variables: { id: message.nftId },
        }),
      });
      const gql = await res.json() as any;
      const obj = gql?.data?.object;
      const ownerAddr = obj?.owner?.__typename === 'AddressOwner' ? (obj.owner.address?.address ?? '') : '';
      const norm = (a: string) => a.replace(/^0x/, '').toLowerCase().padStart(64, '0');
      ownershipVerified = !!ownerAddr && norm(ownerAddr) === norm(message.sui);

      const objType = obj?.asMoveObject?.contents?.type?.repr ?? '';
      if (!objType.includes('suins_registration::SuinsRegistration') && !objType.includes('SubDomainRegistration')) {
        onChainError = 'Object is not a SuiNS registration NFT';
        ownershipVerified = false;
      }

      const fields = obj?.asMoveObject?.contents?.json ?? {};
      const nftName = ((fields.domain_name ?? fields.name ?? '') as string).replace(/\.sui$/, '');
      const claimedName = message.suiami.replace(/^I am /, '');
      nameVerified = nftName === claimedName;
    } catch {
      onChainError = 'On-chain verification failed (RPC error)';
    }

    return c.json({
      valid: ownershipVerified && nameVerified,
      ownershipVerified,
      nameVerified,
      onChainError,
      suiami: message.suiami,
      ski: message.ski,
      address: message.sui,
      nftId: message.nftId,
      timestamp: message.timestamp,
      signature,
    });
  } catch (err) {
    return c.json({ valid: false, error: 'Parse error' }, 400);
  }
});





// ── /api/infer — Intent inference engine ────────────────────────────
// Reads real on-chain balances, determines best action + payment route,
// builds TX server-side. AI glue layer wraps this later.
app.post('/api/infer', async (c) => {
  try {
    const { label, address } = await c.req.json() as { label: string; address: string };
    if (!label || !address) return c.json({ error: 'Missing label or address' }, 400);
    const bareLabel = String(label).trim().toLowerCase().replace(/\.sui$/, '');
    if (!/^(?!-)[a-z0-9-]{3,63}(?<!-)$/.test(bareLabel)) return c.json({ error: 'Names are 3 to 63 letters, numbers or hyphens' }, 400);
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(String(address))) return c.json({ error: 'Invalid Sui address' }, 400);

    const GQL = 'https://graphql.mainnet.sui.io/graphql';
    const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
    const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';

    // ── Step 1: Read ALL on-chain balances ──────────────────────────
    const balRes = await fetch(GQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ address(address: "${address}") { balances { nodes { coinType { repr } totalBalance } } } }`,
      }),
    });
    const balJson = await balRes.json() as any;
    const balNodes = balJson?.data?.address?.balances?.nodes ?? [];

    const balances: Record<string, { raw: bigint; usd: number }> = {};
    let suiBal = 0n, usdcBal = 0n, nsBal = 0n;
    // Fetch SUI price
    const suiPrice = await fetchSuiPriceUsd();
    if (suiPrice === null) return c.json({ error: 'SUI price unavailable. Try again in a moment.' }, 503);

    for (const b of balNodes) {
      const ct = b.coinType?.repr ?? '';
      const raw = BigInt(b.totalBalance ?? '0');
      if (ct.includes('::sui::SUI')) { suiBal = raw; balances['SUI'] = { raw, usd: Number(raw) / 1e9 * suiPrice }; }
      else if (ct.includes('::usdc::USDC')) { usdcBal = raw; balances['USDC'] = { raw, usd: Number(raw) / 1e6 }; }
      else if (ct.includes('::ns::NS')) { nsBal = raw; balances['NS'] = { raw, usd: Number(raw) / 1e6 * 0.03 }; }
    }

    const suiUsd = Number(suiBal) / 1e9 * suiPrice;
    const usdcUsd = Number(usdcBal) / 1e6;
    const totalUsd = suiUsd + usdcUsd;

    // ── Step 2: Check name status + listing ─────────────────────────
    const name = `${bareLabel}.sui`;
    const [statusRes, tpRes] = await Promise.allSettled([
      isNameTaken(bareLabel),
      fetch(TRADEPORT_GQL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-user': c.env.TRADEPORT_API_USER,
          'x-api-key': c.env.TRADEPORT_API_KEY,
        },
        body: JSON.stringify({
          query: `{ sui { nfts(where: { collection_id: { _eq: "${SUINS_COLLECTION_ID}" }, name: { _eq: "${name}" }, listed: { _eq: true } }, limit: 1) { token_id listings(where: { listed: { _eq: true } }) { id price seller market_name } } } }`,
        }),
      }).then(r => r.json()),
    ]);

    if (statusRes.status === 'rejected') return c.json({ error: `Could not check ${name}. Try again in a moment.` }, 503);
    const isRegistered = statusRes.value;

    const tpData = tpRes.status === 'fulfilled' ? tpRes.value as any : null;
    const tpNft = tpData?.data?.sui?.nfts?.[0];
    const tpListing = tpNft?.listings?.[0];
    const listing = tpListing ? {
      nftTokenId: tpNft.token_id as string,
      priceMist: String(tpListing.price),
      seller: tpListing.seller as string,
      priceUsd: suiPrice > 0 ? (Number(tpListing.price) / 1e9 * suiPrice) : null,
    } : null;

    // ── Step 3: Agent deliberation — score each action ──────────────
    const actions: Array<{ action: string; confidence: number; reason: string; route?: string }> = [];

    if (listing) {
      const listingPriceSui = Number(listing.priceMist) / 1e9;
      const fee = listingPriceSui * 0.03; // 3% Tradeport fee
      const totalCostSui = listingPriceSui + fee;
      const totalCostUsd = totalCostSui * suiPrice;

      if (suiUsd >= totalCostUsd * 1.05) {
        actions.push({ action: 'TRADE', confidence: 0.90, reason: `SUI direct — ${totalCostSui.toFixed(2)} SUI`, route: 'sui-direct' });
      } else if (suiUsd + usdcUsd >= totalCostUsd * 1.02) {
        actions.push({ action: 'TRADE', confidence: 0.85, reason: `USDC→SUI swap + purchase`, route: 'usdc-swap' });
      } else {
        actions.push({ action: 'TRADE', confidence: 0.10, reason: `Insufficient balance ($${totalUsd.toFixed(2)} < $${totalCostUsd.toFixed(2)})`, route: 'blocked' });
      }
    }

    if (!isRegistered) {
      const mintCostUsd = standardNamePriceUsd(name);
      if (canAffordMint({ sui: Number(suiBal) / 1e9, suiPrice, usdc: usdcUsd, priceUsd: mintCostUsd })) {
        actions.push({ action: 'MINT', confidence: listing ? 0.05 : 0.90, reason: `Register ${name} ($${mintCostUsd})`, route: 'ns-register' });
      } else {
        actions.push({ action: 'MINT', confidence: listing ? 0.02 : 0.10, reason: `Insufficient balance ($${totalUsd.toFixed(2)} < $${mintCostUsd.toFixed(2)})`, route: 'blocked' });
      }
    }

    if (!actions.length) actions.push({ action: 'NONE', confidence: 1, reason: `${name} is taken and not for sale`, route: 'blocked' });

    // Sort by confidence
    actions.sort((a, b) => b.confidence - a.confidence);
    const best = actions[0];

    // ── Step 4: Build TX for the winning action ─────────────────────
    let txBase64: string | null = null;
    let txDescription: string | null = null;

    if (best?.action === 'TRADE' && listing && best.route !== 'blocked') {
      // TreasuryAgents builds the transaction
      const doRes = await authedTreasuryStub(c).fetch(new Request('https://treasury-do/?build-trade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buyer: address,
          nftTokenId: listing.nftTokenId,
          priceMist: listing.priceMist,
          route: best.route,
          suiBal: String(suiBal),
          usdcBal: String(usdcBal),
        }),
      }));
      const doJson = await doRes.json() as any;
      if (doJson?.txBase64) {
        txBase64 = doJson.txBase64;
        txDescription = doJson.description;
      } else if (doJson?.error) {
        best.reason = doJson.error;
      }
    }

    return c.json({
      label: name,
      address,
      balances: {
        sui: { mist: String(suiBal), usd: suiUsd },
        usdc: { raw: String(usdcBal), usd: usdcUsd },
        total_usd: totalUsd,
      },
      suiPrice,
      nameStatus: isRegistered ? 'taken' : 'available',
      listing,
      actions,
      recommended: best,
      tx: txBase64 ? { base64: txBase64, description: txDescription } : null,
    });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

// ── Solana RPC proxy — relays browser JSON-RPC calls to Helius ──────
// Why: api.mainnet-beta.solana.com 403s on most browser origins and
// publicnode is rate-limited. Sui.ski has a Helius developer plan
// stashed in HELIUS_API_KEY, but we can't ship the key to the
// browser. This endpoint proxies JSON-RPC POST bodies to Helius with
// the key server-side so the client just talks to same-origin.
//
// Read-only scope: we don't accept methods that cost money (like
// sendTransaction) through this proxy — those still route via our
// own signer paths. Balance/account/tx lookups are what the browser
// actually needs.
const SOL_RPC_ALLOWED_METHODS = new Set([
  'getBalance',
  'getAccountInfo',
  'getMultipleAccounts',
  'getTokenAccountBalance',
  'getTokenAccountsByOwner',
  'getProgramAccounts',
  'getSignaturesForAddress',
  'getTransaction',
  'getSignatureStatuses',
  'getLatestBlockhash',
  'getMinimumBalanceForRentExemption',
  'getSlot',
  'getEpochInfo',
  'getHealth',
  'getBlockHeight',
  'getFeeForMessage',
  'simulateTransaction',
]);
app.post('/api/sol-rpc', async (c) => {
  try {
    const blocked = await rpcRateCheck(c, 'sol-rpc');
    if (blocked) return blocked;
    if (!c.env.HELIUS_API_KEY) return c.json({ error: 'Helius key not configured' }, 500);
    const body = await c.req.json() as { jsonrpc?: string; id?: unknown; method?: string; params?: unknown };
    if (!body || typeof body.method !== 'string') {
      return c.json({ error: 'Invalid JSON-RPC body' }, 400);
    }
    if (!SOL_RPC_ALLOWED_METHODS.has(body.method)) {
      return c.json({ error: `Method ${body.method} not allowed on proxy` }, 403);
    }
    const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${c.env.HELIUS_API_KEY}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, method: body.method, params: body.params ?? [] }),
    });
    const j = await r.json();
    // Mirror the upstream response verbatim so callers that parse
    // raw JSON-RPC shapes don't need any special-casing.
    return c.json(j as Record<string, unknown>, r.status as any, {
      'cache-control': 'no-store',
    });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});

// ── Cross-chain balance proxies — IKA dWallet-derived addresses ─────
// Browser hits these to populate the BTC/ETH/TRON chips in the idle
// overlay squids row. Each endpoint returns raw on-chain amounts;
// browser combines with CoinGecko prices for USD totals.

// BTC — mempool.space (free, no key). Sums confirmed + unconfirmed.
// Edge-cache wrapper: CF Workers doesn't honor cache-control for
// Worker responses automatically, so explicitly put/get the cache for
// hot read-only endpoints. 30s TTL across balance endpoints matches
// the cache-control hint and absorbs wallet-UI refresh polling.
async function edgeCacheBalance(c: Context, ttlSec: number, handler: () => Promise<Response>): Promise<Response> {
  const url = new URL(c.req.url);
  const cacheKey = new Request(`https://cache.internal${url.pathname}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;
  const fresh = await handler();
  if (fresh.ok) {
    const clone = fresh.clone();
    const cached = new Response(clone.body, {
      status: clone.status,
      headers: { ...Object.fromEntries(clone.headers), 'cache-control': `public, max-age=${ttlSec}` },
    });
    await cache.put(cacheKey, cached);
  }
  return fresh;
}

app.get('/api/balance/btc/:addr', async (c) => {
  const addr = c.req.param('addr');
  if (!/^(bc1|[13])[a-zA-Z0-9]{20,90}$/.test(addr)) return c.json({ error: 'invalid BTC addr' }, 400);
  return edgeCacheBalance(c, 30, async () => {
    try {
      const r = await fetch(`https://mempool.space/api/address/${addr}`);
      if (!r.ok) return c.json({ error: `mempool.space ${r.status}` }, 502);
      const j = await r.json() as { chain_stats?: { funded_txo_sum?: number; spent_txo_sum?: number }; mempool_stats?: { funded_txo_sum?: number; spent_txo_sum?: number } };
      const conf = (j.chain_stats?.funded_txo_sum ?? 0) - (j.chain_stats?.spent_txo_sum ?? 0);
      const unconf = (j.mempool_stats?.funded_txo_sum ?? 0) - (j.mempool_stats?.spent_txo_sum ?? 0);
      return c.json({ sats: conf + unconf }, 200, { 'cache-control': 'public,max-age=30' });
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
  });
});

// ETH (mainnet) — viem + Alchemy transport. Native wei + USDC raw (6dp) + BAT raw (18dp).
const USDC_MAINNET: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const BAT_ETH_MAINNET: Address = '0x0D8775F648430679A709E98d2b0Cb6250d2887EF';
app.get('/api/balance/eth/:addr', async (c) => {
  const addr = c.req.param('addr');
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) return c.json({ error: 'invalid ETH addr' }, 400);
  if (!c.env.ALCHEMY_ETH_URL) return c.json({ error: 'ALCHEMY_ETH_URL not configured' }, 500);
  return edgeCacheBalance(c, 30, async () => {
    try {
      const client = createPublicClient({ chain: mainnet, transport: http(c.env.ALCHEMY_ETH_URL) });
      const [wei, usdcRaw, batRaw] = await Promise.all([
        client.getBalance({ address: addr as Address }),
        client.readContract({
          address: USDC_MAINNET,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [addr as Address],
        }),
        client.readContract({
          address: BAT_ETH_MAINNET,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [addr as Address],
        }).catch(() => 0n),
      ]);
      return c.json({ wei: wei.toString(), usdcRaw: usdcRaw.toString(), batRaw: batRaw.toString() }, 200, { 'cache-control': 'public,max-age=30' });
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
  });
});

// TRON — TronGrid. Returns TRX (sun) + USDT-TRC20 raw.
// USDT-TRC20 contract: TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t
app.get('/api/balance/tron/:addr', async (c) => {
  const addr = c.req.param('addr');
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return c.json({ error: 'invalid TRON addr' }, 400);
  return edgeCacheBalance(c, 30, async () => {
    try {
      const r = await fetch(`https://api.trongrid.io/v1/accounts/${addr}`);
      if (!r.ok) return c.json({ error: `trongrid ${r.status}` }, 502);
      const j = await r.json() as { data?: Array<{ balance?: number; trc20?: Array<Record<string, string>> }> };
      const acct = j.data?.[0];
      const sun = acct?.balance ?? 0;
      let usdtRaw = '0';
      for (const entry of acct?.trc20 ?? []) {
        const v = entry['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'];
        if (v) { usdtRaw = v; break; }
      }
      return c.json({ sun, usdtRaw }, 200, { 'cache-control': 'public,max-age=30' });
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
  });
});

// SOL (mainnet) — Helius JSON-RPC. Returns SOL lamports + USDC raw (6dp) + BAT raw (8dp).
// USDC-SPL mint: EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
// BAT-SPL mint (Wormhole / Brave Rewards): EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz
const USDC_SOL_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BAT_SOL_MINT = 'EPeUFDgHRxs9xxEPVaL6kfGQvCon7jmAWKVUHuux1Tpz';
app.get('/api/balance/sol/:addr', async (c) => {
  const addr = c.req.param('addr');
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return c.json({ error: 'invalid SOL addr' }, 400);
  if (!c.env.HELIUS_API_KEY) return c.json({ error: 'HELIUS_API_KEY not configured' }, 500);
  return edgeCacheBalance(c, 30, async () => {
    try {
      const url = `https://mainnet.helius-rpc.com/?api-key=${c.env.HELIUS_API_KEY}`;
      // Batch: getBalance (SOL) + getTokenAccountsByOwner for USDC and SPL-BAT mints.
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'getBalance', params: [addr] },
          {
            jsonrpc: '2.0', id: 2, method: 'getTokenAccountsByOwner',
            params: [addr, { mint: USDC_SOL_MINT }, { encoding: 'jsonParsed' }],
          },
          {
            jsonrpc: '2.0', id: 3, method: 'getTokenAccountsByOwner',
            params: [addr, { mint: BAT_SOL_MINT }, { encoding: 'jsonParsed' }],
          },
        ]),
      });
      if (!r.ok) return c.json({ error: `helius ${r.status}` }, 502);
      const arr = (await r.json()) as Array<{ result?: { value?: unknown } }>;
      const lamports = (arr[0]?.result?.value as number | undefined) ?? 0;
      const sumAccounts = (idx: number): string => {
        const accounts = (arr[idx]?.result?.value as Array<{ account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }> | undefined) ?? [];
        let sum = 0n;
        for (const acc of accounts) {
          const amt = acc.account?.data?.parsed?.info?.tokenAmount?.amount;
          if (amt && /^\d+$/.test(amt)) sum += BigInt(amt);
        }
        return sum.toString();
      };
      const usdcRaw = sumAccounts(1);
      const batRaw = sumAccounts(2);
      return c.json({ lamports, usdcRaw, batRaw }, 200, { 'cache-control': 'public,max-age=30' });
    } catch (err) {
      return c.json({ error: String(err) }, 500);
    }
  });
});





// ── Aggron sync publish (Stone Edge shortcut) ──────────────────────
// PUT /api/aggron/publish
// Accepts raw ciphertext bytes and publishes them as a one-blob Walrus
// Quilt via @mysten/walrus SDK, signed by ultron (WAL paid from
// ultron's balance). This bypasses the dying HTTP publisher pool
// entirely — the SDK writes the blob via a Sui PTB directly against
// Walrus storage contracts.
//
// Returns { blobId } matching the legacy publisher response shape so
// existing client callers (e.g. encryptSquidsToWalrus) slot in with
// no other changes on the reader side (aggregators still work fine).
app.put('/api/aggron/publish', async (c) => {
  if (!hasUltronKey(c.env)) return c.json({ error: 'ultron key not configured' }, 503);
  try {
    const body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength === 0) return c.json({ error: 'empty body' }, 400);
    const identifier = c.req.query('id') || `aggron-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const kind = c.req.query('kind') || 'misc';

    const { WalrusClient } = await import('@mysten/walrus');
    const { SuiJsonRpcClient } = await import('@mysten/sui/jsonRpc');
    const initWalrusWasm = (await import('@mysten/walrus-wasm')).default;
    // Pre-init the walrus-wasm with the in-bundle CompiledWasm module
    // — CF Workers disallow runtime WebAssembly.instantiate() of fetched
    // bytes, so we import the module statically (same pattern as IKA).
    const walrusWasmModule = (await import('./wasm/walrus_wasm_bg.wasm')).default;
    await initWalrusWasm({ module_or_path: walrusWasmModule as unknown as WebAssembly.Module });
    // GraphQL caps queries at 5000B; Walrus SDK's internal fetches
    // blow past that. JSON-RPC via PublicNode works in Workers.
    const sui = new SuiJsonRpcClient({ url: 'https://sui-rpc.publicnode.com', network: 'mainnet' });
    const walrus = new WalrusClient({
      network: 'mainnet',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      suiClient: sui as any,
      // wasmUrl is ignored once initWalrusWasm has run above.
      wasmUrl: 'about:blank',
      // Upload relay — offloads the storage-node fan-out write. Worker
      // only needs to reach ONE relay host, not the whole committee.
      uploadRelay: {
        host: 'https://upload-relay.mainnet.walrus.space',
        // Relay charges a tip; cap it at 0.01 SUI so a misconfigured
        // relay can't drain ultron. Tip is paid in SUI at encoded-size rate.
        sendTip: { max: 10_000_000 },
      },
    });
    const signer = ultronKeypair(c.env);
    // epochs = how many Walrus epochs (~2 weeks each on mainnet) to
    // retain the blob. 12 ≈ 6 months. Re-publish to extend.
    // deletable = lets the owner reclaim the storage if needed.
    // Retry once — the most common failure is a gas-coin version
    // race when two publishes overlap. Wait ~2s, re-read coins, retry.
    const doPublish = () => walrus.writeQuilt({
      blobs: [{ contents: body, identifier, tags: { kind } }],
      signer,
      epochs: 12,
      deletable: true,
    });
    let result;
    try {
      result = await doPublish();
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      // Transient errors worth retrying: coin version, RPC hiccup,
      // upload-relay timeout, object not found (stale cache).
      const isTransient = /coin|version|object not found|timeout|fetch|502|503|ETIMEDOUT|ECONNRESET/i.test(msg);
      if (!isTransient) throw firstErr;
      console.warn(`[aggron/publish] transient, retrying once: ${msg}`);
      await new Promise(r => setTimeout(r, 2000));
      result = await doPublish();
    }
    return c.json({
      blobId: result.blobId,
      newlyCreated: { blobObject: { blobId: result.blobId } },
      quiltObjectId: result.blobObject?.id ?? null,
      patches: result.index.patches.map(p => ({
        identifier: p.identifier,
        patchId: p.patchId,
      })),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.warn('[aggron/publish]', msg, stack);
    return c.json({ error: msg, stack: stack?.split('\n').slice(0, 8) }, 500);
  }
});

// ── Aggron Mega Punch — IntentRegistry endpoints ───────────────────
// Maps sub-cent intent indexes (0000–9999) to SUIAMI identities per
// chain tag. Writes are admin-gated (requireUltronAdmin), reads are
// public — the registry is a routing table, not secret material.
//
// Scheme recap: a deposit to sui@ultron with dust tail `10000` decodes
// as chainTag=1 (eth), recipientIndex=0000 → IntentRegistry slot 0000
// for eth-tagged entries. See `src/server/sui-inbound.ts`.
type IntentRegisterBody = {
  intentIndex: number;
  suiamiName: string;
  chainTag: 0 | 1 | 2 | 3;
  adminAddress: string;
  signature: string;
  message: string;
};

type IntentRevokeBody = {
  intentIndex: number;
  adminAddress: string;
  signature: string;
  message: string;
};

function _intentRegistryStub(c: { env: Env }) {
  return c.env.IntentRegistry.get(c.env.IntentRegistry.idFromName('aggron:intent-registry')) as unknown as {
    register(p: { intentIndex: number; suiamiName: string; chainTag: 0|1|2|3; issuedBy: string }): Promise<unknown>;
    revoke(p: { intentIndex: number }): Promise<unknown>;
    lookup(p: { intentIndex: number }): Promise<unknown>;
    list(): Promise<unknown>;
  };
}

app.post('/api/aggron/intent/register', async (c) => {
  let body: IntentRegisterBody;
  try {
    body = await c.req.json<IntentRegisterBody>();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const { intentIndex, suiamiName, chainTag } = body;
  if (typeof intentIndex !== 'number' || !Number.isInteger(intentIndex) || intentIndex < 0 || intentIndex > 9999) {
    return c.json({ error: 'intentIndex must be integer 0..9999' }, 400);
  }
  if (typeof suiamiName !== 'string' || suiamiName.length === 0) {
    return c.json({ error: 'suiamiName required' }, 400);
  }
  if (typeof chainTag !== 'number' || chainTag < 0 || chainTag > 3) {
    return c.json({ error: 'chainTag must be 0..3' }, 400);
  }
  const denied = await requireUltronAdmin(c, body, {
    context: 'aggron-intent-register',
    messageFor: (b) => `aggron-intent-register:${b.intentIndex}:${b.suiamiName}:${todayUtc()}`,
  });
  if (denied) return denied;
  try {
    const stub = _intentRegistryStub(c);
    const result = await stub.register({
      intentIndex,
      suiamiName,
      chainTag,
      issuedBy: body.adminAddress.toLowerCase(),
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.post('/api/aggron/intent/revoke', async (c) => {
  let body: IntentRevokeBody;
  try {
    body = await c.req.json<IntentRevokeBody>();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  const { intentIndex } = body;
  if (typeof intentIndex !== 'number' || !Number.isInteger(intentIndex) || intentIndex < 0 || intentIndex > 9999) {
    return c.json({ error: 'intentIndex must be integer 0..9999' }, 400);
  }
  const denied = await requireUltronAdmin(c, body, {
    context: 'aggron-intent-revoke',
    messageFor: (b) => `aggron-intent-revoke:${b.intentIndex}:${todayUtc()}`,
  });
  if (denied) return denied;
  try {
    const stub = _intentRegistryStub(c);
    const result = await stub.revoke({ intentIndex });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.get('/api/aggron/intent', async (c) => {
  try {
    const stub = _intentRegistryStub(c);
    const result = await stub.list();
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

app.get('/api/aggron/intent/:index', async (c) => {
  const raw = c.req.param('index');
  const intentIndex = Number(raw);
  if (!Number.isInteger(intentIndex) || intentIndex < 0 || intentIndex > 9999) {
    return c.json({ error: 'intentIndex must be integer 0..9999' }, 400);
  }
  try {
    const stub = _intentRegistryStub(c);
    const entry = await stub.lookup({ intentIndex });
    if (!entry) return c.json({ error: 'not found' }, 404);
    return c.json({ entry });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// ── Walrus publisher proxy ──────────────────────────────────────────
// PUT /api/walrus/publish
// Forwards the raw body to the first Walrus mainnet publisher that
// accepts it. Fixes client-side DNS blocks (ERR_NAME_NOT_RESOLVED) and
// CORS failures against the Walrus publisher pool. Worker edge has
// clean DNS + we control CORS, so the browser can always reach us.
app.put('/api/walrus/publish', async (c) => {
  // Walrus has no public unauthenticated mainnet publisher (docs.wal.app/docs/network-reference).
  // Prefer a configured private publisher (WALRUS_PUBLISHER_URL) when set; otherwise fall back to
  // legacy community endpoints (primary Worker upload path is PUT /api/aggron/publish via upload relay).
  const customPub = c.env.WALRUS_PUBLISHER_URL?.trim().replace(/\/$/, '');
  const customToken = c.env.WALRUS_PUBLISHER_TOKEN?.trim();
  const publishers = customPub
    ? [customPub]
    : [
        'https://publisher.mainnet.walrus.mirai.cloud',
        'https://publisher.walrus-mainnet.h2o-nodes.com',
        'https://walrus-publisher.stakely.io',
      ];
  const body = await c.req.arrayBuffer();
  const errors: string[] = [];
  for (const base of publishers) {
    try {
      const headers: Record<string, string> = {};
      if (customPub && base === customPub && customToken) {
        headers.authorization = `Bearer ${customToken}`;
      }
      const res = await fetch(`${base}/v1/blobs`, { method: 'PUT', body, headers });
      if (res.ok) {
        const json = await res.json();
        return c.json(json);
      }
      errors.push(`${base}: HTTP ${res.status}`);
    } catch (e) {
      errors.push(`${base}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const hint = customPub
    ? ''
    : ' (Walrus has no public unauthenticated mainnet publisher; use /api/aggron/publish or configure WALRUS_PUBLISHER_URL)';
  return c.json({ error: `all Walrus publishers failed: ${errors.join('; ')}${hint}` }, 502);
});

// ── Weavile Assurance Move 6 — persist paymaster-signer dWallet ──────
// POST /api/admin/paymaster-signer
// Body: { dwalletId, ethAddress, adminAddress, signature, message }
// Admin-gated (must be one of the addresses in ADMIN_ADDRESSES). Stores
// the dWallet that signs paymasterAndData for Weavile stealth sweeps
// directly into UltronSigningAgent DO state — no code paste, no
// redeploy. Rotating the signer is just another call with a new pair.
app.post('/api/admin/paymaster-signer', async (c) => {
  const body = await c.req.json() as {
    dwalletId?: string;
    ethAddress?: string;
    adminAddress?: string;
    signature?: string;
    message?: string;
  };
  const { requireUltronAdmin, todayUtc } = await import('./ultron-policy.js');
  const denied = await requireUltronAdmin(c, body as Required<typeof body>, {
    context: 'set-paymaster-signer',
    messageFor: (b) => `set-paymaster-signer:${b.ethAddress}:${todayUtc()}`,
  });
  if (denied) return denied;
  try {
    if (!body.dwalletId || !body.ethAddress) {
      return c.json({ error: 'dwalletId and ethAddress required' }, 400);
    }
    const stub = c.env.UltronSigningAgent.get(
      c.env.UltronSigningAgent.idFromName('ultron-spike'),
    ) as unknown as {
      setPaymasterSigner: (p: { dwalletId: string; ethAddress: string }) => Promise<{ ok: boolean; setAtMs: number }>;
    };
    const result = await stub.setPaymasterSigner({
      dwalletId: body.dwalletId,
      ethAddress: body.ethAddress,
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 500);
  }
});

// GET /api/admin/paymaster-signer/ultron-default
// Returns ultron's existing secp256k1 dwalletId + its ETH address.
// The "Rumble Paymaster Squid" button hits this, then POSTs the
// result to /api/admin/paymaster-signer. No new DKG — ultron's squid
// already exists and is IKA-native; the separation between "funds
// dWallet" and "paymaster signer dWallet" is theatrical under
// 2PC-MPC.
app.get('/api/admin/paymaster-signer/ultron-default', async (c) => {
  try {
    // These mirror ULTRON_DWALLETS.secp256k1 in ultron-signing-agent.ts
    // and the ETH_ULTRON constant used elsewhere in index.ts. Kept as
    // a single source of truth in the signing agent; duplicated here
    // only for the initial GET surface — future rotations will read
    // from DO state.
    return c.json({
      dwalletId: '0xbb8bce5447722a4c6f5f64618164d8420551dfdbc7605afe279a85de1ebb6acb',
      ethAddress: '0xcaA8d6F00f465129eF0B7D7ABBeA9f2C8a90882d',
      note: 'ultron existing secp256k1 squid; reused as paymaster signer per 2026-04-18 design revision',
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 500);
  }
});

// GET /api/admin/paymaster-signer — read current stored paymaster-signer.
// Not secret (only public addr + dwalletId), so no admin gate — useful
// for UI status. Returns null until setPaymasterSigner has been called.
app.get('/api/admin/paymaster-signer', async (c) => {
  try {
    const stub = c.env.UltronSigningAgent.get(
      c.env.UltronSigningAgent.idFromName('ultron-spike'),
    ) as unknown as {
      getPaymasterSigner: () => Promise<{ dwalletId: string; ethAddress: string; setAtMs: number } | null>;
    };
    const result = await stub.getPaymasterSigner();
    return c.json(result ?? { unset: true });
  } catch (err) {
    return c.json({ error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }, 500);
  }
});






// ── Rumble Ultron seed — deterministic encryption-key seed for ultron's
//    IKA dWallet. Server derives from SHADE_KEEPER_PRIVATE_KEY so the
//    same seed can be re-derived later for autonomous ultron signing.
//
//    Admin-gated: caller must sign a personal message "rumble-ultron:
//    <ultronAddress>:<YYYY-MM-DD>" with an address in the allowlist.
//    The seed is effectively a signing credential — never expose without
//    proof the caller is authorized to act on ultron's behalf.
const ULTRON_ADDRESS = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';




// ── CF geo extraction helper ─────────────────────────────────────────
function cfGeoHeaders(c: any): Record<string, string> {
  const cf = (c.req.raw as any)?.cf;
  const h: Record<string, string> = {};
  if (cf?.latitude) h['x-cf-lat'] = String(cf.latitude);
  if (cf?.longitude) h['x-cf-lon'] = String(cf.longitude);
  if (cf?.city) h['x-cf-city'] = String(cf.city);
  if (cf?.country) h['x-cf-country'] = String(cf.country);
  return h;
}



// Scan + batch-recall all ShieldedVaults where the caller is sender
app.post('/api/recall-vaults', async (c) => {
  if (!hasUltronKey(c.env)) return c.json({ error: 'Not configured' }, 503);
  try {
    const { address } = await c.req.json<{ address: string }>();
    if (!address) return c.json({ error: 'Missing address' }, 400);

    const SHIELDED_TYPE = '0x3b1dcced3f585157f48afd14a84f42e65ee57dd38be9dd73d7d94a0a1b690782::shielded::ShieldedVault';
    const GQL = 'https://graphql.mainnet.sui.io/graphql';

    // Query ALL ShieldedVault objects on-chain (they're shared, so
    // we query by type). Filter client-side for sender == address.
    const res = await fetch(GQL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: `{ objects(filter: { type: "${SHIELDED_TYPE}" }, first: 50) {
          nodes { address version digest owner { ... on Shared { initialSharedVersion } } asMoveObject { contents { json } } }
        } }`,
      }),
    });
    const gql = await res.json() as any;
    const nodes = gql?.data?.objects?.nodes ?? [];
    const addrLower = address.toLowerCase();
    const myVaults = nodes.filter((n: any) =>
      (n.asMoveObject?.contents?.json?.sender || '').toLowerCase() === addrLower
    );

    if (myVaults.length === 0) {
      return c.json({ vaults: [], count: 0, message: `No recallable vaults found (scanned ${nodes.length} total)` });
    }

    // Return ALL vaults with ISV + version + digest so the
    // client can build with explicit sharedObjectRef (skips
    // the GraphQL resolver's dry-run which breaks on recall's
    // ctx.sender() check).
    const vaultInfos: Array<{ objectId: string; balance: string; balanceSui: number; isv: number; version: string; digest: string }> = [];
    for (const v of myVaults) {
      const bal = v.asMoveObject?.contents?.json?.balance || '0';
      const isv = Number(v.owner?.initialSharedVersion || v.version);
      vaultInfos.push({ objectId: v.address, balance: bal, balanceSui: Number(bal) / 1e9, isv, version: String(v.version), digest: v.digest || '' });
    }

    const totalSui = vaultInfos.reduce((s, v) => s + v.balanceSui, 0);
    return c.json({
      vaults: vaultInfos,
      count: vaultInfos.length,
      totalSui,
      description: `Recall ${vaultInfos.length} vault${vaultInfos.length > 1 ? 's' : ''} (${totalSui.toFixed(4)} SUI)`,
    });
  } catch (err) {
    return c.json({ error: String(err) }, 500);
  }
});


// ── Sableye Lv.10 — Leer ──────────────────────────────────────────────
// Seal-encrypted counterparty set per wallet. The worker proxies the
// ciphertext blob to the owner's Chronicom DO as-is; only the browser
// (with Seal decrypt keys) ever sees plaintext. Consistent with the
// existing public chronicom surface — no new auth middleware.
app.get('/api/chronicom/sableye', async (c) => {
  const addr = c.req.query('addr');
  if (!addr) return c.json({ error: 'addr required' }, 400);
  const stub = c.env.Chronicom.get(c.env.Chronicom.idFromName(addr));
  const res = await stub.fetch(new Request('https://chronicom-do/sableye', {
    method: 'GET',
    headers: { 'x-partykit-room': addr },
  }));
  const text = await res.text();
  try { return c.json(JSON.parse(text), res.status as any); }
  catch { return c.json({ error: text }, 500); }
});

app.post('/api/chronicom/sableye', async (c) => {
  const addr = c.req.query('addr');
  if (!addr) return c.json({ error: 'addr required' }, 400);
  const body = await c.req.text();
  const stub = c.env.Chronicom.get(c.env.Chronicom.idFromName(addr));
  const res = await stub.fetch(new Request('https://chronicom-do/sableye', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-partykit-room': addr },
    body,
  }));
  const text = await res.text();
  try { return c.json(JSON.parse(text), res.status as any); }
  catch { return c.json({ error: text }, 500); }
});

// NameIndex — global target-reverse map shared across all sui.ski visitors.
// Client writes mappings whenever it resolves `@name → address`, and
// reads them as a last-resort fallback when SuiNS primary + owned-NFT
// lookups both return null. Singleton DO (idFromName('singleton')).
app.post('/api/name-index/set', async (c) => {
  const stub = c.env.NameIndex.get(c.env.NameIndex.idFromName('singleton'));
  const body = await c.req.text();
  const res = await stub.fetch(new Request('https://do/set', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-partykit-room': 'singleton',
      'x-partykit-namespace': 'NameIndex',
    },
    body,
  }));
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
});

app.post('/api/name-index/bulk', async (c) => {
  const stub = c.env.NameIndex.get(c.env.NameIndex.idFromName('singleton'));
  const body = await c.req.text();
  const res = await stub.fetch(new Request('https://do/bulk', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-partykit-room': 'singleton',
      'x-partykit-namespace': 'NameIndex',
    },
    body,
  }));
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
});

app.get('/api/name-index/get/:address', async (c) => {
  const address = c.req.param('address');
  if (!/^0x[0-9a-fA-F]{64}$/.test(address)) return c.json({ error: 'bad address' }, 400);
  const stub = c.env.NameIndex.get(c.env.NameIndex.idFromName('singleton'));
  const res = await stub.fetch(new Request(`https://do/get/${address}`, {
    method: 'GET',
    headers: {
      'x-partykit-room': 'singleton',
      'x-partykit-namespace': 'NameIndex',
    },
  }));
  // Privacy: one name, never the full list (see name-index-privacy.ts).
  if (!res.ok) return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
  const body = await res.json().catch(() => null);
  return c.json(limitReverseNames(body));
});

// Timestream — per-group encrypted message transport (Thunder Timestream)
app.post('/api/timestream/:groupId/:action', async (c) => {
  const groupId = c.req.param('groupId');
  const action = c.req.param('action');
  if (!groupId || !action) return c.json({ error: 'groupId and action required' }, 400);
  const stub = c.env.TimestreamAgent.get(c.env.TimestreamAgent.idFromName(groupId));
  const body = await c.req.text();
  const res = await stub.fetch(new Request(`https://timestream-do/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-partykit-room': groupId },
    body,
  }));
  const text = await res.text();
  try { return c.json(JSON.parse(text), res.status as any); }
  catch { return c.json({ error: text }, 500); }
});

// Thunder subscribe WebSocket — Jolteon Lv. 25.
// Clients open a WS to /api/timestream/:groupId/ws and receive real-time
// thunder events pushed by the TimestreamAgent DO. The Agent's Server
// base class handles the WS handshake + hibernation; we just forward
// the upgrade request to the right DO stub.
app.get('/api/timestream/:groupId/ws', async (c) => {
  const groupId = c.req.param('groupId');
  if (!groupId) return c.json({ error: 'groupId required' }, 400);
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'WebSocket upgrade required' }, 426);
  }
  const stub = c.env.TimestreamAgent.get(c.env.TimestreamAgent.idFromName(groupId));
  // Forward the raw request — the DO's Server base class recognizes
  // the Upgrade header and performs the handshake + onConnect.
  // The partykit room header tags this connection to the right room.
  const headers = new Headers(c.req.raw.headers);
  headers.set('x-partykit-room', groupId);
  return stub.fetch(new Request(c.req.raw.url, {
    method: 'GET',
    headers,
  }));
});


// ── Helius webhook: general-purpose event receiver ──
// Auth-gated via HELIUS_WEBHOOK_SECRET. Logs payload and dispatches the
// set of touched accounts so downstream DOs can trigger balance refresh
// or event-aware behavior.
app.post('/api/helius/webhook', async (c) => {
  // Fail closed: without a configured secret, nobody can post deposits.
  const secret = c.env.HELIUS_WEBHOOK_SECRET;
  const auth = c.req.header('Authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  if (!secret || !constantTimeEqual(given, secret)) return c.json({ error: 'Unauthorized' }, 401);
  try {
    const payload = await c.req.json().catch(() => []) as Array<Record<string, unknown>>;
    const events = Array.isArray(payload) ? payload : [payload];
    const touched = new Set<string>();
    for (const ev of events) {
      const type = ev.type as string | undefined;
      const sig = ev.signature as string | undefined;
      // Enhanced Helius payload carries accountData[]; raw payload carries
      // transaction.message.accountKeys[]. Walk whichever is present.
      const accountData = ev.accountData as Array<{ account?: string }> | undefined;
      if (Array.isArray(accountData)) {
        for (const a of accountData) if (a.account) touched.add(a.account);
      }
      const nativeTransfers = ev.nativeTransfers as Array<{ fromUserAccount?: string; toUserAccount?: string }> | undefined;
      if (Array.isArray(nativeTransfers)) {
        for (const t of nativeTransfers) {
          if (t.fromUserAccount) touched.add(t.fromUserAccount);
          if (t.toUserAccount) touched.add(t.toUserAccount);
        }
      }
      const tokenTransfers = ev.tokenTransfers as Array<{
        fromUserAccount?: string;
        toUserAccount?: string;
        tokenAmount?: number;
        mint?: string;
      }> | undefined;
      if (Array.isArray(tokenTransfers)) {
        for (const t of tokenTransfers) {
          if (t.fromUserAccount) touched.add(t.fromUserAccount);
          if (t.toUserAccount) touched.add(t.toUserAccount);
        }
        // Log tokens arriving at sol@ultron.
        const ULTRON_SOL = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';
        for (const t of tokenTransfers) {
          if (t.toUserAccount !== ULTRON_SOL) continue;
          if (!t.fromUserAccount || t.fromUserAccount === ULTRON_SOL) continue;
          const amount = Number(t.tokenAmount ?? 0);
          if (amount <= 0) continue;
          console.log(`[helius-webhook] inbound SPL credit to sol@ultron: ${amount} of mint ${t.mint} from ${t.fromUserAccount} (sig ${sig})`);

          // ── Sableye Lv.40 — Astonish (SOL leg) ──
          // Append cross-chain touch to ultron's Chronicom xchainLog so the
          // browser can map fromAddress → SuiNS name via its cached SUIAMI
          // roster and render a private counterparty hit. We write to
          // ultron's Chronicom because the webhook only knows ultron as the
          // destination; TODO: parse tx memo / webhook metadata to find the
          // real destination user and write to their Chronicom instead.
          try {
            const fromAddr = t.fromUserAccount;
            const txHash = sig ?? '';
            c.executionCtx.waitUntil((async () => {
              try {
                const stub = c.env.Chronicom.get(c.env.Chronicom.idFromName(ULTRON_ADDRESS));
                await stub.fetch(new Request('https://chronicom-do/sableye-xchain-append', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', 'x-partykit-room': ULTRON_ADDRESS },
                  body: JSON.stringify({ fromAddress: fromAddr, chain: 'sol', ts: Date.now(), txHash }),
                }));
              } catch (e) {
                console.warn('[sableye] append failed:', e instanceof Error ? e.message : e);
              }
            })());
          } catch (e) {
            console.warn('[sableye] append failed:', e instanceof Error ? e.message : e);
          }
        }
      }
      console.log(`[helius-webhook] ${type ?? 'UNKNOWN'} ${sig ?? ''} touched ${touched.size} accounts`);
    }
    // Forward to treasury so it can cache-invalidate per-address state.
    // Fire-and-forget; the HTTP 200 to Helius must not wait on fan-out.
    if (touched.size > 0) {
      const addresses = Array.from(touched);
      c.executionCtx.waitUntil(
        authedTreasuryStub(c).fetch(new Request('https://treasury-do/?helius-event', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-partykit-room': 'treasury' },
          body: JSON.stringify({ events, addresses }),
        })).catch((e) => console.warn('[helius-webhook] treasury fan-out failed:', e?.message ?? e)),
      );
    }
    return c.json({ ok: true, received: events.length, touched: touched.size });
  } catch (err) {
    console.warn('[helius-webhook] parse failed:', err instanceof Error ? err.message : err);
    return c.json({ error: String(err) }, 400);
  }
});

// ── Alchemy webhook — ETH leg of Porygon-Z Conversion Beam ──
// Address Activity notifications for eth@ultron. Verifies the HMAC-SHA256
// signature Alchemy attaches to the raw body, parses inbound credits,
// and delegates to eth-inbound.ts for the 95/5 split + Uniswap swap +
// downstream handling. Returns 200 fast so Alchemy doesn't retry while
// we process — the actual swap/mint work happens in waitUntil.
app.post('/api/alchemy/webhook', async (c) => {
  const { verifyAlchemySignature, parseInboundCredits, computeSplit, formatEth, ETH_ULTRON_ADDRESS } =
    await import('./eth-inbound');
  const rawBody = await c.req.text();
  const sig = c.req.header('x-alchemy-signature');
  const secret = c.env.ALCHEMY_WEBHOOK_SECRET;
  if (!secret) {
    // Fail loud in logs but return 200 — we don't want Alchemy to retry
    // forever just because we haven't configured the secret yet.
    console.warn('[alchemy-webhook] ALCHEMY_WEBHOOK_SECRET not set, accepting without verification');
  } else {
    const ok = await verifyAlchemySignature(rawBody, sig ?? null, secret);
    if (!ok) return c.json({ error: 'Invalid signature' }, 401);
  }
  type AlchemyEvent = Parameters<typeof parseInboundCredits>[0];
  let payload: AlchemyEvent;
  try {
    payload = JSON.parse(rawBody) as AlchemyEvent;
  } catch (err) {
    console.warn('[alchemy-webhook] JSON parse failed:', err instanceof Error ? err.message : err);
    return c.json({ error: 'Invalid JSON' }, 400);
  }
  const credits = parseInboundCredits(payload);
  console.log(`[alchemy-webhook] ${payload.event?.activity?.length ?? 0} activity entries, ${credits.length} qualifying credits for ${ETH_ULTRON_ADDRESS}`);
  for (const credit of credits) {
    const split = computeSplit(credit.amountWei);
    console.log(`[alchemy-webhook] credit ${credit.txHash} from ${credit.fromAddress} ${formatEth(credit.amountWei)} ETH → split ${formatEth(split.stablesAmountWei)} to stables + ${formatEth(split.gasReserveWei)} reserved`);

    // ── Sableye Lv.40 — Astonish (ETH leg) ──
    // See Helius handler above. Write touch to ultron's Chronicom for now;
    // TODO: once the webhook carries per-user destination metadata, write
    // to the real destination user's Chronicom.
    try {
      const fromAddr = credit.fromAddress;
      const txHash = credit.txHash;
      c.executionCtx.waitUntil((async () => {
        try {
          const stub = c.env.Chronicom.get(c.env.Chronicom.idFromName(ULTRON_ADDRESS));
          await stub.fetch(new Request('https://chronicom-do/sableye-xchain-append', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-partykit-room': ULTRON_ADDRESS },
            body: JSON.stringify({ fromAddress: fromAddr, chain: 'eth', ts: Date.now(), txHash }),
          }));
        } catch (e) {
          console.warn('[sableye] append failed:', e instanceof Error ? e.message : e);
        }
      })());
    } catch (e) {
      console.warn('[sableye] append failed:', e instanceof Error ? e.message : e);
    }
  }
  return c.json({ ok: true, received: payload.event?.activity?.length ?? 0, qualifying: credits.length });
});

// ── Weavile Pursuit webhook router (#198 Metal Claw) ────────────────
// Provider webhooks for multi-chain stealth announcement delivery. Each
// endpoint HMAC-verifies the raw body, normalizes provider-specific
// payloads into our AnnouncementEvent shape, and fans each event to the
// appropriate WeavileScannerAgent DO. DO sharding: one instance per
// recipient — but the webhook doesn't know which recipient an event
// belongs to (that's the whole point of stealth addresses), so we
// broadcast to a per-provider singleton DO (`weavile:all`) that holds
// every recipient's subscriptions. A future optimization splits this by
// recipient-hash once the DO fan-out becomes the bottleneck.

// Alchemy webhook format for `GRAPHQL` log subscription: body is
// `{ event: { data: { block: { logs: [{ data, topics, transaction: { hash }, account: { address } }] } } } }`.
// We accept either the "Custom Webhook"-shaped payload above or a
// hand-posted `{ logs: [...] }` shape for testing.
app.post('/api/webhook/weavile/eth', async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header('x-alchemy-signature');
  const secret = c.env.ALCHEMY_WEBHOOK_SECRET;
  if (secret) {
    const { verifyAlchemySignature } = await import('./eth-inbound.js');
    const ok = await verifyAlchemySignature(rawBody, sig ?? null, secret);
    if (!ok) return c.json({ error: 'Invalid signature' }, 401);
  } else {
    console.warn('[weavile-eth-webhook] ALCHEMY_WEBHOOK_SECRET not set — accepting without verification');
  }
  let payload: unknown;
  try { payload = JSON.parse(rawBody); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
  // Extract logs[] from either Alchemy Custom Webhook or our test shape.
  const p = payload as {
    event?: { data?: { block?: { logs?: unknown[] } } };
    logs?: unknown[];
  };
  const rawLogs = (p.event?.data?.block?.logs ?? p.logs ?? []) as Array<{
    address?: string;
    topics?: string[];
    data?: string;
    blockNumber?: string;
    transactionHash?: string;
    transaction?: { hash?: string };
    account?: { address?: string };
  }>;
  const { parseEthAnnouncementLog, ERC5564_ANNOUNCER_ADDRESS } = await import('./agents/weavile-scanner.js');
  const events: unknown[] = [];
  for (const l of rawLogs) {
    const address = (l.address ?? l.account?.address ?? '').toLowerCase();
    if (address && address !== ERC5564_ANNOUNCER_ADDRESS) continue;
    const parsed = parseEthAnnouncementLog({
      address,
      topics: l.topics ?? [],
      data: l.data ?? '0x',
      blockNumber: l.blockNumber ?? '0x0',
      transactionHash: l.transactionHash ?? l.transaction?.hash ?? '',
    });
    if (parsed) events.push(parsed);
  }
  // Fan to the singleton scanner DO. `weavile:all` is the convention
  // until per-recipient sharding lands in Ice Punch.
  if (events.length > 0) {
    c.executionCtx.waitUntil((async () => {
      try {
        const stub = c.env.WeavileScannerAgent.get(c.env.WeavileScannerAgent.idFromName('weavile:all'));
        for (const ev of events) {
          await stub.fetch(new Request('https://weavile-do/onAnnouncementEvent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-partykit-room': 'weavile:all' },
            body: JSON.stringify({ event: ev }),
          }));
        }
      } catch (e) {
        console.warn('[weavile-eth-webhook] fan-out failed:', e instanceof Error ? e.message : e);
      }
    })());
  }
  return c.json({ ok: true, parsed: events.length, received: rawLogs.length });
});

// Sui webhook — no canonical provider yet; kept as a stub so our own
// cron or a third-party relay can POST normalized AnnouncementEvent
// payloads. Secret: reuses CF_HMAC_SECRET (ours, not a vendor's) so we
// can sign server→self calls for authenticated replays.
app.post('/api/webhook/weavile/sui', async (c) => {
  const rawBody = await c.req.text();
  const sig = c.req.header('x-ski-signature') ?? '';
  const secret = c.env.CF_HMAC_SECRET;
  if (secret) {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const h = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
    const hex = Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== sig.toLowerCase()) return c.json({ error: 'Invalid signature' }, 401);
  } else {
    console.warn('[weavile-sui-webhook] CF_HMAC_SECRET not set — accepting without verification');
  }
  // TODO(Ice Punch): normalize Sui GraphQL event JSON → AnnouncementEvent
  // and fan to the singleton scanner DO. For now just log + 200.
  try {
    const payload = JSON.parse(rawBody) as { events?: unknown[] };
    console.log(`[weavile-sui-webhook] stub received ${Array.isArray(payload.events) ? payload.events.length : 0} events`);
  } catch { /* ignore */ }
  return c.json({ ok: true, stub: true });
});

// Helius webhook for Solana stealth announcements. Program id TBD (see
// contracts/sol-stealth-announcer/README.md). Until the program lands
// we accept + verify + log, but don't fan out to the scanner DO.
app.post('/api/webhook/weavile/sol', async (c) => {
  const rawBody = await c.req.text();
  const auth = c.req.header('Authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  const secret = c.env.HELIUS_WEBHOOK_SECRET;
  if (secret) {
    if (bearer !== secret) return c.json({ error: 'Invalid signature' }, 401);
  } else {
    console.warn('[weavile-sol-webhook] HELIUS_WEBHOOK_SECRET not set — accepting without verification');
  }
  // TODO(Quick Attack Sol): parse Helius enhanced payload, locate
  // program logs from sol-stealth-announcer, map to AnnouncementEvent,
  // fan to scanner DO. Stubbed today.
  try {
    const payload = JSON.parse(rawBody) as unknown;
    const n = Array.isArray(payload) ? payload.length : 1;
    console.log(`[weavile-sol-webhook] stub received ${n} events — sol announcer program not deployed`);
  } catch { /* ignore */ }
  return c.json({ ok: true, stub: true });
});




// Manual sweep endpoint — useful for testing the sweeper without
// waiting for the cron tick. No auth because the sweep itself is
// permissionless (anyone can call iou::recall after TTL), so this
// endpoint can't be abused to move funds anywhere other than back
// to their original senders.
app.post('/api/iou/sweep', async (c) => {
  try {
    const { sweepExpiredIous } = await import('./iou-sweeper.js');
    const result = await sweepExpiredIous(c.env);
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

// Worker default export: Hono fetch + Cron Triggers scheduled().
// The scheduled() handler is invoked by Cloudflare on the cron
// schedule declared in wrangler.jsonc (every 10 minutes). It runs
// the Thunder IOU sweeper so expired escrows get recalled without
// requiring either the sender or the recipient to be online.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    // Native gRPC / gRPC-Web for non-JS agents. Cloudflare converts inbound
    // native gRPC to gRPC-Web before this handler; enable Network → gRPC on
    // the passki.xyz zone or native clients receive 403.
    const { isPasskiGrpcPath, handlePasskiGrpc } = await import('./passki-grpc.js');
    if (isPasskiGrpcPath(url.pathname)) {
      return handlePasskiGrpc(request, {
        resolveName: async (label) => {
          const { lookupSuinsName } = await import('./suins-lookup.js');
          const rec = await lookupSuinsName(label).catch(() => null);
          return rec ? [rec.owner, rec.target].filter((a): a is string => !!a) : [];
        },
        callName: async (req) => {
          const { handleCallRequest, callableStoreFromEnv } = await import('./callable-names.js');
          const store = await callableStoreFromEnv(env);
          if (!store) return { status: 503, body: JSON.stringify({ error: 'Callable names unavailable' }) };
          const headers = new Headers({ 'content-type': 'application/json' });
          if (req.paymentSignature) headers.set('payment-signature', req.paymentSignature);
          if (req.authorization) headers.set('authorization', req.authorization);
          const http = await handleCallRequest(
            new Request(`https://passki.xyz/call/${req.name}`, { method: 'POST', headers, body: req.inputJson || '{}' }),
            req.name,
            env,
            { store, resolveName: (label) => _loginNameAddresses(env, label) },
          );
          return { status: http.status, body: await http.text() };
        },
      });
    }
    // Keep apex passki.xyz / www.passki.xyz / devnet root HTML served directly
    // from Cloudflare Assets so static _headers & CSP stay untouched.
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/' && !extractPasskiProfileLabel(url.hostname)) {
      return env.ASSETS.fetch(request);
    }
    return app.fetch(request, env, ctx);
  },
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    const { receiveEmail } = await import('./receive-email.js');
    await receiveEmail(message, {
      ownerOf: async (handle) => {
        const [owner] = await _loginNameAddresses(env, handle);
        if (owner) return owner;
        await isNameTaken(handle); // throws when names can't be read, so an outage never looks like a wrong address
        return null;
      },
      inboxFor: (handle) => {
        const hub = getEmailHubStub(env, handle);
        if (!hub) throw new Error('PASSKI_X402_HUB is not configured');
        return hub as never;
      },
    });
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil((async () => {
      try {
        const { sweepExpiredIous } = await import('./iou-sweeper.js');
        const result = await sweepExpiredIous(env);
        console.log('[cron] iou-sweeper:', JSON.stringify(result));
      } catch (err) {
        console.error('[cron] iou-sweeper threw:', err instanceof Error ? err.message : err);
      }
    })());
  },
} satisfies ExportedHandler<Env>;

// Export Durable Object classes for Wrangler binding
export { SessionAgent } from './agents/session.js';
export { SponsorAgent } from './agents/sponsor.js';
export { SplashDeviceAgent } from './agents/splash.js';
export { TreasuryAgents } from './agents/treasury-agents.js';
export { Chronicom } from './agents/chronicom.js';
export { TimestreamAgent } from './agents/timestream.js';
export { NameIndex } from './agents/name-index.js';
export { Pokedex } from './agents/pokedex.js';
export { UltronSigningAgent } from './agents/ultron-signing-agent.js';
export { SponsorQuota } from './agents/sponsor-quota.js';
export { SneaselWatcherAgent } from './agents/sneasel-watcher.js';
export { WeavileScannerAgent } from './agents/weavile-scanner.js';
export { WeavileAssuranceAgent } from './agents/weavile-assurance.js';
export { AggronBatcher } from './agents/aggron-batcher.js';
export { SuiInboundWatcher } from './agents/sui-inbound-watcher.js';
export { UltronPostal } from './agents/ultron-postal.js';
export { IntentRegistry } from './agents/intent-registry.js';
export { PasskiX402Hub } from './agents/passki-x402-hub.js';
export { PasskiAiAgent } from './agents/passki-ai-agent.js';
export { PasskiLicenseLedger } from './agents/passki-license-ledger.js';
export { PasskiCallableName } from './agents/passki-callable-name.js';
