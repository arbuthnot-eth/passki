/**
 * Multi-login dWallet access: hand the Ika user secret share to a newly linked Passki login.
 *
 * Ika's native mechanism (verified against @ika.xyz/sdk 0.3.1, unchanged in 0.6.0, and the deployed
 * mainnet coordinator_inner.move):
 *
 *   1. Receiver derives its own UserShareEncryptionKeys from ITS OWN seed source (signature / PRF /
 *      local secret, see ika-user-seed.ts) and publishes the PUBLIC half (encryption key + Ed25519
 *      signature + signer pubkey). Ika files it under ed25519_address(signer pubkey).
 *   2. That key is registered on-chain with coordinator::register_encryption_key. The Move function
 *      only checks the Ed25519 signature, not the tx sender, so the login that already holds the share
 *      can pay for it: the new login needs no SUI to receive a share.
 *   3. The holder decrypts its own share locally and calls IkaTransaction.requestReEncryptUserShareFor
 *      (coordinator::request_re_encrypt_user_share_for, paid in IKA + SUI). The network verifies the
 *      encryption proof; the new EncryptedUserSecretKeyShare reaches NetworkVerificationCompleted.
 *   4. Receiver accepts it with acceptEncryptedUserShare({ sourceEncryptionKey, sourceEncryptedUserSecretKeyShare,
 *      destinationEncryptedUserSecretKeyShare }): it first verifies the SOURCE login's signature over the
 *      dWallet public output (pinned source key address from the signed registry record, never trusted
 *      from the network alone, per the SDK's security warning), then signs the output itself
 *      (state -> KeyHolderSigned). accept_encrypted_user_share also only checks signatures.
 *   5. From then on the receiver finds the share whose encryption_key_address is its own key address,
 *      decrypts it with its own keys and signs with the same dWallet.
 *
 * Seeds, decryption keys and decrypted shares stay in memory in the browser. This module never logs
 * or stores them and only ever hands the registry public values.
 */
import { bytesToHex, verifyEncryptionKeyBundle, type EncryptionKeyBundle, type IkaCurveName } from '../ika-share-bundle.js';
import { pickUserShareId, type ShareLike } from './dwallet-sign.js';

export type HandoffStatus = 'pending-key' | 'key-published' | 're-encrypted' | 'accepted';

export interface ShareHandoffView {
  aliasAddress: string;
  curve: IkaCurveName;
  status: HandoffStatus;
  encryptionKey: EncryptionKeyBundle | null;
  dwalletId: string | null;
  shareId: string | null;
  sourceEncryptionKeyAddress: string | null;
  sourceShareId: string | null;
}

export interface HandoffVault {
  primaryAddress: string;
  aliases: Array<{ address: string }>;
  shareHandoffs?: ShareHandoffView[];
}

/** The parts of UserShareEncryptionKeys this flow uses (public getters + local crypto). */
export interface ShareKeysLike {
  encryptionKey: Uint8Array;
  getSuiAddress(): string;
  getSigningPublicKeyBytes(): Uint8Array;
  getEncryptionKeySignature(): Promise<Uint8Array>;
  getUserOutputSignatureForTransferredDWallet(dWallet: unknown, sourceShare: unknown, sourceEncryptionKey: unknown): Promise<Uint8Array>;
  decryptUserShare(dWallet: unknown, share: unknown, protocolPublicParameters: Uint8Array): Promise<{ secretShare: Uint8Array; verifiedPublicOutput: Uint8Array }>;
}

export interface OnChainEncryptionKey {
  encryption_key: number[] | Uint8Array;
  signer_public_key: number[] | Uint8Array;
  signer_address: string;
}

export interface FullShare extends ShareLike {
  dwallet_id?: string;
  state: ShareLike['state'] & { $kind?: string; KeyHolderSigned?: { user_output_signature: number[] } };
}

/** Ika operations, implemented with the real SDK in ika.ts (createShareHandoffIka) and mocked in tests. */
export interface ShareHandoffIkaPort {
  getActiveEncryptionKey(address: string): Promise<OnChainEncryptionKey | null>;
  /** coordinator::register_encryption_key for someone else's public key (signature-checked; any payer). */
  registerEncryptionKey(bundle: EncryptionKeyBundle): Promise<{ digest: string }>;
  getDWallet(dwalletId: string): Promise<unknown>;
  listShares(dWallet: unknown): Promise<ShareLike[]>;
  getShare(shareId: string): Promise<FullShare>;
  protocolParameters(dWallet: unknown): Promise<Uint8Array>;
  /** SDK verifyUserShare: the decrypted share really is this dWallet's user share (awaited; see PR notes). */
  verifySecretShare(args: { secretShare: Uint8Array; verifiedPublicOutput: Uint8Array; protocolParameters: Uint8Array }): Promise<boolean>;
  /** IkaTransaction.requestReEncryptUserShareFor with an already-verified secret share. */
  requestReEncrypt(args: { dWallet: unknown; destinationEncryptionKeyAddress: string; sourceShare: FullShare; sourceSecretShare: Uint8Array }): Promise<{ digest: string; newShareId: string }>;
  waitShareState(shareId: string, state: 'NetworkVerificationCompleted'): Promise<FullShare>;
  /** coordinator::accept_encrypted_user_share with the receiver's user-output signature. */
  submitAccept(args: { dWallet: unknown; shareId: string; userOutputSignature: Uint8Array }): Promise<{ digest: string }>;
}

