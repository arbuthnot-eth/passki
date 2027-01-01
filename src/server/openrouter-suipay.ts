/**
 * Paid SuiPay / x402 AI rail. Cloudflare Workers AI is primary for open-weight models, with OpenRouter as fallback where a slug exists. Frontier models run on OpenRouter.
 *
 *   GET  /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — terms (price, model, how to pay)
 *   POST /api/ai/v1/openrouter/deepseek-v4.1-flash-1214  — body { prompt } or { messages }
 *   GET/POST /api/ai/v1/openrouter/chat/completions     — paid switcher; body.model selects the paid model
 *   GET/POST /api/ai/v1/openrouter/:model               — one registered paid slug or alias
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
import { withPasskiFacts } from './passki-facts.js';
import { recordUsage, usdcMicrosToUsd, type UsageDataset } from './usage-stat.js';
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
import {
  attachGroundingToResponse,
  groundWithBraveSearch,
  injectGroundingMessage,
  parseWebSearchOption,
  withRefundNote,
  type GroundingResult,
  type WebSearchOption,
} from './brave-ai-grounding.js';

export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
/** Zero-cost key metadata. Health checks use this instead of a paid completion probe. */
export const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
export const DEEPSEEK_V41_FLASH_MODEL = 'deepseek/deepseek-v4.1-flash-1214';
/** The same model on Workers AI, billed to the Cloudflare account Passki already runs on. */
export const CLOUDFLARE_DEEPSEEK_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';
export const OPENROUTER_ROUTE_PATH = '/api/ai/v1/openrouter/deepseek-v4.1-flash-1214';
export const PAID_SWITCHER_PATH = '/api/ai/v1/openrouter/chat/completions';
export const DEFAULT_PAID_MODEL_ID = 'deepseek-v4.1-flash-1214';
/** $0.005 USDC per call (6 decimals), same as Sui Agent Payments' $0.005 AI calls. */
export const OPENROUTER_PRICE_USDC_MICROS = 5_000;
/** $0.004 for an agent that proves who it is (a verified Passki KYA identity): declaring is rewarded, not required. */
export const DECLARED_AGENT_PRICE_USDC_MICROS = 4_000;
const usd = (micros: number) => '$' + String(micros / 1e6);
/** Told to anonymous callers in every offer, so the cheaper price is easy to find. */
const discountHelp = (declaredMicros: number) =>
  'Agents that prove who they are pay ' + usd(declaredMicros) + ': sign this request with RFC 9421 (Signature + Signature-Input, tag passki-kya-v1, ML-DSA-65 key bound to your .passki.eth name), or with the X-Passki-Name / -Address / -Timestamp / -Signature headers. passki-agent fetch does this for named agents.';
const DISCOUNT_HELP = discountHelp(DECLARED_AGENT_PRICE_USDC_MICROS);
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
export const PASS_LEDGER_NAME = 'merchant:openrouter-deepseek-v41-flash';
const LEDGER_NAME = PASS_LEDGER_NAME;

export interface PaidModelSpec {
  id: string;
  name: string;
  ownedBy: string;
  license: string;
  cfModel?: string;
  openRouterModel?: string;
  aliases?: readonly string[];
  priceUsdcMicros: number;
  declaredAgentPriceUsdcMicros: number;
  maxOutputTokens: number;
  contextWindow: number;
  identity: string;
  ledgerName: string;
}

const identityFor = (name: string, maker: string) =>
  `You are ${name}, a model made by ${maker}. If you are asked which model you are or who made you, say that. Otherwise do not bring it up.`;

