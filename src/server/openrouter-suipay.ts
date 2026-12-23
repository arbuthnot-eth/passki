/**
 * Paid DeepSeek V4.1 Flash (1214), run on Cloudflare with OpenRouter as the backup, gated by SuiPay (Sui Agent Payments) MPP.
 *
 *   GET  /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — terms (price, model, how to pay)
 *   POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — body { prompt } or { messages }
 *
 * Unpaid POST: 402 with a SuiPay `WWW-Authenticate: Payment ...` offer for $0.005 USDC on
 * Sui mainnet, paid to brando.passki.eth's address (same payout rule as /api/license).
 * Paid POST: `Authorization: Payment <proof>`; the settlement is verified on chain with the
 * fail-closed SuiPay verifier, the digest is claimed once in the license ledger, then the
 * prompt is sent to the fixed model. The path still says openrouter because payments and links are tied to it.
 * Or prepay: POST …/pass/<sha256 of a random secret you made> costs $0.50 and loads 100 calls, then send the secret as
 * `X-Passki-Pass` with each call. A published payment receipt shows only the hash.
 * The upstream URL and model are constants; nothing in the request can redirect them.
 * Both routes sit behind the /api/ai/v1 RFC 9421 KYA boundary (see index.ts).
 */
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import {
  buildPasskiSuiPayChallenge,
  decodeSuiPayProof,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from './suipay-verify.js';
import {
  CAIP2_BASE_MAINNET,
  HEADER_PAYMENT_REQUIRED,
  HEADER_PAYMENT_RESPONSE,
  buildX402V2Challenge,
  type X402V2BasePaymentRequirement,
} from './mint/x402-v2-stealth.js';
import {
  decodeBaseX402Header,
  verifyBaseX402Payment,
  type BaseTxReceiptFacts,
} from './base-x402-verify.js';
import { sha256Hex } from '../passki-ai-message.js';
import type { NameAddressResolver } from './web4-open-models.js';
import type { PasskiLicenseLedger } from './agents/passki-license-ledger.js';

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const DEEPSEEK_V41_FLASH_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
/** The same model on Workers AI, billed to the Cloudflare account Passki already runs on. */
export const CLOUDFLARE_DEEPSEEK_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
export const OPENROUTER_ROUTE_PATH = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
/** $0.005 USDC per call (6 decimals), same as Sui Agent Payments' $0.005 AI calls. */
export const OPENROUTER_PRICE_USDC_MICROS = 5_000;
/** $0.004 for an agent that proves who it is (a verified Passki KYA identity): declaring is rewarded, not required. */
export const DECLARED_AGENT_PRICE_USDC_MICROS = 4_000;
const usd = (micros: number) => '$' + String(micros / 1e6);
/** Told to anonymous callers in every offer, so the cheaper price is easy to find. */
const DISCOUNT_HELP = 'Agents that prove who they are pay ' + usd(DECLARED_AGENT_PRICE_USDC_MICROS) + ': sign this request with RFC 9421 (Signature + Signature-Input, tag passki-kya-v1, ML-DSA-65 key bound to your .passki.eth name), or with the X-Passki-Name / -Address / -Timestamp / -Signature headers. passki-agent fetch does this for named agents.';
export const PASS_CALLS = 100;
export const PASS_PRICE_USDC_MICROS = 500_000;
/** Cloudflare can retire a model within a few months, so calls aren't sold further ahead than this. */
export const PASS_DAYS = 30;
/** Shown before anyone pays: the hash is public, so a secret that can be guessed can be spent by someone else. */
const PASS_SECRET_HELP = 'Make a random secret with: openssl rand -hex 32. End the address with the SHA-256 of that text (64 lowercase hex characters), and keep the secret private and safe: the hash is public, so a short or guessable secret can be stolen, and a lost secret cannot be recovered.';
export const OPENROUTER_PAYOUT_LABEL = 'brando';
export const PASS_MAX_PROMPT_BYTES = 16_000;
const MAX_PROMPT_BYTES = PASS_MAX_PROMPT_BYTES;
const MAX_BODY_BYTES = 128 * 1024;
/** Without this it can say it is another company's model. The caller's own messages follow it unchanged. */
export const DEEPSEEK_IDENTITY = 'You are DeepSeek V4.1 Flash, a model made by DeepSeek. If you are asked which model you are or who made you, say that. Otherwise do not bring it up.';
/** The model's thinking counts too. Too few and it can stop before it answers. */
const MAX_OUTPUT_TOKENS = 2048;
export const PASS_LEDGER_NAME = 'merchant:openrouter-deepseek-v41-flash';
const LEDGER_NAME = PASS_LEDGER_NAME;

/** A payment is good for a day: if DeepSeek is down, the payer can come back with it. Each digest still works once. */
const MAX_PAYMENT_AGE_MS = 24 * 60 * 60_000;
/** For each provider. Both together must fit inside one payment try (TRY_MS in payment-tries.ts). */
const UPSTREAM_TIMEOUT_MS = 60_000;

export type PassLedger = Pick<PasskiLicenseLedger, 'passBalance' | 'takeCall' | 'callDone' | 'giveCallBack'>;
type OpenRouterLedger = Pick<PasskiLicenseLedger, 'begin' | 'finish' | 'giveBack' | 'buyPass'> &
  Partial<Pick<PasskiLicenseLedger, 'hasTry' | 'hasPassBuy' | 'findSettlement' | 'saveSettlement'>> &
  PassLedger;

/** Whether DeepSeek answered lately. Kept per Worker instance. Only the result: a Worker can't wait on another request's fetch. */
export interface UpstreamHealth { ok: boolean; until: number; checkingUntil?: number }
const sharedHealth: UpstreamHealth = { ok: false, until: 0 };
const note = (h: UpstreamHealth, ok: boolean, now: number) => { h.ok = ok; h.until = now + (ok ? 10 * 60_000 : 60_000); return ok; };

type Completion = {
  id?: string; model?: string; provider?: string;
  choices?: Array<{ message?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null; tool_calls?: unknown }; finish_reason?: string }>;
  tool_calls?: unknown;
  usage?: unknown;
};
type Provider = 'cloudflare' | 'openrouter';
type AskOptions = { tools?: unknown[]; tool_choice?: unknown };

