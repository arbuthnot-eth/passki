/**
 * Public log of signed receipt windows (passki-receipt-log/v1). See packages/passki-agent/src/receipt-log-core.ts.
 *
 *   POST /api/receipts/log               add the next checkpoint (about 7 KB, however many receipts it covers)
 *   GET  /api/receipts/log/:name         newest checkpoints first; ?before=<seq> for older ones
 *   GET  /api/receipts/log/:name/:seq    one checkpoint
 *
 * Passki accepts only the next number, linked to the one before it, so an agent cannot drop, reorder or replace a window
 * once posted. anchoredAt is Passki's own clock and nobody else witnesses this log, so it is as reliable as Passki is. It cannot tell that an agent left a receipt out of a window, or never posted the latest one: whoever was
 * paid can, by asking the agent for that receipt's proof.
 */
import { inspectCheckpoint, verifyCheckpoint, type SignedCheckpoint } from '../../packages/passki-agent/src/receipt-log-core.js';
import { boundTo, checkIssuedAt, json, readJsonBody, sanitizeAgentCardPaliasLabel, type AgentCardDeps } from './agent-card.js';
import type { SqlStorageLike } from './agents/ens-subnames.js';

const PAGE = 20;
/** Per name and day. One an hour is normal; this only stops a name from filling the log. */
const MAX_WINDOWS_PER_DAY = 300;
export interface LogEntry { checkpoint: SignedCheckpoint; hash: string; signerAddress: string; anchoredAt: string }
export type AppendOutcome = { ok: true; entry: LogEntry; isNew: boolean } | { ok: false; tooMany?: true; head: { seq: number; hash: string } | null };
export interface ReceiptLogStoreApi {
  append(label: string, e: LogEntry): Promise<AppendOutcome>;
  get(label: string, seq: number): Promise<LogEntry | null>;
  list(label: string, before: number): Promise<LogEntry[]>;
}
export interface ReceiptLogDeps { store: ReceiptLogStoreApi | null; lookupPq: AgentCardDeps['lookupPq']; now?: () => Date }

/** Durable Object SQLite storage. append is synchronous, so two posts can never both become the next entry. */
export class ReceiptLogStore {
  constructor(private readonly sql: SqlStorageLike) {
    sql.exec('CREATE TABLE IF NOT EXISTS receipt_log (agent_label TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, signer TEXT NOT NULL, anchored_at TEXT NOT NULL, checkpoint_json TEXT NOT NULL, PRIMARY KEY (agent_label, seq))');
  }
  private row(r: Record<string, unknown> | undefined): LogEntry | null {
    return r ? { checkpoint: JSON.parse(String(r.checkpoint_json)) as SignedCheckpoint, hash: String(r.hash), signerAddress: String(r.signer), anchoredAt: String(r.anchored_at) } : null;
  }
  append(label: string, e: LogEntry): AppendOutcome {
    const c = e.checkpoint, same = this.get(label, c.seq);
    if (same && same.hash === e.hash) return { ok: true, entry: same, isNew: false };
    const last = this.list(label, Number.MAX_SAFE_INTEGER, 1)[0] ?? null;
    const fits = last
      ? c.seq === last.checkpoint.seq + 1 && c.prev === last.hash && c.totalReceipts === last.checkpoint.totalReceipts + c.receiptCount
      : c.seq === 1;
    if (!fits) return { ok: false, head: last && { seq: last.checkpoint.seq, hash: last.hash } };
    const since = new Date(Date.parse(e.anchoredAt) - 86_400_000).toISOString();
    const [{ n } = { n: 0 }] = this.sql.exec('SELECT COUNT(*) AS n FROM receipt_log WHERE agent_label = ? AND seq > ? AND anchored_at > ?', label, c.seq - 1 - MAX_WINDOWS_PER_DAY, since).toArray() as { n: number }[];
    if (Number(n) >= MAX_WINDOWS_PER_DAY) return { ok: false, tooMany: true, head: last && { seq: last.checkpoint.seq, hash: last.hash } };
    this.sql.exec('INSERT INTO receipt_log (agent_label, seq, hash, signer, anchored_at, checkpoint_json) VALUES (?, ?, ?, ?, ?, ?)', label, c.seq, e.hash, e.signerAddress, e.anchoredAt, JSON.stringify(c));
    return { ok: true, entry: e, isNew: true };
  }
  get(label: string, seq: number): LogEntry | null {
    return this.row(this.sql.exec('SELECT * FROM receipt_log WHERE agent_label = ? AND seq = ?', label, seq).toArray()[0] as Record<string, unknown> | undefined);
  }
  list(label: string, before: number, limit = PAGE): LogEntry[] {
    return this.sql.exec('SELECT * FROM receipt_log WHERE agent_label = ? AND seq < ? ORDER BY seq DESC LIMIT ?', label, before, limit).toArray().map((r) => this.row(r as Record<string, unknown>)!);
  }
}

