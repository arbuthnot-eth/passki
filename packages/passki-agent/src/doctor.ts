/**
 * passki-agent doctor: a zero-secret, read-only, one-command live verification scorecard for the Passki
 * agentic commerce stack (CLI "passki-agent doctor", SDK runAgentDoctor, MCP "passki_doctor").
 *
 * Every check is read-only: nothing is signed with a saved key, nothing is paid, and no secret key material is
 * read into any HTTP request. The local agent audit only stats the key file (mode bits) and summarizes the
 * local $0 receipt queue. User-supplied API bases, paliases and probe paths are validated and rebuilt before
 * they reach an outbound URL (see outbound-safe.ts), and remote error bodies are never echoed or written.
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent } from './index.js';
import { requireHttpApiBase, sanitizeAgentLabel } from './outbound-safe.js';
import { fetchSuiUsdPrice, formatUsd, usdAssetKind, usdcBaseUnitsToUsd, suiMistToUsd, resetSuiUsdPriceCache } from './usd.js';
import {
  quoteWalrusUploadRelayTip,
  signAgentReceipt,
  verifyAgentReceipt,
  type AgentPaymentReceipt,
} from './walrus-receipts.js';
import { receiptQueueStatus } from './receipt-batch.js';
import { decodeX402Header } from './x402.js';
import { readSuiPayChallenge, type SuiPayOffer } from './suipay.js';
import { webBotAuthSelfTest } from './web-bot-auth.js';

/**
 * Fallback price reader for a SuiPay MPP challenge whose package is not the live mainnet package
 * (e.g. a staging API): extracts only amount + currency from the base64url request blob for $ display.
 */
function decodeSuiPayRequestAmount(header: string | null): SuiPayOffer | null {
  const m = header && /request="([A-Za-z0-9_-]+)"/.exec(header);
  if (!m || !/(^|,)\s*Payment\s/i.test(header!)) return null;
  try {
    const body = JSON.parse(Buffer.from(m[1]!, 'base64url').toString('utf8')) as { amount?: unknown; currency?: unknown };
    if (typeof body.amount !== 'string' || !/^\d+$/.test(body.amount) || typeof body.currency !== 'string') return null;
    return { amount: body.amount, asset: body.currency } as SuiPayOffer;
  } catch {
    return null;
  }
}

export type DoctorStatus = 'pass' | 'warn' | 'fail';

export type DoctorCheckId =
  | 'ml_dsa_65_self_test'
  | 'web_bot_auth_self_test'
  | 'passki_api_health'
  | 'http_402_dual_challenge'
  | 'usd_price_feed'
  | 'walrus_mainnet_relay'
  | 'local_agent_audit'
  | 'fips_204_algorithm';

export interface DoctorCheck {
  id: DoctorCheckId;
  title: string;
  status: DoctorStatus;
  latencyMs: number;
  summary: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  tool: 'passki-agent doctor';
  version: 1;
  /** Overall: fail if any check failed, warn if any check warned, otherwise pass. */
  status: DoctorStatus;
  ok: boolean;
  generatedAt: string;
  durationMs: number;
  api: string;
  palias: string;
  readOnly: true;
  zeroSecret: true;
  counts: { pass: number; warn: number; fail: number };
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  /** Passki API base (default https://passki.xyz). Must be http(s). */
  api?: string;
  /** Palias label (or <label>.passki.eth) whose live ML-DSA-65 binding is checked. Default juno-agent. */
  palias?: string;
  /** Path on the API base that should answer HTTP 402 with both challenges. Default /api/license/brando/ep-1-notes. */
  probePath?: string;
  /** When set, also audit this local agent (key file mode via stat only, plus the $0 receipt queue). */
  agentName?: string;
  /** Directory holding <agent>.json key files (default PASSKI_AGENT_DIR or ~/.passki/agents). */
  keyDir?: string;
  /** Receipt queue root override (default PASSKI_RECEIPT_QUEUE_DIR or ~/.passki/receipts). */
  queueDir?: string;
  /** Walrus upload relay URL (default Mysten mainnet relay). */
  relayUrl?: string;
  /** Injectable fetch (tests run offline). */
  fetch?: typeof fetch;
  /** Per-request timeout in ms (default 8000). */
  timeoutMs?: number;
  now?: () => Date;
}