/** Paid SuiPay / x402 catalog. Cloudflare-primary models fall back to OpenRouter when a slug is listed. */
export const PAID_MODELS: readonly PaidModelSpec[] = [
  {
    id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', ownedBy: 'DeepSeek', license: 'MIT',
    cfModel: CLOUDFLARE_DEEPSEEK_MODEL, openRouterModel: DEEPSEEK_V41_FLASH_MODEL,
    aliases: ['deepseek-v4.1-flash', DEEPSEEK_V41_FLASH_MODEL, CLOUDFLARE_DEEPSEEK_MODEL],
    priceUsdcMicros: OPENROUTER_PRICE_USDC_MICROS, declaredAgentPriceUsdcMicros: DECLARED_AGENT_PRICE_USDC_MICROS,
    maxOutputTokens: 2048, contextWindow: 1_048_576, identity: DEEPSEEK_IDENTITY, ledgerName: PASS_LEDGER_NAME,
  },
  {
    id: 'glm-5.3', name: 'GLM-5.3', ownedBy: 'Z.ai', license: 'GLM-5.3 License',
    cfModel: '@cf/zai-org/glm-5.3', openRouterModel: 'z-ai/glm-5.3',
    aliases: ['z-ai/glm-5.3', '@cf/zai-org/glm-5.3'],
    priceUsdcMicros: 10_000, declaredAgentPriceUsdcMicros: 8_000,
    maxOutputTokens: 2048, contextWindow: 1_048_576, identity: identityFor('GLM-5.3', 'Z.ai'),
    ledgerName: 'merchant:openrouter-glm-5.3',
  },
  {
    id: 'inkling-2-small', name: 'Inkling 2 Small', ownedBy: 'Thinking Machines', license: 'Apache 2.0',
    cfModel: '@cf/thinkingmachines/inkling-2-small', openRouterModel: 'thinkingmachines/inkling-2-small',
    aliases: ['thinkingmachines/inkling-2-small', '@cf/thinkingmachines/inkling-2-small'],
    priceUsdcMicros: 10_000, declaredAgentPriceUsdcMicros: 8_000,
    maxOutputTokens: 2048, contextWindow: 1_048_576, identity: identityFor('Inkling 2 Small', 'Thinking Machines Lab'),
    ledgerName: 'merchant:openrouter-inkling-2-small',
  },
  {
    id: 'qwen3.8-27b', name: 'Qwen 3.8 27B', ownedBy: 'Alibaba Qwen', license: 'Apache 2.0',
    cfModel: '@cf/qwen/qwen3.8-27b', openRouterModel: 'qwen/qwen3.8-27b',
    aliases: ['qwen3.8', 'qwen/qwen3.8-27b', '@cf/qwen/qwen3.8-27b'],
    priceUsdcMicros: 5_000, declaredAgentPriceUsdcMicros: 4_000,
    maxOutputTokens: 2048, contextWindow: 262_144, identity: identityFor('Qwen 3.8 27B', 'Alibaba'),
    ledgerName: 'merchant:openrouter-qwen3.8-27b',
  },
  {
    id: 'gpt-oss-120b', name: 'gpt-oss-120b', ownedBy: 'OpenAI', license: 'Apache 2.0',
    cfModel: '@cf/openai/gpt-oss-120b', openRouterModel: 'openai/gpt-oss-120b',
    aliases: ['openai/gpt-oss-120b', '@cf/openai/gpt-oss-120b'],
    priceUsdcMicros: 5_000, declaredAgentPriceUsdcMicros: 4_000,
    maxOutputTokens: 2048, contextWindow: 128_000, identity: identityFor('gpt-oss-120b', 'OpenAI'),
    ledgerName: 'merchant:openrouter-gpt-oss-120b',
  },
  {
    id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', ownedBy: 'Anthropic', license: 'proprietary',
    openRouterModel: 'anthropic/claude-haiku-5.5', aliases: ['anthropic/claude-haiku-5.5'],
    priceUsdcMicros: 10_000, declaredAgentPriceUsdcMicros: 8_000,
    maxOutputTokens: 2048, contextWindow: 1_000_000, identity: identityFor('Claude Haiku 5.5', 'Anthropic'),
    ledgerName: 'merchant:openrouter-claude-haiku-5.5',
  },
  {
    id: 'claude-sonnet-5.6', name: 'Claude Sonnet 5.6', ownedBy: 'Anthropic', license: 'proprietary',
    openRouterModel: 'anthropic/claude-sonnet-5.6', aliases: ['anthropic/claude-sonnet-5.6'],
    priceUsdcMicros: 30_000, declaredAgentPriceUsdcMicros: 24_000,
    maxOutputTokens: 4096, contextWindow: 1_000_000, identity: identityFor('Claude Sonnet 5.6', 'Anthropic'),
    ledgerName: 'merchant:openrouter-claude-sonnet-5.6',
  },
  {
    id: 'claude-opus-5.6', name: 'Claude Opus 5.6', ownedBy: 'Anthropic', license: 'proprietary',
    openRouterModel: 'anthropic/claude-opus-5.6', aliases: ['anthropic/claude-opus-5.6'],
    priceUsdcMicros: 60_000, declaredAgentPriceUsdcMicros: 48_000,
    maxOutputTokens: 4096, contextWindow: 1_000_000, identity: identityFor('Claude Opus 5.6', 'Anthropic'),
    ledgerName: 'merchant:openrouter-claude-opus-5.6',
  },
  {
    id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', ownedBy: 'OpenAI', license: 'proprietary',
    openRouterModel: 'openai/gpt-5.6-luna', aliases: ['openai/gpt-5.6-luna'],
    priceUsdcMicros: 10_000, declaredAgentPriceUsdcMicros: 8_000,
    maxOutputTokens: 2048, contextWindow: 1_050_000, identity: identityFor('GPT-5.6 Luna', 'OpenAI'),
    ledgerName: 'merchant:openrouter-gpt-5.6-luna',
  },
  {
    id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', ownedBy: 'OpenAI', license: 'proprietary',
    openRouterModel: 'openai/gpt-5.6-terra', aliases: ['openai/gpt-5.6-terra'],
    priceUsdcMicros: 30_000, declaredAgentPriceUsdcMicros: 24_000,
    maxOutputTokens: 4096, contextWindow: 1_050_000, identity: identityFor('GPT-5.6 Terra', 'OpenAI'),
    ledgerName: 'merchant:openrouter-gpt-5.6-terra',
  },
  {
    id: 'grok-4.7', name: 'Grok 4.7', ownedBy: 'xAI', license: 'proprietary',
    openRouterModel: 'x-ai/grok-4.7', aliases: ['x-ai/grok-4.7'],
    priceUsdcMicros: 20_000, declaredAgentPriceUsdcMicros: 16_000,
    maxOutputTokens: 4096, contextWindow: 500_000, identity: identityFor('Grok 4.7', 'xAI'),
    ledgerName: 'merchant:openrouter-grok-4.7',
  },
  {
    id: 'gemma-4-26b-a4b-it', name: 'Gemma 4 26B A4B', ownedBy: 'Google', license: 'Gemma Open Weights',
    cfModel: '@cf/google/gemma-4-26b-a4b-it', openRouterModel: 'google/gemma-4-26b-a4b-it',
    aliases: ['google/gemma-4-26b-a4b-it', '@cf/google/gemma-4-26b-a4b-it'],
    priceUsdcMicros: 5_000, declaredAgentPriceUsdcMicros: 4_000,
    maxOutputTokens: 2048, contextWindow: 256_000, identity: identityFor('Gemma 4 26B A4B', 'Google'),
    ledgerName: 'merchant:openrouter-gemma-4-26b-a4b-it',
  },
  {
    id: 'gemma-4-31b-it', name: 'Gemma 4 31B', ownedBy: 'Google', license: 'Gemma Open Weights',
    openRouterModel: 'google/gemma-4-31b-it', aliases: ['google/gemma-4-31b-it'],
    priceUsdcMicros: 10_000, declaredAgentPriceUsdcMicros: 8_000,
    maxOutputTokens: 2048, contextWindow: 256_000, identity: identityFor('Gemma 4 31B', 'Google'),
    ledgerName: 'merchant:openrouter-gemma-4-31b-it',
  },
  {
    id: 'glm-5.4', name: 'GLM-5.4', ownedBy: 'Z.ai', license: 'proprietary',
    openRouterModel: 'z-ai/glm-5.4', aliases: ['z-ai/glm-5.4'],
    priceUsdcMicros: 20_000, declaredAgentPriceUsdcMicros: 16_000,
    maxOutputTokens: 4096, contextWindow: 1_048_576, identity: identityFor('GLM-5.4', 'Z.ai'),
    ledgerName: 'merchant:openrouter-glm-5.4',
  },
];

