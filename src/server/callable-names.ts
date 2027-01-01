/**
 * Callable names: every `name.passki.eth` can expose a paid, discoverable
 * `POST /call/:name` endpoint. The caller pays the name owner; Passki never
 * holds the funds. Unpaid requests return x402 v2 402 with bazaar metadata
 * and payeeBinding. Paid requests reuse license / SuiPay verification.
 */
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import {
  LICENSE_ASSET,
  LICENSE_MAX_TX_AGE_MS,
  checkLicensePayment,
  decodeLicensePayment,
  fetchSuiTxFacts,
  type SuiTxFacts,
} from './creator-license.js';
import {
  buildPasskiSuiPayChallenge,
  suiPayCredentialFromX402,
  withSuiPayX402Accept,
  decodeSuiPayProof,
  verifySuiPayPayment,
  type SuiPayTxFacts,
} from './suipay-verify.js';
import { resolveWeb4Auth, type NameAddressResolver } from './web4-open-models.js';
import { verifyPasskiLogin } from './passki-login.js';
import { assertPaymentRequiredHeaderSize, bazaarForHttp, payeeBindingExtra } from './x402-bazaar.js';
import { PAID_MODELS, resolvePaidModel, answerWithPaidModel, type OpenRouterSuiPayEnv } from './openrouter-suipay.js';
import { fetchForwardJson } from './callable-ssrf.js';
import type { PasskiCallableName } from './agents/passki-callable-name.js';

export const CALLABLE_INDEX_NAME = '__index__';
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_DESC = 280;
const MAX_PROMPT = 4000;
const MAX_STATIC_BYTES = 16_384;

export type CallableHandler = 'ai' | 'forward' | 'static';

export interface CallableNameConfig {
  enabled: boolean;
  description: string;
  priceUsdcMicros: number;
  priceMist: number;
  handler: CallableHandler;
  model?: string;
  systemPrompt?: string;
  forwardUrl?: string;
  staticContent?: unknown;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
}

export interface CallableNameSummary {
  label: string;
  name: string;
  description: string;
  handler: CallableHandler;
  priceUsdcMicros: number;
  priceMist: number;
  call: string;
}

export interface CallableStore {
  getConfig(label: string): Promise<CallableNameConfig | null>;
  putConfig(label: string, config: CallableNameConfig): Promise<void>;
  claim(label: string, digest: string): Promise<boolean>;
  issueNonce(label: string, nonce: string, expiresAt: number): Promise<void>;
  consumeNonce(label: string, nonce: string, now: number): Promise<boolean>;
  listEnabled(): Promise<string[]>;
}

export interface CallableReceipt {
  id: string;
  createdAt: number;
  name: string;
  handler: CallableHandler;
  priceMist: string;
  priceUsdcMicros: string;
  paid: string;
  asset: string;
  payer: string;
  payTo: string;
  agentName: string | null;
  digest: string;
  network: string;
  resultSha256: string;
  signature: string;
}

/** Public demo seed. No secrets: prompt, model and price only. */
export const CALLABLE_SEEDS: Readonly<Record<string, CallableNameConfig>> = {
  brando: {
    enabled: true,
    description: "Ask brando's agent a short question.",
    priceUsdcMicros: 5_000,
    priceMist: 10_000_000,
    handler: 'ai',
    model: 'deepseek-v4.1-flash-1214',
    systemPrompt: 'You are the agent for brando.passki.eth. Answer briefly and usefully. Do not claim to be a person.',
    inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { answer: { type: 'string' }, model: { type: 'string' } } },
  },
};

export interface CallableEnv extends OpenRouterSuiPayEnv {
  PASSKI_CALLABLE_NAME?: DurableObjectNamespace<PasskiCallableName>;
  CF_HMAC_SECRET?: string;
  INTERNAL_AUTH_SECRET?: string;
}

export interface CallableDeps {
  store: CallableStore;
  resolveName: NameAddressResolver;
  fetchTx?: (digest: string) => Promise<SuiTxFacts | null>;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  now?: () => number;
  answerAi?: (model: string, system: string, prompt: string) => Promise<string>;
  fetchForward?: (url: string, body: unknown) => Promise<{ ok: true; status: number; body: unknown } | { ok: false; error: string }>;
  mandates?: import('./spend-mandate.js').SpendMandateDeps;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', ...headers },
  });

