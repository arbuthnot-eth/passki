import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import { SUI_USDC_COIN } from '../../../packages/passki-agent/src/x402.js';
import { signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope } from '../../../packages/passki-agent/src/walrus-receipts.js';
import { signReceiptBatch, type SignedReceiptBatchEnvelope } from '../../../packages/passki-agent/src/receipt-batch.js';
import {
  createMemoryReceiptBatchStore,
  handleReceiptBatchAgentList,
  handleReceiptBatchAnchorGet,
  handleReceiptBatchAnchorPost,
  sanitizeAnchorBatchId,
  sanitizeAnchorPaliasLabel,
  type ReceiptBatchAnchorDeps,
} from '../receipt-batch-anchor.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'anchor-bot', parent: 'passki.eth' });
const stranger = PasskiAgent.generate();
const PAY_TO = '0x' + 'cd'.repeat(32);

function sample(i: number, signer = agent): AgentPaymentReceipt {
  return {
    version: 1, protocol: 'x402', palias: 'anchor-bot.passki.eth', agentAddress: signer.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: new Date(Date.UTC(2026, 11, 21, 8, 30, i)).toISOString(), url: 'https://api.test/x' + i, method: 'GET',
    challenge: { status: 402 }, paymentReceipt: { success: true }, txDigest: 'DG' + i, amount: '5000', asset: SUI_USDC_COIN['sui:mainnet'], recipient: PAY_TO,
  };
}
async function envelopes(n: number, signer = agent): Promise<AgentReceiptEnvelope[]> {
  const out: AgentReceiptEnvelope[] = [];
  for (let i = 0; i < n; i++) out.push(await signAgentReceipt(sample(i, signer), signer));
  return out;
}
async function batch(n = 3, opts: { signer?: typeof agent; batchId?: string; palias?: string } = {}): Promise<SignedReceiptBatchEnvelope> {
  const signer = opts.signer ?? agent;
  return signReceiptBatch(await envelopes(n, signer), signer, { agentPalias: opts.palias ?? 'anchor-bot.passki.eth', ...(opts.batchId ? { batchId: opts.batchId } : {}) });
}