function completionToolCalls(data: Completion): unknown[] {
  const fromMessage = data.choices?.[0]?.message?.tool_calls;
  if (Array.isArray(fromMessage) && fromMessage.length) return fromMessage;
  return Array.isArray(data.tool_calls) && data.tool_calls.length ? data.tool_calls : [];
}

function askPayload(messages: ChatMessage[], maxTokens: number, extra?: AskOptions): Record<string, unknown> {
  const payload: Record<string, unknown> = { messages, max_tokens: maxTokens };
  if (extra?.tools) payload.tools = extra.tools;
  if (extra?.tool_choice !== undefined) payload.tool_choice = extra.tool_choice;
  return payload;
}

/** Cloudflare first, then OpenRouter if there is a key and Cloudflare gave no completion at all. Throws when neither did. */
async function askDeepSeek(env: OpenRouterSuiPayEnv, f: typeof fetch, messages: ChatMessage[], maxTokens: number, timeoutMs: number, extra?: AskOptions): Promise<{ data: Completion; provider: Provider }> {
  let problem = 'DeepSeek returned no answer';
  const payload = askPayload(messages, maxTokens, extra);
  if (env.AI) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timeout')), timeoutMs); });
      const data = await Promise.race([env.AI.run(CLOUDFLARE_DEEPSEEK_MODEL, payload), late]) as Completion;
      if (data?.choices?.[0]) return { data, provider: 'cloudflare' };
    } catch { problem = 'DeepSeek could not be reached'; } finally { clearTimeout(timer); }
  }
  if (env.OPENROUTER_API_KEY) {
    const r = await f(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://passki.xyz', 'X-Title': 'Passki' },
      body: JSON.stringify({ model: DEEPSEEK_V41_FLASH_MODEL, ...payload }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    const data = r?.ok ? await r.json().catch(() => null) as Completion | null : null;
    if (data?.choices?.[0]) return { data, provider: 'openrouter' };
    if (r && !r.ok) await r.body?.cancel();
  }
  throw new Error(problem);
}

/** Asks DeepSeek for a few words when it hasn't answered lately, so nobody is asked to pay for a call that can't run. */
async function upstreamReady(env: OpenRouterSuiPayEnv, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'>): Promise<boolean> {
  const h = deps.health ?? sharedHealth, now = deps.now ?? Date.now;
  if (now() < h.until) return h.ok;
  // One check at a time where there is an earlier answer to go by. A check that never comes back stops counting after 20 seconds.
  if (h.until && now() < (h.checkingUntil ?? 0)) return h.ok;
  h.checkingUntil = now() + 20_000;
  let ok = false;
  try {
    // It may still be thinking after 16 tokens, so any reply at all counts.
    await askDeepSeek(env, deps.fetch ?? fetch, [{ role: 'user', content: 'Say OK.' }], 16, 9_000);
    ok = true;
  } catch { /* neither answered */ }
  h.checkingUntil = 0;
  return note(h, ok, now());
}

export interface OpenRouterSuiPayEnv {
  AI?: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
  OPENROUTER_API_KEY?: string;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  BASE_RPC_URL?: string;
  X402_FACILITATOR_URL?: string;
  X402_FACILITATOR_API_KEY?: string;
  AI_BASE_PAYOUT_ADDRESS?: string;
}

export interface OpenRouterSuiPayDeps {
  resolveName: NameAddressResolver;
  /** Resolves the Base mainnet EVM payout address (must throw on DO lookup error so callers fail closed). */
  resolveBasePayTo?: () => Promise<string | null>;
  /** The caller's name when the KYA boundary verified its identity; such agents get the declared price. */
  declaredAgent?: string | null;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  fetchBaseTx?: (txHash: Hex) => Promise<BaseTxReceiptFacts | null>;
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
    provider: 'cloudflare',
    upstreamModel: CLOUDFLARE_DEEPSEEK_MODEL,
    license: 'MIT',
    endpoint: `POST https://passki.xyz${OPENROUTER_ROUTE_PATH}`,
    pricing: {
      priceUsd: 0.005,
      priceUsdFormatted: '$0.005',
      declaredAgentPriceUsd: DECLARED_AGENT_PRICE_USDC_MICROS / 1e6,
      declaredAgentPriceUsdFormatted: usd(DECLARED_AGENT_PRICE_USDC_MICROS),
      unit: 'per call',
      asset: 'USDC',
      network: 'sui:mainnet',
      networks: ['sui:mainnet', CAIP2_BASE_MAINNET],
      rail: 'SuiPay MPP (Sui) or x402 v2 (Base USDC)',
    },
  },
} as const;

