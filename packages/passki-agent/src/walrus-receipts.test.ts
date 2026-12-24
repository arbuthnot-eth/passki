import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { SUI_USDC_COIN, type X402Accept } from './x402.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToBase64, bytesToBase64Url } from '../../../src/suipay.js';
import {
  AGENT_RECEIPT_SIGNING_PREFIX, WALRUS_AGGREGATORS_MAINNET, WALRUS_PUBLISHERS_MAINNET, WALRUS_UPLOAD_RELAY_MAINNET, agentReceiptHash,
  buildWalrusRelayTipAuthHash, canonicalJson, captureChallengeFetch, checkPaliasBinding, computeWalrusRelayTipMist,
  estimateWalrusEncodedSizeBytes, fetchAgentReceipt, fetchWalrusUploadRelayTipConfig, isWalrusBlobId,
  parseWalrusUploadRelayTipConfig, publishAgentReceipt, quoteWalrusUploadRelayTip, receiptFromPaidFetch,
  resolveWalrusReceiptOption, sanitizePaliasHandle, signAgentReceipt, uploadBlobToWalrusRelay, verifyAgentReceipt,
  walrusAggregators, walrusBlobIdFromPutResponse, walrusPublishers, walrusUploadRelayUrl,
  type AgentPaymentReceipt, type AgentReceiptEnvelope,
} from './walrus-receipts.js';

const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-receipt-bot', parent: 'passki.eth' });
const other = PasskiAgent.generate();
const PAY_TO = '0x' + 'ab'.repeat(32);

function sample(over: Partial<AgentPaymentReceipt> = {}): AgentPaymentReceipt {
  return {
    version: 1, protocol: 'x402', palias: 'zq-receipt-bot.passki.eth', agentAddress: agent.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: '2026-12-20T08:30:00.000Z', url: 'https://api.test/x', method: 'GET',
    challenge: { status: 402, paymentRequired: { x402Version: 2, accepts: [{ amount: '25000' }] } },
    paymentReceipt: { success: true, transaction: 'DG' }, txDigest: 'DG', amount: '25000', asset: SUI_USDC_COIN['sui:mainnet'], recipient: PAY_TO,
    ...over,
  };
}

/** In-memory Walrus: PUT /v1/blobs stores, GET /v1/blobs/:id serves. Also answers /api/pq/name/:handle. */
function mockNet(o: { boundTo?: string | null; putFails?: boolean; alreadyCertified?: boolean } = {}) {
  const blobs = new Map<string, string>();
  const calls: Array<{ url: string; method: string }> = [];
  let n = 0;
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url.includes('/api/pq/name/')) {
      const handle = decodeURIComponent(url.split('/api/pq/name/')[1]);
      if (o.boundTo === null) return new Response(JSON.stringify({ ok: false, error: 'Name not claimed' }), { status: 404 });
      return new Response(JSON.stringify({ ok: true, name: handle.replace(/\.passki\.eth$/, '') + '.passki.eth', bound: true, pqAddress: o.boundTo ?? agent.address.toLowerCase() }), { status: 200 });
    }
    if (method === 'PUT' && url.includes('/v1/blobs')) {
      if (o.putFails) return new Response('nope', { status: 503 });
      const id = ('BLOB' + String(++n)).padEnd(43, 'x');
      blobs.set(id, String(init.body));
      return new Response(JSON.stringify(o.alreadyCertified ? { alreadyCertified: { blobId: id } } : { newlyCreated: { blobObject: { blobId: id } } }), { status: 200 });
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

const savedEnv = { r: process.env.PASSKI_WALRUS_RECEIPTS, p: process.env.PASSKI_WALRUS_PUBLISHER, t: process.env.PASSKI_WALRUS_PUBLISHER_TOKEN, a: process.env.PASSKI_WALRUS_AGGREGATOR };
afterEach(() => {
  for (const [k, v] of [['PASSKI_WALRUS_RECEIPTS', savedEnv.r], ['PASSKI_WALRUS_PUBLISHER', savedEnv.p], ['PASSKI_WALRUS_PUBLISHER_TOKEN', savedEnv.t], ['PASSKI_WALRUS_AGGREGATOR', savedEnv.a]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

describe('canonical JSON + receipt hash', () => {
  test('sorts keys recursively, drops undefined, is independent of insertion order', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[3,{"y":2,"z":1}]},"b":1}');
    const x = sample();
    const reordered = Object.fromEntries(Object.entries(x).reverse()) as unknown as AgentPaymentReceipt;
    expect(canonicalJson(x)).toBe(canonicalJson(reordered));
    expect(canonicalJson({ __proto__: undefined, k: 'v' })).toBe('{"k":"v"}');
  });
  test('rejects bigint and non-finite numbers', () => {
    expect(() => canonicalJson({ a: 1n })).toThrow(/bigint/);
    expect(() => canonicalJson({ a: NaN })).toThrow(/non-finite/);
  });
  test('hash is stable sha256 hex and changes with any field', async () => {
    const h = await agentReceiptHash(sample());
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await agentReceiptHash(sample())).toBe(h);
    expect(await agentReceiptHash(sample({ amount: '25001' }))).not.toBe(h);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(sample())));
    expect(h).toBe([...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''));
  });
});