const b64encode = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

export function normalizeCallableLabel(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  let raw = input.trim().toLowerCase().replace(/^@+/, '');
  if (raw.endsWith('.passki.eth')) raw = raw.slice(0, -'.passki.eth'.length);
  if (!LABEL_RE.test(raw) || raw.length < 1 || raw.length > 63) return null;
  return raw;
}

export function publicCallableSchema(label: string, config: CallableNameConfig) {
  return {
    name: `${label}.passki.eth`,
    call: `https://passki.xyz/call/${label}`,
    description: config.description,
    handler: config.handler,
    priceUsdcMicros: config.priceUsdcMicros,
    priceMist: config.priceMist,
    model: config.handler === 'ai' ? (config.model ?? PAID_MODELS[0]!.id) : undefined,
    input: config.inputSchema,
    output: config.outputSchema,
    payeeBinding: payeeBindingExtra(`${label}.passki.eth`).payeeBinding,
  };
}

export function summarizeCallable(label: string, config: CallableNameConfig): CallableNameSummary {
  return {
    label,
    name: `${label}.passki.eth`,
    description: config.description,
    handler: config.handler,
    priceUsdcMicros: config.priceUsdcMicros,
    priceMist: config.priceMist,
    call: `https://passki.xyz/call/${label}`,
  };
}

function asInt(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : fallback;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function asSchema(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : { type: 'object' };
}

export function parseCallableConfig(input: unknown): { ok: true; config: CallableNameConfig } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'config must be an object' };
  const b = input as Record<string, unknown>;
  const handler = b.handler;
  if (handler !== 'ai' && handler !== 'forward' && handler !== 'static') return { ok: false, error: 'handler must be ai, forward or static' };
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, MAX_DESC) : '';
  if (!description) return { ok: false, error: 'description is required' };
  const priceUsdcMicros = asInt(b.priceUsdcMicros);
  const priceMist = asInt(b.priceMist);
  if (priceUsdcMicros <= 0 && priceMist <= 0) return { ok: false, error: 'set a USDC and/or SUI price' };
  const config: CallableNameConfig = {
    enabled: b.enabled !== false,
    description,
    priceUsdcMicros,
    priceMist,
    handler,
    inputSchema: asSchema(b.inputSchema),
    outputSchema: asSchema(b.outputSchema),
  };
  if (handler === 'ai') {
    const model = typeof b.model === 'string' ? b.model.trim() : PAID_MODELS[0]!.id;
    if (!resolvePaidModel(model)) return { ok: false, error: 'unknown model' };
    const systemPrompt = typeof b.systemPrompt === 'string' ? b.systemPrompt.trim().slice(0, MAX_PROMPT) : '';
    if (!systemPrompt) return { ok: false, error: 'systemPrompt is required for ai handlers' };
    config.model = resolvePaidModel(model)!.id;
    config.systemPrompt = systemPrompt;
  } else if (handler === 'forward') {
    if (typeof b.forwardUrl !== 'string' || !b.forwardUrl.trim()) return { ok: false, error: 'forwardUrl is required' };
    config.forwardUrl = b.forwardUrl.trim();
  } else {
    if (b.staticContent === undefined) return { ok: false, error: 'staticContent is required' };
    const encoded = JSON.stringify(b.staticContent);
    if (encoded.length > MAX_STATIC_BYTES) return { ok: false, error: 'staticContent is too large' };
    config.staticContent = b.staticContent;
  }
  return { ok: true, config };
}

async function loadConfig(label: string, store: CallableStore): Promise<CallableNameConfig | null> {
  const saved = await store.getConfig(label);
  if (saved) return saved.enabled ? saved : null;
  const seed = CALLABLE_SEEDS[label];
  if (!seed) return null;
  await store.putConfig(label, seed);
  return seed;
}

export async function listCallableNames(store: CallableStore): Promise<CallableNameSummary[]> {
  const labels = new Set<string>([...Object.keys(CALLABLE_SEEDS), ...(await store.listEnabled())]);
  const out: CallableNameSummary[] = [];
  for (const label of [...labels].sort()) {
    const config = await loadConfig(label, store);
    if (config?.enabled) out.push(summarizeCallable(label, config));
  }
  return out;
}