function deps(over: Partial<ReceiptBatchAnchorDeps> = {}): ReceiptBatchAnchorDeps & { store: NonNullable<ReceiptBatchAnchorDeps['store']> } {
  return {
    store: createMemoryReceiptBatchStore(),
    lookupPq: async (label) => (label === 'anchor-bot' ? { claimed: true, pqAddress: agent.address.toLowerCase() } : { claimed: false, pqAddress: null }),
    ...over,
  } as ReceiptBatchAnchorDeps & { store: NonNullable<ReceiptBatchAnchorDeps['store']> };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://passki.xyz/api/receipts/batch', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const get = (path: string) => new Request('https://passki.xyz' + path);

describe('receipt batch anchor sanitizers', () => {
  test('batch ids and paliases are strictly validated', () => {
    expect(sanitizeAnchorBatchId('rb-20261221T083000Z-0123456789abcdef')).toBe('rb-20261221T083000Z-0123456789abcdef');
    for (const bad of ['rb-20261221T083000Z-0123456789abcde', 'rb-20261221t083000Z-0123456789abcdef', '../rb-20261221T083000Z-0123456789abcdef', 'rb-20261221T083000Z-0123456789ABCDEF', 42, null]) {
      expect(sanitizeAnchorBatchId(bad)).toBeNull();
    }
    expect(sanitizeAnchorPaliasLabel('@Anchor-Bot.passki.eth')).toBe('anchor-bot');
    expect(sanitizeAnchorPaliasLabel('anchor-bot')).toBe('anchor-bot');
    for (const bad of ['ab', '-abc', 'abc-', 'a/b/c', 'abc.whelm.eth', 'abc..passki.eth', 'abc%2e', '']) expect(sanitizeAnchorPaliasLabel(bad)).toBeNull();
  });
});

describe('POST /api/receipts/batch', () => {
  test('anchors a valid batch, serves it by id, and lists it for the agent (newest first)', async () => {
    const d = deps();
    const b1 = await batch(3, { batchId: 'rb-20261221T083000Z-0000000000000001' });
    const r1 = await handleReceiptBatchAnchorPost(post(b1), d);
    expect(r1.status).toBe(201);
    expect(r1.headers.get('access-control-allow-origin')).toBe('*');
    const j1 = await r1.json() as Record<string, unknown>;
    expect(j1).toMatchObject({
      ok: true, batchId: b1.batchId, agentPalias: 'anchor-bot.passki.eth', receiptCount: 3, totalAmountUsd: 0.015,
      merkleRoot: b1.merkleRoot, verifyUrl: 'https://passki.xyz/api/receipts/batch/' + b1.batchId, idempotent: false,
    });
    expect(typeof j1.anchoredAt).toBe('string');

    const g = await handleReceiptBatchAnchorGet(get('/api/receipts/batch/' + b1.batchId), b1.batchId, d);
    expect(g.status).toBe(200);
    expect(g.headers.get('access-control-allow-origin')).toBe('*');
    expect(await g.json()).toMatchObject({ ok: true, batch: { batchId: b1.batchId, batchHash: b1.batchHash }, agentPalias: 'anchor-bot.passki.eth' });

    const b2 = await batch(2, { batchId: 'rb-20261221T090000Z-0000000000000002' });
    d.now = () => new Date(Date.now() + 60_000);
    expect((await handleReceiptBatchAnchorPost(post(b2), d)).status).toBe(201);
    for (const name of ['anchor-bot', 'anchor-bot.passki.eth']) {
      const l = await handleReceiptBatchAgentList(get('/api/receipts/agent/' + name), name, d);
      expect(l.status).toBe(200);
      const lj = await l.json() as { palias: string; count: number; batches: Array<{ batchId: string; totalAmountUsd: number }> };
      expect(lj.palias).toBe('anchor-bot.passki.eth');
      expect(lj.count).toBe(2);
      expect(lj.batches.map((x) => x.batchId)).toEqual([b2.batchId, b1.batchId]);
      expect(lj.batches[0]!.totalAmountUsd).toBe(0.01);
    }
  });

  test('idempotent re-post of the identical batch returns 200; same batchId with a different batchHash returns 409', async () => {
    const d = deps();
    const id = 'rb-20261221T083000Z-00000000000000aa';
    const b = await batch(2, { batchId: id });
    expect((await handleReceiptBatchAnchorPost(post(b), d)).status).toBe(201);
    const again = await handleReceiptBatchAnchorPost(post(b), d);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true, idempotent: true, batchId: id });
    const other = await batch(3, { batchId: id });
    const conflict = await handleReceiptBatchAnchorPost(post(other), d);
    expect(conflict.status).toBe(409);
  });

  test('rejects bodies over 256 KiB with 413 (declared and streamed)', async () => {
    const d = deps();
    const big = JSON.stringify({ pad: 'x'.repeat(256 * 1024) });
    expect((await handleReceiptBatchAnchorPost(post(big), d)).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) { const chunk = new TextEncoder().encode('y'.repeat(64 * 1024)); for (let i = 0; i < 6; i++) c.enqueue(chunk); c.close(); },
    });
    const req = new Request('https://passki.xyz/api/receipts/batch', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect((await handleReceiptBatchAnchorPost(req, d)).status).toBe(413);
  });

  test('rejects malformed JSON, bad schema, and bad batch ids with 400', async () => {
    const d = deps();
    expect((await handleReceiptBatchAnchorPost(post('{nope'), d)).status).toBe(400);
    const b = await batch(2);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, batchId: 'rb-bad' }), d)).status).toBe(400);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, version: 'v0' }), d)).status).toBe(400);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, extra: 1 }), d)).status).toBe(400);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, receipts: [] }), d)).status).toBe(400);
    const { agentPalias: _p, ...noPalias } = b;
    expect((await handleReceiptBatchAnchorPost(post(noPalias), d)).status).toBe(400);
  });

  test('rejects a tampered Merkle root and a tampered batchHash with 400', async () => {
    const d = deps();
    const b = await batch(3);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, merkleRoot: '44'.repeat(32) }), d)).status).toBe(400);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, batchHash: '55'.repeat(32) }), d)).status).toBe(400);
  });

  test('rejects a tampered inner receipt and a forged batch signature with 401', async () => {
    const d = deps();
    const b = await batch(3);
    // Editing an inner receipt without re-signing the batch breaks batchHash first (400).
    const edited = b.receipts.map((e, i) => (i === 1 ? { ...e, receipt: { ...e.receipt, amount: '999999' } } : e));
    expect((await handleReceiptBatchAnchorPost(post({ ...b, receipts: edited }), d)).status).toBe(400);
    // A batch correctly signed by the agent but containing an inner receipt with a corrupted signature is rejected (401).
    const corrupt = b.receipts.map((e, i) => {
      if (i !== 1) return e;
      const s = e.signature;
      return { ...e, signature: s.slice(0, 30) + (s[30] === 'A' ? 'B' : 'A') + s.slice(31) };
    });
    const resigned = await signReceiptBatch(corrupt, agent, { batchId: b.batchId, agentPalias: 'anchor-bot.passki.eth' });
    const tr = await handleReceiptBatchAnchorPost(post(resigned), d);
    expect(tr.status).toBe(401);
    expect(await tr.json()).toMatchObject({ ok: false, error: 'one or more inner receipts failed verification' });

    const forged = await signReceiptBatch(b.receipts, stranger, { batchId: b.batchId, agentPalias: 'anchor-bot.passki.eth' });
    // Claim the registered agent's public key while signing with another key.
    const r = await handleReceiptBatchAnchorPost(post({ ...forged, signerPublicKey: b.signerPublicKey }), d);
    expect(r.status).toBe(401);

    const sig = b.signature;
    const flipped = sig.slice(0, 20) + (sig[20] === 'A' ? 'B' : 'A') + sig.slice(21);
    expect((await handleReceiptBatchAnchorPost(post({ ...b, signature: flipped }), d)).status).toBe(401);
  });

  test('rejects inner receipts signed by a different key than the batch signer', async () => {
    const d = deps();
    const mine = await envelopes(1);
    const theirs = await envelopes(1, stranger);
    const mixed = await signReceiptBatch([...mine, ...theirs], agent, { agentPalias: 'anchor-bot.passki.eth' });
    expect((await handleReceiptBatchAnchorPost(post(mixed), d)).status).toBe(401);
  });

  test('fails closed for unregistered paliases and mismatched registered keys (403)', async () => {
    const b = await batch(2);
    const unreg = deps({ lookupPq: async () => ({ claimed: false, pqAddress: null }) });
    expect((await handleReceiptBatchAnchorPost(post(b), unreg)).status).toBe(403);
    const noPq = deps({ lookupPq: async () => ({ claimed: true, pqAddress: null }) });
    expect((await handleReceiptBatchAnchorPost(post(b), noPq)).status).toBe(403);
    const mismatch = deps({ lookupPq: async () => ({ claimed: true, pqAddress: stranger.address.toLowerCase() }) });
    expect((await handleReceiptBatchAnchorPost(post(b), mismatch)).status).toBe(403);
    const other = await batch(2, { palias: 'someone-else.passki.eth' });
    expect((await handleReceiptBatchAnchorPost(post(other), deps())).status).toBe(403);
    expect((await handleReceiptBatchAnchorPost(post(b), deps({ store: null }))).status).toBe(503);
  });

  test('mirrors to a configured WALRUS_PUBLISHER_URL best-effort and never fails the anchor', async () => {
    const blob = 'A'.repeat(43);
    const okFetch = (async () => new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: blob } } }), { status: 200 })) as unknown as typeof fetch;
    const d = deps({ walrusPublisherUrl: 'https://publisher.example/', fetch: okFetch });
    const b = await batch(1);
    const r = await handleReceiptBatchAnchorPost(post(b), d);
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ walrusBlobId: blob });

    const downFetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const d2 = deps({ walrusPublisherUrl: 'https://publisher.example', fetch: downFetch });
    const b2 = await batch(1);
    const r2 = await handleReceiptBatchAnchorPost(post(b2), d2);
    expect(r2.status).toBe(201);
    expect((await r2.json() as Record<string, unknown>).walrusBlobId).toBeUndefined();

    const evilFetch = (async () => new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: '../../etc/passwd' } } }), { status: 200 })) as unknown as typeof fetch;
    const d3 = deps({ walrusPublisherUrl: 'https://publisher.example', fetch: evilFetch });
    const r3 = await handleReceiptBatchAnchorPost(post(await batch(1)), d3);
    expect((await r3.json() as Record<string, unknown>).walrusBlobId).toBeUndefined();
  });
});