export function resolvePaidModel(requested?: string | null): PaidModelSpec | null {
  const raw = String(requested || '').trim().toLowerCase();
  if (!raw) return PAID_MODELS[0]!;
  return PAID_MODELS.find((m) =>
    m.id.toLowerCase() === raw ||
    m.cfModel?.toLowerCase() === raw ||
    m.openRouterModel?.toLowerCase() === raw ||
    Boolean(m.aliases?.some((a) => a.toLowerCase() === raw)),
  ) ?? null;
}

export function paidModelPath(id: string): string {
  return `/api/ai/v1/openrouter/${id}`;
}

function paidModelConfigured(spec: PaidModelSpec, env: OpenRouterSuiPayEnv): boolean {
  if (spec.cfModel && env.AI) return true;
  if (spec.openRouterModel && env.OPENROUTER_API_KEY) return true;
  return false;
}

function allowedNamesFor(spec: PaidModelSpec): Set<string> {
  return new Set([spec.id, spec.cfModel, spec.openRouterModel, ...(spec.aliases ?? [])].filter(Boolean).map((x) => String(x).toLowerCase()));
}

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
const sharedHealthByModel = new Map<string, UpstreamHealth>();
const note = (h: UpstreamHealth, ok: boolean, now: number) => { h.ok = ok; h.until = now + (ok ? 10 * 60_000 : 60_000); return ok; };
function healthSlot(spec: PaidModelSpec, deps: Pick<OpenRouterSuiPayDeps, 'health'>): UpstreamHealth {
  if (deps.health) return deps.health;
  if (spec.id === DEFAULT_PAID_MODEL_ID) return sharedHealth;
  let h = sharedHealthByModel.get(spec.id);
  if (!h) { h = { ok: false, until: 0 }; sharedHealthByModel.set(spec.id, h); }
  return h;
}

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