export const DOCTOR_DEFAULT_API = 'https://passki.xyz';
export const DOCTOR_DEFAULT_PALIAS = 'juno-agent';
export const DOCTOR_DEFAULT_PROBE_PATH = '/api/license/brando/ep-1-notes';
const DOCTOR_BATCH_RECEIPTS = 1000;
const DOCTOR_RECEIPT_BYTES = 2048;

const PROBE_PATH_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/-_.';
const PROBE_PATH_RE = /^\/[A-Za-z0-9/_.-]{0,200}$/;

/** Validate a probe path (absolute path on the API origin, no query/fragment/dot segments) and rebuild it from an allowlist. */
export function sanitizeDoctorProbePath(path: unknown): string {
  if (typeof path !== 'string' || !PROBE_PATH_RE.test(path) || path.includes('..') || path.startsWith('//')) {
    throw new Error('probe path must be an absolute path like /api/license/brando/ep-1-notes');
  }
  let safe = '';
  for (let i = 0; i < path.length; i++) {
    const idx = PROBE_PATH_ALPHABET.indexOf(path.charAt(i));
    if (idx < 0) throw new Error('probe path contains an unsupported character');
    safe += PROBE_PATH_ALPHABET.charAt(idx);
  }
  return safe;
}

/** Normalize a palias option ("juno-agent", "@juno-agent", "juno-agent.passki.eth") to a safe bare label. */
export function sanitizeDoctorPalias(palias: unknown): string {
  const raw = typeof palias === 'string' ? palias.trim().toLowerCase().replace(/^@+/, '').replace(/\.passki\.eth$/, '') : '';
  const label = sanitizeAgentLabel(raw);
  if (!label) throw new Error('palias must be a .passki.eth label (a-z, 0-9, inner hyphens)');
  return label;
}

function apiBase(api: unknown): string {
  let base = requireHttpApiBase(api, 'API base');
  // Linear trailing-slash trim (no regex backtracking; CodeQL js/polynomial-redos).
  let end = base.length;
  while (end > 0 && base.charAt(end - 1) === '/') end--;
  base = base.slice(0, end);
  const u = new URL(base);
  if (u.username || u.password || u.search || u.hash) throw new Error('API base must not contain credentials, a query or a fragment');
  return base;
}

