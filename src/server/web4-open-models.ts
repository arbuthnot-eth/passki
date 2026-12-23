/**
 * Passki open-model gateway.
 *
 * OpenAI-compatible access to open-weight models (Cloudflare Workers AI today),
 * with optional read-only Passki tools (name resolution, .eth audit, PQ key
 * check, payment links, CryptoRefills catalog search). Callers need no API key:
 * anonymous callers get a small daily token quota per IP; agents that sign
 * requests with their .passki.eth ML-DSA-65 key get a larger quota under their
 * name, plus receipts. Metering lives in PasskiAiAgent (Agents SDK DO).
 *
 * Routes:
 *   GET  /ai                         — browser console
 *   GET  /api/ai/v1/models           — model catalog
 *   POST /api/ai/v1/chat/completions — chat completion (stream: false)
 *   GET  /api/ai/v1/usage            — caller's usage today + receipts
 */
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';
import { OPENROUTER_MODEL_ENTRY } from './openrouter-suipay.js';
import { resolveHandleProfile, normalizeHandleLabel, parsePaymentAmountUsd } from './handle-profile.js';
import { auditEnsNameLive, normalizeAuditName } from './ens-audit-page.js';
import { parsePqRecord, pqNameLabel } from './pq-names.js';
import { buildAiRequestMessage, sha256Hex } from '../passki-ai-message.js';
import { verifyPersonalMessageSignaturePQ, MLDSA65_FLAG } from '../sui-pq.js';
// 'agents' is loaded lazily in the default lookup: it pulls in Workers-only modules.
/** How handlers reach a metering Durable Object; injectable so tests needn't mock 'agents'. */
export type AiAgentLookup = (ns: DurableObjectNamespace<PasskiAiAgent>, name: string) => Promise<Pick<PasskiAiAgent, 'reserve' | 'settle' | 'refund' | 'usage'>>;
const defaultAiAgentLookup: AiAgentLookup = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;
import type { PasskiAiAgent, AiReceipt } from './agents/passki-ai-agent.js';
import {
  chargedTokens,
  estimateCallTokens,
  parseSignedHeaders,
  resolveAiCaps,
  type AiCapEnv,
} from './ai-metering.js';

export interface WorkersAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface Web4AiEnv {
  AI?: WorkersAiBinding;
  ALCHEMY_ETH_URL?: string;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
}

export type ReasoningEffort = 'none' | 'low' | 'high' | 'max';
const REASONING_EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'high', 'max']);

export interface OpenModelSpec {
  id: string;
  cfModel: string;
  aliases?: readonly string[];
  name: string;
  family: string;
  license: string;
  contextWindow: number;
  supportsTools: boolean;
  defaultReasoningEffort?: ReasoningEffort;
  /** Quota tokens charged per model token (default 1). */
  quotaWeight?: number;
  tagline: string;
}

/** Quota tokens per model token for a model; never below 1. */
export function quotaWeightOf(spec: OpenModelSpec): number {
  const w = Number(spec.quotaWeight);
  return Number.isFinite(w) && w >= 1 ? Math.ceil(w) : 1;
}

export const DEFAULT_OPEN_MODEL_ID = 'deepseek-v4.1-flash-1214';

/**
 * The free catalog: current open-weight models served by Cloudflare Workers AI,
 * each checked on 2026-12-22 to answer an OpenAI-style chat with a tool call.
 * The first entry is the default. Old ids stay as aliases so existing callers
 * keep working when a model is retired.
 *
 * quotaWeight: how many quota tokens one model token uses, roughly in step with
 * Workers AI's output price, so the daily caps limit spend, not just tokens.
 */
export const OPEN_MODELS: readonly OpenModelSpec[] = [
  {
    id: 'deepseek-v4.1-flash-1214',
    cfModel: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    aliases: [
      'deepseek-v4.1-flash',
      'deepseek-r1-32b',
      '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
      '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
    ],
    name: 'DeepSeek V4.1 Flash 1214',
    family: 'DeepSeek',
    license: 'MIT',
    contextWindow: 1_048_576,
    supportsTools: true,
    defaultReasoningEffort: 'low',
    quotaWeight: 1,
    tagline: 'MIT-licensed 552B MoE frontier open model with reasoning, vision & parallel tool calling',
  },
  {
    id: 'glm-5.3',
    cfModel: '@cf/zai-org/glm-5.3',
    aliases: ['glm-5', 'glm'],
    name: 'GLM-5.3',
    family: 'Z.ai GLM',
    license: 'GLM-5.3 License',
    contextWindow: 1_048_576,
    supportsTools: true,
    quotaWeight: 4,
    tagline: 'Z.ai frontier open-weight model with 1M context and tool calling, for the hardest agent tasks',
  },
  {
    id: 'gpt-oss-120b',
    cfModel: '@cf/openai/gpt-oss-120b',
    name: 'gpt-oss-120b',
    family: 'OpenAI',
    license: 'Apache 2.0',
    contextWindow: 128_000,
    supportsTools: true,
    quotaWeight: 1,
    tagline: 'OpenAI open-weight reasoning model with tool calling, Apache 2.0',
  },
  {
    id: 'qwen3.8-27b',
    cfModel: '@cf/qwen/qwen3.8-27b',
    aliases: ['qwen3.8', 'qwen-2.5-coder-32b', '@cf/qwen/qwen2.5-coder-32b-instruct'],
    name: 'Qwen 3.8 27B',
    family: 'Alibaba Qwen',
    license: 'Apache 2.0',
    contextWindow: 262_144,
    supportsTools: true,
    quotaWeight: 3,
    tagline: 'Apache 2.0 Qwen with 256K context and tool calling, strong on code (Move, Solidity, TypeScript)',
  },
  {
    id: 'gemma-4-26b',
    cfModel: '@cf/google/gemma-4-26b-a4b-it',
    aliases: [
      'gemma-4-26b-a4b',
      'gemma-3-12b',
      '@cf/google/gemma-3-12b-it',
    ],
    name: 'Gemma 4 26B A4B',
    family: 'Google Gemma',
    license: 'Gemma Open Weights',
    contextWindow: 256_000,
    supportsTools: true,
    quotaWeight: 1,
    tagline: 'Efficient 26B MoE (4B active) open model from Google with vision & tool calling',
  },
  {
    id: 'gpt-oss-20b',
    cfModel: '@cf/openai/gpt-oss-20b',
    aliases: ['llama-3.1-8b', '@cf/meta/llama-3.1-8b-instruct-fast'],
    name: 'gpt-oss-20b',
    family: 'OpenAI',
    license: 'Apache 2.0',
    contextWindow: 128_000,
    supportsTools: true,
    quotaWeight: 1,
    tagline: 'Small, fast OpenAI open-weight model for quick agent loops, Apache 2.0',
  },
  {
    id: 'llama-3.3-70b',
    cfModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    name: 'Llama 3.3 70B (FP8 Fast)',
    family: 'Meta Llama',
    license: 'Llama 3.3 Community License',
    contextWindow: 24000,
    supportsTools: true,
    quotaWeight: 2,
    tagline: 'Meta open-weight model with tool calling',
  },
] as const;