describe('ML-DSA-65 sign + verify', () => {
  test('round-trip: envelope verifies locally', async () => {
    const env = await signAgentReceipt(sample(), agent);
    expect(Object.keys(env).sort()).toEqual(['publicKey', 'receipt', 'receiptHash', 'signature']);
    expect(env.receiptHash).toBe(await agentReceiptHash(sample()));
    const v = await verifyAgentReceipt(env);
    expect(v).toMatchObject({ ok: true, errors: [], signerAddress: agent.address.toLowerCase(), palias: 'zq-receipt-bot.passki.eth', protocol: 'x402', txDigest: 'DG' });
    expect((await verifyAgentReceipt(JSON.stringify(env))).ok).toBe(true);
  });
  test('signature is domain separated (a plain signature over the canonical receipt does not pass)', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const plain = agent.signPersonalMessage(canonicalJson(sample())).signature;
    const v = await verifyAgentReceipt({ ...env, signature: plain });
    expect(v.ok).toBe(false);
    expect(AGENT_RECEIPT_SIGNING_PREFIX.endsWith('\n')).toBe(true);
  });
  test('refuses to sign a receipt for another address or with bad fields', async () => {
    await expect(signAgentReceipt(sample({ agentAddress: other.address }), agent)).rejects.toThrow(/not this signer/);
    await expect(signAgentReceipt(sample({ protocol: 'paypal' as never }), agent)).rejects.toThrow(/protocol/);
  });
  test('tampering with receipt fields, hash, signature or public key is detected', async () => {
    const env = await signAgentReceipt(sample({ protocol: 'suipay', grantId: '0xg', accountId: '0xa' }), agent);
    const tampered: Array<[string, AgentReceiptEnvelope, RegExp]> = [
      ['amount', { ...env, receipt: { ...env.receipt, amount: '1' } }, /receiptHash/],
      ['recipient', { ...env, receipt: { ...env.receipt, recipient: '0x' + 'cd'.repeat(32) } }, /receiptHash/],
      ['grantId', { ...env, receipt: { ...env.receipt, grantId: '0xevil' } }, /receiptHash/],
      ['palias', { ...env, receipt: { ...env.receipt, palias: 'someone-else.passki.eth' } }, /receiptHash/],
      ['txDigest', { ...env, receipt: { ...env.receipt, txDigest: 'OTHER' } }, /receiptHash/],
      ['challenge', { ...env, receipt: { ...env.receipt, challenge: { status: 402 } } }, /receiptHash/],
      ['hash', { ...env, receiptHash: 'f'.repeat(64) }, /receiptHash/],
    ];
    for (const [what, e, re] of tampered) {
      const v = await verifyAgentReceipt(e);
      expect(v.ok, what).toBe(false);
      expect(v.errors.join(' '), what).toMatch(re);
    }
    // Re-hash after tampering: the hash matches but the signature no longer does.
    const r2 = { ...env.receipt, amount: '1' };
    const rehashed = await verifyAgentReceipt({ ...env, receipt: r2, receiptHash: await agentReceiptHash(r2) });
    expect(rehashed.ok).toBe(false);
    expect(rehashed.errors.join(' ')).toMatch(/signature invalid/);
    // Swap in another agent's signature over the same receipt.
    const forged = await signAgentReceipt(sample({ protocol: 'suipay', grantId: '0xg', accountId: '0xa', agentAddress: other.address }), other);
    const swapped = await verifyAgentReceipt({ ...env, signature: forged.signature, publicKey: forged.publicKey });
    expect(swapped.ok).toBe(false);
    expect(swapped.errors.join(' ')).toMatch(/differs from receipt.agentAddress|address mismatch/);
    // Flip a signature byte.
    const raw = Uint8Array.from(atob(env.signature), (c) => c.charCodeAt(0));
    raw[100] ^= 1;
    let bin = ''; for (const b of raw) bin += String.fromCharCode(b);
    const flipped = await verifyAgentReceipt({ ...env, signature: btoa(bin) });
    expect(flipped.ok).toBe(false);
    // Wrong public key in the envelope.
    const wrongPk = await verifyAgentReceipt({ ...env, publicKey: forged.publicKey });
    expect(wrongPk.ok).toBe(false);
    expect(wrongPk.errors.join(' ')).toMatch(/publicKey does not match/);
    // Extra field smuggled into the receipt.
    const extra = await verifyAgentReceipt({ ...env, receipt: { ...env.receipt, note: 'x' } });
    expect(extra.ok).toBe(false);
    expect((await verifyAgentReceipt({ nope: 1 })).ok).toBe(false);
  });
});

describe('online palias binding', () => {
  test('bound palias passes; a palias bound to another key fails', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const ok = mockNet();
    const v = await verifyAgentReceipt(env, { online: true, fetch: ok.f });
    expect(v.ok).toBe(true);
    expect(v.binding).toMatchObject({ checked: true, bound: true, name: 'zq-receipt-bot.passki.eth' });
    expect(ok.calls[0].url).toBe('https://passki.xyz/api/pq/name/zq-receipt-bot.passki.eth');
    const bad = await verifyAgentReceipt(env, { online: true, fetch: mockNet({ boundTo: other.address }).f });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(' ')).toMatch(/is bound to/);
    const missing = await verifyAgentReceipt(env, { online: true, fetch: mockNet({ boundTo: null }).f });
    expect(missing.ok).toBe(false);
    expect(missing.binding?.error).toMatch(/not claimed/);
    // Offline verification does not call the network.
    const off = mockNet({ boundTo: other.address });
    expect((await verifyAgentReceipt(env, { fetch: off.f })).ok).toBe(true);
    expect(off.calls.length).toBe(0);
  });
  test('no palias or a non-.passki.eth palias cannot be bound online', async () => {
    const env = await signAgentReceipt(sample({ palias: '' }), agent);
    const v = await verifyAgentReceipt(env, { online: true, fetch: mockNet().f });
    expect(v.ok).toBe(false);
    expect(v.binding?.error).toMatch(/no palias/);
  });
});

