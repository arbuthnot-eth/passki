/**
 * Brave Search API over x402 (`search.agent.s.brave.app`) + Brave Pay / Rewards Card
 * Stablecoin Piping for Passki Cloudflare Workers Agents.
 *
 * Connects three pillars without a single Brave API key or server-held private key:
 *   1. Brave Search API x402 (`search.agent.s.brave.app`): accountless ~$0.005 USDC/query
 *      micropayments returning structured LLM Context / Web Search results from Brave's
 *      independent 40B+ page index (Ep. 149).
 *   2. Unlinkable Ephemeral Payer Rotation (Ep. 148 + Ep. 149 privacy bridge): rotates
 *      scoped session payers so consecutive search queries do not build an on-chain
 *      query-cadence graph tied to a user's primary Brave Pay / Rewards Card address.
 *   3. Brave Pay / Rewards Card Funding Sweep: sweeps collected Passki x402 / Email
 *      Paywall USDC revenue to a user's Brave Pay funding destination using fresh
 *      EIP-5564 stealth addresses (`st:eth:0x...`) or resolved `.brave`/ENS targets,
 *      plus optional Seal-to-Walrus zero-plaintext archival of search citations.
 *
 * Zero raw private keys live in Workers Secrets or Durable Object SQLite — signing
 * is delegated to keyless IKA 2PC-MPC callbacks or Passkey/SIP-9 approvals.
 */

import {
  BASE_MAINNET_NETWORK,
  SUI_MAINNET_NETWORK,
  createPasskiX402Fetch,
  type AgentSpendApproval,
  type EmailPaywallEngine,
  type PasskeyApprovalProof,
  type X402SignPaymentRequest,
  type X402SignedPayment,
} from './email-paywall.js';
import {
  deriveStealthPayTo,
  decodePaymentResponse,
  type X402PaymentReceipt,
} from '../mint/x402-v2-stealth.js';

export type StealthPayToResult = ReturnType<typeof deriveStealthPayTo>;

// ─── Constants ──────────────────────────────────────────────────────────────

/** Brave's live x402-gated Search API endpoint (Ep. 149). */
export const BRAVE_SEARCH_X402_BASE_URL = 'https://search.agent.s.brave.app';

/** Default per-query Brave Search x402 price (~$0.005 USDC = 5,000 base units). */
export const DEFAULT_BRAVE_SEARCH_QUERY_PRICE_USDC = 5_000n;

/** Safety cap per single search query ($0.05 USDC). */
export const DEFAULT_BRAVE_SEARCH_MAX_PER_QUERY_USDC = 50_000n;

/** Auto-approve threshold per search request ($0.025 USDC). */
export const DEFAULT_BRAVE_SEARCH_AUTO_APPROVE_USDC = 25_000n;

/** Default per-agent UTC daily Brave Search budget ($2.00 USDC = 400 queries). */
export const DEFAULT_BRAVE_SEARCH_DAILY_CAP_USDC = 2_000_000n;

/** Default session rotation cadence to prevent on-chain query-volume correlation. */
export const DEFAULT_MAX_QUERIES_PER_PAYER_SESSION = 5;

export const HEADER_PAYMENT_RESPONSE = 'PAYMENT-RESPONSE';

// ─── Types ──────────────────────────────────────────────────────────────────

export type BraveSearchMode = 'web' | 'llm-context';

export interface BraveSearchQueryOptions {
  query: string;
  mode?: BraveSearchMode;
  count?: number;
  freshness?: 'pd' | 'pw' | 'pm' | 'py';
  country?: string;
}

export interface BraveSearchResultItem {
  title: string;
  url: string;
  description: string;
  snippets?: string[];
}

export interface SealCitationArchiveRef {
  walrusBlobId: string;
  sealPolicyId: string;
  archivedAt: number;
}

export interface BraveSearchX402Response {
  query: string;
  mode: BraveSearchMode;
  endpointUrl: string;
  results: BraveSearchResultItem[];
  payerSessionId: string;
  payerAddress: string;
  paymentReceipt: X402PaymentReceipt | null;
  sealArchive: SealCitationArchiveRef | null;
  rawStatus: number;
}

export interface EphemeralPayerSlot {
  /** Logical session ID (e.g. IKA 2PC-MPC session slot or rotated allowance ID). */
  sessionId: string;
  /** EVM/Sui address associated with this scoped session allowance. */
  address: string;
  /** Maximum USDC base units this session may spend before forced rotation. */
  maxUsdc?: bigint;
}

