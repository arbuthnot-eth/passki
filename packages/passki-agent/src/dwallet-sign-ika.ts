/**
 * Node/Bun Ika backend for agent dWallet signing (loaded lazily by dwallet-sign.ts).
 *
 * Mirrors the browser backend createUserDWalletSignBackend in src/client/ika.ts, with the agent as sender, gas
 * and IKA fee payer, and the agent's own Ika encryption seed (ikaEncryptionSeed()) decrypting its user share.
 * Two Sui transactions per signature, both signed by the agent's ML-DSA-65 key:
 *   1. request a presign (per-dWallet or global, as the SDK requires)
 *   2. approve the message (DWalletCap, or a Move policy holding it) + request the signature
 */
import {
  Curve, Hash, IkaClient, IkaTransaction, SignatureAlgorithm, UserShareEncryptionKeys, getNetworkConfig,
  parseSignatureFromSignOutput, reconfigurationPublicOutputToProtocolPublicParameters,
} from '@ika.xyz/sdk';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';
import { pickShareForLogin, presignMode, presignPairsFromCaps, signIdsByMessage, bytesToHexLower } from '../../../src/client/dwallet-sign.js';
import { IKA_TYPE } from '../../../src/client/ika-buy.js';
import {
  DWalletSignError, DEFAULT_POLICY_FUNCTION, DEFAULT_POLICY_MODULE, normalizeObjectId,
  type AgentDWalletBackendFactory, type DWalletPolicyApproval,
} from './dwallet-sign.js';
import type { DWalletSignBackend, PresignRef } from '../../../src/client/dwallet-sign.js';

const FULLNODE = 'https://fullnode.mainnet.sui.io:443';
const GRAPHQL = 'https://graphql.mainnet.sui.io/graphql';
const NETWORK_DKG_OUTPUT_TABLE = '0xaf474872701d540e9bd02bcac57e1708e8b735bbb8795905ac1a2a4f07e5bf1e';
const RECONFIG_OUTPUT_TABLE = '0x751cf7d555e3eac20d717422e75775b593a261e63f65687fb562a9387ae30ae8';
/** IKA fee budgets per request (IKA mist), same constants as src/client/ika-fee.ts. */
const IKA_NEED = { presign: 15_000_000_000n, sign: 500_000_000n } as const;
const MOVE_IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

let clientP: Promise<IkaClient> | null = null;
function ikaClient(): Promise<IkaClient> {
  return (clientP ??= (async () => {
    const c = new IkaClient({ config: getNetworkConfig('mainnet'), suiClient: new SuiGrpcClient({ network: 'mainnet', baseUrl: FULLNODE }) as never });
    await c.initialize().catch(() => { /* partial init is enough */ });
    return c;
  })());
}

async function protocolParams(client: IkaClient, curve: 'secp256k1' | 'ed25519'): Promise<Uint8Array> {
  const r = client as unknown as { readTableVecAsRawBytes(id: string): Promise<Uint8Array> };
  const [net, rec] = await Promise.all([r.readTableVecAsRawBytes(NETWORK_DKG_OUTPUT_TABLE), r.readTableVecAsRawBytes(RECONFIG_OUTPUT_TABLE)]);
  return reconfigurationPublicOutputToProtocolPublicParameters(curve === 'ed25519' ? Curve.ED25519 : Curve.SECP256K1, rec, net);
}

/** Shares filed under a dWallet (its ObjectTable), via GraphQL. The table id is validated before it is queried. */
async function listDWalletShares(dWallet: unknown): Promise<Array<{ id: string; encryption_key_address: string; state?: Record<string, unknown> }>> {
  const d = dWallet as { encrypted_user_secret_key_shares?: { id?: unknown } };
  const rawId = typeof d.encrypted_user_secret_key_shares?.id === 'object' && d.encrypted_user_secret_key_shares?.id
    ? (d.encrypted_user_secret_key_shares.id as { id?: unknown }).id : d.encrypted_user_secret_key_shares?.id;
  const tableId = normalizeObjectId(rawId, 'dWallet shares table id');
  const query = 'query($t:SuiAddress!){ address(address:$t){ dynamicFields { nodes { value { ... on MoveObject { address contents { json } } } } } } }';
  const res = await fetch(GRAPHQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { t: tableId } }) });
  const j = await res.json().catch(() => null) as { data?: { address?: { dynamicFields?: { nodes: Array<{ value?: { address: string; contents?: { json: Record<string, unknown> } } }> } } } } | null;
  const nodes = j?.data?.address?.dynamicFields?.nodes ?? [];
  return nodes.filter((n) => n.value?.contents?.json && typeof n.value.contents.json.encryption_key_address === 'string')
    .map((n) => ({ ...(n.value!.contents!.json as { encryption_key_address: string }), id: n.value!.address }));
}