/** /api/alias/share-* calls (each signed by the acting login; see ui.ts). */
export interface ShareHandoffRegistryPort {
  publishKey(bundle: EncryptionKeyBundle): Promise<HandoffVault>;
  recordReEncryption(p: {
    aliasAddress: string; curve: IkaCurveName; dwalletId: string; shareId: string; sourceShareId: string;
    sourceEncryptionKeyAddress: string; encryptionKeyAddress: string; digest: string;
  }): Promise<HandoffVault>;
  recordAccepted(p: { curve: IkaCurveName; shareId: string; digest: string }): Promise<HandoffVault>;
}

export class ShareHandoffBlockedError extends Error {
  constructor(message: string) { super(message); this.name = 'ShareHandoffBlockedError'; }
}

const lc = (s: string | null | undefined) => (s ?? '').toLowerCase();

/** Public half of this login's encryption key for one curve. */
export async function encryptionKeyBundleFor(keys: ShareKeysLike, curve: IkaCurveName): Promise<EncryptionKeyBundle> {
  return {
    curve,
    encryptionKeyAddress: lc(keys.getSuiAddress()),
    encryptionKey: bytesToHex(keys.encryptionKey),
    encryptionKeySignature: bytesToHex(await keys.getEncryptionKeySignature()),
    signerPublicKey: bytesToHex(keys.getSigningPublicKeyBytes()),
  };
}

/**
 * What the signed-in login should do for this vault right now. Handoffs for addresses that are no
 * longer members (revoked) are ignored even if a stale record still lists them.
 */
export function planShareHandoffs(vault: HandoffVault | null, me: string): {
  publish: IkaCurveName[];
  reEncrypt: ShareHandoffView[];
  accept: ShareHandoffView[];
} {
  const out = { publish: [] as IkaCurveName[], reEncrypt: [] as ShareHandoffView[], accept: [] as ShareHandoffView[] };
  if (!vault) return out;
  const self = lc(me);
  const members = new Set(vault.aliases.map((a) => lc(a.address)));
  if (!members.has(self)) return out;
  for (const h of vault.shareHandoffs ?? []) {
    const who = lc(h.aliasAddress);
    if (!members.has(who)) continue;
    if (who === self) {
      if (h.status === 'pending-key') out.publish.push(h.curve);
      else if (h.status === 're-encrypted') out.accept.push(h);
    } else if (h.status === 'key-published' && h.encryptionKey) {
      out.reEncrypt.push(h);
    }
  }
  return out;
}

/** Receiver, first sign-in: publish this login's public encryption key so a holder can re-encrypt to it. */
export async function publishMyShareKey(params: { keys: ShareKeysLike; curve: IkaCurveName; registry: ShareHandoffRegistryPort }): Promise<HandoffVault> {
  const bundle = await verifyEncryptionKeyBundle(await encryptionKeyBundleFor(params.keys, params.curve));
  return params.registry.publishKey(bundle);
}

/**
 * Holder (any login that can already decrypt the share): re-encrypt it to a linked login's key.
 * Refuses revoked / unlinked logins before touching the chain.
 */
