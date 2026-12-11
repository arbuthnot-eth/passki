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
 */

import readline from 'node:readline';

const PASSKI_ORIGIN = (process.env.PASSKI_ORIGIN || 'https://passki.xyz').replace(/\/$/, '');
const SERVER_INFO = { name: '@passki/mcp', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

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
];

function cleanHandle(raw) {
  return String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .replace(/\.(passki\.eth|passki\.xyz|sui)$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '');
}

export async function executeTool(name, args = {}, fetchImpl = fetch) {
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