describe('Walrus publish / fetch', () => {
  test('uploads the envelope and reads it back by blob id (newlyCreated and alreadyCertified)', async () => {
    const env = await signAgentReceipt(sample(), agent);
    for (const alreadyCertified of [false, true]) {
      const net = mockNet({ alreadyCertified });
      const up = await publishAgentReceipt(env, { fetch: net.f, publisherUrl: 'https://pub.test', aggregatorUrl: 'https://agg.test/', epochs: 3 });
      expect(isWalrusBlobId(up.blobId)).toBe(true);
      expect(net.calls[0]).toEqual({ url: 'https://pub.test/v1/blobs?epochs=3', method: 'PUT' });
      expect(up.url).toBe('https://agg.test/v1/blobs/' + up.blobId);
      const got = await fetchAgentReceipt(up.blobId, { fetch: net.f, aggregatorUrl: 'https://agg.test' });
      expect(got.envelope).toEqual(env);
      expect((await verifyAgentReceipt(got.envelope)).ok).toBe(true);
    }
    expect(walrusBlobIdFromPutResponse({ alreadyCertified: { blobId: 'abc' } })).toBe('abc');
  });
  test('falls back across default publishers and reports total failure', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const seen: string[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      seen.push(String(url));
      if (seen.length === 1) throw new Error('dns');
      return new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: 'B'.repeat(43) } } }), { status: 200 });
    }) as typeof fetch;
    delete process.env.PASSKI_WALRUS_PUBLISHER;
    const up = await publishAgentReceipt(env, { fetch: f });
    expect(up.publisher).toBe(WALRUS_PUBLISHERS_MAINNET[1]);
    expect(seen[0]).toBe(WALRUS_PUBLISHERS_MAINNET[0] + '/v1/blobs?epochs=5');
    await expect(publishAgentReceipt(env, { fetch: mockNet({ putFails: true }).f })).rejects.toThrow(/all Walrus publishers failed/);
    await expect(fetchAgentReceipt('not-a-blob', {})).rejects.toThrow(/Not a Walrus blob id/);
    await expect(fetchAgentReceipt('Z'.repeat(43), { fetch: mockNet().f })).rejects.toThrow(/could not fetch/);
  });
  test('env overrides for publisher / aggregator', () => {
    process.env.PASSKI_WALRUS_PUBLISHER = 'https://p.env/';
    process.env.PASSKI_WALRUS_AGGREGATOR = 'https://a.env';
    expect(walrusPublishers()).toEqual(['https://p.env']);
    expect(walrusAggregators()).toEqual(['https://a.env']);
    expect(walrusPublishers('https://explicit')).toEqual(['https://explicit']);
  });
  test('mainnet aggregator defaults start with Mysten reference and drop dead hosts', () => {
    expect(WALRUS_AGGREGATORS_MAINNET[0]).toBe('https://aggregator.walrus-mainnet.walrus.space');
    expect(WALRUS_AGGREGATORS_MAINNET).not.toContain('https://aggregator.walrus.space');
    expect(WALRUS_AGGREGATORS_MAINNET).not.toContain('https://sm-walrus-mainnet-aggregator.stakesquid.com');
    expect(WALRUS_UPLOAD_RELAY_MAINNET).toBe('https://upload-relay.mainnet.walrus.space');
  });
  test('sends Bearer token when publisherToken or PASSKI_WALRUS_PUBLISHER_TOKEN is set and gives mainnet hint on default failure', async () => {
    const env = await signAgentReceipt(sample(), agent);
    let seenAuth: string | null = null;
    const f = (async (_url: string, init: RequestInit = {}) => {
      seenAuth = new Headers(init.headers).get('authorization');
      return new Response(JSON.stringify({ newlyCreated: { blobObject: { blobId: 'C'.repeat(43) } } }), { status: 200 });
    }) as typeof fetch;
    await publishAgentReceipt(env, { fetch: f, publisherUrl: 'https://pub.private', publisherToken: 'tok-explicit' });
    expect(seenAuth).toBe('Bearer tok-explicit');
    process.env.PASSKI_WALRUS_PUBLISHER_TOKEN = 'tok-env';
    await publishAgentReceipt(env, { fetch: f, publisherUrl: 'https://pub.private' });
    expect(seenAuth).toBe('Bearer tok-env');
    delete process.env.PASSKI_WALRUS_PUBLISHER;
    delete process.env.PASSKI_WALRUS_PUBLISHER_TOKEN;
    await expect(publishAgentReceipt(env, { fetch: mockNet({ putFails: true }).f })).rejects.toThrow(/PASSKI_WALRUS_PUBLISHER/);
  });
});

describe('opt-in resolution + challenge capture', () => {
  test('explicit option wins; otherwise PASSKI_WALRUS_RECEIPTS=1', () => {
    expect(resolveWalrusReceiptOption(undefined, {})).toBeNull();
    expect(resolveWalrusReceiptOption(undefined, { PASSKI_WALRUS_RECEIPTS: '1' })).toEqual({});
    expect(resolveWalrusReceiptOption(false, { PASSKI_WALRUS_RECEIPTS: '1' })).toBeNull();
    expect(resolveWalrusReceiptOption(true, {})).toEqual({});
    expect(resolveWalrusReceiptOption({ epochs: 2 }, {})).toEqual({ publisherUrl: undefined, aggregatorUrl: undefined, epochs: 2 });
  });
  test('captures the first 402 without consuming it', async () => {
    const req = { x402Version: 2, accepts: [] };
    const f = (async () => new Response('{"accepts":[]}', { status: 402, headers: { 'payment-required': btoa(JSON.stringify(req)) } })) as typeof fetch;
    const cap = captureChallengeFetch(f);
    const res = await cap.fetch('https://x');
    expect(await res.json()).toEqual({ accepts: [] });
    expect(cap.challenge()).toEqual({ status: 402, paymentRequired: req, body: { accepts: [] } });
  });
  test('receiptFromPaidFetch maps SuiPay and x402 results', () => {
    const sp = receiptFromPaidFetch({
      protocol: 'suipay', palias: 'a.passki.eth', agentAddress: agent.address, url: 'https://g/x', method: 'post', challenge: { wwwAuthenticate: 'Payment ...' },
      result: { status: 200, headers: {}, paid: null, receipt: { status: 'success' }, suipayPaid: { digest: 'D1', amount: '40513', asset: 'usdc', payTo: PAY_TO, grantId: '0xg', accountId: '0xa' } },
      now: new Date('2026-12-20T00:00:00Z'),
    });
    expect(sp).toMatchObject({ protocol: 'suipay', method: 'POST', txDigest: 'D1', grantId: '0xg', accountId: '0xa', amount: '40513', paymentReceipt: { status: 'success' }, timestamp: '2026-12-20T00:00:00.000Z' });
    const x = receiptFromPaidFetch({
      protocol: 'x402', palias: null, agentAddress: agent.address, url: 'https://g/x', method: 'GET', challenge: null,
      result: { status: 200, headers: {}, paid: { digest: 'D2', asset: 'USDC', coinType: SUI_USDC_COIN['sui:mainnet'], amount: '5', payTo: PAY_TO }, receipt: null },
    });
    expect(x).toMatchObject({ protocol: 'x402', palias: '', txDigest: 'D2', asset: SUI_USDC_COIN['sui:mainnet'], paymentReceipt: null });
    expect('grantId' in x).toBe(false);
  });
});

