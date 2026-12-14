/**
 * Browser glue for multi-login dWallet access: runs the share handoffs the signed-in login can do
 * right now (publish its key / re-encrypt to a linked login / accept a share sent to it) against the
 * /api/alias/share-* registry, and picks the signing context for "sign with linked login".
 */
import { buildClientAliasActionMsg, type AliasVaultApiRecord } from './alias-relinquish.js';
import {
  acceptShareForMe, planShareHandoffs, publishMyShareKey, reEncryptShareTo,
  type HandoffVault, type ShareHandoffRegistryPort,
} from './ika-share-handoff.js';
import type { UserSeedSource } from './ika-user-seed.js';
import type { IkaCurveName } from '../ika-share-bundle.js';

type SignPersonalMessage = (message: Uint8Array) => Promise<{ signature: string }>;
type SignAndExecute = (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;

/** /api/alias/share-* with a fresh personal-message signature from \`me\`. */
export function createShareRegistryHttp(me: string, sign: SignPersonalMessage, fetchImpl: typeof fetch = fetch): ShareHandoffRegistryPort {
  const post = async (path: string, body: Record<string, unknown>, msg: Parameters<typeof buildClientAliasActionMsg>[0]) => {
    const { signature } = await sign(new TextEncoder().encode(buildClientAliasActionMsg(msg)));
    const res = await fetchImpl(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, timestamp: msg.timestamp, signature }) });
    const j = (await res.json()) as { ok?: boolean; vault?: HandoffVault; error?: string };
    if (!res.ok || !j.ok || !j.vault) throw new Error(j.error || 'HTTP ' + res.status);
    return j.vault;
  };
  return {
    publishKey: (bundle) => post('/api/alias/share-key', { aliasAddress: me, bundle },
      { action: 'share-key', actorAddress: me, targetAddress: bundle.encryptionKeyAddress, timestamp: Date.now(), curve: bundle.curve }),
    recordReEncryption: (p) => post('/api/alias/share-reencrypted', { actorAddress: me, ...p },
      { action: 'share-reencrypt', actorAddress: me, targetAddress: p.aliasAddress, timestamp: Date.now(), curve: p.curve, dwalletId: p.dwalletId, shareId: p.shareId }),
    recordAccepted: (p) => post('/api/alias/share-accepted', { aliasAddress: me, ...p },
      { action: 'share-accept', actorAddress: me, targetAddress: p.shareId, timestamp: Date.now(), curve: p.curve }),
  };
}

export interface ShareHandoffRunResult { published: IkaCurveName[]; reEncrypted: string[]; accepted: IkaCurveName[]; errors: string[] }

/** Do every handoff step available to \`me\` for \`vault\`. Each step asks the wallet to sign. */
export async function runShareHandoffs(opts: {
  me: string;
  vault: AliasVaultApiRecord | null;
  signPersonalMessage: SignPersonalMessage;
  signAndExecute: SignAndExecute;
  /** This login's own non-signature seed source (passkey PRF / local secret), if it has one. */
  seedSource?: UserSeedSource;
  onStatus?: (msg: string) => void;
}): Promise<ShareHandoffRunResult> {
  const out: ShareHandoffRunResult = { published: [], reEncrypted: [], accepted: [], errors: [] };
  const plan = planShareHandoffs(opts.vault, opts.me);
  if (!opts.vault || (!plan.publish.length && !plan.reEncrypt.length && !plan.accept.length)) return out;
  const ika = await import('./ika.js');
  const curveOf = (c: IkaCurveName) => (c === 'ed25519' ? ika.Curve.ED25519 : ika.Curve.SECP256K1);
  const registry = createShareRegistryHttp(opts.me, opts.signPersonalMessage);
  const say = opts.onStatus ?? (() => {});
  const keysFor = (c: IkaCurveName, verify: boolean) => ika.loadUserShareEncryptionKeys(opts.me, curveOf(c), opts.signPersonalMessage, { seedSource: opts.seedSource, verify });
  const attempt = async (what: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { out.errors.push(what + ': ' + (e instanceof Error ? e.message : String(e))); }
  };

  for (const curve of plan.publish) {
    await attempt('publish ' + curve, async () => {
      say('Preparing this login\'s dWallet key (' + curve + ')…');
      // verify: a login whose signatures aren't deterministic and has no PRF/local seed fails HERE,
      // before anyone re-encrypts a share it could never open again.
      await publishMyShareKey({ keys: await keysFor(curve, !opts.seedSource), curve, registry });
      out.published.push(curve);
    });
  }

  if (plan.reEncrypt.length) {
    const st = await ika.getCrossChainStatus(opts.vault.primaryAddress);
    for (const h of plan.reEncrypt) {
      const dwalletId = h.curve === 'ed25519' ? st.solDWalletId : st.ethDWalletId;
      if (!dwalletId) continue; // vault has no dWallet on that curve
      await attempt('re-encrypt ' + h.curve + ' → ' + h.aliasAddress.slice(0, 10), async () => {
        say('Re-encrypting the ' + h.curve + ' dWallet share to ' + h.aliasAddress.slice(0, 8) + '…');
        const port = await ika.createShareHandoffIka({ sender: opts.me, curve: h.curve, signAndExecute: opts.signAndExecute });
        await reEncryptShareTo({ vault: opts.vault as HandoffVault, actorAddress: opts.me, actorKeys: await keysFor(h.curve, false) as never, dwalletId, handoff: h, ika: port, registry });
        out.reEncrypted.push(h.aliasAddress);
      });
    }
  }

  for (const h of plan.accept) {
    await attempt('accept ' + h.curve, async () => {
      say('Accepting the ' + h.curve + ' dWallet share sent to this login…');
      const port = await ika.createShareHandoffIka({ sender: opts.me, curve: h.curve, signAndExecute: opts.signAndExecute });
      await acceptShareForMe({ me: opts.me, keys: await keysFor(h.curve, false) as never, handoff: h, ika: port, registry });
      out.accepted.push(h.curve);
    });
  }
  return out;
}

/**
 * Who sends dWallet signing txs for \`me\`. A linked login (not the vault primary) signs with its own
 * share but must send as the primary, which owns the DWalletCap and pays IKA; Sui allows that only
 * when \`me\` is one of the primary's native address aliases (0x2::address_alias).
 */
export function linkedSigningContext(me: string, vault: Pick<AliasVaultApiRecord, 'primaryAddress' | 'aliases'> | null, primaryAliases: string[]):
  { sender: string; shareHolder?: { address: string }; reason?: string } {
  const self = me.toLowerCase();
  if (!vault || vault.primaryAddress.toLowerCase() === self || !vault.aliases.some((a) => a.address.toLowerCase() === self)) return { sender: me };
  if (!primaryAliases.map((a) => a.toLowerCase()).includes(self)) {
    return { sender: me, reason: 'This login holds a share but cannot use the vault\'s DWalletCap until the primary adds it as a Sui address alias' };
  }
  return { sender: vault.primaryAddress, shareHolder: { address: me } };
}