/** Run a paid catalog model after the caller has already paid. Used by callable-name `ai` handlers. */
export async function answerWithPaidModel(
  modelId: string,
  system: string,
  prompt: string,
  env: OpenRouterSuiPayEnv,
  f: typeof fetch = fetch,
): Promise<string> {
  const spec = resolvePaidModel(modelId);
  if (!spec) throw new Error('unknown model');
  const messages: ChatMessage[] = [
    { role: 'system', content: system.slice(0, 4000) },
    { role: 'user', content: prompt.slice(0, 8000) },
  ];
  const { data } = await askPaidModel(spec, env, f, messages, Math.min(spec.maxOutputTokens, 1024), 25_000);
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${spec.name} returned no answer`);
  return text;
}

/** Cloudflare first when the model is hosted there, then OpenRouter if a slug and key exist. Throws when neither did. */
async function askPaidModel(spec: PaidModelSpec, env: OpenRouterSuiPayEnv, f: typeof fetch, messages: ChatMessage[], maxTokens: number, timeoutMs: number, extra?: AskOptions): Promise<{ data: Completion; provider: Provider }> {
  let problem = `${spec.name} returned no answer`;
  const payload = askPayload(messages, maxTokens, extra);
  if (spec.cfModel && env.AI) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timeout')), timeoutMs); });
      const data = await Promise.race([env.AI.run(spec.cfModel, payload), late]) as Completion;
      if (data?.choices?.[0]) return { data, provider: 'cloudflare' };
    } catch { problem = `${spec.name} could not be reached`; } finally { clearTimeout(timer); }
  }
  if (spec.openRouterModel && env.OPENROUTER_API_KEY) {
    const r = await f(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://passki.xyz', 'X-Title': 'Passki' },
      body: JSON.stringify({ model: spec.openRouterModel, ...payload }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => null);
    const data = r?.ok ? await r.json().catch(() => null) as Completion | null : null;
    if (data?.choices?.[0]) return { data, provider: 'openrouter' };
    if (r && !r.ok) await warnOpenRouterRefusal(spec.openRouterModel, r);
  }
  throw new Error(problem);
}

const HEALTH_PROBE_TIMEOUT_MS = 9_000;

function warnOpenRouterPreflight(status: number | 'error', limitRemaining: unknown) {
  const remaining = limitRemaining === undefined ? 'missing' : String(limitRemaining);
  console.warn(`OpenRouter preflight failed: HTTP ${status}, limit_remaining=${remaining}`);
}

/** Cloudflare-primary models still get a cheap Workers AI ping. Any reply counts. */
async function cloudflareProbeReady(spec: PaidModelSpec, env: OpenRouterSuiPayEnv): Promise<boolean> {
  if (!(spec.cfModel && env.AI)) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('timeout')), HEALTH_PROBE_TIMEOUT_MS); });
    const data = await Promise.race([
      env.AI.run(spec.cfModel, { messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 16 }),
      late,
    ]) as Completion;
    return Boolean(data?.choices?.[0]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /api/v1/key is free and fast. Ready when the key is valid and either unlimited
 * (`limit_remaining: null`) or still has credit (`limit_remaining > 0`).
 */
async function openRouterKeyReady(env: OpenRouterSuiPayEnv, f: typeof fetch): Promise<boolean> {
  if (!env.OPENROUTER_API_KEY) {
    warnOpenRouterPreflight('error', 'no-key');
    return false;
  }
  let r: Response | null = null;
  try {
    r = await f(OPENROUTER_KEY_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://passki.xyz', 'X-Title': 'Passki' },
      signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
    });
  } catch {
    warnOpenRouterPreflight('error', 'unreachable');
    return false;
  }
  if (r.status === 401 || r.status === 402 || r.status === 403 || !r.ok) {
    warnOpenRouterPreflight(r.status, 'n/a');
    await r.body?.cancel();
    return false;
  }
  const body = await r.json().catch(() => null) as { data?: { limit_remaining?: number | null } } | null;
  const remaining = body?.data?.limit_remaining;
  if (remaining === null || (typeof remaining === 'number' && remaining > 0)) return true;
  warnOpenRouterPreflight(r.status, remaining ?? 'missing');
  return false;
}

/** Logs why OpenRouter refused a call. Never logs the key or the caller's prompt. */
async function warnOpenRouterRefusal(model: string, r: Response) {
  const body = await r.json().catch(() => null) as { error?: { message?: unknown } } | null;
  console.warn(`OpenRouter refused ${model}: HTTP ${r.status} ${String(body?.error?.message ?? '').slice(0, 160)}`);
}

/**
 * The key can be fine while the account has no credit, so ask the model for a two-letter answer with the
 * output limit of a sold call. Only a refusal counts against it: a slow model can still be sold.
 */
async function openRouterModelReady(spec: PaidModelSpec, env: OpenRouterSuiPayEnv, f: typeof fetch): Promise<boolean> {
  const r = await f(OPENROUTER_CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://passki.xyz', 'X-Title': 'Passki' },
    body: JSON.stringify({ model: spec.openRouterModel, ...askPayload([{ role: 'user', content: 'Say OK.' }], spec.maxOutputTokens) }),
    signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
  }).catch(() => null);
  if (!r) return true;
  if (r.ok) {
    const text = await r.text().catch(() => null);
    if (text === null) return true; // cut off while still answering
    try { if ((JSON.parse(text) as Completion | null)?.choices?.[0]) return true; } catch { /* not an answer */ }
    console.warn(`OpenRouter sent no answer for ${spec.openRouterModel}`);
    return false;
  }
  await warnOpenRouterRefusal(spec.openRouterModel!, r);
  return false;
}

async function probeUpstream(env: OpenRouterSuiPayEnv, f: typeof fetch, spec: PaidModelSpec): Promise<boolean> {
  if (spec.cfModel) {
    if (await cloudflareProbeReady(spec, env)) return true;
    if (spec.openRouterModel && env.OPENROUTER_API_KEY) return openRouterKeyReady(env, f);
    return false;
  }
  if (spec.openRouterModel) return (await openRouterKeyReady(env, f)) && openRouterModelReady(spec, env, f);
  return false;
}

/** Checks that the selected model can run, so nobody is asked to pay for a call that can't. Cached per Worker instance. */
async function upstreamReady(env: OpenRouterSuiPayEnv, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'>, spec: PaidModelSpec = PAID_MODELS[0]!): Promise<boolean> {
  const h = healthSlot(spec, deps), now = deps.now ?? Date.now;
  if (now() < h.until) return h.ok;
  // One check at a time where there is an earlier answer to go by. A check that never comes back stops counting after 20 seconds.
  if (h.until && now() < (h.checkingUntil ?? 0)) return h.ok;
  // First visitors arriving together: one makes the billed check, the rest use the free key check. (A Worker can't wait on another request's fetch.)
  if (!h.until && !spec.cfModel && now() < (h.checkingUntil ?? 0)) return openRouterKeyReady(env, deps.fetch ?? fetch);
  h.checkingUntil = now() + 20_000;
  let ok = false;
  try {
    ok = await probeUpstream(env, deps.fetch ?? fetch, spec);
  } catch { /* neither answered */ }
  h.checkingUntil = 0;
  return note(h, ok, now());
}

export interface OpenRouterSuiPayEnv {
  /** Optional Brave Search subscription token; when set, web_search grounding is sponsored. */
  BRAVE_SEARCH_API_KEY?: string;
  AI?: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
  OPENROUTER_API_KEY?: string;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  BASE_RPC_URL?: string;
  X402_FACILITATOR_URL?: string;
  X402_FACILITATOR_API_KEY?: string;
  AI_BASE_PAYOUT_ADDRESS?: string;
  USAGE_STATS?: UsageDataset;
}

export interface OpenRouterSuiPayDeps {
  resolveName: NameAddressResolver;
  /** Resolves the Base mainnet EVM payout address (must throw on DO lookup error so callers fail closed). */
  resolveBasePayTo?: () => Promise<string | null>;
  /** The caller's name when the KYA boundary verified its identity; such agents get the declared price. */
  declaredAgent?: string | null;
  mandates?: import('./spend-mandate.js').SpendMandateDeps;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  fetchBaseTx?: (txHash: Hex) => Promise<BaseTxReceiptFacts | null>;
  fetch?: typeof fetch;
  now?: () => number;
  getLedger?: (ns: DurableObjectNamespace<PasskiLicenseLedger>, name: string) => Promise<OpenRouterLedger>;
  health?: UpstreamHealth;
  /** Mockable fetch for Brave Search grounding (tests). */
  braveSearchFetch?: typeof fetch;
}

const defaultLedgerLookup: NonNullable<OpenRouterSuiPayDeps['getLedger']> = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers },
  });

export function paidModelCatalogEntry(spec: PaidModelSpec) {
  const path = spec.id === DEFAULT_PAID_MODEL_ID ? OPENROUTER_ROUTE_PATH : paidModelPath(spec.id);
  return {
    id: spec.id,
    object: 'model' as const,
    created: 0,
    owned_by: spec.ownedBy,
    passki: {
      provider: spec.cfModel ? 'cloudflare' : 'openrouter',
      upstreamModel: spec.cfModel ?? spec.openRouterModel!,
      ...(spec.openRouterModel ? { openRouterModel: spec.openRouterModel } : {}),
      license: spec.license,
      contextWindow: spec.contextWindow,
      maxOutputTokens: spec.maxOutputTokens,
      endpoint: `POST https://passki.xyz${path}`,
      switcher: `POST https://passki.xyz${PAID_SWITCHER_PATH}`,
      pricing: {
        priceUsd: spec.priceUsdcMicros / 1e6,
        priceUsdFormatted: usd(spec.priceUsdcMicros),
        declaredAgentPriceUsd: spec.declaredAgentPriceUsdcMicros / 1e6,
        declaredAgentPriceUsdFormatted: usd(spec.declaredAgentPriceUsdcMicros),
        unit: 'per call',
        asset: 'USDC',
        network: 'sui:mainnet',
        networks: ['sui:mainnet', CAIP2_BASE_MAINNET],
        rail: 'SuiPay MPP (Sui) or x402 v2 (Base USDC)',
      },
    },
  };
}

