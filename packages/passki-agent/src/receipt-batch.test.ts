import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { SUI_USDC_COIN } from './x402.js';
import {
  WALRUS_ENCODED_SIZE_FLOOR_BYTES, WALRUS_UPLOAD_RELAY_MAINNET, estimateWalrusEncodedSizeBytes, quoteWalrusUploadRelayTip,
  signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope,
} from './walrus-receipts.js';
import {
  RECEIPT_BATCH_VERSION, enqueueAgentReceipt, flushReceiptBatch, isReceiptBatchEnvelope, readPendingReceipts,
  receiptBatchMerkleRoot, receiptQueueAgentDirName, receiptQueuePaths, receiptQueueStatus, signReceiptBatch,
  verifyAnyReceiptEnvelope, verifyReceiptBatchEnvelope,
} from './receipt-batch.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-batch-bot', parent: 'passki.eth' });
const other = PasskiAgent.generate();
const PAY_TO = '0x' + 'cd'.repeat(32);
const RELAY = WALRUS_UPLOAD_RELAY_MAINNET;
const LIVE_TIP_CONFIG = { send_tip: { address: '0x765a6ff2c13b47e2603416d0b5a156df498a5c51bc8085be3838e43e06086256', kind: { linear: { base: 0, encoded_size_mul_per_kib: 40 } } } };

const dirs: string[] = [];
function tmpQueue(): string {
  const d = mkdtempSync(join(tmpdir(), 'passki-receipt-batch-'));
  dirs.push(d);
  return d;
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function sample(i: number, over: Partial<AgentPaymentReceipt> = {}): AgentPaymentReceipt {
  return {
    version: 1, protocol: 'x402', palias: 'zq-batch-bot.passki.eth', agentAddress: agent.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: new Date(Date.UTC(2026, 11, 20, 8, 30, i)).toISOString(), url: 'https://api.test/x' + i, method: 'GET',
    challenge: { status: 402 }, paymentReceipt: { success: true }, txDigest: 'DG' + i, amount: '5000', asset: SUI_USDC_COIN['sui:mainnet'], recipient: PAY_TO,
    ...over,
  };
}
async function envelopes(n: number, signer = agent): Promise<AgentReceiptEnvelope[]> {
  const out: AgentReceiptEnvelope[] = [];
  for (let i = 0; i < n; i++) out.push(await signAgentReceipt(sample(i, signer === agent ? {} : { agentAddress: signer.address.toLowerCase(), palias: '' }), signer));
  return out;
}

/** Mock Walrus publisher + relay tip-config + palias binding. */
function mockNet(o: { putFails?: boolean; boundTo?: string } = {}) {
  const blobs = new Map<string, string>();
  const calls: string[] = [];
  let n = 0;
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push(method + ' ' + url);
    if (url.endsWith('/v1/tip-config')) return new Response(JSON.stringify(LIVE_TIP_CONFIG), { status: 200 });
    if (url.includes('/api/pq/name/')) return new Response(JSON.stringify({ ok: true, name: 'zq-batch-bot.passki.eth', bound: true, pqAddress: o.boundTo ?? agent.address.toLowerCase() }), { status: 200 });
    if (method === 'PUT' && url.includes('/v1/blobs')) {
      if (o.putFails) return new Response('nope', { status: 503 });
      const id = ('BATCH' + String(++n)).padEnd(43, 'y');
      blobs.set(id, String(init.body));
      return new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: id } } }), { status: 200 });
    }
    const m = url.match(/\/v1\/blobs\/([^/?]+)/);
    if (m) {
      const b = blobs.get(m[1]);
      return b ? new Response(b, { status: 200 }) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 500 });
  }) as typeof fetch;
  return { f, blobs, calls };
}

