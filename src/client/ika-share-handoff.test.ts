import { describe, expect, test } from 'bun:test';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import {
  acceptShareForMe, planShareHandoffs, publishMyShareKey, reEncryptShareTo, ShareHandoffBlockedError,
  type FullShare, type HandoffVault, type ShareHandoffIkaPort, type ShareHandoffRegistryPort, type ShareHandoffView, type ShareKeysLike,
} from './ika-share-handoff.js';
import { pickShareForLogin, pickUserShareId } from './dwallet-sign.js';
import { verifyEncryptionKeyBundle, type EncryptionKeyBundle } from '../ika-share-bundle.js';

const OWNER = '0x' + 'a1'.repeat(32);
const PASSKEY = '0x' + 'b2'.repeat(32);
const REVOKED = '0x' + 'c3'.repeat(32);
const DWALLET = '0x' + '11'.repeat(32);
const PUBLIC_OUTPUT = new Uint8Array([7, 7, 7, 7]);
const SECRET = new Uint8Array([42, 43, 44, 45, 46]);

/**
 * Fake login keys. "Encryption" is modelled by the chain storing who a share is encrypted to: only the
 * keys whose address matches can decrypt it. Signatures are real Ed25519 so the bundle checks are real.
 */
function fakeKeys(): ShareKeysLike & { address: string; decrypts: string[] } {
  const kp = Ed25519Keypair.generate();
  const encryptionKey = crypto.getRandomValues(new Uint8Array(64));
  const address = kp.getPublicKey().toSuiAddress();
  const decrypts: string[] = [];
  return {
    address,
    decrypts,
    encryptionKey,
    getSuiAddress: () => address,
    getSigningPublicKeyBytes: () => kp.getPublicKey().toRawBytes(),
    getEncryptionKeySignature: () => kp.sign(encryptionKey),
    async getUserOutputSignatureForTransferredDWallet(_dw, source, sourceKey) {
      const s = source as FullShare & { signedBy?: string };
      const k = sourceKey as { signer_address: string };
      if (s.signedBy !== k.signer_address) throw new Error('Invalid signature');
      return kp.sign(PUBLIC_OUTPUT);
    },
    async decryptUserShare(_dw, share) {
      const s = share as FullShare & { plaintextFor?: string; signedBy?: string };
      if (s.encryption_key_address !== address || s.signedBy !== address) throw new Error('cannot decrypt');
      decrypts.push(s.id);
      return { secretShare: SECRET.slice(), verifiedPublicOutput: PUBLIC_OUTPUT };
    },
  };
}

type ChainShare = FullShare & { signedBy?: string };

/** In-memory Ika: encryption keys table + one dWallet's share table. Records every call. */
function fakeIka(owner: ReturnType<typeof fakeKeys>, opts: { verifyOk?: boolean } = {}) {
  const keys = new Map<string, { encryption_key: number[]; signer_public_key: number[]; signer_address: string }>();
  keys.set(owner.address, { encryption_key: Array.from(owner.encryptionKey), signer_public_key: Array.from(owner.getSigningPublicKeyBytes()), signer_address: owner.address });
  const shares: ChainShare[] = [{ id: '0x' + '01'.repeat(32), encryption_key_address: owner.address, state: { '@variant': 'KeyHolderSigned' }, source_encrypted_user_secret_key_share_id: null, signedBy: owner.address }];
  const calls: string[] = [];
  const reEncryptArgs: Array<{ destinationEncryptionKeyAddress: string; sourceSecretShare: Uint8Array }> = [];
  let n = 1;
  const port: ShareHandoffIkaPort = {
    async getActiveEncryptionKey(a) { calls.push('getKey'); return keys.get(a) ?? null; },
    async registerEncryptionKey(b) {
      calls.push('register');
      const v = await verifyEncryptionKeyBundle(b); // Move: ed25519_verify + ed25519_address
      keys.set(v.encryptionKeyAddress, { encryption_key: Array.from(Buffer.from(v.encryptionKey, 'hex')), signer_public_key: Array.from(Buffer.from(v.signerPublicKey, 'hex')), signer_address: v.encryptionKeyAddress });
      return { digest: 'REG' };
    },
    async getDWallet(id) { calls.push('getDWallet'); return { id, state: { Active: { public_output: Array.from(PUBLIC_OUTPUT) } } }; },
    async listShares() { calls.push('listShares'); return shares.map((s) => ({ ...s })); },
    async getShare(id) { const s = shares.find((x) => x.id === id); if (!s) throw new Error('no share ' + id); return { ...s }; },
    async protocolParameters() { return new Uint8Array([1]); },
    async verifySecretShare() { calls.push('verify'); return opts.verifyOk ?? true; },
    async requestReEncrypt(a) {
      calls.push('reencrypt');
      if (!keys.has(a.destinationEncryptionKeyAddress)) throw new Error('EncryptionKey not registered');
      reEncryptArgs.push({ destinationEncryptionKeyAddress: a.destinationEncryptionKeyAddress, sourceSecretShare: a.sourceSecretShare.slice() });
      const id = '0x' + (++n).toString(16).padStart(2, '0').repeat(32);
      shares.push({ id, encryption_key_address: a.destinationEncryptionKeyAddress, state: { '@variant': 'AwaitingNetworkVerification' }, source_encrypted_user_secret_key_share_id: a.sourceShare.id });
      return { digest: 'RE' + n, newShareId: id };
    },
    async waitShareState(id) {
      const s = shares.find((x) => x.id === id)!;
      if (s.state?.['@variant'] === 'AwaitingNetworkVerification') s.state = { '@variant': 'NetworkVerificationCompleted' }; // network verifies the proof
      return { ...s };
    },
    async submitAccept({ shareId }) {
      calls.push('accept');
      const s = shares.find((x) => x.id === shareId)!;
      if (s.state?.['@variant'] !== 'NetworkVerificationCompleted') throw new Error('EWrongState');
      s.state = { '@variant': 'KeyHolderSigned' };
      s.signedBy = s.encryption_key_address;
      return { digest: 'ACC' };
    },
  };
  return { port, calls, shares, keys, reEncryptArgs };
}

