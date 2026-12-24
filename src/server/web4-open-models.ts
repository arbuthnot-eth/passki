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
 *   POST /api/ai/v1/chat/completions — chat completion (JSON or stream: true SSE; free quota, signed agent, or prepaid pass via Bearer/X-Passki-Pass)
 *   GET  /api/ai/v1/usage            — caller's usage today + receipts
 */
import {
  attachGroundingToResponse,
  groundWithBraveSearch,
  injectGroundingMessage,
  parseWebSearchOption,
  type GroundingResult,
} from './brave-ai-grounding.js';
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';
import type { PasskiLicenseLedger } from './agents/passki-license-ledger.js';
import {
  OPENROUTER_PAID_ENTRIES,
  OPENROUTER_ROUTE_PATH,
  PAID_MODELS,
  PAID_SWITCHER_PATH,
  PASS_CALLS,
  PASS_LEDGER_NAME,
  PASS_MAX_PROMPT_BYTES,
  extractPassSecret,
  hashPassSecret,
  isPassSecretValid,
  type PaidModelSpec,
  type PassLedger,
} from './openrouter-suipay.js';
import { resolveHandleProfile, normalizeHandleLabel, parsePaymentAmountUsd } from './handle-profile.js';
import { auditEnsNameLive, normalizeAuditName } from './ens-audit-page.js';
import { parsePqRecord, pqNameLabel } from './pq-names.js';
import {
  BAT_ETH_CONTRACT,
  BAT_HOLDER_MIN_BAT,
  BAT_HOLDER_QUOTA_MULTIPLIER,
  BAT_PASS_AMOUNT,
  BAT_PASS_CALLS,
  BAT_PASS_DAYS,
  BAT_SOLANA_MINT,
} from '../bat-tokens.js';
import {
  checkBatHolder,
  extractBatHolderHint,
  type AliasChainsResolver,
  type BatHolderDeps,
  type BatHolderEnv,
  type BatHolderStatus,
} from './bat-holder.js';
import { buildAiRequestMessage, sha256Hex } from '../passki-ai-message.js';
import { verifyPersonalMessageSignaturePQ, MLDSA65_FLAG } from '../sui-pq.js';
// 'agents' is loaded lazily in the default lookup: it pulls in Workers-only modules.
/** How handlers reach a metering Durable Object; injectable so tests needn't mock 'agents'. */
export type AiAgentLookup = (ns: DurableObjectNamespace<PasskiAiAgent>, name: string) => Promise<Pick<PasskiAiAgent, 'reserve' | 'settle' | 'refund' | 'usage'>>;
const defaultAiAgentLookup: AiAgentLookup = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;
/** How handlers reach the prepaid pass ledger Durable Object; injectable for tests. */
export type PassLedgerLookup = (ns: DurableObjectNamespace<PasskiLicenseLedger>, name: string) => Promise<PassLedger>;
const defaultPassLedgerLookup: PassLedgerLookup = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;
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
    id: 'inkling-2-small',
    cfModel: '@cf/thinkingmachines/inkling-2-small',
    aliases: ['inkling', 'inkling-2'],
    name: 'Inkling 2 Small',
    family: 'Thinking Machines',
    license: 'Apache 2.0',
    contextWindow: 1_048_576,
    supportsTools: true,
    defaultReasoningEffort: 'high',
    quotaWeight: 3,
    tagline: 'Thinking Machines 594B/18B MoE with 1M context, reasoning, vision, and tool calling',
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
  {
    id: 'llama-4-scout-17b-16e-instruct',
    cfModel: '@cf/meta/llama-4-scout-17b-16e-instruct',
    aliases: ['llama-4-scout', 'llama-4-scout-17b'],
    name: 'Llama 4 Scout 17B 16E',
    family: 'Meta Llama',
    license: 'Llama 4 Community License',
    contextWindow: 131_000,
    supportsTools: true,
    quotaWeight: 2,
    tagline: 'Meta Llama 4 Scout MoE with vision and tool calling',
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
  mode: 'passki-name' | 'prepaid-pass' | 'community';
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
const PREPAID_PASS_AUTH: Web4AuthResult = { mode: 'prepaid-pass', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false };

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

export interface ChatMessageContentPart {
  type?: string;
  text?: unknown;
  [key: string]: unknown;
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatMessageContentPart[];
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

/**
 * Flatten OpenAI-style message content (either a string or an array of content
 * blocks like Brave Leo's `[{ type: "text", text: "..." }]`) into plain text.
 */
export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as ChatMessageContentPart;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.length > 0) {
      parts.push(b.text);
    }
  }
  return parts.join('\n\n');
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

const WEB4_PLAIN_SYSTEM_PROMPT = 'You are a concise, helpful open-weight AI assistant served by passki.xyz.';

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
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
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
    quota?: { scope: 'name' | 'ip'; usedToday: number; capPerDay: number; resetsAt: string; quotaWeight?: number; batHolder?: boolean; batMultiplier?: number };
    pass?: { callsLeft: number };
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
  /** UTF-8 bytes across all valid caller messages before per-message slicing. */
  rawPromptBytes: number;
}

const CHAT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function assistantToolCalls(message: ChatMessageInput | null | undefined): ChatMessageInput['tool_calls'] | undefined {
  return message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0
    ? message.tool_calls
    : undefined;
}

/** Size of a message's tool_calls / tool_call_id / name, so they count toward the prompt limit like its text does. */
const toolFieldBytes = (tool: Record<string, unknown>) => (Object.keys(tool).length ? new TextEncoder().encode(JSON.stringify(tool)).length : 0);

/** Normalize a request into exactly what will be sent to the model. */
export function planChat(req: Web4ChatRequest): ChatPlan {
  const spec = resolveOpenModel(req.model);
  const streaming = req.stream === true;
  // Standard OpenAI streaming clients (e.g. Brave Leo BYOM) don't expect Passki's
  // custom Web3 tool loop unless they explicitly opt in with passki_tools: true.
  const toolsEnabled = (streaming ? req.passki_tools === true : req.passki_tools !== false) && spec.supportsTools;
  const requestedEffort = typeof req.reasoning_effort === 'string' ? req.reasoning_effort.trim().toLowerCase() : '';
  const reasoningEffort: ReasoningEffort | undefined = spec.defaultReasoningEffort
    ? (REASONING_EFFORTS.has(requestedEffort) ? (requestedEffort as ReasoningEffort) : spec.defaultReasoningEffort)
    : undefined;
  const defaultMaxTokens = reasoningEffort !== undefined && reasoningEffort !== 'none' ? 1024 : 768;
  const maxTokens = Math.min(Math.max(Math.floor(Number(req.max_tokens) || defaultMaxTokens), 64), 2048);
  const temperature = typeof req.temperature === 'number' && Number.isFinite(req.temperature)
    ? Math.min(Math.max(req.temperature, 0), 1.5)
    : 0.3;

  const enc = new TextEncoder();
  const extracted = (Array.isArray(req.messages) ? req.messages : [])
    .filter((m) => m && CHAT_ROLES.has(m.role))
    .map((m) => {
      const content = extractMessageText(m.content);
      const reasoning = m.role === 'assistant' ? assistantReasoningContent(m) : '';
      const tool: Record<string, unknown> = {};
      const toolCalls = assistantToolCalls(m);
      if (toolCalls) tool.tool_calls = toolCalls;
      if (m.role === 'tool') {
        if (typeof m.tool_call_id === 'string' && m.tool_call_id) tool.tool_call_id = m.tool_call_id;
        if (typeof m.name === 'string' && m.name) tool.name = m.name;
      }
      return { role: m.role, content, reasoning, tool };
    })
    .filter((m) => m.role === 'tool' || m.tool.tool_calls || m.content.trim().length > 0);
  const rawPromptBytes = extracted.reduce(
    (n, m) => n + enc.encode(m.content).length + (m.reasoning ? enc.encode(m.reasoning).length : 0) + toolFieldBytes(m.tool),
    0,
  );

  // Preserve the caller's system prompt (e.g. Brave Leo's instructions) even on long multi-turn chats.
  const systemIdx = extracted.findIndex((m) => m.role === 'system');
  const systemMsg = systemIdx >= 0 ? extracted[systemIdx]! : null;
  const nonSystem = systemIdx >= 0 ? extracted.filter((_, i) => i !== systemIdx) : extracted;
  const kept = systemMsg ? [systemMsg, ...nonSystem.slice(-11)] : nonSystem.slice(-12);
  const userMessages = kept.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content.slice(0, PASS_MAX_PROMPT_BYTES), ...m.tool };
    if (m.role === 'assistant' && m.reasoning) {
      out.reasoning_content = m.reasoning.slice(0, PASS_MAX_PROMPT_BYTES);
    }
    return out;
  });

  const convo: Array<Record<string, unknown>> = systemMsg
    ? [...userMessages]
    : [{ role: 'system', content: toolsEnabled ? WEB4_SYSTEM_PROMPT : WEB4_PLAIN_SYSTEM_PROMPT }, ...userMessages];
  const promptChars = convo.reduce((n, m) => n + String(m.content).length + String(m.reasoning_content || '').length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0)
    + (toolsEnabled ? JSON.stringify(PASSKI_WEB3_TOOLS).length : 0);

  return { spec, toolsEnabled, reasoningEffort, maxTokens, temperature, convo, promptChars, rawPromptBytes };
}

