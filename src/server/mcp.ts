/**
 * Passki Streamable HTTP MCP Endpoint (`/mcp`).
 *
 * Implements MCP JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`,
 * `tools/list`, `tools/call`) for Cloudflare Workers & agent clients.
 *
 * Exposed tools:
 *   - `brave_search_x402`            — Brave Search API over x402 (`search.agent.s.brave.app`)
 *   - `passki_resolve_suins`         — Resolve `<name>.sui` → address + `.passki.xyz` + `@passki.xyz`
 *   - `passki_mint_quote`            — Live SuiNS mint quote + dual-rail x402 v2 requirements
 *   - `passki_plan_brave_pay_sweep`  — Plan non-custodial EIP-5564 stealth / Sui USDC sweep to Brave Pay
 *   - `passki_email_identity`        — Parse `<handle>@passki.xyz` unified Passki identity
 *   - `passki_mvr_resolve`           — Resolve Move (`@org/pkg`) & ENS (`pkg.org.eth`) multichain contracts
 */

import { Hono } from 'hono';
import { CODE_MODE_MCP_TOOLS, callCodeModeTool, isCodeModeTool } from './capabilities.js';
import {
  BRAVE_SEARCH_X402_BASE_URL,
  BRAVE_SEARCH_X402_MCP_TOOL,
  buildBraveSearchUrl,
  handleBraveSearchMcpCall,
  planBravePaySweep,
  type BraveSearchX402Client,
} from './agents/brave-search-x402.js';
import {
  BASE_MAINNET_NETWORK,
  SUI_MAINNET_NETWORK,
  parsePasskiEmailHandle,
} from './agents/email-paywall.js';
import { executeBraveSearchGateway } from './brave-search-route.js';
import {
  parseContractIdentifier,
  resolveMultichainContract,
  type MvrNetwork,
} from '../client/ens-mvr.js';
import { quoteMint } from './mint/pricing.js';
import {
  buildX402V2Challenge,
  CAIP2_BASE_MAINNET,
  CAIP2_SUI_MAINNET,
} from './mint/x402-v2-stealth.js';
import { ULTRON_EVM_RECEIVER } from './mint/x402-paywall.js';
import { handleSuiJsonRpc } from './sui-jsonrpc-shim.js';
import {
  resolveEnsCommerceTarget,
  searchCryptorefillsCatalog,
  quoteCryptorefillsBrand,
  type EnsLookupHub,
} from './agents/cryptorefills-ens.js';

export const PASSKI_MCP_PROTOCOL_VERSION = '2025-03-26';

