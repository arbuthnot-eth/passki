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
 *   - passki_dwallet_sponsor         Sponsor an IKA dWallet for a Sui address, paid in USDC (QR / pay URL)
 *   - passki_dwallet_quote          Exact USDC (rounded up to the cent) to sponsor a dWallet from Sui / Solana / Base / Ethereum (read-only)
 *   - passki_dwallet_voucher_status  Check a sponsored dWallet voucher (pending / funded / redeemed / expired)
 *   - passki_usdc_bridge_quote       Circle CCTP V2 quote + burn payload (native USDC: Ethereum, Base, Solana, Sui)
 *   - passki_usdc_bridge_status      Circle Iris attestation status for a CCTP burn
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
    name: 'passki_dwallet_sponsor',
    description: 'Sponsor a cross-chain IKA dWallet (BTC/ETH via secp256k1, or Solana via ed25519) for a Sui address, paid in USDC. Returns a voucher with the exact USDC amount, the treasury address and a 1-tap pay URL (good for a QR); it funds automatically once the USDC lands. Passki then covers the SUI gas and IKA fees, and the recipient creates the dWallet locally (Passki never sees its secret share). With PASSKI_OPERATOR_TOKEN in the environment the voucher is funded immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        recipient: { type: 'string', description: 'Sui address that will own the dWallet (0x + 64 hex)' },
        curve: { type: 'string', enum: ['secp256k1', 'ed25519'], description: "secp256k1 (BTC + ETH, default) or ed25519 (Solana)" },
        sponsor: { type: 'string', description: 'Optional: sponsor Sui address (for attribution and per-sponsor caps)' },
        sourceChain: { type: 'string', enum: ['sui', 'base', 'ethereum', 'solana'], description: 'Chain the USDC comes from (default sui). base/ethereum: Circle CCTP V2 burn to the Sui treasury; solana: Solana Pay URI.' },
      },
      required: ['recipient'],
    },
  },
  {
    name: 'passki_dwallet_quote',
    description: 'Read-only quote: the exact USDC (rounded up to the nearest cent, e.g. "1.60") to sponsor an IKA dWallet from Sui, Solana, Base or Ethereum, with the pay method, treasury address and CCTP burn amount per chain. Creates no voucher — call passki_dwallet_sponsor for a pay link / QR.',
    inputSchema: {
      type: 'object',
      properties: { curve: { type: 'string', enum: ['secp256k1', 'ed25519'], description: 'secp256k1 (BTC + ETH, default) or ed25519 (Solana)' } },
    },
  },
  {
    name: 'passki_dwallet_voucher_status',
    description: 'Check a sponsored dWallet voucher: pending (waiting for USDC), funded (ready to redeem), redeemed (dWallet created, with the DKG digest) or expired.',
    inputSchema: {
      type: 'object',
      properties: { voucherId: { type: 'string', description: 'Voucher id (iv_…)' } },
      required: ['voucherId'],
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
        recipient: { type: 'string', description: 'Recipient on the destination chain (0x… EVM/Sui address or Solana base58)' },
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

async function executeDWalletTool(name, args, fetchImpl) {
  if (name === 'passki_dwallet_quote') {
    const curve = args.curve === undefined || args.curve === '' ? 'secp256k1' : String(args.curve);
    if (curve !== 'secp256k1' && curve !== 'ed25519') throw new Error("curve must be 'secp256k1' or 'ed25519'.");
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ika/quote?curve=${curve}`);
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `Quote failed (HTTP ${res.status})`);
    return json;
  }
  if (name === 'passki_dwallet_voucher_status') {
    const id = String(args.voucherId || '').trim();
    if (!/^iv_[0-9a-f]{32}$/.test(id)) throw new Error('voucherId must look like iv_ + 32 hex.');
    const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ika/voucher/${id}`);
    const json = await res.json();
    if (!res.ok || !json.ok) throw new Error(json.error || `Voucher lookup failed (HTTP ${res.status})`);
    return json;
  }
  // passki_dwallet_sponsor
  const recipient = suiAddress(args.recipient, 'recipient');
  const curve = args.curve === undefined ? 'secp256k1' : String(args.curve);
  if (curve !== 'secp256k1' && curve !== 'ed25519') throw new Error("curve must be 'secp256k1' or 'ed25519'.");
  const sponsor = args.sponsor ? suiAddress(args.sponsor, 'sponsor') : undefined;
  const sourceChain = args.sourceChain === undefined ? 'sui' : String(args.sourceChain);
  if (!BRIDGE_CHAINS.includes(sourceChain)) throw new Error('sourceChain must be sui, base, ethereum or solana.');
  const token = (process.env.PASSKI_OPERATOR_TOKEN || '').trim();
  const res = await fetchImpl(`${PASSKI_ORIGIN}/api/ika/voucher`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-passki-operator': token } : {}) },
    body: JSON.stringify({ recipient, curve, ...(sponsor ? { sponsor } : {}), ...(sourceChain !== 'sui' ? { sourceChain } : {}) }),
  });
  const json = await res.json();
  if (!json.ok || (res.status !== 402 && !res.ok)) throw new Error(json.error || `Voucher failed (HTTP ${res.status})`);
  return {
    ...json,
    next: json.status === 'pending'
      ? `Pay exactly ${json.usdcAmount} USDC on Sui to ${json.payTo} (or open ${json.payUrl}). Poll passki_dwallet_voucher_status until funded.`
      : 'Funded. The recipient opens passki.xyz (Ika → Create) or runs: passki-agent dwallet redeem <agent> <voucherId> --dkg-file dkg.json',
  };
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
  if (name === 'passki_usdc_bridge_quote' || name === 'passki_usdc_bridge_status') {
    return executeBridgeTool(name, args, fetchImpl);
  }
  if (name === 'passki_persona_create' || name === 'passki_persona_list') {
    return executePersonaTool(name, args, fetchImpl);
  }
  if (name === 'passki_dwallet_sponsor' || name === 'passki_dwallet_voucher_status' || name === 'passki_dwallet_quote') {
    return executeDWalletTool(name, args, fetchImpl);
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
