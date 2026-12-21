/**
 * The agent's side of the receipt log (see receipt-log-core.ts). Files live in ~/.passki/receipt-log/<name>-<key>/:
 *   open.jsonl          receipts waiting for a signature
 *   window-<n>.json     a signed checkpoint and its receipts
 * Nothing here is ever sent except the checkpoints.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { requireHttpApiBase } from './outbound-safe.js';
import { signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope, type ReceiptSigner } from './walrus-receipts.js';
import {
  RECEIPT_LOG_MAX_RECEIPTS, RECEIPT_LOG_MAX_WINDOW_SECONDS, RECEIPT_LOG_VERSION, checkpointHash, receiptLogHash, receiptLogPath, receiptLogRoot,
  signCheckpoint, verifyReceiptProof, type ReceiptProof, type SignedCheckpoint,
} from './receipt-log-core.js';

export interface ReceiptLogOptions { dir?: string; windowSeconds?: number; maxReceipts?: number; now?: () => Date; api?: string; fetch?: typeof fetch }
/** Where the log continues from. */
interface Head { seq: number; hash: string; total: number }
interface Open { n: number; at: string; receipt: AgentPaymentReceipt }
interface Window { checkpoint: SignedCheckpoint; receipts: AgentPaymentReceipt[]; anchoredAt?: string }

const DEFAULT_WINDOW_SECONDS = 3600;
const DEFAULT_MAX_RECEIPTS = 1000;

/** One folder per name and key: a new name or a new key carries on from what Passki has for that name. */
function paths(palias: string, signerAddress: string, o: ReceiptLogOptions) {
  const label = /^([a-z0-9-]{3,63})\.passki\.eth$/.exec(palias)?.[1], address = signerAddress.toLowerCase();
  if (!label) throw new Error('the receipt log needs an agent with a .passki.eth name');
  if (!/^0x[0-9a-f]{64}$/.test(address)) throw new Error('invalid agent address');
  const dir = join(o.dir ?? process.env.PASSKI_RECEIPT_LOG_DIR ?? join(homedir(), '.passki', 'receipt-log'), label + '-' + address.slice(2, 18));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, open: join(dir, 'open.jsonl'), base: join(dir, 'base.json'), lock: join(dir, '.lock'), window: (seq: number) => join(dir, 'window-' + seq + '.json') };
}
type Paths = ReturnType<typeof paths>;