export const PASSKI_MCP_TOOLS = [
  {
    ...BRAVE_SEARCH_X402_MCP_TOOL,
    inputSchema: {
      ...BRAVE_SEARCH_X402_MCP_TOOL.inputSchema,
      properties: {
        ...BRAVE_SEARCH_X402_MCP_TOOL.inputSchema.properties,
        probeLive: {
          type: 'boolean',
          description:
            'When true, probes search.agent.s.brave.app live and returns the decoded x402 v2 PAYMENT-REQUIRED challenge.',
        },
        paymentSignature: {
          type: 'string',
          description:
            'Optional caller-signed x402 v2 PAYMENT-SIGNATURE header (Base64) to execute a paid Brave Search query without any server private key.',
        },
      },
    },
  },
  {
    name: 'passki_resolve_suins',
    description:
      'Resolve a SuiNS name (<name>.sui) to its Sui mainnet address, and wildcard <name>.passki.xyz profile URL.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'SuiNS name (e.g. "waap" or "waap.sui").' },
      },
      required: ['name'],
    },
  },
  {
    name: 'passki_mint_quote',
    description:
      'PAUSED: paid SuiNS minting is off and this returns an error, never a payment request. Mint from a wallet at passki.xyz instead.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Bare SuiNS label (e.g. "passki" or "passki.sui").' },
        years: { type: 'integer', minimum: 1, maximum: 5, description: 'Registration years (default 1).' },
      },
      required: ['name'],
    },
  },
  {
    name: 'passki_plan_brave_pay_sweep',
    description:
      'Plan a non-custodial USDC sweep to a destination you choose, using a fresh EIP-5564 stealth address (st:eth:0x...) or a gas-sponsored Sui USDC transfer. Returns a plan; moves nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        availableUsdc: {
          type: 'string',
          description: 'Available USDC in 6-decimal base units (e.g. "5000000" for $5.00).',
        },
        destination: {
          type: 'string',
          description: 'EIP-5564 stealth meta-address (st:eth:0x...) or hex EVM/Sui address.',
        },
        network: {
          type: 'string',
          enum: [CAIP2_BASE_MAINNET, CAIP2_SUI_MAINNET],
          description: 'Target rail (defaults to eip155:8453).',
        },
        minSweepUsdc: {
          type: 'string',
          description: 'Minimum threshold in USDC base units (defaults to 1000000 = $1.00).',
        },
        resolvedFromName: {
          type: 'string',
          description: 'Optional human-readable label (e.g. "brandon.brave").',
        },
      },
      required: ['availableUsdc', 'destination'],
    },
  },
  {
    name: 'passki_email_identity',
    description:
      'Parse a Passki email address (<handle>@passki.xyz or <handle>+<tag>@passki.xyz) into its unified SuiNS name and profile subdomain.',
    inputSchema: {
      type: 'object',
      properties: {
        email: { type: 'string', description: 'Email address, e.g. "alice@passki.xyz".' },
      },
      required: ['email'],
    },
  },
  {
    name: 'passki_mvr_resolve',
    description:
      'Resolve a Move package (@org/pkg) or ENS multichain contract identifier (pkg.org.eth) across Sui MVR and ENS coinType records.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Contract identifier, e.g. "@suins/core" or "uniswap.eth".',
        },
        network: {
          type: 'string',
          enum: ['mainnet', 'testnet'],
          description: 'Optional MVR network filter (defaults to probing mainnet then testnet).',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'passki_ens_cryptorefills_quote',
    description:
      'Resolve any Ethereum mainnet .eth name or $0-gas .passki.eth subname (ETH/Base, SOL, BTC, SUI + live BAT/USDC balances) and fetch live Cryptorefills gift card / eSIM quotes in BAT or USDC over MCP/x402.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'ENS name or Passki subname (e.g. "arbuthnot.eth", "waap.passki.eth", "vitalik.eth").',
        },
        query: {
          type: 'string',
          description: 'Cryptorefills brand or category search (e.g. "eSIM", "Amazon", "Uber", "Steam"). Defaults to "eSIM".',
        },
        countryCode: {
          type: 'string',
          description: '2-letter ISO country code (default "US").',
        },
        coin: {
          type: 'string',
          enum: ['BAT', 'USDC'],
          description: 'Quote currency on Cryptorefills (default "BAT").',
        },
      },
      required: ['name'],
    },
  },
] as const;

/** Hosted tool list = existing tools + Cloudflare Code-Mode search/execute tools. */
export const PASSKI_MCP_ALL_TOOLS = [...PASSKI_MCP_TOOLS, ...CODE_MODE_MCP_TOOLS];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface PasskiMcpDependencies {
  braveSearchClient?: BraveSearchX402Client;
  fetchFn?: typeof fetch;
  /** Fetch used only by passki_execute_capability (defaults to fetchFn). */
  capabilityFetchFn?: typeof fetch;
  /**
   * In-process dispatch into the Worker's own app. A Worker that fetches its own custom domain gets HTTP 522, so
   * catalog calls to passki.xyz must not go over the network.
   */
  selfFetch?: (req: Request, env: unknown, ctx: ExecutionContext | undefined) => Response | Promise<Response>;
  braveSearchApiKey?: string;
  resolveSuins?: (suinsName: string) => Promise<string | null>;
  resolveMvr?: (query: string, network?: MvrNetwork) => Promise<unknown>;
  quoteMintFn?: typeof quoteMint;
  ultronStealthMetaAddress?: string;
  ultronSuiReceiver?: string;
  ensHub?: EnsLookupHub | null;
  ethRpcUrl?: string;
  heliusApiKey?: string;
}

const DEFAULT_SUI_RECEIVER =
  '0x3db42086e9271787046859d60af7933fa7ea70148df37c9fd693195533eabb57';