const bad = (error: string, status = 400, extra: Record<string, unknown> = {}) => json({ ok: false, error, ...extra }, status);

export async function handleReceiptLogPost(req: Request, deps: ReceiptLogDeps): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const b = await readJsonBody(req);
  if (!b.ok) return b.res;
  const v = inspectCheckpoint(b.body);
  if (!v.ok) return bad(v.error);
  const label = sanitizeAgentCardPaliasLabel(v.checkpoint.agentPalias);
  if (!label || label + '.passki.eth' !== v.checkpoint.agentPalias) return bad('agentPalias must be <name>.passki.eth');
  const now = deps.now?.() ?? new Date();
  if (Date.parse(v.checkpoint.closedAt) > now.getTime() && !checkIssuedAt(v.checkpoint.closedAt, now.getTime())) return bad('closedAt is in the future');
  // Turns random keys away before the slow signature check. A name's key is public, so the rate limit is still needed.
  const bound = await boundTo(deps, label, v.signerAddress);
  if (!bound.ok) return bound.res;
  const signed = verifyCheckpoint(b.body);
  if (!signed.ok) return bad(signed.error);
  const r = await deps.store.append(label, { checkpoint: v.checkpoint, hash: v.hash, signerAddress: v.signerAddress, anchoredAt: now.toISOString() });
  if (!r.ok && r.tooMany) return bad('too many windows today; use longer windows', 429);
  if (!r.ok) return bad('this window does not follow the last one Passki has for ' + v.checkpoint.agentPalias, 409, { head: r.head });
  return json({ ok: true, agentPalias: v.checkpoint.agentPalias, seq: v.checkpoint.seq, hash: v.hash, anchoredAt: r.entry.anchoredAt }, r.isNew ? 201 : 200);
}

export async function handleReceiptLogGet(req: Request, rawName: string, rawSeq: string | undefined, deps: Pick<ReceiptLogDeps, 'store'>): Promise<Response> {
  if (!deps.store) return bad('storage unavailable', 503);
  const label = sanitizeAgentCardPaliasLabel(rawName);
  if (!label) return bad('invalid agent name');
  const number = (s: string) => (/^[1-9]\d{0,14}$/.test(s) ? Number(s) : null);
  if (rawSeq !== undefined) {
    const seq = number(rawSeq);
    const e = seq ? await deps.store.get(label, seq) : null;
    return e ? json({ ok: true, ...e }, 200) : bad('no such window', 404);
  }
  const before = new URL(req.url).searchParams.get('before');
  const from = before === null ? Number.MAX_SAFE_INTEGER : number(before);
  if (!from) return bad('before must be a window number');
  const rows = await deps.store.list(label, from);
  return json({
    ok: true, agentPalias: label + '.passki.eth', windows: rows[0] && before === null ? rows[0].checkpoint.seq : undefined,
    checkpoints: rows.map((e) => ({ ...e.checkpoint, anchoredAt: e.anchoredAt })), ...(rows.at(-1) && rows.at(-1)!.checkpoint.seq > 1 ? { before: rows.at(-1)!.checkpoint.seq } : {}),
  }, 200);
}