export const nodeAgentDWalletBackend: AgentDWalletBackendFactory = async ({ agent, metadata, policy, onStatus }) => {
  const say = onStatus ?? (() => {});
  const client = await ikaClient();
  const ed = metadata.curve === 'ed25519';
  const CURVE = ed ? Curve.ED25519 : Curve.SECP256K1;
  const ALGO = (ed ? SignatureAlgorithm.EdDSA : SignatureAlgorithm.ECDSASecp256k1) as never;
  const HASH = (ed ? Hash.SHA512 : Hash.KECCAK256) as never;
  const sender = agent.address;

  const seed = agent.ikaEncryptionSeed();
  const keys = await UserShareEncryptionKeys.fromRootSeedKey(seed, CURVE as never);
  seed.fill(0);
  const dWallet = await client.getDWallet(metadata.dwalletId) as unknown as Record<string, unknown> & { state: Record<string, unknown> };
  const found = pickShareForLogin(await listDWalletShares(dWallet) as never, keys.getSuiAddress());
  if (!found || found.status !== 'ready') {
    throw new DWalletSignError(found
      ? 'The agent\'s key share for this dWallet is not accepted yet (' + found.status + ')'
      : 'No key share for this agent on dWallet ' + metadata.dwalletId + ' (was it created by this agent?)', 'missing_share');
  }
  const shareId = found.id;

  let secret: { secretShare: Uint8Array; verifiedPublicOutput: Uint8Array } | null = null;
  const decrypted = async () => {
    if (!secret) {
      const share = await client.getEncryptedUserSecretKeyShare(shareId);
      secret = await keys.decryptUserShare(dWallet as never, share as never, await protocolParams(client, metadata.curve)) as never;
    }
    return secret!;
  };

  /** IKA fee coin from the agent's own IKA coins (fail closed with a clear message when short). */
  const ikaFeeCoin = async (tx: Transaction, need: bigint) => {
    const held = (await listCoinsGraphql(sender, IKA_TYPE)).sort((a, b) => (BigInt(b.balance) > BigInt(a.balance) ? 1 : -1));
    const ids: string[] = [];
    let sum = 0n;
    for (const c of held) { if (sum >= need) break; sum += BigInt(c.balance); ids.push(c.objectId); }
    if (sum < need) throw new DWalletSignError('The agent needs at least ' + need + ' IKA mist for this signing step but holds ' + sum + '; fund ' + sender + ' with IKA', 'insufficient_ika');
    const [coin, ...rest] = ids.map((id) => tx.object(id));
    if (rest.length) tx.mergeCoins(coin!, rest);
    return coin!;
  };

  // Read the executed tx through GraphQL, like the browser path (src/client/ika.ts readSentTx): events and created
  // objects come back with the same JSON shape that signIdsByMessage / presignPairsFromCaps parse.
  const execute = async (tx: Transaction) => {
    tx.setSender(sender);
    const digest = await agent.executeTransaction(tx);
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(digest)) throw new DWalletSignError('Sui returned a malformed transaction digest', 'not_indexed');
    const query = 'query($d:String!){ transaction(digest:$d){ digest effects { status events { nodes { contents { type { repr } json } } } objectChanges { nodes { address idCreated outputState { asMoveObject { contents { type { repr } json } } } } } } } }';
    type Tx = { digest: string; effects: { status: string; events: { nodes: Array<{ contents: { type: { repr: string }; json: unknown } }> }; objectChanges: { nodes: Array<{ address: string; idCreated: boolean; outputState: { asMoveObject: { contents: { type: { repr: string }; json: unknown } } | null } | null }> } } };
    for (let i = 0; i < 40; i++) {
      const j = await fetch(GRAPHQL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { d: digest } }) })
        .then((r) => r.json() as Promise<{ data?: { transaction?: Tx | null } }>).catch(() => null);
      const t = j?.data?.transaction;
      if (t) {
        if (t.effects.status !== 'SUCCESS') throw new DWalletSignError('Sui transaction failed (' + digest + ')', 'tx_failed');
        return {
          digest,
          events: t.effects.events.nodes.map((n) => ({ type: n.contents.type.repr, json: n.contents.json })),
          created: t.effects.objectChanges.nodes.filter((n) => n.idCreated && n.outputState?.asMoveObject)
            .map((n) => ({ id: n.address, type: n.outputState!.asMoveObject!.contents.type.repr, json: n.outputState!.asMoveObject!.contents.json })),
        };
      }
      await new Promise((res) => setTimeout(res, 1_500));
    }
    throw new DWalletSignError('Transaction ' + digest + ' was not indexed in time', 'not_indexed');
  };

  const approve = async (tx: Transaction, ikaTx: IkaTransaction, message: Uint8Array): Promise<unknown> => {
    if (!policy) return ikaTx.approveMessage({ dWalletCap: dWallet.dwallet_cap_id as string, curve: CURVE as never, signatureAlgorithm: ALGO, hashScheme: HASH, message });
    return policyApproval(tx, client, policy, message);
  };

  const backend: DWalletSignBackend = {
    async requestPresigns(n) {
      say('Requesting an Ika presign…');
      const tx = new Transaction();
      const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
      const fee = await ikaFeeCoin(tx, IKA_NEED.presign * BigInt(n));
      const mode = presignMode(dWallet as never, ed ? 'ed25519' : 'secp256k1');
      const caps = Array.from({ length: n }, () => mode === 'dwallet'
        ? ikaTx.requestPresign({ dWallet: dWallet as never, signatureAlgorithm: ALGO, ikaCoin: fee as never, suiCoin: tx.gas })
        : ikaTx.requestGlobalPresign({ dwalletNetworkEncryptionKeyId: dWallet.dwallet_network_encryption_key_id as string, curve: CURVE as never, signatureAlgorithm: ALGO, ikaCoin: fee as never, suiCoin: tx.gas }));
      tx.transferObjects(caps as never, tx.pure.address(sender));
      const r = await execute(tx);
      const refs = presignPairsFromCaps(r.created as never);
      if (refs.length !== n) throw new DWalletSignError('Presign transaction ' + r.digest + ' created ' + refs.length + ' presign caps, expected ' + n, 'presign_failed');
      return refs;
    },
    async prepare() { await decrypted(); },
    async waitPresigns(refs: PresignRef[]) {
      return Promise.all(refs.map(async (r) => ({ ...r, presign: await client.getPresignInParticularState(r.presignId, 'Completed', { timeout: 120_000 }) })));
    },
    async requestSigns(items) {
      const { secretShare, verifiedPublicOutput } = await decrypted();
      try {
        say(policy ? 'Requesting the Ika signature (policy approval)…' : 'Requesting the Ika signature…');
        const tx = new Transaction();
        const ikaTx = new IkaTransaction({ ikaClient: client, transaction: tx as never, userShareEncryptionKeys: keys });
        const fee = await ikaFeeCoin(tx, IKA_NEED.sign * BigInt(items.length));
        for (const it of items) {
          const messageApproval = await approve(tx, ikaTx, it.message);
          const verifiedPresignCap = ikaTx.verifyPresignCap({ unverifiedPresignCap: it.presign.capId });
          await ikaTx.requestSign({ dWallet: dWallet as never, messageApproval: messageApproval as never, hashScheme: HASH, verifiedPresignCap, presign: it.presign.presign as never, secretShare, publicOutput: verifiedPublicOutput, message: it.message, signatureScheme: ALGO, ikaCoin: fee as never, suiCoin: tx.gas });
        }
        const r = await execute(tx);
        const byMsg = signIdsByMessage(r.events as never);
        return items.map((it) => {
          const id = byMsg.get(bytesToHexLower(it.message));
          if (!id) throw new DWalletSignError('Ika did not record a sign request for the message (tx ' + r.digest + ')', 'sign_failed');
          return id;
        });
      } finally {
        secretShare.fill(0);
      }
    },
    async waitSignatures(ids) {
      return Promise.all(ids.map(async (id) => {
        const s = await client.getSignInParticularState(id, CURVE as never, ALGO, 'Completed', { timeout: 120_000 });
        return parseSignatureFromSignOutput(CURVE as never, ALGO, Uint8Array.from((s.state as unknown as { Completed: { signature: number[] } }).Completed.signature));
      }));
    },
  };
  return backend;
};