function mcpTextResult(data: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [
      {
        type: 'text' as const,
        text: typeof data === 'string' ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

export async function handleMcpJsonRpc(
  req: JsonRpcRequest,
  origin: string,
  deps: PasskiMcpDependencies = {},
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return {
      status: 400,
      body: {
        jsonrpc: '2.0',
        id: req?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      },
    };
  }

  const id = req.id ?? null;

  if (req.method === 'notifications/initialized') {
    return { status: 202, body: null };
  }

  if (req.method === 'ping') {
    return { status: 200, body: { jsonrpc: '2.0', id, result: {} } };
  }

  if (req.method === 'initialize') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PASSKI_MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'passki-x402-mcp',
            version: '2.0.0',
          },
        },
      },
    };
  }

  if (req.method === 'tools/list') {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: { tools: PASSKI_MCP_ALL_TOOLS },
      },
    };
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (isCodeModeTool(toolName)) {
      try {
        const capabilityFetch = deps.capabilityFetchFn ?? deps.fetchFn;
        const data = await callCodeModeTool(toolName, args, capabilityFetch ? { fetchFn: capabilityFetch } : {});
        const failed = !!data && typeof data === 'object' && (data as { ok?: unknown }).ok === false;
        return { status: 200, body: { jsonrpc: '2.0', id, result: mcpTextResult(data, failed) } };
      } catch (err) {
        return { status: 200, body: { jsonrpc: '2.0', id, result: mcpTextResult(err instanceof Error ? err.message : String(err), true) } };
      }
    }

    if (toolName === BRAVE_SEARCH_X402_MCP_TOOL.name) {
      if (deps.braveSearchClient) {
        const result = await handleBraveSearchMcpCall(deps.braveSearchClient, args);
        return { status: 200, body: { jsonrpc: '2.0', id, result } };
      }
      // Keyless server mode: validate & either probe/execute via the x402 gateway
      // when `probeLive` / `paymentSignature` is supplied, or return exact target URL
      // so the caller's IKA 2PC-MPC agent or passkey wallet can settle directly.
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
      const paymentSignature =
        typeof args.paymentSignature === 'string' && args.paymentSignature.trim()
          ? args.paymentSignature.trim()
          : null;
      const probeLive = args.probeLive === true;
      try {
        const endpointUrl = buildBraveSearchUrl(
          { query, mode, count, freshness },
          BRAVE_SEARCH_X402_BASE_URL,
        );
        if (paymentSignature || probeLive || deps.braveSearchApiKey) {
          const gw = await executeBraveSearchGateway(
            { query, mode, count, freshness },
            { paymentSignature },
            {
              fetchFn: deps.fetchFn,
              subscriptionApiKey: deps.braveSearchApiKey,
              forceX402: probeLive && !paymentSignature,
            },
          );
          return {
            status: 200,
            body: {
              jsonrpc: '2.0',
              id,
              result: mcpTextResult(gw.body, gw.status >= 400 && gw.status !== 402),
            },
          };
        }
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult({
              status: 'x402_payer_required',
              message:
                'Passki holds zero server private keys. Pass probeLive: true to fetch the live Brave x402 v2 challenge, or sign the EIP-3009 Base USDC authorization with Brave Wallet / IKA 2PC-MPC and pass paymentSignature.',
              endpointUrl,
              gatewayUrl: `${origin}/api/search/brave`,
              network: CAIP2_BASE_MAINNET,
              estimatedPriceUsdcBaseUnits: '5000',
            }),
          },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(err instanceof Error ? err.message : String(err), true),
          },
        };
      }
    }

    if (toolName === 'passki_resolve_suins') {
      const raw = typeof args.name === 'string' ? args.name.trim().toLowerCase() : '';
      const bare = raw.replace(/\.sui$/i, '');
      if (!bare || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(bare)) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpTextResult('Invalid SuiNS label', true) },
        };
      }
      const suinsName = `${bare}.sui`;
      let address: string | null = null;
      try {
        if (deps.resolveSuins) {
          address = await deps.resolveSuins(suinsName);
        } else {
          const res = await handleSuiJsonRpc('suix_resolveNameServiceAddress', [suinsName]);
          if (typeof res === 'string' && /^0x[0-9a-fA-F]{64}$/.test(res)) {
            address = res;
          }
        }
      } catch {
        address = null;
      }
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id,
          result: mcpTextResult({
            name: suinsName,
            resolved: address !== null,
            suiAddress: address,
            profileUrl: `https://${bare}.passki.xyz/`,
            paidInbox: `${bare}@passki.xyz`,
          }),
        },
      };
    }

    if (toolName === 'passki_mint_quote') {
      const raw = typeof args.name === 'string' ? args.name.trim().toLowerCase() : '';
      const bare = raw.replace(/\.sui$/i, '');
      const years = typeof args.years === 'number' ? args.years : 1;
      try {
        const quote = await (deps.quoteMintFn ?? quoteMint)(bare, years);
        const challenge = buildX402V2Challenge({
          resourceUrl: `${origin}/api/mint/register/${bare}`,
          description: `Mint ${quote.name}.sui (${quote.years}y) — ${quote.display.total}`,
          amountUsdc: quote.total_usdc,
          base: deps.ultronStealthMetaAddress
            ? { stealthMetaAddress: deps.ultronStealthMetaAddress }
            : { payTo: ULTRON_EVM_RECEIVER },
          sui: { payTo: deps.ultronSuiReceiver || DEFAULT_SUI_RECEIVER },
        });
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult({ quote, x402V2: challenge.body }),
          },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(err instanceof Error ? err.message : String(err), true),
          },
        };
      }
    }

    if (toolName === 'passki_plan_brave_pay_sweep') {
      try {
        const availableUsdc = BigInt(String(args.availableUsdc ?? '0'));
        const minSweepUsdc =
          args.minSweepUsdc !== undefined ? BigInt(String(args.minSweepUsdc)) : undefined;
        const network =
          args.network === SUI_MAINNET_NETWORK ? SUI_MAINNET_NETWORK : BASE_MAINNET_NETWORK;
        const destination = typeof args.destination === 'string' ? args.destination : '';
        const resolvedFromName =
          typeof args.resolvedFromName === 'string' ? args.resolvedFromName : undefined;
        const plan = planBravePaySweep({
          availableUsdc,
          minSweepUsdc,
          network,
          destination,
          resolvedFromName,
        });
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult({
              ...plan,
              amountUsdc: plan.amountUsdc.toString(),
            }),
          },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(err instanceof Error ? err.message : String(err), true),
          },
        };
      }
    }

    if (toolName === 'passki_email_identity') {
      const email = typeof args.email === 'string' ? args.email : '';
      const identity = parsePasskiEmailHandle(email);
      if (!identity) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(`Invalid Passki email address: ${email}`, true),
          },
        };
      }
      return {
        status: 200,
        body: { jsonrpc: '2.0', id, result: mcpTextResult(identity) },
      };
    }

    if (toolName === 'passki_mvr_resolve') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const network: MvrNetwork | undefined =
        args.network === 'mainnet' || args.network === 'testnet' ? args.network : undefined;
      if (!query) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpTextResult('Missing MVR/ENS query', true) },
        };
      }
      try {
        parseContractIdentifier(query);
        const resolved = deps.resolveMvr
          ? await deps.resolveMvr(query, network)
          : await resolveMultichainContract(query, {
              network,
              tryBothMvrNetworks: !network,
            });
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpTextResult(resolved) },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(err instanceof Error ? err.message : String(err), true),
          },
        };
      }
    }

    if (toolName === 'passki_ens_cryptorefills_quote') {
      const rawName = typeof args.name === 'string' ? args.name.trim() : '';
      if (!rawName) {
        return {
          status: 200,
          body: { jsonrpc: '2.0', id, result: mcpTextResult('name is required (e.g. "arbuthnot.eth" or "waap.passki.eth")', true) },
        };
      }
      const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : 'eSIM';
      const countryCode = typeof args.countryCode === 'string' && args.countryCode.trim() ? args.countryCode.trim().toUpperCase() : 'US';
      const coin = typeof args.coin === 'string' && args.coin.trim().toUpperCase() === 'USDC' ? 'USDC' : 'BAT';
      try {
        const [target, brands] = await Promise.all([
          resolveEnsCommerceTarget(rawName, {
            hub: deps.ensHub,
            ethRpcUrl: deps.ethRpcUrl,
            heliusApiKey: deps.heliusApiKey,
            fetchImpl: deps.fetchFn,
          }),
          searchCryptorefillsCatalog(query, countryCode, deps.fetchFn),
        ]);
        const topBrand = brands[0]?.brand || query;
        const quotes = await quoteCryptorefillsBrand(topBrand, countryCode, coin, deps.fetchFn).catch(() => []);
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult({
              identity: target,
              catalog: { query, countryCode, coin, brands: brands.slice(0, 5), quotes: quotes.slice(0, 5) },
            }),
          },
        };
      } catch (err) {
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id,
            result: mcpTextResult(err instanceof Error ? err.message : String(err), true),
          },
        };
      }
    }

    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      },
    };
  }

  return {
    status: 200,
    body: {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    },
  };
}

