/**
 * The IKA network steps of PasskiAgent.setupDWallet, run in Node/Bun with the IKA SDK (WASM) over gRPC + GraphQL.
 * Loaded lazily: the SDK and the ~45 MB protocol parameters are only touched when an agent creates a dWallet.
 */
import {
  Curve, IkaClient, IkaTransaction, UserShareEncryptionKeys, createRandomSessionIdentifier, getNetworkConfig,
  prepareDKG, publicKeyFromDWalletOutput, reconfigurationPublicOutputToProtocolPublicParameters,
} from '@ika.xyz/sdk';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { deriveAddress } from '../../../src/client/chains.js';
import type { IkaCurveName } from '../../../src/ika-curve.js';
import type { DkgPayload } from '../../../src/ika-dkg-tx.js';
import type { DWalletIkaOps } from './index.js';

const FULLNODE = 'https://fullnode.mainnet.sui.io:443';
const GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';
/** Mainnet network-encryption-key tables (same constants as the browser path in src/client/ika.ts). */
const NETWORK_DKG_OUTPUT_TABLE = '0xaf474872701d540e9bd02bcac57e1708e8b735bbb8795905ac1a2a4f07e5bf1e';
const RECONFIG_OUTPUT_TABLE = '0x751cf7d555e3eac20d717422e75775b593a261e63f65687fb562a9387ae30ae8';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const sdkCurve = (c: IkaCurveName) => (c === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1);

let clientP: Promise<IkaClient> | null = null;
function ikaClient(): Promise<IkaClient> {
  return (clientP ??= (async () => {
    const c = new IkaClient({ config: getNetworkConfig('mainnet'), suiClient: new SuiGrpcClient({ network: 'mainnet', baseUrl: FULLNODE }) as never });
    await c.initialize().catch(() => { /* partial init is enough for the calls below */ });
    return c;
  })());
}

/** The SDK's getProtocolPublicParameters hangs on paginated reads; read the two TableVecs directly (as the browser does). */
async function protocolParams(client: IkaClient, curve: IkaCurveName): Promise<Uint8Array> {
  const r = client as unknown as { readTableVecAsRawBytes(id: string): Promise<Uint8Array> };
  const [net, rec] = await Promise.all([r.readTableVecAsRawBytes(NETWORK_DKG_OUTPUT_TABLE), r.readTableVecAsRawBytes(RECONFIG_OUTPUT_TABLE)]);
  return reconfigurationPublicOutputToProtocolPublicParameters(sdkCurve(curve), rec, net);
}

function findField(obj: unknown, field: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  if (field in rec) return rec[field];
  for (const v of Object.values(rec)) { const hit = findField(v, field); if (hit !== undefined) return hit; }
  return undefined;
}

/** dwallet id, encrypted share id and user public output from the DKG transaction's DWalletDKGRequestEvent. */
export function dkgIdsFromEvents(events: Array<{ type: string; json: unknown }>): { dwalletId: string; encryptedShareId: string; userPublicOutput: Uint8Array | null } | null {
  const ev = events.find((e) => e.type.includes('DWalletDKGRequestEvent'));
  if (!ev) return null;
  const dwalletId = findField(ev.json, 'dwallet_id');
  const encryptedShareId = findField(ev.json, 'encrypted_user_secret_key_share_id');
  if (typeof dwalletId !== 'string' || typeof encryptedShareId !== 'string') throw new Error('The DKG event has no encrypted user share');
  const upo = findField(ev.json, 'user_public_output');
  const userPublicOutput = Array.isArray(upo) ? Uint8Array.from(upo as number[]) : typeof upo === 'string' ? Uint8Array.from(Buffer.from(upo, 'base64')) : null;
  return { dwalletId, encryptedShareId, userPublicOutput };
}

