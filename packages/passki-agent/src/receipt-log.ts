/**
 * The agent's side of the receipt log (see receipt-log-core.ts). Files live in ~/.passki/receipt-log/<name>-<key>/:
 *   waiting/   one file per receipt that has no signature yet
 *   signed/    windows signed but not posted, by number
 *   posted/    windows Passki holds
 * Nothing here is ever sent except the checkpoints.
 */
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { requireHttpApiBase } from './outbound-safe.js';
import { signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope, type ReceiptSigner } from './walrus-receipts.js';
import {
  RECEIPT_LOG_MAX_RECEIPTS, RECEIPT_LOG_MAX_WINDOW_SECONDS, RECEIPT_LOG_VERSION, checkpointHash, receiptLogHash, receiptLogPath, receiptLogRoot,
  signCheckpoint, verifyCheckpoint, verifyReceiptProof, type ReceiptProof, type SignedCheckpoint,
} from './receipt-log-core.js';

export interface ReceiptLogOptions { dir?: string; windowSeconds?: number; maxReceipts?: number; now?: () => Date; api?: string; fetch?: typeof fetch }
/** The last window this log follows. */
interface Head { seq: number; hash: string; total: number }
/** ids are the waiting files this window signed, so they can be cleared even after a crash. */
interface Window { checkpoint: SignedCheckpoint; receipts: AgentPaymentReceipt[]; ids: string[]; anchoredAt?: string }

const DEFAULT_WINDOW_SECONDS = 3600;
const DEFAULT_MAX_RECEIPTS = 1000;
const STALE_LOCK_MS = 60_000;

/** One folder per name and key. */
function paths(palias: string, signerAddress: string, o: ReceiptLogOptions) {
  const label = /^([a-z0-9-]{3,63})\.passki\.eth$/.exec(palias)?.[1], address = signerAddress.toLowerCase();
  if (!label) throw new Error('the receipt log needs an agent with a .passki.eth name');
  if (!/^0x[0-9a-f]{64}$/.test(address)) throw new Error('invalid agent address');
  const dir = join(o.dir ?? process.env.PASSKI_RECEIPT_LOG_DIR ?? join(homedir(), '.passki', 'receipt-log'), label + '-' + address.slice(2, 18));
  const p = { palias, dir, waiting: join(dir, 'waiting'), signed: join(dir, 'signed'), posted: join(dir, 'posted'), base: join(dir, 'base.json'), move: join(dir, 'move.json') };
  for (const d of [p.waiting, p.signed, p.posted]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return p;
}
type Paths = ReturnType<typeof paths>;

const random = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
const readJson = <T>(path: string) => JSON.parse(readFileSync(path, 'utf8')) as T;
/** On disk before it counts, and never half-written. */
function writeWhole(path: string, value: unknown, replace = true): void {
  const tmp = path + '.' + random() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  if (replace) renameSync(tmp, path);
  else try { linkSync(tmp, path); } finally { rmSync(tmp, { force: true }); } // fails if the file exists
}

// ── lock: only for signing and posting. Recording a payment never waits for it. ──

interface Lock { /** Shows the lock is still in use. Throws if another process has taken over. */ keep(): void; release(): void }
const lockNumbers = (p: Paths) => readdirSync(p.dir).map((f) => /^lock-(\d+)$/.exec(f)).filter((m) => m !== null).map((m) => Number(m[1])).sort((a, b) => b - a);
/**
 * The highest-numbered lock file is the lock. Taking over means creating the next number, which only one process can do,
 * and the highest is never deleted, so a takeover can't remove a lock someone else has just taken.
 */
function tryLock(p: Paths): Lock | null {
  const file = (n: number) => join(p.dir, 'lock-' + n);
  const last = lockNumbers(p)[0] ?? 0;
  try { if (last && Math.abs(Date.now() - statSync(file(last)).mtimeMs) < STALE_LOCK_MS) return null; } catch { return null; /* replaced just now */ }
  const mine = last + 1;
  try { closeSync(openSync(file(mine), 'wx', 0o600)); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null; throw e; }
  const older = lockNumbers(p);
  if (older[0] !== mine) { rmSync(file(mine), { force: true }); return null; }
  for (const n of older.slice(1)) rmSync(file(n), { force: true });
  return {
    keep() { if (lockNumbers(p)[0] !== mine) throw new Error('another process took over the receipt log'); utimesSync(file(mine), new Date(), new Date()); },
    release() { try { utimesSync(file(mine), 0, 0); } catch { /* taken over */ } }, // an old file is a free lock
  };
}
async function locked<T>(p: Paths, fn: (lock: Lock) => T): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const lock = tryLock(p);
    if (lock) try { recover(p, lock); return fn(lock); } finally { lock.release(); }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('the receipt log is in use by another process');
}

