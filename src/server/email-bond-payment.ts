/** Did the sender of a held email really pay its bond? Reads the transaction from Sui; never trusts the request. */
import { CAIP2_SUI_MAINNET } from './mint/x402-v2-stealth.js';
import { verifyPersonalMessageSignaturePQ } from '../sui-pq.js';
import { checkLicensePayment, fetchSuiTxFacts, type SuiTxFacts } from './creator-license.js';
import { checkSuiPayPayment, decodeSuiPayProof, fetchSuiPayTxFacts, type SuiPayTxFacts } from './suipay-verify.js';

/** A bond can be paid up to a day after the email arrives (the challenge's maxTimeoutSeconds). */
const BOND_MAX_TX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The paying wallet signs this. Digests and senders are public on Sui, so without it anyone could
 * release their own email with a stranger's payment, or use up the real sender's.
 */
export const bondMessage = (bondId: string) => `Release Passki email bond ${bondId}`;

async function signedByPayer(message: string, signature: string, payer: string): Promise<boolean> {
  try {
    const { SuiGraphQLClient } = await import('@mysten/sui/graphql'); // only zkLogin wallets need the network
    const client = new SuiGraphQLClient({ url: 'https://graphql.mainnet.sui.io/graphql', network: 'mainnet' });
    await verifyPersonalMessageSignaturePQ(new TextEncoder().encode(message), signature, { address: payer, client: client as never });
    return true;
  } catch { return false; }
}

export async function checkBondPayment(
  option: { network: string; asset: string; amount: string; payTo: string },
  proof: { payer?: string; paymentId?: string; txDigest?: string; signature?: string; authorization?: string },
  deps: {
    bondId: string;
    /** When the email arrived. An older payment was for something else. */
    heldSince: number;
    /** Records a digest once for every inbox. False when it already released another email. */
    useOnce: (key: string) => Promise<boolean>;
    fetchFacts?: (digest: string) => Promise<SuiTxFacts | null>;
    fetchSuiPayFacts?: (digest: string) => Promise<SuiPayTxFacts | null>;
    now?: number;
  },
): Promise<{ ok: boolean; reason?: string }> {
  // A Base authorization is only a signed promise: nothing here submits it, so it moves no money.
  if (option.network !== CAIP2_SUI_MAINNET) return { ok: false, reason: 'Pay this bond with USDC on Sui' };

  // SuiPay MPP path: Authorization: Payment <base64url JSON>.
  const suiPayParsed = decodeSuiPayProof(proof.authorization);
  if (suiPayParsed !== null) {
    if ('error' in suiPayParsed) return { ok: false, reason: suiPayParsed.error };
    const tx = await (deps.fetchSuiPayFacts ?? fetchSuiPayTxFacts)(suiPayParsed.digest);
    if (!tx) return { ok: false, reason: 'Transaction not found yet; retry in a few seconds' };
    const check = await checkSuiPayPayment(tx, suiPayParsed, {
      payTo: option.payTo,
      asset: option.asset,
      amount: BigInt(option.amount),
      network: 'sui:mainnet',
      now: deps.now,
      maxAgeMs: BOND_MAX_TX_AGE_MS,
    });
    if (!check.ok) return { ok: false, reason: check.error };
    if (tx.timestampMs! < deps.heldSince) return { ok: false, reason: 'This payment was made before the email arrived' };
    const boundByChallenge = check.challengeBound && suiPayParsed.challengeId === deps.bondId;
    if (!boundByChallenge && !(await signedByPayer(bondMessage(deps.bondId), proof.signature ?? '', suiPayParsed.payer))) {
      return { ok: false, reason: `The paying wallet must bind the SuiPay challenge to ${deps.bondId} or sign: ${bondMessage(deps.bondId)}` };
    }
    if (!(await deps.useOnce(`sui-bond:${suiPayParsed.digest}`))) return { ok: false, reason: 'This payment already released an email' };
    return { ok: true };
  }

  const digest = (proof.txDigest || proof.paymentId || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(digest)) return { ok: false, reason: 'A Sui transaction digest is required' };
  // The payer is who a refund goes to, so it has to be the wallet that paid.
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(proof.payer ?? '')) return { ok: false, reason: 'The paying Sui address is required' };
  if (!(await signedByPayer(bondMessage(deps.bondId), proof.signature ?? '', proof.payer!))) return { ok: false, reason: `The paying wallet must sign: ${bondMessage(deps.bondId)}` };
  const tx = await (deps.fetchFacts ?? fetchSuiTxFacts)(digest);
  if (!tx) return { ok: false, reason: 'Transaction not found yet; retry in a few seconds' };
  const check = checkLicensePayment(tx, {
    payTo: option.payTo, asset: option.asset, amount: BigInt(option.amount), sender: proof.payer, now: deps.now, maxAgeMs: BOND_MAX_TX_AGE_MS,
  });
  if (!check.ok) return { ok: false, reason: check.error };
  if (tx.timestampMs! < deps.heldSince) return { ok: false, reason: 'This payment was made before the email arrived' };
  if (!(await deps.useOnce(`sui-bond:${digest}`))) return { ok: false, reason: 'This payment already released an email' };
  return { ok: true };
}
