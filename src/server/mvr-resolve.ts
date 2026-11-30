// HTTP front-door for the multichain MVR + ENS contract registry.
//
// GET  /api/mvr/resolve?q=@org/pkg[&network=mainnet|testnet]
// POST /api/mvr/register   { ensName, suiPackageId, evm, solanaProgramId, ... }
//
// Resolution runs in the Worker so browsers don't have to talk to
// Ethereum RPCs (CORS) or the MVR public-good endpoints themselves.
// The register path is pure calldata — it never submits a transaction.

import type { Context } from 'hono';
import {
  buildRegisterContractRecord,
  parseContractIdentifier,
  resolveMultichainContract,
  type MvrNetwork,
  type RegisterContractInput,
} from '../client/ens-mvr.js';

const MAX_QUERY = 255;

function networkOf(raw: string | undefined): MvrNetwork | undefined {
  if (!raw) return undefined;
  const n = raw.toLowerCase();
  if (n === 'mainnet' || n === 'testnet') return n;
  return undefined;
}

export async function handleMvrResolve(c: Context) {
  const q = (c.req.query('q') ?? c.req.query('name') ?? '').trim();
  if (!q) return c.json({ error: 'missing q' }, 400);
  if (q.length > MAX_QUERY) return c.json({ error: 'q too long' }, 400);
  try {
    parseContractIdentifier(q);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'invalid identifier' }, 400);
  }
  const network = networkOf(c.req.query('network') ?? undefined);
  try {
    const result = await resolveMultichainContract(q, {
      network,
      tryBothMvrNetworks: !network,
    });
    return c.json(result, 200, { 'cache-control': 'public, max-age=30' });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'resolve failed' }, 502);
  }
}

export async function handleMvrRegister(c: Context) {
  let body: RegisterContractInput;
  try {
    body = await c.req.json<RegisterContractInput>();
  } catch {
    return c.json({ error: 'invalid json' }, 400);
  }
  if (!body?.ensName || typeof body.ensName !== 'string') {
    return c.json({ error: 'missing ensName' }, 400);
  }
  try {
    const payload = buildRegisterContractRecord(body);
    return c.json(payload);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'register build failed' }, 400);
  }
}
