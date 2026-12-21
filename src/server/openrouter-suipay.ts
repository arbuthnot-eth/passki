/**
 * Paid DeepSeek V4.1 Flash (1214) over OpenRouter, gated by SuiPay (Sui Agent Payments) MPP.
 *
 *   GET  /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — terms (price, model, how to pay)
 *   POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — body { prompt } or { messages }
 *
 * Unpaid POST: 402 with a SuiPay `WWW-Authenticate: Payment ...` offer for $0.005 USDC on
 * Sui mainnet, paid to brando.passki.eth's address (same payout rule as /api/license).
 * Paid POST: `Authorization: Payment <proof>`; the settlement is verified on chain with the
 * fail-closed SuiPay verifier, the digest is claimed once in the license ledger, then the
 * prompt is sent to OpenRouter with the fixed model `deepseek/deepseek-v4.1-flash-1214`.
 * The upstream URL and model are constants; nothing in the request can redirect them.
 * Both routes sit behind the /api/ai/v1 RFC 9421 KYA boundary (see index.ts).
 */
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import {
  buildPasskiSuiPayChallenge,
  decodeSuiPayProof,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from './suipay-verify.js';
import type { NameAddressResolver } from './web4-open-models.js';
import type { PasskiLicenseLedger } from './agents/passki-license-ledger.js';

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEEPSEEK_V41_FLASH_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
export const OPENROUTER_ROUTE_PATH = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
/** $0.005 USDC per call (6 decimals), same as Sui Agent Payments' $0.005 AI calls. */
export const OPENROUTER_PRICE_USDC_MICROS = 5_000;
export const OPENROUTER_PAYOUT_LABEL = 'brando';
const MAX_PROMPT_BYTES = 16_000;
const MAX_OUTPUT_TOKENS = 1024;
const LEDGER_NAME = 'merchant:openrouter-deepseek-v41-flash';

/** A payment is good for a day: if OpenRouter is down, the payer can come back with it. Each digest still works once. */
const MAX_PAYMENT_AGE_MS = 24 * 60 * 60_000;
const UPSTREAM_TIMEOUT_MS = 90_000;

type OpenRouterLedger = Pick<PasskiLicenseLedger, 'begin' | 'finish' | 'giveBack'>;

/** Whether OpenRouter answered lately. Kept per Worker instance. Only the result: a Worker can't wait on another request's fetch. */
export interface UpstreamHealth { ok: boolean; until: number; checkingUntil?: number }
const sharedHealth: UpstreamHealth = { ok: false, until: 0 };
const note = (h: UpstreamHealth, ok: boolean, now: number) => { h.ok = ok; h.until = now + (ok ? 10 * 60_000 : 60_000); return ok; };

async function callOpenRouter(env: OpenRouterSuiPayEnv, f: typeof fetch, messages: ChatMessage[], maxTokens: number, timeoutMs: number): Promise<Response> {
  return f(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://passki.xyz', 'X-Title': 'Passki' },
    body: JSON.stringify({ model: DEEPSEEK_V41_FLASH_MODEL, messages, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/** Asks OpenRouter for a few words when it hasn't answered lately, so nobody is asked to pay for a call that can't run. */
async function upstreamReady(env: OpenRouterSuiPayEnv, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'>): Promise<boolean> {
  const h = deps.health ?? sharedHealth, now = deps.now ?? Date.now;
  if (now() < h.until) return h.ok;
  // One check at a time where there is an earlier answer to go by. A check that never comes back stops counting after 20 seconds.
  if (h.until && now() < (h.checkingUntil ?? 0)) return h.ok;
  h.checkingUntil = now() + 20_000;
  let ok = false;
  try {
    const r = await callOpenRouter(env, deps.fetch ?? fetch, [{ role: 'user', content: 'Say OK.' }], 16, 15_000);
    ok = r.ok || r.status === 429; // busy is not broken
    await r.body?.cancel();
  } catch { /* unreachable */ }
  h.checkingUntil = 0;
  return note(h, ok, now());
}

export interface OpenRouterSuiPayEnv {
  OPENROUTER_API_KEY?: string;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
}

export interface OpenRouterSuiPayDeps {
  resolveName: NameAddressResolver;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  fetch?: typeof fetch;
  now?: () => number;
  getLedger?: (ns: DurableObjectNamespace<PasskiLicenseLedger>, name: string) => Promise<OpenRouterLedger>;
  health?: UpstreamHealth;
}

const defaultLedgerLookup: NonNullable<OpenRouterSuiPayDeps['getLedger']> = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers },
  });

export const OPENROUTER_MODEL_ENTRY = {
  id: 'deepseek-v4.1-flash-1214',
  object: 'model',
  created: 0,
  owned_by: 'DeepSeek',
  passki: {
    provider: 'openrouter',
    upstreamModel: DEEPSEEK_V41_FLASH_MODEL,
    license: 'MIT',
    endpoint: `POST https://passki.xyz${OPENROUTER_ROUTE_PATH}`,
    pricing: { priceUsd: 0.005, priceUsdFormatted: '$0.005', unit: 'per call', asset: 'USDC', network: 'sui:mainnet', rail: 'SuiPay MPP (delegate or direct)' },
  },
} as const;

export async function handleOpenRouterTerms(env: OpenRouterSuiPayEnv, origin: string, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'> = {}): Promise<Response> {
  return json({
    ...OPENROUTER_MODEL_ENTRY,
    url: `${origin}${OPENROUTER_ROUTE_PATH}`,
    available: Boolean(env.OPENROUTER_API_KEY && env.PASSKI_LICENSE_LEDGER && await upstreamReady(env, deps)),
    request: { prompt: 'string (or messages: [{role, content}])', maxBytes: MAX_PROMPT_BYTES },
    howToPay: 'POST without payment to get a 402 SuiPay offer, pay it in USDC on Sui mainnet, then retry the identical request with Authorization: Payment <proof>. passki-agent: passki-agent fetch <agent> <url> --method POST --data \'{"prompt":"..."}\' --suipay-grant <id> --stealth --sponsor-gas',
  });
}

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

function parsePrompt(bodyText: string): { messages: ChatMessage[] } | { error: string } {
  let b: unknown;
  try { b = JSON.parse(bodyText); } catch { return { error: 'Body must be JSON' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Body must be a JSON object' };
  const o = b as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'prompt' && k !== 'messages') return { error: `Unknown field "${k}"; only prompt or messages are accepted` };
  let messages: ChatMessage[];
  if (typeof o.prompt === 'string' && o.messages === undefined) {
    if (!o.prompt.trim()) return { error: 'prompt must be non-empty' };
    messages = [{ role: 'user', content: o.prompt }];
  } else if (Array.isArray(o.messages) && o.prompt === undefined) {
    if (!o.messages.length || o.messages.length > 32) return { error: 'messages must have 1-32 items' };
    messages = [];
    for (const m of o.messages as unknown[]) {
      const mm = m as Record<string, unknown>;
      if (!mm || typeof mm !== 'object' || typeof mm.content !== 'string' || !['system', 'user', 'assistant'].includes(String(mm.role))) {
        return { error: 'each message needs role system|user|assistant and string content' };
      }
      messages.push({ role: mm.role as ChatMessage['role'], content: mm.content });
    }
  } else {
    return { error: 'Send exactly one of prompt or messages' };
  }
  const bytes = messages.reduce((n, m) => n + new TextEncoder().encode(m.content).length, 0);
  if (bytes > MAX_PROMPT_BYTES) return { error: `Prompt is too long (max ${MAX_PROMPT_BYTES} bytes)` };
  return { messages };
}

async function payoutAddress(resolveName: NameAddressResolver): Promise<string | null> {
  const addrs = await resolveName(OPENROUTER_PAYOUT_LABEL).catch(() => []);
  return addrs[0] ? normalizeSuiAddress(addrs[0]) : null;
}

export async function handleOpenRouterDeepSeek(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  if (!env.OPENROUTER_API_KEY) return json({ error: { message: 'OpenRouter is not configured on this gateway', type: 'not_configured' } }, 503);
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: { message: 'Payment ledger unavailable', type: 'unavailable' } }, 503);

  const bodyText = await request.text();
  const parsed = parsePrompt(bodyText);
  if ('error' in parsed) return json({ error: { message: parsed.error, type: 'invalid_request' } }, 400);

  // Before any offer and before any payment is used up.
  if (!(await upstreamReady(env, deps))) {
    return json({ error: { message: 'DeepSeek is unavailable right now, so no payment was taken. If you already paid, send the same request again later: your payment is good for 24 hours.', type: 'unavailable' } }, 503, { 'Retry-After': '60' });
  }

  const payTo = await payoutAddress(deps.resolveName);
  if (!payTo) return json({ error: { message: 'Payout address unavailable', type: 'unavailable' } }, 503);

  const url = new URL(request.url);
  const resource = `${url.origin}${url.pathname}`;
  const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({
    resource,
    description: 'DeepSeek V4.1 Flash 1214 via OpenRouter',
    amount: OPENROUTER_PRICE_USDC_MICROS,
    payTo,
    now: deps.now?.(),
  });
  const challengeHeaders = { 'WWW-Authenticate': wwwAuthenticate };
  const offerBody = {
    error: 'Payment required',
    price: '$0.005',
    amount: String(OPENROUTER_PRICE_USDC_MICROS),
    asset: SUIPAY_USDC['sui:mainnet'],
    network: 'sui:mainnet',
    payTo,
    model: DEEPSEEK_V41_FLASH_MODEL,
  };

  const authHeader = request.headers.get('authorization');
  const proof = decodeSuiPayProof(authHeader);
  if (proof === null) return json(offerBody, 402, challengeHeaders);
  if ('error' in proof) return json({ ...offerBody, error: proof.error }, 402, challengeHeaders);

  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, LEDGER_NAME);
  const clock = deps.now ?? Date.now;
  let payer = '';
  let attempt = null as Awaited<ReturnType<OpenRouterLedger['begin']>> | null;
  const verified = await verifySuiPayPayment(
    authHeader,
    {
      payTo,
      amount: BigInt(OPENROUTER_PRICE_USDC_MICROS),
      asset: SUIPAY_USDC['sui:mainnet'],
      packageId: SUIPAY_MAINNET_PACKAGE,
      network: 'sui:mainnet',
      resource,
      maxAgeMs: MAX_PAYMENT_AGE_MS,
      requireOffer: true, // with a day to use a payment, it must be one made for this page
      now: deps.now?.(),
    },
    {
      fetchTx: deps.fetchSuiPayTx,
      consumeDigest: async (digest, check) => {
        payer = check.payer;
        attempt = await ledger.begin(digest, clock());
        return attempt.state === 'go';
      },
    },
  );
  if (!verified.ok) {
    if (verified.status === 409 && attempt?.state === 'busy') return json({ ...offerBody, error: 'This payment is being used by a request that has not finished. If that request was cut off, try again in 3 minutes.' }, 409, { 'Retry-After': '150' });
    if (verified.status === 409 && attempt?.state === 'too_many') return json({ ...offerBody, error: 'This payment has been tried too many times. Please contact Passki with the transaction digest.' }, 409);
    return json({ ...offerBody, error: verified.error }, verified.status, verified.status === 402 ? challengeHeaders : {});
  }
  const token = (attempt as { token: string } | null)?.token ?? '';

  type Completion = {
    id?: string; model?: string; provider?: string;
    choices?: Array<{ message?: { content?: string | null; reasoning?: string | null }; finish_reason?: string }>;
    usage?: unknown;
  };
  let data: Completion | null = null, problem = 'OpenRouter returned no completion';
  let account = false; // our key or credit: true for every caller, whatever the prompt
  try {
    const upstream = await callOpenRouter(env, deps.fetch ?? fetch, parsed.messages, MAX_OUTPUT_TOKENS, UPSTREAM_TIMEOUT_MS);
    if (upstream.ok) data = await upstream.json() as Completion | null;
    else { problem = `OpenRouter returned HTTP ${upstream.status}`; account = upstream.status === 401 || upstream.status === 402; }
  } catch { problem = 'OpenRouter could not be reached'; }
  const choice = data?.choices?.[0];
  if (!data || !choice) {
    // Anything else may be down to this prompt, so it only makes the next caller check again.
    const h = deps.health ?? sharedHealth;
    if (account) note(h, false, clock()); else h.until = Math.min(h.until, clock());
    // Nothing was delivered, so the payment is handed back for another try.
    const released = await Promise.resolve(ledger.giveBack(verified.digest, token)).then(() => true, () => false);
    return json({
      error: { message: problem + (released ? '. Your payment was not used: send the same request again, with the same Authorization header, within 24 hours of paying.' : ''), type: 'upstream_error' },
      payment: { txDigest: verified.digest, reusable: released },
    }, 502, released ? { 'Retry-After': '60' } : {});
  }

  // If this can't be recorded the payer still gets the answer they paid for.
  await Promise.resolve(ledger.finish({
    id: `or_${verified.digest.slice(0, 16)}`,
    createdAt: clock(),
    creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`,
    item: 'deepseek-v4.1-flash-1214',
    title: 'DeepSeek V4.1 Flash 1214 via OpenRouter',
    priceMist: String(OPENROUTER_PRICE_USDC_MICROS),
    paidMist: verified.paid.toString(),
    payer,
    agentName: null,
    postQuantum: true,
    digest: verified.digest,
    network: 'sui:mainnet',
    explorer: `https://suiscan.xyz/mainnet/tx/${verified.digest}`,
  }, token)).catch(() => {});

  return json({
    id: data.id ?? null,
    object: 'chat.completion',
    model: data.model ?? null,
    provider: 'openrouter',
    upstreamProvider: data.provider ?? null,
    completion: choice.message?.content ?? '',
    ...(choice.message?.reasoning ? { reasoning: choice.message.reasoning } : {}),
    finishReason: choice.finish_reason ?? null,
    usage: data.usage ?? null,
    paid: {
      rail: verified.rail,
      txDigest: verified.digest,
      payer,
      amount: verified.paid.toString(),
      amountUsd: Number(verified.paid) / 1e6,
      asset: verified.asset,
      network: verified.network,
      explorer: `https://suiscan.xyz/mainnet/tx/${verified.digest}`,
    },
    receipt: verified.receipt,
  }, 200, { 'Payment-Receipt': verified.receiptHeader });
}