// ── hooks in PasskiAgent.fetch / fetchWithSuiPay ──
const b64 = (o: unknown) => btoa(JSON.stringify(o));
function x402Server() {
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.get('payment-signature')) {
      return new Response('{}', { status: 402, headers: { 'payment-required': b64({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'sui:mainnet', amount: '25000', asset: SUI_USDC_COIN['sui:mainnet'], payTo: PAY_TO } as X402Accept] }) } });
    }
    return new Response(JSON.stringify({ item: 'ok' }), { status: 200, headers: { 'payment-response': b64({ success: true, transaction: 'DG', network: 'sui:mainnet' }) } });
  }) as typeof fetch;
  return f;
}
function freeServer() {
  return (async () => new Response(JSON.stringify({ free: true }), { status: 200 })) as typeof fetch;
}

describe('opt-in hook in x402 fetch', () => {
  test('disabled by default: no Walrus traffic and no walrusReceipt field', async () => {
    delete process.env.PASSKI_WALRUS_RECEIPTS;
    const net = mockNet();
    const r = await agent.fetch('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG', walrusFetch: net.f });
    expect(r.paid?.digest).toBe('DG');
    expect(r.walrusReceipt).toBeUndefined();
    expect(net.calls.length).toBe(0);
  });
  test('enabled: publishes a signed receipt that verifies, with the 402 challenge inside', async () => {
    const net = mockNet();
    const r = await agent.fetch('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG', walrusReceipt: { publisherUrl: 'https://pub.test' }, walrusFetch: net.f });
    expect(r.status).toBe(200);
    expect(r.walrusReceipt?.ok).toBe(true);
    const env = r.walrusReceipt!.envelope;
    expect(env.receipt).toMatchObject({ protocol: 'x402', palias: 'zq-receipt-bot.passki.eth', agentAddress: agent.address.toLowerCase(), txDigest: 'DG', amount: '25000', recipient: PAY_TO, method: 'GET', paymentReceipt: { success: true, transaction: 'DG' } });
    expect((env.receipt.challenge as { paymentRequired: { accepts: unknown[] } }).paymentRequired.accepts.length).toBe(1);
    expect((await verifyAgentReceipt(env, { online: true, fetch: net.f })).ok).toBe(true);
    const stored = await fetchAgentReceipt(r.walrusReceipt!.blobId!, { fetch: net.f });
    expect(stored.envelope).toEqual(env);
  });
  test('env PASSKI_WALRUS_RECEIPTS=1 enables it; a free response publishes nothing', async () => {
    process.env.PASSKI_WALRUS_RECEIPTS = '1';
    const net = mockNet();
    const paid = await agent.fetch('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG', walrusFetch: net.f });
    expect(paid.walrusReceipt?.ok).toBe(true);
    const free = await agent.fetch('https://api.test/free', {}, { fetch: freeServer(), walrusFetch: net.f });
    expect(free.walrusReceipt).toBeUndefined();
    const off = await agent.fetch('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG', walrusReceipt: false, walrusFetch: net.f });
    expect(off.walrusReceipt).toBeUndefined();
  });
  test('Walrus failure does not fail the paid request; the signed envelope is still returned', async () => {
    const r = await agent.fetch('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG', walrusReceipt: true, walrusFetch: mockNet({ putFails: true }).f });
    expect(r.status).toBe(200);
    expect(r.walrusReceipt?.ok).toBe(false);
    expect(r.walrusReceipt?.error).toMatch(/all Walrus publishers failed/);
    expect((await verifyAgentReceipt(r.walrusReceipt!.envelope)).ok).toBe(true);
  });
});

describe('opt-in hook in fetchWithSuiPay (x402 fallback path)', () => {
  test('fetchWithSuiPay without SuiPay config publishes exactly one x402 receipt', async () => {
    const net = mockNet();
    const r = await agent.fetchWithSuiPay('https://api.test/x', { method: 'POST', body: '{}' }, { fetch: x402Server(), pay: async () => 'DG', walrusReceipt: true, walrusFetch: net.f });
    expect(r.paid?.digest).toBe('DG');
    expect(r.walrusReceipt?.ok).toBe(true);
    expect(r.walrusReceipt!.envelope.receipt).toMatchObject({ protocol: 'x402', method: 'POST' });
    expect(net.calls.filter((c) => c.method === 'PUT').length).toBe(1);
  });
  test('fetchWithSuiPay disabled: unchanged result', async () => {
    delete process.env.PASSKI_WALRUS_RECEIPTS;
    const r = await agent.fetchWithSuiPay('https://api.test/x', {}, { fetch: x402Server(), pay: async () => 'DG' });
    expect(r.walrusReceipt).toBeUndefined();
  });
});

describe('CLI verify-receipt + MCP passki_verify_receipt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'passki-receipts-'));
  test('CLI verifies a file offline and exits 1 on tampering', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(env));
    const run = (args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'cli.ts'), ...args], { env: { ...process.env, PASSKI_API: 'http://127.0.0.1:9' } });
    const ok = run(['verify-receipt', good]);
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString())).toMatchObject({ ok: true, palias: 'zq-receipt-bot.passki.eth' });
    const badFile = join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify({ ...env, receipt: { ...env.receipt, amount: '1' } }));
    const bad = run(['verify-receipt', badFile]);
    expect(bad.exitCode).toBe(1);
    expect(JSON.parse(bad.stdout.toString()).ok).toBe(false);
    expect(run([]).stdout.toString()).toContain('verify-receipt');
    rmSync(dir, { recursive: true, force: true });
  });
  test('MCP lists passki_verify_receipt and verifies an envelope', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const s = createAgentMcpServer(agent);
    const list = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toContain('passki_verify_receipt');
    const res = await s.callTool('passki_verify_receipt', { envelope: env });
    expect(res).toMatchObject({ ok: true });
    const tampered = await s.callTool('passki_verify_receipt', { envelope: { ...env, receiptHash: '0'.repeat(64) } });
    expect(tampered).toMatchObject({ ok: false });
  });
});


