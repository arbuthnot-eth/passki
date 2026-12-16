#!/usr/bin/env node
/**
 * @passki/mcp — Zero-dependency Web4 MCP stdio server for Passki (https://passki.xyz).
 *
 * Works out of the box with Claude Code, Cursor, Claude Desktop, and OpenClaw:
 *   npx @passki/mcp
 *
 * Tools:
 *   - passki_resolve_handle          Resolve any .passki.eth / .sui handle across 8 chains
 *   - passki_create_pay_link         Generate instant USD pay link, OG card & README badge
 *   - passki_check_availability      Check whether <handle>.passki.eth is available to claim free
 *   - passki_check_unclaimed_gifts   Check pending 14-day Sui USDC escrow gifts waiting on a handle
 *   - passki_express_onramp          Generate Apple Pay / Google Pay -> Sui USDC ($0 gas transfers) link
 *   - passki_persona_create          Create a persona grant: let a delegate agent claim several free names
 *                                    (operator token via PASSKI_OPERATOR_TOKEN, or a pre-signed owner grant)
 *   - passki_persona_list            List an owner's persona grants and the names claimed under them
 *   - passki_usdc_bridge_quote       Circle CCTP V2 quote + burn payload (native USDC: Ethereum, Base, Solana, Sui)
 *   - passki_usdc_bridge_status      Circle Iris attestation status for a CCTP burn
 *   - passki_sign_in_challenge       Issue a Sign in with Passki challenge (domain-bound nonce + validity window)
 *   - passki_verify_sign_in          Verify a Sign in with Passki login (signature + name binding) via passki.xyz
 *
 * Agent-held keys (sign in, x402 auto-pay in Sui USDC, per-app stealth addresses) live in
 * `passki-agent mcp --as <agent>` (@passki/agent), so this server stays keyless.
 */

import readline from 'node:readline';