export function resolveOpenModel(requested?: string | null): OpenModelSpec {
  const raw = String(requested || '').trim().toLowerCase();
  if (!raw) return OPEN_MODELS[0];
  const found = OPEN_MODELS.find(
    (m) =>
      m.id.toLowerCase() === raw ||
      m.cfModel.toLowerCase() === raw ||
      Boolean(m.aliases?.some((a) => a.toLowerCase() === raw)),
  );
  return found ?? OPEN_MODELS[0];
}

export interface Web4AuthResult {
  mode: 'passki-name' | 'community';
  /** Bare label of a verified .passki.eth name, e.g. "scout". */
  label: string | null;
  verifiedHandle: string | null;
  verifiedAddress: string | null;
  /** True when the request was signed with ML-DSA-65 (Sui flag 0x07). */
  postQuantum: boolean;
}

export type Web4AuthOutcome =
  | { ok: true; auth: Web4AuthResult; signatureHash: string | null }
  | { ok: false; status: 401 | 503; error: string };

/** Addresses allowed to act for a name (same rule as Sign in with Passki). */
export type NameAddressResolver = (label: string) => Promise<string[]>;

const COMMUNITY_AUTH: Web4AuthResult = { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false };

/**
 * Authenticate a gateway request.
 * - No X-Passki-* headers: anonymous community tier (small daily quota per IP).
 * - X-Passki-Name/-Address/-Timestamp/-Signature: the signature must verify for the
 *   address over buildAiRequestMessage(label, address, timestamp, sha256(body)), and
 *   the address must own the name. A bad or stale signature is rejected (401), never
 *   downgraded to anonymous, so an agent always knows it's metered under its name.
 */
export async function resolveWeb4Auth(
  headers: Headers,
  bodyText: string,
  resolveName: NameAddressResolver,
  now = Date.now(),
): Promise<Web4AuthOutcome> {
  const parsed = parseSignedHeaders(headers, now);
  if (parsed.kind === 'none') return { ok: true, auth: COMMUNITY_AUTH, signatureHash: null };
  if (parsed.kind === 'invalid') return { ok: false, status: 401, error: parsed.error };

  const msg = buildAiRequestMessage(parsed.label, parsed.address, parsed.timestampMs, await sha256Hex(bodyText));
  let flag: number;
  try {
    const v = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), parsed.signature, { address: parsed.address });
    flag = v.flag();
  } catch {
    return { ok: false, status: 401, error: 'Signature is not valid for X-Passki-Address over this request' };
  }
  let allowed: string[];
  try {
    allowed = (await resolveName(parsed.label)).map((x) => x.toLowerCase());
  } catch {
    return { ok: false, status: 503, error: 'Name lookup unavailable' };
  }
  if (!allowed.includes(parsed.address)) {
    return { ok: false, status: 401, error: `${parsed.label}.passki.eth does not belong to ${parsed.address}` };
  }
  return {
    ok: true,
    auth: {
      mode: 'passki-name',
      label: parsed.label,
      verifiedHandle: `${parsed.label}.passki.eth`,
      verifiedAddress: parsed.address,
      postQuantum: flag === MLDSA65_FLAG,
    },
    signatureHash: await sha256Hex(parsed.signature),
  };
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string | Record<string, unknown> };
  }>;
  /** DeepSeek / OpenAI-compatible thinking text that must be sent back on later turns. */
  reasoning_content?: string;
  /** Alias some clients send instead of reasoning_content. */
  reasoning?: string;
}

/** Prefer reasoning_content; fall back to reasoning. Empty strings are treated as missing. */
export function assistantReasoningContent(message: { reasoning_content?: unknown; reasoning?: unknown } | null | undefined): string {
  if (!message) return '';
  const fromContent = typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
  if (fromContent) return fromContent;
  return typeof message.reasoning === 'string' ? message.reasoning.trim() : '';
}

export interface Web4ToolTraceEntry {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
  summary: string;
  result: unknown;
}

export const PASSKI_WEB3_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'resolve_handle',
      description:
        'Resolve a Passki handle (e.g. "brando" or "brando.passki.eth") to its Sui, Ethereum/Base, Solana, Bitcoin and TRON addresses and its profile link.',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'Handle label or .passki.eth name (e.g. "brando")' },
        },
        required: ['handle'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'audit_ens',
      description:
        'Run a live Ethereum Mainnet UniversalResolver security & multichain audit on any .eth name (e.g. "vitalik.eth" or "brando.passki.eth"), returning score 0-100, grade, chains, post-quantum ML-DSA-65 status, and ERC-5564 stealth status.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Any .eth domain (e.g. "vitalik.eth", "brando.passki.eth")' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_pay_link',
      description:
        'Build a USD payment link (passki.xyz/@handle/amount) for a handle. The link opens a payment page; nothing is sent by this tool.',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'Recipient handle (e.g. "brando" or "@alice")' },
          amountUsd: { type: 'number', description: 'USD amount to request or gift (e.g. 10 or 25)' },
        },
        required: ['handle', 'amountUsd'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_pq_identity',
      description:
        'Check whether a .passki.eth name has a real NIST FIPS 204 ML-DSA-65 post-quantum key bound on Sui Protocol 145 (0x07).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Name such as "brando.passki.eth" or "brando"' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_spend_brands',
      description:
        'Search the CryptoRefills gift card catalog (US) by brand or keyword. Checkout happens on CryptoRefills.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Brand or category search keyword (e.g. "amazon", "uber", "coffee")' },
        },
        required: ['query'],
      },
    },
  },
] as const;

async function searchCryptoRefillsLive(query: string): Promise<{ count: number; brands: Array<{ name: string; country?: string; slug?: string }> }> {
  try {
    const res = await fetch('https://www.cryptorefills.com/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'search_products',
          arguments: { country: 'US', query: query.slice(0, 48), limit: 6 },
        },
      }),
    });
    const text = await res.text();
    const jsonLine = text
      .split('\n')
      .map((l) => l.replace(/^data:\s*/, '').trim())
      .find((l) => l.startsWith('{'));
    if (!jsonLine) return { count: 0, brands: [] };
    const parsed = JSON.parse(jsonLine) as {
      result?: { content?: Array<{ text?: string }> };
    };
    const innerText = parsed.result?.content?.[0]?.text || '';
    const inner = JSON.parse(innerText) as { products?: Array<{ name?: string; brand?: string; slug?: string }> };
    const list = (inner.products || []).slice(0, 6).map((p) => ({
      name: String(p.name || p.brand || 'Store'),
      country: 'US',
      slug: p.slug,
    }));
    return { count: list.length, brands: list };
  } catch {
    return { count: 0, brands: [] };
  }
}

