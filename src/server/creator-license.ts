/**
 * Pay-per-use licensing for creators (demo: real payments on Sui mainnet, sample content).
 *
 * A creator sets a price per use on an item. An AI agent asks for it, gets an
 * x402 v2 `402 Payment Required` naming the creator's own Sui address as payTo,
 * pays on Sui, and retries with the transaction digest. The server checks the
 * transaction on chain (success, recent, the creator received at least the
 * price, the payer is the signed agent if it signed), refuses a digest it has
 * already used, then returns the item and a receipt. Money goes straight from
 * agent to creator; Passki never holds it and takes no cut.
 *
 * Routes (wired in index.ts):
 *   GET /pay-per-use                          — demo page
 *   GET /api/license/catalog                  — items and prices
 *   GET /api/license/:creator/:item           — 402 challenge, or the item when paid
 *   GET /api/license/:creator/ledger          — the creator's receipts
 */
import { recordUsage, usdcMicrosToUsd, type UsageDataset } from './usage-stat.js';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';
// 'agents' is loaded lazily in the default lookup: it pulls in Workers-only modules.
export type LedgerLookup = (ns: DurableObjectNamespace<PasskiLicenseLedger>, name: string) => Promise<Pick<PasskiLicenseLedger, 'claim' | 'list'>>;
const defaultLedgerLookup: LedgerLookup = async (ns, name) => (await import('agents')).getAgentByName(ns, name) as never;
import type { PasskiLicenseLedger, LicenseReceipt } from './agents/passki-license-ledger.js';
import { resolveWeb4Auth, type NameAddressResolver } from './web4-open-models.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import {
  buildPasskiSuiPayChallenge,
  decodeSuiPayProof,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from './suipay-verify.js';
import { assertPaymentRequiredHeaderSize, bazaarForHttp, payeeBindingExtra } from './x402-bazaar.js';

export type LicenseNet = 'mainnet' | 'testnet';
export const LICENSE_NETS = {
  mainnet: { caip: 'sui:mainnet', graphql: 'https://graphql.mainnet.sui.io/graphql', explorer: 'https://suiscan.xyz/mainnet/tx/', label: 'Sui mainnet' },
  testnet: { caip: 'sui:testnet', graphql: 'https://graphql.testnet.sui.io/graphql', explorer: 'https://suiscan.xyz/testnet/tx/', label: 'Sui testnet' },
} as const;
/** Mainnet unless LICENSE_SUI_NETWORK=testnet. */
export function licenseNet(env: { LICENSE_SUI_NETWORK?: string }): LicenseNet {
  return env.LICENSE_SUI_NETWORK === 'testnet' ? 'testnet' : 'mainnet';
}
export const LICENSE_ASSET = '0x2::sui::SUI';
export const LICENSE_MAX_TX_AGE_MS = 15 * 60_000;

export interface LicenseItem {
  creator: string; // bare .passki.eth label
  id: string;
  title: string;
  kind: 'episode-notes' | 'transcript' | 'dataset-card';
  /** Price per use in MIST (1 SUI = 1e9 MIST). */
  priceMist: number;
  /** Optional SuiPay USDC price in base units (1 USDC = 1e6; mainnet SuiPay MPP). */
  priceUsdcMicros: number;
  preview: string;
  content: string;
}

/** Sample items, written for this demo. */
export const LICENSE_CATALOG: readonly LicenseItem[] = [
  {
    creator: 'brando',
    id: 'ep-1-notes',
    title: 'Episode 1 notes: why agents should pay per use',
    kind: 'episode-notes',
    priceMist: 10_000_000,
    priceUsdcMicros: 10_000,
    preview: 'Show notes on per-use licensing versus one-off data deals.',
    content: [
      'Episode 1: why agents should pay per use',
      '',
      '1. A one-off licensing deal pays a platform once, then every model that trained on it competes with the platform.',
      '2. Per-use licensing keeps the creator in the loop: each time an agent uses the work, the creator is paid, and the platform stays the place to get it.',
      '3. It only works if the agent is identifiable and the payment is checkable. Here the agent signs with a post-quantum key under a public name, and the payment is a Sui transaction anyone can look up.',
      '4. Prices are set by the creator, per item, and money moves agent to creator directly.',
    ].join('\n'),
  },
  {
    creator: 'brando',
    id: 'ep-1-transcript',
    title: 'Episode 1 transcript excerpt',
    kind: 'transcript',
    priceMist: 20_000_000,
    priceUsdcMicros: 20_000,
    preview: 'A two-minute excerpt, timestamped.',
    content: [
      '[00:00] Today: what happens when the main readers of your work are AI agents.',
      '[00:21] If an agent can read it for free, the work gets used and the creator gets nothing.',
      '[00:48] If it pays per use, every use is a sale. Small, but it adds up and it never stops.',
      '[01:15] The hard part was never the payment. It was knowing who is paying. Names fix that.',
      '[01:42] So each agent gets a name, a key, and a budget. The creator sees exactly who paid.',
    ].join('\n'),
  },
  {
    creator: 'brando',
    id: 'catalog-card',
    title: 'Dataset card: channel catalog metadata',
    kind: 'dataset-card',
    priceMist: 5_000_000,
    priceUsdcMicros: 5_000,
    preview: 'Titles, durations and topics for a small sample catalog (JSON).',
    content: JSON.stringify({
      license: 'per-use, non-exclusive, attribution required',
      items: [
        { title: 'Why agents should pay per use', minutes: 34, topics: ['licensing', 'agents', 'payments'] },
        { title: 'Names for machines', minutes: 28, topics: ['identity', 'post-quantum'] },
        { title: 'Receipts, not lawsuits', minutes: 41, topics: ['provenance', 'creators'] },
      ],
    }, null, 2),
  },
];