async function dkgEvents(digest: string, f: typeof fetch = fetch) {
  const query = `{ transaction(digest: "${digest}") { effects { events { nodes { contents { type { repr } json } } } } } }`;
  for (let i = 0; i < 20; i++) {
    const j = await (await f(GRAPHQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })).json().catch(() => null) as
      { data?: { transaction?: { effects?: { events?: { nodes: Array<{ contents: { type: { repr: string }; json: unknown } }> } } } } } | null;
    const nodes = j?.data?.transaction?.effects?.events?.nodes;
    if (nodes) {
      const ids = dkgIdsFromEvents(nodes.map((n) => ({ type: n.contents.type.repr, json: n.contents.json })));
      if (ids) return ids;
      throw new Error(`Transaction ${digest} is not a dWallet DKG`);
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`DKG transaction ${digest} not found`);
}

const isActive = (d: unknown) => { const s = (d as { state?: { $kind?: string; Active?: unknown } })?.state; return s?.$kind === 'Active' || !!s?.Active; };

export function nodeIkaOps(): DWalletIkaOps {
  return {
    async prepare({ curve, seed, sender }) {
      const client = await ikaClient();
      const keys = await UserShareEncryptionKeys.fromRootSeedKey(seed, sdkCurve(curve));
      const sessionIdentifier = createRandomSessionIdentifier();
      const dkg = await prepareDKG(await protocolParams(client, curve), sdkCurve(curve), keys.encryptionKey, sessionIdentifier, sender);
      let registered = false;
      try { await client.getActiveEncryptionKey(keys.getSuiAddress()); registered = true; } catch { /* not registered yet */ }
      const payload: DkgPayload = {
        userDKGMessage: b64(dkg.userDKGMessage),
        encryptedUserShareAndProof: b64(dkg.encryptedUserShareAndProof),
        userPublicOutput: b64(dkg.userPublicOutput),
        signerPublicKey: b64(keys.getSigningPublicKeyBytes()),
        encryptionKeyAddress: keys.getSuiAddress(),
        sessionIdentifier: b64(sessionIdentifier),
        ...(registered ? {} : { encryptionKey: b64(keys.encryptionKey), encryptionKeySignature: b64(await keys.getEncryptionKeySignature()) }),
      };
      return { dkg: payload };
    },

    async accept({ digest, curve, seed, sender, execute }) {
      const client = await ikaClient();
      const ids = await dkgEvents(digest);
      if (isActive(await client.getDWallet(ids.dwalletId))) return { dwalletId: ids.dwalletId };
      const wait = { timeout: 300_000, interval: 3_000, maxInterval: 10_000 };
      const dWallet = await client.getDWalletInParticularState(ids.dwalletId, 'AwaitingKeyHolderSignature', wait);
      await client.getEncryptedUserSecretKeyShareInParticularState(ids.encryptedShareId, 'NetworkVerificationCompleted', wait);
      const userPublicOutput = ids.userPublicOutput
        ?? (() => { throw new Error('The DKG event carries no user public output'); })();
      const keys = await UserShareEncryptionKeys.fromRootSeedKey(seed, sdkCurve(curve));
      const tx = new Transaction();
      tx.setSender(sender);
      const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
      await ikaTx.acceptEncryptedUserShare({ dWallet: dWallet as never, userPublicOutput, encryptedUserSecretKeyShareId: ids.encryptedShareId });
      await execute(tx);
      await client.getDWalletInParticularState(ids.dwalletId, 'Active', wait);
      return { dwalletId: ids.dwalletId };
    },

    async addresses({ dwalletId, curve }) {
      const client = await ikaClient();
      const d = await client.getDWallet(dwalletId) as unknown as { state?: Record<string, unknown> };
      const out = findField(d?.state, 'public_output');
      const bytes = Array.isArray(out) ? Uint8Array.from(out as number[]) : out instanceof Uint8Array ? out : null;
      if (!bytes) return {};
      const key = await publicKeyFromDWalletOutput(sdkCurve(curve), bytes);
      if (curve === 'ed25519') return { solana: deriveAddress('solana', key.slice(key.length - 32)) };
      const k = key.slice(key.length - 33);
      return { bitcoin: deriveAddress('bitcoin', k), ethereum: deriveAddress('ethereum', k) };
    },
  };
}
