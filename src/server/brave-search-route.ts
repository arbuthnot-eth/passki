/**
 * Keyless Brave Search API over x402 Gateway (`/api/search/brave`).
 *
 * Bridges browsers (Brave Wallet EIP-6963 + EIP-3009), AI agents, and MCP clients
 * to Brave's live x402-gated Search API (`https://search.agent.s.brave.app`) with:
 *   - ZERO server-held private keys (strictly caller-signed x402 `PAYMENT-SIGNATURE`
 *     or `X-PAYMENT` passthrough).
 *   - Live HTTP 402 challenge passthrough: decodes Brave's Base64 `PAYMENT-REQUIRED`
 *     header into structured JSON alongside the raw header so browsers & agents can
 *     inspect the exact `$0.005` Base USDC `payTo`, EIP-3009 domain, and Bazaar schema.
 *   - Optional `BRAVE_SEARCH_API_KEY` subscription fallback (standard API key, NOT a
 *     wallet private key) if configured on the Worker for sponsored/free queries.
 */

import { Hono } from 'hono';
import {
  BRAVE_SEARCH_X402_BASE_URL,
  buildBraveSearchUrl,
  extractBraveResults,
  type BraveSearchMode,
  type BraveSearchQueryOptions,
  type BraveSearchResultItem,
} from './agents/brave-search-x402.js';
import { decodePaymentResponse } from './mint/x402-v2-stealth.js';
import { bazaarForHttp } from './x402-bazaar.js';

export const BRAVE_SUBSCRIPTION_API_BASE = 'https://api.search.brave.com';

export interface BraveSearchRouteDeps {
  fetchFn?: typeof fetch;
  x402BaseUrl?: string;
  subscriptionBaseUrl?: string;
}

export interface BraveSearchGatewayResult {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, Authorization',
  'Access-Control-Expose-Headers': 'PAYMENT-REQUIRED, PAYMENT-RESPONSE',
};

