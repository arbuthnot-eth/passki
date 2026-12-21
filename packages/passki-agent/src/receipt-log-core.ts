/**
 * Receipt log (passki-receipt-log/v1): one post-quantum signature for a whole window of receipts.
 *
 * An ML-DSA-65 signature is 3,309 bytes however small the payment is, so signing every receipt does not scale to
 * half-cent calls. Here receipts are only hashed. When a window closes, the agent signs one checkpoint with the Merkle
 * root of those hashes. Checkpoints are numbered and each names the one before it, so the agent cannot remove or
 * swap one once Passki holds it. Only checkpoints are posted; receipts stay with the agent, which can prove any single one.
 *
 * Shared by the SDK and the Worker, so it has no file or network access.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { mlDsa65PublicKeyToSuiAddress, parseMlDsa65SerializedSignature, verifySuiPersonalMessageMlDsa65 } from '../../../src/sui-pq.js';
import { agentCardCanonicalJson as canonicalJson } from './agent-card.js';

export const RECEIPT_LOG_VERSION = 'passki-receipt-log/v1';
export const RECEIPT_LOG_PREFIX = 'Passki Receipt Log Checkpoint v1\n';
export const RECEIPT_LOG_MAX_RECEIPTS = 10_000;
export const RECEIPT_LOG_MAX_WINDOW_SECONDS = 86_400;

export interface ReceiptLogCheckpoint {
  version: typeof RECEIPT_LOG_VERSION;
  agentPalias: string;
  /** 1, 2, 3 … with no gaps. */
  seq: number;
  /** checkpointHash of the one before, or null for the first. */
  prev: string | null;
  /** Time of the first and last receipt. The agent's own clock; not when it was signed. */
  openedAt: string;
  closedAt: string;
  /** The longest span of receipts this agent puts in one window. */
  maxWindowSeconds: number;
  receiptCount: number;
  /** All receipts since the log began, this window included. */
  totalReceipts: number;
  merkleRoot: string;
}
export interface SignedCheckpoint extends ReceiptLogCheckpoint { signature: string }
export interface ReceiptProof { receipt: Record<string, unknown>; index: number; path: string[]; checkpoint: SignedCheckpoint }

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
const HEX64 = /^[0-9a-f]{64}$/;

/** SHA-256 of the canonical receipt: the same receiptHash a separately signed receipt has. */
export const receiptLogHash = (receipt: unknown) => hex(sha256(enc.encode(canonicalJson(receipt))));

// RFC 6962 tree: leaves and nodes are hashed differently, and an odd node moves up instead of being doubled.
const leaf = (h: string) => sha256(new Uint8Array([0, ...unhex(h)]));
const node = (l: Uint8Array, r: Uint8Array) => sha256(new Uint8Array([1, ...l, ...r]));
const split = (n: number) => { let k = 1; while (k * 2 < n) k *= 2; return k; };
function tree(h: readonly string[], from: number, to: number): Uint8Array {
  if (to - from === 1) return leaf(h[from]!);
  const k = from + split(to - from);
  return node(tree(h, from, k), tree(h, k, to));
}
export function receiptLogRoot(hashes: readonly string[]): string {
  if (!hashes.length) throw new Error('a window needs at least one receipt');
  return hex(tree(hashes, 0, hashes.length));
}
export function receiptLogPath(hashes: readonly string[], index: number): string[] {
  const out: string[] = [];
  let from = 0, to = hashes.length;
  while (to - from > 1) {
    const k = from + split(to - from);
    if (index < k) { out.push(hex(tree(hashes, k, to))); to = k; } else { out.push(hex(tree(hashes, from, k))); from = k; }
  }
  return out.reverse(); // from the receipt up to the root
}
function rootFrom(hash: string, index: number, size: number, path: readonly string[]): string | null {
  const step = (i: number, n: number, depth: number): Uint8Array | null => {
    if (n === 1) return depth === 0 ? leaf(hash) : null;
    if (depth === 0) return null;
    const k = split(n), other = unhex(path[depth - 1]!);
    const mine = i < k ? step(i, k, depth - 1) : step(i - k, n - k, depth - 1);
    return mine && (i < k ? node(mine, other) : node(other, mine));
  };
  const r = step(index, size, path.length);
  return r && hex(r);
}

const body = (c: ReceiptLogCheckpoint): ReceiptLogCheckpoint => ({
  version: RECEIPT_LOG_VERSION, agentPalias: c.agentPalias, seq: c.seq, prev: c.prev, openedAt: c.openedAt, closedAt: c.closedAt,
  maxWindowSeconds: c.maxWindowSeconds, receiptCount: c.receiptCount, totalReceipts: c.totalReceipts, merkleRoot: c.merkleRoot,
});
/** Identifies a checkpoint by what it says. The signature is left out because signing twice gives different bytes. */
export const checkpointHash = (c: ReceiptLogCheckpoint) => hex(sha256(enc.encode(canonicalJson(body(c)))));

