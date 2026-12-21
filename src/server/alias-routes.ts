/**
 * Passki Alias Vault & Relinquish HTTP Routes (`/api/alias/*`)
 *
 *   - GET  /api/alias/resolve/:address  — resolve any linked login address → canonical vault
 *   - POST /api/alias/link              — signed by existing alias to link a new login method
 *   - POST /api/alias/revoke            — signed by existing alias to revoke another alias
 *   - POST /api/alias/relinquish        — signed by existing alias to hand off vault to a fresh Sui key
 *
 * Ika user-share handoff (public data only; seeds and shares never leave the browser):
 *   - POST /api/alias/share-key         — signed by the linked login: publish its Ika encryption key (public half)
 *   - POST /api/alias/share-reencrypted — signed by a login holding the share: record the re-encrypted share id
 *   - POST /api/alias/share-accepted    — signed by the linked login: record that it accepted that share
 */

import { Hono } from 'hono';
import { verifyPersonalMessageSignaturePQ } from '../sui-pq.js';
import {
  buildAliasActionMessage,
  normalizeSuiAddr,
  type AliasAction,
  type AliasVaultIkaAddresses,
  type AliasVaultRecord,
} from './agents/alias-vault.js';
import { sanitizeCurve, verifyEncryptionKeyBundle, type EncryptionKeyBundle, type IkaCurveName } from '../ika-share-bundle.js';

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
  aliasPublishShareKey?(params: { aliasAddress: string; bundle: EncryptionKeyBundle }): Promise<AliasVaultRecord>;
  aliasRecordShareReEncryption?(params: {
    actorAddress: string;
    aliasAddress: string;
    curve: IkaCurveName;
    dwalletId: string;
    shareId: string;
    sourceShareId: string;
    sourceEncryptionKeyAddress: string;
    encryptionKeyAddress: string;
    digest?: string | null;
  }): Promise<AliasVaultRecord>;
  aliasRecordShareAccepted?(params: { aliasAddress: string; curve: IkaCurveName; shareId: string; digest?: string | null }): Promise<AliasVaultRecord>;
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
  return env.PASSKI_X402_HUB.get(env.PASSKI_X402_HUB.idFromName('alias-registry')) as unknown as AliasHubStub;
}

/** Verify a fresh alias-action signature from `actor` (PQ ML-DSA-65, Sui address aliases, or classical). */
async function verifyAliasAction(params: {
  action: AliasAction;
  actor: string;
  target: string;
  timestamp: unknown;
  signature: unknown;
  curve?: string;
  dwalletId?: string;
  shareId?: string;
}): Promise<string | null> {
  const ts = Number(params.timestamp || 0);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIG_MAX_AGE_MS) return 'Signature timestamp expired — please retry';
  if (!params.signature || typeof params.signature !== 'string') return 'Signature required';
  const msg = buildAliasActionMessage({
    action: params.action,
    actorAddress: params.actor,
    targetAddress: params.target,
    timestamp: ts,
    curve: params.curve,
    dwalletId: params.dwalletId,
    shareId: params.shareId,
  });
  const pk = await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(msg), params.signature, { aliasOf: params.actor });
  return pk.toSuiAddress().toLowerCase() === params.actor ? null : 'Signature does not match actor address';
}

export function createAliasRoutesApp() {
  const router = new Hono<{ Bindings: AliasRoutesEnv }>();

  // The linked login publishes the public half of its Ika encryption key (first sign-in).
  router.post('/share-key', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub?.aliasPublishShareKey) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as { aliasAddress?: string; bundle?: Partial<EncryptionKeyBundle>; timestamp?: number; signature?: string };
      const alias = normalizeSuiAddr(body.aliasAddress || '');
      const bundle = await verifyEncryptionKeyBundle(body.bundle);
      const bad = await verifyAliasAction({ action: 'share-key', actor: alias, target: bundle.encryptionKeyAddress, timestamp: body.timestamp, signature: body.signature, curve: bundle.curve });
      if (bad) return c.json({ ok: false, error: bad }, bad.startsWith('Signature does not') ? 403 : 400);
      const vault = await hub.aliasPublishShareKey({ aliasAddress: alias, bundle });
      return c.json({ ok: true, alias: vault, vault });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Publishing the key failed' }, 400);
    }
  });

  // A login holding the share re-encrypted it on-chain to a linked login; record the new share id.
  router.post('/share-reencrypted', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub?.aliasRecordShareReEncryption) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as {
        actorAddress?: string; aliasAddress?: string; curve?: string; dwalletId?: string; shareId?: string;
        sourceShareId?: string; sourceEncryptionKeyAddress?: string; encryptionKeyAddress?: string; digest?: string | null;
        timestamp?: number; signature?: string;
      };
      const actor = normalizeSuiAddr(body.actorAddress || '');
      const alias = normalizeSuiAddr(body.aliasAddress || '');
      const curve = sanitizeCurve(body.curve);
      const dwalletId = normalizeSuiAddr(body.dwalletId || '');
      const shareId = normalizeSuiAddr(body.shareId || '');
      const bad = await verifyAliasAction({ action: 'share-reencrypt', actor, target: alias, timestamp: body.timestamp, signature: body.signature, curve, dwalletId, shareId });
      if (bad) return c.json({ ok: false, error: bad }, bad.startsWith('Signature does not') ? 403 : 400);
      const vault = await hub.aliasRecordShareReEncryption({
        actorAddress: actor,
        aliasAddress: alias,
        curve,
        dwalletId,
        shareId,
        sourceShareId: body.sourceShareId || '',
        sourceEncryptionKeyAddress: body.sourceEncryptionKeyAddress || '',
        encryptionKeyAddress: body.encryptionKeyAddress || '',
        digest: body.digest ?? null,
      });
      return c.json({ ok: true, alias: vault, vault });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Recording the re-encryption failed' }, 400);
    }
  });

  // The linked login accepted the share re-encrypted to it.
  router.post('/share-accepted', async (c) => {
    const hub = getAliasHub(c.env);
    if (!hub?.aliasRecordShareAccepted) return c.json({ ok: false, error: 'Alias hub unavailable' }, 503);
    try {
      const body = (await c.req.json()) as { aliasAddress?: string; curve?: string; shareId?: string; digest?: string | null; timestamp?: number; signature?: string };
      const alias = normalizeSuiAddr(body.aliasAddress || '');
      const curve = sanitizeCurve(body.curve);
      const shareId = normalizeSuiAddr(body.shareId || '');
      const bad = await verifyAliasAction({ action: 'share-accept', actor: alias, target: shareId, timestamp: body.timestamp, signature: body.signature, curve });
      if (bad) return c.json({ ok: false, error: bad }, bad.startsWith('Signature does not') ? 403 : 400);
      const vault = await hub.aliasRecordShareAccepted({ aliasAddress: alias, curve, shareId, digest: body.digest ?? null });
      return c.json({ ok: true, alias: vault, vault });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : 'Recording the accept failed' }, 400);
    }
  });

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