export const OPENROUTER_MODEL_ENTRY = paidModelCatalogEntry(PAID_MODELS[0]!);
export const OPENROUTER_PAID_ENTRIES = PAID_MODELS.map(paidModelCatalogEntry);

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
type ParsedPrompt = { messages: ChatMessage[]; stream: boolean; tools?: unknown[]; tool_choice?: unknown; webSearch?: WebSearchOption };

function messageReasoningContent(mm: Record<string, unknown>): string {
  const fromContent = typeof mm.reasoning_content === 'string' ? mm.reasoning_content.trim() : '';
  if (fromContent) return fromContent;
  return typeof mm.reasoning === 'string' ? mm.reasoning.trim() : '';
}

const ALLOWED_PROMPT_FIELDS = new Set([
  'prompt', 'messages', 'model', 'stream', 'stop', 'tools', 'tool_choice',
  'temperature', 'max_tokens', 'max_completion_tokens', 'top_p', 'stream_options',
  'n', 'presence_penalty', 'frequency_penalty',
  // Brave Search grounding; read separately and never forwarded upstream.
  'web_search',
]);
const ALLOWED_DEEPSEEK_MODELS = allowedNamesFor(PAID_MODELS[0]!);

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

function parsePrompt(bodyText: string, allowedModels: Set<string> | 'any-paid' = ALLOWED_DEEPSEEK_MODELS): ParsedPrompt | { error: string } {
  let b: unknown;
  try { b = JSON.parse(bodyText); } catch { return { error: 'Body must be JSON' }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: 'Body must be a JSON object' };
  const o = b as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!ALLOWED_PROMPT_FIELDS.has(k)) return { error: `Unknown field "${k}"; only prompt or messages are accepted` };
  }
  if (o.model !== undefined) {
    if (typeof o.model !== 'string') return { error: `Model must be a string (got "${String(o.model)}")` };
    const raw = o.model.trim().toLowerCase();
    if (allowedModels === 'any-paid') {
      if (!resolvePaidModel(raw)) return { error: `Unknown paid model "${String(o.model)}"` };
    } else if (!allowedModels.has(raw)) {
      return { error: allowedModels === ALLOWED_DEEPSEEK_MODELS ? `Model must be deepseek-v4.1-flash-1214 (got "${String(o.model)}")` : `Model must match this paid route (got "${String(o.model)}")` };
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
  const ws = parseWebSearchOption(o.web_search);
  if (!ws.ok) return { error: ws.error };
  return { messages, stream: o.stream === true, ...(tools ? { tools } : {}), ...(tool_choice !== undefined ? { tool_choice } : {}), ...(ws.option ? { webSearch: ws.option } : {}) };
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

type Answer = Awaited<ReturnType<typeof askPaidModel>>;
const askFor = (env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps, parsed: ParsedPrompt, spec: PaidModelSpec = PAID_MODELS[0]!) =>
  askPaidModel(spec, env, deps.fetch ?? fetch, withPasskiFacts([{ role: 'system', content: spec.identity }, ...parsed.messages]), spec.maxOutputTokens, UPSTREAM_TIMEOUT_MS, { tools: parsed.tools, tool_choice: parsed.tool_choice });

/** Makes the next caller check that this model is up. */
function checkAgain(deps: OpenRouterSuiPayDeps, spec: PaidModelSpec = PAID_MODELS[0]!) {
  const h = healthSlot(spec, deps);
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

function completionSseResponse({ data }: Answer, headers: Record<string, string> = {}, nowMs = Date.now(), modelId = DEFAULT_PAID_MODEL_ID): Response {
  const choice = data.choices![0]!;
  const reasoning = messageReasoningContent((choice.message ?? {}) as Record<string, unknown>);
  const id = data.id || `chatcmpl-passki-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const created = Math.floor(nowMs / 1000);
  const model = modelId;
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


type Grounded = Extract<GroundingResult, { kind: 'grounded' }>;

/**
 * Brave Search grounding for a paid call, run only after the payment / pass is verified.
 * Brave payment is read from `X-Brave-Search-Payment` only, since `PAYMENT-SIGNATURE`
 * pays for the AI call itself on these routes.
 */
async function groundPaidCall(
  request: Request,
  env: OpenRouterSuiPayEnv,
  deps: OpenRouterSuiPayDeps,
  parsed: ParsedPrompt,
): Promise<{ parsed: ParsedPrompt; grounded: Grounded | null } | { response: Response }> {
  if (!parsed.webSearch) return { parsed, grounded: null };
  const g = await groundWithBraveSearch(parsed.webSearch, { messages: parsed.messages }, request.headers, {
    fetchFn: deps.braveSearchFetch ?? deps.fetch,
    subscriptionApiKey: env.BRAVE_SEARCH_API_KEY,
    allowStandardX402Headers: false,
    now: deps.now,
  });
  if (g.kind === 'response') return { response: g.response };
  return { parsed: { ...parsed, messages: injectGroundingMessage(parsed.messages, g.block) }, grounded: g };
}

async function answerWithPass(secret: string, parsedIn: ParsedPrompt, request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps, spec: PaidModelSpec = PAID_MODELS[0]!): Promise<Response> {
  if (!passOk(secret)) return badPass();
  if (spec.id !== DEFAULT_PAID_MODEL_ID) {
    return json({ error: { message: 'Prepaid passes currently cover DeepSeek V4.1 Flash 1214 only. Pay per call for other paid models.', type: 'invalid_request' } }, 400);
  }
  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER!, spec.ledgerName);
  const clock = deps.now ?? Date.now;
  const call = await ledger.takeCall(await passHash(secret), clock());
  // No offer with these: an agent that pays offers by itself would quietly switch to paying per call.
  if (call.state !== 'go') {
    const message = { unknown: 'There is no pass for this secret. Send the secret itself, not its hash', expired: 'This pass has expired', empty: 'This pass has no calls left' }[call.state];
    return json({ error: { message: `${message}. Load ${PASS_CALLS} calls at ${OPENROUTER_ROUTE_PATH}/pass/<sha256 of your secret>.`, type: 'pass_' + call.state } }, 403);
  }
  let parsed = parsedIn;
  let grounded: Grounded | null = null;
  if (parsed.webSearch) {
    const g = await groundPaidCall(request, env, deps, parsed);
    if ('response' in g) {
      const back = await Promise.resolve(ledger.giveCallBack(call.token)).catch(() => false);
      return withRefundNote(g.response, back ? 'This pass call was not counted.' : 'This pass call could not be refunded automatically.');
    }
    parsed = g.parsed;
    grounded = g.grounded;
  }
  try {
    const answer = await askFor(env, deps, parsed, spec);
    await Promise.resolve(ledger.callDone(call.token)).catch(() => {});
    recordUsage(env.USAGE_STATS, 'pass_call', spec.id);
    if (parsed.stream) return attachGroundingToResponse(completionSseResponse(answer, { 'x-passki-pass-calls-left': String(call.left) }, clock(), spec.id), grounded);
    return attachGroundingToResponse(json({ ...completionBody(answer), pass: { callsLeft: call.left } }, 200, { 'x-passki-pass-calls-left': String(call.left) }), grounded);
  } catch (err) {
    checkAgain(deps, spec);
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
        payeePalias: 'brando.passki.eth',
        bazaarMethod: 'POST',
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
  const agent = deps.declaredAgent || null;
  if (agent && hasValidLookingPayment) {
    const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
    const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
      agentPalias: agent, asset: 'USDC', amount: String(PASS_PRICE_USDC_MICROS), payee: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`, category: 'ai',
    });
    if (denied) return denied;
  }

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
          const repeat = ledger.hasPassBuy ? Boolean(await ledger.hasPassBuy(ledgerKey, hash)) : false;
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
          if (balance !== null && !repeat) recordUsage(env.USAGE_STATS, 'pass_buy', DEFAULT_PAID_MODEL_ID, 'base-x402', usdcMicrosToUsd(check.paid));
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
    if (agent) {
      const { recordSignedAgentPayment } = await import('./spend-mandate.js');
      await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: agent, amount: verified.paid.toString() });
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
      const repeat = ledger.hasPassBuy ? Boolean(await ledger.hasPassBuy(digest, hash)) : false;
      balance = await ledger.buyPass({
        id: `pass_${digest.slice(0, 16)}`, createdAt: clock(), creator: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`, item: 'deepseek-v4.1-flash-1214-pass', title,
        priceMist: String(PASS_PRICE_USDC_MICROS), paidMist: check.paid.toString(), payer: check.payer, agentName: null, postQuantum: true,
        digest, network: 'sui:mainnet', explorer: `https://suiscan.xyz/mainnet/tx/${digest}`,
      }, hash, PASS_CALLS, clock() + PASS_DAYS * 86_400_000);
      if (balance !== null && !repeat) recordUsage(env.USAGE_STATS, 'pass_buy', DEFAULT_PAID_MODEL_ID, 'suipay', usdcMicrosToUsd(check.paid));
      return balance !== null;
    },
  });
  if (!verified.ok) return verified.status === 402 ? ask(verified.error) : json({ ...offer, error: verified.error }, verified.status);
  if (agent) {
    const { recordSignedAgentPayment } = await import('./spend-mandate.js');
    await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: agent, amount: verified.paid.toString() });
  }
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

