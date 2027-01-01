/**
 * Verified-human retention receipts.
 *
 * A creator (passkey-authenticated .passki.eth name owner) registers a series of
 * ordered episodes. A viewer signs in with a passkey and attests they watched
 * episode N past a minimum-watch threshold. One counted view per palias per
 * episode. Retention is unique verified viewers of Ep N who also watched Ep N+1.
 * Ranking uses the Wilson lower bound so tiny samples cannot win.
 *
 * Stats snapshots are ML-DSA-65 signed receipts (same envelope as Walrus payment
 * receipts) and can be mirrored to Walrus with the existing publisher.
 *
 * Storage reuses PASSKI_X402_HUB on the "shows-retention" instance. No new binding.
 * Public APIs expose palias only on the attesting viewer's own response.
 */
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { splitLoginName } from '../passki-login-message.js';
import {
  mlDsa65PublicKeyToSuiAddress,
  parseMlDsa65SerializedSignature,
  verifySuiPersonalMessageMlDsa65,
} from '../sui-pq.js';
import { verifyPasskiLogin, type NameAddressResolver } from './passki-login.js';
import {
  LICENSE_ASSET,
  LICENSE_NETS,
  buildLicenseChallenge,
  checkLicensePayment,
  decodeLicensePayment,
  fetchSuiTxFacts,
  licenseNet,
  type LicenseItem,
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
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../suipay.js';
import type { SeriesEpisode, SeriesRecord, ShowsStore, ViewRecord } from './shows-retention-store.js';

export { createMemoryShowsStore, SqlShowsStore } from './shows-retention-store.js';
export type { ShowsStore, SeriesRecord, SeriesEpisode } from './shows-retention-store.js';

export const MIN_WATCH_PERCENT = 70;
export const VIEW_RATE_LIMIT = 10;
export const VIEW_RATE_WINDOW_MS = 60 * 60 * 1000;
export const RETENTION_RECEIPT_SIGNING_PREFIX = 'Passki Retention Stats Receipt v1\n';
export const RETENTION_RECEIPT_PROTOCOL = 'retention' as const;
const PASSKEY_SCHEMES = new Set(['passkey', 'ml-dsa-65']);
const ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const TITLE_MAX = 120;
const MEDIA_MAX = 500;
const MAX_EPISODES = 24;
const MAX_BODY = 64 * 1024;
const SUI_ADDR = /^0x[0-9a-f]{64}$/;

export const DEMO_SERIES: SeriesRecord = {
  id: 'passki-returns',
  creator: 'brando.passki.eth',
  title: 'Come back for episode 2',
  createdAt: Date.parse('2027-01-01T00:00:00.000Z'),
  episodes: [
    { id: 'ep1', title: 'Bots can fake a first view', index: 1, mediaUrl: 'https://passki.xyz/manifesto', minWatchPercent: MIN_WATCH_PERCENT, gate: null },
    { id: 'ep2', title: 'A real person came back', index: 2, mediaUrl: 'https://passki.xyz/developers', minWatchPercent: MIN_WATCH_PERCENT, gate: { priceMist: 10_000_000, priceUsdcMicros: 10_000 } },
    { id: 'ep3', title: 'Receipts anyone can audit', index: 3, mediaUrl: 'https://passki.xyz/pay-per-use', minWatchPercent: MIN_WATCH_PERCENT, gate: null },
  ],
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, payment-signature, x-payment',
  'access-control-expose-headers': 'payment-required, payment-response, www-authenticate, payment-receipt',
};

export interface RetentionStatsSnapshot {
  version: 1;
  seriesId: string;
  creator: string;
  title: string;
  minWatchPercent: number;
  episodes: Array<{ id: string; title: string; index: number; uniqueViewers: number; paidViewers: number }>;
  returns: Array<{
    from: string;
    to: string;
    fromViewers: number;
    returned: number;
    paidReturned: number;
    rate: number;
    wilsonLower: number;
  }>;
  score: number;
}

export interface RetentionReceipt {
  version: 1;
  protocol: 'retention';
  palias: string;
  agentAddress: string;
  scheme: 'ml-dsa-65';
  timestamp: string;
  url: string;
  method: string;
  seriesId: string;
  snapshotHash: string;
  stats: RetentionStatsSnapshot;
}

export interface ShowsDeps {
  store: ShowsStore | null;
  resolveName: NameAddressResolver | ((label: string) => Promise<string[]>);
  consumeNonce: (nonce: string, palias: string) => Promise<boolean>;
  lookupPq: (label: string) => Promise<{ claimed: boolean; pqAddress: string | null }>;
  now?: () => number;
  fetchTx?: (digest: string) => Promise<SuiTxFacts | null>;
  fetchSuiPayTx?: (digest: string) => Promise<SuiPayTxFacts | null>;
  licenseNetwork?: string;
  walrusPublisherUrl?: string;
  walrusPublisherToken?: string;
  fetch?: typeof fetch;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canon(value, '$'));
}
function canon(v: unknown, path: string): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number at ' + path);
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => (x === undefined || typeof x === 'function' ? null : canon(x, path + '[' + i + ']')));
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      const x = o[k];
      if (x === undefined || typeof x === 'function' || typeof x === 'symbol') continue;
      Object.defineProperty(out, k, { value: canon(x, path + '.' + k), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  if (v === undefined) return null;
  throw new Error('canonicalJson: unsupported ' + typeof v + ' at ' + path);
}

export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Wilson score interval lower bound (z = 1.96). Empty samples score 0. */
export function wilsonLowerBound(successes: number, n: number, z = 1.96): number {
  if (!Number.isFinite(successes) || !Number.isFinite(n) || n <= 0 || successes < 0) return 0;
  const k = Math.min(successes, n);
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
  return Math.max(0, (centre - margin) / denom);
}

export function computeRetentionStats(input: {
  seriesId: string;
  creator: string;
  title: string;
  episodes: Array<{ id: string; title: string; index: number }>;
  views: Array<{ episodeId: string; palias: string; paid: boolean }>;
}): RetentionStatsSnapshot {
  const byEp = new Map<string, Map<string, boolean>>();
  for (const ep of input.episodes) byEp.set(ep.id, new Map());
  for (const v of input.views) {
    const m = byEp.get(v.episodeId);
    if (!m) continue;
    m.set(v.palias, (m.get(v.palias) ?? false) || v.paid);
  }
  const episodes = input.episodes.map((ep) => {
    const m = byEp.get(ep.id) ?? new Map();
    let paidViewers = 0;
    for (const paid of m.values()) if (paid) paidViewers++;
    return { id: ep.id, title: ep.title, index: ep.index, uniqueViewers: m.size, paidViewers };
  });
  const returns: RetentionStatsSnapshot['returns'] = [];
  for (let i = 0; i < input.episodes.length - 1; i++) {
    const from = input.episodes[i]!;
    const to = input.episodes[i + 1]!;
    const a = byEp.get(from.id) ?? new Map();
    const b = byEp.get(to.id) ?? new Map();
    let returned = 0;
    let paidReturned = 0;
    for (const palias of a.keys()) {
      if (!b.has(palias)) continue;
      returned++;
      if (b.get(palias)) paidReturned++;
    }
    const fromViewers = a.size;
    returns.push({
      from: from.id,
      to: to.id,
      fromViewers,
      returned,
      paidReturned,
      rate: fromViewers === 0 ? 0 : returned / fromViewers,
      wilsonLower: wilsonLowerBound(returned, fromViewers),
    });
  }
  return {
    version: 1,
    seriesId: input.seriesId,
    creator: input.creator,
    title: input.title,
    minWatchPercent: MIN_WATCH_PERCENT,
    episodes,
    returns,
    score: returns[0]?.wilsonLower ?? 0,
  };
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...extra },
  });
}

function sanitizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return ID_RE.test(v) ? v : null;
}

function sanitizeTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v || v.length > TITLE_MAX) return null;
  if (/[\u0000-\u001f]/.test(v)) return null;
  return v;
}

function sanitizeMediaUrl(raw: unknown): string | null | undefined {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > MEDIA_MAX) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return undefined;
    if (u.username || u.password) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

function publicSeries(s: SeriesRecord) {
  return {
    id: s.id,
    creator: s.creator,
    title: s.title,
    createdAt: s.createdAt,
    episodes: s.episodes.map((e) => ({
      id: e.id,
      title: e.title,
      index: e.index,
      mediaUrl: e.mediaUrl,
      minWatchPercent: e.minWatchPercent,
      gated: !!e.gate,
      ...(e.gate ? { priceMist: e.gate.priceMist, priceUsdcMicros: e.gate.priceUsdcMicros } : {}),
    })),
  };
}

async function readJson(req: Request): Promise<unknown | null> {
  const declared = req.headers.get('content-length');
  if (declared && /^\d{1,12}$/.test(declared) && Number(declared) > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  if (!text) return {};
  try { return JSON.parse(text); } catch { return null; }
}

async function requirePasskeyLogin(
  login: unknown,
  deps: ShowsDeps,
  expectDomain?: string,
): Promise<{ ok: true; palias: string; label: string; address: string; scheme: string } | { ok: false; status: number; error: string }> {
  if (!login || typeof login !== 'object' || Array.isArray(login)) return { ok: false, status: 401, error: 'Passkey sign-in is required' };
  const body = login as Record<string, unknown>;
  const resolve: NameAddressResolver = async (label, parent) => {
    const r = deps.resolveName as NameAddressResolver;
    if (r.length >= 2) return r(label, parent);
    return (deps.resolveName as (label: string) => Promise<string[]>)(label);
  };
  const result = await verifyPasskiLogin(
    { message: body.message, signature: body.signature, domain: body.domain, nonce: body.nonce },
    resolve,
    deps.now?.() ?? Date.now(),
  );
  if (!result.ok) return { ok: false, status: 401, error: result.error };
  if (!PASSKEY_SCHEMES.has(result.scheme)) return { ok: false, status: 401, error: 'Sign in with a passkey. Wallet logins are not counted as verified humans.' };
  if (expectDomain && result.domain !== expectDomain) return { ok: false, status: 401, error: 'Domain mismatch' };
  const split = splitLoginName(result.name);
  if (!split || split.parent !== 'passki.eth') return { ok: false, status: 401, error: 'A .passki.eth name is required' };
  const nonce = typeof body.nonce === 'string' ? body.nonce : result.nonce;
  const fresh = await deps.consumeNonce(nonce, result.name);
  if (!fresh) return { ok: false, status: 409, error: 'This sign-in nonce was already used' };
  return { ok: true, palias: result.name, label: split.label, address: result.address, scheme: result.scheme };
}

async function statsFor(store: ShowsStore, series: SeriesRecord): Promise<{ snapshot: RetentionStatsSnapshot; snapshotHash: string }> {
  const views = await store.listViews(series.id);
  const snapshot = computeRetentionStats({
    seriesId: series.id,
    creator: series.creator,
    title: series.title,
    episodes: series.episodes,
    views,
  });
  return { snapshot, snapshotHash: await sha256Hex(canonicalJson(snapshot)) };
}

function licenseItemFor(series: SeriesRecord, ep: SeriesEpisode): LicenseItem | null {
  if (!ep.gate) return null;
  const creator = series.creator.replace(/\.passki\.eth$/, '');
  return {
    creator,
    id: `${series.id}-${ep.id}`,
    title: `${series.title}: ${ep.title}`,
    kind: 'episode-notes',
    priceMist: ep.gate.priceMist,
    priceUsdcMicros: ep.gate.priceUsdcMicros,
    preview: ep.title,
    content: ep.mediaUrl ?? ep.title,
  };
}

async function creatorPayTo(label: string, deps: ShowsDeps): Promise<string | null> {
  const resolve = deps.resolveName as (label: string, parent?: string) => Promise<string[]>;
  const addrs = await resolve(label, 'passki.eth').catch(() => []);
  return addrs[0] ? normalizeSuiAddress(addrs[0]) : null;
}

async function mirrorToWalrus(deps: ShowsDeps, body: unknown): Promise<string | null> {
  let base = deps.walrusPublisherUrl?.trim() ?? '';
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!base) return null;
  let url: URL;
  try { url = new URL(base); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const f = deps.fetch ?? fetch;
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (deps.walrusPublisherToken?.trim()) headers.authorization = 'Bearer ' + deps.walrusPublisherToken.trim();
    const res = await f(base + '/v1/blobs?epochs=5', {
      method: 'PUT', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null) as { newlyCreated?: { blobObject?: { blobId?: unknown } }; alreadyCertified?: { blobId?: unknown } } | null;
    const id = j?.newlyCreated?.blobObject?.blobId ?? j?.alreadyCertified?.blobId;
    return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function fromBase64(s: string): Uint8Array | null {
  try {
    const raw = atob(s);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function verifyRetentionEnvelope(input: unknown): Promise<{ ok: true; receipt: RetentionReceipt; receiptHash: string; signerAddress: string; envelope: Record<string, unknown> } | { ok: false; error: string }> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'envelope must be an object' };
  const e = input as Record<string, unknown>;
  if (!e.receipt || typeof e.receipt !== 'object' || typeof e.receiptHash !== 'string' || typeof e.publicKey !== 'string' || typeof e.signature !== 'string') {
    return { ok: false, error: 'envelope must be { receipt, receiptHash, publicKey, signature }' };
  }
  const r = e.receipt as Record<string, unknown>;
  if (r.version !== 1 || r.protocol !== 'retention' || r.scheme !== 'ml-dsa-65') return { ok: false, error: 'receipt must be a v1 ML-DSA-65 retention receipt' };
  if (typeof r.palias !== 'string' || typeof r.agentAddress !== 'string' || !SUI_ADDR.test(r.agentAddress)) return { ok: false, error: 'receipt palias and agentAddress are required' };
  if (typeof r.timestamp !== 'string' || Number.isNaN(Date.parse(r.timestamp))) return { ok: false, error: 'timestamp must be ISO 8601' };
  if (typeof r.url !== 'string' || typeof r.method !== 'string' || typeof r.seriesId !== 'string' || typeof r.snapshotHash !== 'string') {
    return { ok: false, error: 'receipt is missing series fields' };
  }
  if (!r.stats || typeof r.stats !== 'object') return { ok: false, error: 'receipt.stats is required' };
  const receipt: RetentionReceipt = {
    version: 1,
    protocol: 'retention',
    palias: r.palias,
    agentAddress: r.agentAddress,
    scheme: 'ml-dsa-65',
    timestamp: r.timestamp,
    url: r.url,
    method: r.method,
    seriesId: r.seriesId,
    snapshotHash: r.snapshotHash,
    stats: r.stats as RetentionStatsSnapshot,
  };
  const computed = await sha256Hex(canonicalJson(receipt));
  if (computed !== e.receiptHash.toLowerCase() || e.receiptHash !== e.receiptHash.toLowerCase()) return { ok: false, error: 'receiptHash does not match the canonical receipt' };
  const statsHash = await sha256Hex(canonicalJson(receipt.stats));
  if (statsHash !== receipt.snapshotHash) return { ok: false, error: 'snapshotHash does not match receipt.stats' };
  const parsed = parseMlDsa65SerializedSignature(e.signature);
  if (!parsed) return { ok: false, error: 'signature is not a Sui ML-DSA-65 (0x07) serialized signature' };
  const pk = fromBase64(e.publicKey);
  if (!pk || pk.length !== parsed.publicKey.length || toBase64(pk) !== toBase64(parsed.publicKey)) return { ok: false, error: 'publicKey does not match the key inside the signature' };
  if (mlDsa65PublicKeyToSuiAddress(pk) !== parsed.address) return { ok: false, error: 'publicKey does not derive the signer address' };
  try {
    verifySuiPersonalMessageMlDsa65(new TextEncoder().encode(RETENTION_RECEIPT_SIGNING_PREFIX + canonicalJson(receipt)), e.signature, receipt.agentAddress);
  } catch {
    return { ok: false, error: 'signature invalid' };
  }
  if (parsed.address !== receipt.agentAddress) return { ok: false, error: 'signer address differs from receipt.agentAddress' };
  return { ok: true, receipt, receiptHash: computed, signerAddress: parsed.address, envelope: { receipt, receiptHash: computed, publicKey: e.publicKey, signature: e.signature } };
}

async function handleRegister(req: Request, deps: ShowsDeps, store: ShowsStore): Promise<Response> {
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'body must be JSON' }, 400);
  const b = body as Record<string, unknown>;
  const auth = await requirePasskeyLogin(b.login, deps);
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  const id = sanitizeId(b.id);
  const title = sanitizeTitle(b.title);
  if (!id || !title) return json({ ok: false, error: 'id and title are required' }, 400);
  if (!Array.isArray(b.episodes) || b.episodes.length < 1 || b.episodes.length > MAX_EPISODES) {
    return json({ ok: false, error: 'episodes must be a list of 1 to 24 items' }, 400);
  }
  const episodes: SeriesEpisode[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < b.episodes.length; i++) {
    const raw = b.episodes[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json({ ok: false, error: 'each episode must be an object' }, 400);
    const ep = raw as Record<string, unknown>;
    const eid = sanitizeId(ep.id);
    const etitle = sanitizeTitle(ep.title);
    const media = sanitizeMediaUrl(ep.mediaUrl);
    if (!eid || !etitle || media === undefined) return json({ ok: false, error: 'episode id, title, and optional https mediaUrl are required' }, 400);
    if (seen.has(eid)) return json({ ok: false, error: 'episode ids must be unique' }, 400);
    seen.add(eid);
    let gate: SeriesEpisode['gate'] = null;
    if (ep.gate != null) {
      if (typeof ep.gate !== 'object' || Array.isArray(ep.gate)) return json({ ok: false, error: 'gate must be an object' }, 400);
      const g = ep.gate as Record<string, unknown>;
      const priceMist = Number(g.priceMist);
      const priceUsdcMicros = g.priceUsdcMicros == null ? 0 : Number(g.priceUsdcMicros);
      if (!Number.isSafeInteger(priceMist) || priceMist <= 0 || !Number.isSafeInteger(priceUsdcMicros) || priceUsdcMicros < 0) {
        return json({ ok: false, error: 'gate.priceMist must be a positive integer' }, 400);
      }
      gate = { priceMist, priceUsdcMicros };
    }
    const minWatch = ep.minWatchPercent == null ? MIN_WATCH_PERCENT : Number(ep.minWatchPercent);
    if (!Number.isInteger(minWatch) || minWatch < MIN_WATCH_PERCENT || minWatch > 100) {
      return json({ ok: false, error: `minWatchPercent must be an integer from ${MIN_WATCH_PERCENT} to 100` }, 400);
    }
    episodes.push({ id: eid, title: etitle, index: i + 1, mediaUrl: media, minWatchPercent: minWatch, gate });
  }
  const series: SeriesRecord = {
    id, creator: auth.palias, title, createdAt: deps.now?.() ?? Date.now(), episodes,
  };
  const put = await store.putSeries(series);
  if (!put.inserted) return json({ ok: false, error: 'series id already exists' }, 409);
  return json({ ok: true, series: publicSeries(series) }, 201);
}

async function handleAttest(req: Request, seriesId: string, deps: ShowsDeps, store: ShowsStore): Promise<Response> {
  const series = await store.getSeries(seriesId);
  if (!series) return json({ ok: false, error: 'unknown series' }, 404);
  const body = await readJson(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ ok: false, error: 'body must be JSON' }, 400);
  const b = body as Record<string, unknown>;
  const episodeId = sanitizeId(b.episodeId);
  const ep = series.episodes.find((e) => e.id === episodeId);
  if (!ep) return json({ ok: false, error: 'unknown episode' }, 404);
  const watchPercent = Number(b.watchPercent);
  if (!Number.isFinite(watchPercent) || watchPercent < ep.minWatchPercent || watchPercent > 100) {
    return json({ ok: false, error: `watchPercent must be at least ${ep.minWatchPercent}` }, 400);
  }
  if (ep.gate) return json({ ok: false, error: 'this episode is gated; pay to unlock, which counts as a verified return' }, 402);
  const auth = await requirePasskeyLogin(b.login, deps);
  if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
  const allowed = await store.hitRate(auth.palias, deps.now?.() ?? Date.now(), VIEW_RATE_WINDOW_MS, VIEW_RATE_LIMIT);
  if (!allowed) return json({ ok: false, error: 'rate limit exceeded' }, 429);
  const view: ViewRecord = {
    seriesId, episodeId: ep.id, palias: auth.palias, paid: false, watchPercent: Math.floor(watchPercent), createdAt: deps.now?.() ?? Date.now(),
  };
  const rec = await store.recordView(view);
  return json({ ok: true, counted: rec.counted, palias: auth.palias, episodeId: ep.id, seriesId }, rec.counted ? 201 : 200);
}

async function handleEpisode(req: Request, seriesId: string, episodeId: string, deps: ShowsDeps, store: ShowsStore): Promise<Response> {
  const series = await store.getSeries(seriesId);
  if (!series) return json({ ok: false, error: 'unknown series' }, 404);
  const ep = series.episodes.find((e) => e.id === episodeId);
  if (!ep) return json({ ok: false, error: 'unknown episode' }, 404);
  if (!ep.gate) {
    return json({ ok: true, seriesId, episode: publicSeries(series).episodes.find((e) => e.id === episodeId) });
  }
  const item = licenseItemFor(series, ep)!;
  const creatorLabel = series.creator.replace(/\.passki\.eth$/, '');
  const payTo = await creatorPayTo(creatorLabel, deps);
  if (!payTo) return json({ ok: false, error: `${series.creator} has no payout address` }, 503);
  const net = licenseNet({ LICENSE_SUI_NETWORK: deps.licenseNetwork });
  const n = LICENSE_NETS[net];
  const resource = new URL(req.url).origin + `/api/shows/${seriesId}/episodes/${episodeId}`;
  const challenge = buildLicenseChallenge(item, payTo, resource, net);
  const suipayChallenge = net === 'mainnet'
    ? await buildPasskiSuiPayChallenge({
      resource,
      description: item.title,
      mimeType: 'application/json',
      amount: item.priceUsdcMicros,
      payTo,
      now: deps.now?.(),
    })
    : null;
  const withSuiPay = withSuiPayX402Accept(challenge, suipayChallenge?.offer ?? null);
  const paymentRequired = withSuiPay.paymentRequired;
  const challengeHeaders: Record<string, string> = {
    'PAYMENT-REQUIRED': paymentRequired,
    ...(suipayChallenge ? { 'WWW-Authenticate': suipayChallenge.wwwAuthenticate } : {}),
  };

  const paidUnlock = async (login: unknown, digest: string, payer: string | null) => {
    const auth = await requirePasskeyLogin(login, deps);
    if (!auth.ok) return json({ ok: false, error: auth.error }, auth.status);
    if (payer && normalizeSuiAddress(payer) !== normalizeSuiAddress(auth.address)) {
      return json({ ok: false, error: 'Payment was sent from a different address than the signed-in name' }, 402, challengeHeaders);
    }
    const allowed = await store.hitRate(auth.palias, deps.now?.() ?? Date.now(), VIEW_RATE_WINDOW_MS, VIEW_RATE_LIMIT);
    if (!allowed) return json({ ok: false, error: 'rate limit exceeded' }, 429);
    const consumed = await store.consumeDigest(digest);
    if (!consumed) return json({ ok: false, error: 'This payment was already used' }, 409);
    const rec = await store.recordView({
      seriesId, episodeId: ep.id, palias: auth.palias, paid: true, watchPercent: 100, createdAt: deps.now?.() ?? Date.now(),
    });
    return json({
      ok: true, paid: true, counted: rec.counted, palias: auth.palias, episodeId: ep.id, seriesId,
      mediaUrl: ep.mediaUrl, digest,
    });
  };

  let authHeader = req.headers.get('authorization');
  if (decodeSuiPayProof(authHeader) === null) {
    const x402SuiPay = suiPayCredentialFromX402(req.headers.get('payment-signature'));
    if (x402SuiPay?.kind === 'error') return json({ ...withSuiPay.challenge, error: x402SuiPay.error }, 402, challengeHeaders);
    if (x402SuiPay?.kind === 'proof') authHeader = x402SuiPay.authorization;
  }
  const suiPayParsed = decodeSuiPayProof(authHeader);
  const paymentHeader = req.headers.get('payment-signature') || req.headers.get('x-payment');
  const payment = decodeLicensePayment(paymentHeader, net);

  if (suiPayParsed === null && !payment) {
    return json(withSuiPay.challenge, 402, challengeHeaders);
  }

  let login: unknown = null;
  if (req.method === 'POST') {
    const body = await readJson(req);
    if (body && typeof body === 'object' && !Array.isArray(body)) login = (body as Record<string, unknown>).login;
  }
  if (!login) return json({ ok: false, error: 'Passkey sign-in is required to count a paid return' }, 401, challengeHeaders);

  if (suiPayParsed !== null) {
    if (net !== 'mainnet') return json({ ...withSuiPay.challenge, error: 'SuiPay MPP payments are only supported on sui:mainnet' }, 402, challengeHeaders);
    if ('error' in suiPayParsed) return json({ ...withSuiPay.challenge, error: suiPayParsed.error }, 402, challengeHeaders);
    const verified = await verifySuiPayPayment(
      authHeader,
      {
        payTo,
        amount: BigInt(item.priceUsdcMicros),
        asset: SUIPAY_USDC['sui:mainnet'],
        packageId: SUIPAY_MAINNET_PACKAGE,
        network: 'sui:mainnet',
        expectedSender: null,
        resource,
        now: deps.now?.(),
      },
      {
        fetchTx: deps.fetchSuiPayTx,
        consumeDigest: async () => true,
      },
    );
    if (!verified.ok) {
      if (verified.status === 503) return json({ ok: false, error: verified.error }, 503);
      return json({ ...withSuiPay.challenge, error: verified.error }, 402, challengeHeaders);
    }
    return paidUnlock(login, verified.digest, verified.payer);
  }

  if (!payment) return json(withSuiPay.challenge, 402, challengeHeaders);
  if ('error' in payment) return json({ ...withSuiPay.challenge, error: payment.error }, 402, challengeHeaders);
  let tx: SuiTxFacts | null;
  try {
    tx = await (deps.fetchTx ?? ((d) => fetchSuiTxFacts(d, fetch, n.graphql)))(payment.digest);
  } catch {
    return json({ ok: false, error: `Could not reach ${n.label} to check the payment; retry` }, 503);
  }
  if (!tx) return json({ ...withSuiPay.challenge, error: 'Transaction not found yet; retry in a few seconds' }, 402, challengeHeaders);
  const check = checkLicensePayment(tx, {
    payTo,
    asset: LICENSE_ASSET,
    amount: BigInt(item.priceMist),
    now: deps.now?.(),
  });
  if (!check.ok) return json({ ...withSuiPay.challenge, error: check.error }, 402, challengeHeaders);
  return paidUnlock(login, payment.digest, tx.sender);
}

async function handleReceiptPost(req: Request, seriesId: string, deps: ShowsDeps, store: ShowsStore): Promise<Response> {
  const series = await store.getSeries(seriesId);
  if (!series) return json({ ok: false, error: 'unknown series' }, 404);
  const body = await readJson(req);
  const v = await verifyRetentionEnvelope(body);
  if (!v.ok) return json({ ok: false, error: v.error }, 401);
  if (v.receipt.seriesId !== seriesId) return json({ ok: false, error: 'receipt seriesId does not match' }, 400);
  const live = await statsFor(store, series);
  if (v.receipt.snapshotHash !== live.snapshotHash) return json({ ok: false, error: 'receipt stats do not match the current series snapshot' }, 409);
  const label = series.creator.replace(/\.passki\.eth$/, '');
  const receiptLabel = v.receipt.palias.replace(/\.passki\.eth$/, '');
  if (receiptLabel !== label) return json({ ok: false, error: 'only the series creator can sign the stats receipt' }, 403);
  let reg: { claimed: boolean; pqAddress: string | null };
  try { reg = await deps.lookupPq(label); } catch { return json({ ok: false, error: 'PQ name registry unavailable' }, 503); }
  if (!reg.claimed || !reg.pqAddress) return json({ ok: false, error: 'creator palias has no registered ML-DSA-65 key' }, 403);
  if (reg.pqAddress.toLowerCase() !== v.signerAddress.toLowerCase()) return json({ ok: false, error: 'receipt signer is not the ML-DSA-65 key bound to the creator palias' }, 403);
  const walrusBlobId = await mirrorToWalrus(deps, v.envelope);
  const storedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
  await store.putReceipt({
    seriesId, receiptHash: v.receiptHash, snapshotHash: v.receipt.snapshotHash, palias: series.creator, storedAt, walrusBlobId, envelope: v.envelope,
  });
  return json({
    ok: true, verified: true, seriesId, receiptHash: v.receiptHash, snapshotHash: v.receipt.snapshotHash,
    palias: series.creator, storedAt, ...(walrusBlobId ? { walrusBlobId } : {}),
    anchorHint: 'Creators can also include this receiptHash in POST /api/receipts/batch after wrapping payment receipts; this retention envelope is stored here and mirrored to Walrus when a publisher is configured.',
  }, 201);
}

async function handleReceiptGet(seriesId: string, store: ShowsStore): Promise<Response> {
  const row = await store.getReceipt(seriesId);
  if (!row) return json({ ok: false, error: 'no signed receipt for this series yet' }, 404);
  const v = await verifyRetentionEnvelope(row.envelope);
  return json({
    ok: true,
    verified: v.ok,
    seriesId,
    receiptHash: row.receiptHash,
    snapshotHash: row.snapshotHash,
    palias: row.palias,
    storedAt: row.storedAt,
    ...(row.walrusBlobId ? { walrusBlobId: row.walrusBlobId } : {}),
    envelope: row.envelope,
  });
}

export function showsOptions(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

export async function handleShowsRequest(req: Request, deps: ShowsDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return showsOptions();
  if (!deps.store) return json({ ok: false, error: 'shows storage unavailable' }, 503);
  const store = deps.store;
  await store.ensureDemo(DEMO_SERIES);
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/api/shows/nonce' && req.method === 'GET') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const nonce = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return json({ ok: true, nonce });
  }
  if (path === '/api/shows/leaderboard' && req.method === 'GET') {
    const all = await store.listSeries();
    const rows = [];
    for (const s of all) {
      const { snapshot, snapshotHash } = await statsFor(store, s);
      rows.push({
        id: s.id,
        title: s.title,
        creator: s.creator,
        score: snapshot.score,
        ep1ToEp2: snapshot.returns[0] ?? { from: s.episodes[0]?.id ?? null, to: s.episodes[1]?.id ?? null, fromViewers: 0, returned: 0, paidReturned: 0, rate: 0, wilsonLower: 0 },
        uniqueEp1: snapshot.episodes[0]?.uniqueViewers ?? 0,
        snapshotHash,
      });
    }
    rows.sort((a, b) => b.score - a.score || b.uniqueEp1 - a.uniqueEp1 || a.id.localeCompare(b.id));
    return json({ ok: true, ranking: 'wilson-lower-bound-95', series: rows });
  }
  if (path === '/api/shows' && req.method === 'GET') {
    const all = await store.listSeries();
    return json({ ok: true, series: all.map(publicSeries) });
  }
  if (path === '/api/shows' && req.method === 'POST') return handleRegister(req, deps, store);

  const m = path.match(/^\/api\/shows\/([a-z0-9-]+)(?:\/(stats|views|receipt|episodes)(?:\/([a-z0-9-]+))?)?$/);
  if (!m) return json({ ok: false, error: 'not found' }, 404);
  const seriesId = m[1]!;
  const tail = m[2];
  const episodeId = m[3];

  if (!tail && req.method === 'GET') {
    const series = await store.getSeries(seriesId);
    if (!series) return json({ ok: false, error: 'unknown series' }, 404);
    return json({ ok: true, ...publicSeries(series) });
  }
  if (tail === 'stats' && req.method === 'GET') {
    const series = await store.getSeries(seriesId);
    if (!series) return json({ ok: false, error: 'unknown series' }, 404);
    const { snapshot, snapshotHash } = await statsFor(store, series);
    return json({ ok: true, snapshot, snapshotHash, receiptUrl: url.origin + `/api/shows/${seriesId}/receipt` });
  }
  if (tail === 'views' && req.method === 'POST') return handleAttest(req, seriesId, deps, store);
  if (tail === 'receipt' && req.method === 'GET') return handleReceiptGet(seriesId, store);
  if (tail === 'receipt' && req.method === 'POST') return handleReceiptPost(req, seriesId, deps, store);
  if (tail === 'episodes' && episodeId && (req.method === 'GET' || req.method === 'POST')) {
    return handleEpisode(req, seriesId, episodeId, deps, store);
  }
  return json({ ok: false, error: 'not found' }, 404);
}
