/**
 * `passki-agent mcp --as <agent>`: a zero-dependency MCP stdio server that acts AS one Passki agent, so Claude Code,
 * Cursor or Grok Bot can sign in, pay x402 resources and hand out per-app addresses with the agent's own key.
 * The key never leaves the machine; the server only signs what a tool call asks for.
 */
import type { PasskiAgent } from './index.js';
import { verifySignIn } from './index.js';
import { createSignInChallenge, verifySignInLocally } from './sign-in.js';
import { generateStealthAddress } from '../../../src/stealth-eip5564.js';
import type { X402AssetKind, X402Choice } from './x402.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: '@passki/agent', version: '0.2.0' };

export const AGENT_MCP_TOOLS = [
  {
    name: 'passki_agent_whoami',
    description: "This agent's Passki identity: name (e.g. scout.passki.eth), post-quantum Sui address and ERC-5564 stealth meta-address.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'passki_sign_in',
    description: 'Sign in with Passki: sign a site/API challenge (domain + nonce) with this agent\'s key. stealth=true signs as a per-app pseudonymous address instead of the named identity.',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Relying host, e.g. example.com' },
        nonce: { type: 'string', description: 'Nonce issued by the site (8+ letters/digits)' },
        uri: { type: 'string', description: 'Optional origin (host must equal domain)' },
        ttlSeconds: { type: 'number', description: 'Validity in seconds (30..86400, default 300)' },
        stealth: { type: 'boolean', description: 'Sign in with an unlinkable per-app address (no name)' },
      },
      required: ['domain', 'nonce'],
    },
  },
  {
    name: 'passki_sign_in_challenge',
    description: 'Issue a Sign in with Passki challenge (fresh nonce + validity window) for a domain this agent protects.',
    inputSchema: { type: 'object', properties: { domain: { type: 'string' }, uri: { type: 'string' }, ttlSeconds: { type: 'number' } }, required: ['domain'] },
  },
  {
    name: 'passki_verify_sign_in',
    description: 'Verify a Sign in with Passki login (message + signature) against the expected domain and nonce. local=true checks the signature offline (name binding not checked); otherwise passki.xyz also checks the name.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' }, signature: { type: 'string' }, domain: { type: 'string' }, nonce: { type: 'string' },
        local: { type: 'boolean' }, allowPseudonymous: { type: 'boolean' },
      },
      required: ['message', 'signature', 'domain', 'nonce'],
    },
  },
  {
    name: 'passki_x402_fetch',
    description: 'Fetch a URL; if it answers HTTP 402 (x402), pay it in Sui USDC (or SUI) from this agent\'s own wallet and return the paid response.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        method: { type: 'string', description: 'HTTP method (default GET)' },
        body: { type: 'string', description: 'Request body (string)' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        prefer: { type: 'string', enum: ['USDC', 'SUI'] },
        maxPrice: { type: 'string', description: 'Per-request ceiling in base units of the chosen asset (default 1 USDC / 0.1 SUI)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'passki_stealth_address',
    description: "Unlinkable per-app addresses: the agent's own app-scoped Sui address + ERC-5564 EVM stealth address for an app/domain, or (with metaAddress) a one-time stealth address for someone else's st:eth: meta-address.",
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'App or domain, e.g. example.com or claude-code' },
        fresh: { type: 'boolean', description: 'One-time EVM address instead of the deterministic per-app one' },
        metaAddress: { type: 'string', description: 'Recipient st:eth:0x… meta-address (sender side)' },
      },
    },
  },
] as const;

export interface AgentMcpOptions {
  api?: string;
  fetch?: typeof fetch;
  /** Test hook / custom settlement for x402 payments. */
  pay?: (choice: X402Choice) => Promise<string>;
  retryDelayMs?: number;
}

type Json = Record<string, unknown>;

function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v.trim()) throw new Error(what + ' is required');
  return v;
}

export function createAgentMcpServer(agent: PasskiAgent, opts: AgentMcpOptions = {}) {
  async function callTool(name: string, args: Json): Promise<unknown> {
    switch (name) {
      case 'passki_agent_whoami':
        return { name: agent.fullName, address: agent.address, parent: agent.name ? agent.parent : null, stealthMetaAddress: agent.stealthMetaAddress() };
      case 'passki_sign_in':
        return agent.signIn({
          domain: str(args.domain, 'domain'), nonce: str(args.nonce, 'nonce'),
          uri: typeof args.uri === 'string' ? args.uri : undefined,
          ttlSeconds: typeof args.ttlSeconds === 'number' ? args.ttlSeconds : undefined,
          stealth: args.stealth === true,
        });
      case 'passki_sign_in_challenge':
        return createSignInChallenge({ domain: str(args.domain, 'domain'), uri: typeof args.uri === 'string' ? args.uri : undefined, ttlSeconds: typeof args.ttlSeconds === 'number' ? args.ttlSeconds : undefined });
      case 'passki_verify_sign_in': {
        const login = { message: str(args.message, 'message'), signature: str(args.signature, 'signature') };
        const expect = { domain: str(args.domain, 'domain'), nonce: str(args.nonce, 'nonce') };
        if (args.local === true || args.allowPseudonymous === true) return verifySignInLocally(login, { ...expect, allowPseudonymous: args.allowPseudonymous === true });
        return verifySignIn(login, { ...expect, api: opts.api, fetch: opts.fetch });
      }
      case 'passki_x402_fetch': {
        const prefer = args.prefer === 'SUI' || args.prefer === 'USDC' ? (args.prefer as X402AssetKind) : undefined;
        let maxPrice: Partial<Record<X402AssetKind, bigint>> | undefined;
        if (args.maxPrice != null) {
          if (!/^\d+$/.test(String(args.maxPrice))) throw new Error('maxPrice must be an integer in base units');
          const m = BigInt(String(args.maxPrice));
          maxPrice = { USDC: m, SUI: m };
        }
        const init: RequestInit = { method: typeof args.method === 'string' ? args.method.toUpperCase() : 'GET' };
        if (typeof args.body === 'string') init.body = args.body;
        if (args.headers && typeof args.headers === 'object') init.headers = args.headers as Record<string, string>;
        const r = await agent.fetch(str(args.url, 'url'), init, { prefer, maxPrice, fetch: opts.fetch, pay: opts.pay, retryDelayMs: opts.retryDelayMs });
        return { status: r.status, ok: r.ok, paid: r.paid, receipt: r.receipt, data: r.data };
      }
      case 'passki_stealth_address': {
        if (typeof args.metaAddress === 'string' && args.metaAddress) return generateStealthAddress(args.metaAddress);
        return agent.appAddresses(str(args.app, 'app (or metaAddress)'), { fresh: args.fresh === true });
      }
      default:
        throw new Error('Unknown tool: ' + name);
    }
  }

  async function handleJsonRpc(msg: unknown): Promise<Json | null> {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg as { id?: unknown; method?: string; params?: { name?: string; arguments?: Json } };
    if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    if (method === 'notifications/initialized') return null;
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: AGENT_MCP_TOOLS } };
    if (method === 'tools/call') {
      try {
        const data = await callTool(String(params?.name), params?.arguments ?? {});
        const text = JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
      } catch (err) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] } };
      }
    }
    if (id !== undefined) return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
    return null;
  }

  return { tools: AGENT_MCP_TOOLS, callTool, handleJsonRpc };
}