/** MessageApproval from a Move policy that holds the DWalletCap. */
async function policyApproval(tx: Transaction, client: IkaClient, policy: DWalletPolicyApproval, message: Uint8Array): Promise<unknown> {
  const policyId = normalizeObjectId(policy.policyId, 'policyId');
  const coordinatorId = client.ikaConfig.objects.ikaDWalletCoordinator;
  const coordinator = tx.sharedObjectRef({ objectId: coordinatorId.objectID, initialSharedVersion: coordinatorId.initialSharedVersion, mutable: true });
  if (policy.buildApproval) return policy.buildApproval({ tx, coordinator, message, policyId });
  const packageId = normalizeObjectId(policy.packageId ?? process.env.PASSKI_X402_DWALLET_POLICY_PACKAGE, 'policy package id');
  const mod = policy.module ?? DEFAULT_POLICY_MODULE;
  const fn = policy.function ?? DEFAULT_POLICY_FUNCTION;
  if (!MOVE_IDENT.test(mod) || !MOVE_IDENT.test(fn)) throw new DWalletSignError('policy module/function must be Move identifiers', 'bad_policy');
  if (policy.cardId === undefined || policy.origin === undefined || policy.amountMicroUsd === undefined) {
    throw new DWalletSignError('policy approval needs cardId, origin and amountMicroUsd (the $ spend in micro-dollars) for ' + mod + '::' + fn, 'bad_policy');
  }
  const cardId = BigInt(policy.cardId);
  const amount = BigInt(policy.amountMicroUsd);
  if (cardId < 0n || amount <= 0n) throw new DWalletSignError('policy cardId must be >= 0 and amountMicroUsd > 0', 'bad_policy');
  const origin = typeof policy.origin === 'string' ? new TextEncoder().encode(policy.origin) : policy.origin;
  const args: unknown[] = [
    tx.object(policyId), coordinator, tx.pure.u64(cardId), tx.pure.vector('u8', Array.from(origin)), tx.pure.u64(amount),
    tx.pure.vector('u8', Array.from(message)),
  ];
  if (policy.clock !== false) args.push(tx.object('0x6'));
  return tx.moveCall({ target: packageId + '::' + mod + '::' + fn, arguments: args as never });
}