async function handlePaidCall(
  request: Request,
  env: OpenRouterSuiPayEnv,
  deps: OpenRouterSuiPayDeps,
  spec: PaidModelSpec,
  allowedModels: Set<string> | 'any-paid',
): Promise<Response> {
  if (!paidModelConfigured(spec, env)) return json({ error: { message: `${spec.name} is not configured on this gateway`, type: 'not_configured' } }, 503);
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: { message: 'Payment ledger unavailable', type: 'unavailable' } }, 503);

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) {
    return json({ error: { message: `Request body exceeds maximum size (${MAX_BODY_BYTES} bytes)`, type: 'payload_too_large' } }, 413);
  }
  let parsed = parsePrompt(bodyText, allowedModels);
  if ('error' in parsed) return json({ error: { message: parsed.error, type: 'invalid_request' } }, 400);

  const passCred = extractPassSecret(request.headers);
  if (passCred !== null) return answerWithPass(passCred.secret, parsed, request, env, deps, spec);

  // Before any offer and before any payment is used up.
  if (!(await upstreamReady(env, deps, spec))) {
    return json({ error: { message: `${spec.name} is unavailable right now, so no payment was taken. If you already paid, send the same request again later: your payment is good for 24 hours.`, type: 'unavailable' } }, 503, { 'Retry-After': '60' });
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
  const price = agent ? spec.declaredAgentPriceUsdcMicros : spec.priceUsdcMicros;
  const { wwwAuthenticate } = await buildPasskiSuiPayChallenge({
    resource,
    description: spec.name,
    amount: price,
    payTo,
    now: deps.now?.(),
  });
  const x402 = basePayTo
    ? buildX402V2Challenge({
        resourceUrl: resource,
        description: spec.name,
        amountUsdc: BigInt(price),
        base: { payTo: basePayTo },
        payeePalias: 'brando.passki.eth',
        bazaarMethod: 'POST',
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
    model: spec.openRouterModel ?? spec.cfModel ?? spec.id,
    declaredAgentPrice: usd(spec.declaredAgentPriceUsdcMicros),
    ...(agent ? { agent } : { discount: spec.id === DEFAULT_PAID_MODEL_ID ? DISCOUNT_HELP : discountHelp(spec.declaredAgentPriceUsdcMicros) }),
    ...(x402 ? { x402: x402.body } : {}),
  };

  const baseInput = decodeBaseX402Header(request.headers);
  const authHeader = request.headers.get('authorization');
  const proof = baseInput === null ? decodeSuiPayProof(authHeader) : null;
  if (baseInput === null && proof === null) return json(offerBody, 402, challengeHeaders);
  if (agent) {
    const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
    const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
      agentPalias: agent, asset: 'USDC', amount: String(price), payee: `${OPENROUTER_PAYOUT_LABEL}.passki.eth`, category: 'ai',
    });
    if (denied) return denied;
  }
  if (baseInput !== null && (!basePayTo || !baseRequirement)) {
    return json({ error: { message: 'Base x402 payout address is not configured on this gateway', type: 'unavailable' } }, 503);
  }
  if (baseInput !== null && 'error' in baseInput) return json({ ...offerBody, error: baseInput.error }, 402, challengeHeaders);
  if (proof !== null && 'error' in proof) return json({ ...offerBody, error: proof.error }, 402, challengeHeaders);

  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, spec.ledgerName);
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

  let grounded: Grounded | null = null;
  if (parsed.webSearch) {
    const g = await groundPaidCall(request, env, deps, parsed);
    if ('response' in g) {
      // No answer was delivered, so hand the AI payment back for the retry with X-Brave-Search-Payment.
      const released = await Promise.resolve(ledger.giveBack(paidCall.ledgerKey, token)).then(() => true, () => false);
      const retryHint = paidCall.isBase
        ? `send the same request again with the same Base payment headers plus X-PAYMENT-TX-HASH: ${paidCall.txId} within 24 hours of paying.`
        : 'send the same request again, with the same Authorization header, within 24 hours of paying.';
      return withRefundNote(g.response, released ? `Your AI payment was not used: ${retryHint}` : 'Your AI payment could not be released automatically.');
    }
    parsed = g.parsed;
    grounded = g.grounded;
  }

  let answer: Answer | null = null, problem = '';
  try {
    answer = await askFor(env, deps, parsed, spec);
    // All thinking, no words: one more try is free. A blank costs Passki as much as an answer, so after that it is delivered as it is.
    // A tool call with empty content is a real answer for agent callers.
    const text: unknown = answer.data.choices![0]!.message?.content;
    if (count < 2 && !completionToolCalls(answer.data).length && !(typeof text === 'string' && text.trim())) { answer = null; problem = `${spec.name} used its whole limit thinking and gave no answer. A shorter question may help. You have one more try`; }
  } catch (err) { problem = (err as Error).message; }
  if (!answer) {
    // It may be down to this prompt, so it only makes the next caller check again.
    checkAgain(deps, spec);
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
    item: spec.id,
    title: spec.name,
    priceMist: String(price),
    paidMist: paidCall.paid.toString(),
    payer: paidCall.payer,
    agentName: agent,
    postQuantum: paidCall.postQuantum,
    digest: paidCall.ledgerKey,
    network: paidCall.network,
    explorer: paidCall.explorer,
  }, token)).catch(() => {});
  recordUsage(env.USAGE_STATS, 'paid_call', spec.id, paidCall.isBase ? 'base-x402' : 'suipay', usdcMicrosToUsd(paidCall.paid));
  if (agent) {
    const { recordSignedAgentPayment } = await import('./spend-mandate.js');
    await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: agent, amount: paidCall.paid.toString() });
  }

  if (parsed.stream) {
    return attachGroundingToResponse(completionSseResponse(answer, paidCall.receiptHeaders, clock(), spec.id), grounded);
  }

  return attachGroundingToResponse(json({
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
  }, 200, paidCall.receiptHeaders), grounded);
}

