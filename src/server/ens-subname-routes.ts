/**
 * Passki Free `.passki.eth` ENS Subname & X OAuth 2.0 PKCE Routes
 *
 * Mounted on:
 *   - `/api/ens/*` — status, profile lookup, address lookup, free signed claims & bulk record updates
 *   - `/api/x/*`   — X OAuth 2.0 PKCE start (`/api/x/auth`) + callback (`/api/x/callback`)
 *
 * Every wallet-signed write verifies against `verifyPersonalMessageSignaturePQ`
 * so Brave PQ ML-DSA-65 (`0x07`), WaaP Secp256k1, SIP-9 Passkey (`0x06`), and
 * Slush/Backpack/Phantom Ed25519 wallets all work with zero Ethereum L1 gas.
 */

import { recordUsage, type UsageDataset } from './usage-stat.js';
import { pqRecordFromClaimSignature } from './pq-names.js';
import { Hono } from 'hono';
import { verifyPersonalMessageSignaturePQ, verifySuiPersonalMessageMlDsa65 } from '../sui-pq.js';
import {
  ALLOWED_SUBNAME_PARENTS,
  CLAIMS_PER_BONDED_OWNER_PER_DAY,
  DEFAULT_ENS_SUBNAME_PARENT,
  buildEnsClaimMessage,
  buildPersonaGrantMessage,
  buildPersonaRevokeMessage,
  normalizePersonaGrantTerms,
  personaGrantId,
  buildPqBindMessage,
  normalizeEnsSubnameLabel,
  normalizeParent,
  sanitizeChains,
  sanitizeTexts,
  type EnsSubnameChains,
  type EnsSubnameTexts,
  sanitizeClear,
} from './agents/ens-subnames.js';
import type { PasskiX402Hub } from './agents/passki-x402-hub.js';
import { aggregateMultiChainBalances } from './ens-balance.js';
import { lookupSuinsName, isSuinsHolder } from './suins-lookup.js';
import { isBrandReserved } from './reserved-names.js';
import { buildReceivePoolMessage, type PoolEntry } from '../receive-pool.js';
import { isPersonaGrantId } from '../persona-grant-message.js';

/** True when the owner holds the live `{label}.sui` it is claiming (bonded: higher daily limit). */
async function isSuinsBonded(parent: string, label: string, ownerSui: string): Promise<boolean> {
  if (parent !== 'passki.eth') return false;
  const suins = await lookupSuinsName(label).catch(() => null);
  return !!suins && isSuinsHolder(suins, ownerSui);
}

/** Verify a Sui personal-message signature (any scheme Passki accepts) came from `ownerSui`. */
async function signedBy(message: string, signature: unknown, ownerSui: string): Promise<boolean> {
  if (!signature || typeof signature !== 'string') return false;
  try {
    const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(message), signature, { aliasOf: ownerSui });
    return pk.toSuiAddress().toLowerCase() === ownerSui;
  } catch {
    return false;
  }
}

/** SuiNS owner wins: a live `{label}.sui` can only be claimed under
 *  passki.eth by its owner or target address. Returns an error or null. */
async function suinsClaimConflict(parent: string, label: string, ownerSui: string): Promise<string | null> {
  if (parent !== 'passki.eth') return null;
  const suins = await lookupSuinsName(label).catch(() => null);
  if (!suins || isSuinsHolder(suins, ownerSui)) return null;
  return `${label}.sui is registered on SuiNS to another address, so ${label}.passki.eth belongs to its owner`;
}

export interface EnsSubnameRoutesEnv {
  USAGE_STATS?: UsageDataset;
  PASSKI_X402_HUB?: DurableObjectNamespace<PasskiX402Hub>;
  ENS_SIGNER_PRIVATE_KEY?: string;
  X_CLIENT_ID?: string;
  X_CLIENT_SECRET?: string;
  PASSKI_BASE_URL?: string;
  HELIUS_API_KEY?: string;
  ALCHEMY_ETH_URL?: string;
  /** Operator secret for the agent kit: lets the operator skip daily claim limits. Nothing else. */
  PASSKI_OPERATOR_TOKEN?: string;
}