describe('GET /api/receipts/batch/:batchId and /api/receipts/agent/:name', () => {
  test('404 for unknown batch, 400 for invalid ids and names', async () => {
    const d = deps();
    expect((await handleReceiptBatchAnchorGet(get('/x'), 'rb-20261221T083000Z-ffffffffffffffff', d)).status).toBe(404);
    expect((await handleReceiptBatchAnchorGet(get('/x'), '..%2F..%2Fetc', d)).status).toBe(400);
    expect((await handleReceiptBatchAnchorGet(get('/x'), '%E0%A4%A', d)).status).toBe(400);
    expect((await handleReceiptBatchAgentList(get('/x'), 'a/b', d)).status).toBe(400);
    expect((await handleReceiptBatchAgentList(get('/x'), 'nobody', d)).status).toBe(200);
  });

  test('agent index returns at most the latest 50 batches', async () => {
    const d = deps();
    let t = Date.UTC(2026, 11, 21);
    d.now = () => new Date((t += 1000));
    for (let i = 0; i < 53; i++) {
      const b = await batch(1, { batchId: 'rb-20261221T083000Z-' + i.toString(16).padStart(16, '0') });
      expect((await handleReceiptBatchAnchorPost(post(b), d)).status).toBe(201);
    }
    const l = await handleReceiptBatchAgentList(get('/x'), 'anchor-bot', d);
    const lj = await l.json() as { count: number; batches: Array<{ batchId: string }> };
    expect(lj.count).toBe(50);
    expect(lj.batches[0]!.batchId).toBe('rb-20261221T083000Z-' + (52).toString(16).padStart(16, '0'));
  });
});
