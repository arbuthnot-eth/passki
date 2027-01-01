/**
 * Call a paid Passki name. Verifies the palias payee binding before paying.
 */
import { x402Fetch, type X402Choice } from './x402.js';
import { createPasskiPayeeResolver, verifyX402Payee, type X402PayeeChallenge } from './x402-payee.js';
import { sanitizeAgentLabel } from './outbound-safe.js';
export interface CallablePayer {
  name?: string | null;
  sendX402Payment(choice: X402Choice): Promise<string>;
  aiHeaders(paymentHeader: string): Promise<Record<string, string>>;
}

export interface CallNameResult {
  status: number;
  data: unknown;
  digest: string | null;
}

export async function callCallableName(
  agent: CallablePayer,
  name: string,
  input: unknown,
  opts: {
    api?: string;
    fetch?: typeof fetch;
    pay?: (choice: X402Choice) => Promise<string>;
    maxPriceUsd?: number;
  } = {},
): Promise<CallNameResult> {
  const label = sanitizeAgentLabel(name.replace(/\.passki\.eth$/i, ''));
  if (!label) throw new Error('invalid callable name');
  const api = (opts.api ?? 'https://passki.xyz').replace(/\/$/, '');
  const f = opts.fetch ?? fetch;
  const url = api + '/call/' + label;
  const body = JSON.stringify(input ?? {});
  const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body };

  const first = await f(url, init);
  if (first.status !== 402) {
    const data = await first.json().catch(() => null);
    return { status: first.status, data, digest: null };
  }
  const challenge = await first.json().catch(() => null) as X402PayeeChallenge | null;
  if (!challenge) throw new Error('callable name returned an unreadable 402');
  const checked = await verifyX402Payee(challenge, {
    resolve: createPasskiPayeeResolver({ api, fetch: f }),
    expectedPalias: label + '.passki.eth',
  });
  if (!checked.ok) throw new Error('x402 payee verification failed: ' + (checked.reason ?? 'rejected'));

  const paid = await x402Fetch(url, init, {
    fetch: f,
    prefer: 'SUI',
    expectedPalias: label + '.passki.eth',
    resolvePayee: createPasskiPayeeResolver({ api, fetch: f }),
    maxPriceUsd: opts.maxPriceUsd,
    pay: opts.pay ?? ((c) => agent.sendX402Payment(c)),
    signHeaders: agent.name ? (payment) => agent.aiHeaders(payment) : undefined,
  });
  return { status: paid.status, data: paid.data, digest: paid.paid?.digest ?? null };
}