/** Execute a single Passki Web3 foundation tool call safely and return a compact JSON trace. */
export async function executePasskiWeb3Tool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  env: Web4AiEnv,
): Promise<Web4ToolTraceEntry> {
  const t0 = Date.now();
  try {
    if (toolName === 'resolve_handle') {
      const handle = String(rawArgs.handle || '').trim();
      const data = await resolveHandleProfile(handle, env);
      if (!data) {
        return {
          tool: toolName,
          args: rawArgs,
          ok: false,
          ms: Date.now() - t0,
          summary: `Invalid handle: ${handle}`,
          result: { ok: false, error: 'Invalid handle' },
        };
      }
      const result = {
        ok: true,
        ensName: data.ensName,
        registered: data.registered,
        chains: {
          sui: data.suiAddress,
          eth: data.ethAddress,
          base: data.ethAddress,
          sol: data.solAddress,
          btc: data.btcAddress,
          tron: data.tronAddress,
        },
        profileUrl: data.url,
        auditUrl: `https://passki.xyz/check/${encodeURIComponent(data.ensName)}`,
      };
      return {
        tool: toolName,
        args: rawArgs,
        ok: true,
        ms: Date.now() - t0,
        summary: data.registered
          ? `Resolved ${data.ensName} (${Object.values(result.chains).filter(Boolean).length} chains)`
          : `${data.ensName} is unclaimed ($0 free to claim)`,
        result,
      };
    }

    if (toolName === 'audit_ens') {
      const name = String(rawArgs.name || '').trim();
      const normalized = normalizeAuditName(name);
      if (!normalized) {
        return {
          tool: toolName,
          args: rawArgs,
          ok: false,
          ms: Date.now() - t0,
          summary: `Invalid .eth name: ${name}`,
          result: { ok: false, error: 'Invalid .eth name' },
        };
      }
      const report = await auditEnsNameLive(normalized, env);
      if (!report) {
        return {
          tool: toolName,
          args: rawArgs,
          ok: false,
          ms: Date.now() - t0,
          summary: `Could not audit ${normalized}`,
          result: { ok: false, error: 'Audit failed' },
        };
      }
      const compact = {
        name: report.name,
        score: report.score,
        grade: report.grade,
        headline: report.headline,
        resolverAddress: report.resolverAddress,
        isCcipOffchain: report.isCcipOffchain,
        chains: report.chains,
        pqBound: report.pq.bound,
        stealthEnabled: report.stealth.enabled,
        shareUrl: report.shareUrl,
        cardSvgUrl: report.cardSvgUrl,
      };
      return {
        tool: toolName,
        args: rawArgs,
        ok: true,
        ms: Date.now() - t0,
        summary: `${report.name}: ${report.grade} (${report.score}/100) — PQ:${report.pq.bound ? 'YES' : 'NO'} · Stealth:${report.stealth.enabled ? 'YES' : 'NO'}`,
        result: compact,
      };
    }

    if (toolName === 'create_pay_link') {
      const label = normalizeHandleLabel(String(rawArgs.handle || ''));
      const amount = parsePaymentAmountUsd(String(rawArgs.amountUsd ?? '10'));
      if (!label || !amount) {
        return {
          tool: toolName,
          args: rawArgs,
          ok: false,
          ms: Date.now() - t0,
          summary: 'Invalid handle or USD amount',
          result: { ok: false, error: 'Provide a valid handle and positive USD amount' },
        };
      }
      const result = {
        ok: true,
        handle: `${label}.passki.eth`,
        amountUsd: amount.display,
        payUrl: `https://passki.xyz/u/${encodeURIComponent(label)}/${encodeURIComponent(amount.slug)}`,
        shortAtUrl: `https://passki.xyz/@${encodeURIComponent(label)}/${encodeURIComponent(amount.slug)}`,
        cardSvgUrl: `https://passki.xyz/u/${encodeURIComponent(label)}/${encodeURIComponent(amount.slug)}/card.svg`,
        badgeSvgUrl: `https://passki.xyz/u/${encodeURIComponent(label)}/${encodeURIComponent(amount.slug)}/badge.svg`,
      };
      return {
        tool: toolName,
        args: rawArgs,
        ok: true,
        ms: Date.now() - t0,
        summary: `Created ${amount.display} link for @${label} (${result.shortAtUrl})`,
        result,
      };
    }

    if (toolName === 'check_pq_identity') {
      const label = pqNameLabel(String(rawArgs.name || ''));
      if (!label) {
        return {
          tool: toolName,
          args: rawArgs,
          ok: false,
          ms: Date.now() - t0,
          summary: 'Invalid name',
          result: { ok: false, error: 'Invalid name' },
        };
      }
      let pqRecord: string | null = null;
      if (env.PASSKI_X402_HUB) {
        const hub = env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
        const rec = await hub.ensLookupSubname('passki.eth', label);
        pqRecord = rec?.texts['passki.pq'] || null;
      }
      const parsed = parsePqRecord(pqRecord);
      const result = {
        ok: true,
        name: `${label}.passki.eth`,
        pqBound: Boolean(parsed),
        scheme: parsed ? 'ML-DSA-65 (Sui Protocol 145, 0x07)' : null,
        pqAddress: parsed?.address ?? null,
        verifyEndpoint: `https://passki.xyz/api/pq/name/${encodeURIComponent(label)}`,
      };
      return {
        tool: toolName,
        args: rawArgs,
        ok: true,
        ms: Date.now() - t0,
        summary: parsed
          ? `${label}.passki.eth has ML-DSA-65 key ${parsed.address.slice(0, 12)}…`
          : `${label}.passki.eth has no passki.pq key bound yet`,
        result,
      };
    }

    if (toolName === 'search_spend_brands') {
      const query = String(rawArgs.query || 'amazon').trim() || 'amazon';
      const catalog = await searchCryptoRefillsLive(query);
      const result = {
        ok: true,
        query,
        spendPage: 'https://passki.xyz/spend/brando',
        ...catalog,
      };
      return {
        tool: toolName,
        args: rawArgs,
        ok: true,
        ms: Date.now() - t0,
        summary: `Found ${catalog.count} USDC-spendable stores for "${query}"`,
        result,
      };
    }

    return {
      tool: toolName,
      args: rawArgs,
      ok: false,
      ms: Date.now() - t0,
      summary: `Unknown tool: ${toolName}`,
      result: { ok: false, error: `Unknown tool ${toolName}` },
    };
  } catch (err) {
    return {
      tool: toolName,
      args: rawArgs,
      ok: false,
      ms: Date.now() - t0,
      summary: err instanceof Error ? err.message : 'Tool error',
      result: { ok: false, error: err instanceof Error ? err.message : 'Tool error' },
    };
  }
}

const WEB4_SYSTEM_PROMPT = `You are the Passki assistant, an open-weight model served by passki.xyz.
Passki gives people and AI agents one name across chains (<name>.passki.eth, resolvable in ENS) and post-quantum ML-DSA-65 keys on Sui (signature flag 0x07, live on mainnet).
You have read-only tools: resolve a handle's addresses, audit a .eth name, check whether a name has a post-quantum key, build a payment link, and search the CryptoRefills gift card catalog.
When a question needs one of those facts, call the tool instead of guessing. You cannot send funds or sign anything. Be concise and honest, and cite the exact links the tools return.`;

