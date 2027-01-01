/**
 * Pay Passki inbox postage over x402. Checks the payee binding from the
 * bazaar work before the agent signs, then releases the held message.
 */
import { verifyX402Payee, createPasskiPayeeResolver, type PayeeResolver } from './x402-payee.js';
import { selectSuiPayment, type X402Accept, type X402Choice } from './x402.js';

export interface InboxPostageChallenge {
  x402Version?: number;
  resource?: { url?: string };
  accepts: X402Accept[];
  extensions?: unknown;
}

export interface InboxPostageProof {
  paymentId: string;
  txDigest: string;
  network: string;
  amountUsdc: string;
  payer: string;
  signature: string;
  bondId: string;
}

export async function payInboxPostage(opts: {
  challenge: InboxPostageChallenge;
  resolvePayee?: PayeeResolver;
  pay: (choice: X402Choice) => Promise<string>;
  signBond: (message: string) => Promise<string>;
  release: (proof: InboxPostageProof) => Promise<{ ok: boolean; receipt?: unknown; error?: string }>;
  payer?: string;
  agent?: { fullName: string | null; address: string };
  api?: string;
  fetch?: typeof fetch;
}): Promise<{ ok: boolean; digest?: string; receipt?: unknown }> {
  const choice = selectSuiPayment(opts.challenge.accepts, { prefer: 'USDC' });
  if (!choice) throw new Error('No Sui USDC postage option offered');
  if (opts.agent) {
    const { assertPaymentWithinMandate } = await import('./mandate.js');
    await assertPaymentWithinMandate(opts.agent, {
      url: opts.challenge.resource?.url ?? 'https://passki.xyz/api/email/bond/release',
      amount: choice.amount,
      asset: 'USDC',
      payTo: choice.payTo,
    }, { api: opts.api, fetch: opts.fetch });
  }
  const extra = choice.accept.extra ?? {};
  const bound = typeof extra.palias === 'string' || (extra.payeeBinding && typeof extra.payeeBinding === 'object');
  if (!bound) throw new Error('x402 payee verification failed: missing_binding');
  const checked = await verifyX402Payee(
    { x402Version: opts.challenge.x402Version, accepts: opts.challenge.accepts, resource: opts.challenge.resource, extensions: opts.challenge.extensions as { bazaar?: unknown } },
    { resolve: opts.resolvePayee ?? createPasskiPayeeResolver(), expectedPalias: typeof extra.palias === 'string' ? extra.palias : undefined },
  );
  if (!checked.ok) throw new Error('x402 payee verification failed: ' + (checked.reason ?? 'rejected'));

  const bondId = typeof extra.bondId === 'string' ? extra.bondId : '';
  const signMessage = typeof extra.signMessage === 'string' ? extra.signMessage : '';
  if (!bondId || !signMessage) throw new Error('Postage challenge is missing bondId');

  const digest = await opts.pay(choice);
  const signature = await opts.signBond(signMessage);
  const released = await opts.release({
    paymentId: digest,
    txDigest: digest,
    network: choice.network,
    amountUsdc: choice.amount.toString(),
    payer: opts.payer ?? '',
    signature,
    bondId,
  });
  if (!released.ok) throw new Error(released.error || 'Postage payment was not accepted');
  return { ok: true, digest, receipt: released.receipt };
}

/** Load a held bond's x402 challenge from the pay URL or bond API. */
export async function loadInboxPostageChallenge(payUrlOrBondId: string, fetchFn: typeof fetch = fetch, api = 'https://passki.xyz'): Promise<InboxPostageChallenge> {
  const bondId = payUrlOrBondId.includes('/') ? payUrlOrBondId.split('/').pop()! : payUrlOrBondId;
  const res = await fetchFn(api.replace(/\/$/, '') + '/api/email/bond/' + encodeURIComponent(bondId));
  const header = res.headers.get('payment-required') || res.headers.get('x-passki-x402');
  if (header) {
    const json = JSON.parse(atob(header.replace(/-/g, '+').replace(/_/g, '/')));
    return json as InboxPostageChallenge;
  }
  const body = await res.json() as { challenge?: InboxPostageChallenge };
  if (body.challenge) return body.challenge;
  throw new Error('No postage challenge for ' + bondId);
}