function withTimeout(f: typeof fetch, timeoutMs: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await f(input, { ...(init ?? {}), signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

async function timed(id: DoctorCheckId, title: string, fn: () => Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>>): Promise<DoctorCheck> {
  const t0 = performance.now();
  let r: Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>;
  try {
    r = await fn();
  } catch (e) {
    r = { status: 'fail', summary: errText(e) };
  }
  return { id, title, ...r, latencyMs: Math.round(performance.now() - t0) };
}

// 1. ML-DSA-65 self test (offline, ephemeral key, $0, no disk writes)
async function checkMlDsa(): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const agent = PasskiAgent.generate();
  const receipt: AgentPaymentReceipt = {
    version: 1,
    protocol: 'x402',
    palias: '',
    agentAddress: agent.address,
    scheme: 'ml-dsa-65',
    timestamp: new Date().toISOString(),
    url: 'https://passki.xyz/api/license/brando/ep-1-notes',
    method: 'GET',
    challenge: { doctor: 'self-test' },
    paymentReceipt: null,
    txDigest: 'doctor-self-test',
    amount: '10000',
    asset: 'USDC',
    recipient: '0x' + '0'.repeat(64),
  };
  const env = await signAgentReceipt(receipt, agent);
  const v = await verifyAgentReceipt(env);
  // Tamper check: a modified receipt must be rejected.
  const tampered = { ...env, receipt: { ...env.receipt, amount: '99999' } };
  const tv = await verifyAgentReceipt(tampered);
  if (!v.ok) return { status: 'fail', summary: 'ephemeral ML-DSA-65 receipt failed verification: ' + v.errors.join('; '), details: { errors: v.errors } };
  if (tv.ok) return { status: 'fail', summary: 'tampered receipt was accepted; verification is not enforcing the hash/signature' };
  return {
    status: 'pass',
    summary: 'ephemeral ML-DSA-65 keypair signed a receipt; SHA-256 hash + signature verified, tampered copy rejected ($0, no disk writes)',
    details: { signerAddress: v.signerAddress, receiptHash: v.receiptHash, tamperRejected: true, signatureBytes: 3309 },
  };
}

async function checkWebBotAuth(): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const r = await webBotAuthSelfTest();
  if (!r.ok) return { status: 'fail', summary: 'Web Bot Auth Ed25519 sign/verify self-test failed', details: r };
  return { status: 'pass', summary: 'RFC 9421 Web Bot Auth Ed25519 sign + verify; tamper and expiry rejected', details: r };
}

// 1b. NIST FIPS 204 ML-DSA-65 algorithm metadata from /api/kya/jwks/:palias
async function checkFips204(api: string, label: string, f: typeof fetch): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const res = await f(api + '/api/kya/jwks/' + label, { headers: { accept: 'application/json' }, cache: 'no-store' } as RequestInit);
  const data = (res.ok || res.status === 404 ? await res.json().catch(() => null) : null) as
    | { bound?: boolean; algorithmStandard?: { standard?: string; alg?: string; securityLevel?: string }; keys?: Array<{ alg?: string; standard?: string; securityLevel?: string }> }
    | null;
  const key = data?.keys?.[0];
  const standard = data?.algorithmStandard?.standard ?? key?.standard ?? null;
  const alg = data?.algorithmStandard?.alg ?? key?.alg ?? null;
  const level = data?.algorithmStandard?.securityLevel ?? key?.securityLevel ?? null;
  const details = { jwksStatus: res.status, palias: label + '.passki.eth', standard, alg, securityLevel: level, bound: data?.bound ?? null };
  if (!data) return { status: 'fail', summary: 'GET /api/kya/jwks/' + label + ' returned HTTP ' + res.status, details };
  if (standard === 'NIST FIPS 204' && alg === 'ML-DSA-65' && level === 'NIST Level 3') {
    return { status: data.bound === false ? 'warn' : 'pass', summary: 'JWKS lists ML-DSA-65, the NIST FIPS 204 algorithm (security category 3)' + (data.bound === false ? ', but the palias has no bound PQ key' : ''), details };
  }
  return { status: 'warn', summary: 'JWKS does not advertise NIST FIPS 204 ML-DSA-65 (NIST Level 3) as its algorithm', details };
}

// 2. Passki API health + live palias PQ binding
async function checkApiHealth(api: string, label: string, f: typeof fetch): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const root = await f(api + '/', { method: 'GET', redirect: 'manual' });
  const rootOk = root.status === 200;
  const lookupUrl = api + '/api/pq/name/' + label;
  const res = await f(lookupUrl, { headers: { accept: 'application/json' }, cache: 'no-store' } as RequestInit);
  const data = (res.ok ? await res.json().catch(() => null) : null) as { ok?: boolean; name?: string; bound?: boolean; scheme?: string; pqAddress?: string | null } | null;
  const bound = !!(res.ok && data && data.ok && data.bound && typeof data.pqAddress === 'string' && /^0x[0-9a-fA-F]{64}$/.test(data.pqAddress));
  const schemeOk = !data?.scheme || data.scheme === 'ml-dsa-65';
  const details = { rootStatus: root.status, lookupStatus: res.status, palias: label + '.passki.eth', bound, scheme: data?.scheme ?? null, pqAddress: bound ? data!.pqAddress : null };
  if (!rootOk) return { status: 'fail', summary: 'GET ' + api + '/ returned HTTP ' + root.status + ' (expected 200)', details };
  if (!bound || !schemeOk) return { status: 'fail', summary: 'API healthy (HTTP 200) but ' + label + '.passki.eth has no live ML-DSA-65 binding (HTTP ' + res.status + ')', details };
  return { status: 'pass', summary: 'GET / HTTP 200; ' + label + '.passki.eth bound to ML-DSA-65 key ' + data!.pqAddress!.slice(0, 10) + '…' + data!.pqAddress!.slice(-6), details };
}