async function payToFor(label: string, resolveName: NameAddressResolver): Promise<string | null> {
  const addrs = await resolveName(label).catch(() => []);
  return addrs[0] ? normalizeSuiAddress(addrs[0]) : null;
}

function buildCallChallenge(label: string, config: CallableNameConfig, payTo: string, resourceUrl: string) {
  const palias = `${label}.passki.eth`;
  const accepts: Array<Record<string, unknown>> = [];
  if (config.priceMist > 0) {
    accepts.push({
      scheme: 'exact',
      network: 'sui:mainnet',
      amount: String(config.priceMist),
      maxAmountRequired: String(config.priceMist),
      asset: LICENSE_ASSET,
      payTo,
      maxTimeoutSeconds: LICENSE_MAX_TX_AGE_MS / 1000,
      extra: {
        decimals: 9,
        howToPay: `Send at least \`amount\` of \`asset\` to \`payTo\` on Sui mainnet, then retry with header PAYMENT-SIGNATURE: base64(JSON {x402Version:2, scheme:"exact", network:"sui:mainnet", payload:{digest}}).`,
        ...payeeBindingExtra(palias),
      },
    });
  }
  return {
    x402Version: 2 as const,
    error: 'Payment required',
    resource: { url: resourceUrl, description: config.description, mimeType: 'application/json' },
    accepts,
    extensions: {
      bazaar: bazaarForHttp({
        method: 'POST',
        body: { prompt: 'hello' },
        outputExample: { result: { answer: '...' }, receipt: { digest: '...' } },
      }),
    },
  };
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function canonicalReceipt(r: Omit<CallableReceipt, 'signature'>): string {
  return JSON.stringify(r, Object.keys(r).sort());
}

async function signReceipt(receipt: Omit<CallableReceipt, 'signature'>, env: CallableEnv): Promise<string> {
  const payload = canonicalReceipt(receipt);
  const secret = env.CF_HMAC_SECRET || env.INTERNAL_AUTH_SECRET;
  if (secret) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return sha256Hex('passki-callable-receipt-v1\n' + payload);
}

function readInput(body: unknown, schema: Record<string, unknown>): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  const value = body as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? schema.required.filter((k) => typeof k === 'string') as string[] : [];
  for (const key of required) {
    if (value[key] == null || value[key] === '') return { ok: false, error: `missing field: ${key}` };
  }
  return { ok: true, value };
}

async function runHandler(
  label: string,
  config: CallableNameConfig,
  input: Record<string, unknown>,
  env: CallableEnv,
  deps: CallableDeps,
): Promise<{ ok: true; result: unknown } | { ok: false; status: number; error: string }> {
  if (config.handler === 'static') return { ok: true, result: config.staticContent ?? null };
  if (config.handler === 'ai') {
    const prompt = typeof input.prompt === 'string' ? input.prompt : JSON.stringify(input);
    try {
      const answer = deps.answerAi
        ? await deps.answerAi(config.model ?? PAID_MODELS[0]!.id, config.systemPrompt ?? '', prompt)
        : await answerWithPaidModel(config.model ?? PAID_MODELS[0]!.id, config.systemPrompt ?? '', prompt, env);
      return { ok: true, result: { answer, model: config.model ?? PAID_MODELS[0]!.id, name: `${label}.passki.eth` } };
    } catch {
      return { ok: false, status: 503, error: 'The name agent could not answer; retry' };
    }
  }
  const url = config.forwardUrl ?? '';
  const forwarded = deps.fetchForward
    ? await deps.fetchForward(url, input)
    : await fetchForwardJson(url, input);
  if (!forwarded.ok) return { ok: false, status: 400, error: forwarded.error };
  return { ok: true, result: forwarded.body };
}

