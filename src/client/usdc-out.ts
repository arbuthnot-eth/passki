/**
 * Send USDC from a Sui wallet to any Base address over Circle CCTP V2. The user's wallet signs one burn on Sui;
 * Circle's Forwarding Service submits the mint on Base and takes its fee from the USDC, so nobody needs ETH.
 * The Sui burn still needs a little SUI for the network fee: Sui waives fees only for plain stablecoin sends.
 */
import { isAddress } from 'viem';
import { isCancelled, NotConfirmedError, signAndConfirm, type ConfirmOptions } from './sign-once.js';
import { CCTP_FORWARD_HOOK, FINALITY_STANDARD, buildSuiBurnTransaction } from '../cctp-v2.js';

/** Forwarding to Base costs about $0.05. Anything over this is a fee spike or a bad answer. */
const MAX_FORWARD_FEE_MICRO = 1_000_000n;

/** 0x + 40 hex. A mixed-case address must also pass its checksum, which catches typos. */
export const isEvmAddress = (s: string): boolean => isAddress(s);

export interface BaseQuote { amountMicro: bigint; feeMicro: bigint; arrivesMicro: bigint }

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

export function explainSuiBurnError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return /no valid gas|insufficient.{0,12}gas|gas.{0,20}(balance|insufficient|too low)|balance of gas/i.test(m)
    ? 'You need a little SUI for the network fee (less than one cent). Your USDC has not moved.' : m;
}

async function buildBurnBytes(sender: string, recipient: string, q: BaseQuote): Promise<Uint8Array & { tx?: unknown }> {
  const { grpcClient } = await import('../rpc.js');
  const tx = await buildSuiBurnTransaction({
    fromChain: 'sui', toChain: 'base', sender, recipient, amountMicro: q.amountMicro,
    maxFeeMicro: q.feeMicro, minFinalityThreshold: FINALITY_STANDARD, hookData: CCTP_FORWARD_HOOK,
  });
  return Object.assign(await tx.build({ client: grpcClient as never }), { tx });
}

/** Re-checks the fee, then the wallet signs the burn once. Returns only when Sui or the wallet says it went through. */
export async function sendUsdcSuiToBase(p: {
  sender: string; recipient: string; amountMicro: bigint; shownFeeMicro: bigint;
  signAndExecute: (bytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>;
  fetch?: typeof fetch; build?: typeof buildBurnBytes; lookup?: ConfirmOptions['lookup'];
}): Promise<{ digest: string; quote: BaseQuote }> {
  const quote = await quoteSuiToBase(p.amountMicro, p.recipient, p.fetch);
  // Small moves are normal between showing the fee and signing. More than a cent needs a fresh look.
  if (quote.feeMicro > p.shownFeeMicro + 10_000n) throw new Error('Circle’s fee went up since you opened this. Close it and try again.');
  try {
    const bytes = await (p.build ?? buildBurnBytes)(p.sender, p.recipient, quote);
    const { digest } = await signAndConfirm(bytes, p.signAndExecute, { lookup: p.lookup });
    return { digest, quote };
  } catch (e) { throw e instanceof NotConfirmedError || isCancelled(e) ? e : new Error(explainSuiBurnError(e)); }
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
