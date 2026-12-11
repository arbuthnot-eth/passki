/**
 * Passki Alias Vault & Relinquish HTTP Routes (`/api/alias/*`)
 *
 *   - GET  /api/alias/resolve/:address  — resolve any linked login address → canonical vault
 *   - POST /api/alias/link              — signed by existing alias to link a new login method
 *   - POST /api/alias/revoke            — signed by existing alias to revoke another alias
 *   - POST /api/alias/relinquish        — signed by existing alias to hand off vault to a fresh Sui key
 */

import { Hono } from 'hono';
import { verifyPersonalMessageSignaturePQ } from '../sui-pq.js';
import {
  buildAliasActionMessage,
  normalizeSuiAddr,
  type AliasVaultIkaAddresses,
  type AliasVaultRecord,
} from './agents/alias-vault.js';

export interface AliasHubStub {
  aliasResolveByAddress(address: string): Promise<AliasVaultRecord | null>;
  aliasLink(params: {
    actorAddress: string;
    newAliasAddress: string;
    provider?: string;
    label?: string;
    actorProvider?: string;
    actorLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
  }): Promise<AliasVaultRecord>;
  aliasRevoke(params: { actorAddress: string; targetAddress: string }): Promise<AliasVaultRecord>;
  aliasRelinquish(params: {
    actorAddress: string;
    newOwnerAddress: string;
    newOwnerProvider?: string;
    newOwnerLabel?: string;
    ensName?: string | null;
    onChainVaultId?: string | null;
    ikaAddresses?: Partial<AliasVaultIkaAddresses>;
    sweepDigest?: string | null;
  }): Promise<AliasVaultRecord>;
}

export interface AliasRoutesEnv {
  PASSKI_X402_HUB?: DurableObjectNamespace & { get(id: DurableObjectId): AliasHubStub };
}

const SIG_MAX_AGE_MS = 5 * 60 * 1000;

function getAliasHub(env: AliasRoutesEnv): AliasHubStub | null {
  if (!env.PASSKI_X402_HUB) return null;
  return env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('alias-registry'));
}

export function createAliasRoutesApp() {
  const router = new Hono<{ Bindings: AliasRoutesEnv }>();

  router.get('/resolve/:address', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const addr = normalizeSuiAddr(c.req.param('address'));
      const alias = await hub.aliasResolveByAddress(addr);
      return c.json({ ok: true, address: addr, alias, vault: alias });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Invalid address' }, 400);
    }
  });

  router.post('/link', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        actorAddress?: string;
        newAliasAddress?: string;
        provider?: string;
        label?: string;
        actorProvider?: string;
        actorLabel?: string;
        ensName?: string | null;
        onChainVaultId?: string | null;
        ikaAddresses?: Partial<AliasVaultIkaAddresses>;
        timestamp?: number;
        signature?: string;
      };
      const actor = normalizeSuiAddr(body.actorAddress || '');
      const target = normalizeSuiAddr(body.newAliasAddress || '');
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIG_MAX_AGE_MS) {
        return c.json({ ok: false, error: 'Signature timestamp expired — please retry' }, 400);
      }
      if (!body.signature) return c.json({ ok: false, error: 'Signature required' }, 400);
      const msg = buildAliasActionMessage({
        action: 'link',
        actorAddress: actor,
        targetAddress: target,
        timestamp: ts,
        provider: body.provider,
      });
      const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), body.signature, { aliasOf: actor });
      if (pk.toSuiAddress().toLowerCase() !== actor) {
        return c.json({ ok: false, error: 'Signature does not match actor address' }, 403);
      }
      const alias = await hub.aliasLink({
        actorAddress: actor,
        newAliasAddress: target,
        provider: body.provider,
        label: body.label,
        actorProvider: body.actorProvider,
        actorLabel: body.actorLabel,
        ensName: body.ensName,
        onChainVaultId: body.onChainVaultId,
        ikaAddresses: body.ikaAddresses,
      });
      return c.json({ ok: true, alias, vault: alias });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Link failed' }, 400);
    }
  });

  router.post('/revoke', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        actorAddress?: string;
        targetAddress?: string;
        timestamp?: number;
        signature?: string;
      };
      const actor = normalizeSuiAddr(body.actorAddress || '');
      const target = normalizeSuiAddr(body.targetAddress || '');
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIG_MAX_AGE_MS) {
        return c.json({ ok: false, error: 'Signature timestamp expired' }, 400);
      }
      if (!body.signature) return c.json({ ok: false, error: 'Signature required' }, 400);
      const msg = buildAliasActionMessage({
        action: 'revoke',
        actorAddress: actor,
        targetAddress: target,
        timestamp: ts,
      });
      const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), body.signature, { aliasOf: actor });
      if (pk.toSuiAddress().toLowerCase() !== actor) {
        return c.json({ ok: false, error: 'Signature does not match actor address' }, 403);
      }
      const alias = await hub.aliasRevoke({ actorAddress: actor, targetAddress: target });
      return c.json({ ok: true, alias, vault: alias });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Revoke failed' }, 400);
    }
  });

  router.post('/relinquish', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        actorAddress?: string;
        newOwnerAddress?: string;
        newOwnerProvider?: string;
        newOwnerLabel?: string;
        ensName?: string | null;
        onChainVaultId?: string | null;
        ikaAddresses?: Partial<AliasVaultIkaAddresses>;
        sweepDigest?: string | null;
        timestamp?: number;
        signature?: string;
      };
      const actor = normalizeSuiAddr(body.actorAddress || '');
      const target = normalizeSuiAddr(body.newOwnerAddress || '');
      const ts = Number(body.timestamp || 0);
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIG_MAX_AGE_MS) {
        return c.json({ ok: false, error: 'Signature timestamp expired' }, 400);
      }
      if (!body.signature) return c.json({ ok: false, error: 'Signature required' }, 400);
      const msg = buildAliasActionMessage({
        action: 'relinquish',
        actorAddress: actor,
        targetAddress: target,
        timestamp: ts,
        provider: body.newOwnerProvider,
        sweepDigest: body.sweepDigest || undefined,
      });
      const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), body.signature, { aliasOf: actor });
      if (pk.toSuiAddress().toLowerCase() !== actor) {
        return c.json({ ok: false, error: 'Signature does not match actor address' }, 403);
      }
      const alias = await hub.aliasRelinquish({
        actorAddress: actor,
        newOwnerAddress: target,
        newOwnerProvider: body.newOwnerProvider,
        newOwnerLabel: body.newOwnerLabel,
        ensName: body.ensName,
        onChainVaultId: body.onChainVaultId,
        ikaAddresses: body.ikaAddresses,
        sweepDigest: body.sweepDigest,
      });
      return c.json({ ok: true, alias, vault: alias });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Relinquish failed' }, 400);
    }
  });

  return router;
}