const PASSKI_ORIGIN = (process.env.PASSKI_ORIGIN || 'https://passki.xyz').replace(/\/$/, '');
const SERVER_INFO = { name: '@passki/mcp', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';
const SUI_ADDR = /^0x[0-9a-fA-F]{64}$/;
const DEFAULT_GRANT_TTL_S = 30 * 24 * 60 * 60;

export const TOOLS = [
  {
    name: 'passki_resolve_handle',
    description: 'Resolve any Passki / ENSv2 / SuiNS handle (e.g. brando, brando.passki.eth, @brando) across Sui, ETH, Base, Arbitrum, Optimism, Solana, Bitcoin, TRON, and x402 paid inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Handle to resolve (e.g. "brando" or "brando.passki.eth")' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'passki_create_pay_link',
    description: 'Create an instant multichain USD payment request link, OpenGraph share card, and GitHub README SVG badge for any Passki handle.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Recipient handle (e.g. "brando")' },
        amountUsd: { type: 'number', description: 'USD amount to request (e.g. 25 or 5.5)' },
      },
      required: ['handle', 'amountUsd'],
    },
  },
  {
    name: 'passki_check_availability',
    description: 'Check if a free ($0 ETH gas) <handle>.passki.eth universal username is available to claim.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Desired handle label (e.g. "alice")' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'passki_check_unclaimed_gifts',
    description: 'Check whether any unclaimed 14-day Sui USDC escrow gifts are waiting for a handle on passki.xyz.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Target handle (e.g. "alice")' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'passki_express_onramp',
    description: 'Generate an express Apple Pay or Google Pay -> Sui USDC ($0 gas transfers; optional Base) checkout URL for any Passki handle.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Recipient Passki handle (e.g. "brando")' },
        amountUsd: { type: 'number', description: 'USD amount (default 25)' },
        paymentMethod: { type: 'string', enum: ['apple_pay', 'google_pay'], description: 'Express wallet method' },
        network: { type: 'string', enum: ['sui', 'base'], description: 'Settlement rail (default "sui" for $0 gas-sponsored transfers)' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'passki_persona_create',
    description: 'Create a Passki persona grant: an owner (Grok Build operator or human passkey wallet) lets a delegate agent claim several free <label>.passki.eth names (pooled 10 new names/day per owner). Uses PASSKI_OPERATOR_TOKEN from the environment, or pass a grant the owner already signed (nonce, expiresAt, timestamp, signature). The delegate then claims with "passki-agent persona create <agent> <label> --grant <grantId>".',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Owner Sui address (0x + 64 hex)' },
        delegate: { type: 'string', description: 'Delegate agent Sui address (0x + 64 hex)' },
        prefix: { type: 'string', description: 'Optional: every label claimed under the grant must start with this (e.g. "scout-")' },
        maxClaims: { type: 'number', description: 'How many names the delegate may claim (1-100, default 10)' },
        expiresInSeconds: { type: 'number', description: 'Grant lifetime in seconds (default 30 days, max 365 days)' },
        nonce: { type: 'string', description: 'Pre-signed grant only: the nonce the owner signed' },
        expiresAt: { type: 'number', description: 'Pre-signed grant only: the expiry (Unix ms) the owner signed' },
        timestamp: { type: 'number', description: 'Pre-signed grant only: the timestamp the owner signed' },
        signature: { type: 'string', description: 'Pre-signed grant only: owner Sui personal-message signature over the Passki Persona Grant message' },
      },
      required: ['owner', 'delegate'],
    },
  },
  {
    name: 'passki_usdc_bridge_quote',
    description: 'Quote a native 1:1 USDC transfer over Circle CCTP V2 between Sui, Base, Ethereum and Solana. Returns the Fast/Standard fee (from Circle, with a capped fallback), worst-case amount received, ETA and a ready-to-sign burn payload (EVM approve + depositForBurn calldata, Solana deposit_for_burn params, or the Sui PTB plan). When the destination is Sui, the receiver claims the USDC on Sui with their own wallet (≈0.005 SUI gas); Passki never signs.',
    inputSchema: {
      type: 'object',
      properties: {
        fromChain: { type: 'string', enum: ['sui', 'base', 'ethereum', 'solana'] },
        toChain: { type: 'string', enum: ['sui', 'base', 'ethereum', 'solana'] },
        amountUsdc: { type: 'string', description: 'USDC amount, e.g. "2.5" (6 decimals max)' },
        recipient: { type: 'string', description: 'Recipient on the destination chain (0x… EVM/Sui address, or a Solana wallet address, not a token account)' },
        fast: { type: 'boolean', description: 'Fast Transfer when the source supports it (default true)' },
      },
      required: ['fromChain', 'toChain', 'amountUsdc', 'recipient'],
    },
  },
  {
    name: 'passki_usdc_bridge_status',
    description: 'Check Circle Iris V2 attestation status for a CCTP burn (not_found / pending / complete), the decoded amount, recipient and destination, and whether the Sui mint is ready.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceChain: { type: 'string', enum: ['sui', 'base', 'ethereum', 'solana'] },
        txHash: { type: 'string', description: 'Burn transaction hash / signature / digest on the source chain' },
      },
      required: ['sourceChain', 'txHash'],
    },
  },
  {
    name: 'passki_sign_in_challenge',
    description: 'Issue a Sign in with Passki challenge for a domain: a fresh nonce and validity window the agent or user signs (social login for apps, auth for agent APIs).',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Relying host, e.g. example.com' },
        uri: { type: 'string', description: 'Optional origin (host must equal domain)' },
        ttlSeconds: { type: 'number', description: 'Validity in seconds (30..86400, default 300)' },
      },
      required: ['domain'],
    },
  },
  {
    name: 'passki_verify_sign_in',
    description: 'Verify a Sign in with Passki login (message + signature) for the expected domain and nonce: passki.xyz checks the signature (post-quantum ML-DSA-65 or any Sui wallet) and that the .passki.eth / .whelm.eth name belongs to the address.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        signature: { type: 'string' },
        domain: { type: 'string', description: 'Expected domain' },
        nonce: { type: 'string', description: 'Expected nonce (from passki_sign_in_challenge)' },
        allowPseudonymous: { type: 'boolean', description: 'Accept per-app stealth logins (no name)' },
      },
      required: ['message', 'signature', 'domain', 'nonce'],
    },
  },
  {
    name: 'passki_persona_list',
    description: "List a Passki owner's persona grants (active / revoked / expired / exhausted, with remaining claims) and every persona name claimed under them.",
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Owner Sui address (0x + 64 hex)' },
      },
      required: ['owner'],
    },
  },
];

