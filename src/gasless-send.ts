/**
 * Fee-free stable sends — Sui protocol gasless stablecoin transfers (mainnet, May 2026).
 *
 * A PTB that only moves an allowlisted stable via `0x2::balance::send_funds` (plus the
 * coin/balance helpers the SDK inserts) is priced at gasPrice 0 / gasBudget 0 with no gas
 * payment, so a wallet holding only USDC can send without any SUI, sponsor or server key.
 * Docs: https://docs.sui.io/develop/transaction-payment/gasless-stablecoin-transfers
 *
 * Rules that keep a tx eligible:
 *   - nothing else in the PTB (never run it through buildWithTx — the roster append would
 *     add a non-allowlisted Move call);
 *   - amount ≥ 0.01 (10_000 base units, 6 decimals);
 *   - build with gRPC (GraphQL can't decode the ValidDuring expiration these txs use).
 */
import { Transaction } from '@mysten/sui/transactions';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';

export const GASLESS_USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';

/** Stables passki sends fee-free. The network allowlist is wider; add types as they're verified. */
const GASLESS_STABLE_TYPES = new Set([normalizeStructTag(GASLESS_USDC_TYPE)]);

/** Network minimum for a gasless transfer: 0.01 of a 6-decimal stable. */
export const MIN_GASLESS_AMOUNT = 10_000n;

function normalizedType(coinType: string): string | null {
  try { return normalizeStructTag(coinType); } catch { return null; }
}

export function isGaslessStableSend(coinType: string, amount: bigint): boolean {
  const t = normalizedType(coinType);
  return !!t && GASLESS_STABLE_TYPES.has(t) && amount >= MIN_GASLESS_AMOUNT;
}

/** Unbuilt fee-free send. Draws from coin objects and address balance alike. */
export function buildGaslessStableSendTransaction(
  senderAddress: string,
  recipientAddress: string,
  coinType: string,
  amount: bigint,
): Transaction {
  const sender = normalizeSuiAddress(senderAddress);
  const recipient = normalizeSuiAddress(recipientAddress);
  if (sender === recipient) throw new Error('Recipient matches sender');
  const t = normalizedType(coinType);
  if (!t || !GASLESS_STABLE_TYPES.has(t)) throw new Error('This coin cannot be sent fee-free');
  if (amount < MIN_GASLESS_AMOUNT) throw new Error('Minimum fee-free send is 0.01');
  const type = coinType;
  const tx = new Transaction();
  tx.setSender(sender);
  tx.moveCall({
    target: '0x2::balance::send_funds',
    typeArguments: [type],
    arguments: [tx.balance({ type, balance: amount }), tx.pure.address(recipient)],
  });
  return tx;
}

/**
 * Build to bytes that every wallet can read. Sui nodes now answer with the newer `Validity`
 * expiration (variant 3), and wallets on an older SDK reject it: "Unknown value 3 for enum
 * TransactionExpiration". `ValidDuring` (variant 2) carries the same epochs, chain and nonce, only
 * without the node's list of suggested proposers. Call before signing; it changes the digest.
 */
export async function buildForAnyWallet(tx: Transaction, client: unknown): Promise<Uint8Array> {
  const bytes = await tx.build({ client: client as never });
  const validity = tx.getData().expiration?.Validity;
  if (!validity) return bytes;
  const { minEpoch, maxEpoch, minTimestamp, maxTimestamp, chain, nonce } = validity;
  tx.setExpiration({ ValidDuring: { minEpoch, maxEpoch, minTimestamp, maxTimestamp, chain, nonce } });
  return tx.build({ client: client as never });
}

/**
 * Build the fee-free send to bytes with gRPC. Returns bytes with `.tx` attached, the
 * shape every passki signer accepts (WaaP signs the unbuilt tx, others the bytes).
 */
export async function buildGaslessStableSendTx(
  senderAddress: string,
  recipientAddress: string,
  coinType: string,
  amount: bigint,
  client: unknown,
): Promise<Uint8Array & { tx?: Transaction }> {
  const tx = buildGaslessStableSendTransaction(senderAddress, recipientAddress, coinType, amount);
  const bytes = (await buildForAnyWallet(tx, client)) as Uint8Array & { tx?: Transaction };
  const data = tx.getData();
  if (String(data.gasData.price) !== '0') {
    // The network didn't treat it as gasless (e.g. feature off on this node) — still a
    // valid tx, it just costs gas; surface that so callers can decide.
    console.warn('[gasless-send] network priced this send at', data.gasData.price);
  }
  bytes.tx = tx;
  return bytes;
}