export function findLicenseItem(creator: string, id: string): LicenseItem | null {
  return LICENSE_CATALOG.find((i) => i.creator === creator && i.id === id) ?? null;
}

export const formatSui = (mist: number) => `${(mist / 1e9).toFixed(mist % 1e7 === 0 ? 2 : 3)} SUI`;

// ── x402 v2 challenge + payment header ───────────────────────────────

export interface LicenseRequirement {
  scheme: 'exact';
  network: 'sui:mainnet' | 'sui:testnet';
  amount: string;
  maxAmountRequired: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    creator: string;
    item: string;
    decimals: 9;
    howToPay: string;
    palias: string;
    payeeBinding: { palias: string; resolve: string; spec: 'passki-palias-v1' };
    erc8004: { spec: 'ERC-8478'; palias: string; note: string };
  };
}

export function buildLicenseChallenge(item: LicenseItem, payTo: string, resourceUrl: string, net: LicenseNet = 'mainnet') {
  const n = LICENSE_NETS[net];
  const palias = `${item.creator}.passki.eth`;
  const req: LicenseRequirement = {
    scheme: 'exact',
    network: n.caip,
    amount: String(item.priceMist),
    maxAmountRequired: String(item.priceMist),
    asset: LICENSE_ASSET,
    payTo,
    maxTimeoutSeconds: LICENSE_MAX_TX_AGE_MS / 1000,
    extra: {
      creator: palias,
      item: item.id,
      decimals: 9,
      howToPay: `Send at least \`amount\` of \`asset\` to \`payTo\` on ${n.label}, then retry with header PAYMENT-SIGNATURE: base64(JSON {x402Version:2, scheme:"exact", network:"${n.caip}", payload:{digest}}).`,
      ...payeeBindingExtra(palias),
    },
  };
  return {
    x402Version: 2 as const,
    error: 'Payment required',
    resource: { url: resourceUrl, description: item.title, mimeType: item.kind === 'dataset-card' ? 'application/json' : 'text/plain' },
    accepts: [req],
    extensions: {
      bazaar: bazaarForHttp({
        method: 'GET',
        outputExample: { item: item.id, title: item.title },
      }),
    },
  };
}

const b64encode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const b64decode = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

export function encodeLicensePayment(digest: string, net: LicenseNet = 'mainnet'): string {
  return b64encode(JSON.stringify({ x402Version: 2, scheme: 'exact', network: LICENSE_NETS[net].caip, payload: { digest } }));
}

/** Read PAYMENT-SIGNATURE (x402 v2) or X-PAYMENT. Returns the digest or an error. */
export function decodeLicensePayment(header: string | null, net: LicenseNet = 'mainnet'): { digest: string } | { error: string } | null {
  const caip = LICENSE_NETS[net].caip;
  if (!header) return null;
  try {
    const p = JSON.parse(b64decode(header.trim())) as { scheme?: string; network?: string; payload?: { digest?: unknown } };
    if (p.scheme !== 'exact' || p.network !== caip) return { error: `Expected scheme "exact" on ${caip}` };
    const d = p.payload?.digest;
    if (typeof d !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(d)) return { error: 'payload.digest must be a Sui transaction digest' };
    return { digest: d };
  } catch {
    return { error: 'Payment header must be base64 JSON' };
  }
}

// ── On-chain check ───────────────────────────────────────────────────