const NONCE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** Sign in with Passki challenge: what a site or agent API hands out before a login. */
export function createSignInChallenge(args = {}, now = Date.now()) {
  const domain = String(args.domain || '').trim().toLowerCase();
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(domain) || (!domain.includes('.') && !domain.startsWith('localhost'))) {
    throw new Error('domain must be a host like example.com');
  }
  const uri = args.uri ? String(args.uri) : `https://${domain}`;
  if (new URL(uri).host !== domain) throw new Error('uri host must equal domain');
  const ttl = Math.min(Math.max(Number(args.ttlSeconds ?? 300) || 300, 30), 24 * 60 * 60);
  let nonce = '';
  while (nonce.length < 20) {
    for (const b of crypto.getRandomValues(new Uint8Array(40))) {
      if (b < 256 - (256 % NONCE_ALPHABET.length) && nonce.length < 20) nonce += NONCE_ALPHABET[b % NONCE_ALPHABET.length];
    }
  }
  return {
    domain, uri, nonce,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttl * 1000).toISOString(),
    expect: { domain, nonce },
    how: `The agent signs it with: passki-agent sign-in <agent> --domain ${domain} --nonce ${nonce}  (or the passki_sign_in tool of passki-agent mcp)`,
  };
}

function suiAddress(raw, what) {
  const a = String(raw || '').trim();
  if (!SUI_ADDR.test(a)) throw new Error(`${what} must be a Sui address (0x + 64 hex).`);
  return a.toLowerCase();
}

function randomNonce() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