export interface EphemeralPayerPoolOptions {
  slots: EphemeralPayerSlot[];
  maxQueriesPerSession?: number;
}

export interface BraveSearchSignRequest extends X402SignPaymentRequest {
  /** Selected ephemeral payer slot for privacy-preserving unlinkable queries. */
  payerSlot: EphemeralPayerSlot;
}

export interface BraveSearchX402ClientOptions {
  agentHandle: string;
  ownerEmail: string;
  /** Base endpoint override (defaults to `https://search.agent.s.brave.app`). */
  baseUrl?: string;
  maxPerRequestUsdc?: bigint;
  autoApproveCapUsdc?: bigint;
  dailyCapUsdc?: bigint;
  /** Preferred networks (defaults to Base mainnet first for Brave Search, Sui second). */
  preferredNetworks?: string[];
  engine?: EmailPaywallEngine;
  fetchFn?: typeof fetch;
  /** Optional ephemeral payer rotation pool to prevent query-graph linkability. */
  payerPool?: EphemeralPayerPool;
  /** Keyless IKA 2PC-MPC signer callback receiving the rotated payer slot. */
  signPayment: (req: BraveSearchSignRequest) => Promise<X402SignedPayment>;
  onApprovalRequired?: (
    approval: AgentSpendApproval,
  ) => Promise<PasskeyApprovalProof | null> | PasskeyApprovalProof | null;
  /** Optional Seal-to-Walrus archival hook for zero-plaintext search citation storage. */
  sealArchive?: (payload: {
    agentHandle: string;
    query: string;
    results: BraveSearchResultItem[];
    receipt: X402PaymentReceipt | null;
  }) => Promise<{ walrusBlobId: string; sealPolicyId: string }>;
  now?: () => number;
}

// ─── URL Builder ────────────────────────────────────────────────────────────

export function buildBraveSearchUrl(
  opts: BraveSearchQueryOptions,
  baseUrl: string = BRAVE_SEARCH_X402_BASE_URL,
): string {
  const trimmedQuery = opts.query.trim();
  if (!trimmedQuery) {
    throw new Error('Brave Search query must be non-empty');
  }
  if (trimmedQuery.length > 400) {
    throw new Error('Brave Search query exceeds 400-character safety limit');
  }

  const parsedBase = new URL(baseUrl);
  if (parsedBase.protocol !== 'https:') {
    throw new Error(`Brave Search endpoint must use https:// (got ${parsedBase.protocol})`);
  }

  const mode: BraveSearchMode = opts.mode ?? 'llm-context';
  const path = mode === 'llm-context' ? '/res/v1/llm/context' : '/res/v1/web/search';
  const url = new URL(path, parsedBase);
  url.searchParams.set('q', trimmedQuery);

  if (opts.count !== undefined) {
    if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 20) {
      throw new Error('Brave Search count must be an integer between 1 and 20');
    }
    url.searchParams.set('count', String(opts.count));
  }
  if (opts.freshness) {
    url.searchParams.set('freshness', opts.freshness);
  }
  if (opts.country) {
    if (!/^[A-Z]{2}$/.test(opts.country)) {
      throw new Error('Brave Search country must be a 2-letter uppercase ISO code');
    }
    url.searchParams.set('country', opts.country);
  }

  return url.toString();
}

// ─── Ephemeral Payer Rotation Pool (Ep. 148 + Ep. 149 Privacy Bridge) ───────

interface SlotUsage {
  queries: number;
  spentUsdc: bigint;
}

/**
 * Rotates scoped session payer slots so repeated `$0.005` queries to
 * `search.agent.s.brave.app` do not link back to a user's primary Brave Pay
 * or Brave Rewards Card funding address.
 */
export class EphemeralPayerPool {
  private readonly slots: EphemeralPayerSlot[];
  private readonly maxQueriesPerSession: number;
  private readonly usage = new Map<string, SlotUsage>();
  private cursor = 0;

  constructor(options: EphemeralPayerPoolOptions) {
    if (!options.slots || options.slots.length === 0) {
      throw new Error('EphemeralPayerPool requires at least one payer slot');
    }
    const seen = new Set<string>();
    for (const slot of options.slots) {
      if (!slot.sessionId.trim() || !slot.address.trim()) {
        throw new Error('Each EphemeralPayerSlot requires non-empty sessionId and address');
      }
      if (seen.has(slot.sessionId)) {
        throw new Error(`Duplicate payer sessionId: ${slot.sessionId}`);
      }
      seen.add(slot.sessionId);
      this.usage.set(slot.sessionId, { queries: 0, spentUsdc: 0n });
    }
    this.slots = [...options.slots];
    this.maxQueriesPerSession =
      options.maxQueriesPerSession ?? DEFAULT_MAX_QUERIES_PER_PAYER_SESSION;
    if (this.maxQueriesPerSession < 1) {
      throw new Error('maxQueriesPerSession must be >= 1');
    }
  }