/** Run an OpenAI-compatible chat completion on an open-weight model with optional live Passki tools. */
export async function runWeb4ChatCompletion(
  req: Web4ChatRequest,
  auth: Web4AuthResult,
  env: Web4AiEnv,
  precomputedPlan?: ChatPlan,
): Promise<Web4ChatCompletionResponse> {
  if (!env.AI) {
    throw new Error('Workers AI binding is not configured on this worker');
  }

  const { spec, toolsEnabled, reasoningEffort, maxTokens, temperature, convo } = precomputedPlan ?? planChat(req);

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

// ── SSE streaming helpers ─────────────────────────────────────────────

interface StreamUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

interface StreamSettlementHooks {
  onComplete: (usage: StreamUsage, id: string) => Promise<void>;
  onFailure: () => Promise<boolean | void>;
  waitUntil?: (p: Promise<unknown>) => void;
}

const sseEnc = new TextEncoder();

function coerceDeltaText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

function isReadableStream(v: unknown): v is ReadableStream<Uint8Array> {
  return Boolean(v && typeof v === 'object' && typeof (v as ReadableStream).getReader === 'function');
}

function extractUpstreamStreamError(parsed: Record<string, unknown>): string | null {
  if (parsed.error) {
    if (typeof parsed.error === 'string') return parsed.error;
    if (typeof parsed.error === 'object' && typeof (parsed.error as Record<string, unknown>).message === 'string') {
      return (parsed.error as Record<string, unknown>).message as string;
    }
    return 'Upstream model stream error';
  }
  if (parsed.success === false && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const first = parsed.errors[0] as Record<string, unknown> | string;
    if (typeof first === 'string') return first;
    if (first && typeof first === 'object' && typeof first.message === 'string') return first.message;
    return 'Upstream model stream error';
  }
  return null;
}

function encodeSseChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, string>,
  finishReason: string | null,
): Uint8Array {
  return sseEnc.encode(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`,
  );
}

function createStaticSseStream(
  id: string,
  created: number,
  model: string,
  content: string,
  reasoning: string,
  usage: StreamUsage,
  includeUsage: boolean,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const delta: Record<string, string> = { role: 'assistant', content: content || 'No response generated.' };
      if (reasoning) delta.reasoning_content = reasoning;
      controller.enqueue(encodeSseChunk(id, created, model, delta, null));
      controller.enqueue(encodeSseChunk(id, created, model, {}, 'stop'));
      if (includeUsage && usage.total_tokens > 0) {
        controller.enqueue(sseEnc.encode(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage })}\n\n`));
      }
      controller.enqueue(sseEnc.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

/**
 * Normalize a Workers AI SSE ReadableStream (either OpenAI `choices[0].delta` or
 * legacy `{ response }` chunks, including numeric deltas) into standard OpenAI
 * `chat.completion.chunk` SSE events, settling or refunding before `[DONE]`.
 */
function normalizeWorkersAiSseStream(
  upstream: ReadableStream<Uint8Array>,
  opts: { id: string; created: number; model: string; includeUsage: boolean },
  hooks: StreamSettlementHooks,
): ReadableStream<Uint8Array> {
  const reader = upstream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sentRole = false;
  let emittedAnyOutput = false;
  let lastFinishReason: string | null = null;
  let settlePromise: Promise<void> | null = null;
  let cancelled = false;
  let upstreamErrorMessage: string | null = null;
  let seenUsage: StreamUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  const settleOnce = (ok: boolean): Promise<void> => {
    if (settlePromise) return settlePromise;
    settlePromise = (async () => {
      try {
        if (ok) await hooks.onComplete(seenUsage, opts.id);
        else await hooks.onFailure();
      } catch (err) {
        console.error('[ai-gateway] stream settlement failed:', err);
      }
    })();
    return settlePromise;
  };

  const handleDataLine = (line: string, controller: ReadableStreamDefaultController<Uint8Array>): 'done' | 'emitted' | 'error' | 'continue' => {
    if (!line.startsWith('data:')) return 'continue';
    const payload = line.slice(5).trim();
    if (!payload) return 'continue';
    // Only stop when the entire SSE data payload is literally [DONE] (never substring match).
    if (payload === '[DONE]') return 'done';

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return 'continue';
    }

    const inBandError = extractUpstreamStreamError(parsed);
    if (inBandError) {
      upstreamErrorMessage = inBandError;
      return 'error';
    }

    if (parsed.usage && typeof parsed.usage === 'object') {
      const u = parsed.usage as Record<string, unknown>;
      const prompt = Number(u.prompt_tokens ?? 0);
      const completion = Number(u.completion_tokens ?? 0);
      const total = Number(u.total_tokens ?? (prompt + completion));
      if (Number.isFinite(total) && total > 0) {
        seenUsage = {
          prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
          completion_tokens: Number.isFinite(completion) ? completion : 0,
          total_tokens: total,
        };
      }
    }

    const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : null;
    const choice0 = choices?.[0];
    const deltaObj = choice0?.delta && typeof choice0.delta === 'object' ? (choice0.delta as Record<string, unknown>) : null;
    const finish = typeof choice0?.finish_reason === 'string' && choice0.finish_reason ? choice0.finish_reason : null;
    if (finish) lastFinishReason = finish;

    let textDelta = '';
    if (deltaObj && 'content' in deltaObj) {
      textDelta = coerceDeltaText(deltaObj.content);
    } else if (!choices && 'response' in parsed) {
      textDelta = coerceDeltaText(parsed.response);
    }
    const reasoningDelta = deltaObj
      ? coerceDeltaText(deltaObj.reasoning_content ?? deltaObj.reasoning)
      : '';

    if (textDelta || reasoningDelta) {
      const outDelta: Record<string, string> = {};
      if (!sentRole) {
        outDelta.role = 'assistant';
        sentRole = true;
      }
      if (textDelta) outDelta.content = textDelta;
      if (reasoningDelta) outDelta.reasoning_content = reasoningDelta;
      controller.enqueue(encodeSseChunk(opts.id, opts.created, opts.model, outDelta, null));
      emittedAnyOutput = true;
      return 'emitted';
    }
    return 'continue';
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (cancelled) return;
          if (value) {
            buffer += decoder.decode(value, { stream: true });
          }
          if (done) {
            buffer += decoder.decode();
          }
          const lines = buffer.split(/\r?\n/);
          buffer = done ? '' : (lines.pop() ?? '');

          let sawDoneMarker = false;
          let enqueuedThisPull = false;
          for (const line of lines) {
            const status = handleDataLine(line, controller);
            if (status === 'error') {
              await reader.cancel().catch(() => {});
              await settleOnce(emittedAnyOutput);
              if (!cancelled) controller.error(new Error(upstreamErrorMessage || 'Upstream model stream error'));
              return;
            }
            if (status === 'done') {
              sawDoneMarker = true;
              break;
            }
            if (status === 'emitted') enqueuedThisPull = true;
          }

          if (sawDoneMarker || done) {
            if (sawDoneMarker && !done) {
              await reader.cancel().catch(() => {});
            }
            if (!emittedAnyOutput && !lastFinishReason) {
              await settleOnce(false);
              if (!cancelled) controller.error(new Error('Upstream model returned an empty stream'));
              return;
            }
            // Settle BEFORE emitting [DONE] so clients closing immediately on [DONE] cannot race DO completion.
            await settleOnce(true);
            if (cancelled) return;
            controller.enqueue(encodeSseChunk(opts.id, opts.created, opts.model, {}, lastFinishReason || 'stop'));
            if (opts.includeUsage && seenUsage.total_tokens > 0) {
              controller.enqueue(
                sseEnc.encode(
                  `data: ${JSON.stringify({ id: opts.id, object: 'chat.completion.chunk', created: opts.created, model: opts.model, choices: [], usage: seenUsage })}\n\n`,
                ),
              );
            }
            controller.enqueue(sseEnc.encode('data: [DONE]\n\n'));
            controller.close();
            return;
          }

          // WHATWG Streams requires pull() to enqueue or close before returning, otherwise the stream stalls.
          if (enqueuedThisPull) return;
        }
      } catch (err) {
        if (cancelled) return;
        await settleOnce(emittedAnyOutput);
        controller.error(err);
      }
    },
    async cancel() {
      cancelled = true;
      await reader.cancel().catch(() => {});
      // Client-initiated abort still settles the reservation/call so pre-TTFT aborts cannot bypass quotas.
      const p = settleOnce(true);
      hooks.waitUntil?.(p);
      await p;
    },
  });
}

// ── HTTP handlers (wired in index.ts) ─────────────────────────────────

export interface Web4GatewayEnv extends Web4AiEnv, AiCapEnv, BatHolderEnv {
  /** Optional Brave Search subscription token; when set, web_search grounding is sponsored. */
  BRAVE_SEARCH_API_KEY?: string;
  PASSKI_AI_AGENT?: DurableObjectNamespace<PasskiAiAgent>;
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  CF_IP_SALT?: string;
}

export interface ChatCompletionsDeps {
  getPassLedger?: PassLedgerLookup;
  resolveAliasChains?: AliasChainsResolver;
  batFetch?: typeof fetch;
  /** Mockable fetch for Brave Search grounding (tests). */
  braveSearchFetch?: typeof fetch;
  now?: () => number;
  waitUntil?: (p: Promise<unknown>) => void;
}

const MAX_BODY_BYTES = 128 * 1024;
const PASS_ELIGIBLE_MODELS = OPEN_MODELS.filter((m) => quotaWeightOf(m) === 1).map((m) => m.id);

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

