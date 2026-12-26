/**
 * Send USDC from a Sui wallet to any Base address over Circle CCTP V2. The user's wallet signs one burn on Sui;
 * Circle's Forwarding Service submits the mint on Base and takes its fee from the USDC, so nobody needs ETH.
 * The Sui burn still needs a little SUI for the network fee: Sui waives fees only for plain stablecoin sends.
 */
import { buildForAnyWallet } from '../gasless-send.js';
import { coinWithBalance, type Transaction } from '@mysten/sui/transactions';
import { isAddress } from 'viem';
import { isCancelled, NotConfirmedError, signAndConfirm, type ConfirmOptions } from './sign-once.js';
import { CCTP_FORWARD_HOOK, CCTP_V2, FINALITY_STANDARD, buildSuiBurnTransaction } from '../cctp-v2.js';
import { DEEPBOOK_SUI_USDC_POOL, addDeepbookSwap, quoteDeepbook } from '../deepbook.js';

/** Forwarding to Base costs about $0.05. Anything over this is a fee spike or a bad answer. */
const MAX_FORWARD_FEE_MICRO = 1_000_000n;

/** 0x + 40 hex. A mixed-case address must also pass its checksum, which catches typos. */
export const isEvmAddress = (s: string): boolean => isAddress(s);

/** SUI to convert in the same transaction, because the wallet is short of USDC. */
export interface TopUp { suiMist: bigint; haveMicro: bigint; shortMicro: bigint }
export interface BaseQuote { amountMicro: bigint; feeMicro: bigint; arrivesMicro: bigint; topUp?: TopUp }

const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
/** Kept back for the network fee. */
const GAS_RESERVE_MIST = 50_000_000n;
/** DeepBook sells whole tenths of a SUI, and at least 1 SUI after its fee. */
const LOT_MIST = 100_000_000n, MIN_SELL_MIST = 1_100_000_000n;

type Balances = { core: { getBalance: (o: { owner: string; coinType: string }) => Promise<{ balance: { balance: string } }> } };

/** How much SUI covers the missing USDC, or undefined when the wallet has enough. Throws when the SUI doesn't cover it. */
export async function planTopUp(client: unknown, owner: string, amountMicro: bigint, quote: typeof quoteDeepbook = quoteDeepbook): Promise<TopUp | undefined> {
  const balance = async (coinType: string) => BigInt((await (client as Balances).core.getBalance({ owner, coinType })).balance.balance);
  const [haveMicro, sui] = await Promise.all([balance(CCTP_V2.sui.usdc), balance(SUI_TYPE)]);
  if (haveMicro >= amountMicro) return undefined;
  const shortMicro = amountMicro - haveMicro;
  const sell = (amount: bigint) => quote(client, { pool: DEEPBOOK_SUI_USDC_POOL, baseType: SUI_TYPE, quoteType: CCTP_V2.sui.usdc, sell: true, amount });
  const roundUp = (mist: bigint) => { const m = (mist + LOT_MIST - 1n) / LOT_MIST * LOT_MIST; return m < MIN_SELL_MIST ? MIN_SELL_MIST : m; };
  // Price it from a small sale, then check the real size: a bigger sale can get a worse price.
  let suiMist = 10_000_000_000n;
  let { minOut } = await sell(suiMist);
  for (let i = 0; i < 4; i++) {
    const next = roundUp((suiMist * shortMicro + minOut - 1n) / minOut);
    if (next + GAS_RESERVE_MIST > sui) throw new Error(`You have ${Number(haveMicro) / 1e6} USDC, and not enough SUI to convert for the rest.`);
    suiMist = next;
    ({ minOut } = await sell(suiMist));
    if (minOut >= shortMicro) return { suiMist, haveMicro, shortMicro };
  }
  throw new Error('Could not get a steady price for your SUI. Try again in a moment.');
}

/** Sells the SUI, adds the USDC already in the wallet, and hands back exactly amountMicro. Anything over goes back to the sender. */
export function topUpCoin(tx: Transaction, sender: string, amountMicro: bigint, t: TopUp) {
  const usdc = CCTP_V2.sui.usdc;
  const [sui] = tx.splitCoins(tx.gas, [t.suiMist]);
  const [suiLeft, bought, deep] = addDeepbookSwap(tx, { pool: DEEPBOOK_SUI_USDC_POOL, baseType: SUI_TYPE, quoteType: usdc, sell: true, coin: sui, minOut: t.shortMicro });
  if (t.haveMicro > 0n) tx.mergeCoins(bought, [tx.add(coinWithBalance({ type: usdc, balance: t.haveMicro }))]);
  const [exact] = tx.splitCoins(bought, [amountMicro]);
  tx.transferObjects([suiLeft, bought, deep], sender);
  return exact;
}