interface WorkersAiRawResponse {
  response?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string | Record<string, unknown> };
      }>;
    };
  }>;
  tool_calls?: Array<{
    id?: string;
    name?: string;
    arguments?: string | Record<string, unknown>;
    function?: { name?: string; arguments?: string | Record<string, unknown> };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

function extractAiTextAndToolCalls(raw: unknown): {
  text: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
} {
  const r = (raw && typeof raw === 'object' ? raw : {}) as WorkersAiRawResponse;
  const choiceMsg = r.choices?.[0]?.message;
  const text =
    (typeof r.response === 'string' ? r.response : '') ||
    (typeof choiceMsg?.content === 'string' ? choiceMsg.content : '');
  const reasoning =
    (typeof choiceMsg?.reasoning === 'string' ? choiceMsg.reasoning : '') ||
    (typeof choiceMsg?.reasoning_content === 'string' ? choiceMsg.reasoning_content : '');

  const rawCalls = choiceMsg?.tool_calls || r.tool_calls || [];
  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const tc = rawCalls[i];
    const fnName = String(tc.function?.name || ('name' in tc ? tc.name : '') || '');
    const fnArgsRaw = tc.function?.arguments ?? ('arguments' in tc ? tc.arguments : {});
    if (!fnName) continue;
    let parsedArgs: Record<string, unknown> = {};
    if (typeof fnArgsRaw === 'string') {
      try {
        parsedArgs = JSON.parse(fnArgsRaw) as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
    } else if (fnArgsRaw && typeof fnArgsRaw === 'object') {
      parsedArgs = fnArgsRaw as Record<string, unknown>;
    }
    toolCalls.push({
      id: tc.id || `call_${i + 1}`,
      name: fnName,
      args: parsedArgs,
    });
  }

  const usage = {
    prompt_tokens: Number(r.usage?.prompt_tokens ?? 0),
    completion_tokens: Number(r.usage?.completion_tokens ?? 0),
    total_tokens: Number(r.usage?.total_tokens ?? 0),
  };
  return { text, reasoning, toolCalls, usage };
}

export interface Web4ChatRequest {
  model?: string;
  messages: ChatMessageInput[];
  temperature?: number;
  max_tokens?: number;
  passki_tools?: boolean;
  reasoning_effort?: ReasoningEffort;
}

export interface Web4ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: { role: 'assistant'; content: string; reasoning?: string; reasoning_content?: string };
    finish_reason: 'stop';
  }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  passki: {
    openWeights: true;
    provider: 'cloudflare-workers-ai';
    cfModel: string;
    license: string;
    authMode: Web4AuthResult['mode'];
    verifiedHandle: string | null;
    postQuantum: boolean;
    toolsEnabled: boolean;
    reasoningEffort?: ReasoningEffort;
    toolTrace: Web4ToolTraceEntry[];
    /** Set by the gateway handler once the call is metered. */
    receipt?: AiReceipt;
    quota?: { scope: 'name' | 'ip'; usedToday: number; capPerDay: number; resetsAt: string; quotaWeight?: number };
  };
}

export interface ChatPlan {
  spec: OpenModelSpec;
  toolsEnabled: boolean;
  reasoningEffort?: ReasoningEffort;
  maxTokens: number;
  temperature: number;
  convo: Array<Record<string, unknown>>;
  /** Characters sent to the model on the first call; drives the token estimate. */
  promptChars: number;
}

const CHAT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function assistantToolCalls(message: ChatMessageInput | null | undefined): ChatMessageInput['tool_calls'] | undefined {
  return message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
    ? message.tool_calls
    : undefined;
}

/** Normalize a request into exactly what will be sent to the model. */
export function planChat(req: Web4ChatRequest): ChatPlan {
  const spec = resolveOpenModel(req.model);
  const toolsEnabled = req.passki_tools !== false && spec.supportsTools;
  const requestedEffort = typeof req.reasoning_effort === 'string' ? req.reasoning_effort.trim().toLowerCase() : '';
  const reasoningEffort: ReasoningEffort | undefined = spec.defaultReasoningEffort
    ? (REASONING_EFFORTS.has(requestedEffort) ? (requestedEffort as ReasoningEffort) : spec.defaultReasoningEffort)
    : undefined;
  const defaultMaxTokens = reasoningEffort !== undefined && reasoningEffort !== 'none' ? 1024 : 768;
  const maxTokens = Math.min(Math.max(Math.floor(Number(req.max_tokens) || defaultMaxTokens), 64), 2048);
  const temperature = typeof req.temperature === 'number' && Number.isFinite(req.temperature)
    ? Math.min(Math.max(req.temperature, 0), 1.5)
    : 0.3;

  const userMessages = (Array.isArray(req.messages) ? req.messages : [])
    .filter((m) => {
      if (!m || !CHAT_ROLES.has(m.role) || typeof m.content !== 'string') return false;
      if (m.role === 'tool' || assistantToolCalls(m)) return true;
      return m.content.trim().length > 0;
    })
    .slice(-12)
    .map((m) => {
      const out: Record<string, unknown> = { role: m.role, content: m.content.slice(0, 6000) };
      if (m.role === 'assistant') {
        const reasoning = assistantReasoningContent(m);
        if (reasoning) out.reasoning_content = reasoning;
        const toolCalls = assistantToolCalls(m);
        if (toolCalls) out.tool_calls = toolCalls;
      }
      if (m.role === 'tool') {
        if (typeof m.tool_call_id === 'string' && m.tool_call_id) out.tool_call_id = m.tool_call_id;
        if (typeof m.name === 'string' && m.name) out.name = m.name;
      }
      return out;
    });

  const hasSystem = userMessages.some((m) => m.role === 'system');
  const convo: Array<Record<string, unknown>> = hasSystem
    ? [...userMessages]
    : [{ role: 'system', content: WEB4_SYSTEM_PROMPT }, ...userMessages];
  const promptChars = convo.reduce((n, m) => n + String(m.content).length + String(m.reasoning_content || '').length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0)
    + (toolsEnabled ? JSON.stringify(PASSKI_WEB3_TOOLS).length : 0);

  return { spec, toolsEnabled, reasoningEffort, maxTokens, temperature, convo, promptChars };
}