export function signCheckpoint(c: ReceiptLogCheckpoint, signer: { signPersonalMessage(m: string | Uint8Array): { signature: string } }): SignedCheckpoint {
  return { ...body(c), signature: signer.signPersonalMessage(RECEIPT_LOG_PREFIX + canonicalJson(body(c))).signature };
}

const KEYS = new Set(['version', 'agentPalias', 'seq', 'prev', 'openedAt', 'closedAt', 'maxWindowSeconds', 'receiptCount', 'totalReceipts', 'merkleRoot', 'signature']);
const isTime = (v: unknown): v is string => typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const isCount = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= max;

type Checked = { ok: true; checkpoint: SignedCheckpoint; signerAddress: string; hash: string } | { ok: false; error: string };

/** Checks everything except the signature itself, which is the slow part. signerAddress is only a claim until it is verified. */
export function inspectCheckpoint(input: unknown): Checked {
  const no = (error: string) => ({ ok: false as const, error });
  if (!input || typeof input !== 'object' || Array.isArray(input)) return no('checkpoint must be an object');
  const c = input as SignedCheckpoint;
  if (Object.keys(c).some((k) => !KEYS.has(k)) || c.version !== RECEIPT_LOG_VERSION) return no('not a ' + RECEIPT_LOG_VERSION + ' checkpoint');
  if (typeof c.agentPalias !== 'string' || !/^[a-z0-9-]{3,63}\.passki\.eth$/.test(c.agentPalias)) return no('agentPalias must be <name>.passki.eth');
  if (!isCount(c.seq) || (c.seq === 1 ? c.prev !== null : typeof c.prev !== 'string' || !HEX64.test(c.prev))) return no('seq and prev do not fit together');
  if (!isTime(c.openedAt) || !isTime(c.closedAt) || !isCount(c.maxWindowSeconds, RECEIPT_LOG_MAX_WINDOW_SECONDS)) return no('the window is not valid');
  const length = Date.parse(c.closedAt) - Date.parse(c.openedAt);
  if (length < 0 || length > c.maxWindowSeconds * 1000) return no('the window is longer than maxWindowSeconds');
  if (!isCount(c.receiptCount, RECEIPT_LOG_MAX_RECEIPTS) || !isCount(c.totalReceipts) || c.totalReceipts < c.receiptCount || (c.seq === 1 && c.totalReceipts !== c.receiptCount)) return no('receipt counts do not add up');
  if (typeof c.merkleRoot !== 'string' || !HEX64.test(c.merkleRoot)) return no('merkleRoot must be 64 hex characters');
  const parsed = typeof c.signature === 'string' && c.signature.length < 7100 ? parseMlDsa65SerializedSignature(c.signature) : null;
  if (!parsed || mlDsa65PublicKeyToSuiAddress(parsed.publicKey) !== parsed.address) return no('signature is not ML-DSA-65');
  return { ok: true, checkpoint: { ...body(c), signature: c.signature }, signerAddress: parsed.address.toLowerCase(), hash: checkpointHash(c) };
}

/** Checks a checkpoint's shape and signature. The caller still has to check that signerAddress belongs to agentPalias. */
export function verifyCheckpoint(input: unknown): Checked {
  const c = inspectCheckpoint(input);
  if (!c.ok) return c;
  try { verifySuiPersonalMessageMlDsa65(enc.encode(RECEIPT_LOG_PREFIX + canonicalJson(body(c.checkpoint))), c.checkpoint.signature, c.signerAddress); } catch { return { ok: false, error: 'signature is not valid' }; }
  return c;
}

/** Checks offline that a receipt is in a signed window. */
export function verifyReceiptProof(input: unknown): { ok: true; receiptHash: string; checkpoint: SignedCheckpoint; signerAddress: string; hash: string } | { ok: false; error: string } {
  const p = input as ReceiptProof;
  if (!p || typeof p !== 'object' || !p.receipt || typeof p.receipt !== 'object') return { ok: false, error: 'not a receipt proof' };
  const c = verifyCheckpoint(p.checkpoint);
  if (!c.ok) return c;
  const size = c.checkpoint.receiptCount;
  if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index >= size || !Array.isArray(p.path) || p.path.length > 20 || !p.path.every((x) => typeof x === 'string' && HEX64.test(x))) return { ok: false, error: 'proof is malformed' };
  if (String(p.receipt.agentAddress).toLowerCase() !== c.signerAddress || p.receipt.palias !== c.checkpoint.agentPalias) return { ok: false, error: 'the receipt belongs to another agent' };
  let receiptHash: string;
  try { receiptHash = receiptLogHash(p.receipt); } catch { return { ok: false, error: 'proof is malformed' }; }
  if (rootFrom(receiptHash, p.index, size, p.path) !== c.checkpoint.merkleRoot) return { ok: false, error: 'the receipt is not in this window' };
  return { ok: true, receiptHash, checkpoint: c.checkpoint, signerAddress: c.signerAddress, hash: c.hash };
}