interface Quote { asset: string; amount: string; usd: number | null; formatted: string | null }

function quoteUsd(asset: string, amount: string, suiUsd: number | null): { usd: number | null; formatted: string | null } {
  if (!/^\d+$/.test(amount)) return { usd: null, formatted: null };
  const kind = usdAssetKind(asset);
  try {
    if (kind === 'USDC') { const u = usdcBaseUnitsToUsd(amount); return { usd: u, formatted: formatUsd(u) }; }
    if (kind === 'SUI' && suiUsd != null) { const u = suiMistToUsd(amount, suiUsd); return { usd: u, formatted: '~' + formatUsd(u) }; }
  } catch { /* unparseable */ }
  return { usd: null, formatted: null };
}

// 3. HTTP 402 dual challenge (x402 + SuiPay MPP)
async function checkDual402(api: string, probePath: string, f: typeof fetch, suiUsd: number | null): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const url = api + probePath;
  const res = await f(url, { method: 'GET', redirect: 'manual' });
  const x402Header = decodeX402Header(res.headers.get('payment-required'));
  const x402 = !!(x402Header && Array.isArray(x402Header.accepts) && x402Header.accepts.length > 0);
  const suiPayOffer = readSuiPayChallenge(res) ?? decodeSuiPayRequestAmount(res.headers.get('www-authenticate'));
  const mppHeader = res.headers.get('www-authenticate');
  const mpp = !!(mppHeader && /(^|,)\s*Payment\s/i.test(mppHeader));
  const quotes: Quote[] = [];
  if (x402) {
    for (const a of x402Header!.accepts as Array<Record<string, unknown>>) {
      const amount = a?.amount ?? a?.maxAmountRequired;
      if (typeof a?.asset !== 'string' || (typeof amount !== 'string' && typeof amount !== 'number')) continue;
      quotes.push({ asset: a.asset, amount: String(amount), ...quoteUsd(a.asset, String(amount), suiUsd) });
    }
  }
  if (suiPayOffer) quotes.push({ asset: 'SuiPay ' + suiPayOffer.asset, amount: suiPayOffer.amount, ...quoteUsd(suiPayOffer.asset, suiPayOffer.amount, suiUsd) });
  const details = { url, status: res.status, x402PaymentRequired: x402, suipayMpp: mpp, suiPayOfferDecoded: !!suiPayOffer, quotes };
  if (res.status !== 402) return { status: 'fail', summary: 'GET ' + probePath + ' returned HTTP ' + res.status + ' (expected 402)', details };
  if (!x402 || !mpp) {
    const missing = [!x402 ? 'PAYMENT-REQUIRED (x402)' : null, !mpp ? 'WWW-Authenticate: Payment (SuiPay MPP)' : null].filter(Boolean).join(' and ');
    return { status: 'fail', summary: 'HTTP 402 but missing ' + missing, details };
  }
  const prices = quotes.filter((q) => q.formatted).map((q) => q.formatted + (usdAssetKind(q.asset.replace(/^SuiPay /, '')) === 'USDC' ? ' USDC' : ' SUI') + (q.asset.startsWith('SuiPay') ? ' (SuiPay)' : ' (x402)'));
  return {
    status: 'pass',
    summary: 'HTTP 402 with both x402 PAYMENT-REQUIRED and SuiPay MPP WWW-Authenticate' + (prices.length ? '; quoted ' + prices.join(', ') : '') + (suiPayOffer ? '' : '; SuiPay price not parseable'),
    details,
  };
}

// 4. SUI/USD price feed
async function checkPriceFeed(f: typeof fetch): Promise<{ check: Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>; price: number | null }> {
  const price = await fetchSuiUsdPrice(f);
  if (price == null) return { price, check: { status: 'warn', summary: 'SUI/USD spot price unavailable; SUI $ amounts and USD caps on SUI payments fail closed' } };
  return { price, check: { status: 'pass', summary: 'live SUI/USD spot $' + price + ' per SUI (Coinbase)', details: { suiUsdPrice: price } } };
}

