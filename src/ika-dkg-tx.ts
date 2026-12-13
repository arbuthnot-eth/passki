/**
 * One self-paid IKA dWallet transaction, built without the IKA SDK (isomorphic: browser, agent, bun):
 * the owner is sender and gas payer, the DWalletCap goes to the owner, and when the owner lacks IKA (or SUI for the
 * DKG's 0.1 SUI fee) it is bought with the owner's own USDC on DeepBook inside the same transaction.
 * The DKG payload comes from prepareDKG run by the owner; it never contains the secret share. No sponsor, no server key.
 */
import { Transaction, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { bcs } from '@mysten/sui/bcs';
import { IKA_CURVE_NUMBER, type IkaCurveName } from './ika-curve.js';
import { pickIkaCoins, planIkaBuy, planSuiBuy, mergeUsdcCoins, addUsdcToIkaSwap, addUsdcToSuiSwap, IKA_FOR_DKG_MIST, DKG_SUI_FEE_MIST } from './client/ika-buy.js';

export const IKA_COORDINATOR = {
  package: '0x23b5bd96051923f800c3a2150aacdcdd8d39e1df2dce4dac69a00d2d8c7f7e77',
  objectId: '0x5ea59bce034008a006425df777da925633ef384ce25761657ea89e2a08ec75f3',
  initialSharedVersion: 595876492,
  /** Mainnet network encryption key (same id the browser client uses). */
  networkEncryptionKeyId: '0x0a9c0b88a5c729378bce1a98a8c285f1dde26f89e53d07164dba8a059dc15587',
} as const;

/** Locally prepared DKG material (base64). Never the secret share. */
export interface DkgPayload {
  userDKGMessage: string;
  encryptedUserShareAndProof: string;
  userPublicOutput: string;
  signerPublicKey: string;
  encryptionKeyAddress: string;
  sessionIdentifier: string;
  /** Present when the owner's encryption key still needs registering. */
  encryptionKey?: string;
  encryptionKeySignature?: string;
}

export interface HeldCoins {
  ikaCoins: Array<{ coinObjectId: string; balance: string }>;
  usdcCoins: Array<{ coinObjectId: string; balance: string }>;
  suiMist: bigint;
}

const bytes = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
const vec = (s: string) => bcs.vector(bcs.u8()).serialize(bytes(s));

/** Adds register-key (if needed) + session + request_dwallet_dkg; the cap goes to `owner`. */
export function addDkgRequest(tx: Transaction, p: { owner: string; curve: IkaCurveName; dkg: DkgPayload; ikaCoin: TransactionObjectArgument; suiFee: TransactionObjectArgument }) {
  const coord = tx.sharedObjectRef({ objectId: IKA_COORDINATOR.objectId, initialSharedVersion: IKA_COORDINATOR.initialSharedVersion, mutable: true });
  const pkg = IKA_COORDINATOR.package;
  const curveNum = IKA_CURVE_NUMBER[p.curve];
  const { dkg } = p;
  if (dkg.encryptionKey && dkg.encryptionKeySignature) {
    tx.moveCall({ target: `${pkg}::coordinator::register_encryption_key`, arguments: [coord, tx.pure.u32(curveNum), tx.pure(vec(dkg.encryptionKey)), tx.pure(vec(dkg.encryptionKeySignature)), tx.pure(vec(dkg.signerPublicKey))] });
  }
  const [session] = tx.moveCall({ target: `${pkg}::coordinator::register_session_identifier`, arguments: [coord, tx.pure(vec(dkg.sessionIdentifier))] });
  const [none] = tx.moveCall({ target: '0x1::option::none', typeArguments: [`${pkg}::coordinator_inner::SignDuringDKGRequest`] });
  const [cap] = tx.moveCall({
    target: `${pkg}::coordinator::request_dwallet_dkg`,
    arguments: [coord, tx.pure.id(IKA_COORDINATOR.networkEncryptionKeyId), tx.pure.u32(curveNum), tx.pure(vec(dkg.userDKGMessage)), tx.pure(vec(dkg.encryptedUserShareAndProof)),
      tx.pure.address(dkg.encryptionKeyAddress), tx.pure(vec(dkg.userPublicOutput)), tx.pure(vec(dkg.signerPublicKey)), none, session, p.ikaCoin, p.suiFee],
  });
  tx.transferObjects([cap], tx.pure.address(p.owner));
}

/** The whole self-paid dWallet transaction (unbuilt). Throws with a plain message when the owner can't afford it. */
export function buildSelfPaidDkgTransaction(p: { owner: string; curve: IkaCurveName; dkg: DkgPayload; held: HeldCoins; ikaAsks: Array<[string, string]>; suiAsks: Array<[string, string]> }): Transaction {
  if ('userSecretKeyShare' in (p.dkg as object)) throw new Error('Never send the user secret share');
  const usdcHeld = p.held.usdcCoins.reduce((t, c) => t + BigInt(c.balance), 0n);
  const own = pickIkaCoins(p.held.ikaCoins);
  const ikaBuy = own.heldMist >= IKA_FOR_DKG_MIST ? null : planIkaBuy({ ikaHeldMist: own.heldMist, usdcHeldMicro: usdcHeld, asks: p.ikaAsks });
  const suiBuy = planSuiBuy({ suiHeldMist: p.held.suiMist, usdcSpareMicro: usdcHeld - (ikaBuy?.usdcInMicro ?? 0n), asks: p.suiAsks });

  const tx = new Transaction();
  tx.setSender(p.owner);
  const usdc = ikaBuy || suiBuy ? mergeUsdcCoins(tx, p.held.usdcCoins.map((c) => c.coinObjectId)) : null;
  let ikaCoin: TransactionObjectArgument;
  if (ikaBuy) ikaCoin = addUsdcToIkaSwap(tx, { usdcCoin: usdc!, usdcInMicro: ikaBuy.usdcInMicro, minIkaOutMist: ikaBuy.minIkaOutMist, owner: p.owner });
  else {
    const [first, ...rest] = own.coinIds.map((cid) => tx.object(cid));
    if (rest.length) tx.mergeCoins(first, rest);
    ikaCoin = first;
  }
  const suiFee = suiBuy
    ? addUsdcToSuiSwap(tx, { usdcCoin: usdc!, usdcInMicro: suiBuy.usdcInMicro, minSuiOutMist: suiBuy.minSuiOutMist, owner: p.owner })
    : tx.splitCoins(tx.gas, [tx.pure.u64(DKG_SUI_FEE_MIST)])[0];
  addDkgRequest(tx, { owner: p.owner, curve: p.curve, dkg: p.dkg, ikaCoin, suiFee });
  tx.transferObjects(ikaBuy ? [suiFee, ikaCoin] : [suiFee], tx.pure.address(p.owner));
  return tx;
}