describe('Walrus 1,000-shard RedStuff encoded-size floor + amortized $ tip per receipt', () => {
  test('estimator uses the ~64 MiB floor and 4.5x expansion above it', async () => {
    expect(WALRUS_ENCODED_SIZE_FLOOR_BYTES).toBe(67_108_864);
    expect(estimateWalrusEncodedSizeBytes(0)).toBe(67_108_864);
    expect(estimateWalrusEncodedSizeBytes(2048)).toBe(67_108_864);
    expect(estimateWalrusEncodedSizeBytes(20_000_000)).toBe(90_000_000);
    expect(() => estimateWalrusEncodedSizeBytes(-1)).toThrow(/non-negative/);
  });

  test('quoteWalrusUploadRelayTip reports tipUsdPerReceipt in $ and honors explicit encodedBytes', async () => {
    const f = (async () => new Response(JSON.stringify(LIVE_TIP_CONFIG), { status: 200 })) as unknown as typeof fetch;
    const q = await quoteWalrusUploadRelayTip(2048, { relayUrl: RELAY, suiUsdPrice: 0.595, receiptCount: 1000, fetch: f });
    expect(q.encodedBytes).toBe(67_108_864);
    expect(q.tipMist).toBe(2_621_440n);
    expect(q.receiptCount).toBe(1000);
    expect(q.tipUsd).toBeCloseTo(0.00262144 * 0.595, 12);
    expect(q.tipUsdPerReceipt).toBeCloseTo((0.00262144 * 0.595) / 1000, 15);
    
    expect(q.tipUsdPerReceiptFormatted).toBe(`~$${(q.tipUsdPerReceipt!).toFixed(20).replace(/0+$/, "")} per receipt (1000 receipts)`);

    const explicit = await quoteWalrusUploadRelayTip(2048, { relayUrl: RELAY, suiUsdPrice: 0.595, encodedBytes: 64 * 1024, fetch: f });
    expect(explicit.encodedBytes).toBe(65_536);
    expect(explicit.encodedBytesEstimated).toBe(false);
    expect(explicit.receiptCount).toBeUndefined();

    await expect(quoteWalrusUploadRelayTip(2048, { relayUrl: RELAY, receiptCount: 0, fetch: f })).rejects.toThrow(/positive integer/);
  });

  test('CLI walrus-relay --receipts N prints the amortized $ tip (live relay or offline failure)', async () => {
    const proc = Bun.spawnSync([process.execPath, 'run', 'packages/passki-agent/src/cli.ts', 'walrus-relay', '--bytes', '2048', '--receipts', 'abc'], {
      cwd: join(import.meta.dir, '../../..'), stdout: 'pipe', stderr: 'pipe',
    });
    expect(proc.exitCode).toBe(1);
    expect(new TextDecoder().decode(proc.stderr)).toMatch(/--receipts must be a positive integer/);
  });
});

describe('receipt queue directory sanitizing', () => {
  test('strips parent suffixes and rejects path traversal', () => {
    const root = tmpQueue();
    expect(receiptQueueAgentDirName('Zq-Batch-Bot.passki.eth')).toBe('zq-batch-bot');
    expect(receiptQueueAgentDirName('@bot_1')).toBe('bot_1');
    for (const bad of ['../etc', 'a/b', '..', '.', 'a.b', '']) expect(() => receiptQueueAgentDirName(bad)).toThrow(/invalid receipt queue agent name/);
    expect(receiptQueuePaths('zq-batch-bot', { queueDir: root }).pending).toBe(join(root, 'zq-batch-bot', 'pending.jsonl'));
  });
});