// ── SuiPay delegate path (fixtures from src/suipay.test.ts) ──
const OWNER = '0x' + '11'.repeat(32);
const AGENT = '0x' + '22'.repeat(32);
const ACCOUNT = '0x' + '33'.repeat(32);
const GRANT = '0x' + '44'.repeat(32);
const REGISTRY = '0x' + '55'.repeat(32);
const PAYTO = '0x' + '66'.repeat(32);
const TARGET = '4cab1b3fcdd6f902f84532ae685af6b151c36eddcec11627c92dbff24bb9f598';
// Captured live SuiPay 402 challenge from https://suipay-gateway.sui.io (Dec 19 2026).
// Captured live SuiPay 402 challenge from https://suipay-gateway.sui.io (Dec 19 2026).
const LIVE_402 = "Payment id=ch_udePqRx66bT1PccIEIsTdSWy.yq3qFjO9DnRNFtkH7UhOnImMDWkQQXfyyfxPN5rQcXQ, realm=suipay, method=sui, intent=charge, request=eyJhbW91bnQiOiI0MDUxMyIsImN1cnJlbmN5IjoiMHhkYmEzNDY3MmUzMGNiMDY1YjFmOTNlM2FiNTUzMTg3NjhmZDZmZWY2NmMxNTk0MmM5ZjdjYjg0NmUyZjkwMGU3Ojp1c2RjOjpVU0RDIiwiZGVzY3JpcHRpb24iOiJTZW5kIG9uZSB0ZXh0IHByb21wdCBhbmQgcmVjZWl2ZSBhIGNvbXBsZXRpb24gZnJvbSBnbG0tNS4yIG9uIEFsaWJhYmEgQ2xvdWQgTW9kZWwgU3R1ZGlvLiBUaGlua2luZyBtb2RlIGlzIG9mZiBhbmQgdGhlIG91dHB1dCBjYXAgaXMgb3BlcmF0b3ItY29uZmlndXJlZDsgYnV5ZXJzIGNvbnRyb2wgb25seSB0aGUgcHJvbXB0LiIsIm1ldGhvZERldGFpbHMiOnsiYWNjZXB0ZWRfcmFpbHMiOiJkZWxlZ2F0ZSIsImF1dGhvcml6YXRpb25fZXBvY2giOiIyIiwiYm9keV9oYXNoIjoiRkVlZlRvZlRRUDRNb05VaTJIcGJPZ0tPdXhyeVQ3dU5QdlJWTUVUOGJiWSIsImNoYWluX2lkIjoiMSIsImNvbnRlbnRfdHlwZSI6ImFwcGxpY2F0aW9uL2pzb24iLCJkZWNpZGVfd2luZG93X21zIjoiMzAwMDAiLCJkZWNpbWFscyI6IjYiLCJkaWdlc3QiOiI3ZjUyRVlfREVLeENZYWk2SXNHY2NMcmZmY0M0TmNycGZCby14Mk5TX1AwIiwiZGlnZXN0X3ZlcnNpb24iOiI0IiwiZXhjbHVzaW9uX3Byb3RvY29sX3ZlcnNpb24iOiIxIiwiaHR0cF9tZXRob2QiOiJQT1NUIiwiaHR0cF9wYXRoIjoiL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwiaXNzdWVkIjoiMjAyNi0xMi0xOVQxNzozMDoxNy40MDVaIiwibmV0X2Ftb3VudCI6IjQwNTEzIiwibmV0d29yayI6InN1aTptYWlubmV0IiwicGFja2FnZSI6IjB4N2E3ZjQyNzMxYzEwMTNlNjc2OTVjMjU4YTI1YTlmZTQxNTJhMDAxYzRjOThkNWZlMTQxYzMwOTc0Mzg3ZTkwZSIsInBheW1lbnRfc2FsdCI6InE2Q1RrVHJmZHlDN05nbTdFaUNTNXciLCJwbGF0Zm9ybV9mZWUiOiIwIiwicmVmdW5kX2NvbmZpZ19pZCI6IjB4MGIzNmJhYzMyZTg5ODY0ZTFjNGIyZTE4M2E0YWRhNjY2YzliM2JhYThkYzQ5NTViZDk2ZDQ0NDJjMjVjZmJmNSIsInJlZnVuZF93aW5kb3dfbXMiOiIzMDAwMDAiLCJyZWZ1bmRhYmxlIjoidHJ1ZSIsInJlZ2lzdHJ5X2lkZW50aXR5IjoiMHg3YTdmNDI3MzFjMTAxM2U2NzY5NWMyNThhMjVhOWZlNDE1MmEwMDFjNGM5OGQ1ZmUxNDFjMzA5NzQzODdlOTBlOjoweDdkYWY5M2Y1ZGY2NjU2ODI2ZDZmNGU1OTM5OGI3NTZmZmNmN2Q1NjkyOWY0ZTI5OWM2YjcwYTZhNTQ4ZmRjYjEiLCJyZXNvdXJjZSI6Imh0dHBzOi8vc3VpcGF5LWdhdGV3YXkuc3VpLmlvL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwic2VydmljZV9pZCI6ImFsaWJhYmEtZ2xtLTUtMiIsInNlcnZpY2VfcmV2aXNpb24iOiIyIiwic2V0dGxlbWVudF9yYWlsIjoiZGVsZWdhdGUiLCJzaWciOiJfY2x5bGY2b240ZnM3UmNDUjBVLVgzT09ydFFhcmp1dDBqX2ppTUQtc2hndjdGTFNsZFhLY0NUNXVkdkh3NlBDWFhUSFRBSUE1NnZka2JFNmtpbFpCUSIsInNpZ19raWQiOiJERmJsSjRMMlNzbE1uSWlReENpZ2Zic250UDlqcWpTcmttYjhkU0dLM0JnIiwidGFyZ2V0X2hhc2giOiI0Y2FiMWIzZmNkZDZmOTAyZjg0NTMyYWU2ODVhZjZiMTUxYzM2ZWRkY2VjMTE2MjdjOTJkYmZmMjRiYjlmNTk4In0sInJlY2lwaWVudCI6IjB4MTc3NGM5Y2RmM2Y5ZjBiNDdjODk1YzM2ZGQ1NmViYTZlNmQ2YjM5N2E0MmIxNTA4ZjUyOWMwMmNjODA5ZjAzYyJ9, expires=\"2026-12-19T17:32:17.405Z\"";