// ── state ──

const signedFile = (p: Paths, seq: number) => join(p.signed, seq + '.json');
const signedSeqs = (p: Paths) => readdirSync(p.signed).map((f) => /^(\d+)\.json$/.exec(f)).filter((m) => m !== null).map((m) => Number(m[1])).sort((a, b) => a - b);
const waitingIds = (p: Paths) => readdirSync(p.waiting).filter((f) => /^\d{13}-[0-9a-f]{16}\.json$/.test(f)).sort();
const headOf = (c: SignedCheckpoint): Head => ({ seq: c.seq, hash: checkpointHash(c), total: c.totalReceipts });
const base = (p: Paths): Head => (existsSync(p.base) ? readJson<Head>(p.base) : { seq: 0, hash: '', total: 0 });
function head(p: Paths): Head {
  const last = signedSeqs(p).at(-1);
  return last === undefined ? base(p) : headOf(readJson<Window>(signedFile(p, last)).checkpoint);
}

/** Finishes whatever a crash interrupted. Every step can be repeated safely. */
function recover(p: Paths, lock: Lock): void {
  if (existsSync(p.move)) {
    const m = readJson<{ base: Head; windows: Window[] }>(p.move);
    for (const seq of signedSeqs(p)) rmSync(signedFile(p, seq), { force: true });
    for (const w of m.windows) { lock.keep(); writeWhole(signedFile(p, w.checkpoint.seq), w); }
    writeWhole(p.base, m.base);
    rmSync(p.move, { force: true });
  }
  const waiting = new Set(waitingIds(p));
  if (waiting.size) for (const seq of signedSeqs(p)) for (const id of readJson<Window>(signedFile(p, seq)).ids) if (waiting.has(id)) rmSync(join(p.waiting, id), { force: true });
}

function sign(p: Paths, receipts: AgentPaymentReceipt[], from: number, to: number, windowSeconds: number, h: Head, signer: ReceiptSigner): SignedCheckpoint {
  return signCheckpoint({
    version: RECEIPT_LOG_VERSION, agentPalias: p.palias, seq: h.seq + 1, prev: h.seq ? h.hash : null, openedAt: new Date(from).toISOString(), closedAt: new Date(to).toISOString(),
    maxWindowSeconds: windowSeconds, receiptCount: receipts.length, totalReceipts: h.total + receipts.length, merkleRoot: receiptLogRoot(receipts.map(receiptLogHash)),
  }, signer);
}

function limits(o: ReceiptLogOptions) {
  const seconds = o.windowSeconds ?? DEFAULT_WINDOW_SECONDS, max = o.maxReceipts ?? DEFAULT_MAX_RECEIPTS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > RECEIPT_LOG_MAX_WINDOW_SECONDS) throw new Error('the window must be 1 to ' + RECEIPT_LOG_MAX_WINDOW_SECONDS + ' seconds');
  if (!Number.isInteger(max) || max < 1 || max > RECEIPT_LOG_MAX_RECEIPTS) throw new Error('a window holds 1 to ' + RECEIPT_LOG_MAX_RECEIPTS + ' receipts');
  return { seconds, max };
}

/** Signs every window that is full or whose time is up, or everything waiting when all is set. Call with the lock held. */
function signDue(p: Paths, lock: Lock, signer: ReceiptSigner, o: ReceiptLogOptions, all = false, most = Infinity): number {
  const { seconds, max } = limits(o), now = (o.now?.() ?? new Date()).getTime();
  // A time ahead of the clock can only be a clock that was wrong.
  const at = (id: string) => Math.min(Number(id.slice(0, 13)), now);
  const groups: string[][] = [];
  for (const id of waitingIds(p)) {
    const g = groups.at(-1);
    if (g && g.length < max && at(id) - at(g[0]!) <= seconds * 1000) g.push(id); else groups.push([id]);
  }
  let h = head(p), done = 0;
  for (const [i, ids] of groups.entries()) {
    if (done >= most) break;
    if (!all && i === groups.length - 1 && ids.length < max && now - at(ids[0]!) <= seconds * 1000) break;
    const receipts = ids.map((id) => readJson<AgentPaymentReceipt>(join(p.waiting, id)));
    const checkpoint = sign(p, receipts, at(ids[0]!), at(ids.at(-1)!), seconds, h, signer);
    lock.keep();
    // Never replaces a window: its receipts exist nowhere else.
    writeWhole(signedFile(p, checkpoint.seq), { checkpoint, receipts, ids } satisfies Window, false);
    for (const id of ids) rmSync(join(p.waiting, id), { force: true });
    h = headOf(checkpoint);
    done++;
  }
  return done;
}