/** True when the request carries the operator token (x-passki-operator header). */
export function isOperatorRequest(header: string | undefined, expected: string | undefined): boolean {
  if (!expected || expected.length < 32 || !header) return false;
  const a = new TextEncoder().encode(header), b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}

const CLAIM_SIG_MAX_AGE_MS = 5 * 60 * 1000;
const PKCE_TTL_MS = 10 * 60 * 1000;

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function pkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(hash));
}

function randomBase64Url(byteLen = 32): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function getEnsHub(env: EnsSubnameRoutesEnv) {
  if (!env.PASSKI_X402_HUB) return null;
  return env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('ens-registry'));
}

function resolveOrigin(reqUrl: string, env: EnsSubnameRoutesEnv): string {
  if (env.PASSKI_BASE_URL) return env.PASSKI_BASE_URL.replace(/\/+$/, '');
  try {
    return new URL(reqUrl).origin;
  } catch {
    return 'https://passki.xyz';
  }
}

export function createEnsSubnameApp() {
  const router = new Hono<{ Bindings: EnsSubnameRoutesEnv }>();

  router.get('/status', (c) => {
    const origin = resolveOrigin(c.req.url, c.env);
    return c.json({
      ok: true,
      defaultParent: DEFAULT_ENS_SUBNAME_PARENT,
      acceptedParents: [...ALLOWED_SUBNAME_PARENTS],
      gatewayUrl: `${origin}/ens-resolver/{sender}/{data}.json`,
      ensSignerConfigured: Boolean(c.env.ENS_SIGNER_PRIVATE_KEY),
      xOAuthConfigured: Boolean(c.env.X_CLIENT_ID),
      hubReady: Boolean(c.env.PASSKI_X402_HUB),
    });
  });

  router.get('/profile/:label', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const parent = normalizeParent(c.req.query('parent'));
      const label = normalizeEnsSubnameLabel(c.req.param('label'));
      const record = await hub.ensLookupSubname(parent, label);
      // Live SuiNS names resolve automatically, so they're never "available"
      const suins = parent === 'passki.eth' ? await lookupSuinsName(label).catch(() => null) : null;
      return c.json({
        ok: true,
        available: !record && !suins && !isBrandReserved(label),
        ...(isBrandReserved(label) && !record ? { reserved: 'brand' } : {}),
        fullName: `${label}.${parent}`,
        record,
        suins: suins ? { name: `${label}.sui`, target: suins.target, owner: suins.owner } : null,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid label' }, 400);
    }
  });

  router.get('/by-address/:address', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    const address = c.req.param('address').trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(address)) {
      return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
    }
    const records = await hub.ensListByOwner(address);
    return c.json({ ok: true, address, records });
  });

  // Sum live SUI + ETH + Base + SOL + BTC + stables across a user's .eth records
  router.get('/balance', async (c) => {
    const hub = getEnsHub(c.env);
    const rawAddr = (c.req.query('address') || '').trim().toLowerCase();
    const rawName = (c.req.query('name') || '').trim().toLowerCase();
    let sui = /^0x[0-9a-f]{64}$/.test(rawAddr) ? rawAddr : null;
    let eth = (c.req.query('eth') || '').trim() || null;
    let base = (c.req.query('base') || '').trim() || null;
    let sol = (c.req.query('sol') || '').trim() || null;
    let btc = (c.req.query('btc') || '').trim() || null;
    let ensName: string | null = null;

    if (hub) {
      try {
        let rec = null;
        if (rawName) {
          const m = rawName.match(/^([a-z0-9-]+)\.(passki\.eth|waap\.eth|whelm\.eth)$/);
          if (m) {
            rec = await hub.ensLookupSubname(m[2], m[1]);
          } else if (/^[a-z0-9-]{3,63}$/.test(rawName)) {
            rec = await hub.ensLookupSubname(DEFAULT_ENS_SUBNAME_PARENT, rawName);
          }
        }
        if (!rec && sui) {
          const list = await hub.ensListByOwner(sui);
          rec = list.find((r) => r.parent === DEFAULT_ENS_SUBNAME_PARENT) || list[0] || null;
        }
        if (rec) {
          ensName = rec.fullName;
          sui = rec.chains.sui || rec.ownerSui || sui;
          eth = rec.chains.eth || eth;
          base = rec.chains.base || base;
          sol = rec.chains.sol || sol;
          btc = rec.chains.btc || btc;
        }
      } catch (err) {
        console.warn('[api/ens/balance] hub lookup failed:', err);
      }
    }

    if (!sui && !eth && !base && !sol && !btc) {
      return c.json({ error: 'Provide address, name, or at least one chain address' }, 400);
    }

    const summary = await aggregateMultiChainBalances({
      ensName,
      sui,
      eth,
      base,
      sol,
      btc,
      heliusApiKey: c.env.HELIUS_API_KEY,
      ethRpcUrl: c.env.ALCHEMY_ETH_URL,
    });
    return c.json(summary, 200, { 'cache-control': 'public, max-age=15' });
  });

  router.post('/claim', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        label?: string;
        parent?: string;
        ownerSui?: string;
        timestamp?: number;
        signature?: string;
        chains?: Partial<EnsSubnameChains>;
        texts?: Partial<EnsSubnameTexts>;
        /** Claim under an owner's persona grant (the signer is the grant's delegate). */
        grantId?: string;
        grant?: string;
      };
      const parent = normalizeParent(body.parent);
      const label = normalizeEnsSubnameLabel(body.label || '');
      const ownerSui = (body.ownerSui || '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) {
        return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
      }
      const rawGrant = body.grantId ?? body.grant;
      const grantId = rawGrant == null || rawGrant === '' ? undefined : String(rawGrant).trim();
      if (grantId !== undefined && !isPersonaGrantId(grantId)) {
        return c.json({ error: 'Invalid persona grant id' }, 400);
      }
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
        return c.json({ error: 'Claim signature timestamp expired — please retry' }, 400);
      }
      if (!body.signature || typeof body.signature !== 'string') {
        return c.json({ error: 'Passki signature required to claim' }, 400);
      }
      const chains = sanitizeChains(body.chains);
      const texts = sanitizeTexts(body.texts);
      const fullName = `${label}.${parent}`;
      const msg = buildEnsClaimMessage({
        action: 'claim',
        fullName,
        ownerSui,
        timestamp: ts,
        chains,
        texts,
        grantId,
      });
      const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), body.signature, { aliasOf: ownerSui });
      if (pk.toSuiAddress().toLowerCase() !== ownerSui) {
        return c.json({ error: 'Signature does not match owner address' }, 403);
      }
      const conflict = await suinsClaimConflict(parent, label, ownerSui);
      if (conflict) return c.json({ error: conflict }, 409);
      // Claimed from a PQ passkey: the claim signature proves the ML-DSA-65 key, so bind it now.
      const pqRecord = pqRecordFromClaimSignature(new TextEncoder().encode(msg), body.signature);
      const ip = c.req.header('cf-connecting-ip') || '';
      const clientKey = ip
        ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`passki-claim:${ip}`))))
            .slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
        : undefined;
      const bypassLimits = isOperatorRequest(c.req.header('x-passki-operator'), c.env.PASSKI_OPERATOR_TOKEN);
      if (grantId) {
        const { record, grant } = await hub.ensClaimViaPersona({
          grantId,
          parent,
          label,
          delegateSui: ownerSui,
          chains,
          texts,
          clientKey,
          bypassLimits,
        });
        recordUsage(c.env.USAGE_STATS, 'name_claim', parent, 'persona');
        return c.json({
          ok: true,
          record,
          persona: { grantId: grant.grantId, owner: grant.ownerSui, remaining: grant.remaining, status: grant.status },
        });
      }
      const record = await hub.ensClaimViaPasski({
        parent,
        label,
        ownerSui,
        chains,
        texts,
        clientKey,
        pqRecord,
        bypassLimits,
        ...(!bypassLimits && (await isSuinsBonded(parent, label, ownerSui)) ? { ownerDailyLimit: CLAIMS_PER_BONDED_OWNER_PER_DAY } : {}),
      });
      recordUsage(c.env.USAGE_STATS, 'name_claim', parent, bypassLimits ? 'operator' : '');
      return c.json({ ok: true, record });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Claim failed' }, 400);
    }
  });

  // ── Persona grants: one owner, many free agent names ──────────────
  // Owner = human passkey/Sui wallet (signs buildPersonaGrantMessage) or a Grok Build
  // operator (x-passki-operator: PASSKI_OPERATOR_TOKEN). Delegates then claim with
  // POST /claim { ..., grantId } signed by their own key.
  router.post('/persona/grant', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        ownerSui?: string; delegateSui?: string; prefix?: string | null; maxClaims?: number;
        expiresAt?: number; nonce?: string; timestamp?: number; signature?: string;
      };
      const terms = normalizePersonaGrantTerms(body);
      const operator = isOperatorRequest(c.req.header('x-passki-operator'), c.env.PASSKI_OPERATOR_TOKEN);
      let authMode: 'signature' | 'operator' = 'operator';
      if (body.signature || !operator) {
        if (!body.signature) return c.json({ error: 'Owner signature (or operator token) required to create a persona grant' }, 401);
        const ts = Number(body.timestamp || 0);
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
          return c.json({ error: 'Grant signature timestamp expired — please retry' }, 400);
        }
        if (!(await signedBy(buildPersonaGrantMessage({ ...terms, timestamp: ts }), body.signature, terms.ownerSui))) {
          return c.json({ error: 'Signature does not match owner address' }, 403);
        }
        authMode = 'signature';
      }
      const grantId = await personaGrantId(terms.ownerSui, terms.nonce);
      const grant = await hub.ensCreatePersonaGrant({ ...terms, grantId, authMode });
      return c.json({ ok: true, grant });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Persona grant failed';
      return c.json({ error: msg }, /already used/.test(msg) ? 409 : 400);
    }
  });

  router.post('/persona/revoke', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as { ownerSui?: string; grantId?: string; cascade?: boolean; timestamp?: number; signature?: string };
      const ownerSui = (body.ownerSui || '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) return c.json({ error: 'Valid 64-hex owner Sui address required' }, 400);
      const grantId = String(body.grantId || '').trim();
      if (!isPersonaGrantId(grantId)) return c.json({ error: 'Invalid persona grant id' }, 400);
      const cascade = body.cascade === true;
      const operator = isOperatorRequest(c.req.header('x-passki-operator'), c.env.PASSKI_OPERATOR_TOKEN);
      if (body.signature || !operator) {
        if (!body.signature) return c.json({ error: 'Owner signature (or operator token) required to revoke' }, 401);
        const ts = Number(body.timestamp || 0);
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
          return c.json({ error: 'Revoke signature timestamp expired — please retry' }, 400);
        }
        if (!(await signedBy(buildPersonaRevokeMessage({ ownerSui, grantId, cascade, timestamp: ts }), body.signature, ownerSui))) {
          return c.json({ error: 'Signature does not match owner address' }, 403);
        }
      }
      const result = await hub.ensRevokePersonaGrant({ grantId, ownerSui, cascade });
      return c.json({ ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Persona revoke failed';
      return c.json({ error: msg }, /Only the grant owner/.test(msg) ? 403 : /not found/.test(msg) ? 404 : 400);
    }
  });

  router.get('/personas/:owner', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    const owner = c.req.param('owner').trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(owner)) return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
    const result = await hub.ensListPersonas(owner);
    return c.json({ ok: true, owner, ...result });
  });

  router.post('/records', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        label?: string;
        parent?: string;
        ownerSui?: string;
        timestamp?: number;
        signature?: string;
        chains?: Partial<EnsSubnameChains>;
        texts?: Partial<EnsSubnameTexts>;
        clear?: unknown;
      };
      const parent = normalizeParent(body.parent);
      const label = normalizeEnsSubnameLabel(body.label || '');
      const ownerSui = (body.ownerSui || '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) {
        return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
      }
      const clear = sanitizeClear(body.clear);
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
        return c.json({ error: 'Update signature timestamp expired — please retry' }, 400);
      }
      if (!body.signature || typeof body.signature !== 'string') {
        return c.json({ error: 'Passki signature required to update records' }, 400);
      }
      const chains = sanitizeChains(body.chains);
      const texts = sanitizeTexts(body.texts);
      const fullName = `${label}.${parent}`;
      const msg = buildEnsClaimMessage({
        action: 'update',
        fullName,
        ownerSui,
        timestamp: ts,
        chains,
        texts,
        clear,
      });
      const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), body.signature, { aliasOf: ownerSui });
      if (pk.toSuiAddress().toLowerCase() !== ownerSui) {
        return c.json({ error: 'Signature does not match owner address' }, 403);
      }
      const record = await hub.ensUpdateRecords({
        parent,
        label,
        ownerSui,
        chains,
        texts,
        clear,
      });
      return c.json({ ok: true, record });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Record update failed' }, 400);
    }
  });

  // Bind / unbind the name's post-quantum (ML-DSA-65) key. Owner wallet signs; the PQ key
  // signs the same message as proof of possession, so nobody can attach a key they don't hold.
  // Private receiving: the name owner publishes public PQ receive addresses (never keys).
  router.post('/receive-pool', async (c) => {
    const hub = getEnsHub(c.env) as unknown as {
      ensLookupSubname(p: string, l: string): Promise<{ ownerSui: string } | null>;
      receivePoolAdd(n: string, e: PoolEntry[], owner: string): Promise<{ nextIndex: number; unused: number; total: number }>;
    } | null;
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as { label?: string; parent?: string; ownerSui?: string; entries?: unknown; timestamp?: number; signature?: string };
      const parent = normalizeParent(body.parent);
      // Pay surfaces resolve `<label>.passki.eth`; a pool anywhere else would never be served.
      if (parent !== 'passki.eth') return c.json({ error: 'Private receiving is for .passki.eth names' }, 400);
      const label = normalizeEnsSubnameLabel(body.label || '');
      const fullName = `${label}.${parent}`;
      const ownerSui = (body.ownerSui || '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
      const raw = Array.isArray(body.entries) ? body.entries : [];
      const entries: PoolEntry[] = raw.map((e) => ({
        index: Number((e as PoolEntry)?.index),
        address: String((e as PoolEntry)?.address || '').toLowerCase(),
      }));
      if (entries.length === 0 || entries.length > 100
        || entries.some((e) => !Number.isInteger(e.index) || e.index < 0 || e.index > 10_000 || !/^0x[0-9a-f]{64}$/.test(e.address))) {
        return c.json({ error: 'Between 1 and 100 valid receive addresses required' }, 400);
      }
      if (entries.some((e) => e.address === ownerSui)) return c.json({ error: 'The main address cannot be a receive address' }, 400);
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
        return c.json({ error: 'Signature timestamp expired — please retry' }, 400);
      }
      if (!body.signature) return c.json({ error: 'Owner signature required' }, 400);
      const record = await hub.ensLookupSubname(parent, label);
      if (!record || record.ownerSui.toLowerCase() !== ownerSui) return c.json({ error: 'Only the name owner can publish receive addresses' }, 403);
      const msg = new TextEncoder().encode(await buildReceivePoolMessage({ fullName, ownerSui, entries, timestamp: ts }));
      let ok = false;
      try { ok = (await verifyPersonalMessageSignaturePQ(msg, body.signature, { aliasOf: ownerSui })).toSuiAddress().toLowerCase() === ownerSui; } catch {}
      if (!ok) return c.json({ error: 'Signature does not match owner address' }, 403);
      const suinsConflict = await suinsClaimConflict(parent, label, ownerSui);
      if (suinsConflict) return c.json({ error: suinsConflict }, 409);
      const status = await hub.receivePoolAdd(fullName, entries, ownerSui);
      return c.json({ ok: true, ...status });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Receive pool update failed';
      return c.json({ error: msg }, /conflict/i.test(msg) ? 409 : 400);
    }
  });

  router.post('/pq-bind', async (c) => {
    const hub = getEnsHub(c.env);
    if (!hub) return c.json({ error: 'ENS subname hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        label?: string; parent?: string; ownerSui?: string; pqAddress?: string | null;
        timestamp?: number; ownerSignature?: string; pqSignature?: string;
      };
      const parent = normalizeParent(body.parent);
      const label = normalizeEnsSubnameLabel(body.label || '');
      const ownerSui = (body.ownerSui || '').trim().toLowerCase();
      const pqAddress = body.pqAddress ? String(body.pqAddress).trim().toLowerCase() : null;
      if (!/^0x[0-9a-f]{64}$/.test(ownerSui)) return c.json({ error: 'Valid 64-hex Sui address required' }, 400);
      if (pqAddress && !/^0x[0-9a-f]{64}$/.test(pqAddress)) return c.json({ error: 'Valid ML-DSA-65 address required' }, 400);
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > CLAIM_SIG_MAX_AGE_MS) {
        return c.json({ error: 'Signature timestamp expired — please retry' }, 400);
      }
      if (!body.ownerSignature) return c.json({ error: 'Owner signature required' }, 400);
      if (pqAddress && !body.pqSignature) return c.json({ error: 'Post-quantum proof signature required' }, 400);
      const msg = new TextEncoder().encode(buildPqBindMessage({ fullName: `${label}.${parent}`, ownerSui, pqAddress, timestamp: ts }));
      let ownerOk = false;
      try { ownerOk = (await verifyPersonalMessageSignaturePQ(msg, body.ownerSignature, { aliasOf: ownerSui })).toSuiAddress().toLowerCase() === ownerSui; } catch {}
      if (!ownerOk) return c.json({ error: 'Signature does not match owner address' }, 403);
      if (pqAddress) {
        try { verifySuiPersonalMessageMlDsa65(msg, body.pqSignature!, pqAddress); }
        catch { return c.json({ error: 'Post-quantum proof does not match the key being bound' }, 403); }
      }
      const record = await hub.ensSetPqKey({ parent, label, ownerSui, pqAddress });
      return c.json({ ok: true, record });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'PQ binding failed' }, 400);
    }
  });

  return router;
}