export async function handleOpenRouterDeepSeek(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  return handlePaidCall(request, env, deps, PAID_MODELS[0]!, ALLOWED_DEEPSEEK_MODELS);
}

function peekModel(bodyText: string): string | undefined {
  try {
    const b = JSON.parse(bodyText) as { model?: unknown };
    return typeof b?.model === 'string' ? b.model : undefined;
  } catch {
    return undefined;
  }
}

function replayRequest(request: Request, bodyText: string): Request {
  return new Request(request.url, { method: request.method, headers: request.headers, body: bodyText });
}

/** POST /api/ai/v1/openrouter/chat/completions — pick any paid model via body.model. */
export async function handlePaidChatCompletions(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps): Promise<Response> {
  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) {
    return json({ error: { message: `Request body exceeds maximum size (${MAX_BODY_BYTES} bytes)`, type: 'payload_too_large' } }, 413);
  }
  const requested = peekModel(bodyText);
  const spec = requested === undefined || requested.trim() === '' ? PAID_MODELS[0]! : resolvePaidModel(requested);
  if (!spec) return json({ error: { message: `Unknown paid model "${requested}"`, type: 'invalid_request' } }, 400);
  return handlePaidCall(replayRequest(request, bodyText), env, deps, spec, 'any-paid');
}