  /** Selects the next eligible session slot for an upcoming query of `estimatedUsdc`. */
  nextSlot(estimatedUsdc: bigint = DEFAULT_BRAVE_SEARCH_QUERY_PRICE_USDC): EphemeralPayerSlot {
    for (let i = 0; i < this.slots.length; i++) {
      const idx = (this.cursor + i) % this.slots.length;
      const slot = this.slots[idx];
      const u = this.usage.get(slot.sessionId)!;
      const withinQueries = u.queries < this.maxQueriesPerSession;
      const withinBudget = slot.maxUsdc === undefined || u.spentUsdc + estimatedUsdc <= slot.maxUsdc;
      if (withinQueries && withinBudget) {
        this.cursor = idx;
        return slot;
      }
    }
    throw new Error(
      'All ephemeral Brave Search payer sessions exhausted — replenish or rotate session pool',
    );
  }

  /** Records a completed query and advances the cursor when the slot hits its rotation cap. */
  recordSpend(sessionId: string, amountUsdc: bigint): void {
    const u = this.usage.get(sessionId);
    if (!u) {
      throw new Error(`Unknown payer sessionId: ${sessionId}`);
    }
    u.queries += 1;
    u.spentUsdc += amountUsdc;
    const slot = this.slots.find((s) => s.sessionId === sessionId)!;
    const hitCap =
      u.queries >= this.maxQueriesPerSession ||
      (slot.maxUsdc !== undefined && u.spentUsdc >= slot.maxUsdc);
    if (hitCap) {
      this.cursor = (this.cursor + 1) % this.slots.length;
    }
  }

  getStats(): Array<{ sessionId: string; address: string; queries: number; spentUsdc: bigint }> {
    return this.slots.map((s) => {
      const u = this.usage.get(s.sessionId)!;
      return {
        sessionId: s.sessionId,
        address: s.address,
        queries: u.queries,
        spentUsdc: u.spentUsdc,
      };
    });
  }
}

// ─── Response Normalization ─────────────────────────────────────────────────

export function extractBraveResults(payload: unknown): BraveSearchResultItem[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;

  // 1. Brave Web Search API shape: `{ web: { results: [...] } }`
  const web = obj.web as Record<string, unknown> | undefined;
  const rawList: unknown[] = Array.isArray(web?.results)
    ? web.results
    : // 2. Brave LLM Context shape: `{ grounding: { generic: [...] } }` or `{ results: [...] }`
      Array.isArray((obj.grounding as Record<string, unknown> | undefined)?.generic)
      ? ((obj.grounding as Record<string, unknown>).generic as unknown[])
      : Array.isArray(obj.results)
        ? obj.results
        : [];

  const items: BraveSearchResultItem[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const title = typeof e.title === 'string' ? e.title : '';
    const url = typeof e.url === 'string' ? e.url : '';
    const description =
      typeof e.description === 'string'
        ? e.description
        : typeof e.snippet === 'string'
          ? e.snippet
          : '';
    const snippets = Array.isArray(e.snippets)
      ? e.snippets.filter((s): s is string => typeof s === 'string')
      : undefined;
    if (title || url || description || (snippets && snippets.length > 0)) {
      items.push({ title, url, description, ...(snippets ? { snippets } : {}) });
    }
  }
  return items;
}

// ─── Brave Search x402 Client ───────────────────────────────────────────────

export interface BraveSearchX402Client {
  search: (opts: BraveSearchQueryOptions) => Promise<BraveSearchX402Response>;
  getPayerPoolStats: () => ReturnType<EphemeralPayerPool['getStats']>;
}