const PKG = SUIPAY_MAINNET_PACKAGE;
function graphqlMock(o: { delegate: string; scopeKind?: number; policyIds?: string[] }) {
  const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  const grant = {
    account_id: ACCOUNT, owner: OWNER, delegate: o.delegate, scope_kind: o.scopeKind ?? 0, policy_ids: o.policyIds ?? ['7'],
    total_budget: '5000000', total_spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false,
  };
  const policy = {
    id: '7', total_cap: '5000000', spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false,
    targets: [{ target_hash: bytesToBase64(Uint8Array.from(TARGET.match(/../g)!.map((h) => parseInt(h, 16)))), recipient: PAYTO, max_per_payment: '100000' }],
  };
  return async (_url: string, init: RequestInit = {}) => {
    const q = JSON.parse(String(init.body)).query as string;
    if (q.includes('dynamicField(')) return ok({ object: { dynamicField: { value: { json: REGISTRY } } } });
    if (q.includes(GRANT)) return ok({ object: { asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Grant<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: grant } } } });
    if (q.includes(ACCOUNT)) return ok({
      object: {
        asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Account<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: { funds: '5000000', owner: OWNER, next_policy_id: '8', paused: false, revoked: false } } },
        dynamicFields: { nodes: [{ value: { type: { repr: PKG + '::spend_account::SpendPolicy' }, json: policy } }] },
      },
    });
    return ok({});
  };
}

const LIVE_URL = 'https://suipay-gateway.sui.io/v1/alibaba/chat/glm-5-2';
function mppServer(o: { bodyHash?: boolean } = {}) {
  const calls: Array<{ headers: Headers }> = [];
  let header = LIVE_402;
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ headers });
    if (!headers.get('authorization')?.startsWith('Payment ')) return new Response('pay', { status: 402, headers: { 'www-authenticate': header } });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'payment-receipt': bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ challenge: 'x', method: 'sui', reference: 'DIG', network: 'sui:mainnet', payer: 'p', amount: '40513', asset: 'usdc', status: 'success' }))) } });
  }) as typeof fetch;
  return { calls, f, setHeader: (h: string) => { header = h; } };
}

/** Rebuild the live header with a replaced methodDetails field. */
function rewriteOffer(mut: (md: Record<string, unknown>, top: Record<string, unknown>) => void): string {
  const m = LIVE_402.match(/request=([A-Za-z0-9_-]+)/)!;
  const b = m[1];
  const top = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  mut(top.methodDetails, top);
  const nb = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(top)));
  return LIVE_402.replace(m[1], nb);
}

describe('opt-in hook in fetchWithSuiPay (SuiPay delegate path)', () => {
  const noBodyHeader = rewriteOffer((md) => { delete md.body_hash; }).replace(/expires="[^"]*"/, 'expires="2099-01-01T00:00:00.000Z"');
  function setup() {
    const a = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-suipay-bot', parent: 'passki.eth' });
    const gql = graphqlMock({ delegate: a.address.toLowerCase() });
    const srv = mppServer(); srv.setHeader(noBodyHeader);
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    (a as unknown as { executeTransaction: () => Promise<string> }).executeTransaction = async () => 'DIG';
    return { a, f };
  }
  test('publishes one signed suipay receipt with grant, account, challenge and Payment-Receipt', async () => {
    const { a, f } = setup();
    const net = mockNet({ boundTo: a.address.toLowerCase() });
    const r = await a.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT, accountId: ACCOUNT }, fetch: f, walrusReceipt: true, walrusFetch: net.f });
    expect(r.status).toBe(200);
    expect(r.suipayPaid?.digest).toBe('DIG');
    expect(r.walrusReceipt?.ok).toBe(true);
    const rc = r.walrusReceipt!.envelope.receipt;
    expect(rc).toMatchObject({ protocol: 'suipay', palias: 'zq-suipay-bot.passki.eth', agentAddress: a.address.toLowerCase(), txDigest: 'DIG', grantId: GRANT, accountId: ACCOUNT, amount: '40513', method: 'POST', url: LIVE_URL });
    expect((rc.challenge as { wwwAuthenticate: string }).wwwAuthenticate.startsWith('Payment ')).toBe(true);
    expect(rc.paymentReceipt).toMatchObject({ status: 'settled', txDigest: 'DIG' });
    expect(net.calls.filter((c) => c.method === 'PUT').length).toBe(1);
    expect((await verifyAgentReceipt(r.walrusReceipt!.envelope, { online: true, fetch: net.f })).ok).toBe(true);
  });
  test('disabled by default on the SuiPay path', async () => {
    delete process.env.PASSKI_WALRUS_RECEIPTS;
    const { a, f } = setup();
    const net = mockNet();
    const r = await a.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT, accountId: ACCOUNT }, fetch: f, walrusFetch: net.f });
    expect(r.suipayPaid?.digest).toBe('DIG');
    expect(r.walrusReceipt).toBeUndefined();
    expect(net.calls.length).toBe(0);
  });
});


describe('CodeQL #166 palias sanitization & online-lookup guard', () => {
  test('sanitizePaliasHandle accepts valid .passki.eth handles and rejects traversal/injection/garbage', () => {
    expect(sanitizePaliasHandle('scout.passki.eth')).toBe('scout.passki.eth');
    expect(sanitizePaliasHandle('@Juno-Agent.passki.eth')).toBe('juno-agent.passki.eth');
    expect(sanitizePaliasHandle('a')).toBe('a');
    expect(sanitizePaliasHandle('a-b-0')).toBe('a-b-0');
    for (const bad of [
      '',
      '../secret',
      'scout?leak=1',
      'scout#frag',
      'scout/sub',
      'scout\nheader:val',
      'scout.evil.com',
      '-leading-hyphen.passki.eth',
      'trailing-hyphen-.passki.eth',
      'a'.repeat(64) + '.passki.eth',
      'scout with spaces',
    ]) {
      expect(sanitizePaliasHandle(bad), bad).toBeNull();
    }
  });

  test('checkPaliasBinding makes zero outbound HTTP calls for invalid handles', async () => {
    const net = mockNet();
    const r = await checkPaliasBinding('../../etc/passwd?x=1', agent.address, { fetch: net.f });
    expect(r.checked).toBe(false);
    expect(r.bound).toBe(false);
    expect(r.error).toMatch(/invalid .passki.eth palias/);
    expect(net.calls.length).toBe(0);
  });

  test('verifyAgentReceipt --online skips network lookup when local signature verification fails', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const tampered = { ...env, receipt: { ...env.receipt, amount: '999999' } };
    const net = mockNet();
    const v = await verifyAgentReceipt(tampered, { online: true, fetch: net.f });
    expect(v.ok).toBe(false);
    expect(v.binding).toBeUndefined();
    expect(net.calls.length).toBe(0);
  });
});