function decodeBase64Json(b64: string): unknown {
  try {
    const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const bin = atob(normalized + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function parseBraveSearchQueryOptions(input: {
  query?: unknown;
  q?: unknown;
  mode?: unknown;
  count?: unknown;
  freshness?: unknown;
  country?: unknown;
}): BraveSearchQueryOptions {
  const query = typeof input.query === 'string'
    ? input.query
    : typeof input.q === 'string'
      ? input.q
      : '';
  const mode: BraveSearchMode = input.mode === 'web' ? 'web' : 'llm-context';
  const rawCount = input.count;
  let count: number | undefined;
  if (rawCount !== undefined && rawCount !== null && rawCount !== '') {
    const parsed = typeof rawCount === 'number' ? rawCount : Number(rawCount);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      throw new Error('Brave Search count must be an integer between 1 and 20');
    }
    count = parsed;
  }
  const freshness =
    input.freshness === 'pd' ||
    input.freshness === 'pw' ||
    input.freshness === 'pm' ||
    input.freshness === 'py'
      ? input.freshness
      : undefined;
  const country =
    typeof input.country === 'string' && input.country.trim()
      ? input.country.trim().toUpperCase()
      : undefined;

  return { query, mode, count, freshness, country };
}

/**
 * Executes a live Brave Search x402 probe or paid passthrough request.
 * Never signs payments on the server; passes through caller `PAYMENT-SIGNATURE` / `X-PAYMENT`.
 */
export async function executeBraveSearchGateway(
  opts: BraveSearchQueryOptions,
  paymentHeaders: { paymentSignature?: string | null; legacyXPayment?: string | null },
  options: {
    fetchFn?: typeof fetch;
    x402BaseUrl?: string;
    subscriptionApiKey?: string;
    subscriptionBaseUrl?: string;
    forceX402?: boolean;
  } = {},
): Promise<BraveSearchGatewayResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const x402BaseUrl = options.x402BaseUrl ?? BRAVE_SEARCH_X402_BASE_URL;
  const endpointUrl = buildBraveSearchUrl(opts, x402BaseUrl);
  const mode: BraveSearchMode = opts.mode ?? 'llm-context';
  const hasCallerPayment = Boolean(paymentHeaders.paymentSignature || paymentHeaders.legacyXPayment);

  // Optional subscription API key path (standard API token, zero wallet keys)
  // when caller did not provide an x402 payment header and did not force x402 challenge.
  if (!hasCallerPayment && !options.forceX402 && options.subscriptionApiKey) {
    const subUrl = buildBraveSearchUrl(
      { ...opts, mode: 'web' },
      options.subscriptionBaseUrl ?? BRAVE_SUBSCRIPTION_API_BASE,
    );
    const subRes = await fetchFn(subUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': options.subscriptionApiKey,
      },
    });
    const raw = (await subRes.json().catch(() => null)) as unknown;
    if (!subRes.ok) {
      return {
        status: subRes.status,
        headers: { ...CORS_HEADERS },
        body: {
          ok: false,
          source: 'brave-subscription',
          status: subRes.status,
          error: 'Upstream Brave Search subscription error',
          details: raw,
        },
      };
    }
    const results: BraveSearchResultItem[] = extractBraveResults(raw);
    return {
      status: 200,
      headers: { ...CORS_HEADERS },
      body: {
        ok: true,
        source: 'brave-subscription',
        query: opts.query.trim(),
        mode: 'web',
        endpointUrl: subUrl,
        resultCount: results.length,
        results,
        paymentReceipt: null,
      },
    };
  }

  // Default: keyless x402 passthrough directly to `https://search.agent.s.brave.app`
  const reqHeaders: Record<string, string> = {
    Accept: 'application/json',
  };
  if (paymentHeaders.paymentSignature) {
    reqHeaders['PAYMENT-SIGNATURE'] = paymentHeaders.paymentSignature;
  }
  if (paymentHeaders.legacyXPayment) {
    reqHeaders['X-PAYMENT'] = paymentHeaders.legacyXPayment;
  }

  const upstream = await fetchFn(endpointUrl, {
    method: 'GET',
    headers: reqHeaders,
  });

  if (upstream.status === 402) {
    const rawPaymentRequired = upstream.headers.get('PAYMENT-REQUIRED') || '';
    const decodedFromHeader = rawPaymentRequired ? decodeBase64Json(rawPaymentRequired) : null;
    const rawBody = await upstream.text().catch(() => '');
    let parsedBody: unknown = null;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = null;
      }
    }
    const challenge = decodedFromHeader ?? parsedBody;
    const outHeaders: Record<string, string> = { ...CORS_HEADERS };
    if (rawPaymentRequired) {
      outHeaders['PAYMENT-REQUIRED'] = rawPaymentRequired;
    }
    return {
      status: 402,
      headers: outHeaders,
      body: {
        ok: false,
        status: 402,
        source: 'brave-x402',
        query: opts.query.trim(),
        mode,
        endpointUrl,
        message:
          'Payment required by Brave Search x402. Sign the EIP-3009 USDC authorization with Brave Wallet, Passkey, or an IKA 2PC-MPC agent and retry with PAYMENT-SIGNATURE.',
        challenge,
        rawPaymentRequired: rawPaymentRequired || null,
        extensions: {
          bazaar: bazaarForHttp({
            method: 'POST',
            body: { query: opts.query.trim(), mode },
            outputExample: { ok: true, resultCount: 1 },
          }),
        },
      },
    };
  }

  const receiptHeader = upstream.headers.get('PAYMENT-RESPONSE');
  const paymentReceipt = receiptHeader ? decodePaymentResponse(receiptHeader) : null;
  const outHeaders: Record<string, string> = { ...CORS_HEADERS };
  if (receiptHeader) {
    outHeaders['PAYMENT-RESPONSE'] = receiptHeader;
  }

  const rawJson = (await upstream.json().catch(() => null)) as unknown;
  if (!upstream.ok) {
    return {
      status: upstream.status,
      headers: outHeaders,
      body: {
        ok: false,
        status: upstream.status,
        source: 'brave-x402',
        query: opts.query.trim(),
        mode,
        endpointUrl,
        error: `Upstream Brave Search x402 returned HTTP ${upstream.status}`,
        details: rawJson,
      },
    };
  }

  const results = extractBraveResults(rawJson);
  return {
    status: 200,
    headers: outHeaders,
    body: {
      ok: true,
      source: 'brave-x402',
      query: opts.query.trim(),
      mode,
      endpointUrl,
      resultCount: results.length,
      results,
      paymentReceipt,
      raw: rawJson,
    },
  };
}