/**
 * Records a receipt without signing it, then signs any window that is due. The receipt is safely on disk before anything
 * else happens, so a problem with signing is reported in `error` and never loses it.
 */
export function appendToReceiptLog(receipt: AgentPaymentReceipt, signer: ReceiptSigner, o: ReceiptLogOptions = {}): { receiptHash: string; waiting: number; signed: number; error?: string } {
  if (receipt.agentAddress !== signer.address.toLowerCase()) throw new Error('the receipt belongs to another agent');
  const p = paths(receipt.palias, signer.address, o), receiptHash = receiptLogHash(receipt), now = (o.now?.() ?? new Date()).getTime();
  writeWhole(join(p.waiting, String(now).padStart(13, '0') + '-' + random() + '.json'), receipt);
  let signed = 0, error: string | undefined;
  try {
    const { seconds, max } = limits(o), ids = waitingIds(p);
    if (ids.length >= max || now - Number(ids[0]?.slice(0, 13) ?? now) > seconds * 1000) {
      const lock = tryLock(p); // busy means another process is signing right now
      // Two windows at most, so a payment is never held up by a backlog. Later payments and sync do the rest.
      if (lock) try { recover(p, lock); signed = signDue(p, lock, signer, o, false, 2); } finally { lock.release(); }
    }
  } catch (e) { error = e instanceof Error ? e.message : String(e); }
  return { receiptHash, waiting: waitingIds(p).length, signed, ...(error ? { error } : {}) };
}

export function receiptLogStatus(agentPalias: string, address: string, o: ReceiptLogOptions = {}) {
  const p = paths(agentPalias, address, o), ids = waitingIds(p), h = head(p);
  return { waiting: ids.length, ...(ids[0] ? { waitingSince: new Date(Number(ids[0].slice(0, 13))).toISOString() } : {}), lastWindow: h.seq, totalReceipts: h.total, notPosted: signedSeqs(p).length, folder: p.dir };
}

async function api(o: ReceiptLogOptions, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await (o.fetch ?? fetch)(new URL('/api/receipts/log' + path, requireHttpApiBase(o.api ?? 'https://passki.xyz')).href, {
    ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
  });
  let j: unknown;
  try { j = await res.json(); } catch { /* reported by status */ }
  return { status: res.status, body: (j && typeof j === 'object' ? j : {}) as Record<string, any> };
}

/**
 * Signs what is due (or everything waiting, with sealNow) and posts each signed window. If another computer has posted for
 * this agent since, the windows not posted yet are renumbered to follow it.
 */