/** The owner's coins of one type via GraphQL (validated owner id passed as a variable). */
async function listCoinsGraphql(owner: string, coinType: string): Promise<Array<{ objectId: string; balance: string }>> {
  const safeOwner = normalizeObjectId(owner, 'agent address');
  const query = 'query($o:SuiAddress!,$t:String!,$c:String){ address(address:$o){ objects(first:50, after:$c, filter:{ type:$t }){ pageInfo { hasNextPage endCursor } nodes { address contents { json } } } } }';
  const out: Array<{ objectId: string; balance: string }> = [];
  let cursor: string | null = null;
  type Page = { data?: { address?: { objects?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ address: string; contents?: { json?: { balance?: string | number } } }> } } } };
  for (let page = 0; page < 20; page++) {
    const j: Page | null = await fetch(GRAPHQL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables: { o: safeOwner, t: '0x2::coin::Coin<' + coinType + '>', c: cursor } }) })
      .then((r) => r.json() as Promise<Page>).catch(() => null);
    const objs: NonNullable<NonNullable<NonNullable<Page["data"]>["address"]>["objects"]> | undefined = j?.data?.address?.objects;
    if (!objs) throw new DWalletSignError("Could not read the agent's IKA coins", 'insufficient_ika');
    for (const n of objs.nodes) { const bal = n.contents?.json?.balance; if (bal != null && BigInt(bal) > 0n) out.push({ objectId: n.address, balance: String(bal) }); }
    if (!objs.pageInfo.hasNextPage) break;
    cursor = objs.pageInfo.endCursor;
  }
  return out;
}