export function createBraveSearchRouteApp(deps: BraveSearchRouteDeps = {}) {
  const app = new Hono<{
    Bindings: {
      BRAVE_SEARCH_API_KEY?: string;
    };
  }>();

  app.options('*', () => new Response(null, { status: 204, headers: CORS_HEADERS }));

  app.get('/', async (c) => {
    const q = c.req.query('q') ?? c.req.query('query') ?? '';
    if (!q.trim()) {
      return c.json(
        {
          ok: true,
          service: 'passki-brave-search-x402',
          upstream: deps.x402BaseUrl ?? BRAVE_SEARCH_X402_BASE_URL,
          keyless: true,
          modes: ['llm-context', 'web'],
          usage: {
            get: '/api/search/brave?q=passki+sui&mode=llm-context&count=5',
            post: 'POST /api/search/brave { "query": "passki sui", "mode": "llm-context", "count": 5 }',
            paymentHeader: 'PAYMENT-SIGNATURE (x402 v2 Base64) or X-PAYMENT (v1)',
          },
        },
        200,
        CORS_HEADERS,
      );
    }

    let opts: BraveSearchQueryOptions;
    try {
      opts = parseBraveSearchQueryOptions({
        q,
        mode: c.req.query('mode'),
        count: c.req.query('count'),
        freshness: c.req.query('freshness'),
        country: c.req.query('country'),
      });
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
        CORS_HEADERS,
      );
    }

    const forceX402 = c.req.query('x402') === '1' || c.req.query('probe') === '1';
    try {
      const res = await executeBraveSearchGateway(
        opts,
        {
          paymentSignature: c.req.header('PAYMENT-SIGNATURE'),
          legacyXPayment: c.req.header('X-PAYMENT'),
        },
        {
          fetchFn: deps.fetchFn,
          x402BaseUrl: deps.x402BaseUrl,
          subscriptionApiKey: c.env?.BRAVE_SEARCH_API_KEY,
          subscriptionBaseUrl: deps.subscriptionBaseUrl,
          forceX402,
        },
      );
      return c.json(res.body, res.status as 200, res.headers);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        502,
        CORS_HEADERS,
      );
    }
  });

  app.post('/', async (c) => {
    let payload: Record<string, unknown>;
    try {
      payload = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ ok: false, error: 'Invalid JSON body' }, 400, CORS_HEADERS);
    }

    let opts: BraveSearchQueryOptions;
    try {
      opts = parseBraveSearchQueryOptions(payload);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
        CORS_HEADERS,
      );
    }

    const paymentSignature =
      c.req.header('PAYMENT-SIGNATURE') ??
      (typeof payload.paymentSignature === 'string' ? payload.paymentSignature : null);
    const legacyXPayment =
      c.req.header('X-PAYMENT') ??
      (typeof payload.xPayment === 'string' ? payload.xPayment : null);
    const forceX402 = payload.forceX402 === true;

    try {
      const res = await executeBraveSearchGateway(
        opts,
        { paymentSignature, legacyXPayment },
        {
          fetchFn: deps.fetchFn,
          x402BaseUrl: deps.x402BaseUrl,
          subscriptionApiKey: c.env?.BRAVE_SEARCH_API_KEY,
          subscriptionBaseUrl: deps.subscriptionBaseUrl,
          forceX402,
        },
      );
      return c.json(res.body, res.status as 200, res.headers);
    } catch (err) {
      return c.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        502,
        CORS_HEADERS,
      );
    }
  });

  return app;
}