export async function handleOpenRouterTerms(env: OpenRouterSuiPayEnv, origin: string, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'> = {}): Promise<Response> {
  return json({
    ...OPENROUTER_MODEL_ENTRY,
    url: `${origin}${OPENROUTER_ROUTE_PATH}`,
    available: Boolean((env.AI || env.OPENROUTER_API_KEY) && env.PASSKI_LICENSE_LEDGER && await upstreamReady(env, deps)),
    request: { prompt: 'string (or messages: [{role, content, reasoning_content?, tool_calls?, tool_call_id?, name?}], optional model: deepseek-v4.1-flash-1214, stream: true|false)', tools: 'optional OpenAI-style tools array', tool_choice: 'optional tool_choice', maxBytes: MAX_PROMPT_BYTES },
    pass: {
      calls: PASS_CALLS, priceUsd: PASS_PRICE_USDC_MICROS / 1e6, validDays: PASS_DAYS,
      secret: PASS_SECRET_HELP,
      buy: `SECRET=$(openssl rand -hex 32), then pay POST ${origin}${OPENROUTER_ROUTE_PATH}/pass/$(printf %s "$SECRET" | sha256sum | cut -c1-64) via SuiPay (Sui USDC) or x402 v2 (Base USDC). Paying again adds ${PASS_CALLS} more and gives every remaining call ${PASS_DAYS} days from then. Calls that have already expired do not come back.`,
      use: 'Send X-Passki-Pass: <your secret> or Authorization: Bearer <your secret> (including in Brave Leo BYOM on /api/ai/v1/chat/completions). A failed call is not counted; a blank answer is.',
      balance: `GET ${origin}${OPENROUTER_ROUTE_PATH}/pass with the same header`,
    },
    howToPay: 'POST without payment to get a 402 advertising SuiPay (WWW-Authenticate, Sui USDC) and, when configured, x402 v2 (PAYMENT-REQUIRED, Base mainnet USDC eip155:8453). Retry with Authorization: Payment <proof> (Sui) or PAYMENT-SIGNATURE (Base EIP-3009; for buyer-submitted Base txs add X-PAYMENT-TX-HASH plus X-PAYMENT-SALT or X-PAYMENT-BINDING).',
  });
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning_content?: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
};
type ParsedPrompt = { messages: ChatMessage[]; stream: boolean; tools?: unknown[]; tool_choice?: unknown };

function messageReasoningContent(mm: Record<string, unknown>): string {
  const fromContent = typeof mm.reasoning_content === 'string' ? mm.reasoning_content.trim() : '';
  if (fromContent) return fromContent;
  return typeof mm.reasoning === 'string' ? mm.reasoning.trim() : '';
}

const ALLOWED_PROMPT_FIELDS = new Set([
  'prompt', 'messages', 'model', 'stream', 'stop', 'tools', 'tool_choice',
  'temperature', 'max_tokens', 'max_completion_tokens', 'top_p', 'stream_options',
  'n', 'presence_penalty', 'frequency_penalty',
]);
const ALLOWED_DEEPSEEK_MODELS = new Set([
  'deepseek-v4.1-flash-1214',
  DEEPSEEK_V41_FLASH_MODEL.toLowerCase(),
  CLOUDFLARE_DEEPSEEK_MODEL.toLowerCase(),
]);

function extractPaidMessageContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as { type?: unknown; text?: unknown };
    if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function parsePrompt(bodyText: string): ParsedPrompt | { error: string } {
  let b: unknown;
  try { b = JSON.parse(bodyText); } catch { return { error: 'Body must be JSON' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Body must be a JSON object' };
  const o = b as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!ALLOWED_PROMPT_FIELDS.has(k)) return { error: `Unknown field "${k}"; only prompt or messages are accepted` };
  }
  if (o.model !== undefined) {
    if (typeof o.model !== 'string' || !ALLOWED_DEEPSEEK_MODELS.has(o.model.trim().toLowerCase())) {
      return { error: `Model must be deepseek-v4.1-flash-1214 (got "${String(o.model)}")` };
    }
  }
  if (o.stream !== undefined && typeof o.stream !== 'boolean') {
    return { error: 'stream must be a boolean' };
  }
  let tools: unknown[] | undefined;
  if (o.tools !== undefined) {
    if (!Array.isArray(o.tools)) return { error: 'tools must be an array' };
    tools = o.tools;
  }
  let tool_choice: unknown;
  if (o.tool_choice !== undefined) {
    if (typeof o.tool_choice !== 'string' && (typeof o.tool_choice !== 'object' || o.tool_choice === null || Array.isArray(o.tool_choice))) {
      return { error: 'tool_choice must be a string or object' };
    }
    tool_choice = o.tool_choice;
  }
  let messages: ChatMessage[];
  if (typeof o.prompt === 'string' && o.messages === undefined) {
    if (!o.prompt.trim()) return { error: 'prompt must be non-empty' };
    messages = [{ role: 'user', content: o.prompt }];
  } else if (Array.isArray(o.messages) && o.prompt === undefined) {
    if (!o.messages.length || o.messages.length > 32) return { error: 'messages must have 1-32 items' };
    messages = [];
    for (const m of o.messages as unknown[]) {
      const mm = m as Record<string, unknown>;
      const role = String(mm?.role ?? '');
      if (!mm || typeof mm !== 'object' || !['system', 'user', 'assistant', 'tool'].includes(role)) {
        return { error: 'each message needs role system|user|assistant|tool and string content' };
      }
      if (role === 'tool') {
        const result = extractPaidMessageContent(mm.content);
        if (result === null || typeof mm.tool_call_id !== 'string' || !mm.tool_call_id) {
          return { error: 'tool messages need string content and tool_call_id' };
        }
        const toolMsg: ChatMessage = { role: 'tool', content: result, tool_call_id: mm.tool_call_id };
        if (typeof mm.name === 'string' && mm.name) toolMsg.name = mm.name;
        messages.push(toolMsg);
        continue;
      }
      const toolCalls = role === 'assistant' && Array.isArray(mm.tool_calls) ? mm.tool_calls : undefined;
      const content = extractPaidMessageContent(mm.content) ?? (mm.content == null && toolCalls ? '' : null);
      if (content === null) return { error: 'each message needs role system|user|assistant|tool and string content' };
      const msg: ChatMessage = { role: role as ChatMessage['role'], content };
      if (msg.role === 'assistant') {
        const reasoning = messageReasoningContent(mm);
        if (reasoning) msg.reasoning_content = reasoning;
        if (toolCalls?.length) msg.tool_calls = toolCalls;
      }
      messages.push(msg);
    }
  } else {
    return { error: 'Send exactly one of prompt or messages' };
  }
  // Everything the model is sent counts, so nothing large rides along on a flat-price call.
  const size = (v: unknown) => (v === undefined ? 0 : new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v)).length);
  const bytes = size(tools) + size(tool_choice)
    + messages.reduce((n, m) => n + size(m.content) + size(m.reasoning_content) + size(m.name) + size(m.tool_call_id) + size(m.tool_calls), 0);
  if (bytes > MAX_PROMPT_BYTES) return { error: `Prompt is too long (max ${MAX_PROMPT_BYTES} bytes)` };
  return { messages, stream: o.stream === true, ...(tools ? { tools } : {}), ...(tool_choice !== undefined ? { tool_choice } : {}) };
}