// 5. Walrus mainnet upload relay
async function checkWalrusRelay(f: typeof fetch, relayUrl: string | undefined, suiUsd: number | null): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  try {
    const q = await quoteWalrusUploadRelayTip(DOCTOR_RECEIPT_BYTES, { ...(relayUrl ? { relayUrl } : {}), receiptCount: DOCTOR_BATCH_RECEIPTS, suiUsdPrice: suiUsd, fetch: f });
    const details = {
      relayUrl: q.relayUrl,
      tipConfigKind: q.tipConfig.kind,
      unencodedBytes: q.unencodedBytes,
      encodedBytes: q.encodedBytes,
      tipMist: q.tipMist.toString(),
      tipUsd: q.tipUsd,
      tipUsdFormatted: q.tipUsdFormatted,
      receiptCount: DOCTOR_BATCH_RECEIPTS,
      tipUsdPerReceipt: q.tipUsdPerReceipt ?? null,
      tipUsdPerReceiptFormatted: q.tipUsdPerReceiptFormatted ?? null,
    };
    if (q.tipUsd == null) return { status: 'warn', summary: 'relay reachable (' + q.tipConfig.kind + ') but tip could not be priced in $: ' + q.tipUsdFormatted, details };
    return {
      status: 'pass',
      summary: 'relay tip for a 2 KB receipt (~64 MiB RedStuff floor): ' + q.tipUsdFormatted + ' standalone, ' + (q.tipUsdPerReceiptFormatted ?? 'n/a') + ' in a ' + DOCTOR_BATCH_RECEIPTS + '-receipt batch',
      details,
    };
  } catch (e) {
    return { status: 'warn', summary: 'Walrus upload relay unavailable: ' + errText(e) + ' (degraded; local $0 receipt queueing still works)' };
  }
}

// 6. Local agent audit (stat only; never reads key bytes)
function defaultKeyDir(): string {
  const env = typeof process !== 'undefined' ? process.env?.PASSKI_AGENT_DIR?.trim() : undefined;
  return env || join(homedir(), '.passki', 'agents');
}

async function checkLocalAgent(agentName: string, keyDir: string | undefined, queueDir: string | undefined, suiUsd: number | null): Promise<Omit<DoctorCheck, 'id' | 'title' | 'latencyMs'>> {
  const label = sanitizeAgentLabel(agentName.trim().toLowerCase().replace(/^@+/, '').replace(/\.(passki|whelm|waap)\.eth$/, ''));
  if (!label) return { status: 'fail', summary: 'invalid local agent name' };
  const keyPath = join(keyDir ?? defaultKeyDir(), label + '.json');
  let mode: number | null = null;
  let exists = false;
  try {
    const st = statSync(keyPath);
    exists = st.isFile();
    mode = st.mode & 0o777;
  } catch { exists = false; }
  const queue = await receiptQueueStatus(label, { ...(queueDir ? { queueDir } : {}), suiUsdPrice: suiUsd });
  const posix = process.platform !== 'win32';
  const modeOctal = mode == null ? null : '0' + mode.toString(8);
  const details = { agent: label, keyFileExists: exists, keyFileMode: modeOctal, pendingReceipts: queue.pendingCount, queuedUsd: queue.totalAmountUsd, queuedUsdFormatted: queue.totalAmountUsdFormatted, pendingBytes: queue.pendingBytes };
  const q = queue.pendingCount + ' pending $0-queued receipt' + (queue.pendingCount === 1 ? '' : 's') + ' (' + queue.totalAmountUsdFormatted + ' queued)';
  if (!exists) return { status: 'fail', summary: 'no local key file for ' + label + '; ' + q, details };
  if (posix && mode !== 0o600) return { status: 'warn', summary: 'key file mode ' + modeOctal + ' (expected 0600; run chmod 600); ' + q, details };
  return { status: 'pass', summary: 'key file present' + (posix ? ' with mode 0600' : '') + '; ' + q, details };
}