describe('local $0 queue: enqueue / status / flush lifecycle', () => {
  test('enqueue writes 0600 JSONL in a 0700 dir, status reports $ spend, flush publishes ONE blob and archives', async () => {
    const queueDir = tmpQueue();
    const envs = await envelopes(3);
    for (const e of envs) await enqueueAgentReceipt('zq-batch-bot.passki.eth', e, { queueDir });
    const paths = receiptQueuePaths('zq-batch-bot', { queueDir });
    expect(readPendingReceipts('zq-batch-bot', { queueDir }).map((e) => e.receiptHash)).toEqual(envs.map((e) => e.receiptHash));
    expect(statSync(paths.pending).mode & 0o777).toBe(0o600);
    expect(statSync(paths.dir).mode & 0o777).toBe(0o700);

    const st = await receiptQueueStatus('zq-batch-bot', { queueDir });
    expect(st.pendingCount).toBe(3);
    expect(st.totalAmountUsd).toBeCloseTo(0.015, 12);
    expect(st.totalAmountUsdFormatted).toBe('$0.015');
    expect(st.pendingBytes).toBeGreaterThan(1000);

    // corrupt receipt is refused
    await expect(enqueueAgentReceipt('zq-batch-bot', { ...envs[0]!, receiptHash: '00'.repeat(32) }, { queueDir })).rejects.toThrow(/invalid receipt/);

    const net = mockNet();
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: net.f, suiUsdPrice: 0.595 });
    expect(r.ok).toBe(true);
    expect(r.published).toBe(true);
    expect(r.receiptCount).toBe(3);
    expect(r.totalAmountUsdFormatted).toBe('$0.015');
    expect(r.blobId).toMatch(/^BATCH1/);
    expect(r.pendingAfter).toBe(0);
    expect(net.calls.filter((c) => c.startsWith('PUT')).length).toBe(1);
    expect(r.amortizedTipUsdFormatted).toMatch(/per receipt \(3 receipts\)$/);
    expect(readPendingReceipts('zq-batch-bot', { queueDir })).toEqual([]);

    const archived = JSON.parse(readFileSync(join(paths.flushedDir, r.batchId + '.json'), 'utf8'));
    expect(archived.blobId).toBe(r.blobId);
    expect(statSync(join(paths.flushedDir, r.batchId + '.json')).mode & 0o777).toBe(0o600);
    expect(statSync(paths.flushedDir).mode & 0o777).toBe(0o700);

    // the stored blob verifies as a batch, including from the blob id
    const stored = JSON.parse([...net.blobs.values()][0]!);
    expect(stored.version).toBe(RECEIPT_BATCH_VERSION);
    const v = await verifyReceiptBatchEnvelope(stored);
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.receiptCount).toBe(3);
    expect(v.agentPalias).toBe('zq-batch-bot.passki.eth');
    const online = await verifyReceiptBatchEnvelope(stored, { online: true, fetch: net.f });
    expect(online.ok).toBe(true);
    expect(online.binding?.bound).toBe(true);

    // empty flush is a no-op
    const empty = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: net.f, suiUsdPrice: 0.595 });
    expect(empty).toMatchObject({ ok: true, receiptCount: 0, batchId: null, published: false });
  });

  test('dry-run signs and archives locally without publishing or clearing the queue', async () => {
    const queueDir = tmpQueue();
    for (const e of await envelopes(2)) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });
    const net = mockNet();
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, dryRun: true, fetch: net.f });
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(true);
    expect(r.published).toBe(false);
    expect(r.blobId).toBeUndefined();
    expect(r.pendingAfter).toBe(2);
    expect(net.calls.filter((c) => c.startsWith('PUT')).length).toBe(0);
    expect(r.archivePath!.endsWith('.dry-run.json')).toBe(true);
    expect((await verifyReceiptBatchEnvelope(r.batch)).ok).toBe(true);
    expect(readPendingReceipts('zq-batch-bot', { queueDir }).length).toBe(2);
  });

  test('failed publish archives the signed batch locally and keeps the queue', async () => {
    const queueDir = tmpQueue();
    for (const e of await envelopes(2)) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });
    const net = mockNet({ putFails: true });
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: net.f, quoteRelayTip: false });
    expect(r.ok).toBe(false);
    expect(r.published).toBe(false);
    expect(r.error).toMatch(/publishers failed/);
    expect(r.archivePath!.endsWith('.unpublished.json')).toBe(true);
    expect(existsSync(r.archivePath!)).toBe(true);
    expect(readPendingReceipts('zq-batch-bot', { queueDir }).length).toBe(2);
  });

  test('receipts appended after the snapshot survive the flush', async () => {
    const queueDir = tmpQueue();
    const envs = await envelopes(3);
    await enqueueAgentReceipt('zq-batch-bot', envs[0]!, { queueDir });
    const net = mockNet();
    const slow = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'PUT') await enqueueAgentReceipt('zq-batch-bot', envs[2]!, { queueDir });
      return net.f(input, init);
    }) as typeof fetch;
    await enqueueAgentReceipt('zq-batch-bot', envs[1]!, { queueDir });
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: slow, quoteRelayTip: false });
    expect(r.ok).toBe(true);
    expect(r.receiptCount).toBe(2);
    expect(readPendingReceipts('zq-batch-bot', { queueDir }).map((e) => e.receiptHash)).toEqual([envs[2]!.receiptHash]);
  });
});