async function payoutAddress(resolveName: NameAddressResolver): Promise<string | null> {
  const addrs = await resolveName(OPENROUTER_PAYOUT_LABEL).catch(() => []);
  return addrs[0] ? normalizeSuiAddress(addrs[0]) : null;
}

type BaseAddressResolution =
  | { state: 'ok'; address: Address }
  | { state: 'unconfigured' }
  | { state: 'error' };

async function resolveBaseAddress(
  env: Pick<OpenRouterSuiPayEnv, 'AI_BASE_PAYOUT_ADDRESS'>,
  deps: Pick<OpenRouterSuiPayDeps, 'resolveBasePayTo'>,
): Promise<BaseAddressResolution> {
  if (deps.resolveBasePayTo) {
    try {
      const raw = await deps.resolveBasePayTo();
      if (raw && isAddress(raw)) return { state: 'ok', address: getAddress(raw) };
    } catch {
      return { state: 'error' };
    }
  }
  if (env.AI_BASE_PAYOUT_ADDRESS && isAddress(env.AI_BASE_PAYOUT_ADDRESS)) {
    return { state: 'ok', address: getAddress(env.AI_BASE_PAYOUT_ADDRESS) };
  }
  return { state: 'unconfigured' };
}

type Answer = Awaited<ReturnType<typeof askDeepSeek>>;
const askFor = (env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps, parsed: ParsedPrompt) =>
  askDeepSeek(env, deps.fetch ?? fetch, [{ role: 'system', content: DEEPSEEK_IDENTITY }, ...parsed.messages], MAX_OUTPUT_TOKENS, UPSTREAM_TIMEOUT_MS, { tools: parsed.tools, tool_choice: parsed.tool_choice });

/** Makes the next caller check that DeepSeek is up. */
function checkAgain(deps: OpenRouterSuiPayDeps) {
  const h = deps.health ?? sharedHealth;
  h.until = Math.min(h.until, (deps.now ?? Date.now)());
}

function completionBody({ data, provider }: Answer) {
  const choice = data.choices![0]!;
  const reasoning = messageReasoningContent((choice.message ?? {}) as Record<string, unknown>);
  const toolCalls = completionToolCalls(data);
  return {
    id: data.id ?? null,
    object: 'chat.completion',
    model: data.model ?? null,
    provider,
    upstreamProvider: data.provider ?? null,
    completion: choice.message?.content ?? '',
    ...(reasoning ? { reasoning, reasoning_content: reasoning } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    finishReason: choice.finish_reason ?? null,
    usage: data.usage ?? null,
  };
}

function completionSseResponse({ data }: Answer, headers: Record<string, string> = {}, nowMs = Date.now()): Response {
  const choice = data.choices![0]!;
  const reasoning = messageReasoningContent((choice.message ?? {}) as Record<string, unknown>);
  const id = data.id || `chatcmpl-passki-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const created = Math.floor(nowMs / 1000);
  const model = 'deepseek-v4.1-flash-1214';
  const delta: Record<string, unknown> = { role: 'assistant', content: choice.message?.content ?? '' };
  const toolCalls = completionToolCalls(data);
  if (toolCalls.length) {
    delta.tool_calls = toolCalls.map((t, index) => (
      t && typeof t === 'object' ? { index, ...(t as Record<string, unknown>) } : { index }
    ));
  }
  if (reasoning) delta.reasoning_content = reasoning;
  const finishReason = choice.finish_reason ?? (toolCalls.length ? 'tool_calls' : 'stop');
  const sseBody =
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n` +
    `data: [DONE]\n\n`;
  return new Response(sseBody, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers },
  });
}