function sseResponse(stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Response {
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', ...headers },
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

async function callerScope(
  request: Request,
  auth: Web4AuthResult,
  env: Web4GatewayEnv,
  batDeps?: BatHolderDeps,
): Promise<{
  key: string;
  scope: 'name' | 'ip';
  cap: number;
  caps: ReturnType<typeof resolveAiCaps>;
  batHolder: BatHolderStatus | null;
}> {
  const caps = resolveAiCaps(env);
  const hint = extractBatHolderHint(request, auth.label);
  let batHolder: BatHolderStatus | null = null;
  if (hint) {
    batHolder = await checkBatHolder(hint, env, batDeps).catch(() => null);
  }
  const mult = batHolder?.isHolder ? batHolder.quotaMultiplier : 1;
  if (auth.label) {
    return { key: `name:${auth.label}`, scope: 'name' as const, cap: caps.namedTokensPerDay * mult, caps, batHolder };
  }
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const ipHash = (await sha256Hex(`${env.CF_IP_SALT || 'passki-ai'}:${ip}`)).slice(0, 32);
  return { key: `ip:${ipHash}`, scope: 'ip' as const, cap: caps.anonTokensPerDay * mult, caps, batHolder };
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
    paid: OPENROUTER_PAID_ENTRIES,
    passki: {
      gateway: 'https://passki.xyz/api/ai/v1',
      streaming: true,
      prepaidPass: {
        header: 'Authorization: Bearer <pass-secret> (or X-Passki-Pass)',
        braveLeoByom: 'Paste your $0.50 prepaid pass secret into Brave Leo BYOM API key with endpoint https://passki.xyz/api/ai/v1/chat/completions and model deepseek-v4.1-flash-1214 (Context size: 4000).',
        buyEndpoint: `POST https://passki.xyz${OPENROUTER_ROUTE_PATH}/pass/<sha256-of-secret>`,
        calls: PASS_CALLS,
        priceUsd: 0.5,
        maxPromptBytes: PASS_MAX_PROMPT_BYTES,
        eligibleModels: PASS_ELIGIBLE_MODELS,
      },
      bat: {
        prepaidPass: {
          asset: 'BAT',
          standard: 'SPL',
          network: 'solana:mainnet',
          mint: BAT_SOLANA_MINT,
          requiredBat: BAT_PASS_AMOUNT,
          calls: BAT_PASS_CALLS,
          validDays: BAT_PASS_DAYS,
          termsEndpoint: 'GET https://passki.xyz/api/ai/v1/bat/pass',
          claimEndpoint: `POST https://passki.xyz${OPENROUTER_ROUTE_PATH}/pass/<sha256-of-secret>/bat`,
        },
        holderTier: {
          thresholdBat: BAT_HOLDER_MIN_BAT,
          quotaMultiplier: BAT_HOLDER_QUOTA_MULTIPLIER,
          headers: ['X-Passki-Bat-Address', 'X-Passki-Alias'],
          statusEndpoint: 'GET https://passki.xyz/api/ai/v1/bat/status?address=<eth-or-sol>&alias=<name.passki.eth>',
          contracts: {
            ethereum: BAT_ETH_CONTRACT,
            solana: BAT_SOLANA_MINT,
          },
        },
      },
      privacy: {
        storesPrompts: false,
        storesPageContent: false,
        storesReplies: false,
        upstreamProvider: 'Cloudflare Workers AI',
        freeTierStored: 'Daily token counter per salted IP hash (or .passki.eth name) plus receipt metadata (model, token counts, SHA-256 hash of request body).',
        prepaidPassStored: 'Pass secret SHA-256 hash and remaining call count only (no secret, no IP, no prompts).',
        policyUrl: 'https://passki.xyz/privacy',
      },
      pricing: {
        priceUsd: 0,
        priceUsdFormatted: '$0.00',
        unit: 'per call',
        quota: { anonymousTokensPerDay: caps.anonTokensPerDay, signedAgentTokensPerDay: caps.namedTokensPerDay },
      },
      payment: {
        required: false,
        suipay: { required: false, note: 'Free /api/ai/v1/chat/completions does not charge. For paid models over Sui Agent Payments (SuiPay) or Base x402, POST https://passki.xyz/api/ai/v1/openrouter/chat/completions with body.model (default deepseek-v4.1-flash-1214, $0.005 USDC/call) or POST https://passki.xyz/api/ai/v1/openrouter/deepseek-v4.1-flash-1214. DeepSeek also sells a $0.50 prepaid pass for 100 calls. Use passki-agent fetch --suipay-grant --stealth --sponsor-gas, or paste a prepaid pass secret into Authorization: Bearer on /api/ai/v1/chat/completions.' },
        x402: { required: false, note: 'No HTTP 402 challenge is issued by /api/ai/v1/chat/completions.' },
      },
      kya: AI_BOUNDARY_KYA,
      capabilities: 'https://passki.xyz/api/capabilities.json',
    },
  });
}