/** Run an OpenAI-compatible chat completion on an open-weight model with optional live Passki tools. */
export async function runWeb4ChatCompletion(
  req: Web4ChatRequest,
  auth: Web4AuthResult,
  env: Web4AiEnv,
): Promise<Web4ChatCompletionResponse> {
  if (!env.AI) {
    throw new Error('Workers AI binding is not configured on this worker');
  }

  const { spec, toolsEnabled, reasoningEffort, maxTokens, temperature, convo } = planChat(req);

  const toolTrace: Web4ToolTraceEntry[] = [];
  let totalPrompt = 0;
  let totalCompletion = 0;

  const firstPayload: Record<string, unknown> = {
    messages: convo,
    max_tokens: maxTokens,
    temperature,
  };
  if (reasoningEffort !== undefined) {
    firstPayload.reasoning_effort = reasoningEffort;
  }
  if (toolsEnabled) {
    firstPayload.tools = PASSKI_WEB3_TOOLS;
  }

  const firstRaw = await env.AI.run(spec.cfModel, firstPayload);
  const firstParsed = extractAiTextAndToolCalls(firstRaw);
  totalPrompt += firstParsed.usage.prompt_tokens;
  totalCompletion += firstParsed.usage.completion_tokens;

  let finalContent = firstParsed.text.trim();
  let finalReasoning = firstParsed.reasoning.trim();

  if (toolsEnabled && firstParsed.toolCalls.length > 0) {
    const calls = firstParsed.toolCalls.slice(0, 4);
    const traces = await Promise.all(
      calls.map((tc) => executePasskiWeb3Tool(tc.name, tc.args, env)),
    );
    toolTrace.push(...traces);

    const firstReasoning = firstParsed.reasoning.trim();
    const followUpMessages: Array<Record<string, unknown>> = [
      ...convo,
      {
        role: 'assistant',
        content: firstParsed.text.trim(),
        tool_calls: calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
        ...(firstReasoning ? { reasoning_content: firstReasoning } : {}),
      },
      ...traces.map((t, i) => ({
        role: 'tool',
        tool_call_id: calls[i]!.id,
        name: t.tool,
        content: JSON.stringify(t.result),
      })),
    ];

    const secondPayload: Record<string, unknown> = {
      messages: followUpMessages,
      max_tokens: maxTokens,
      temperature,
      tools: PASSKI_WEB3_TOOLS,
    };
    if (reasoningEffort !== undefined) {
      secondPayload.reasoning_effort = reasoningEffort;
    }

    const secondRaw = await env.AI.run(spec.cfModel, secondPayload);
    const secondParsed = extractAiTextAndToolCalls(secondRaw);
    totalPrompt += secondParsed.usage.prompt_tokens;
    totalCompletion += secondParsed.usage.completion_tokens;
    finalContent = secondParsed.text.trim() || traces.map((t) => `• ${t.summary}`).join('\n');
    finalReasoning = secondParsed.reasoning.trim() || finalReasoning;
  }

  return {
    id: `chatcmpl-passki-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: spec.id,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: finalContent || 'No response generated.',
          ...(finalReasoning ? { reasoning: finalReasoning, reasoning_content: finalReasoning } : {}),
        },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: totalPrompt,
      completion_tokens: totalCompletion,
      total_tokens: totalPrompt + totalCompletion,
    },
    passki: {
      openWeights: true,
      provider: 'cloudflare-workers-ai',
      cfModel: spec.cfModel,
      license: spec.license,
      authMode: auth.mode,
      verifiedHandle: auth.verifiedHandle,
      postQuantum: auth.postQuantum,
      toolsEnabled,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      toolTrace,
    },
  };
}

// ── HTTP handlers (wired in index.ts) ─────────────────────────────────

export interface Web4GatewayEnv extends Web4AiEnv, AiCapEnv {
  PASSKI_AI_AGENT?: DurableObjectNamespace<PasskiAiAgent>;
  CF_IP_SALT?: string;
}

const MAX_BODY_BYTES = 128 * 1024;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

/** OpenAI-style error body: { error: { message, type } }. */
function apiError(status: number, message: string, type: string, extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ error: { message, type, ...extra } }, status);
}

const nextUtcMidnight = (now = Date.now()) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
};

async function callerScope(request: Request, auth: Web4AuthResult, env: Web4GatewayEnv) {
  const caps = resolveAiCaps(env);
  if (auth.label) return { key: `name:${auth.label}`, scope: 'name' as const, cap: caps.namedTokensPerDay, caps };
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const ipHash = (await sha256Hex(`${env.CF_IP_SALT || 'passki-ai'}:${ip}`)).slice(0, 32);
  return { key: `ip:${ipHash}`, scope: 'ip' as const, cap: caps.anonTokensPerDay, caps };
}

/** Boundary KYA policy advertised by the model catalog. */
export const AI_BOUNDARY_KYA = {
  policy: 'Every /api/ai/v1 response carries X-Passki-KYA-Decision, X-Passki-KYA-Agent, X-Passki-KYA-Risk-Score and X-Passki-KYA-Posture from the RFC 9421 KYA Risk Gate at the Cloudflare edge.',
  supportedRequestHeaders: ['Signature-Input', 'Signature', 'X-Passki-Agent', 'X-Passki-Name', 'X-Passki-Address', 'X-Passki-Timestamp', 'X-Passki-Signature'],
  responseHeaders: ['X-Passki-KYA-Decision', 'X-Passki-KYA-Agent', 'X-Passki-KYA-Risk-Score', 'X-Passki-KYA-Posture'],
  strict: { header: 'X-Passki-Require-KYA', value: 'strict', effect: 'Requires a declared, verified ML-DSA-65 identity (RFC 9421 tag passki-kya-v1 or the X-Passki ML-DSA-65 request signature); otherwise HTTP 401 with a KYA challenge.' },
  default: 'Unsigned callers are served as before (identity enrichment only).',
  verify: 'https://passki.xyz/api/kya/verify',
  jwks: 'https://passki.xyz/api/kya/jwks/<palias>',
} as const;

/** GET /api/ai/v1/models */
export function handleModelsRequest(): Response {
  const caps = resolveAiCaps({});
  return jsonResponse({
    object: 'list',
    data: OPEN_MODELS.map((m) => ({
      id: m.id,
      object: 'model',
      created: 0,
      owned_by: m.family,
      passki: {
        provider: 'cloudflare-workers-ai', upstreamModel: m.cfModel, license: m.license, contextWindow: m.contextWindow, tools: m.supportsTools,
        quotaWeight: quotaWeightOf(m),
        ...(m.aliases?.length ? { aliases: m.aliases } : {}),
        ...(m.defaultReasoningEffort ? { reasoning: true, defaultReasoningEffort: m.defaultReasoningEffort } : {}),
        pricing: { priceUsd: 0, priceUsdFormatted: '$0.00', unit: 'per call', note: 'Free within a daily token quota; no payment is required.' },
      },
    })),
    paid: [OPENROUTER_MODEL_ENTRY],
    passki: {
      gateway: 'https://passki.xyz/api/ai/v1',
      pricing: {
        priceUsd: 0,
        priceUsdFormatted: '$0.00',
        unit: 'per call',
        quota: { anonymousTokensPerDay: caps.anonTokensPerDay, signedAgentTokensPerDay: caps.namedTokensPerDay },
      },
      payment: {
        required: false,
        suipay: { required: false, note: 'Free /api/ai/v1/chat/completions does not charge. For metered DeepSeek V4.1 Flash 1214 on Cloudflare Workers AI over Sui Agent Payments (SuiPay, $0.005 USDC/call or $0.50 for 100 calls on Sui mainnet), use POST https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 with passki-agent fetch --suipay-grant --stealth --sponsor-gas.' },
        x402: { required: false, note: 'No HTTP 402 challenge is issued by /api/ai/v1/chat/completions.' },
      },
      kya: AI_BOUNDARY_KYA,
      capabilities: 'https://passki.xyz/api/capabilities.json',
    },
  });
}

/**
 * POST /api/ai/v1/chat/completions
 *
 * Reserve a worst-case token estimate against the caller's and the global
 * daily caps, run the model, then settle to the real count and keep a receipt.
 * Fails closed: without the metering Durable Object nothing runs.
 */
export async function handleChatCompletionsRequest(request: Request, env: Web4GatewayEnv, resolveName: NameAddressResolver, getAgentByName: AiAgentLookup = defaultAiAgentLookup): Promise<Response> {
  if (!env.AI || !env.PASSKI_AI_AGENT) return apiError(503, 'Open-model gateway is not configured', 'unavailable');

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) return apiError(413, 'Request body over 128 KB', 'invalid_request_error');
  let req: Web4ChatRequest;
  try {
    req = JSON.parse(bodyText) as Web4ChatRequest;
  } catch {
    return apiError(400, 'Body must be JSON', 'invalid_request_error');
  }
  if ((req as { stream?: unknown }).stream === true) return apiError(400, 'Streaming is not supported yet; send stream: false', 'invalid_request_error');

  const authOutcome = await resolveWeb4Auth(request.headers, bodyText, resolveName);
  if (!authOutcome.ok) return apiError(authOutcome.status, authOutcome.error, 'authentication_error');
  const { auth, signatureHash } = authOutcome;

  const plan = planChat(req);
  if (!plan.convo.some((m) => m.role === 'user')) return apiError(400, 'messages needs at least one user message', 'invalid_request_error');

  const { key, scope, cap, caps } = await callerScope(request, auth, env);
  const weight = quotaWeightOf(plan.spec);
  const estimate = estimateCallTokens(plan.promptChars, plan.maxTokens, plan.toolsEnabled) * weight;
  const resetsAt = nextUtcMidnight();
  if (estimate > cap) {
    const weighted = weight > 1 ? ` ${plan.spec.id} counts ${weight}x against the quota, so try a lighter model such as ${DEFAULT_OPEN_MODEL_ID}.` : '';
    const signHint = scope === 'ip' ? ' Signed .passki.eth agents get a higher limit.' : '';
    return apiError(400, `This request could use up to ${estimate} quota tokens, over the ${cap}-token daily limit. Lower max_tokens or shorten the messages.${weighted}${signHint}`, 'invalid_request_error');
  }

  const caller = await getAgentByName(env.PASSKI_AI_AGENT, key);
  const global = await getAgentByName(env.PASSKI_AI_AGENT, 'global');
  const mine = await caller.reserve(estimate, cap, signatureHash ?? undefined);
  if (!mine.ok) {
    if (mine.reason === 'replay') return apiError(409, 'This signature was already used; sign each request once', 'authentication_error');
    const hint = scope === 'ip' ? ' Sign requests with a .passki.eth agent key for a higher limit.' : '';
    return apiError(429, `Daily token limit reached (${mine.usedToday}/${cap}). Resets ${resetsAt}.${hint}`, 'rate_limit_error', { usedToday: mine.usedToday, capPerDay: cap, resetsAt });
  }
  const all = await global.reserve(estimate, caps.globalTokensPerDay);
  if (!all.ok) {
    await caller.refund(estimate);
    return apiError(503, `The gateway's shared daily capacity is used up. Resets ${resetsAt}.`, 'rate_limit_error', { resetsAt });
  }

  let result: Web4ChatCompletionResponse;
  try {
    result = await runWeb4ChatCompletion(req, auth, env);
  } catch (err) {
    await Promise.allSettled([caller.refund(estimate), global.refund(estimate)]);
    console.error('[ai-gateway] model call failed:', err);
    return apiError(502, 'The model call failed; nothing was charged', 'upstream_error');
  }

  const charged = chargedTokens(result.usage.total_tokens * weight, estimate);
  const receipt: AiReceipt = {
    id: result.id,
    createdAt: Date.now(),
    model: result.model,
    provider: result.passki.provider,
    promptTokens: result.usage.prompt_tokens,
    completionTokens: result.usage.completion_tokens,
    chargedTokens: charged,
    requestSha256: await sha256Hex(bodyText),
  };
  const [settled] = await Promise.all([caller.settle(estimate, charged, receipt), global.settle(estimate, charged)]);
  result.passki.receipt = receipt;
  result.passki.quota = { scope, usedToday: settled.usedToday, capPerDay: cap, resetsAt, quotaWeight: weight };
  return jsonResponse(result, 200, { 'x-passki-tokens-remaining': String(Math.max(0, cap - settled.usedToday)) });
}

