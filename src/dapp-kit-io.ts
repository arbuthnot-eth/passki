/** dapp-kit takes a Transaction or base64 text. Raw bytes make it fail. */
export function forDappKit(transaction: unknown): unknown {
  return transaction instanceof Uint8Array ? btoa(Array.from(transaction, (b) => String.fromCharCode(b)).join('')) : transaction;
}

/** dapp-kit returns { $kind, Transaction } or a failure; callers want a flat result or an error. */
export function normalizeTxResult(r: unknown): { digest: string; effects?: unknown } {
  const obj = r as Record<string, unknown>;
  if (obj.$kind === 'FailedTransaction') {
    const error = (obj.FailedTransaction as { status?: { error?: { message?: string } } } | undefined)?.status?.error?.message;
    throw new Error(`The transaction failed on Sui${error ? `: ${error}` : ''}`);
  }
  // Nested gRPC-style response
  if (obj.$kind === 'Transaction' && obj.Transaction) {
    const tx = obj.Transaction as Record<string, unknown>;
    return { digest: tx.digest as string, effects: tx.effects };
  }
  // Flat Wallet Standard response
  return { digest: obj.digest as string, effects: obj.effects };
}