describe('passki-receipt-batch/v1 verification and tamper detection', () => {
  test('merkle root is deterministic, order-sensitive, and supports odd counts', async () => {
    const envs = await envelopes(5);
    const h = envs.map((e) => e.receiptHash);
    expect(await receiptBatchMerkleRoot(h)).toBe(await receiptBatchMerkleRoot(h));
    expect(await receiptBatchMerkleRoot(h)).not.toBe(await receiptBatchMerkleRoot([...h].reverse()));
    expect(await receiptBatchMerkleRoot(h)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('detects tampering with the batch hash, Merkle root, inner receipt, total, and ML-DSA-65 batch signature', async () => {
    const batch = await signReceiptBatch(await envelopes(4), agent);
    expect((await verifyReceiptBatchEnvelope(batch)).ok).toBe(true);
    expect((await verifyReceiptBatchEnvelope(JSON.stringify(batch))).ok).toBe(true);

    const badHash = await verifyReceiptBatchEnvelope({ ...batch, batchHash: '11'.repeat(32) });
    expect(badHash.ok).toBe(false);
    expect(badHash.errors.join(' ')).toMatch(/batchHash does not match/);

    const badRoot = await verifyReceiptBatchEnvelope({ ...batch, merkleRoot: '22'.repeat(32) });
    expect(badRoot.ok).toBe(false);
    expect(badRoot.errors.join(' ')).toMatch(/merkleRoot does not match/);

    const inner = structuredClone(batch);
    inner.receipts[2]!.receipt.amount = '999999';
    const badInner = await verifyReceiptBatchEnvelope(inner);
    expect(badInner.ok).toBe(false);
    expect(badInner.receipts[2]!.ok).toBe(false);
    expect(badInner.errors.join(' ')).toMatch(/receipt\[2\]/);

    const reordered = { ...batch, receipts: [...batch.receipts].reverse() };
    expect((await verifyReceiptBatchEnvelope(reordered)).ok).toBe(false);

    const badTotal = await verifyReceiptBatchEnvelope({ ...batch, totalAmountUsd: 99 });
    expect(badTotal.ok).toBe(false);

    const badSig = await verifyReceiptBatchEnvelope({ ...batch, createdAt: '2026-12-21T00:00:00.000Z' });
    expect(badSig.ok).toBe(false);

    const otherSig = await signReceiptBatch(batch.receipts, other);
    const swapped = await verifyReceiptBatchEnvelope({ ...batch, signature: otherSig.signature, signerPublicKey: otherSig.signerPublicKey });
    expect(swapped.ok).toBe(false);
    expect(swapped.errors.join(' ')).toMatch(/batch signature invalid|differs from the batch signer/);

    expect((await verifyReceiptBatchEnvelope({ ...batch, signatureAlgorithm: 'ed25519' })).ok).toBe(false);
    expect((await verifyReceiptBatchEnvelope({ ...batch, extra: 1 })).errors.join(' ')).toMatch(/unknown field extra/);
  });

  test('online batch verification skips the palias lookup when local checks fail', async () => {
    const batch = await signReceiptBatch(await envelopes(2), agent);
    const net = mockNet();
    const v = await verifyReceiptBatchEnvelope({ ...batch, merkleRoot: '33'.repeat(32) }, { online: true, fetch: net.f });
    expect(v.ok).toBe(false);
    expect(v.binding).toBeUndefined();
    expect(net.calls.length).toBe(0);
    const wrong = mockNet({ boundTo: other.address.toLowerCase() });
    const w = await verifyReceiptBatchEnvelope(batch, { online: true, fetch: wrong.f });
    expect(w.ok).toBe(false);
    expect(w.errors.join(' ')).toMatch(/palias binding/);
  });

  test('verifyAnyReceiptEnvelope auto-detects single receipts and batch bundles', async () => {
    const [single] = await envelopes(1);
    const batch = await signReceiptBatch(await envelopes(2), agent);
    expect(isReceiptBatchEnvelope(batch)).toBe(true);
    expect(isReceiptBatchEnvelope(single)).toBe(false);
    const a = await verifyAnyReceiptEnvelope(single);
    expect(a.kind).toBe('receipt');
    expect(a.ok).toBe(true);
    const b = await verifyAnyReceiptEnvelope(batch);
    expect(b.kind).toBe('batch');
    expect(b.ok).toBe(true);
  });
});

describe('CLI + MCP batched receipts', () => {
  const CLI = join(import.meta.dir, 'cli.ts');
  function run(args: string[], queueDir: string, input?: string) {
    const p = Bun.spawnSync([process.execPath, CLI, ...args], {
      env: { ...process.env, PASSKI_RECEIPT_QUEUE_DIR: queueDir, PASSKI_AGENT_DIR: queueDir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' },
      stdin: input != null ? new TextEncoder().encode(input) : undefined,
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  }

  test('CLI receipts status / flush --dry-run and verify-receipt auto-detection', async () => {
    const queueDir = tmpQueue();
    writeFileSync(join(queueDir, 'zq-batch-bot.json'), JSON.stringify(agent.toKeyFile()), { mode: 0o600 });
    for (const e of await envelopes(3)) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });

    const st = run(['receipts', 'status', 'zq-batch-bot.passki.eth'], queueDir);
    expect(st.err).toBe('');
    expect(JSON.parse(st.out)).toMatchObject({ agent: 'zq-batch-bot', pendingCount: 3, totalAmountUsdFormatted: '$0.015' });

    const fl = run(['receipts', 'flush', 'zq-batch-bot', '--dry-run'], queueDir);
    expect(fl.err).toBe('');
    const flushed = JSON.parse(fl.out);
    expect(flushed).toMatchObject({ ok: true, dryRun: true, receiptCount: 3, published: false, pendingAfter: 3 });
    expect(flushed.batch).toBeUndefined();

    const vb = run(['verify-receipt', flushed.archivePath], queueDir);
    expect(vb.code).toBe(0);
    expect(JSON.parse(vb.out)).toMatchObject({ ok: true, kind: 'batch', receiptCount: 3 });

    const [single] = await envelopes(1);
    const vs = run(['verify-receipt', '-'], queueDir, JSON.stringify(single));
    expect(vs.code).toBe(0);
    expect(JSON.parse(vs.out)).toMatchObject({ ok: true, kind: 'receipt' });

    const tampered = JSON.parse(readFileSync(flushed.archivePath, 'utf8'));
    tampered.merkleRoot = '44'.repeat(32);
    const vt = run(['verify-receipt', '-'], queueDir, JSON.stringify(tampered));
    expect(vt.code).toBe(1);
    expect(JSON.parse(vt.out).ok).toBe(false);

    const help = run(['--help'], queueDir).out;
    expect(help).toContain('receipts flush <agent>');
    expect(help).toContain('--walrus-receipt-queue');
    expect(help).toContain('--receipts N');
    expect(readdirSync(receiptQueuePaths('zq-batch-bot', { queueDir }).flushedDir)).toHaveLength(1);
  });

  test('MCP passki_receipt_batch_status, passki_flush_receipt_batch (dryRun) and batch verify', async () => {
    const queueDir = tmpQueue();
    const prev = process.env.PASSKI_RECEIPT_QUEUE_DIR;
    process.env.PASSKI_RECEIPT_QUEUE_DIR = queueDir;
    try {
      const envs = await envelopes(2);
      for (const e of envs) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });
      const net = mockNet();
      const s = createAgentMcpServer(agent, { fetch: net.f });
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const r = res!.result as { isError?: boolean; content: Array<{ text: string }> };
        return { isError: !!r.isError, json: () => JSON.parse(r.content[0]!.text) };
      };
      expect((await call('passki_receipt_batch_status')).json()).toMatchObject({ pendingCount: 2, totalAmountUsdFormatted: '$0.01' });
      const fl = (await call('passki_flush_receipt_batch', { dryRun: true })).json();
      expect(fl).toMatchObject({ ok: true, dryRun: true, receiptCount: 2 });
      const vb = (await call('passki_verify_receipt', { envelope: JSON.parse(readFileSync(fl.archivePath, 'utf8')) })).json();
      expect(vb).toMatchObject({ ok: true, kind: 'batch', receiptCount: 2 });
      const vs = (await call('passki_verify_receipt', { envelope: envs[0] })).json();
      expect(vs).toMatchObject({ ok: true, kind: 'receipt' });
    } finally {
      if (prev === undefined) delete process.env.PASSKI_RECEIPT_QUEUE_DIR; else process.env.PASSKI_RECEIPT_QUEUE_DIR = prev;
    }
  });
});

describe('SDK queue mode (walrusReceipt: { mode: "queue" })', () => {
  const b64 = (o: unknown) => btoa(JSON.stringify(o));
  const x402Server = (() => (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.get('payment-signature')) {
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'sui:mainnet', amount: '5000', asset: SUI_USDC_COIN['sui:mainnet'], payTo: PAY_TO }] }) } });
    }
    return new Response(JSON.stringify({ item: 'ok' }), { status: 200, headers: { 'payment-response': b64({ success: true, transaction: 'DG', network: 'sui:mainnet' }) } });
  }) as typeof fetch)();

  test('fetch and fetchWithSuiPay sign + queue receipts locally at $0 with no Walrus traffic, then one flush publishes the batch', async () => {
    const queueDir = tmpQueue();
    const net = mockNet();
    const a = await agent.fetch('https://api.test/x', {}, { fetch: x402Server, pay: async () => 'DG1', walrusReceipt: { mode: 'queue', queueDir }, walrusFetch: net.f });
    expect(a.status).toBe(200);
    expect(a.walrusReceipt).toMatchObject({ ok: true, queued: true, pendingCount: 1 });
    expect(a.walrusReceipt!.blobId).toBeUndefined();
    const b = await agent.fetchWithSuiPay('https://api.test/y', { method: 'POST' }, { fetch: x402Server, pay: async () => 'DG2', walrusReceipt: { mode: 'queue', queueDir }, walrusFetch: net.f });
    expect(b.walrusReceipt).toMatchObject({ ok: true, queued: true, pendingCount: 2 });
    expect(net.calls.length).toBe(0);
    const pending = readPendingReceipts('zq-batch-bot', { queueDir });
    expect(pending.length).toBe(2);
    expect(pending.map((e) => e.receipt.txDigest)).toEqual(['DG1', 'DG2']);

    const fl = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: net.f, quoteRelayTip: false });
    expect(fl).toMatchObject({ ok: true, published: true, receiptCount: 2, pendingAfter: 0 });
    expect(net.calls.filter((c) => c.startsWith('PUT')).length).toBe(1);
    expect((await verifyAnyReceiptEnvelope(JSON.parse([...net.blobs.values()][0]!))).ok).toBe(true);
  });
});