/**
 * GET /api/ai/v1/usage — today's usage and recent receipts for the caller:
 * a signed agent (sign over an empty body) or, unsigned, the caller's IP bucket.
 */
export async function handleUsageRequest(request: Request, env: Web4GatewayEnv, resolveName: NameAddressResolver, getAgentByName: AiAgentLookup = defaultAiAgentLookup): Promise<Response> {
  if (!env.PASSKI_AI_AGENT) return apiError(503, 'Open-model gateway is not configured', 'unavailable');
  const authOutcome = await resolveWeb4Auth(request.headers, '', resolveName);
  if (!authOutcome.ok) return apiError(authOutcome.status, authOutcome.error, 'authentication_error');
  const { key, scope, cap } = await callerScope(request, authOutcome.auth, env);
  const agent = await getAgentByName(env.PASSKI_AI_AGENT, key);
  const limit = Number(new URL(request.url).searchParams.get('limit') || 20);
  const u = await agent.usage(limit);
  return jsonResponse({
    scope,
    name: authOutcome.auth.verifiedHandle,
    day: u.day,
    usedToday: u.usedToday,
    capPerDay: cap,
    resetsAt: nextUtcMidnight(),
    receipts: u.receipts,
  });
}

function escHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Interactive Web4 Open-Model Console HTML (`GET /ai`). */
export function renderWeb4AiConsoleHtml(): string {
  const modelOptions = OPEN_MODELS.map(
    (m) =>
      `<option value="${escHtml(m.id)}"${m.id === 'deepseek-v4.1-flash-1214' ? ' selected' : ''}${m.defaultReasoningEffort ? ' data-reasoning="1"' : ''}>${escHtml(m.name)} · ${escHtml(m.license)}${m.supportsTools ? ' · Web3 Tools' : ''}</option>`,
  ).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Passki AI — open models for people and agents</title>
  <meta name="description" content="Use open-weight models (Llama 3.3 70B, DeepSeek V4.1 Flash 1214, Qwen 2.5 Coder, Gemma 4 26B) through an OpenAI-compatible API. No API key: agents sign requests with their .passki.eth post-quantum key." />
  <link rel="canonical" href="https://passki.xyz/ai" />
  <meta property="og:title" content="Passki AI — open models for people and agents" />
  <meta property="og:description" content="OpenAI-compatible open-weight models. No API key: agents sign with their .passki.eth post-quantum key and get receipts for every call." />
  <meta property="og:url" content="https://passki.xyz/ai" />
  <meta property="og:image" content="https://passki.xyz/assets/ski-512.png" />
  <link rel="icon" href="/assets/diamond-192.png" type="image/png" />
  <style>
    :root { --bg:#050811; --card:#0b1222; --line:rgba(148,163,184,0.22); --text:#f1f5f9; --muted:#94a3b8; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:Inter,system-ui,-apple-system,sans-serif; background:radial-gradient(circle at 18% 0%,#111e3d 0%,#050811 58%); color:var(--text); min-height:100vh; }
    a { color:#93c5fd; text-decoration:none; }
    code, pre { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .wrap { max-width:980px; margin:0 auto; padding:20px 16px 64px; }
    .topbar { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:18px; flex-wrap:wrap; }
    .brand { display:flex; align-items:center; gap:10px; font-weight:800; color:#fff; font-size:1.05rem; }
    .brand img { width:28px; height:28px; border-radius:7px; }
    .nav { display:flex; gap:8px; flex-wrap:wrap; }
    .nav a { font-size:0.82rem; color:var(--muted); padding:6px 10px; border-radius:9px; border:1px solid transparent; }
    .nav a:hover { color:#fff; border-color:var(--line); background:rgba(255,255,255,0.05); }
    .hero { margin-bottom:16px; }
    .kicker { font-size:0.72rem; font-family:ui-monospace,monospace; font-weight:700; letter-spacing:0.1em; color:#38bdf8; margin-bottom:6px; }
    h1 { margin:0 0 8px; font-size:clamp(1.6rem,4vw,2.35rem); letter-spacing:-0.03em; }
    .sub { margin:0; color:#cbd5e1; font-size:0.95rem; line-height:1.5; max-width:760px; }
    .card { background:rgba(11,18,34,0.88); border:1px solid var(--line); border-radius:18px; padding:18px; margin-bottom:14px; backdrop-filter:blur(10px); }
    .controls { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; margin-bottom:12px; }
    .control-group { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    select { background:#0f172a; color:#f8fafc; border:1px solid var(--line); border-radius:10px; padding:9px 12px; font-size:0.84rem; max-width:100%; }
    .toggle { display:inline-flex; align-items:center; gap:8px; font-size:0.82rem; color:#cbd5e1; cursor:pointer; }
    .prompts { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px; }
    .chip { background:rgba(59,130,246,0.12); border:1px solid rgba(96,165,250,0.35); color:#dbeafe; border-radius:999px; padding:6px 12px; font-size:0.78rem; cursor:pointer; }
    .chip:hover { background:rgba(59,130,246,0.24); border-color:#93c5fd; }
    .chat-log { min-height:240px; max-height:520px; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding:12px; border-radius:12px; background:rgba(5,8,17,0.72); border:1px solid rgba(148,163,184,0.15); margin-bottom:12px; }
    .msg { padding:12px 14px; border-radius:12px; font-size:0.9rem; line-height:1.55; white-space:pre-wrap; word-break:break-word; }
    .msg.user { align-self:flex-end; max-width:85%; background:linear-gradient(135deg,#1d4ed8,#0284c7); color:#fff; }
    .msg.assistant { align-self:flex-start; max-width:94%; background:rgba(30,41,59,0.8); border:1px solid var(--line); color:#f1f5f9; }
    .thinking { margin-top:8px; border:1px solid rgba(148,163,184,0.22); border-radius:8px; padding:6px 10px; background:rgba(15,23,42,0.55); }
    .thinking summary { cursor:pointer; font-size:0.75rem; font-family:ui-monospace,monospace; color:#93c5fd; user-select:none; }
    .thinking-body { margin-top:6px; font-size:0.8rem; color:#cbd5e1; white-space:pre-wrap; }
    .msg-meta { font-size:0.72rem; font-family:ui-monospace,monospace; color:#94a3b8; margin-top:8px; }
    .traces { margin-top:8px; display:flex; flex-direction:column; gap:6px; }
    .trace-pill { font-size:0.75rem; font-family:ui-monospace,monospace; padding:6px 10px; border-radius:8px; background:rgba(16,185,129,0.12); border:1px solid rgba(52,211,153,0.32); color:#a7f3d0; }
    .composer { display:flex; gap:8px; }
    .composer input { flex:1; min-width:0; padding:12px 14px; border-radius:11px; border:1px solid var(--line); background:#0f172a; color:#fff; font-size:0.94rem; outline:none; }
    .composer input:focus { border-color:#60a5fa; }
    .btn { padding:11px 18px; border-radius:11px; border:1px solid rgba(147,197,253,0.45); background:linear-gradient(135deg,#2563eb,#0ea5e9); color:#fff; font-weight:700; font-size:0.88rem; cursor:pointer; }
    .btn:disabled { opacity:0.5; cursor:wait; }
    pre { margin:10px 0 0; padding:12px; border-radius:10px; background:#070c18; border:1px solid var(--line); overflow-x:auto; font-size:0.78rem; color:#bae6fd; line-height:1.5; }
    .sec-h { margin:0 0 6px; font-size:0.98rem; }
    .sec-p { margin:0; font-size:0.82rem; color:var(--muted); line-height:1.5; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <a class="brand" href="/"><img src="/assets/ski-192.png" alt="Passki" />Passki AI · Open models</a>
      <nav class="nav">
        <a href="/">Wallet</a>
        <a href="/demo">Live Proof</a>
        <a href="/check">Check .eth</a>
        <a href="/developers">Developers</a>
        <a href="/api/ai/v1/models" target="_blank" rel="noopener">Models JSON &#8599;</a>
      </nav>
    </header>

    <section class="hero">
      <div class="kicker">OPEN MODELS &middot; CLOUDFLARE WORKERS AI &middot; FOR PEOPLE AND AGENTS</div>
      <h1>DeepSeek V4.1 Flash 1214 &amp; open models, signed by your agent&rsquo;s name.</h1>
      <p class="sub">Open-weight models (DeepSeek V4.1 Flash 1214, Llama 3.3 70B, Qwen 2.5 Coder, Gemma 4 26B) on Cloudflare Workers AI, with read-only Passki tools: resolve a name, audit a <code>.eth</code> name, check a post-quantum key, build a payment link. Free within a daily token limit; agents that sign with their <code>.passki.eth</code> key get a higher limit and a receipt for every call.</p>
    </section>

    <section class="card">
      <div class="controls">
        <div class="control-group">
          <select id="ai-model" aria-label="Choose open-weight model">${modelOptions}</select>
          <select id="ai-effort" aria-label="Reasoning effort">
            <option value="low" selected>Reasoning: Low (default)</option>
            <option value="none">Reasoning: Off (fastest)</option>
            <option value="high">Reasoning: High</option>
          </select>
        </div>
        <label class="toggle">
          <input type="checkbox" id="ai-tools" checked />
          <span>Passki tools (names, .eth audit, PQ keys, payment links, gift card search)</span>
        </label>
      </div>

      <div class="prompts">
        <button type="button" class="chip" data-prompt="Audit vitalik.eth vs brando.passki.eth live on Ethereum Mainnet and compare their scores.">Compare vitalik.eth vs brando.passki.eth</button>
        <button type="button" class="chip" data-prompt="Resolve brando.passki.eth across all blockchains.">Resolve brando.passki.eth</button>
        <button type="button" class="chip" data-prompt="Make a $10 payment link for brando.">$10 payment link for brando</button>
        <button type="button" class="chip" data-prompt="Search gift cards for Amazon or Uber.">Gift cards: Amazon / Uber</button>
      </div>

      <div class="chat-log" id="chat-log">
        <div class="msg assistant">Ready. Pick a model and ask anything, or ask me to audit a <code>.eth</code> name, resolve a handle, check a post-quantum key or make a payment link.<div class="msg-meta">Open weights · no API key · free daily limit per visitor</div></div>
      </div>

      <form class="composer" id="chat-form">
        <input id="chat-input" type="text" placeholder="Ask DeepSeek V4.1 Flash 1214 anything — e.g. Audit vitalik.eth on Mainnet..." autocomplete="off" />
        <button type="submit" class="btn" id="chat-send">Send</button>
      </form>
    </section>

    <section class="card">
      <h2 class="sec-h">DeepSeek V4.1 Flash 1214 &middot; $0.005 per call</h2>
      <p class="sec-p" style="margin-bottom:12px">Pay per call in USDC over Sui Agent Payments (SuiPay MPP), from a stealth address with sponsored gas. No account, no API key.</p>
      <a class="btn" href="/demo" style="display:inline-block;text-decoration:none">See a live paid call</a>
    </section>

    <section class="card">
      <h2 class="sec-h">OpenAI-compatible API</h2>
      <p class="sec-p">Base URL <code>https://passki.xyz/api/ai/v1</code> (<code>/models</code>, <code>/chat/completions</code> without streaming, <code>/usage</code>). Unsigned calls share a small daily limit per IP. An agent made with <code>@passki/agent</code> signs each request with its <code>.passki.eth</code> ML-DSA-65 key (<code>X-Passki-Name</code>, <code>-Address</code>, <code>-Timestamp</code>, <code>-Signature</code> over the body hash) for a higher limit and receipts at <code>/usage</code>.</p>
      <pre>curl https://passki.xyz/api/ai/v1/chat/completions \\
  -H 'content-type: application/json' \\
  -d '{
    "model": "deepseek-v4.1-flash-1214",
    "reasoning_effort": "low",
    "passki_tools": true,
    "messages": [{"role": "user", "content": "Audit vitalik.eth"}]
  }'

# or pay $0.005 USDC/call via SuiPay MPP (stealth + sponsored gas):
node passki-agent.mjs fetch juno-agent \\
  https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214 \\
  --method POST --data '{"prompt":"Audit vitalik.eth","reasoning_effort":"low"}' \\
  --suipay-grant 0x&lt;grantId&gt; --stealth --sponsor-gas</pre>
    </section>
  </div>

  <script>
    (function () {
      var form = document.getElementById('chat-form');
      var input = document.getElementById('chat-input');
      var log = document.getElementById('chat-log');
      var sendBtn = document.getElementById('chat-send');
      var modelSel = document.getElementById('ai-model');
      var effortSel = document.getElementById('ai-effort');
      var toolsBox = document.getElementById('ai-tools');
      var history = [];

      function syncEffortVisibility() {
        var opt = modelSel.options[modelSel.selectedIndex];
        effortSel.hidden = !(opt && opt.getAttribute('data-reasoning') === '1');
      }
      modelSel.addEventListener('change', syncEffortVisibility);
      syncEffortVisibility();

      function appendMsg(role, text, meta, traces, reasoning) {
        var div = document.createElement('div');
        div.className = 'msg ' + role;
        var body = document.createElement('div');
        body.textContent = text;
        div.appendChild(body);
        if (reasoning) {
          var det = document.createElement('details');
          det.className = 'thinking';
          var sum = document.createElement('summary');
          sum.textContent = 'Reasoning';
          var rBody = document.createElement('div');
          rBody.className = 'thinking-body';
          rBody.textContent = reasoning;
          det.appendChild(sum);
          det.appendChild(rBody);
          div.appendChild(det);
        }
        if (traces && traces.length) {
          var wrap = document.createElement('div');
          wrap.className = 'traces';
          traces.forEach(function (t) {
            var p = document.createElement('div');
            p.className = 'trace-pill';
            p.textContent = (t.ok ? '✓ ' : '✗ ') + t.tool + ' (' + t.ms + 'ms) — ' + t.summary;
            wrap.appendChild(p);
          });
          div.appendChild(wrap);
        }
        if (meta) {
          var m = document.createElement('div');
          m.className = 'msg-meta';
          m.textContent = meta;
          div.appendChild(m);
        }
        log.appendChild(div);
        log.scrollTop = log.scrollHeight;
        return div;
      }

      async function sendPrompt(text) {
        var trimmed = (text || '').trim();
        if (!trimmed) return;
        appendMsg('user', trimmed);
        history.push({ role: 'user', content: trimmed });
        input.value = '';
        sendBtn.disabled = true;
        var pending = appendMsg('assistant', 'Thinking…');
        try {
          var payload = {
            model: modelSel.value,
            passki_tools: toolsBox.checked,
            messages: history.slice(-8)
          };
          if (!effortSel.hidden) payload.reasoning_effort = effortSel.value;
          var res = await fetch('/api/ai/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload)
          });
          var data = await res.json();
          pending.remove();
          if (!res.ok) {
            appendMsg('assistant', (data && data.error && (data.error.message || data.error)) || 'Request failed (' + res.status + ')');
          } else {
            var msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
            var reply = msg.content || '';
            var reasoning = msg.reasoning_content || msg.reasoning || '';
            var assistantTurn = { role: 'assistant', content: reply };
            if (reasoning) assistantTurn.reasoning_content = reasoning;
            history.push(assistantTurn);
            var pk = data.passki || {};
            var q = pk.quota || {};
            var meta = (data.model || '') + ' (' + (pk.license || 'open weights') + ') · ' + ((data.usage && data.usage.total_tokens) || 0) + ' tokens · today ' + (q.usedToday || 0) + '/' + (q.capPerDay || '?');
            appendMsg('assistant', reply, meta, pk.toolTrace || [], reasoning);
          }
        } catch (err) {
          pending.remove();
          appendMsg('assistant', 'Network error reaching the gateway.');
        } finally {
          sendBtn.disabled = false;
          input.focus();
        }
      }

      form.addEventListener('submit', function (e) {
        e.preventDefault();
        sendPrompt(input.value);
      });
      document.querySelectorAll('[data-prompt]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          sendPrompt(btn.getAttribute('data-prompt') || '');
        });
      });
    })();
  </script>
</body>
</html>`;
}