async function runStreamingCall(
  req: Web4ChatRequest,
  plan: ChatPlan,
  auth: Web4AuthResult,
  env: Web4GatewayEnv,
  hooks: StreamSettlementHooks,
  extraHeaders: Record<string, string>,
  formatFailure?: (refunded: boolean) => { message: string; extra?: Record<string, unknown> },
): Promise<Response> {
  const id = `chatcmpl-passki-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  const includeUsage = req.stream_options?.include_usage === true;

  const safeComplete = async (usage: StreamUsage, completionId: string) => {
    try {
      await hooks.onComplete(usage, completionId);
    } catch (err) {
      console.error('[ai-gateway] stream settlement failed:', err);
    }
  };

  const fail502 = async (label: string, err: unknown) => {
    let refunded = true;
    try {
      const res = await hooks.onFailure();
      if (typeof res === 'boolean') refunded = res;
    } catch (refundErr) {
      refunded = false;
      console.error('[ai-gateway] stream refund failed:', refundErr);
    }
    console.error(`[ai-gateway] ${label}:`, err);
    if (formatFailure) {
      const { message, extra } = formatFailure(refunded);
      return apiError(502, message, 'upstream_error', extra);
    }
    return apiError(502, `The model call failed${refunded ? '; nothing was charged' : ''}`, 'upstream_error');
  };

  if (plan.toolsEnabled) {
    let result: Web4ChatCompletionResponse;
    try {
      result = await runWeb4ChatCompletion(req, auth, env, plan);
    } catch (err) {
      return fail502('streaming tool call failed', err);
    }
    await safeComplete(result.usage, result.id);
    const msg = result.choices[0]?.message;
    return sseResponse(
      createStaticSseStream(result.id, result.created, result.model, msg?.content || '', msg?.reasoning_content || msg?.reasoning || '', result.usage, includeUsage),
      extraHeaders,
    );
  }

  const payload: Record<string, unknown> = {
    messages: plan.convo,
    max_tokens: plan.maxTokens,
    temperature: plan.temperature,
    stream: true,
  };
  if (plan.reasoningEffort !== undefined) {
    payload.reasoning_effort = plan.reasoningEffort;
  }

  let raw: unknown;
  try {
    raw = await env.AI!.run(plan.spec.cfModel, payload);
  } catch (err) {
    return fail502('streaming model call failed', err);
  }

  if (isReadableStream(raw)) {
    return sseResponse(
      normalizeWorkersAiSseStream(raw, { id, created, model: plan.spec.id, includeUsage }, hooks),
      extraHeaders,
    );
  }

  const parsed = extractAiTextAndToolCalls(raw);
  await safeComplete(parsed.usage, id);
  return sseResponse(
    createStaticSseStream(id, created, plan.spec.id, parsed.text.trim(), parsed.reasoning.trim(), parsed.usage, includeUsage),
    extraHeaders,
  );
}

/**
 * POST /api/ai/v1/chat/completions
 *
 * Supports both JSON (`stream: false`) and OpenAI SSE (`stream: true`, including Brave Leo BYOM).
 * Auth modes:
 *   1. Prepaid $0.50 pass (`Authorization: Bearer <secret>` or `X-Passki-Pass`): 100 calls,
 *      16 KB prompt cap, 1x models, no Passki tool loop, no daily IP quota.
 *   2. Signed `.passki.eth` agent (`X-Passki-Name/-Address/-Timestamp/-Signature`): higher daily quota + receipts.
 *   3. Anonymous community tier: small daily token quota per salted IP hash.
 */
async function handleChatCompletionsRequestInner(
  request: Request,
  env: Web4GatewayEnv,
  resolveName: NameAddressResolver,
  getAgentByName: AiAgentLookup = defaultAiAgentLookup,
  deps: ChatCompletionsDeps = {},
  groundingSlot: GroundingSlot = {},
): Promise<Response> {
  if (!env.AI) return apiError(503, 'Open-model gateway is not configured', 'unavailable');

  const bodyText = await request.text();
  if (new TextEncoder().encode(bodyText).length > MAX_BODY_BYTES) return apiError(413, 'Request body over 128 KB', 'invalid_request_error');
  let req: Web4ChatRequest;
  try {
    req = JSON.parse(bodyText) as Web4ChatRequest;
  } catch {
    return apiError(400, 'Body must be JSON', 'invalid_request_error');
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) {
    return apiError(400, 'Body must be a JSON object', 'invalid_request_error');
  }

  // ── Optional Brave Search web grounding (`web_search`) — runs before any quota or pass call is used ──
  const wsParsed = parseWebSearchOption((req as Web4ChatRequest & { web_search?: unknown }).web_search);
  if (!wsParsed.ok) return apiError(400, wsParsed.error, 'invalid_request_error');
  let grounded: Extract<GroundingResult, { kind: 'grounded' }> | null = null;
  if (wsParsed.option) {
    const g = await groundWithBraveSearch(wsParsed.option, req, request.headers, {
      fetchFn: deps.braveSearchFetch,
      subscriptionApiKey: env.BRAVE_SEARCH_API_KEY,
      allowStandardX402Headers: true,
      now: deps.now,
    });
    if (g.kind === 'response') return g.response;
    grounded = g;
    groundingSlot.grounded = g;
    req = { ...req, messages: injectGroundingMessage(Array.isArray(req.messages) ? req.messages : [], g.block) };
  }

  const passCred = extractPassSecret(request.headers);
  const streaming = req.stream === true;

  // ── Prepaid $0.50 pass path (Authorization: Bearer <secret> or X-Passki-Pass) ──
  if (passCred !== null) {
    if (!isPassSecretValid(passCred.secret)) {
      return apiError(401, 'Invalid API key / pass secret. Paste your prepaid pass secret (not its SHA-256 hash), or leave the API key blank for the free daily quota.', 'invalid_api_key');
    }
    if (!env.PASSKI_LICENSE_LEDGER) {
      return apiError(503, 'Payment ledger unavailable', 'unavailable');
    }
    if (req.passki_tools === true) {
      return apiError(400, 'Prepaid pass calls are bounded to 1 model call ($0.005) and do not support passki_tools. Omit passki_tools or send passki_tools: false.', 'invalid_request_error');
    }

    // Prepaid pass calls never attach Passki's multi-pass tool loop (strictly 1 model call).
    const passReq: Web4ChatRequest = { ...req, passki_tools: false };
    const plan = planChat(passReq);
    if (!plan.convo.some((m) => m.role === 'user')) return apiError(400, 'messages needs at least one user message', 'invalid_request_error');
    const weight = quotaWeightOf(plan.spec);

    if (plan.rawPromptBytes > PASS_MAX_PROMPT_BYTES) {
      return apiError(
        413,
        `Prompt is too long for a $0.005 prepaid pass call (max ${PASS_MAX_PROMPT_BYTES} bytes). Shorten the message or lower Context size in your client (e.g. 4000 in Brave Leo).`,
        'invalid_request_error',
      );
    }
    if (weight > 1) {
      return apiError(
        400,
        `Prepaid passes cover 1x models (${PASS_ELIGIBLE_MODELS.join(', ')}). ${plan.spec.id} counts ${weight}x against inference cost.`,
        'invalid_request_error',
      );
    }

    const ledger = await (deps.getPassLedger ?? defaultPassLedgerLookup)(env.PASSKI_LICENSE_LEDGER, PASS_LEDGER_NAME);
    const call = await ledger.takeCall(await hashPassSecret(passCred.secret), (deps.now ?? Date.now)());
    if (call.state !== 'go') {
      // Map pass errors to OpenAI/Brave Leo status codes: 401 -> InvalidAPIKey, 429 -> RateLimitReached.
      if (call.state === 'empty') {
        return apiError(429, `This prepaid pass has no calls left. Load ${PASS_CALLS} calls ($0.50) at ${OPENROUTER_ROUTE_PATH}/pass/<sha256 of your secret>.`, 'insufficient_quota');
      }
      const message = call.state === 'expired'
        ? 'This prepaid pass has expired'
        : 'There is no pass for this key. Paste the pass secret itself, not its SHA-256 hash';
      return apiError(401, `${message}. Load ${PASS_CALLS} calls ($0.50) at ${OPENROUTER_ROUTE_PATH}/pass/<sha256 of your secret>.`, call.state === 'expired' ? 'pass_expired' : 'invalid_api_key');
    }

    const passHeaders = { 'x-passki-pass-calls-left': String(call.left) };
    if (streaming) {
      return runStreamingCall(
        passReq,
        plan,
        PREPAID_PASS_AUTH,
        env,
        {
          onComplete: async () => { await Promise.resolve(ledger.callDone(call.token)).catch(() => {}); },
          onFailure: async () => Promise.resolve(ledger.giveCallBack(call.token)).catch(() => false),
          waitUntil: deps.waitUntil,
        },
        passHeaders,
        (back) => ({
          message: `The model call failed${back ? '; this call was not counted' : ''}`,
          extra: { pass: { callsLeft: call.left + (back ? 1 : 0) } },
        }),
      );
    }

    let result: Web4ChatCompletionResponse;
    try {
      result = await runWeb4ChatCompletion(passReq, PREPAID_PASS_AUTH, env, plan);
    } catch (err) {
      const back = await Promise.resolve(ledger.giveCallBack(call.token)).catch(() => false);
      console.error('[ai-gateway] prepaid pass model call failed:', err);
      return apiError(502, `The model call failed${back ? '; this call was not counted' : ''}`, 'upstream_error', { pass: { callsLeft: call.left + (back ? 1 : 0) } });
    }
    await Promise.resolve(ledger.callDone(call.token)).catch(() => {});
    result.passki.pass = { callsLeft: call.left };
    return jsonResponse(result, 200, passHeaders);
  }

  // ── Free / signed .passki.eth daily quota path ──
  if (!env.PASSKI_AI_AGENT) return apiError(503, 'Open-model gateway is not configured', 'unavailable');

  const plan = planChat(req);
  if (!plan.convo.some((m) => m.role === 'user')) return apiError(400, 'messages needs at least one user message', 'invalid_request_error');
  const weight = quotaWeightOf(plan.spec);

  const authOutcome = await resolveWeb4Auth(request.headers, bodyText, resolveName);
  if (!authOutcome.ok) return apiError(authOutcome.status, authOutcome.error, 'authentication_error');
  const { auth, signatureHash } = authOutcome;

  const batDeps: BatHolderDeps = { resolveAliasChains: deps.resolveAliasChains, fetch: deps.batFetch, now: deps.now };
  const { key, scope, cap, caps, batHolder } = await callerScope(request, auth, env, batDeps);
  const batHeaders: Record<string, string> = batHolder?.isHolder
    ? { 'x-passki-bat-holder': 'true', 'x-passki-bat-multiplier': String(batHolder.quotaMultiplier) }
    : {};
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
    const hint = scope === 'ip' ? ' Sign requests with a .passki.eth agent key for a higher limit, or paste a $0.50 prepaid pass into Authorization: Bearer.' : '';
    return apiError(429, `Daily token limit reached (${mine.usedToday}/${cap}). Resets ${resetsAt}.${hint}`, 'rate_limit_error', { usedToday: mine.usedToday, capPerDay: cap, resetsAt });
  }
  const all = await global.reserve(estimate, caps.globalTokensPerDay);
  if (!all.ok) {
    await caller.refund(estimate);
    return apiError(503, `The gateway's shared daily capacity is used up. Resets ${resetsAt}.`, 'rate_limit_error', { resetsAt });
  }

  if (streaming) {
    const requestSha256 = await sha256Hex(bodyText);
    return runStreamingCall(
      req,
      plan,
      auth,
      env,
      {
        onComplete: async (usage, completionId) => {
          const charged = chargedTokens(usage.total_tokens * weight, estimate);
          const receipt: AiReceipt = {
            id: completionId,
            createdAt: Date.now(),
            model: plan.spec.id,
            provider: 'cloudflare-workers-ai',
            promptTokens: usage.prompt_tokens,
            completionTokens: usage.completion_tokens,
            chargedTokens: charged,
            requestSha256,
          };
          await Promise.all([caller.settle(estimate, charged, receipt), global.settle(estimate, charged)]);
        },
        onFailure: async () => {
          await Promise.allSettled([caller.refund(estimate), global.refund(estimate)]);
        },
        waitUntil: deps.waitUntil,
      },
      { 'x-passki-tokens-remaining': String(Math.max(0, cap - mine.usedToday)), ...batHeaders },
    );
  }

  let result: Web4ChatCompletionResponse;
  try {
    result = await runWeb4ChatCompletion(req, auth, env, plan);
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
  result.passki.quota = {
    scope,
    usedToday: settled.usedToday,
    capPerDay: cap,
    resetsAt,
    quotaWeight: weight,
    ...(batHolder?.isHolder ? { batHolder: true, batMultiplier: batHolder.quotaMultiplier } : {}),
  };
  return jsonResponse(result, 200, { 'x-passki-tokens-remaining': String(Math.max(0, cap - settled.usedToday)), ...batHeaders });
}

export async function handleChatCompletionsRequest(
  request: Request,
  env: Web4GatewayEnv,
  resolveName: NameAddressResolver,
  getAgentByName: AiAgentLookup = defaultAiAgentLookup,
  deps: ChatCompletionsDeps = {},
): Promise<Response> {
  const grounding: GroundingSlot = {};
  const response = await handleChatCompletionsRequestInner(request, env, resolveName, getAgentByName, deps, grounding);
  return attachGroundingToResponse(response, grounding.grounded ?? null);
}

interface GroundingSlot {
  grounded?: Extract<GroundingResult, { kind: 'grounded' }> | null;
}

/**
 * GET /api/ai/v1/usage — today's usage and recent receipts for the caller:
 * a signed agent (sign over an empty body) or, unsigned, the caller's IP bucket.
 */