describe('CLI --help flags', () => {
  test('--help lists --walrus-publisher-token, --walrus-upload-relay, --walrus-max-tip-usd, and walrus-relay', () => {
    const proc = Bun.spawnSync([process.execPath, 'run', 'packages/passki-agent/src/cli.ts', '--help'], {
      cwd: join(import.meta.dir, '../../..'),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(proc.exitCode).toBe(0);
    const help = new TextDecoder().decode(proc.stdout);
    expect(help).toContain('--walrus-publisher-token');
    expect(help).toContain('--walrus-upload-relay');
    expect(help).toContain('--walrus-max-tip-usd');
    expect(help).toContain('walrus-relay');
  });
});

describe('Walrus upload-relay protocol (tip-config, $ USD quoting, /v1/blob-upload-relay)', () => {
  const RELAY = WALRUS_UPLOAD_RELAY_MAINNET;
  const TIP_ADDR = '0x765a6ff2c13b47e2603416d0b5a156df498a5c51bc8085be3838e43e06086256';
  const LIVE_TIP_CONFIG = { send_tip: { address: TIP_ADDR, kind: { linear: { base: 0, encoded_size_mul_per_kib: 40 } } } };
  const SAMPLE_BLOB_ID = 'E7_nNXvFU_3qZVu3OH1yycRG7LZlyn1-UxEDCDDqGGU';
  const SAMPLE_TX_ID = '5t1k5W7pQ9vN2mR8xL3cF6hJ4bD9gK1yZ8wP2eT4aB7c';
  const SAMPLE_NONCE = 'rw8xIuqxwMpdOcF_3jOprsD9TtPWfXK97tT_lWr1teQ';

  afterEach(() => {
    delete process.env.PASSKI_WALRUS_UPLOAD_RELAY;
  });

  test('parseWalrusUploadRelayTipConfig handles no_tip, const, and mainnet linear configs', () => {
    expect(parseWalrusUploadRelayTipConfig('no_tip', RELAY)).toEqual({ kind: 'no_tip', relayUrl: RELAY });
    expect(parseWalrusUploadRelayTipConfig({ send_tip: { address: TIP_ADDR, kind: { const: 5000 } } }, RELAY)).toEqual({
      kind: 'const', relayUrl: RELAY, address: TIP_ADDR, amountMist: 5000n,
    });
    expect(parseWalrusUploadRelayTipConfig(LIVE_TIP_CONFIG, RELAY)).toEqual({
      kind: 'linear', relayUrl: RELAY, address: TIP_ADDR, baseMist: 0n, perKibMist: 40n,
    });
    expect(() => parseWalrusUploadRelayTipConfig({ send_tip: { address: 'bad', kind: { const: 1 } } }, RELAY)).toThrow(/Sui tip address/);
    expect(() => parseWalrusUploadRelayTipConfig({ send_tip: { address: TIP_ADDR, kind: { unknown: 1 } } }, RELAY)).toThrow(/unsupported tip kind/);
  });

  test('computeWalrusRelayTipMist & quoteWalrusUploadRelayTip compute MIST and $ USD', async () => {
    const linear = parseWalrusUploadRelayTipConfig(LIVE_TIP_CONFIG, RELAY);
    expect(computeWalrusRelayTipMist(linear, 64 * 1024)).toBe(2560n); // 64 KiB * 40 MIST
    expect(computeWalrusRelayTipMist(linear, 64 * 1024 + 1)).toBe(2600n); // 65 KiB * 40 MIST
    expect(estimateWalrusEncodedSizeBytes(2048)).toBe(67_108_864); // 64 MiB RedStuff floor (1,000 shards)

    const f = (async (url: string) => {
      if (String(url).endsWith('/v1/tip-config')) {
        return new Response(JSON.stringify(LIVE_TIP_CONFIG), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const cfg = await fetchWalrusUploadRelayTipConfig(RELAY, { fetch: f });
    expect(cfg).toEqual(linear);

    const quote = await quoteWalrusUploadRelayTip(2048, { relayUrl: RELAY, suiUsdPrice: 2.5, fetch: f });
    expect(quote.encodedBytes).toBe(67_108_864);
    expect(quote.tipMist).toBe(2_621_440n);
    expect(quote.tipSui).toBe('0.00262144');
    expect(quote.tipUsd).toBeCloseTo(0.0065536, 10);
    expect(quote.tipUsdFormatted).toBe('~$0.0065536 (0.00262144 SUI)');

    const noTipQuote = await quoteWalrusUploadRelayTip(2048, { tipConfig: { kind: 'no_tip', relayUrl: RELAY } });
    expect(noTipQuote.tipMist).toBe(0n);
    expect(noTipQuote.tipUsd).toBe(0);
    expect(noTipQuote.tipUsdFormatted).toBe('$0.00 (no tip)');
  });

  test('buildWalrusRelayTipAuthHash produces deterministic 32-byte digest', async () => {
    const a = await buildWalrusRelayTipAuthHash(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), 2048);
    const b = await buildWalrusRelayTipAuthHash(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), 2048n);
    expect(a.length).toBe(32);
    expect(a).toEqual(b);
    await expect(buildWalrusRelayTipAuthHash(new Uint8Array(31), new Uint8Array(32), 10)).rejects.toThrow(/32 bytes/);
  });

  test('uploadBlobToWalrusRelay posts octet-stream with query params and enforces maxTipUsd', async () => {
    const calls: Array<{ url: string; method: string; contentType: string | null; bytes: number }> = [];
    const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (url.endsWith('/v1/tip-config')) {
        return new Response(JSON.stringify(LIVE_TIP_CONFIG), { status: 200 });
      }
      if (method === 'POST' && url.includes('/v1/blob-upload-relay?')) {
        const bodyBytes = init.body instanceof Uint8Array ? init.body.byteLength : 0;
        calls.push({ url, method, contentType: new Headers(init.headers).get('content-type'), bytes: bodyBytes });
        return new Response(JSON.stringify({ blob_id: SAMPLE_BLOB_ID, confirmation_certificate: { signers: [1, 2], signature: 'sig' } }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const payload = new TextEncoder().encode('{"receipt":"ok"}');
    const res = await uploadBlobToWalrusRelay(
      payload,
      { blobId: SAMPLE_BLOB_ID, txId: SAMPLE_TX_ID, nonce: SAMPLE_NONCE, encodingType: 'RS2' },
      { relayUrl: RELAY, aggregatorUrl: 'https://agg.test', maxTipUsd: 0.01, suiUsdPrice: 2.5, fetch: f },
    );
    expect(res.blobId).toBe(SAMPLE_BLOB_ID);
    expect(res.url).toBe('https://agg.test/v1/blobs/' + SAMPLE_BLOB_ID);
    expect(res.confirmationCertificate).toEqual({ signers: [1, 2], signature: 'sig' });
    expect(res.tipMist).toBe(2_621_440n); // 64 MiB encoded = 65,536 KiB * 40 MIST
    expect(res.tipUsdFormatted).toBe('~$0.0065536 (0.00262144 SUI)');
    expect(calls.length).toBe(1);
    expect(calls[0].contentType).toBe('application/octet-stream');
    expect(calls[0].bytes).toBe(payload.byteLength);
    expect(calls[0].url).toContain('blob_id=' + SAMPLE_BLOB_ID);
    expect(calls[0].url).toContain('tx_id=' + SAMPLE_TX_ID);
    expect(calls[0].url).toContain('nonce=' + SAMPLE_NONCE);

    // Over maxTipUsd cap -> refused before POST
    const highTipCfg = parseWalrusUploadRelayTipConfig({ send_tip: { address: TIP_ADDR, kind: { const: 50_000_000 } } }, RELAY);
    await expect(
      uploadBlobToWalrusRelay(payload, { blobId: SAMPLE_BLOB_ID, txId: SAMPLE_TX_ID, nonce: SAMPLE_NONCE }, {
        tipConfig: highTipCfg, maxTipUsd: 0.01, suiUsdPrice: 2.0, fetch: f,
      }),
    ).rejects.toThrow(/over the USD ceiling/);

    // maxTipUsd with unavailable SUI/USD price -> fails closed
    await expect(
      uploadBlobToWalrusRelay(payload, { blobId: SAMPLE_BLOB_ID, txId: SAMPLE_TX_ID, nonce: SAMPLE_NONCE }, {
        tipConfig: highTipCfg, maxTipUsd: 0.5, suiUsdPrice: null, fetch: f,
      }),
    ).rejects.toThrow(/price could not be fetched/);

    // Missing txId when tip is required -> refused
    await expect(
      uploadBlobToWalrusRelay(payload, { blobId: SAMPLE_BLOB_ID }, { tipConfig: highTipCfg, suiUsdPrice: 2.0, fetch: f }),
    ).rejects.toThrow(/Base58 Sui txId/);

    // no_tip relay works without txId / nonce
    const noTipRes = await uploadBlobToWalrusRelay(
      payload,
      { blobId: SAMPLE_BLOB_ID },
      { tipConfig: { kind: 'no_tip', relayUrl: RELAY }, aggregatorUrl: 'https://agg.test', fetch: f },
    );
    expect(noTipRes.blobId).toBe(SAMPLE_BLOB_ID);
    expect(noTipRes.tipMist).toBe(0n);
  });

  test('publishAgentReceipt supports uploadRelay.registerBlob and reports honest error without registration', async () => {
    const env = await signAgentReceipt(sample(), agent);
    const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      if (url.endsWith('/v1/tip-config')) return new Response(JSON.stringify(LIVE_TIP_CONFIG), { status: 200 });
      if ((init.method ?? 'GET').toUpperCase() === 'POST' && url.includes('/v1/blob-upload-relay?')) {
        return new Response(JSON.stringify({ blob_id: SAMPLE_BLOB_ID, confirmation_certificate: { ok: true } }), { status: 200 });
      }
      return new Response('nope', { status: 404 });
    }) as typeof fetch;

    const up = await publishAgentReceipt(env, {
      fetch: f,
      aggregatorUrl: 'https://agg.test',
      uploadRelay: {
        relayUrl: RELAY,
        maxTipUsd: 0.01,
        suiUsdPrice: 2.5,
        registerBlob: async ({ tipQuote }) => {
          expect(tipQuote.tipUsdFormatted).toBe('~$0.0065536 (0.00262144 SUI)');
          return { blobId: SAMPLE_BLOB_ID, txId: SAMPLE_TX_ID, nonce: SAMPLE_NONCE };
        },
      },
    });
    expect(up.blobId).toBe(SAMPLE_BLOB_ID);
    expect(up.publisher).toBe(RELAY);
    expect(up.url).toBe('https://agg.test/v1/blobs/' + SAMPLE_BLOB_ID);
    expect(up.confirmationCertificate).toEqual({ ok: true });
    expect(up.tipUsdFormatted).toBe('~$0.0065536 (0.00262144 SUI)');

    // Without registration / registerBlob, reports the live relay tip in $ and explains on-chain registration
    await expect(
      publishAgentReceipt(env, { fetch: f, uploadRelay: { relayUrl: RELAY, suiUsdPrice: 2.5 } }),
    ).rejects.toThrow(/requires on-chain Sui blob registration/);

    // resolveWalrusReceiptOption forwards uploadRelayUrl and maxTipUsd
    expect(resolveWalrusReceiptOption({ uploadRelayUrl: RELAY, maxTipUsd: 0.02 })).toMatchObject({
      uploadRelayUrl: RELAY,
      maxTipUsd: 0.02,
    });
    process.env.PASSKI_WALRUS_UPLOAD_RELAY = 'https://relay.env/';
    expect(walrusUploadRelayUrl()).toBe('https://relay.env');
  });
});