/** Registry double mirroring the Durable Object store's state machine. */
function fakeRegistry(vault: HandoffVault, me: string) {
  const recorded: unknown[] = [];
  const find = (a: string, c: string) => vault.shareHandoffs!.find((h) => h.aliasAddress === a && h.curve === c)!;
  const reg: ShareHandoffRegistryPort = {
    async publishKey(bundle) {
      recorded.push(bundle);
      Object.assign(find(me, bundle.curve), { status: 'key-published', encryptionKey: bundle });
      return vault;
    },
    async recordReEncryption(p) {
      recorded.push(p);
      Object.assign(find(p.aliasAddress, p.curve), { status: 're-encrypted', shareId: p.shareId, dwalletId: p.dwalletId, sourceShareId: p.sourceShareId, sourceEncryptionKeyAddress: p.sourceEncryptionKeyAddress });
      return vault;
    },
    async recordAccepted(p) { recorded.push(p); Object.assign(find(me, p.curve), { status: 'accepted' }); return vault; },
  };
  return { reg, recorded };
}

const pending = (alias: string): ShareHandoffView => ({ aliasAddress: alias, curve: 'secp256k1', status: 'pending-key', encryptionKey: null, dwalletId: null, shareId: null, sourceEncryptionKeyAddress: null, sourceShareId: null });
const vaultWith = (...handoffs: ShareHandoffView[]): HandoffVault => ({ primaryAddress: OWNER, aliases: [{ address: OWNER }, { address: PASSKEY }], shareHandoffs: handoffs });

describe('planShareHandoffs', () => {
  test('receiver publishes / accepts, holder re-encrypts; revoked aliases are ignored', () => {
    const v: HandoffVault = {
      primaryAddress: OWNER,
      aliases: [{ address: OWNER }, { address: PASSKEY }],
      shareHandoffs: [
        pending(PASSKEY),
        { ...pending(PASSKEY), curve: 'ed25519', status: 're-encrypted' },
        { ...pending(REVOKED), status: 'key-published', encryptionKey: {} as EncryptionKeyBundle }, // stale record of a revoked login
      ],
    };
    expect(planShareHandoffs(v, PASSKEY)).toEqual({ publish: ['secp256k1'], reEncrypt: [], accept: [v.shareHandoffs![1]] });
    expect(planShareHandoffs(v, OWNER)).toEqual({ publish: [], reEncrypt: [], accept: [] });
    const published = { ...v, shareHandoffs: [{ ...pending(PASSKEY), status: 'key-published' as const, encryptionKey: {} as EncryptionKeyBundle }] };
    expect(planShareHandoffs(published, OWNER).reEncrypt.length).toBe(1);
    expect(planShareHandoffs(published, REVOKED)).toEqual({ publish: [], reEncrypt: [], accept: [] });
    expect(planShareHandoffs(null, OWNER)).toEqual({ publish: [], reEncrypt: [], accept: [] });
  });
});