function locked<T>(p: Paths, fn: () => T): T {
  for (let i = 0; i < 200; i++) {
    try { mkdirSync(p.lock, { mode: 0o700 }); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try { if (Date.now() - statSync(p.lock).mtimeMs > 60_000) rmSync(p.lock, { recursive: true, force: true }); } catch { /* another process got there first */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      continue;
    }
    try { return fn(); } finally { rmSync(p.lock, { recursive: true, force: true }); }
  }
  throw new Error('the receipt log is in use by another process');
}
/** Written to disk before it counts, and never half-written. */
function writeWhole(path: string, text: string): void {
  const fd = openSync(path + '.tmp', 'w', 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(path + '.tmp', path);
}
const readWindow = (p: Paths, seq: number) => JSON.parse(readFileSync(p.window(seq), 'utf8')) as Window;
const windows = (p: Paths) => readdirSync(p.dir).map((f) => /^window-(\d+)\.json$/.exec(f)).filter((m) => m !== null).map((m) => Number(m[1])).sort((a, b) => a - b);
/** Windows are posted in order, so the ones still to post are the newest. */
function notPosted(p: Paths): number[] {
  const all = windows(p);
  let i = all.length;
  while (i > 0 && !readWindow(p, all[i - 1]!).anchoredAt) i--;
  return all.slice(i);
}
const readBase = (p: Paths): Head => (existsSync(p.base) ? JSON.parse(readFileSync(p.base, 'utf8')) as Head : { seq: 0, hash: '', total: 0 });
function head(p: Paths): Head {
  const last = windows(p).at(-1);
  if (last === undefined) return readBase(p);
  const c = readWindow(p, last).checkpoint;
  return { seq: c.seq, hash: checkpointHash(c), total: c.totalReceipts };
}
function readOpen(p: Paths, h: Head): Open[] {
  if (!existsSync(p.open)) return [];
  const all: Open[] = [];
  // A line cut short by a crash was never acknowledged, so it is skipped.
  for (const line of readFileSync(p.open, 'utf8').split('\n')) if (line) try { all.push(JSON.parse(line) as Open); } catch { /* cut short */ }
  // If a crash came between writing a window and clearing this file, its receipts are already signed.
  return all.filter((x) => x.n > h.total);
}

function makeWindow(entries: { at: string; receipt: AgentPaymentReceipt }[], h: Head, windowSeconds: number, signer: ReceiptSigner): Window {
  const receipts = entries.map((e) => e.receipt);
  const times = entries.map((e) => e.at).sort();
  // If the setting was shortened while a window was open, state the length this window really had.
  const length = Math.ceil((Date.parse(times.at(-1)!) - Date.parse(times[0]!)) / 1000);
  return {
    checkpoint: signCheckpoint({
      version: RECEIPT_LOG_VERSION, agentPalias: receipts[0]!.palias, seq: h.seq + 1, prev: h.seq ? h.hash : null, openedAt: times[0]!, closedAt: times.at(-1)!,
      maxWindowSeconds: Math.max(windowSeconds, length), receiptCount: receipts.length, totalReceipts: h.total + receipts.length, merkleRoot: receiptLogRoot(receipts.map(receiptLogHash)),
    }, signer),
    receipts,
  };
}
function seal(p: Paths, entries: Open[], h: Head, windowSeconds: number, signer: ReceiptSigner): Head {
  const w = makeWindow(entries, h, windowSeconds, signer);
  writeWhole(p.window(w.checkpoint.seq), JSON.stringify(w));
  writeWhole(p.open, '');
  return { seq: w.checkpoint.seq, hash: checkpointHash(w.checkpoint), total: w.checkpoint.totalReceipts };
}
function limits(o: ReceiptLogOptions) {
  const seconds = o.windowSeconds ?? DEFAULT_WINDOW_SECONDS, max = o.maxReceipts ?? DEFAULT_MAX_RECEIPTS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > RECEIPT_LOG_MAX_WINDOW_SECONDS) throw new Error('the window must be 1 to ' + RECEIPT_LOG_MAX_WINDOW_SECONDS + ' seconds');
  if (!Number.isInteger(max) || max < 1 || max > RECEIPT_LOG_MAX_RECEIPTS) throw new Error('a window holds 1 to ' + RECEIPT_LOG_MAX_RECEIPTS + ' receipts');
  return { seconds, max };
}
const due = (open: Open[], at: number, l: { seconds: number; max: number }) => open.length > 0 && (open.length >= l.max || at - Date.parse(open[0]!.at) > l.seconds * 1000 || at < Date.parse(open.at(-1)!.at));

/** Records a receipt without signing it. Signs the open window first if its time is up, or afterwards if it is full. */
export function appendToReceiptLog(receipt: AgentPaymentReceipt, signer: ReceiptSigner, o: ReceiptLogOptions = {}): { receiptHash: string; waiting: number; signed: number } {
  if (receipt.agentAddress !== signer.address.toLowerCase()) throw new Error('the receipt belongs to another agent');
  const l = limits(o), p = paths(receipt.palias, signer.address, o), receiptHash = receiptLogHash(receipt);
  return locked(p, () => {
    const at = (o.now?.() ?? new Date());
    let h = head(p), open = readOpen(p, h), signed = 0;
    if (due(open, at.getTime(), l)) { h = seal(p, open, h, l.seconds, signer); open = []; signed++; }
    const entry: Open = { n: h.total + open.length + 1, at: at.toISOString(), receipt };
    const fd = openSync(p.open, 'a', 0o600);
    // The leading newline keeps this entry whole if a crash cut the previous line short.
    try { writeSync(fd, '\n' + JSON.stringify(entry) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    open.push(entry);
    if (open.length >= l.max) { seal(p, open, h, l.seconds, signer); open = []; signed++; }
    return { receiptHash, waiting: open.length, signed };
  });
}

export function receiptLogStatus(agentPalias: string, address: string, o: ReceiptLogOptions = {}) {
  const p = paths(agentPalias, address, o), h = head(p), open = readOpen(p, h);
  return {
    waiting: open.length, ...(open[0] ? { waitingSince: open[0].at } : {}), signedWindows: h.seq, signedReceipts: h.total,
    notPosted: notPosted(p).length, folder: p.dir,
  };
}

async function api(o: ReceiptLogOptions, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await (o.fetch ?? fetch)(new URL('/api/receipts/log' + path, requireHttpApiBase(o.api ?? 'https://passki.xyz')).href, {
    ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
  });
  let j: unknown;
  try { j = await res.json(); } catch { /* reported by status */ }
  return { status: res.status, body: (j && typeof j === 'object' ? j : {}) as Record<string, any> };
}

/** Signs the open window if it is due (or `now` is set) and posts every checkpoint that is not posted yet. */
export async function syncReceiptLog(agentPalias: string, signer: ReceiptSigner, o: ReceiptLogOptions & { sealNow?: boolean } = {}): Promise<{ ok: boolean; posted: number; notPosted: number; waiting: number; error?: string }> {
  const l = limits(o), p = paths(agentPalias, signer.address, o);
  const label = encodeURIComponent(agentPalias);
  locked(p, () => {
    const h = head(p), open = readOpen(p, h);
    if (open.length && (o.sealNow || due(open, (o.now?.() ?? new Date()).getTime(), l))) seal(p, open, h, l.seconds, signer);
  });
  const done = (ok: boolean, posted: number, error?: string) => { const s = receiptLogStatus(agentPalias, signer.address, o); return { ok, posted, notPosted: s.notPosted, waiting: s.waiting, ...(error ? { error } : {}) }; };
  let posted = 0;
  if (!existsSync(p.base) && notPosted(p).length === windows(p).length) {
    // First post from this folder. If the log already exists (a new or wiped computer), carry on from its last entry.
    const r = await api(o, '/' + label);
    if (r.status !== 200) return done(false, 0, r.body.error ?? 'HTTP ' + r.status);
    const last = r.body.checkpoints?.[0] as SignedCheckpoint | undefined;
    if (last) locked(p, () => {
      let h: Head = { seq: last.seq, hash: checkpointHash(last), total: last.totalReceipts };
      const mine = windows(p).map((s) => readWindow(p, s));
      const open = readOpen(p, head(p));
      if (mine.some((w) => checkpointHash(w.checkpoint) === h.hash)) return; // posted before, but the answer was lost
      const next = mine.map((w) => { const c = signCheckpoint({ ...w.checkpoint, seq: h.seq + 1, prev: h.hash, totalReceipts: h.total + w.checkpoint.receiptCount }, signer); h = { seq: c.seq, hash: checkpointHash(c), total: c.totalReceipts }; return { ...w, checkpoint: c }; });
      for (const w of next.reverse()) writeWhole(p.window(w.checkpoint.seq), JSON.stringify(w));
      writeWhole(p.open, open.map((x, i) => JSON.stringify({ ...x, n: h.total + i + 1 }) + '\n').join(''));
      writeWhole(p.base, JSON.stringify({ seq: last.seq, hash: checkpointHash(last), total: last.totalReceipts }));
      for (const w of mine) if (w.checkpoint.seq <= last.seq) rmSync(p.window(w.checkpoint.seq), { force: true });
    });
  }
  for (const seq of notPosted(p)) {
    const w = readWindow(p, seq);
    const r = await api(o, '', w.checkpoint);
    if (r.status !== 200 && r.status !== 201) return done(false, posted, r.body.error ?? 'HTTP ' + r.status);
    writeWhole(p.window(seq), JSON.stringify({ ...w, anchoredAt: String(r.body.anchoredAt) }));
    posted++;
  }
  return done(true, posted);
}

/** Proof that one receipt is in a signed window, plus that receipt signed on its own, which disputes accept. */
export async function proveReceipt(agentPalias: string, txDigest: string, signer: ReceiptSigner, o: ReceiptLogOptions = {}): Promise<ReceiptProof & { envelope: AgentReceiptEnvelope }> {
  const p = paths(agentPalias, signer.address, o);
  for (const seq of windows(p).reverse()) {
    const w = readWindow(p, seq), index = w.receipts.findIndex((r) => r.txDigest === txDigest);
    if (index < 0) continue;
    const receipt = w.receipts[index]!;
    return { receipt: receipt as unknown as Record<string, unknown>, index, path: receiptLogPath(w.receipts.map(receiptLogHash), index), checkpoint: w.checkpoint, envelope: await signAgentReceipt(receipt, signer) };
  }
  throw new Error(readOpen(p, head(p)).some((x) => x.receipt.txDigest === txDigest) ? 'this receipt is not signed yet; run receipts sync --now' : 'no receipt for ' + txDigest);
}

/** Checks a proof, and that Passki holds the same checkpoint. */
export async function checkReceiptProof(proof: unknown, o: ReceiptLogOptions & { online?: boolean } = {}): Promise<Record<string, unknown> & { ok: boolean }> {
  const v = verifyReceiptProof(proof);
  if (!v.ok) return v;
  const { agentPalias, seq } = v.checkpoint;
  const base = { receiptHash: v.receiptHash, agentPalias, window: seq, signerAddress: v.signerAddress };
  if (o.online === false) return { ok: true, posted: null, note: 'The name and the public log were not checked.', ...base };
  const r = await api(o, '/' + encodeURIComponent(agentPalias) + '/' + seq);
  if (r.status === 404) return { ok: false, posted: false, error: 'this window was never posted to Passki', ...base };
  if (r.status !== 200) return { ok: false, posted: null, error: 'the public log could not be checked', ...base };
  if (checkpointHash(r.body.checkpoint as SignedCheckpoint) !== v.hash || r.body.signerAddress !== v.signerAddress) return { ok: false, posted: false, error: 'Passki holds a different window ' + seq + ' for this agent', ...base };
  return { ok: true, posted: true, anchoredAt: r.body.anchoredAt, ...base };
}