async function finishPaid(
  request: Request,
  label: string,
  config: CallableNameConfig,
  payTo: string,
  input: Record<string, unknown>,
  payment: { digest: string; paid: bigint; payer: string; asset: string; network: string; agentName: string | null },
  env: CallableEnv,
  deps: CallableDeps,
  alreadyClaimed = false,
): Promise<Response> {
  if (!alreadyClaimed) {
    const claimed = await deps.store.claim(label, payment.digest);
    if (!claimed) return json({ error: 'This payment was already used for a call' }, 409);
  }
  const ran = await runHandler(label, config, input, env, deps);
  if (!ran.ok) return json({ error: ran.error }, ran.status);
  const resultSha256 = await sha256Hex(JSON.stringify(ran.result));
  const unsigned = {
    id: `call_${payment.digest.slice(0, 16)}`,
    createdAt: deps.now?.() ?? Date.now(),
    name: `${label}.passki.eth`,
    handler: config.handler,
    priceMist: String(config.priceMist),
    priceUsdcMicros: String(config.priceUsdcMicros),
    paid: payment.paid.toString(),
    asset: payment.asset,
    payer: payment.payer,
    payTo,
    agentName: payment.agentName,
    digest: payment.digest,
    network: payment.network,
    resultSha256,
  };
  const receipt: CallableReceipt = { ...unsigned, signature: await signReceipt(unsigned, env) };
  {
    const { recordSignedAgentPayment } = await import('./spend-mandate.js');
    await recordSignedAgentPayment(deps.mandates ?? null, { agentPalias: payment.agentName, amount: payment.paid.toString() });
  }
  return json({ result: ran.result, receipt }, 200, {
    'PAYMENT-RESPONSE': b64encode(JSON.stringify({ success: true, network: payment.network, transaction: payment.digest, payer: payment.payer })),
  });
}