export function createXOAuthSubnameApp() {
  const router = new Hono<{ Bindings: EnsSubnameRoutesEnv }>();

  router.get('/auth', async (c) => {
    const origin = resolveOrigin(c.req.url, c.env);
    const wantsJson = (c.req.header('accept') || '').includes('application/json');
    const suiAddress = (c.req.query('address') || '').trim().toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(suiAddress)) {
      if (wantsJson) return c.json({ error: 'Connect a Passki wallet first (valid 64-hex Sui address required)' }, 400);
      return c.redirect(`${origin}/?x_claim_error=connect_wallet`, 302);
    }
    let parent = DEFAULT_ENS_SUBNAME_PARENT;
    try {
      parent = normalizeParent(c.req.query('parent'));
    } catch {
      parent = DEFAULT_ENS_SUBNAME_PARENT;
    }

    const clientId = (c.env.X_CLIENT_ID || '').trim();
    if (!clientId) {
      if (wantsJson) {
        return c.json({
          error: 'X_CLIENT_ID secret not configured on Cloudflare Worker yet',
          setupHint: 'Run `npx wrangler secret put X_CLIENT_ID` with your X OAuth 2.0 Client ID (Callback URL: https://passki.xyz/api/x/callback)',
        }, 503);
      }
      return c.redirect(`${origin}/?x_claim_error=oauth_unconfigured`, 302);
    }

    const hub = getEnsHub(c.env);
    if (!hub) {
      return c.json({ error: 'ENS subname hub unavailable' }, 503);
    }

    const state = randomBase64Url(24);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = await pkceChallenge(codeVerifier);
    const now = Date.now();
    await hub.ensSavePkceState({
      state,
      codeVerifier,
      suiAddress,
      parent,
      returnTo: origin,
      createdAt: now,
      expiresAt: now + PKCE_TTL_MS,
    });

    const redirectUri = `${origin}/api/x/callback`;
    const authUrl = new URL('https://x.com/i/oauth2/authorize');
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'users.read tweet.read');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    return c.redirect(authUrl.toString(), 302);
  });

  router.get('/callback', async (c) => {
    const origin = resolveOrigin(c.req.url, c.env);
    const errParam = c.req.query('error');
    if (errParam) {
      return c.redirect(`${origin}/?x_claim_error=${encodeURIComponent(errParam)}`, 302);
    }
    const code = (c.req.query('code') || '').trim();
    const state = (c.req.query('state') || '').trim();
    if (!code || !state) {
      return c.redirect(`${origin}/?x_claim_error=missing_code`, 302);
    }
    const hub = getEnsHub(c.env);
    const clientId = (c.env.X_CLIENT_ID || '').trim();
    if (!hub || !clientId) {
      return c.redirect(`${origin}/?x_claim_error=oauth_unconfigured`, 302);
    }

    const pkce = await hub.ensConsumePkceState(state);
    if (!pkce) {
      return c.redirect(`${origin}/?x_claim_error=expired_state`, 302);
    }

    try {
      const redirectUri = `${pkce.returnTo}/api/x/callback`;
      const tokenHeaders: Record<string, string> = {
        'content-type': 'application/x-www-form-urlencoded',
      };
      const form = new URLSearchParams({
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: clientId,
      });
      const clientSecret = (c.env.X_CLIENT_SECRET || '').trim();
      if (clientSecret) {
        tokenHeaders.authorization = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
      }
      const tokenRes = await fetch('https://api.x.com/2/oauth2/token', {
        method: 'POST',
        headers: tokenHeaders,
        body: form.toString(),
      });
      if (!tokenRes.ok) {
        const detail = await tokenRes.text().catch(() => '');
        console.warn('[x-oauth] token exchange failed:', tokenRes.status, detail.slice(0, 200));
        return c.redirect(`${pkce.returnTo}/?x_claim_error=token_exchange_failed`, 302);
      }
      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      if (!tokenJson.access_token) {
        return c.redirect(`${pkce.returnTo}/?x_claim_error=missing_access_token`, 302);
      }

      const meRes = await fetch(
        'https://api.x.com/2/users/me?user.fields=profile_image_url,description',
        { headers: { authorization: `Bearer ${tokenJson.access_token}` } },
      );
      if (!meRes.ok) {
        return c.redirect(`${pkce.returnTo}/?x_claim_error=user_lookup_failed`, 302);
      }
      const meJson = (await meRes.json()) as {
        data?: { id?: string; username?: string; profile_image_url?: string; description?: string };
      };
      const xUserId = meJson.data?.id?.trim();
      const xHandle = meJson.data?.username?.trim();
      if (!xUserId || !xHandle) {
        return c.redirect(`${pkce.returnTo}/?x_claim_error=invalid_x_profile`, 302);
      }

      try {
        const xLabel = normalizeEnsSubnameLabel(xHandle);
        if (await suinsClaimConflict(pkce.parent, xLabel, (pkce.suiAddress || '').toLowerCase())) {
          return c.redirect(`${pkce.returnTo}/?x_claim_error=suins_owner_wins`, 302);
        }
      } catch { /* label not normalizable — hub validates below */ }
      const record = await hub.ensClaimViaX({
        parent: pkce.parent,
        xUserId,
        xHandle,
        ownerSui: pkce.suiAddress,
        texts: {
          avatar: meJson.data?.profile_image_url?.replace('_normal', '_400x400'),
          description: meJson.data?.description,
        },
      });
      return c.redirect(
        `${pkce.returnTo}/?claimed=${encodeURIComponent(record.fullName)}&x=${encodeURIComponent(xHandle)}`,
        302,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'claim_failed';
      return c.redirect(`${pkce.returnTo}/?x_claim_error=${encodeURIComponent(msg)}`, 302);
    }
  });

  return router;
}