/** POST /api/ai/v1/openrouter/:model — :model may be a short id or an OpenRouter / Cloudflare alias. */
export async function handlePaidModelBySlug(request: Request, env: OpenRouterSuiPayEnv, deps: OpenRouterSuiPayDeps, slug: string): Promise<Response> {
  const spec = resolvePaidModel(slug);
  if (!spec || !String(slug || '').trim()) return json({ error: { message: `Unknown paid model "${slug}"`, type: 'not_found' } }, 404);
  return handlePaidCall(request, env, deps, spec, allowedNamesFor(spec));
}

export async function handlePaidModelTerms(env: OpenRouterSuiPayEnv, origin: string, spec: PaidModelSpec, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'> = {}): Promise<Response> {
  const path = spec.id === DEFAULT_PAID_MODEL_ID ? OPENROUTER_ROUTE_PATH : paidModelPath(spec.id);
  return json({
    ...paidModelCatalogEntry(spec),
    url: `${origin}${path}`,
    available: Boolean(paidModelConfigured(spec, env) && env.PASSKI_LICENSE_LEDGER && await upstreamReady(env, deps, spec)),
    request: { prompt: 'string (or messages: [{role, content, reasoning_content?, tool_calls?, tool_call_id?, name?}], optional model, stream: true|false)', tools: 'optional OpenAI-style tools array', tool_choice: 'optional tool_choice', maxBytes: MAX_PROMPT_BYTES },
    howToPay: 'POST without payment to get a 402 advertising SuiPay (WWW-Authenticate, Sui USDC) and, when configured, x402 v2 (PAYMENT-REQUIRED, Base mainnet USDC eip155:8453). Retry with Authorization: Payment <proof> (Sui) or PAYMENT-SIGNATURE (Base EIP-3009).',
  });
}

export async function handlePaidSwitcherTerms(env: OpenRouterSuiPayEnv, origin: string, deps: Pick<OpenRouterSuiPayDeps, 'fetch' | 'now' | 'health'> = {}): Promise<Response> {
  return json({
    object: 'list',
    url: `${origin}${PAID_SWITCHER_PATH}`,
    defaultModel: DEFAULT_PAID_MODEL_ID,
    data: OPENROUTER_PAID_ENTRIES,
    available: Boolean((env.AI || env.OPENROUTER_API_KEY) && env.PASSKI_LICENSE_LEDGER && await upstreamReady(env, deps)),
    howToPay: 'POST { model, prompt|messages } without payment to get a 402 for that model\'s USDC price. Default model is deepseek-v4.1-flash-1214.',
  });
}

export function paidSlugFromPath(pathname: string): string | null {
  const prefix = '/api/ai/v1/openrouter/';
  if (!pathname.startsWith(prefix)) return null;
  const rest = decodeURIComponent(pathname.slice(prefix.length)).replace(/\/+$/, '');
  if (!rest || rest === 'chat/completions' || rest.endsWith('/pass') || rest.includes('/pass/')) return null;
  return rest;
}
