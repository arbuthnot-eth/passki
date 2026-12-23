/**
 * Signs a payment once and finds out what really happened to it on Sui. A wallet can broadcast a payment and then
 * lose its connection, so an error from the wallet does not mean the money stayed. Offering Send again then pays twice.
 */
import { TransactionDataBuilder } from '@mysten/sui/transactions';

export type SuiOutcome = 'success' | 'failed' | 'unknown';

/** The wallet failed and Sui has no record yet. The payment may still land, so don't offer to send again. */
export class NotConfirmedError extends Error {
  constructor(readonly digest: string) {
    super(`Your wallet did not confirm this payment, but it may still go through. Check your balance and wallet activity before sending again. Sui transaction ${digest}`);
    this.name = 'NotConfirmedError';
  }
}

/** Did the person say no in the wallet? */
export function isCancelled(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return (err as { code?: number } | null)?.code === 4001 || (/reject|cancel|denied|declined/i.test(m) && !/promise/i.test(m));
}

export async function lookupOnSui(digest: string): Promise<SuiOutcome> {
  const { grpcClient } = await import('../rpc.js');
  const r = await grpcClient.core.getTransaction({ digest }).catch((err: unknown) => {
    if (/not(\s|%20|_)?found/i.test(String(err))) return null; // Sui answered: no such transaction (yet)
    throw err;
  });
  if (!r) return 'unknown';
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
  let reachedSui = false;
  const outcome = async (digest: string, tries = o.tries ?? 8): Promise<SuiOutcome> => {
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise((r) => setTimeout(r, o.intervalMs ?? 1_500));
      const got = await (o.lookup ?? lookupOnSui)(digest).then(
        (r) => { reachedSui = true; return r; },
        () => 'unknown' as const, // offline
      );
      if (got !== 'unknown') return got;
    }
    return 'unknown';
  };
  let digest = '';
  let walletError: unknown = null;
  let known: SuiOutcome | null = null;
  try {
    digest = (await signAndExecute(bytes)).digest || ''; // WaaP can return an empty digest on success
  } catch (err) {
    // "All promises were rejected" is a lost connection, not a person saying no.
    const saidNo = isCancelled(err);
    // Even then, a quick look: some wallets report a cancel after they have sent it.
    if (saidNo && (known = await outcome(ownDigest, 2)) === 'unknown' && (reachedSui || (err as { code?: number }).code === 4001)) throw err;
    walletError = err;
  }
  const result = known ?? await outcome(digest || ownDigest);
  if (result === 'failed') throw new Error('The payment failed on Sui. Your money has not moved.');
  if (result === 'unknown' && walletError) throw new NotConfirmedError(ownDigest);
  return { digest: digest || ownDigest };
}