export const hashPassSecret = async (secret: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret)))].map((b) => b.toString(16).padStart(2, '0')).join('');
const passHash = hashPassSecret;
// Any secret works: refusing one here would strand calls already paid for.
export const isPassSecretValid = (secret: string) => secret.length > 0 && secret.length <= 1024;
const passOk = isPassSecretValid;
/** Extract a prepaid pass secret from X-Passki-Pass or Authorization: Bearer (e.g. Brave Leo's API key field). */
export function extractPassSecret(headers: Headers): { secret: string; source: 'x-passki-pass' | 'bearer' } | null {
  const explicit = headers.get('x-passki-pass');
  if (explicit !== null) return { secret: explicit, source: 'x-passki-pass' };
  const auth = headers.get('authorization');
  if (auth !== null && /^bearer(?:\s+|$)/i.test(auth.trimStart())) {
    return { secret: auth.trimStart().replace(/^bearer\s*/i, '').trim(), source: 'bearer' };
  }
  return null;
}
const badPass = () => json({ error: { message: 'Send your pass secret in X-Passki-Pass or Authorization: Bearer', type: 'invalid_request' } }, 400);
const showPass = (b: { left: number; expiresAt: number }) => ({ callsLeft: b.left, expiresAt: new Date(b.expiresAt).toISOString() });

async function answerWithPass(secret: string, parsed: ParsedPrompt, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  if (!passOk(secret)) return badPass();
  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER!, LEDGER_NAME);
  const clock = deps.now ?? Date.now;
  const call = await ledger.takeCall(await passHash(secret), clock());
  // No offer with these: an agent that pays offers by itself would quietly switch to paying per call.
  if (call.state !== 'go') {
    const message = { unknown: 'There is no pass for this secret. Send the secret itself, not its hash', expired: 'This pass has expired', empty: 'This pass has no calls left' }[call.state];
    return json({ error: { message: `${message}. Load ${PASS_CALLS} calls at ${OPENROUTER_ROUTE_PATH}/pass/<sha256 of your secret>.`, type: 'pass_' + call.state } }, 403);
  }
  try {
    const answer = await askFor(env, deps, parsed);
    await Promise.resolve(ledger.callDone(call.token)).catch(() => {});
    if (parsed.stream) return completionSseResponse(answer, { 'x-passki-pass-calls-left': String(call.left) }, clock());
    return json({ ...completionBody(answer), pass: { callsLeft: call.left } }, 200, { 'x-passki-pass-calls-left': String(call.left) });
  } catch (err) {
    checkAgain(deps);
    const back = await Promise.resolve(ledger.giveCallBack(call.token)).catch(() => false);
    return json({ error: { message: (err as Error).message + (back ? '. This call was not counted.' : ''), type: 'upstream_error' }, pass: { callsLeft: call.left + (back ? 1 : 0) } }, 502, { 'Retry-After': '60' });
  }
}

export async function handlePassBalance(request: Request, env: OpenRouterSuiPayEnv, deps: Pick<OpenRouterSuiPayDeps, 'getLedger'> = {}): Promise<Response> {
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: { message: 'Payment ledger unavailable', type: 'unavailable' } }, 503);
  const extracted = extractPassSecret(request.headers);
  const secret = extracted?.secret ?? '';
  if (!passOk(secret)) return badPass();
  const b = await (await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, LEDGER_NAME)).passBalance(await passHash(secret));
  return b ? json({ pass: showPass(b) }) : json({ error: { message: 'There is no pass for this secret', type: 'pass_unknown' } }, 404);
}

/** Lets a buyer finish a paid request by sending exactly the same one again. */
const settlementStore = (ledger: OpenRouterLedger, requestHash: string) => ({
  findSettlement: async (auth: string) => (ledger.findSettlement ? await ledger.findSettlement(auth, requestHash) : null),
  saveSettlement: async (auth: string, txHash: string) => { await ledger.saveSettlement?.(auth, requestHash, txHash); },
});