export async function quoteSuiToBase(amountMicro: bigint, recipient: string, f: typeof fetch = fetch): Promise<BaseQuote> {
  if (!isEvmAddress(recipient)) throw new Error('That is not a valid Base address');
  const res = await f('/api/bridge/usdc/quote', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fromChain: 'sui', toChain: 'base', amountUsdcMicro: amountMicro.toString(), recipient, forward: true }),
  });
  const j = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; quote?: { amountMicro: string; maxFeeMicro: string; forwarded?: boolean } } | null;
  if (!j?.ok || !j.quote) throw new Error(j?.error || 'Could not get a fee from Circle. Try again in a minute.');
  const feeMicro = BigInt(j.quote.maxFeeMicro);
  if (!j.quote.forwarded || BigInt(j.quote.amountMicro) !== amountMicro || feeMicro <= 0n || feeMicro >= amountMicro) throw new Error('Circle returned a quote that does not match this send');
  if (feeMicro > MAX_FORWARD_FEE_MICRO) throw new Error('Circle’s fee is over $1 right now. Try again later.');
  return { amountMicro, feeMicro, arrivesMicro: amountMicro - feeMicro };
}

export function explainSuiBurnError(e: unknown, topUp?: TopUp): string {
  const m = e instanceof Error ? e.message : String(e);
  if (topUp && /abort/i.test(m)) return 'The SUI price moved before this could be sent. Nothing has moved. Close this and try again.';
  return /no valid gas|insufficient.{0,12}gas|gas.{0,20}(balance|insufficient|too low)|balance of gas/i.test(m)
    ? 'You need a little SUI for the network fee (less than one cent). Your USDC has not moved.' : m;
}

export async function buildBurnBytes(sender: string, recipient: string, q: BaseQuote): Promise<Uint8Array & { tx?: unknown }> {
  const { grpcClient } = await import('../rpc.js');
  const topUp = q.topUp;
  const tx = await buildSuiBurnTransaction({
    coin: topUp && ((t) => topUpCoin(t, sender, q.amountMicro, topUp)),
    fromChain: 'sui', toChain: 'base', sender, recipient, amountMicro: q.amountMicro,
    maxFeeMicro: q.feeMicro, minFinalityThreshold: FINALITY_STANDARD, hookData: CCTP_FORWARD_HOOK,
  });
  return Object.assign(await buildForAnyWallet(tx, grpcClient), { tx });
}

/** Re-checks the fee, then the wallet signs the burn once. Returns only when Sui or the wallet says it went through. */
export async function sendUsdcSuiToBase(p: {
  sender: string; recipient: string; amountMicro: bigint; shownFeeMicro: bigint; topUp?: TopUp;
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  fetch?: typeof fetch; build?: typeof buildBurnBytes; lookup?: ConfirmOptions['lookup'];
}): Promise<{ digest: string; quote: BaseQuote }> {
  // The conversion is exactly the one the person saw. If the price has moved too far, Sui refuses the whole transaction.
  const quote: BaseQuote = { ...await quoteSuiToBase(p.amountMicro, p.recipient, p.fetch), topUp: p.topUp };
  // Small moves are normal between showing the fee and signing. More than a cent needs a fresh look.
  if (quote.feeMicro > p.shownFeeMicro + 10_000n) throw new Error('Circle’s fee went up since you opened this. Close it and try again.');
  try {
    const bytes = await (p.build ?? buildBurnBytes)(p.sender, p.recipient, quote);
    const { digest } = await signAndConfirm(bytes, p.signAndExecute, { lookup: p.lookup });
    return { digest, quote };
  } catch (e) { throw e instanceof NotConfirmedError || isCancelled(e) ? e : new Error(explainSuiBurnError(e, p.topUp)); }
}

/** Waits for Circle to mint on Base. Returns the Base transaction hash. */
export async function waitForBase(digest: string, opts: { fetch?: typeof fetch; intervalMs?: number; tries?: number } = {}): Promise<string> {
  const f = opts.fetch ?? fetch;
  for (let i = 0; i < (opts.tries ?? 60); i++) {
    if (i) await new Promise((r) => setTimeout(r, opts.intervalMs ?? 3_000));
    const j = (await f('/api/bridge/usdc/status/sui/' + encodeURIComponent(digest)).then((r) => r.json()).catch(() => null)) as
      { messages?: Array<{ toChain?: string; forwardState?: string | null; destinationTxHash?: string | null }> } | null;
    const m = j?.messages?.find((x) => x.toChain === 'base');
    if (m?.destinationTxHash) return m.destinationTxHash;
    if (m?.forwardState === 'FAILED') throw new Error('Circle could not deliver this on Base. The USDC can still be claimed there with Sui transaction ' + digest);
  }
  throw new Error('Your USDC left Sui and is still on its way to Base. Sui transaction ' + digest);
}