export async function handleCallSchema(request: Request, rawName: string, env: CallableEnv, deps: CallableDeps): Promise<Response> {
  const label = normalizeCallableLabel(rawName);
  if (!label) return json({ error: 'invalid name' }, 400);
  const config = await loadConfig(label, deps.store);
  if (!config) return json({ error: 'This name is not callable' }, 404);
  const schema = publicCallableSchema(label, config);
  const accept = request.headers.get('accept') || '';
  if (accept.includes('text/html')) {
    const { renderCallSchemaHtml } = await import('./callable-names-page.js');
    return new Response(renderCallSchemaHtml(label, schema), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return json(schema);
}

export async function handleCallRequest(request: Request, rawName: string, env: CallableEnv, deps: CallableDeps): Promise<Response> {
  const label = normalizeCallableLabel(rawName);
  if (!label) return json({ error: 'invalid name' }, 400);
  const config = await loadConfig(label, deps.store);
  if (!config) return json({ error: 'This name is not callable' }, 404);
  const payTo = await payToFor(label, deps.resolveName);
  if (!payTo) return json({ error: `${label}.passki.eth has no payout address` }, 503);

  const url = new URL(request.url);
  const resource = `${url.origin}${url.pathname}`;
  const challenge = buildCallChallenge(label, config, payTo, resource);
  const suipayChallenge = config.priceUsdcMicros > 0
    ? await buildPasskiSuiPayChallenge({
        resource,
        description: config.description,
        mimeType: 'application/json',
        amount: config.priceUsdcMicros,
        payTo,
        now: deps.now?.(),
      })
    : null;
  const withSuiPay = withSuiPayX402Accept(challenge, suipayChallenge?.offer ?? null);
  const paymentRequired = b64encode(JSON.stringify(withSuiPay.challenge));
  assertPaymentRequiredHeaderSize(paymentRequired);
  const challengeHeaders: Record<string, string> = {
    'PAYMENT-REQUIRED': paymentRequired,
    ...(suipayChallenge ? { 'WWW-Authenticate': suipayChallenge.wwwAuthenticate } : {}),
  };

  let body: unknown = {};
  try { body = await request.json(); } catch { body = {}; }
  const parsed = readInput(body, config.inputSchema);
  if (!parsed.ok) return json({ error: parsed.error }, 400);

  let authHeader = request.headers.get('authorization');
  if (decodeSuiPayProof(authHeader) === null) {
    const x402SuiPay = suiPayCredentialFromX402(request.headers.get('payment-signature'));
    if (x402SuiPay?.kind === 'error') return json({ ...withSuiPay.challenge, error: x402SuiPay.error }, 402, challengeHeaders);
    if (x402SuiPay?.kind === 'proof') authHeader = x402SuiPay.authorization;
  }
  const suiPayParsed = decodeSuiPayProof(authHeader);
  if (suiPayParsed !== null) {
    if (config.priceUsdcMicros <= 0) return json({ ...withSuiPay.challenge, error: 'This name does not accept USDC' }, 402, challengeHeaders);
    if ('error' in suiPayParsed) return json({ ...withSuiPay.challenge, error: suiPayParsed.error }, 402, challengeHeaders);
    const auth = await resolveWeb4Auth(request.headers, authHeader ?? '', deps.resolveName, deps.now?.());
    if (!auth.ok) return json({ error: auth.error }, auth.status);
    {
      const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
      const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
        agentPalias: auth.auth.verifiedHandle, agentKeyId: auth.auth.verifiedAddress,
        asset: 'USDC', amount: String(config.priceUsdcMicros), payee: `${label}.passki.eth`, category: 'call',
      });
      if (denied) return denied;
    }
    let paidInfo: { digest: string; paid: bigint; payer: string } | null = null;
    const verified = await verifySuiPayPayment(
      authHeader,
      {
        payTo,
        amount: BigInt(config.priceUsdcMicros),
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
          paidInfo = { digest, paid: check.paid, payer: check.payer };
          return deps.store.claim(label, digest);
        },
      },
    );
    if (!verified.ok) {
      if (verified.status === 409) return json({ error: 'This payment was already used for a call' }, 409);
      if (verified.status === 503) return json({ error: verified.error }, 503);
      return json({ ...withSuiPay.challenge, error: verified.error }, 402, challengeHeaders);
    }
    return finishPaid(request, label, config, payTo, parsed.value, {
      digest: verified.digest,
      paid: verified.paid,
      payer: verified.payer,
      asset: SUIPAY_USDC['sui:mainnet'],
      network: 'sui:mainnet',
      agentName: auth.auth.verifiedHandle,
    }, env, deps, true);
  }

  const paymentHeader = request.headers.get('payment-signature') || request.headers.get('x-payment');
  const payment = decodeLicensePayment(paymentHeader, 'mainnet');
  if (!payment) return json(withSuiPay.challenge, 402, challengeHeaders);
  if ('error' in payment) return json({ ...withSuiPay.challenge, error: payment.error }, 402, challengeHeaders);
  if (config.priceMist <= 0) return json({ ...withSuiPay.challenge, error: 'This name does not accept SUI' }, 402, challengeHeaders);

  const auth = await resolveWeb4Auth(request.headers, paymentHeader ?? '', deps.resolveName, deps.now?.());
  if (!auth.ok) return json({ error: auth.error }, auth.status);
  {
    const { enforceSignedAgentPayment } = await import('./spend-mandate.js');
    const denied = await enforceSignedAgentPayment(deps.mandates ?? null, {
      agentPalias: auth.auth.verifiedHandle, agentKeyId: auth.auth.verifiedAddress,
      asset: 'SUI', amount: String(config.priceMist), payee: `${label}.passki.eth`, category: 'call',
    });
    if (denied) return denied;
  }

  let tx: SuiTxFacts | null;
  try {
    tx = await (deps.fetchTx ?? ((d) => fetchSuiTxFacts(d)))(payment.digest);
  } catch {
    return json({ error: 'Could not reach Sui mainnet to check the payment; retry' }, 503);
  }
  if (!tx) return json({ ...withSuiPay.challenge, error: 'Transaction not found yet; retry in a few seconds' }, 402);
  const check = checkLicensePayment(tx, {
    payTo,
    asset: LICENSE_ASSET,
    amount: BigInt(config.priceMist),
    sender: auth.auth.verifiedAddress,
    now: deps.now?.(),
  });
  if (!check.ok) return json({ ...withSuiPay.challenge, error: check.error }, 402);

  return finishPaid(request, label, config, payTo, parsed.value, {
    digest: payment.digest,
    paid: check.paid,
    payer: tx.sender ? normalizeSuiAddress(tx.sender) : '',
    asset: LICENSE_ASSET,
    network: 'sui:mainnet',
    agentName: auth.auth.verifiedHandle,
  }, env, deps);
}

export async function handleCallChallenge(rawName: string, deps: CallableDeps): Promise<Response> {
  const label = normalizeCallableLabel(rawName);
  if (!label) return json({ error: 'invalid name' }, 400);
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const now = deps.now?.() ?? Date.now();
  await deps.store.issueNonce(label, nonce, now + 10 * 60_000);
  return json({ nonce, domain: 'passki.xyz', name: `${label}.passki.eth`, expiresAt: new Date(now + 10 * 60_000).toISOString() });
}