export interface SuiTxFacts {
  digest: string;
  sender: string | null;
  success: boolean;
  timestampMs: number | null;
  balanceChanges: Array<{ owner: string | null; coinType: string; amount: bigint }>;
}

export type PaymentCheck = { ok: true; paid: bigint } | { ok: false; error: string };

/** Pure rule: did this transaction pay `payTo` at least `amount` of `asset`, recently, from `sender`? */
export function checkLicensePayment(
  tx: SuiTxFacts,
  want: { payTo: string; asset: string; amount: bigint; sender?: string | null; now?: number; maxAgeMs?: number },
): PaymentCheck {
  if (!tx.success) return { ok: false, error: 'Transaction did not succeed' };
  const now = want.now ?? Date.now();
  if (tx.timestampMs == null) return { ok: false, error: 'Transaction is not finalized yet; retry in a few seconds' };
  if (now - tx.timestampMs > (want.maxAgeMs ?? LICENSE_MAX_TX_AGE_MS)) return { ok: false, error: 'Payment is older than 15 minutes' };
  if (want.sender && (!tx.sender || normalizeSuiAddress(tx.sender) !== normalizeSuiAddress(want.sender))) {
    return { ok: false, error: 'Payment was sent from a different address than the signed agent' };
  }
  const payTo = normalizeSuiAddress(want.payTo);
  const asset = normalizeStructTag(want.asset);
  const paid = tx.balanceChanges
    .filter((c) => c.owner && normalizeSuiAddress(c.owner) === payTo && normalizeStructTag(c.coinType) === asset)
    .reduce((n, c) => n + c.amount, 0n);
  if (paid < want.amount) return { ok: false, error: `Creator received ${paid} MIST; price is ${want.amount}` };
  return { ok: true, paid };
}

export async function fetchSuiTxFacts(digest: string, f: typeof fetch = fetch, url: string = LICENSE_NETS.mainnet.graphql): Promise<SuiTxFacts | null> {
  const query = `query($d: String!) { transaction(digest: $d) { digest sender { address }
    effects { status timestamp balanceChanges(first: 50) { nodes { owner { address } amount coinType { repr } } } } } }`;
  const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { d: digest } }) });
  if (!res.ok) throw new Error(`Sui GraphQL HTTP ${res.status}`);
  const j = await res.json() as { data?: { transaction?: {
    digest: string; sender?: { address?: string } | null;
    effects?: { status?: string; timestamp?: string | null; balanceChanges?: { nodes?: Array<{ owner?: { address?: string } | null; amount?: string; coinType?: { repr?: string } }> } } | null;
  } | null } };
  const t = j.data?.transaction;
  if (!t) return null;
  return {
    digest: t.digest,
    sender: t.sender?.address ?? null,
    success: t.effects?.status === 'SUCCESS',
    timestampMs: t.effects?.timestamp ? Date.parse(t.effects.timestamp) : null,
    balanceChanges: (t.effects?.balanceChanges?.nodes ?? []).map((n) => ({
      owner: n.owner?.address ?? null,
      coinType: n.coinType?.repr ?? '',
      amount: BigInt(n.amount ?? '0'),
    })),
  };
}

// ── HTTP handlers ───────────────────────────────────────────────────

export interface LicenseEnv {
  PASSKI_LICENSE_LEDGER?: DurableObjectNamespace<PasskiLicenseLedger>;
  /** "testnet" to run the demo on Sui testnet; mainnet otherwise. */
  LICENSE_SUI_NETWORK?: string;
  USAGE_STATS?: UsageDataset;
}

export interface LicenseDeps {
  resolveName: NameAddressResolver;
  fetchTx?: (digest: string) => Promise<SuiTxFacts | null>;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  now?: () => number;
  /** Injectable for tests; defaults to the Agents SDK lookup. */
  getLedger?: LedgerLookup;
  mandates?: import('./spend-mandate.js').SpendMandateDeps;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers },
  });

/** The creator's payout address: the first address that owns the name. */
async function creatorPayTo(label: string, resolveName: NameAddressResolver): Promise<string | null> {
  const addrs = await resolveName(label).catch(() => []);
  return addrs[0] ? normalizeSuiAddress(addrs[0]) : null;
}

export function handleLicenseCatalog(origin: string, env: LicenseEnv = {}): Response {
  const n = LICENSE_NETS[licenseNet(env)];
  return json({
    network: n.caip,
    asset: LICENSE_ASSET,
    note: `Demo with sample content; payments are real ${n.label} transactions and go straight to the creator.`,
    items: LICENSE_CATALOG.map((i) => ({
      creator: `${i.creator}.passki.eth`,
      id: i.id,
      title: i.title,
      kind: i.kind,
      priceMist: i.priceMist,
      price: formatSui(i.priceMist),
      preview: i.preview,
      url: `${origin}/api/license/${i.creator}/${i.id}`,
    })),
  });
}