export function createBraveSearchX402Client(
  options: BraveSearchX402ClientOptions,
): BraveSearchX402Client {
  const baseUrl = options.baseUrl ?? BRAVE_SEARCH_X402_BASE_URL;
  const nowFn = options.now ?? (() => Date.now());
  const pool =
    options.payerPool ??
    new EphemeralPayerPool({
      slots: [
        {
          sessionId: `${options.agentHandle}-default-session`,
          address: `0x0000000000000000000000000000000000000001`,
        },
      ],
      maxQueriesPerSession: 1_000_000,
    });

  // Track the slot chosen for the active in-flight query (single-call correlation).
  const inFlight: { slot: EphemeralPayerSlot | null; amount: bigint } = {
    slot: null,
    amount: 0n,
  };

  const x402Fetch = createPasskiX402Fetch({
    agentHandle: options.agentHandle,
    ownerEmail: options.ownerEmail,
    maxPerRequestUsdc:
      options.maxPerRequestUsdc ?? DEFAULT_BRAVE_SEARCH_MAX_PER_QUERY_USDC,
    autoApproveCapUsdc:
      options.autoApproveCapUsdc ?? DEFAULT_BRAVE_SEARCH_AUTO_APPROVE_USDC,
    dailyCapUsdc: options.dailyCapUsdc ?? DEFAULT_BRAVE_SEARCH_DAILY_CAP_USDC,
    preferredNetworks: options.preferredNetworks ?? [
      BASE_MAINNET_NETWORK,
      SUI_MAINNET_NETWORK,
    ],
    engine: options.engine,
    fetchFn: options.fetchFn,
    onApprovalRequired: options.onApprovalRequired,
    now: nowFn,
    signPayment: async (req) => {
      const slot = pool.nextSlot(req.amountUsdc);
      inFlight.slot = slot;
      inFlight.amount = req.amountUsdc;
      return options.signPayment({ ...req, payerSlot: slot });
    },
  });

  return {
    async search(opts: BraveSearchQueryOptions): Promise<BraveSearchX402Response> {
      const mode: BraveSearchMode = opts.mode ?? 'llm-context';
      const endpointUrl = buildBraveSearchUrl({ ...opts, mode }, baseUrl);

      inFlight.slot = null;
      inFlight.amount = 0n;

      const response = await x402Fetch(endpointUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(
          `Brave Search x402 request failed with HTTP ${response.status} for ${endpointUrl}`,
        );
      }

      const paidSlot = inFlight.slot as EphemeralPayerSlot | null;
      const usedSlot = paidSlot ?? pool.nextSlot(0n);
      if (paidSlot && inFlight.amount > 0n) {
        pool.recordSpend(paidSlot.sessionId, inFlight.amount);
      }

      const rawReceiptHeader = response.headers.get(HEADER_PAYMENT_RESPONSE);
      let paymentReceipt: X402PaymentReceipt | null = null;
      if (rawReceiptHeader) {
        try {
          paymentReceipt = decodePaymentResponse(rawReceiptHeader);
        } catch {
          paymentReceipt = null;
        }
      }

      const body = await response.json();
      const results = extractBraveResults(body);

      let sealArchive: SealCitationArchiveRef | null = null;
      if (options.sealArchive) {
        const archived = await options.sealArchive({
          agentHandle: options.agentHandle,
          query: opts.query.trim(),
          results,
          receipt: paymentReceipt,
        });
        sealArchive = {
          walrusBlobId: archived.walrusBlobId,
          sealPolicyId: archived.sealPolicyId,
          archivedAt: nowFn(),
        };
      }

      return {
        query: opts.query.trim(),
        mode,
        endpointUrl,
        results,
        payerSessionId: usedSlot.sessionId,
        payerAddress: usedSlot.address,
        paymentReceipt,
        sealArchive,
        rawStatus: response.status,
      };
    },

    getPayerPoolStats() {
      return pool.getStats();
    },
  };
}

// ─── MCP Tool Descriptor (Cloudflare Workers MCP + Claude Code) ─────────────

export const BRAVE_SEARCH_X402_MCP_TOOL = {
  name: 'brave_search_x402',
  description:
    'Search Brave Search API (40B+ page independent index) using keyless x402 USDC micropayments with ephemeral payer rotation and optional Seal-to-Walrus encrypted citation archival.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query (1-400 characters).' },
      mode: {
        type: 'string',
        enum: ['llm-context', 'web'],
        description: 'Return structured LLM Context (default) or standard web results.',
      },
      count: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        description: 'Maximum results to return.',
      },
      freshness: {
        type: 'string',
        enum: ['pd', 'pw', 'pm', 'py'],
        description: 'Optional recency filter (day, week, month, year).',
      },
    },
    required: ['query'],
  },
} as const;