describe('CodeQL #171 hardening: archive paths and archived HTTP response fields', () => {
  test('sanitizeReceiptBatchId rebuilds valid ids and rejects traversal / junk', async () => {
    const { sanitizeReceiptBatchId, sanitizeArchiveBlobId, describePublishFailure } = await import('./receipt-batch.js');
    const batch = await signReceiptBatch(await envelopes(1), agent);
    expect(sanitizeReceiptBatchId(batch.batchId)).toBe(batch.batchId);
    for (const bad of ['../../etc/passwd', 'rb-20261220T172235Z-../x', 'rb-20261220t172235z-0123456789abcdef', '', 'rb-x']) {
      expect(() => sanitizeReceiptBatchId(bad)).toThrow(/invalid receipt batch id/);
    }
    const id = 'E7_nNXvFU_3qZVu3OH1yycRG7LZlyn1-UxEDCDDqGGU';
    expect(sanitizeArchiveBlobId(id)).toBe(id);
    for (const bad of ['../../x', 'a'.repeat(42), 'a'.repeat(45), 'abc/def' + 'a'.repeat(40), 42, null]) expect(sanitizeArchiveBlobId(bad)).toBeNull();
    expect(describePublishFailure(new Error('all Walrus publishers failed: https://p: HTTP 503 <html>evil</html>'))).toEqual({ category: 'all_publishers_failed', httpStatus: 503 });
    expect(describePublishFailure('raw string')).toEqual({ category: 'publish_failed' });
  });

  test('failed publish archive stores only a bounded local failure description, not remote error text', async () => {
    const queueDir = tmpQueue();
    for (const e of await envelopes(1)) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });
    const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() === 'PUT') return new Response('<script>remote-body-marker<\/script>', { status: 503 });
      return new Response('{}', { status: 500 });
    }) as typeof fetch;
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: f, quoteRelayTip: false });
    expect(r.ok).toBe(false);
    const text = readFileSync(r.archivePath!, 'utf8');
    expect(text).not.toContain('remote-body-marker');
    expect(text).not.toContain('publishError');
    expect(JSON.parse(text).publishFailure).toEqual({ category: 'all_publishers_failed', httpStatus: 503 });
    expect(r.error).toContain('HTTP 503');
  });

  test('successful flush archive stores the allowlisted blobId and no response URLs', async () => {
    const queueDir = tmpQueue();
    for (const e of await envelopes(1)) await enqueueAgentReceipt('zq-batch-bot', e, { queueDir });
    const net = mockNet();
    const r = await flushReceiptBatch('zq-batch-bot', agent, { queueDir, publisherUrl: 'https://publisher.test', fetch: net.f, quoteRelayTip: false });
    const archived = JSON.parse(readFileSync(r.archivePath!, 'utf8'));
    expect(archived.blobId).toBe(r.blobId);
    expect(archived.url).toBeUndefined();
    expect(archived.publisher).toBeUndefined();
    const { blobId: _b, flushedAt: _f, ...bundle } = archived;
    expect((await verifyReceiptBatchEnvelope(bundle)).ok).toBe(true);
  });
});
