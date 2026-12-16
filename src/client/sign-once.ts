/**
 * Signs a payment once and finds out what really happened to it on Sui. A wallet can broadcast a payment and then
 * lose its connection, so an error from the wallet does not mean the money stayed. Offering Send again then pays twice.
 */
import { TransactionDataBuilder } from '@mysten/sui/transactions';

export type SuiOutcome = 'success' | 'failed' | 'unknown';

/** The wallet failed and Sui has no record yet. The payment may still land, so don't offer to send again. */
export class NotConfirmedError extends Error {
  constructor(readonly digest: string) {
    super(`Your wallet did not confirm this payment, but it may still go through. Check Sui transaction ${digest} before sending again.`);
    this.name = 'NotConfirmedError';
  }
}

async function lookupOnSui(digest: string): Promise<SuiOutcome> {
  const { grpcClient } = await import('../rpc.js');
  const r = await grpcClient.core.getTransaction({ digest });
  return r.$kind === 'Transaction' ? 'success' : 'failed';
}

export interface ConfirmOptions {
  lookup?: (digest: string) => Promise<SuiOutcome>;
  digestOf?: (bytes: Uint8Array) => string;
  tries?: number;
  intervalMs?: number;
}

export async function signAndConfirm<B extends Uint8Array>(bytes: B, signAndExecute: (bytes: B) => Promise<{ digest: string }>, o: ConfirmOptions = {}): Promise<{ digest: string }> {
  const ownDigest = (o.digestOf ?? ((b) => TransactionDataBuilder.getDigestFromBytes(b)))(bytes);
  const outcome = async (digest: string): Promise<SuiOutcome> => {
    for (let i = 0; i < (o.tries ?? 8); i++) {
      if (i) await new Promise((r) => setTimeout(r, o.intervalMs ?? 1_500));
      const got = await (o.lookup ?? lookupOnSui)(digest).catch(() => 'unknown' as const); // not indexed yet, or offline
      if (got !== 'unknown') return got;
    }
    return 'unknown';
  };
  let digest = '';
  let walletError: unknown = null;
  try {
    digest = (await signAndExecute(bytes)).digest || ''; // WaaP can return an empty digest on success
  } catch (err) {
    if (/reject|cancel|denied|declined/i.test(err instanceof Error ? err.message : String(err))) throw err;
    walletError = err;
  }
  const result = await outcome(digest || ownDigest);
  if (result === 'failed') throw new Error('The payment failed on Sui. Your money has not moved.');
  if (result === 'unknown' && walletError) throw new NotConfirmedError(ownDigest);
  return { digest: digest || ownDigest };
}
