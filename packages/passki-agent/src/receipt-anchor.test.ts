import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { SUI_USDC_COIN } from './x402.js';
import { signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope } from './walrus-receipts.js';
import {
  enqueueAgentReceipt, fetchAnchoredReceiptBatch, flushReceiptBatch, isReceiptBatchId, readPendingReceipts, receiptQueuePaths,
} from './receipt-batch.js';
import {
  createMemoryReceiptBatchStore,
  handleReceiptBatchAgentList,
  handleReceiptBatchAnchorGet,
  handleReceiptBatchAnchorPost,
} from '../../../src/server/receipt-batch-anchor.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-anchor-bot', parent: 'passki.eth' });
const PAY_TO = '0x' + 'cd'.repeat(32);
const API = 'https://passki.test';

const dirs: string[] = [];
function tmpQueue(): string {
  const d = mkdtempSync(join(tmpdir(), 'passki-receipt-anchor-'));
  dirs.push(d);
  return d;
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function sample(i: number): AgentPaymentReceipt {
  return {
    version: 1, protocol: 'x402', palias: 'zq-anchor-bot.passki.eth', agentAddress: agent.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: new Date(Date.UTC(2026, 11, 21, 9, 0, i)).toISOString(), url: 'https://api.test/x' + i, method: 'GET',
    challenge: { status: 402 }, paymentReceipt: { success: true }, txDigest: 'DG' + i, amount: '5000', asset: SUI_USDC_COIN['sui:mainnet'], recipient: PAY_TO,
  };
}
async function queue(n: number, queueDir: string): Promise<AgentReceiptEnvelope[]> {
  const out: AgentReceiptEnvelope[] = [];
  for (let i = 0; i < n; i++) {
    const e = await signAgentReceipt(sample(i), agent);
    await enqueueAgentReceipt('zq-anchor-bot', e, { queueDir });
    out.push(e);
  }
  return out;
}

/** In-process Passki Worker anchor backed by the real handlers + an in-memory store. */
function anchorNet(o: { boundTo?: string | null; blobId?: string } = {}) {
  const store = createMemoryReceiptBatchStore();
  const calls: string[] = [];
  const deps = {
    store,
    lookupPq: async (label: string) => (label === 'zq-anchor-bot'
      ? { claimed: true, pqAddress: o.boundTo === undefined ? agent.address.toLowerCase() : o.boundTo }
      : { claimed: false, pqAddress: null }),
  };
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push(method + ' ' + url.pathname);
    const req = new Request(url, { method, headers: init.headers as HeadersInit, body: init.body as BodyInit | undefined });
    if (method === 'POST' && url.pathname === '/api/receipts/batch') return handleReceiptBatchAnchorPost(req, deps);
    const m = /^\/api\/receipts\/batch\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && m) return handleReceiptBatchAnchorGet(req, m[1]!, deps);
    const a = /^\/api\/receipts\/agent\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && a) return handleReceiptBatchAgentList(req, a[1]!, deps);
    if (url.pathname.endsWith('/v1/tip-config')) return new Response('{}', { status: 404 });
    if (url.pathname.includes('/api/pq/name/')) {
      return new Response(JSON.stringify({ ok: true, name: 'zq-anchor-bot.passki.eth', bound: true, pqAddress: agent.address.toLowerCase() }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { f, calls, store };
}

describe('passki-agent receipts flush --passki-anchor', () => {
  test('anchors the signed batch on the Worker, archives allowlisted fields, and clears the queue', async () => {
    const queueDir = tmpQueue();
    await queue(3, queueDir);
    const net = anchorNet();
    const r = await flushReceiptBatch('zq-anchor-bot', agent, { queueDir, passkiAnchor: true, passkiApi: API, agentPalias: 'zq-anchor-bot.passki.eth', fetch: net.f });
    expect(r).toMatchObject({ ok: true, anchored: true, published: false, receiptCount: 3, pendingAfter: 0 });
    expect(r.anchorUrl).toBe(API + '/api/receipts/batch/' + r.batchId);
    expect(r.totalAmountUsdFormatted).toBe('$0.015');
    expect(net.calls).toContain('POST /api/receipts/batch');
    expect(net.calls.some((c) => c.includes('/v1/blobs'))).toBe(false);
    expect(readPendingReceipts('zq-anchor-bot', { queueDir })).toHaveLength(0);
    const archived = JSON.parse(readFileSync(r.archivePath!, 'utf8'));
    expect(archived).toMatchObject({ batchId: r.batchId, anchorUrl: r.anchorUrl });

    const fetched = await fetchAnchoredReceiptBatch(r.batchId!, { api: API, fetch: net.f });
    expect((fetched.batch as { batchHash: string }).batchHash).toBe(r.batchHash);
  });

  test('a rejected anchor keeps the queue and archives only a local failure category + HTTP status', async () => {
    const queueDir = tmpQueue();
    await queue(2, queueDir);
    const net = anchorNet({ boundTo: '0x' + 'ee'.repeat(32) });
    const r = await flushReceiptBatch('zq-anchor-bot', agent, { queueDir, passkiAnchor: true, passkiApi: API, agentPalias: 'zq-anchor-bot.passki.eth', fetch: net.f });
    expect(r.ok).toBe(false);
    expect(r.anchored).toBe(false);
    expect(r.pendingAfter).toBe(2);
    expect(r.archivePath!.endsWith('.unpublished.json')).toBe(true);
    const archived = JSON.parse(readFileSync(r.archivePath!, 'utf8'));
    expect(archived.publishFailure).toEqual({ category: 'passki_anchor_failed', httpStatus: 403 });
    expect(JSON.stringify(archived)).not.toContain('not the ML-DSA-65 key');
  });

  test('dry-run never contacts the anchor', async () => {
    const queueDir = tmpQueue();
    await queue(1, queueDir);
    const net = anchorNet();
    const r = await flushReceiptBatch('zq-anchor-bot', agent, { queueDir, dryRun: true, passkiAnchor: true, passkiApi: API, fetch: net.f, quoteRelayTip: false });
    expect(r).toMatchObject({ ok: true, dryRun: true, pendingAfter: 1 });
    expect(net.calls).not.toContain('POST /api/receipts/batch');
  });

  test('rejects a non-http(s) API base before any request', async () => {
    const queueDir = tmpQueue();
    await queue(1, queueDir);
    const net = anchorNet();
    const r = await flushReceiptBatch('zq-anchor-bot', agent, { queueDir, passkiAnchor: true, passkiApi: 'file:///etc/passwd', fetch: net.f, quoteRelayTip: false });
    expect(r.ok).toBe(false);
    expect(net.calls).toHaveLength(0);
  });
});

describe('CLI + MCP Passki anchor wiring', () => {
  const CLI = join(import.meta.dir, 'cli.ts');

  test('CLI --passki-anchor flushes to the anchor and verify-receipt <rb-id> verifies the anchored batch', async () => {
    const queueDir = tmpQueue();
    writeFileSync(join(queueDir, 'zq-anchor-bot.json'), JSON.stringify(agent.toKeyFile()), { mode: 0o600 });
    await queue(2, queueDir);
    // Serve the anchor over a local HTTP server using the real Worker handlers.
    const net = anchorNet();
    const server = Bun.serve({ port: 0, fetch: (req) => net.f(req.url, { method: req.method, headers: req.headers, body: req.method === 'POST' ? req.body : undefined, duplex: 'half' } as RequestInit) });
    const api = 'http://127.0.0.1:' + server.port;
    // Async spawn: the in-process anchor server must keep serving while the CLI runs.
    const run = async (args: string[]) => {
      const p = Bun.spawn([process.execPath, CLI, ...args], { env: { ...process.env, PASSKI_RECEIPT_QUEUE_DIR: queueDir, PASSKI_AGENT_DIR: queueDir, PASSKI_AGENT_KEY: '' }, stdout: 'pipe', stderr: 'pipe' });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, out, err };
    };
    try {
      const fl = await run(['receipts', 'flush', 'zq-anchor-bot', '--passki-anchor', '--api', api]);
      expect(fl.err).toBe('');
      const flushed = JSON.parse(fl.out);
      expect(flushed).toMatchObject({ ok: true, anchored: true, receiptCount: 2, pendingAfter: 0, totalAmountUsdFormatted: '$0.01' });
      expect(isReceiptBatchId(flushed.batchId)).toBe(true);

      const v = await run(['verify-receipt', flushed.batchId, '--online', '--api', api]);
      expect(v.code).toBe(0);
      expect(JSON.parse(v.out)).toMatchObject({ ok: true, kind: 'batch', receiptCount: 2, binding: { bound: true } });

      const missing = await run(['verify-receipt', 'rb-20261221T000000Z-ffffffffffffffff', '--api', api]);
      expect(missing.code).not.toBe(0);

      const h = await run(['--help']); const help = h.out + h.err;
      expect(help).toContain('--passki-anchor');
      expect(help).toContain('rb-batchId');
    } finally {
      server.stop(true);
    }
  });

  test('MCP passki_flush_receipt_batch passkiAnchor + passki_verify_receipt by batchId', async () => {
    const queueDir = tmpQueue();
    const prev = process.env.PASSKI_RECEIPT_QUEUE_DIR;
    process.env.PASSKI_RECEIPT_QUEUE_DIR = queueDir;
    try {
      await queue(2, queueDir);
      const net = anchorNet();
      const s = createAgentMcpServer(agent, { fetch: net.f, api: API });
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const r = res!.result as { isError?: boolean; content: Array<{ text: string }> };
        return { isError: !!r.isError, json: () => JSON.parse(r.content[0]!.text) };
      };
      const fl = (await call('passki_flush_receipt_batch', { passkiAnchor: true })).json();
      expect(fl).toMatchObject({ ok: true, anchored: true, receiptCount: 2, pendingAfter: 0 });
      const v = (await call('passki_verify_receipt', { batchId: fl.batchId, online: true })).json();
      expect(v).toMatchObject({ ok: true, kind: 'batch', receiptCount: 2 });
      const v2 = (await call('passki_verify_receipt', { blobId: fl.batchId })).json();
      expect(v2).toMatchObject({ ok: true, kind: 'batch' });
      expect(existsSync(receiptQueuePaths('zq-anchor-bot', { queueDir }).flushedDir)).toBe(true);
      expect(readdirSync(receiptQueuePaths('zq-anchor-bot', { queueDir }).flushedDir)).toEqual([fl.batchId + '.json']);
    } finally {
      if (prev === undefined) delete process.env.PASSKI_RECEIPT_QUEUE_DIR; else process.env.PASSKI_RECEIPT_QUEUE_DIR = prev;
    }
  });
});