export async function handleCallableConfigGet(_request: Request, rawName: string, _env: CallableEnv, deps: CallableDeps): Promise<Response> {
  const label = normalizeCallableLabel(rawName);
  if (!label) return json({ error: 'invalid name' }, 400);
  const config = await loadConfig(label, deps.store);
  if (!config) return json({ error: 'This name is not callable' }, 404);
  return json({ ...publicCallableSchema(label, config), enabled: config.enabled });
}

export async function handleCallableConfigPut(request: Request, rawName: string, _env: CallableEnv, deps: CallableDeps): Promise<Response> {
  const label = normalizeCallableLabel(rawName);
  if (!label) return json({ error: 'invalid name' }, 400);
  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body.message !== 'string' || typeof body.signature !== 'string' || typeof body.nonce !== 'string') {
    return json({ error: 'passkey login message, signature and nonce are required' }, 401);
  }
  const now = deps.now?.() ?? Date.now();
  const login = await verifyPasskiLogin(
    { message: body.message, signature: body.signature, domain: 'passki.xyz', nonce: body.nonce },
    async (l) => deps.resolveName(l),
    now,
  );
  if (!login.ok) return json({ error: login.error }, 401);
  if (login.name !== `${label}.passki.eth`) return json({ error: 'login name does not match this callable name' }, 403);
  if (!(await deps.store.consumeNonce(label, body.nonce, now))) return json({ error: 'nonce is missing or expired' }, 401);

  if (body.config && typeof body.config === 'object' && (body.config as { handler?: string }).handler === 'forward') {
    const { assertPublicHttpsUrl } = await import('./callable-ssrf.js');
    const checked = await assertPublicHttpsUrl((body.config as { forwardUrl?: unknown }).forwardUrl);
    if (!checked.ok) return json({ error: checked.error }, 400);
  }
  const parsed = parseCallableConfig(body.config);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  await deps.store.putConfig(label, parsed.config);
  return json({ ok: true, ...publicCallableSchema(label, parsed.config) });
}

export async function callableStoreFromEnv(env: CallableEnv): Promise<CallableStore | null> {
  if (!env.PASSKI_CALLABLE_NAME) return memoryFallbackStore();
  const ns = env.PASSKI_CALLABLE_NAME;
  const agent = async (name: string) => (await import('agents')).getAgentByName(ns, name);
  return {
    async getConfig(label) { return (await agent(label)).getConfig(); },
    async putConfig(label, config) {
      const dob = await agent(label);
      await dob.putConfig(config);
      const index = await agent(CALLABLE_INDEX_NAME);
      if (config.enabled) await index.indexUpsert(label, summarizeCallable(label, config));
      else await index.indexRemove(label);
    },
    async claim(label, digest) { return (await agent(label)).claim(digest); },
    async issueNonce(label, nonce, exp) { await (await agent(label)).issueNonce(nonce, exp); },
    async consumeNonce(label, nonce, now) { return (await agent(label)).consumeNonce(nonce, now); },
    async listEnabled() {
      const rows = await (await agent(CALLABLE_INDEX_NAME)).indexList() as Array<{ label?: string }>;
      return rows.map((r) => r.label).filter((l): l is string => typeof l === 'string');
    },
  };
}

/** In-memory store used when the Durable Object binding is absent (tests / first boot). */
const fallback = (() => {
  const configs = new Map<string, CallableNameConfig>();
  const claimed = new Set<string>();
  const nonces = new Map<string, number>();
  const store: CallableStore = {
    async getConfig(label) { return configs.get(label) ?? null; },
    async putConfig(label, config) { configs.set(label, config); },
    async claim(label, digest) {
      const key = label + ':' + digest;
      if (claimed.has(key)) return false;
      claimed.add(key);
      return true;
    },
    async issueNonce(label, nonce, exp) { nonces.set(label + ':' + nonce, exp); },
    async consumeNonce(label, nonce, now) {
      const exp = nonces.get(label + ':' + nonce);
      if (exp == null || exp < now) return false;
      nonces.delete(label + ':' + nonce);
      return true;
    },
    async listEnabled() {
      return [...configs.entries()].filter(([, c]) => c.enabled).map(([label]) => label);
    },
  };
  return store;
})();

function memoryFallbackStore(): CallableStore {
  return fallback;
}