export async function syncReceiptLog(agentPalias: string, signer: ReceiptSigner, o: ReceiptLogOptions & { sealNow?: boolean } = {}): Promise<{ ok: boolean; posted: number; notPosted: number; waiting: number; error?: string }> {
  const p = paths(agentPalias, signer.address, o), label = encodeURIComponent(agentPalias);
  limits(o);
  let posted = 0, moves = 0;
  const done = (error?: string) => ({ ok: !error, posted, notPosted: signedSeqs(p).length, waiting: waitingIds(p).length, ...(error ? { error } : {}) });
  await locked(p, (lock) => signDue(p, lock, signer, o, o.sealNow));
  for (;;) {
    const w = await locked(p, () => { const seq = signedSeqs(p)[0]; return seq === undefined ? null : readJson<Window>(signedFile(p, seq)); });
    if (!w) return done();
    const seq = w.checkpoint.seq, hash = checkpointHash(w.checkpoint);
    // Another process may have posted or renumbered it while we were on the network.
    const unchanged = () => existsSync(signedFile(p, seq)) && checkpointHash(readJson<Window>(signedFile(p, seq)).checkpoint) === hash;
    const r = await api(o, '', w.checkpoint);
    if (r.status === 200 || r.status === 201) {
      await locked(p, () => {
        if (!unchanged()) return;
        writeWhole(join(p.posted, String(seq).padStart(15, '0') + '-' + hash.slice(0, 16) + '.json'), { ...w, anchoredAt: String(r.body.anchoredAt) } satisfies Window);
        writeWhole(p.base, headOf(w.checkpoint));
        rmSync(signedFile(p, seq), { force: true });
      });
      posted++;
      continue;
    }
    if (r.status !== 409) return done(r.body.error ?? 'HTTP ' + r.status);
    if (++moves > 5) return done('other copies of this agent keep posting; try again');
    const latest = await api(o, '/' + label);
    if (latest.status !== 200) return done(latest.body.error ?? 'HTTP ' + latest.status);
    const raw = latest.body.checkpoints?.[0] as (SignedCheckpoint & { anchoredAt?: string }) | undefined;
    const { anchoredAt: _, ...checkpoint } = raw ?? ({} as SignedCheckpoint & { anchoredAt?: string });
    const v = raw ? verifyCheckpoint(checkpoint) : null;
    if (v && (!v.ok || v.checkpoint.agentPalias !== agentPalias)) return done('the public log returned a window that is not valid');
    const last: Head = v?.ok ? headOf(v.checkpoint) : { seq: 0, hash: '', total: 0 };
    await locked(p, (lock) => {
      if (!unchanged()) return;
      let h = last;
      const windows = signedSeqs(p).map((s) => readJson<Window>(signedFile(p, s))).map((x) => {
        const c = x.checkpoint, next = sign(p, x.receipts, Date.parse(c.openedAt), Date.parse(c.closedAt), c.maxWindowSeconds, h, signer);
        h = headOf(next);
        lock.keep();
        return { ...x, checkpoint: next };
      });
      writeWhole(p.move, { base: last, windows }); // one file, so a crash leaves either the old numbering or the new one
      recover(p, lock);
    });
  }
}

/** Proof that one receipt is in a signed window, plus that receipt signed on its own, which disputes accept. */
export async function proveReceipt(agentPalias: string, txDigest: string, signer: ReceiptSigner, o: ReceiptLogOptions = {}): Promise<ReceiptProof & { envelope: AgentReceiptEnvelope }> {
  const p = paths(agentPalias, signer.address, o);
  const files = [...signedSeqs(p).reverse().map((s) => signedFile(p, s)), ...readdirSync(p.posted).filter((f) => f.endsWith('.json')).sort().reverse().map((f) => join(p.posted, f))];
  for (const f of files) {
    const w = readJson<Window>(f), index = w.receipts.findIndex((r) => r.txDigest === txDigest);
    if (index < 0) continue;
    const receipt = w.receipts[index]!;
    return { receipt: receipt as unknown as Record<string, unknown>, index, path: receiptLogPath(w.receipts.map(receiptLogHash), index), checkpoint: w.checkpoint, envelope: await signAgentReceipt(receipt, signer) };
  }
  throw new Error(waitingIds(p).some((id) => readJson<AgentPaymentReceipt>(join(p.waiting, id)).txDigest === txDigest) ? 'this receipt is not signed yet; run receipts sync --now' : 'no receipt for ' + txDigest);
}

/** Checks a proof, and that Passki holds the same checkpoint. */
export async function checkReceiptProof(proof: unknown, o: ReceiptLogOptions & { online?: boolean } = {}): Promise<Record<string, unknown> & { ok: boolean }> {
  const v = verifyReceiptProof(proof);
  if (!v.ok) return v;
  const { agentPalias, seq } = v.checkpoint;
  const about = { receiptHash: v.receiptHash, agentPalias, window: seq, signerAddress: v.signerAddress };
  if (o.online === false) return { ok: true, posted: null, note: 'The name and the public log were not checked.', ...about };
  const r = await api(o, '/' + encodeURIComponent(agentPalias) + '/' + seq);
  if (r.status === 404) return { ok: false, posted: false, error: 'this window was never posted to Passki', ...about };
  if (r.status !== 200) return { ok: false, posted: null, error: 'the public log could not be checked', ...about };
  const held = verifyCheckpoint(r.body.checkpoint);
  if (!held.ok || r.body.signerAddress !== held.signerAddress) return { ok: false, posted: null, error: 'the public log could not be checked', ...about };
  if (held.hash !== v.hash || held.signerAddress !== v.signerAddress) return { ok: false, posted: false, error: 'Passki holds a different window ' + seq + ' for this agent', ...about };
  return { ok: true, posted: true, anchoredAt: r.body.anchoredAt, ...about };
}