async function executePersonaTool(name, args, fetchImpl) {
  if (name === 'passki_persona_list') {
    const owner = suiAddress(args.owner, 'owner');
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ens/personas/${owner}`);
    return await res.json();
  }
  // passki_persona_create
  const ownerSui = suiAddress(args.owner, 'owner');
  const delegateSui = suiAddress(args.delegate, 'delegate');
  const signed = typeof args.signature === 'string' && args.signature.length > 0;
  const token = (process.env.PASSKI_OPERATOR_TOKEN || '').trim();
  if (!signed && !token) {
    throw new Error('passki_persona_create needs PASSKI_OPERATOR_TOKEN in the MCP server environment (Grok Build operator), or a grant the owner signed (nonce, expiresAt, timestamp, signature). Owners can also run: passki-agent persona grant <owner-agent> --delegate <address>.');
  }
  const body = {
    ownerSui,
    delegateSui,
    prefix: args.prefix ?? null,
    maxClaims: args.maxClaims ?? 10,
    expiresAt: signed ? args.expiresAt : Date.now() + Math.round(Number(args.expiresInSeconds ?? DEFAULT_GRANT_TTL_S) * 1000),
    nonce: signed ? args.nonce : randomNonce(),
    ...(signed ? { timestamp: args.timestamp, signature: args.signature } : {}),
  };
  const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ens/persona/grant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(!signed && token ? { 'x-passki-operator': token } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok || !json.ok) throw new Error(json.error || `Persona grant failed (HTTP ${res.status})`);
  return {
    ...json,
    next: `Delegate claims a name: passki-agent persona create <delegate-agent> <label> --grant ${json.grant.grantId}`,
  };
}

function cleanHandle(raw) {
  return String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
}

const BRIDGE_CHAINS = ['sui', 'base', 'ethereum', 'solana'];

function usdcToMicro(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('amountUsdc must be a USDC amount like "2.5" (max 6 decimals).');
  const [w, d = ''] = s.split('.');
  const micro = BigInt(w) * 1000000n + BigInt((d + '000000').slice(0, 6));
  if (micro <= 0n) throw new Error('amountUsdc must be positive.');
  return micro.toString();
}

async function executeBridgeTool(name, args, fetchImpl) {
  if (name === 'passki_usdc_bridge_status') {
    const chain = String(args.sourceChain || '');
    if (!BRIDGE_CHAINS.includes(chain)) throw new Error('sourceChain must be sui, base, ethereum or solana.');
    const tx = String(args.txHash || '').trim();
    if (!/^[0-9A-Za-z]{32,90}$/.test(tx)) throw new Error('txHash looks invalid.');
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/bridge/usdc/status/${chain}/${encodeURIComponent(tx)}`);
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `Bridge status failed (HTTP ${res.status})`);
    return json;
  }
  // passki_usdc_bridge_quote
  const fromChain = String(args.fromChain || '');
  const toChain = String(args.toChain || '');
  if (!BRIDGE_CHAINS.includes(fromChain) || !BRIDGE_CHAINS.includes(toChain)) throw new Error('fromChain and toChain must be sui, base, ethereum or solana.');
  if (fromChain === toChain) throw new Error('fromChain and toChain must differ.');
  const res = await fetchImpl(`${PASSKI_ORIGIN}/api/bridge/usdc/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fromChain, toChain, amountUsdcMicro: usdcToMicro(args.amountUsdc), recipient: String(args.recipient || ''), ...(args.fast === undefined ? {} : { fast: !!args.fast }) }),
  });
  const json = await res.json();
  if (!res.ok || !json.ok) throw new Error(json.error || `Bridge quote failed (HTTP ${res.status})`);
  return json;
}

export async function executeTool(name, args = {}, fetchImpl = fetch) {
  if (name === 'passki_sign_in_challenge') return createSignInChallenge(args);
  if (name === 'passki_verify_sign_in') {
    for (const k of ['message', 'signature', 'domain', 'nonce']) {
      if (typeof args[k] !== 'string' || !args[k]) throw new Error(`${k} is required`);
    }
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: args.message, signature: args.signature, domain: args.domain, nonce: args.nonce, allowPseudonymous: args.allowPseudonymous === true }),
    });
    return await res.json();
  }
  if (name === 'passki_usdc_bridge_quote' || name === 'passki_usdc_bridge_status') {
    return executeBridgeTool(name, args, fetchImpl);
  }
  if (name === 'passki_persona_create' || name === 'passki_persona_list') {
    return executePersonaTool(name, args, fetchImpl);
  }
  const handle = cleanHandle(args.handle);
  if (!handle || handle.length < 2) {
    throw new Error('Invalid handle — provide at least 2 alphanumeric characters.');
  }

  if (name === 'passki_resolve_handle') {
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/agent/resolve/${encodeURIComponent(handle)}`);
    const json = await res.json();
    return json;
  }

  if (name === 'passki_create_pay_link') {
    const n = Number(args.amountUsd);
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) {
      throw new Error('amountUsd must be a positive number <= 1,000,000.');
    }
    const slug = Math.abs(n - Math.round(n)) < 1e-9 ? String(Math.round(n)) : n.toFixed(2);
    const payUrl = `${PASSKI_ORIGIN}/u/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}`;
    return {
      ok: true,
      handle: `${handle}.passki.eth`,
      amountUsd: slug,
      payUrl,
      ogCardSvg: `${payUrl}/card.svg`,
      readmeBadgeSvg: `${payUrl}/badge.svg`,
      readmeMarkdown: `[![Pay $${slug} to ${handle}.passki.eth](${payUrl}/badge.svg)](${payUrl})`,
      screenUrl: `${PASSKI_ORIGIN}/tv/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}`,
      obsOverlayUrl: `${PASSKI_ORIGIN}/tv/${encodeURIComponent(handle)}/${encodeURIComponent(slug)}?obs=1`,
    };
  }

  if (name === 'passki_check_availability') {
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ens/profile/${encodeURIComponent(handle)}`);
    const json = await res.json();
    return {
      ...json,
      claimUrl: `${PASSKI_ORIGIN}/?claim=${encodeURIComponent(handle)}`,
      profileUrl: `${PASSKI_ORIGIN}/u/${encodeURIComponent(handle)}`,
    };
  }

  if (name === 'passki_check_unclaimed_gifts') {
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/escrow/handle/${encodeURIComponent(handle)}`);
    return await res.json();
  }

  if (name === 'passki_express_onramp') {
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/onramp/guest-order`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        handle,
        amountUsd: args.amountUsd ?? 25,
        paymentMethod: args.paymentMethod || 'apple_pay',
        network: args.network || 'sui',
      }),
    });
    return await res.json();
  }

  throw new Error(`Unknown tool: ${name}`);
}

export async function handleJsonRpc(msg, fetchImpl = fetch) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    try {
      const data = await executeTool(params?.name, params?.arguments || {}, fetchImpl);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  if (id !== undefined) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
  return null;
}

// Run stdio transport only when executed directly as a CLI
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleJsonRpc(msg);
      if (reply) {
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(err) } })}\n`,
      );
    }
  });
}
