/**
 * Postage payment and refund receipts. The Worker holds no signing key, so the
 * envelope is bound by the payer's (or owner's) existing signature plus a
 * SHA-256 of the canonical receipt — the same hash-then-sign pattern as Walrus
 * agent receipts, without putting a private key on the Worker.
 */

export interface PostageReceipt {
  version: 1;
  protocol: 'passki-postage';
  kind: 'payment' | 'refund';
  bondId: string;
  handle: string;
  sender: string;
  amountUsdc: string;
  asset: 'USDC';
  payer: string;
  paymentId: string;
  network: string;
}

export interface SignedPostageReceipt {
  receipt: PostageReceipt;
  receiptHash: string;
  signature: string;
  signer: string;
}

const USDC = 'USDC' as const;

export function canonicalReceiptJson(receipt: PostageReceipt): string {
  return JSON.stringify({
    amountUsdc: receipt.amountUsdc,
    asset: receipt.asset,
    bondId: receipt.bondId,
    handle: receipt.handle,
    kind: receipt.kind,
    network: receipt.network,
    payer: receipt.payer,
    paymentId: receipt.paymentId,
    protocol: receipt.protocol,
    sender: receipt.sender,
    version: receipt.version,
  });
}

export async function postageReceiptHash(receipt: PostageReceipt): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalReceiptJson(receipt)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function buildPostageReceiptEnvelope(
  input: Omit<PostageReceipt, 'version' | 'protocol' | 'asset'>,
  signature: string,
  signer: string,
): Promise<SignedPostageReceipt> {
  const receipt: PostageReceipt = {
    version: 1,
    protocol: 'passki-postage',
    asset: USDC,
    ...input,
  };
  return {
    receipt,
    receiptHash: await postageReceiptHash(receipt),
    signature,
    signer,
  };
}