export async function handleBraveSearchMcpCall(
  client: BraveSearchX402Client,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const query = typeof args.query === 'string' ? args.query : '';
  const mode = args.mode === 'web' || args.mode === 'llm-context' ? args.mode : 'llm-context';
  const count = typeof args.count === 'number' ? args.count : undefined;
  const freshness =
    args.freshness === 'pd' ||
    args.freshness === 'pw' ||
    args.freshness === 'pm' ||
    args.freshness === 'py'
      ? args.freshness
      : undefined;

  try {
    const res = await client.search({ query, mode, count, freshness });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              query: res.query,
              mode: res.mode,
              resultCount: res.results.length,
              results: res.results,
              payerSessionId: res.payerSessionId,
              transaction: res.paymentReceipt?.transaction ?? null,
              sealArchive: res.sealArchive,
            },
            null,
            2,
          ),
        },
      ],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }
}

// ─── Brave Pay & Rewards Card Stablecoin Sweep Planner ──────────────────────

export interface PlanBravePaySweepOptions {
  /** Collected USDC balance available to sweep (base units, 6 decimals). */
  availableUsdc: bigint;
  /** Minimum sweep threshold (default $1.00 = 1_000_000n) to avoid dust sweeps. */
  minSweepUsdc?: bigint;
  /** Target rail for funding the user's Brave Pay / Rewards Card USDC balance. */
  network?: typeof BASE_MAINNET_NETWORK | typeof SUI_MAINNET_NETWORK;
  /**
   * Either an EIP-5564 stealth meta-address (`st:eth:0x...`) for unlinkable deposits
   * OR a pre-resolved EVM/Sui funding address (e.g. from `.brave` / ENS CCIP-Read).
   */
  destination: string;
  /** Optional human-readable label (e.g. `brandon.brave` or `brandon.eth`). */
  resolvedFromName?: string;
  /** Optional deterministic ephemeral private key (tests only). */
  ephemeralPrivKey?: Uint8Array;
}

export interface BravePaySweepPlan {
  shouldSweep: boolean;
  reason?: string;
  network: typeof BASE_MAINNET_NETWORK | typeof SUI_MAINNET_NETWORK;
  amountUsdc: bigint;
  payTo: string;
  resolvedFromName: string | null;
  stealth: StealthPayToResult | null;
  /** Gas-sponsored on Sui (`SponsorAgent`) or IKA 2PC-MPC settled on Base — never server-held raw keys. */
  gasSponsored: boolean;
  requiresServerPrivateKey: false;
}

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const SUI_ADDR_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Plans a non-custodial USDC sweep from Passki agent / email-paywall revenue into a
 * user's Brave Pay / Brave Rewards Card funding balance.
 *
 * When `destination` is an EIP-5564 stealth meta-address (`st:eth:0x...`), derives
 * a fresh one-time stealth deposit address so agent earnings cannot be correlated
 * on-chain with retail card spend.
 */
export function planBravePaySweep(options: PlanBravePaySweepOptions): BravePaySweepPlan {
  const minSweep = options.minSweepUsdc ?? 1_000_000n;
  const network = options.network ?? BASE_MAINNET_NETWORK;
  const dest = options.destination.trim();

  if (options.availableUsdc < 0n) {
    throw new Error('availableUsdc must be non-negative');
  }

  let payTo: string;
  let stealth: StealthPayToResult | null = null;

  if (dest.startsWith('st:eth:0x')) {
    if (network !== BASE_MAINNET_NETWORK) {
      throw new Error('EIP-5564 st:eth: stealth meta-address requires eip155:8453 network');
    }
    stealth = deriveStealthPayTo(dest, options.ephemeralPrivKey);
    payTo = stealth.stealthAddress;
  } else if (network === BASE_MAINNET_NETWORK && EVM_ADDR_RE.test(dest)) {
    payTo = dest;
  } else if (network === SUI_MAINNET_NETWORK && SUI_ADDR_RE.test(dest)) {
    payTo = dest;
  } else {
    throw new Error(
      `Invalid Brave Pay sweep destination for ${network}: expected st:eth:0x... stealth meta-address or valid hex address`,
    );
  }

  if (options.availableUsdc < minSweep) {
    return {
      shouldSweep: false,
      reason: `Balance (${options.availableUsdc}) below minimum sweep threshold (${minSweep})`,
      network,
      amountUsdc: 0n,
      payTo,
      resolvedFromName: options.resolvedFromName ?? null,
      stealth,
      gasSponsored: network === SUI_MAINNET_NETWORK,
      requiresServerPrivateKey: false,
    };
  }

  return {
    shouldSweep: true,
    network,
    amountUsdc: options.availableUsdc,
    payTo,
    resolvedFromName: options.resolvedFromName ?? null,
    stealth,
    gasSponsored: network === SUI_MAINNET_NETWORK,
    requiresServerPrivateKey: false,
  };
}