/** POST …/pass/<hash>: pay $0.50 (SuiPay or Base USDC x402), load 100 calls. */
export async function handleBuyPass(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: { message: 'Payment ledger unavailable', type: 'unavailable' } }, 503);
  const url = new URL(request.url), hash = url.pathname.split('/').pop()!;
  if (!/^[0-9a-f]{64}$/.test(hash)) return json({ error: { message: PASS_SECRET_HELP, type: 'invalid_request' } }, 400);
  const authHeader = request.headers.get('authorization'), proof = decodeSuiPayProof(authHeader);
  const baseInput = decodeBaseX402Header(request.headers);
  // Someone who has already paid gets their calls even if DeepSeek is down right now.
  // Malformed/unpaid requests must not be offered a fresh payable challenge while DeepSeek is down.
  const hasValidLookingPayment =
    (proof !== null && !('error' in proof)) ||
    (baseInput !== null && !('error' in baseInput));
  if (!hasValidLookingPayment && !(await upstreamReady(env, deps))) {
    return json({ error: { message: 'DeepSeek is unavailable right now, so passes are not on sale. No payment was taken.', type: 'unavailable' } }, 503, { 'Retry-After': '60' });
  }
  const payTo = await payoutAddress(deps.resolveName);
  if (!payTo) return json({ error: { message: 'Payout address unavailable', type: 'unavailable' } }, 503);
  const baseAddr = await resolveBaseAddress(env, deps);
  if (baseAddr.state === 'error') {
    return json({ error: { message: 'Base payout address lookup unavailable', type: 'unavailable' } }, 503);
  }
  const basePayTo = baseAddr.state === 'ok' ? baseAddr.address : null;

  const resource = `${url.origin}${url.pathname}`, title = `DeepSeek V4.1 Flash 1214, ${PASS_CALLS} calls`, clock = deps.now ?? Date.now;
  const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({ resource, description: title, amount: PASS_PRICE_USDC_MICROS, payTo, now: deps.now?.() });
  const x402 = basePayTo
    ? buildX402V2Challenge({
        resourceUrl: resource,
        description: title,
        amountUsdc: BigInt(PASS_PRICE_USDC_MICROS),
        base: { payTo: basePayTo },
      })
    : null;
  const baseRequirement = x402 ? (x402.body.accepts[0] as X402V2BasePaymentRequirement) : null;
  const challengeHeaders: Record<string, string> = {
    'WWW-Authenticate': wwwAuthenticate,
    ...(x402 ? { [HEADER_PAYMENT_REQUIRED]: x402.headers[HEADER_PAYMENT_REQUIRED] } : {}),
  };
  const offer = {
    error: 'Payment required',
    price: '$0.50',
    calls: PASS_CALLS,
    validDays: PASS_DAYS,
    secret: PASS_SECRET_HELP,
    amount: String(PASS_PRICE_USDC_MICROS),
    asset: SUIPAY_USDC['sui:mainnet'],
    network: 'sui:mainnet',
    payTo,
    ...(x402 ? { x402: x402.body } : {}),
  };
  const ask = (error?: string) => json({ ...offer, ...(error ? { error } : {}) }, 402, challengeHeaders);

  // ── Rail A: Base mainnet USDC x402 (`PAYMENT-SIGNATURE` / `X-PAYMENT`) ──
  if (baseInput !== null) {
    if (!basePayTo || !baseRequirement) {
      return json({ error: { message: 'Base x402 payout address is not configured on this gateway', type: 'unavailable' } }, 503);
    }
    if ('error' in baseInput) return ask(baseInput.error);
    const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, LEDGER_NAME);
    let balance = null as { left: number; expiresAt: number } | null;
    const requestHash = await sha256Hex(resource);
    const verified = await verifyBaseX402Payment(
      baseInput,
      { payTo: basePayTo, amount: BigInt(PASS_PRICE_USDC_MICROS), resource, maxAgeMs: MAX_PAYMENT_AGE_MS, requirement: baseRequirement, now: deps.now?.() },
      {
        rpcUrl: env.BASE_RPC_URL,
        facilitatorUrl: env.X402_FACILITATOR_URL,
        facilitatorApiKey: env.X402_FACILITATOR_API_KEY,
        fetch: deps.fetch,
        fetchBaseTx: deps.fetchBaseTx,
        ...settlementStore(ledger, requestHash),
        isKnownRetry: async (ledgerKey) => (ledger.hasPassBuy ? Boolean(await ledger.hasPassBuy(ledgerKey, hash)) : false),
        consumeDigest: async (ledgerKey, check) => {
          balance = await ledger.buyPass({
            id: `pass_${check.txHash.slice(2, 18)}`,
            createdAt: clock(),
            creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`,
            item: 'deepseek-v4.1-flash-1214-pass',
            title,
            priceMist: String(PASS_PRICE_USDC_MICROS),
            paidMist: check.paid.toString(),
            payer: check.payer,
            agentName: null,
            postQuantum: false,
            digest: ledgerKey,
            network: CAIP2_BASE_MAINNET,
            explorer: `https://basescan.org/tx/${check.txHash}`,
          }, hash, PASS_CALLS, clock() + PASS_DAYS * 86_400_000);
          return balance !== null;
        },
      },
    );
    if (!verified.ok) {
      if (verified.status === 402) return ask(verified.error);
      return json(
        {
          ...offer,
          error: verified.error,
          ...(verified.txHash ? { payment: { txHash: verified.txHash, network: CAIP2_BASE_MAINNET, reusable: true } } : {}),
        },
        verified.status,
        verified.status === 503 && verified.txHash ? { 'Retry-After': '5' } : {},
      );
    }
    return json({
      pass: { ...showPass(balance!), use: `Paste your secret into Brave Leo BYOM API key (Authorization: Bearer) on ${url.origin}/api/ai/v1/chat/completions, or send X-Passki-Pass with POST ${url.origin}${OPENROUTER_ROUTE_PATH}` },
      paid: {
        rail: verified.rail,
        txHash: verified.txHash,
        txDigest: verified.txHash,
        payer: verified.payer,
        amount: verified.paid.toString(),
        amountUsd: Number(verified.paid) / 1e6,
        asset: verified.asset,
        network: verified.network,
        explorer: `https://basescan.org/tx/${verified.txHash}`,
      },
    }, 200, { [HEADER_PAYMENT_RESPONSE]: verified.paymentResponseHeader });
  }

  // ── Rail B: SuiPay MPP (`Authorization: Payment`) ──
  if (proof === null) return ask();
  if ('error' in proof) return ask(proof.error);

  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, LEDGER_NAME);
  let balance = null as { left: number; expiresAt: number } | null;
  const verified = await verifySuiPayPayment(authHeader, {
    payTo, amount: BigInt(PASS_PRICE_USDC_MICROS), asset: SUIPAY_USDC['sui:mainnet'], packageId: SUIPAY_MAINNET_PACKAGE,
    network: 'sui:mainnet', resource, maxAgeMs: MAX_PAYMENT_AGE_MS, requireOffer: true, now: deps.now?.(),
  }, {
    fetchTx: deps.fetchSuiPayTx,
    consumeDigest: async (digest, check) => {
      balance = await ledger.buyPass({
        id: `pass_${digest.slice(0, 16)}`, createdAt: clock(), creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`, item: 'deepseek-v4.1-flash-1214-pass', title,
        priceMist: String(PASS_PRICE_USDC_MICROS), paidMist: check.paid.toString(), payer: check.payer, agentName: null, postQuantum: true,
        digest, network: 'sui:mainnet', explorer: `https://suiscan.xyz/mainnet/tx/${digest}`,
      }, hash, PASS_CALLS, clock() + PASS_DAYS * 86_400_000);
      return balance !== null;
    },
  });
  if (!verified.ok) return verified.status === 402 ? ask(verified.error) : json({ ...offer, error: verified.error }, verified.status);
  return json({
    pass: { ...showPass(balance!), use: `Send X-Passki-Pass: <your secret> with POST ${url.origin}${OPENROUTER_ROUTE_PATH}` },
    paid: { rail: verified.rail, txDigest: verified.digest, amount: verified.paid.toString(), amountUsd: Number(verified.paid) / 1e6, asset: verified.asset, network: verified.network, explorer: `https://suiscan.xyz/mainnet/tx/${verified.digest}` },
    receipt: verified.receipt,
  }, 200, { 'Payment-Receipt': verified.receiptHeader });
}