export async function handleLicenseLedger(creator: string, env: LicenseEnv, getLedger: LedgerLookup = defaultLedgerLookup): Promise<Response> {
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: 'Ledger unavailable' }, 503);
  if (!LICENSE_CATALOG.some((i) => i.creator === creator)) return json({ error: 'Unknown creator' }, 404);
  const ledger = await getLedger(env.PASSKI_LICENSE_LEDGER, `creator:${creator}`);
  return json(await ledger.list(50));
}

/**
 * GET /api/license/:creator/:item — x402 v2.
 * No payment header: 402 with requirements. With PAYMENT-SIGNATURE: verify on
 * chain, claim the digest once, return the item + receipt. If the agent also
 * sends X-Passki-* headers (signing the payment header value), the payment must
 * come from the signed agent's address and the receipt carries its name.
 */
export async function handleLicenseRequest(request: Request, creator: string, itemId: string, env: LicenseEnv, deps: LicenseDeps): Promise<Response> {
  const item = findLicenseItem(creator, itemId);
  if (!item) return json({ error: 'No such item' }, 404);
  if (!env.PASSKI_LICENSE_LEDGER) return json({ error: 'Ledger unavailable' }, 503);
  const payTo = await creatorPayTo(creator, deps.resolveName);
  if (!payTo) return json({ error: `${creator}.passki.eth has no payout address` }, 503);

  const net = licenseNet(env);
  const n = LICENSE_NETS[net];
  const url = new URL(request.url);
  const resource = `${url.origin}${url.pathname}`;
  const challenge = buildLicenseChallenge(item, payTo, resource, net);
  const suipayChallenge = net === 'mainnet'
    ? await buildPasskiSuiPayChallenge({
        resource,
        description: item.title,
        mimeType: challenge.resource.mimeType,
        amount: item.priceUsdcMicros,
        payTo,
        now: deps.now?.(),
      })
    : null;
  const paymentRequired = b64encode(JSON.stringify(challenge));
  assertPaymentRequiredHeaderSize(paymentRequired);
  const challengeHeaders: Record<string, string> = {
    'PAYMENT-REQUIRED': paymentRequired,
    ...(suipayChallenge ? { 'WWW-Authenticate': suipayChallenge.wwwAuthenticate } : {}),
  };

  // SuiPay MPP path: Authorization: Payment <base64url JSON> (Sui mainnet USDC).
  const authHeader = request.headers.get('authorization');
  const suiPayParsed = decodeSuiPayProof(authHeader);
  if (suiPayParsed !== null) {
    if (net !== 'mainnet') {
      return json({ ...challenge, error: 'SuiPay MPP payments are only supported on sui:mainnet' }, 402, challengeHeaders);
    }
    if ('error' in suiPayParsed) {
      return json({ ...challenge, error: suiPayParsed.error }, 402, challengeHeaders);
    }
    const auth = await resolveWeb4Auth(request.headers, authHeader ?? '', deps.resolveName, deps.now?.());
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    {
      const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
      const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
        agentPalias: auth.auth.verifiedHandle, agentKeyId: auth.auth.verifiedAddress,
        asset: 'USDC', amount: String(item.priceUsdcMicros), payee: `${creator}.passki.eth`, category: 'license',
      });
      if (denied) return denied;
    }

    let claimedReceipt: LicenseReceipt | null = null;
    const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, `creator:${creator}`);
    const verified = await verifySuiPayPayment(
      authHeader,
      {
        payTo,
        amount: BigInt(item.priceUsdcMicros),
        asset: SUIPAY_USDC['sui:mainnet'],
        packageId: SUIPAY_MAINNET_PACKAGE,
        network: 'sui:mainnet',
        expectedSender: auth.auth.verifiedAddress,
        resource,
        now: deps.now?.(),
      },
      {
        fetchTx: deps.fetchSuiPayTx,
        consumeDigest: async (digest, check) => {
          const receipt: LicenseReceipt = {
            id: `lic_${digest.slice(0, 16)}`,
            createdAt: deps.now?.() ?? Date.now(),
            creator: `${creator}.passki.eth`,
            item: item.id,
            title: item.title,
            priceMist: String(item.priceUsdcMicros),
            paidMist: check.paid.toString(),
            payer: check.payer,
            agentName: auth.auth.verifiedHandle,
            postQuantum: auth.auth.postQuantum,
            digest,
            network: n.caip,
            explorer: `${n.explorer}${digest}`,
          };
          const claimed = await ledger.claim(receipt);
          if (claimed.ok) {
            claimedReceipt = receipt;
            if (n.caip === 'sui:mainnet') recordUsage(env.USAGE_STATS, 'license', item.id, 'suipay', usdcMicrosToUsd(check.paid));
          }
          return claimed.ok;
        },
      },
    );
    if (!verified.ok) {
      if (verified.status === 409) return json({ error: 'This payment was already used for a license' }, 409);
      if (verified.status === 503) return json({ error: verified.error }, 503);
      return json({ ...challenge, error: verified.error }, 402, challengeHeaders);
    }
    const receipt = claimedReceipt!;
    {
      const { recordSignedAgentPayment } = await import('./spend-mandate.js');
      await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: auth.auth.verifiedHandle, amount: String(item.priceUsdcMicros) });
    }
    return json(
      { item: { creator: receipt.creator, id: item.id, title: item.title, kind: item.kind, content: item.content }, receipt },
      200,
      {
        'Payment-Receipt': verified.receiptHeader,
        'PAYMENT-RESPONSE': b64encode(JSON.stringify({ success: true, network: n.caip, transaction: verified.digest, payer: verified.payer, rail: verified.rail })),
      },
    );
  }

  const paymentHeader = request.headers.get('payment-signature') || request.headers.get('x-payment');
  const payment = decodeLicensePayment(paymentHeader, net);
  if (!payment) {
    return json(challenge, 402, challengeHeaders);
  }
  if ('error' in payment) return json({ ...challenge, error: payment.error }, 402, challengeHeaders);

  // Optional agent identity, bound to this exact payment header.
  const auth = await resolveWeb4Auth(request.headers, paymentHeader ?? '', deps.resolveName, deps.now?.());
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  {
    const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
    const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
      agentPalias: auth.auth.verifiedHandle, agentKeyId: auth.auth.verifiedAddress,
      asset: 'SUI', amount: String(item.priceMist), payee: `${creator}.passki.eth`, category: 'license',
    });
    if (denied) return denied;
  }

  let tx: SuiTxFacts | null;
  try {
    tx = await (deps.fetchTx ?? ((d) => fetchSuiTxFacts(d, fetch, n.graphql)))(payment.digest);
  } catch {
    return json({ error: `Could not reach ${n.label} to check the payment; retry` }, 503);
  }
  if (!tx) return json({ ...challenge, error: 'Transaction not found yet; retry in a few seconds' }, 402);
  const check = checkLicensePayment(tx, {
    payTo,
    asset: LICENSE_ASSET,
    amount: BigInt(item.priceMist),
    sender: auth.auth.verifiedAddress,
    now: deps.now?.(),
  });
  if (!check.ok) return json({ ...challenge, error: check.error }, 402);

  const receipt: LicenseReceipt = {
    id: `lic_${payment.digest.slice(0, 16)}`,
    createdAt: deps.now?.() ?? Date.now(),
    creator: `${creator}.passki.eth`,
    item: item.id,
    title: item.title,
    priceMist: String(item.priceMist),
    paidMist: check.paid.toString(),
    payer: tx.sender ? normalizeSuiAddress(tx.sender) : '',
    agentName: auth.auth.verifiedHandle,
    postQuantum: auth.auth.postQuantum,
    digest: payment.digest,
    network: n.caip,
    explorer: `${n.explorer}${payment.digest}`,
  };
  const ledger = await (deps.getLedger ?? defaultLedgerLookup)(env.PASSKI_LICENSE_LEDGER, `creator:${creator}`);
  const claimed = await ledger.claim(receipt);
  if (!claimed.ok) return json({ error: 'This payment was already used for a license' }, 409);
  {
    const { recordSignedAgentPayment } = await import('./spend-mandate.js');
    await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: auth.auth.verifiedHandle, amount: String(item.priceMist) });
  }
  // Paid in SUI, so no dollar amount; testnet demo payments are not counted.
  if (n.caip === 'sui:mainnet') recordUsage(env.USAGE_STATS, 'license', item.id, 'sui-x402');

  return json({ item: { creator: receipt.creator, id: item.id, title: item.title, kind: item.kind, content: item.content }, receipt }, 200, {
    'PAYMENT-RESPONSE': b64encode(JSON.stringify({ success: true, network: n.caip, transaction: payment.digest, payer: receipt.payer })),
  });
}