describe('multi-login share handoff, end to end against a mocked Ika', () => {
  test('link → pending key → receiver publishes → owner registers + re-encrypts → receiver accepts, finds, decrypts', async () => {
    const owner = fakeKeys();
    const linked = fakeKeys();
    const ika = fakeIka(owner);
    const vault = vaultWith(pending(PASSKEY));

    // Owner tries before the new login ever signed in: nothing to do yet (pending key).
    expect(planShareHandoffs(vault, OWNER).reEncrypt).toEqual([]);
    await expect(reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: vault.shareHandoffs![0], ika: ika.port, registry: fakeRegistry(vault, OWNER).reg }))
      .rejects.toBeInstanceOf(ShareHandoffBlockedError);
    expect(ika.calls).toEqual([]);

    // New login signs in: derives its keys from its own seed and publishes the public half.
    const recv = fakeRegistry(vault, PASSKEY);
    await publishMyShareKey({ keys: linked, curve: 'secp256k1', registry: recv.reg });
    const published = recv.recorded[0] as EncryptionKeyBundle;
    expect(published.encryptionKeyAddress).toBe(linked.address);
    expect(Object.keys(published).sort()).toEqual(['curve', 'encryptionKey', 'encryptionKeyAddress', 'encryptionKeySignature', 'signerPublicKey']);

    // Owner (holds the share) completes the handoff; the receiver's key is not on Ika yet, so it registers it.
    const own = fakeRegistry(vault, OWNER);
    const [h] = planShareHandoffs(vault, OWNER).reEncrypt;
    const r = await reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: h, ika: ika.port, registry: own.reg });
    expect(r.registeredKey).toBe(true);
    expect(ika.calls.filter((c) => c === 'register' || c === 'reencrypt' || c === 'verify')).toEqual(['register', 'verify', 'reencrypt']);
    expect(ika.reEncryptArgs[0].destinationEncryptionKeyAddress).toBe(linked.address);
    expect(Array.from(ika.reEncryptArgs[0].sourceSecretShare)).toEqual(Array.from(SECRET));
    // Only public values reach the registry: no secret share bytes, no seed.
    const rec = own.recorded[0] as Record<string, unknown>;
    expect(rec).toMatchObject({ aliasAddress: PASSKEY, curve: 'secp256k1', dwalletId: DWALLET, shareId: r.shareId, sourceShareId: ika.shares[0].id, sourceEncryptionKeyAddress: owner.address, encryptionKeyAddress: linked.address });
    expect(JSON.stringify(own.recorded)).not.toContain('42,43,44');

    // Before accepting, "sign with linked login" sees the share but must accept it first.
    expect(pickShareForLogin(ika.shares, linked.address)).toEqual({ id: r.shareId, status: 'pending-network' }); // Ika still verifying the proof
    await ika.port.waitShareState(r.shareId, 'NetworkVerificationCompleted');
    expect(pickShareForLogin(ika.shares, linked.address)).toEqual({ id: r.shareId, status: 'needs-accept' });
    expect(pickUserShareId(ika.shares, linked.address)).toBeNull();

    // Receiver accepts on its own (its own keys, its own seed), verifying the pinned source.
    const [toAccept] = planShareHandoffs(vault, PASSKEY).accept;
    await acceptShareForMe({ me: PASSKEY, keys: linked, handoff: toAccept, ika: ika.port, registry: recv.reg });
    expect(vault.shareHandoffs![0].status).toBe('accepted');

    // Now it finds the share encrypted to ITS key and decrypts it, independently of the owner.
    const found = pickShareForLogin(ika.shares, linked.address)!;
    expect(found).toEqual({ id: r.shareId, status: 'ready' });
    const dw = await ika.port.getDWallet(DWALLET);
    const { secretShare } = await linked.decryptUserShare(dw, await ika.port.getShare(found.id), new Uint8Array());
    expect(Array.from(secretShare)).toEqual(Array.from(SECRET));
    expect(linked.decrypts).toEqual([r.shareId]);
    // The owner's own share is still its own (single-login path unchanged).
    expect(pickUserShareId(ika.shares, owner.address)).toBe(ika.shares[0].id);
  });

  test('a key already on Ika is reused, but only if it matches the published one', async () => {
    const owner = fakeKeys();
    const linked = fakeKeys();
    const ika = fakeIka(owner);
    const vault = vaultWith(pending(PASSKEY));
    await publishMyShareKey({ keys: linked, curve: 'secp256k1', registry: fakeRegistry(vault, PASSKEY).reg });
    ika.keys.set(linked.address, { encryption_key: [9, 9, 9], signer_public_key: Array.from(linked.getSigningPublicKeyBytes()), signer_address: linked.address });
    const h = vault.shareHandoffs![0];
    await expect(reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: h, ika: ika.port, registry: fakeRegistry(vault, OWNER).reg }))
      .rejects.toThrow(/does not match/);
    expect(ika.calls).not.toContain('reencrypt');

    ika.keys.set(linked.address, { encryption_key: Array.from(linked.encryptionKey), signer_public_key: Array.from(linked.getSigningPublicKeyBytes()), signer_address: linked.address });
    const r = await reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: h, ika: ika.port, registry: fakeRegistry(vault, OWNER).reg });
    expect(r.registeredKey).toBe(false);
    expect(ika.calls).not.toContain('register');
  });

  test('revoked login: no re-encryption, no Ika calls', async () => {
    const owner = fakeKeys();
    const linked = fakeKeys();
    const ika = fakeIka(owner);
    const vault = vaultWith(pending(PASSKEY));
    await publishMyShareKey({ keys: linked, curve: 'secp256k1', registry: fakeRegistry(vault, PASSKEY).reg });
    const h = { ...vault.shareHandoffs![0] };
    const revoked: HandoffVault = { ...vault, aliases: [{ address: OWNER }] }; // PASSKEY revoked
    await expect(reEncryptShareTo({ vault: revoked, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: h, ika: ika.port, registry: fakeRegistry(vault, OWNER).reg }))
      .rejects.toThrow(/revoked/);
    expect(ika.calls).toEqual([]);
    expect(planShareHandoffs(revoked, OWNER).reEncrypt).toEqual([]);
  });

  test('refuses to hand out a share that does not verify, and a login without a share', async () => {
    const owner = fakeKeys();
    const linked = fakeKeys();
    const vault = vaultWith(pending(PASSKEY));
    await publishMyShareKey({ keys: linked, curve: 'secp256k1', registry: fakeRegistry(vault, PASSKEY).reg });
    const bad = fakeIka(owner, { verifyOk: false });
    await expect(reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: vault.shareHandoffs![0], ika: bad.port, registry: fakeRegistry(vault, OWNER).reg }))
      .rejects.toThrow(/did not verify/);
    expect(bad.calls).not.toContain('reencrypt');

    const stranger = fakeKeys(); // a member whose seed opens no share on this dWallet
    const ok = fakeIka(owner);
    const v2: HandoffVault = { ...vault, aliases: [...vault.aliases, { address: REVOKED }] };
    await expect(reEncryptShareTo({ vault: v2, actorAddress: REVOKED, actorKeys: stranger, dwalletId: DWALLET, handoff: vault.shareHandoffs![0], ika: ok.port, registry: fakeRegistry(vault, REVOKED).reg }))
      .rejects.toThrow(/no accepted share/);
  });

  test('receiver rejects a share not encrypted to it or not from the pinned source', async () => {
    const owner = fakeKeys();
    const linked = fakeKeys();
    const ika = fakeIka(owner);
    const vault = vaultWith(pending(PASSKEY));
    await publishMyShareKey({ keys: linked, curve: 'secp256k1', registry: fakeRegistry(vault, PASSKEY).reg });
    await reEncryptShareTo({ vault, actorAddress: OWNER, actorKeys: owner, dwalletId: DWALLET, handoff: vault.shareHandoffs![0], ika: ika.port, registry: fakeRegistry(vault, OWNER).reg });
    const h = vault.shareHandoffs![0];

    const impostorSource = { ...h, sourceEncryptionKeyAddress: '0x' + '99'.repeat(32) };
    await expect(acceptShareForMe({ me: PASSKEY, keys: linked, handoff: impostorSource, ika: ika.port, registry: fakeRegistry(vault, PASSKEY).reg }))
      .rejects.toThrow(/pinned source/);
    const otherLogin = fakeKeys();
    await expect(acceptShareForMe({ me: PASSKEY, keys: otherLogin, handoff: h, ika: ika.port, registry: fakeRegistry(vault, PASSKEY).reg }))
      .rejects.toThrow(/different key|not encrypted to this login/);
    await expect(acceptShareForMe({ me: OWNER, keys: linked, handoff: h, ika: ika.port, registry: fakeRegistry(vault, PASSKEY).reg }))
      .rejects.toThrow(/different login/);
    expect(ika.calls).not.toContain('accept');
  });
});