export async function reEncryptShareTo(params: {
  vault: HandoffVault;
  actorAddress: string;
  actorKeys: ShareKeysLike;
  dwalletId: string;
  handoff: ShareHandoffView;
  ika: ShareHandoffIkaPort;
  registry: ShareHandoffRegistryPort;
}): Promise<{ shareId: string; digest: string; registeredKey: boolean }> {
  const { vault, actorKeys, handoff, ika, registry } = params;
  const target = lc(handoff.aliasAddress);
  const members = new Set(vault.aliases.map((a) => lc(a.address)));
  if (!members.has(target)) throw new ShareHandoffBlockedError('That login was revoked, so it gets no new copy of the dWallet share');
  if (!members.has(lc(params.actorAddress))) throw new ShareHandoffBlockedError('Only a login linked to this vault can hand out its share');
  if (target === lc(params.actorAddress)) throw new ShareHandoffBlockedError('A login cannot re-encrypt to itself');
  if (handoff.status !== 'key-published' || !handoff.encryptionKey) throw new ShareHandoffBlockedError('That login has not published its Ika encryption key yet; it will on its next sign-in');
  const bundle = await verifyEncryptionKeyBundle(handoff.encryptionKey);
  if (bundle.curve !== handoff.curve) throw new ShareHandoffBlockedError('Encryption key curve does not match the handoff');

  // Make sure Ika knows the destination key, and that it is exactly the one the login published.
  let registeredKey = false;
  let onChain = await ika.getActiveEncryptionKey(bundle.encryptionKeyAddress);
  if (!onChain) {
    await ika.registerEncryptionKey(bundle);
    registeredKey = true;
    onChain = await ika.getActiveEncryptionKey(bundle.encryptionKeyAddress);
    if (!onChain) throw new Error('The linked login\'s encryption key did not show up on Ika after registering it');
  }
  if (bytesToHex(Uint8Array.from(onChain.encryption_key)) !== bundle.encryptionKey || lc(onChain.signer_address) !== bundle.encryptionKeyAddress) {
    throw new ShareHandoffBlockedError('The encryption key on Ika does not match the one this login published');
  }

  const dWallet = await ika.getDWallet(params.dwalletId);
  const mine = lc(actorKeys.getSuiAddress());
  const sourceId = pickUserShareId(await ika.listShares(dWallet), mine);
  if (!sourceId) throw new ShareHandoffBlockedError('This login has no accepted share on that dWallet, so it cannot hand one out');
  const sourceShare = await ika.getShare(sourceId);
  // Decrypt + verify our own share (checks our signature over the dWallet output, then the share
  // itself against the output). The SDK's sourceSecretShare overload does not verify it. In memory only.
  const pp = await ika.protocolParameters(dWallet);
  const { secretShare, verifiedPublicOutput } = await actorKeys.decryptUserShare(dWallet, sourceShare, pp);
  if (!(await ika.verifySecretShare({ secretShare, verifiedPublicOutput, protocolParameters: pp }))) {
    secretShare.fill(0);
    throw new Error('This login\'s decrypted share did not verify against the dWallet; refusing to hand it out');
  }
  const { digest, newShareId } = await ika.requestReEncrypt({
    dWallet,
    destinationEncryptionKeyAddress: bundle.encryptionKeyAddress,
    sourceShare,
    sourceSecretShare: secretShare,
  });
  secretShare.fill(0);
  await registry.recordReEncryption({
    aliasAddress: target,
    curve: handoff.curve,
    dwalletId: params.dwalletId,
    shareId: newShareId,
    sourceShareId: sourceId,
    sourceEncryptionKeyAddress: mine,
    encryptionKeyAddress: bundle.encryptionKeyAddress,
    digest,
  });
  return { shareId: newShareId, digest, registeredKey };
}

/**
 * Receiver: accept the share re-encrypted to this login. Verifies that it is encrypted to OUR key,
 * that it came from the share the registry pinned, and that the pinned source login signed the dWallet
 * output, before signing the output ourselves.
 */
export async function acceptShareForMe(params: {
  me: string;
  keys: ShareKeysLike;
  handoff: ShareHandoffView;
  ika: ShareHandoffIkaPort;
  registry: ShareHandoffRegistryPort;
}): Promise<{ shareId: string; digest: string }> {
  const { keys, handoff, ika, registry } = params;
  if (lc(handoff.aliasAddress) !== lc(params.me)) throw new ShareHandoffBlockedError('That share handoff is for a different login');
  if (handoff.status !== 're-encrypted' || !handoff.shareId || !handoff.dwalletId || !handoff.sourceShareId || !handoff.sourceEncryptionKeyAddress) {
    throw new ShareHandoffBlockedError('No re-encrypted share is waiting for this login');
  }
  const myKey = lc(keys.getSuiAddress());
  if (handoff.encryptionKey && lc(handoff.encryptionKey.encryptionKeyAddress) !== myKey) {
    throw new ShareHandoffBlockedError('That share was re-encrypted to a different key than this login derives now');
  }
  const dWallet = await ika.getDWallet(handoff.dwalletId);
  const dest = await ika.waitShareState(handoff.shareId, 'NetworkVerificationCompleted');
  if (lc(dest.encryption_key_address) !== myKey) throw new ShareHandoffBlockedError('That share is not encrypted to this login');
  if (lc(dest.source_encrypted_user_secret_key_share_id ?? '') !== lc(handoff.sourceShareId)) throw new ShareHandoffBlockedError('That share does not come from the pinned source share');
  const source = await ika.getShare(handoff.sourceShareId);
  const pinned = lc(handoff.sourceEncryptionKeyAddress);
  if (lc(source.encryption_key_address) !== pinned) throw new ShareHandoffBlockedError('Source share is not encrypted to the pinned source login');
  const sourceKey = await ika.getActiveEncryptionKey(pinned);
  if (!sourceKey || lc(sourceKey.signer_address) !== pinned) throw new ShareHandoffBlockedError('Source login\'s encryption key does not match the pinned address');
  // SDK: verifies the source signature over the dWallet public output, then signs it with our key.
  const userOutputSignature = await keys.getUserOutputSignatureForTransferredDWallet(dWallet, source, sourceKey);
  const { digest } = await ika.submitAccept({ dWallet, shareId: handoff.shareId, userOutputSignature });
  await registry.recordAccepted({ curve: handoff.curve, shareId: handoff.shareId, digest });
  return { shareId: handoff.shareId, digest };
}