export async function handleUsageRequest(
  request: Request,
  env: Web4GatewayEnv,
  resolveName: NameAddressResolver,
  getAgentByName: AiAgentLookup = defaultAiAgentLookup,
  batDeps?: BatHolderDeps,
): Promise<Response> {
  if (!env.PASSKI_AI_AGENT) return apiError(503, 'Open-model gateway is not configured', 'unavailable');
  const authOutcome = await resolveWeb4Auth(request.headers, '', resolveName);
  if (!authOutcome.ok) return apiError(authOutcome.status, authOutcome.error, 'authentication_error');
  const { key, scope, cap, batHolder } = await callerScope(request, authOutcome.auth, env, batDeps);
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
    ...(batHolder ? { batHolder: { isHolder: batHolder.isHolder, totalBat: batHolder.totalBat, quotaMultiplier: batHolder.quotaMultiplier } } : {}),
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

const usdPrice = (micros: number) => '$' + String(micros / 1e6);

function paidModelOption(m: PaidModelSpec, selected: boolean): string {
  const price = usdPrice(m.priceUsdcMicros);
  const kya = usdPrice(m.declaredAgentPriceUsdcMicros);
  return `<option value="${escHtml(m.id)}"${selected ? ' selected' : ''} data-price="${escHtml(price)}" data-kya="${escHtml(kya)}">${escHtml(m.name)} · ${escHtml(price)} · KYA ${escHtml(kya)}</option>`;
}

function paidCurlSnippet(modelId: string): string {
  return `curl https://passki.xyz${PAID_SWITCHER_PATH} \\
  -H 'content-type: application/json' \\
  -d '{"model":"${modelId}","prompt":"Hello from Passki"}'`;
}

/** Interactive Web4 Open-Model Console HTML (`GET /ai`). */
export function renderWeb4AiConsoleHtml(opts?: { batSolanaRecipient?: string | null }): string {
  const batRecipient = opts?.batSolanaRecipient?.trim() || '';
  const modelOptions = OPEN_MODELS.map(
    (m) =>
      `<option value="${escHtml(m.id)}"${m.id === 'deepseek-v4.1-flash-1214' ? ' selected' : ''}${m.defaultReasoningEffort ? ' data-reasoning="1"' : ''}>${escHtml(m.name)} · ${escHtml(m.license)}${m.supportsTools ? ' · Web3 Tools' : ''}</option>`,
  ).join('');
  const cfPaid = PAID_MODELS.filter((m) => m.cfModel);
  const orPaid = PAID_MODELS.filter((m) => !m.cfModel);
  const defaultPaid = PAID_MODELS[0]!;
  const paidOptions =
    `<optgroup label="Cloudflare Open Frontier">${cfPaid.map((m) => paidModelOption(m, m.id === defaultPaid.id)).join('')}</optgroup>` +
    `<optgroup label="OpenRouter Frontier">${orPaid.map((m) => paidModelOption(m, false)).join('')}</optgroup>`;
  const paidRows = [...cfPaid, ...orPaid].map((m) => {
    const group = m.cfModel ? 'Cloudflare Open Frontier' : 'OpenRouter Frontier';
    return `<tr><td>${escHtml(m.name)}</td><td><code>${escHtml(m.id)}</code></td><td>${escHtml(group)}</td><td>${escHtml(usdPrice(m.priceUsdcMicros))}</td><td>${escHtml(usdPrice(m.declaredAgentPriceUsdcMicros))}</td></tr>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Passki AI — open models for people and agents</title>
  <meta name="description" content="Chat with 9 free Cloudflare models, or pay per call for 14 frontier models over SuiPay and x402. No API key: agents sign requests with their .passki.eth post-quantum key." />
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
    select { background:#0f172a; color:#f8fafc; border:1px solid var(--line); border-radius:10px; padding:9px 12px; font-size:0.84rem; max-width:100%; width:min(100%, 28rem); }
    .control-group, .control-group > div { min-width:0; max-width:100%; }
    .table-wrap { overflow-x:auto; max-width:100%; -webkit-overflow-scrolling:touch; }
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
    .web-curl { margin:0 0 12px; font-size:0.74rem; white-space:pre-wrap; word-break:break-all; }
    .sources { margin-top:8px; border-top:1px dashed rgba(148,163,184,0.25); padding-top:6px; }
    .sources summary { cursor:pointer; font-size:0.75rem; font-family:ui-monospace,monospace; color:#fb923c; user-select:none; }
    .sources ol { margin:6px 0 0; padding-left:20px; font-size:0.78rem; }
    .sources li { margin:2px 0; }
    .sources a { color:#93c5fd; text-decoration:none; }
    .sources a:hover { text-decoration:underline; }
    .web-note { margin-top:6px; font-size:0.82rem; color:#fdba74; }
    .web-note a { color:#93c5fd; }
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
    .picker-label { display:block; font-size:0.72rem; font-family:ui-monospace,monospace; font-weight:700; letter-spacing:0.08em; color:#38bdf8; margin-bottom:6px; }
    .paid-meta { display:flex; flex-wrap:wrap; gap:10px 16px; margin:10px 0 8px; font-size:0.84rem; color:#cbd5e1; }
    .paid-meta strong { color:#fff; }
    .copy-row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-top:10px; }
    .btn-ghost { padding:8px 12px; border-radius:10px; border:1px solid var(--line); background:rgba(255,255,255,0.04); color:#dbeafe; font-weight:700; font-size:0.8rem; cursor:pointer; }
    .btn-ghost:hover { background:rgba(59,130,246,0.16); border-color:#60a5fa; }
    .pass-bar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:0 0 12px; padding:10px 12px; border-radius:11px; background:rgba(15,23,42,0.72); border:1px solid var(--line); }
    .pass-bar input { flex:1 1 200px; min-width:0; padding:8px 11px; border-radius:9px; border:1px solid var(--line); background:#070c18; color:#f8fafc; font-size:0.82rem; font-family:ui-monospace,monospace; outline:none; }
    .pass-bar input:focus { border-color:#60a5fa; }
    .pass-pill { font-size:0.74rem; font-family:ui-monospace,monospace; padding:5px 10px; border-radius:999px; background:rgba(59,130,246,0.14); border:1px solid rgba(96,165,250,0.35); color:#bfdbfe; }
    .pass-pill.ok { background:rgba(16,185,129,0.14); border-color:rgba(52,211,153,0.4); color:#a7f3d0; }
    .pass-pill.err { background:rgba(239,68,68,0.14); border-color:rgba(248,113,113,0.4); color:#fecaca; }
    table.paid-table { width:100%; border-collapse:collapse; margin-top:12px; font-size:0.78rem; }
    table.paid-table th, table.paid-table td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
    table.paid-table th { color:#93c5fd; font-weight:700; }
    table.paid-table td { color:#e2e8f0; }
    @media (max-width: 640px) {
      .wrap { padding:16px 12px 48px; }
      .card { padding:14px; }
      .composer { flex-direction:column; }
      .composer .btn { width:100%; padding:12px 16px; }
      .pass-bar .btn-ghost { flex:1 1 auto; text-align:center; }
    }
    .bat-badge { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; background:rgba(255,80,0,0.14); border:1px solid rgba(255,80,0,0.4); color:#ffb28a; font-size:0.74rem; font-weight:700; }
    .bat-badge.active { background:rgba(34,197,94,0.16); border-color:rgba(34,197,94,0.5); color:#86efac; }
    .bat-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-top:12px; }
    @media (max-width:720px) { .bat-grid { grid-template-columns:1fr; } }
    .bat-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }
    .bat-input { flex:1; min-width:200px; background:#0d1323; color:var(--text); border:1px solid var(--line); border-radius:10px; padding:9px 11px; font:inherit; font-size:0.84rem; }
    .bat-btn { background:linear-gradient(135deg,#ff5000,#ff7a33); color:#fff; border:0; border-radius:10px; padding:9px 14px; font-weight:700; font-size:0.82rem; cursor:pointer; text-decoration:none; display:inline-flex; align-items:center; gap:6px; }
    .bat-btn.secondary { background:#111827; border:1px solid var(--line); color:#e2e8f0; }
    .bat-note { margin-top:8px; font-size:0.78rem; color:var(--muted); line-height:1.5; word-break:break-word; }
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
      <div class="kicker">9 FREE MODELS &middot; 14 PAID FRONTIER MODELS &middot; FOR PEOPLE AND AGENTS</div>
      <h1>Pick a free model, or pay per call for frontier models.</h1>
      <p class="sub">Nine free Cloudflare models, including Inkling 2 Small and Llama 4 Scout, with read-only Passki tools: resolve a name, audit a <code>.eth</code> name, check a post-quantum key, build a payment link. Free within a daily token limit; agents that sign with their <code>.passki.eth</code> key get a higher limit and a receipt for every call. Fourteen paid models run over SuiPay or Base x402.</p>
    </section>

    <section class="card">
      <div class="controls">
        <div class="control-group">
          <div>
            <label class="picker-label" for="ai-model">FREE MODELS &middot; 9 ON CLOUDFLARE</label>
            <select id="ai-model" aria-label="Choose a free Cloudflare model">${modelOptions}</select>
          </div>
          <select id="ai-effort" aria-label="Reasoning effort">
            <option value="low" selected>Reasoning: Low (default)</option>
            <option value="none">Reasoning: Off (fastest)</option>
            <option value="high">Reasoning: High</option>
          </select>
        </div>
        <label class="toggle">
          <input type="checkbox" id="ai-tools" checked />
          <span id="ai-tools-label">Passki tools (uncheck for live SSE streaming; disabled while a prepaid pass is active)</span>
        </label>
        <label class="toggle">
          <input type="checkbox" id="ai-web-search" />
          <span>Web Search (Brave x402) &middot; ground answers in live Brave Search results</span>
        </label>
      </div>
      <pre id="ai-web-curl" class="web-curl" hidden></pre>

      <div class="pass-bar">
        <input id="ai-pass-secret" type="password" placeholder="Optional: paste $0.50 prepaid pass secret (kept in sessionStorage only)" autocomplete="off" spellcheck="false" aria-label="Optional prepaid pass secret" />
        <button type="button" class="btn-ghost" id="ai-pass-check">Check balance</button>
        <button type="button" class="btn-ghost" id="ai-pass-clear" hidden>Clear</button>
        <span class="pass-pill" id="ai-pass-status">Free daily quota</span>
      </div>

      <div class="prompts">
        <button type="button" class="chip" data-prompt="Audit vitalik.eth vs brando.passki.eth live on Ethereum Mainnet and compare their scores.">Compare vitalik.eth vs brando.passki.eth</button>
        <button type="button" class="chip" data-prompt="Resolve brando.passki.eth across all blockchains.">Resolve brando.passki.eth</button>
        <button type="button" class="chip" data-prompt="Make a $10 payment link for brando.">$10 payment link for brando</button>
        <button type="button" class="chip" data-prompt="Search gift cards for Amazon or Uber.">Gift cards: Amazon / Uber</button>
      </div>

      <div class="chat-log" id="chat-log">
        <div class="msg assistant">Ready. Pick a model and ask anything, or ask me to audit a <code>.eth</code> name, resolve a handle, check a post-quantum key or make a payment link.<div class="msg-meta">Open weights · no API key · free daily limit per visitor · live SSE streaming when tools are off or using a prepaid pass</div></div>
      </div>

      <form class="composer" id="chat-form">
        <input id="chat-input" type="text" placeholder="Ask DeepSeek V4.1 Flash 1214 anything — e.g. Audit vitalik.eth on Mainnet..." autocomplete="off" />
        <button type="submit" class="btn" id="chat-send">Send</button>
      </form>
    </section>

    <section class="card">
      <h2 class="sec-h">Use in Brave Leo (Bring Your Own Model)</h2>
      <p class="sec-p" style="margin-bottom:10px">Open <code>brave://settings/leo-ai</code> &rarr; <strong>Bring your own model</strong> &rarr; <strong>Add new model</strong>. Works with streaming out of the box — leave the API key blank for the free daily limit, or paste a <code>$0.50</code> prepaid pass secret (100 calls, no account).</p>
      <pre id="leo-byom-config">Server endpoint:    https://passki.xyz/api/ai/v1/chat/completions
Model request name: deepseek-v4.1-flash-1214
Context size:       4000   (16 KB prompt cap per prepaid pass call)
API key:            &lt;optional: paste your $0.50 prepaid pass secret&gt;</pre>
      <div class="copy-row">
        <button type="button" class="btn-ghost" id="copy-leo-endpoint">Copy endpoint URL</button>
        <button type="button" class="btn-ghost" id="copy-leo-config">Copy Brave Leo settings</button>
        <a class="btn-ghost" href="/?buy=deepseek" style="text-decoration:none">Buy $0.50 pass (100 calls)</a>
      </div>
      <p class="sec-p" style="margin-top:10px"><strong>Privacy &amp; what Passki stores:</strong> Prompts and webpage text sent from Brave Leo pass through Passki&rsquo;s Cloudflare Worker to Cloudflare Workers AI to generate the reply. Passki does not store prompts, webpage content, or model replies. Free calls store a daily token count per salted IP hash (or <code>.passki.eth</code> name) plus receipt metadata (model, token counts, SHA-256 of the request body). Prepaid pass calls store only the pass&rsquo;s SHA-256 hash and remaining call count — not the secret, not your IP, and not your prompts. See <a href="/privacy">/privacy</a>.</p>
    </section>

    <section class="card">
      <h2 class="sec-h">Paid models &middot; 14 SuiPay / x402 models from $0.005 per call</h2>
      <p class="sec-p" style="margin-bottom:12px">Pay per call in USDC on Base mainnet over x402 v2 (<code>eip155:8453</code>, same rail as Brave Search) or on Sui mainnet over Sui Agent Payments (SuiPay MPP). Switch models with <code>POST /api/ai/v1/openrouter/chat/completions</code> and <code>body.model</code>. Agents that prove a Passki KYA identity pay the discounted price. DeepSeek also sells a $0.50 prepaid pass for 100 calls. No account, no API key.</p>
      <label class="picker-label" for="paid-model">PAID MODEL PICKER</label>
      <select id="paid-model" aria-label="Choose a paid SuiPay model">${paidOptions}</select>
      <div class="paid-meta">
        <span>Price: <strong id="paid-price">${escHtml(usdPrice(defaultPaid.priceUsdcMicros))}</strong> USDC / call</span>
        <span>KYA price: <strong id="paid-kya">${escHtml(usdPrice(defaultPaid.declaredAgentPriceUsdcMicros))}</strong> USDC / call</span>
      </div>
      <p class="sec-p">Copy this switcher call. It updates when you pick a paid model. An unpaid POST returns HTTP 402 with the payment offer.</p>
      <pre id="paid-curl">${escHtml(paidCurlSnippet(defaultPaid.id))}</pre>
      <div class="copy-row">
        <button type="button" class="btn-ghost" id="copy-paid-curl">Copy curl</button>
        <a class="btn" href="/demo" style="display:inline-block;text-decoration:none">See a live paid call</a>
      </div>
      <div class="table-wrap">
        <table class="paid-table">
          <thead><tr><th>Model</th><th>Id</th><th>Group</th><th>USDC</th><th>KYA</th></tr></thead>
          <tbody>${paidRows}</tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2 class="sec-h">DeepSeek V4.1 Flash 1214 &middot; 100 calls for $0.50</h2>
      <p class="sec-p">Pay once in USDC from your wallet and get a secret that you or your agent sends with each call. Good for 30 days. No account, no API key.</p>
      <a class="btn" href="/?buy=deepseek" style="display:inline-block;text-decoration:none">Buy 100 calls</a>
    </section>

    <section class="card">
      <h2 class="sec-h">OpenAI-compatible API</h2>
      <p class="sec-p">Base URL <code>https://passki.xyz/api/ai/v1</code> (<code>/models</code>, <code>/chat/completions</code> with JSON or <code>stream: true</code> SSE, <code>/usage</code>). Unsigned calls share a small daily limit per IP. Paste a prepaid pass secret into <code>Authorization: Bearer</code> (16 KB prompt cap, 1x models) or sign requests with a <code>.passki.eth</code> ML-DSA-65 key (<code>X-Passki-Name</code>, <code>-Address</code>, <code>-Timestamp</code>, <code>-Signature</code>) for a higher limit and receipts at <code>/usage</code>.</p>
      <pre>curl https://passki.xyz/api/ai/v1/chat/completions \\
  -H 'content-type: application/json' \\
  -d '{
    "model": "deepseek-v4.1-flash-1214",
    "stream": true,
    "messages": [{"role": "user", "content": "Hello from Brave Leo"}]
  }'

# or use a $0.50 prepaid pass (100 calls, 16 KB prompt cap):
curl https://passki.xyz/api/ai/v1/chat/completions \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer &lt;your-pass-secret&gt;' \\
  -d '{
    "model": "deepseek-v4.1-flash-1214",
    "stream": true,
    "messages": [{"role": "user", "content": "Summarize this page"}]
  }'

# or buy a $0.50 Brave Leo pass in one command (Base x402 dWallet or SuiPay):
node passki-agent.mjs leo-pass juno-agent --dwallet

# or pay per call via SuiPay MPP (stealth + sponsored gas). Pick any paid model:
node passki-agent.mjs fetch juno-agent \\
  https://passki.xyz/api/ai/v1/openrouter/chat/completions \\
  --method POST --data '{"model":"claude-sonnet-5.6","prompt":"Audit vitalik.eth"}' \\
  --suipay-grant 0x&lt;grantId&gt; --stealth --sponsor-gas</pre>
    </section>

    <section class="card" id="bat-holder-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <h2 style="margin:0;font-size:1rem;">BAT Holder Perks &middot; ${BAT_HOLDER_QUOTA_MULTIPLIER}&times; Free Daily Quota</h2>
        <span class="bat-badge" id="bat-holder-badge">Hold &ge; ${BAT_HOLDER_MIN_BAT} BAT (ETH or SOL)</span>
      </div>
      <p class="bat-note">Verify an Ethereum address (ERC-20 BAT <code>${BAT_ETH_CONTRACT}</code>), a Solana address (SPL-BAT <code>${BAT_SOLANA_MINT}</code>), or a <code>.passki.eth</code> alias to unlock ${BAT_HOLDER_QUOTA_MULTIPLIER}&times; the standard free daily token limit on <code>/api/ai/v1/chat/completions</code>.</p>
      <div class="bat-row">
        <input id="bat-holder-input" class="bat-input" type="text" placeholder="0x..., Solana address, or name.passki.eth" aria-label="Ethereum address, Solana address, or passki.eth alias" />
        <button id="bat-holder-check" class="bat-btn" type="button">Check BAT Balance</button>
      </div>
      <div id="bat-holder-result" class="bat-note"></div>
    </section>

    <section class="card" id="bat-pass-card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <h2 style="margin:0;font-size:1rem;">Brave Leo BYOM &middot; Buy ${BAT_PASS_CALLS} Calls with Solana SPL-BAT</h2>
        <span class="bat-badge">${BAT_PASS_AMOUNT} BAT &middot; ${BAT_PASS_CALLS} calls &middot; ${BAT_PASS_DAYS}d</span>
      </div>
      <p class="bat-note">Spend self-custody Brave Rewards SPL-BAT directly on Frontier / DeepSeek models inside Brave Leo BYOM. Send <strong>${BAT_PASS_AMOUNT} BAT</strong> on Solana mainnet, then paste your transaction signature below to mint your pass.</p>
      <div class="bat-grid">
        <div>
          <div class="picker-label">SPL-BAT MINT (8 DECIMALS)</div>
          <code style="font-size:0.74rem;word-break:break-all;">${BAT_SOLANA_MINT}</code>
        </div>
        <div>
          <div class="picker-label">SOLANA RECIPIENT</div>
          <code id="bat-pass-recipient" style="font-size:0.74rem;word-break:break-all;">${escHtml(batRecipient || 'Loading…')}</code>
        </div>
      </div>
      <div class="bat-row">
        <input id="bat-pass-secret" class="bat-input" type="text" placeholder="Your pass secret (auto-generated or custom)" aria-label="Pass secret" />
        <button id="bat-pass-gen" class="bat-btn secondary" type="button">Generate Secret</button>
        <a id="bat-pay-uri" class="bat-btn secondary" href="#" style="display:none;">Open Solana Pay</a>
      </div>
      <div class="bat-row">
        <input id="bat-pass-sig" class="bat-input" type="text" placeholder="Paste Solana transaction signature after sending ${BAT_PASS_AMOUNT} BAT" aria-label="Solana transaction signature" />
        <button id="bat-pass-claim" class="bat-btn" type="button">Claim ${BAT_PASS_CALLS}-Call Pass</button>
      </div>
      <div id="bat-pass-result" class="bat-note"></div>
    </section>
  </div>

  <script>
    (function () {
      var PASS_STORAGE_KEY = 'passki_ai_prepaid_pass';
      var form = document.getElementById('chat-form');
      var input = document.getElementById('chat-input');
      var log = document.getElementById('chat-log');
      var sendBtn = document.getElementById('chat-send');
      var modelSel = document.getElementById('ai-model');
      var effortSel = document.getElementById('ai-effort');
      var toolsBox = document.getElementById('ai-tools');
      var passInput = document.getElementById('ai-pass-secret');
      var passCheckBtn = document.getElementById('ai-pass-check');
      var passClearBtn = document.getElementById('ai-pass-clear');
      var passStatus = document.getElementById('ai-pass-status');
      var leoConfig = document.getElementById('leo-byom-config');
      var copyLeoEndpoint = document.getElementById('copy-leo-endpoint');
      var copyLeoConfig = document.getElementById('copy-leo-config');
      var webBox = document.getElementById('ai-web-search');
      var webCurl = document.getElementById('ai-web-curl');
      var paidSel = document.getElementById('paid-model');
      var paidPrice = document.getElementById('paid-price');
      var paidKya = document.getElementById('paid-kya');
      var paidCurl = document.getElementById('paid-curl');
      var copyPaid = document.getElementById('copy-paid-curl');
      var history = [];
      var activeBatAddress = '';
      var activeBatAlias = '';

      function copyWithFeedback(btn, text, label) {
        if (!btn || !navigator.clipboard || !navigator.clipboard.writeText) return;
        navigator.clipboard.writeText(text).then(function () {
          btn.textContent = 'Copied';
          setTimeout(function () { btn.textContent = label; }, 1200);
        });
      }

      function paidCurlText(id) {
        return "curl https://passki.xyz/api/ai/v1/openrouter/chat/completions \\\\\\n  -H 'content-type: application/json' \\\\\\n  -d '{\\"model\\":\\"" + id + "\\",\\"prompt\\":\\"Hello from Passki\\"}'";
      }
      function syncPaidPicker() {
        if (!paidSel) return;
        var opt = paidSel.options[paidSel.selectedIndex];
        if (paidPrice) paidPrice.textContent = (opt && opt.getAttribute('data-price')) || '';
        if (paidKya) paidKya.textContent = (opt && opt.getAttribute('data-kya')) || '';
        if (paidCurl) paidCurl.textContent = paidCurlText(paidSel.value);
      }
      if (paidSel) {
        paidSel.addEventListener('change', syncPaidPicker);
        syncPaidPicker();
      }
      if (copyPaid && paidCurl) {
        copyPaid.addEventListener('click', function () {
          copyWithFeedback(copyPaid, paidCurl.textContent || '', 'Copy curl');
        });
      }
      if (copyLeoEndpoint) {
        copyLeoEndpoint.addEventListener('click', function () {
          copyWithFeedback(copyLeoEndpoint, 'https://passki.xyz/api/ai/v1/chat/completions', 'Copy endpoint URL');
        });
      }
      if (copyLeoConfig && leoConfig) {
        copyLeoConfig.addEventListener('click', function () {
          copyWithFeedback(copyLeoConfig, leoConfig.textContent || '', 'Copy Brave Leo settings');
        });
      }

      function getPassSecret() {
        return passInput ? passInput.value.trim() : '';
      }
      function setPassStatus(text, tone) {
        if (!passStatus) return;
        passStatus.textContent = text;
        passStatus.className = 'pass-pill' + (tone ? ' ' + tone : '');
      }
      function syncPassState() {
        var secret = getPassSecret();
        if (passClearBtn) passClearBtn.hidden = !secret;
        if (toolsBox) toolsBox.disabled = !!secret;
        try {
          if (secret) sessionStorage.setItem(PASS_STORAGE_KEY, secret);
          else sessionStorage.removeItem(PASS_STORAGE_KEY);
        } catch (_) {}
        if (!secret) setPassStatus('Free daily quota', '');
        else setPassStatus('Prepaid pass active · live SSE', 'ok');
      }
      if (passInput) {
        try {
          var saved = sessionStorage.getItem(PASS_STORAGE_KEY);
          if (saved) passInput.value = saved;
        } catch (_) {}
        passInput.addEventListener('input', syncPassState);
        syncPassState();
      }
      if (passClearBtn && passInput) {
        passClearBtn.addEventListener('click', function () {
          passInput.value = '';
          syncPassState();
        });
      }
      if (passCheckBtn) {
        passCheckBtn.addEventListener('click', async function () {
          var secret = getPassSecret();
          if (!secret) {
            setPassStatus('Paste a pass secret first', 'err');
            return;
          }
          setPassStatus('Checking balance…', '');
          try {
            var r = await fetch('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass', {
              headers: { authorization: 'Bearer ' + secret }
            });
            var body = await r.json();
            if (!r.ok) {
              setPassStatus((body && body.error && (body.error.message || body.error)) || ('Pass error (' + r.status + ')'), 'err');
            } else {
              var p = (body && body.pass) || body || {};
              var exp = p.expiresAt ? (' · exp ' + String(p.expiresAt).slice(0, 10)) : '';
              setPassStatus(String(p.callsLeft) + ' calls left' + exp, 'ok');
            }
          } catch (_) {
            setPassStatus('Could not check balance', 'err');
          }
        });
      }

      function syncEffortVisibility() {
        var opt = modelSel.options[modelSel.selectedIndex];
        effortSel.hidden = !(opt && opt.getAttribute('data-reasoning') === '1');
      }
      modelSel.addEventListener('change', syncEffortVisibility);
      syncEffortVisibility();

      function syncWebCurl() {
        if (!webCurl || !webBox) return;
        webCurl.hidden = !webBox.checked;
        webCurl.textContent = [
          "curl https://passki.xyz/api/ai/v1/chat/completions \\\\",
          "  -H 'content-type: application/json' \\\\",
          "  -H 'x-brave-search-payment: <signed Brave Search x402 payment>' \\\\",
          "  -d '" + JSON.stringify({ model: modelSel.value, web_search: true, messages: [{ role: 'user', content: 'What happened in AI this week?' }] }) + "'",
          "# Brave Search is ~$0.005 Base USDC per query via x402. Without a payment you get Brave's 402 challenge back; pay at https://passki.xyz/brave-pay#search.",
          "# Paid frontier routes: POST /api/ai/v1/openrouter/chat/completions with web_search: true (web search runs after the AI payment is verified)."
        ].join('\\n');
      }
      if (webBox) {
        webBox.addEventListener('change', syncWebCurl);
        modelSel.addEventListener('change', syncWebCurl);
        syncWebCurl();
      }

      function safeHref(url) {
        try { var u = new URL(url); return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : ''; } catch (e) { return ''; }
      }

      function appendSources(div, sources) {
        if (!sources || !sources.length) return;
        var det = document.createElement('details');
        det.className = 'sources';
        det.open = sources.length <= 3;
        var sum = document.createElement('summary');
        sum.textContent = 'Sources · Brave Search (' + sources.length + ')';
        var ol = document.createElement('ol');
        sources.forEach(function (src) {
          var li = document.createElement('li');
          var href = safeHref(src && src.url);
          if (href) {
            var a = document.createElement('a');
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.textContent = (src.title || src.url);
            li.appendChild(a);
          } else {
            li.textContent = (src && src.title) || '';
          }
          ol.appendChild(li);
        });
        det.appendChild(sum);
        det.appendChild(ol);
        div.appendChild(det);
      }

      function createMsgShell(role, initialText) {
        var div = document.createElement('div');
        div.className = 'msg ' + role;
        var body = document.createElement('div');
        body.textContent = initialText || '';
        div.appendChild(body);
        log.appendChild(div);
        log.scrollTop = log.scrollHeight;
        return {
          root: div,
          body: body,
          reasoningDet: null,
          reasoningBody: null,
          metaEl: null,
          setReasoning: function (rText) {
            if (!rText) return;
            if (!this.reasoningDet) {
              var det = document.createElement('details');
              det.className = 'thinking';
              var sum = document.createElement('summary');
              sum.textContent = 'Reasoning';
              var rBody = document.createElement('div');
              rBody.className = 'thinking-body';
              det.appendChild(sum);
              det.appendChild(rBody);
              div.appendChild(det);
              this.reasoningDet = det;
              this.reasoningBody = rBody;
            }
            this.reasoningBody.textContent = rText;
          },
          setTraces: function (traces) {
            if (!traces || !traces.length) return;
            var wrap = document.createElement('div');
            wrap.className = 'traces';
            traces.forEach(function (t) {
              var p = document.createElement('div');
              p.className = 'trace-pill';
              p.textContent = (t.ok ? '✓ ' : '✗ ') + t.tool + ' (' + t.ms + 'ms) — ' + t.summary;
              wrap.appendChild(p);
            });
            div.appendChild(wrap);
          },
          setMeta: function (meta) {
            if (!meta) return;
            if (!this.metaEl) {
              var m = document.createElement('div');
              m.className = 'msg-meta';
              div.appendChild(m);
              this.metaEl = m;
            }
            this.metaEl.textContent = meta;
          }
        };
      }

      function appendMsg(role, text, meta, traces, reasoning) {
        var shell = createMsgShell(role, text);
        if (reasoning) shell.setReasoning(reasoning);
        if (traces && traces.length) shell.setTraces(traces);
        if (meta) shell.setMeta(meta);
        log.scrollTop = log.scrollHeight;
        return shell.root;
      }

      async function consumeSseResponse(res, shell, fallbackModel, passActive) {
        var reader = res.body && res.body.getReader ? res.body.getReader() : null;
        if (!reader) throw new Error('Streaming not supported in this browser');
        var decoder = new TextDecoder();
        var buf = '';
        var reply = '';
        var reasoning = '';
        var modelUsed = fallbackModel;
        var totalTokens = 0;

        function handleLine(rawLine) {
          var line = rawLine.trim();
          if (!line || line.indexOf('data:') !== 0) return;
          var dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;
          var chunk;
          try { chunk = JSON.parse(dataStr); } catch (_) { return; }
          if (chunk.model) modelUsed = chunk.model;
          if (chunk.usage && typeof chunk.usage.total_tokens === 'number') totalTokens = chunk.usage.total_tokens;
          var choice = chunk.choices && chunk.choices[0];
          var delta = choice && choice.delta;
          if (!delta) return;
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoning += delta.reasoning_content;
            shell.setReasoning(reasoning);
          }
          if (typeof delta.content === 'string' && delta.content) {
            reply += delta.content;
            shell.body.textContent = reply;
          }
          log.scrollTop = log.scrollHeight;
        }

        while (true) {
          var step = await reader.read();
          if (step.done) break;
          buf += decoder.decode(step.value, { stream: true });
          var idx;
          while ((idx = buf.indexOf('\\n')) !== -1) {
            handleLine(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
          }
        }
        if (buf.trim()) handleLine(buf);

        var passLeft = res.headers.get('x-passki-pass-calls-left');
        var tokensRem = res.headers.get('x-passki-tokens-remaining');
        if (passActive && passLeft !== null) setPassStatus(passLeft + ' calls left', 'ok');
        if (!reply && reasoning) shell.body.textContent = '(see reasoning)';
        else if (!reply) shell.body.textContent = '(empty reply)';

        var parts = [modelUsed, 'live SSE'];
        if (totalTokens > 0) parts.push(totalTokens + ' tokens');
        if (passLeft !== null) parts.push('pass ' + passLeft + ' calls left');
        else if (tokensRem !== null) parts.push(tokensRem + ' daily tokens left');
        shell.setMeta(parts.join(' · '));
        return { reply: reply, reasoning: reasoning };
      }

      async function sendPrompt(text) {
        var trimmed = (text || '').trim();
        if (!trimmed) return;
        appendMsg('user', trimmed);
        history.push({ role: 'user', content: trimmed });
        input.value = '';
        sendBtn.disabled = true;
        var passSecret = getPassSecret();
        var useTools = !passSecret && toolsBox.checked;
        var useWebSearch = !!(webBox && webBox.checked);
        var useStream = !useTools && !useWebSearch;
        var pending = createMsgShell('assistant', useStream ? 'Streaming…' : 'Thinking…');
        try {
          var payload = {
            model: modelSel.value,
            passki_tools: useTools,
            stream: useStream,
            messages: history.slice(-8)
          };
          if (useStream) payload.stream_options = { include_usage: true };
          if (!effortSel.hidden) payload.reasoning_effort = effortSel.value;
          if (useWebSearch) payload.web_search = true;
          var reqHeaders = { 'content-type': 'application/json' };
          if (passSecret) reqHeaders.authorization = 'Bearer ' + passSecret;
          if (activeBatAddress) reqHeaders['x-passki-bat-address'] = activeBatAddress;
          if (activeBatAlias) reqHeaders['x-passki-alias'] = activeBatAlias;
          var res = await fetch('/api/ai/v1/chat/completions', {
            method: 'POST',
            headers: reqHeaders,
            body: JSON.stringify(payload)
          });
          var ct = (res.headers.get('content-type') || '').toLowerCase();
          if (res.ok && ct.indexOf('text/event-stream') !== -1) {
            var streamed = await consumeSseResponse(res, pending, modelSel.value, !!passSecret);
            var streamTurn = { role: 'assistant', content: streamed.reply };
            if (streamed.reasoning) streamTurn.reasoning_content = streamed.reasoning;
            history.push(streamTurn);
          } else {
            var data = await res.json();
            pending.root.remove();
            if (res.status === 402 && data && data.source === 'brave-x402') {
              var note = appendMsg('assistant', '');
              var nd = document.createElement('div');
              nd.className = 'web-note';
              var acc = data.challenge && data.challenge.accepts && data.challenge.accepts[0];
              var price = acc && acc.amount ? ('$' + (Number(acc.amount) / 1e6).toFixed(3).replace(/0+$/, '').replace(/\\.$/, '')) : '$0.005';
              var net = acc && acc.network === 'eip155:8453' ? 'Base USDC' : ((acc && acc.network) || 'Base USDC');
              nd.appendChild(document.createTextNode('Web search needs a Brave Search x402 payment (' + price + ' ' + net + ' per query). Agents sign Brave\\'s challenge and retry with the X-Brave-Search-Payment header. Or pay with Brave Wallet or Passkey at '));
              var link = document.createElement('a');
              link.href = '/brave-pay#search';
              link.target = '_blank';
              link.rel = 'noopener noreferrer';
              link.textContent = '/brave-pay#search';
              nd.appendChild(link);
              nd.appendChild(document.createTextNode(', or untick Web Search to ask without live results.'));
              note.appendChild(nd);
            } else if (!res.ok) {
              var errMsg = (data && data.error && (data.error.message || data.error)) || 'Request failed (' + res.status + ')';
              if (passSecret && (res.status === 401 || res.status === 429)) setPassStatus(errMsg.slice(0, 48), 'err');
              appendMsg('assistant', errMsg);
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
              var aDiv = appendMsg('assistant', reply, meta, pk.toolTrace || [], reasoning);
              var ws = data.passki_web_search;
              if (ws && ws.grounded) appendSources(aDiv, ws.sources || []);
            }
          }
        } catch (err) {
          pending.root.remove();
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

      // ── BAT Holder Perks checker ──
      var batInput = document.getElementById('bat-holder-input');
      var batCheckBtn = document.getElementById('bat-holder-check');
      var batResult = document.getElementById('bat-holder-result');
      var batBadge = document.getElementById('bat-holder-badge');
      if (batCheckBtn && batInput && batResult && batBadge) {
        batCheckBtn.addEventListener('click', async function () {
          var q = (batInput.value || '').trim();
          if (!q) { batResult.textContent = 'Enter an Ethereum address, Solana address, or .passki.eth alias.'; return; }
          batCheckBtn.disabled = true;
          batResult.textContent = 'Checking on-chain BAT balance…';
          try {
            var isAddr = /^0x[0-9a-fA-F]{40}$/.test(q) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q);
            var param = isAddr ? ('address=' + encodeURIComponent(q)) : ('alias=' + encodeURIComponent(q));
            var r = await fetch('/api/ai/v1/bat/status?' + param);
            var d = await r.json();
            if (!r.ok) {
              batResult.textContent = (d && d.error && d.error.message) || 'Could not check BAT balance.';
            } else if (d.isHolder) {
              activeBatAddress = isAddr ? q : '';
              activeBatAlias = isAddr ? '' : q;
              batBadge.textContent = 'BAT Holder Active · ' + d.quotaMultiplier + '× Quota';
              batBadge.classList.add('active');
              batResult.textContent = 'Verified ' + d.totalBat + ' BAT (ETH: ' + d.ethBat + ', SOL: ' + d.solBat + '). Your /ai chat requests now get ' + d.quotaMultiplier + '× free daily tokens.';
            } else {
              activeBatAddress = '';
              activeBatAlias = '';
              batBadge.textContent = 'Hold ≥ ' + d.thresholdBat + ' BAT (ETH or SOL)';
              batBadge.classList.remove('active');
              batResult.textContent = 'Found ' + d.totalBat + ' BAT (ETH: ' + d.ethBat + ', SOL: ' + d.solBat + '). Hold at least ' + d.thresholdBat + ' BAT to unlock ' + ${BAT_HOLDER_QUOTA_MULTIPLIER} + '× daily quota.';
            }
          } catch (err) {
            batResult.textContent = 'Network error checking BAT status.';
          } finally {
            batCheckBtn.disabled = false;
          }
        });
      }

      // ── Solana SPL-BAT Brave Leo BYOM Pass claim ──
      var passSecret = document.getElementById('bat-pass-secret');
      var passGen = document.getElementById('bat-pass-gen');
      var passSig = document.getElementById('bat-pass-sig');
      var passClaim = document.getElementById('bat-pass-claim');
      var passResult = document.getElementById('bat-pass-result');
      var passRecipient = document.getElementById('bat-pass-recipient');
      var payUriBtn = document.getElementById('bat-pay-uri');

      function randomHex32() {
        var b = new Uint8Array(32);
        crypto.getRandomValues(b);
        return Array.from(b, function (x) { return x.toString(16).padStart(2, '0'); }).join('');
      }
      async function sha256HexClient(text) {
        var buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(buf), function (x) { return x.toString(16).padStart(2, '0'); }).join('');
      }
      if (passSecret && !passSecret.value) passSecret.value = randomHex32();
      // The Solana Pay link carries a reference made from this secret's hash, so the payment
      // can only load this pass. Refresh it whenever the secret changes.
      async function refreshPayLink() {
        var secret = passSecret ? (passSecret.value || '').trim() : '';
        if (payUriBtn) payUriBtn.style.display = 'none';
        if (!secret) return;
        try {
          var hash = await sha256HexClient(secret);
          var d = await (await fetch('/api/ai/v1/bat/pass?hash=' + hash)).json();
          if (passRecipient) passRecipient.textContent = (d && d.recipient) || 'Not configured';
          if (payUriBtn && d && d.solanaPayUri && (passSecret.value || '').trim() === secret) {
            payUriBtn.setAttribute('href', d.solanaPayUri);
            payUriBtn.style.display = 'inline-flex';
          }
        } catch (e) { if (passRecipient) passRecipient.textContent = 'Unavailable'; }
      }
      if (passGen && passSecret) {
        passGen.addEventListener('click', function () { passSecret.value = randomHex32(); refreshPayLink(); });
      }
      if (passSecret) passSecret.addEventListener('change', refreshPayLink);
      refreshPayLink();
      if (passClaim && passSecret && passSig && passResult) {
        passClaim.addEventListener('click', async function () {
          var secret = (passSecret.value || '').trim();
          var sig = (passSig.value || '').trim();
          if (!secret) { passResult.textContent = 'Generate or enter a pass secret first.'; return; }
          if (!sig) { passResult.textContent = 'Paste your Solana SPL-BAT transaction signature.'; return; }
          passClaim.disabled = true;
          passResult.textContent = 'Verifying Solana SPL-BAT transaction…';
          try {
            var hash = await sha256HexClient(secret);
            var r = await fetch('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214/pass/' + hash + '/bat', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ txSignature: sig })
            });
            var d = await r.json();
            if (!r.ok) {
              passResult.textContent = (d && d.error && (d.error.message || d.error)) || 'Claim failed (' + r.status + ')';
            } else {
              passResult.textContent = 'Pass minted! ' + d.pass.callsLeft + ' calls left (expires ' + d.pass.expiresAt + '). Brave Leo BYOM -> Endpoint: https://passki.xyz/api/ai/v1/chat/completions | Model: deepseek-v4.1-flash-1214 | API Key: ' + secret;
            }
          } catch (err) {
            passResult.textContent = 'Network error claiming BAT pass.';
          } finally {
            passClaim.disabled = false;
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}