/** Run the read-only live scorecard. Throws only for invalid options (bad API base, palias or probe path), before any request. */
export async function runAgentDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const api = apiBase(opts.api ?? DOCTOR_DEFAULT_API);
  const label = sanitizeDoctorPalias(opts.palias ?? DOCTOR_DEFAULT_PALIAS);
  const probePath = sanitizeDoctorProbePath(opts.probePath ?? DOCTOR_DEFAULT_PROBE_PATH);
  if (opts.relayUrl !== undefined) requireHttpApiBase(opts.relayUrl, 'Walrus upload relay URL');
  const timeoutMs = opts.timeoutMs ?? 8000;
  const f = withTimeout(opts.fetch ?? fetch, timeoutMs);
  const now = opts.now ?? (() => new Date());
  const started = performance.now();
  const generatedAt = now().toISOString();

  // Fresh price for this run (the feed is cached 60 s process-wide).
  if (opts.fetch) resetSuiUsdPriceCache();

  const checks: DoctorCheck[] = [];
  const priceRef: { price: number | null } = { price: null };
  const [ml, bot, health, fips, price] = await Promise.all([
    timed('ml_dsa_65_self_test', 'ML-DSA-65 receipt self-test', checkMlDsa),
    timed('web_bot_auth_self_test', 'Web Bot Auth Ed25519 self-test', checkWebBotAuth),
    timed('passki_api_health', 'Passki API + palias PQ binding', () => checkApiHealth(api, label, f)),
    timed('fips_204_algorithm', 'FIPS 204 algorithm (ML-DSA-65)', () => checkFips204(api, label, f)),
    timed('usd_price_feed', 'SUI/USD price feed', async () => { const r = await checkPriceFeed(f); priceRef.price = r.price; return r.check; }),
  ]);
  const suiUsd = priceRef.price;
  const [dual, relay] = await Promise.all([
    timed('http_402_dual_challenge', 'HTTP 402 dual challenge (x402 + SuiPay)', () => checkDual402(api, probePath, f, suiUsd)),
    timed('walrus_mainnet_relay', 'Walrus mainnet upload relay', () => checkWalrusRelay(f, opts.relayUrl, suiUsd)),
  ]);
  checks.push(ml, bot, health, fips, dual, price, relay);
  if (opts.agentName !== undefined && opts.agentName !== '') {
    checks.push(await timed('local_agent_audit', 'Local agent audit', () => checkLocalAgent(opts.agentName!, opts.keyDir, opts.queueDir, suiUsd)));
  }
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.status]++;
  const status: DoctorStatus = counts.fail ? 'fail' : counts.warn ? 'warn' : 'pass';
  return {
    tool: 'passki-agent doctor',
    version: 1,
    status,
    ok: status !== 'fail',
    generatedAt,
    durationMs: Math.round(performance.now() - started),
    api,
    palias: label + '.passki.eth',
    readOnly: true,
    zeroSecret: true,
    counts,
    checks,
  };
}

/** Human-readable terminal scorecard. */
export function formatDoctorReport(report: DoctorReport): string {
  const tag = (s: DoctorStatus) => (s === 'pass' ? 'PASS' : s === 'warn' ? 'WARN' : 'FAIL');
  const lines: string[] = [];
  lines.push('passki-agent doctor — read-only live scorecard (' + report.api + ', palias ' + report.palias + ')');
  lines.push('');
  for (const c of report.checks) {
    lines.push('  [' + tag(c.status) + '] ' + c.id.padEnd(24) + String(c.latencyMs).padStart(6) + ' ms  ' + c.title);
    lines.push('         ' + c.summary);
  }
  lines.push('');
  lines.push('  ' + tag(report.status) + ': ' + report.counts.pass + ' passed, ' + report.counts.warn + ' warned, ' + report.counts.fail + ' failed in ' + report.durationMs + ' ms (no payments, no secrets used)');
  return lines.join('\n') + '\n';
}