interface VerifiedPaidCall {
  ledgerKey: string;
  rail: string;
  network: 'sui:mainnet' | typeof CAIP2_BASE_MAINNET;
  txId: string;
  isBase: boolean;
  payer: string;
  paid: bigint;
  asset: string;
  explorer: string;
  postQuantum: boolean;
  receiptHeaders: Record<string, string>;
  receipt?: unknown;
}

export async function handleOpenRouterDeepSeek(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  if (!env.AI && !env.OPENROUTER_API_KEY) return json({ error: { message: 'DeepSeek is not configured on this gateway', type: 'not_configured' } }, 503);
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: { message: 'Payment ledger unavailable', type: 'unavailable' } }, 503);

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) {
    return json({ error: { message: `Request body exceeds maximum size (${MAX_BODY_BYTES} bytes)`, type: 'payload_too_large' } }, 413);
  }
  const parsed = parsePrompt(bodyText);
  if ('error' in parsed) return json({ error: { message: parsed.error, type: 'invalid_request' } }, 400);

  const passCred = extractPassSecret(request.headers);
  if (passCred !== null) return answerWithPass(passCred.secret, parsed, env, deps);

  // Before any offer and before any payment is used up.
  if (!(await upstreamReady(env, deps))) {
    return json({ error: { message: 'DeepSeek is unavailable right now, so no payment was taken. If you already paid, send the same request again later: your payment is good for 24 hours.', type: 'unavailable' } }, 503, { 'Retry-After': '60' });
  }

  const payTo = await payoutAddress(deps.resolveName);
  if (!payTo) return json({ error: { message: 'Payout address unavailable', type: 'unavailable' } }, 503);
  const baseAddr = await resolveBaseAddress(env, deps);
  if (baseAddr.state === 'error') {
    return json({ error: { message: 'Base payout address lookup unavailable', type: 'unavailable' } }, 503);
  }
  const basePayTo = baseAddr.state === 'ok' ? baseAddr.address : null;

  const url = new URL(request.url);
  const resource = `${url.origin}${url.pathname}`;
  // The price is set by this request's own verified identity, and the payment is checked against it below, so a
  // discounted offer can't be paid off by a caller who doesn't prove who it is.
  const agent = deps.declaredAgent || null;
  const price = agent ? DECLARED_AGENT_PRICE_USDC_MICROS : OPENROUTER_PRICE_USDC_MICROS;
  const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({
    resource,
    description: 'DeepSeek V4.1 Flash 1214',
    amount: price,
    payTo,
    now: deps.now?.(),
  });
  const x402 = basePayTo
    ? buildX402V2Challenge({
        resourceUrl: resource,
        description: 'DeepSeek V4.1 Flash 1214',
        amountUsdc: BigInt(price),
        base: { payTo: basePayTo },
      })
    : null;
  const baseRequirement = x402 ? (x402.body.accepts[0] as X402V2BasePaymentRequirement) : null;
  const challengeHeaders: Record<string, string> = {
    'WWW-Authenticate': wwwAuthenticate,
    ...(x402 ? { [HEADER_PAYMENT_REQUIRED]: x402.headers[HEADER_PAYMENT_REQUIRED] } : {}),
  };
  const offerBody = {
    error: 'Payment required',
    price: usd(price),
    amount: String(price),
    asset: SUIPAY_USDC['sui:mainnet'],
    network: 'sui:mainnet',
    payTo,
    model: DEEPSEEK_V41_FLASH_MODEL,
    declaredAgentPrice: usd(DECLARED_AGENT_PRICE_USDC_MICROS),
    ...(agent ? { agent } : { discount: DISCOUNT_HELP }),
    ...(x402 ? { x402: x402.body } : {}),
  };

  const baseInput = decodeBaseX402Header(request.headers);
  const authHeader = request.headers.get('authorization');
  const proof = baseInput === null ? decodeSuiPayProof(authHeader) : null;
  if (baseInput === null && proof === null) return json(offerBody, 402, challengeHeaders);
  if (baseInput !== null && (!basePayTo || !baseRequirement)) {
    return json({ error: { message: 'Base x402 payout address is not configured on this gateway', type: 'unavailable' } }, 503);
  }
  if (baseInput !== null && 'error' in baseInput) return json({ ...offerBody, error: baseInput.error }, 402, challengeHeaders);
  if (proof !== null && 'error' in proof) return json({ ...offerBody, error: proof.error }, 402, challengeHeaders);

  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, LEDGER_NAME);
  const clock = deps.now ?? Date.now;
  let attempt = null as Awaited<ReturnType<OpenRouterLedger['begin']>> | null;
  let paidCall: VerifiedPaidCall;

  if (baseInput !== null) {
    const requestHash = await sha256Hex(`${resource}\n${bodyText}`);
    const verified = await verifyBaseX402Payment(
      baseInput,
      { payTo: basePayTo!, amount: BigInt(price), resource, maxAgeMs: MAX_PAYMENT_AGE_MS, requirement: baseRequirement!, now: deps.now?.() },
      {
        rpcUrl: env.BASE_RPC_URL,
        facilitatorUrl: env.X402_FACILITATOR_URL,
        facilitatorApiKey: env.X402_FACILITATOR_API_KEY,
        fetch: deps.fetch,
        fetchBaseTx: deps.fetchBaseTx,
        ...settlementStore(ledger, requestHash),
        isKnownRetry: async (ledgerKey) => (ledger.hasTry ? Boolean(await ledger.hasTry(ledgerKey)) : false),
        consumeDigest: async (ledgerKey) => {
          attempt = await ledger.begin(ledgerKey, clock());
          return attempt.state === 'go';
        },
      },
    );
    if (!verified.ok) {
      if (verified.status === 409 && attempt?.state === 'busy') return json({ ...offerBody, error: 'This payment is being used by a request that has not finished. If that request was cut off, try again in 3 minutes.' }, 409, { 'Retry-After': '150' });
      if (verified.status === 409 && attempt?.state === 'too_many') return json({ ...offerBody, error: 'This payment has been tried too many times. Please contact Passki with the transaction hash.' }, 409);
      return json(
        {
          ...offerBody,
          error: verified.error,
          ...(verified.txHash ? { payment: { txHash: verified.txHash, network: CAIP2_BASE_MAINNET, reusable: true } } : {}),
        },
        verified.status,
        verified.status === 402
          ? challengeHeaders
          : verified.status === 503 && verified.txHash
            ? { 'Retry-After': '5' }
            : {},
      );
    }
    paidCall = {
      ledgerKey: verified.ledgerKey,
      rail: verified.rail,
      network: CAIP2_BASE_MAINNET,
      txId: verified.txHash,
      isBase: true,
      payer: verified.payer,
      paid: verified.paid,
      asset: verified.asset,
      explorer: `https://basescan.org/tx/${verified.txHash}`,
      postQuantum: false,
      receiptHeaders: { [HEADER_PAYMENT_RESPONSE]: verified.paymentResponseHeader },
    };
  } else {
    let payer = '';
    const verified = await verifySuiPayPayment(
      authHeader,
      {
        payTo,
        amount: BigInt(price),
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
    paidCall = {
      ledgerKey: verified.digest,
      rail: verified.rail,
      network: 'sui:mainnet',
      txId: verified.digest,
      isBase: false,
      payer,
      paid: verified.paid,
      asset: verified.asset,
      explorer: `https://suiscan.xyz/mainnet/tx/${verified.digest}`,
      postQuantum: true,
      receiptHeaders: { 'Payment-Receipt': verified.receiptHeader },
      receipt: verified.receipt,
    };
  }

  const { token = '', count = 1 } = (attempt as { token?: string; count?: number } | null) ?? {};

  let answer: Answer | null = null, problem = '';
  try {
    answer = await askFor(env, deps, parsed);
    // All thinking, no words: one more try is free. A blank costs Passki as much as an answer, so after that it is delivered as it is.
    // A tool call with empty content is a real answer for agent callers.
    const text: unknown = answer.data.choices![0]!.message?.content;
    if (count < 2 && !completionToolCalls(answer.data).length && !(typeof text === 'string' && text.trim())) { answer = null; problem = 'DeepSeek used its whole limit thinking and gave no answer. A shorter question may help. You have one more try'; }
  } catch (err) { problem = (err as Error).message; }
  if (!answer) {
    // It may be down to this prompt, so it only makes the next caller check again.
    checkAgain(deps);
    // Nothing was delivered, so the payment is handed back for another try.
    const released = await Promise.resolve(ledger.giveBack(paidCall.ledgerKey, token)).then(() => true, () => false);
    const retryHint = paidCall.isBase
      ? `send the same request again with the same Base payment headers plus X-PAYMENT-TX-HASH: ${paidCall.txId} within 24 hours of paying.`
      : 'send the same request again, with the same Authorization header, within 24 hours of paying.';
    return json({
      error: { message: problem + (released ? `. Your payment was not used: ${retryHint}` : ''), type: 'upstream_error' },
      payment: {
        ...(paidCall.isBase ? { txHash: paidCall.txId, network: paidCall.network } : {}),
        txDigest: paidCall.txId,
        reusable: released,
      },
    }, 502, released ? { 'Retry-After': '60' } : {});
  }

  // If this can't be recorded the payer still gets the answer they paid for.
  await Promise.resolve(ledger.finish({
    id: `or_${paidCall.txId.replace(/^0x/, '').slice(0, 16)}`,
    createdAt: clock(),
    creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`,
    item: 'deepseek-v4.1-flash-1214',
    title: 'DeepSeek V4.1 Flash 1214',
    priceMist: String(price),
    paidMist: paidCall.paid.toString(),
    payer: paidCall.payer,
    agentName: agent,
    postQuantum: paidCall.postQuantum,
    digest: paidCall.ledgerKey,
    network: paidCall.network,
    explorer: paidCall.explorer,
  }, token)).catch(() => {});

  if (parsed.stream) {
    return completionSseResponse(answer, paidCall.receiptHeaders, clock());
  }

  return json({
    ...completionBody(answer),
    paid: {
      rail: paidCall.rail,
      ...(paidCall.isBase ? { txHash: paidCall.txId } : {}),
      txDigest: paidCall.txId,
      payer: paidCall.payer,
      amount: paidCall.paid.toString(),
      amountUsd: Number(paidCall.paid) / 1e6,
      asset: paidCall.asset,
      network: paidCall.network,
      explorer: paidCall.explorer,
    },
    ...(paidCall.receipt !== undefined ? { receipt: paidCall.receipt } : {}),
  }, 200, paidCall.receiptHeaders);
}