export function createPasskiMcpApp(deps: PasskiMcpDependencies = {}) {
  const mcp = new Hono<{
    Bindings: {
      ULTRON_STEALTH_META_ADDRESS?: string;
      ULTRON_SUI_RECEIVER?: string;
      BRAVE_SEARCH_API_KEY?: string;
      ALCHEMY_ETH_URL?: string;
      HELIUS_API_KEY?: string;
      PASSKI_X402_HUB?: DurableObjectNamespace & { get(id: DurableObjectId): EnsLookupHub };
    };
  }>();

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
  };

  mcp.options('*', (c) => new Response(null, { status: 204, headers: corsHeaders }));

  mcp.get('/', (c) => {
    Object.entries(corsHeaders).forEach(([k, v]) => c.header(k, v));
    return c.json({
      name: 'passki-x402-mcp',
      version: '2.0.0',
      protocolVersion: PASSKI_MCP_PROTOCOL_VERSION,
      transport: 'streamable-http-jsonrpc',
      endpoint: `${new URL(c.req.url).origin}/mcp`,
      tools: PASSKI_MCP_ALL_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    });
  });

  mcp.post('/', async (c) => {
    Object.entries(corsHeaders).forEach(([k, v]) => c.header(k, v));
    let payload: JsonRpcRequest;
    try {
      payload = (await c.req.json()) as JsonRpcRequest;
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
      );
    }

    const origin = new URL(c.req.url).origin;
    const ensHub =
      deps.ensHub !== undefined
        ? deps.ensHub
        : c.env?.PASSKI_X402_HUB
          ? c.env.PASSKI_X402_HUB.get(c.env.PASSKI_X402_HUB.idFromName('ens-registry'))
          : null;
    const { selfFetch } = deps;
    let ctx: ExecutionContext | undefined;
    try { ctx = c.executionCtx as ExecutionContext; } catch { ctx = undefined; }
    const callerIp = c.req.header('cf-connecting-ip');
    const { status, body } = await handleMcpJsonRpc(payload, origin, {
      ...deps,
      ...(selfFetch ? {
        capabilityFetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          // Keep per-IP rate limits on the real caller; no other caller header is forwarded.
          if (callerIp) req.headers.set('cf-connecting-ip', callerIp);
          return selfFetch(req, c.env, ctx);
        }) as typeof fetch,
      } : {}),
      braveSearchApiKey: deps.braveSearchApiKey ?? c.env?.BRAVE_SEARCH_API_KEY,
      ultronStealthMetaAddress:
        deps.ultronStealthMetaAddress ?? c.env?.ULTRON_STEALTH_META_ADDRESS,
      ultronSuiReceiver: deps.ultronSuiReceiver ?? c.env?.ULTRON_SUI_RECEIVER,
      ensHub: ensHub as EnsLookupHub | null,
      ethRpcUrl: deps.ethRpcUrl ?? c.env?.ALCHEMY_ETH_URL,
      heliusApiKey: deps.heliusApiKey ?? c.env?.HELIUS_API_KEY,
    });
    if (body === null) {
      return new Response(null, { status, headers: corsHeaders });
    }
    return c.json(body, status as 200);
  });

  return mcp;
}
