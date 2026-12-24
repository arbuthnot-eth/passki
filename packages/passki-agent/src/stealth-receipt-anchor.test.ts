import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { signAgentReceipt, sha256HexBytes, type AgentPaymentReceipt, type AgentReceiptEnvelope } from './walrus-receipts.js';
import { enqueueAgentReceipt, signReceiptBatch, verifyReceiptBatchEnvelope, verifyAnchoredReceiptBatch, readPendingReceipts } from './receipt-batch.js';
import {
  anchorStealthReceiptBatch, canonicalCommitmentPalias, computePaliasCommitment, createStealthDisclosureProof,
  verifyStealthDisclosureProof, STEALTH_REVEAL_DOMAIN,
} from './stealth-receipt-anchor.js';
import {
  createMemoryReceiptBatchStore, handleReceiptBatchAnchorGet, handleReceiptBatchAnchorPost, handleReceiptBatchAgentList,
  handleStealthDisclosureVerify, type ReceiptBatchAnchorDeps,
} from '../../../src/server/receipt-batch-anchor.js';

const tmp = mkdtempSync(join(tmpdir(), 'passki-stealth-anchor-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const main = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'stealth-owner', parent: 'passki.eth' });
const stealth = main.stealthSuiIdentity('suipay-gateway.sui.io').signer;
const other = PasskiAgent.generate();
const PAY_TO = '0x' + 'cd'.repeat(32);

function receipt(i: number, signer: { address: string }, palias = ''): AgentPaymentReceipt {
  return {
    version: 1, protocol: 'suipay', palias, agentAddress: signer.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: new Date(Date.UTC(2026, 11, 21, 10, 0, i)).toISOString(), url: 'https://suipay-gateway.sui.io/v1/llm/workers', method: 'POST',
    challenge: { status: 402 }, paymentReceipt: { success: true }, txDigest: 'SD' + i, amount: '5000',
    asset: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', recipient: PAY_TO,
  };
}
async function stealthEnvelopes(n: number, signer = stealth, palias = ''): Promise<AgentReceiptEnvelope[]> {
  const out: AgentReceiptEnvelope[] = [];
  for (let i = 0; i < n; i++) out.push(await signAgentReceipt(receipt(i, signer, palias), signer));
  return out;
}

/** In-process Passki anchor: routes fetch() calls to the real server handlers with a memory store. */
function anchorServer() {
  const deps: ReceiptBatchAnchorDeps = {
    store: createMemoryReceiptBatchStore(),
    lookupPq: async (label) => (label === 'stealth-owner' ? { claimed: true, pqAddress: main.address.toLowerCase() } : { claimed: false, pqAddress: null }),
  };
  const posted: unknown[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const req = new Request(url, init);
    if (url.pathname === '/api/receipts/batch' && req.method === 'POST') {
      const text = await req.clone().text();
      posted.push(JSON.parse(text));
      return handleReceiptBatchAnchorPost(req, deps);
    }
    if (url.pathname === '/api/receipts/verify-disclosure' && req.method === 'POST') return handleStealthDisclosureVerify(req, deps);
    const m = url.pathname.match(/^\/api\/receipts\/batch\/(.+)$/);
    if (m) return handleReceiptBatchAnchorGet(req, m[1]!, deps);
    const a = url.pathname.match(/^\/api\/receipts\/agent\/(.+)$/);
    if (a) return handleReceiptBatchAgentList(req, a[1]!, deps);
    if (url.pathname.startsWith('/api/pq/name/')) return new Response(JSON.stringify({ ok: true, bound: true, pqAddress: main.address.toLowerCase(), name: 'stealth-owner.passki.eth' }), { status: 200 });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { deps, f, posted };
}

describe('palias commitments and disclosure proofs', () => {
  test('commitment = SHA-256(domain + canonical palias + ":" + salt), canonicalizing label / @ / case', async () => {
    const salt = 'a1b2c3d4e5f60718';
    const c = await computePaliasCommitment('stealth-owner.passki.eth', salt);
    expect(c).toBe(await sha256HexBytes(STEALTH_REVEAL_DOMAIN + 'stealth-owner.passki.eth:' + salt));
    expect(await computePaliasCommitment('@Stealth-Owner', salt)).toBe(c);
    expect(canonicalCommitmentPalias('stealth-owner')).toBe('stealth-owner.passki.eth');
    await expect(computePaliasCommitment('stealth-owner', 'short')).rejects.toThrow(/salt/);
    await expect(computePaliasCommitment('bad palias!', salt)).rejects.toThrow(/palias/);
  });

  test('disclosure proof verifies; wrong palias, wrong salt, tampered commitment fail', async () => {
    const proof = await createStealthDisclosureProof('stealth-owner.passki.eth', 'rb-20261221T100000Z-0123456789abcdef');
    expect(proof.salt).toMatch(/^[0-9a-f]{32}$/);
    const ok = await verifyStealthDisclosureProof(proof.paliasCommitment, proof);
    expect(ok.valid).toBe(true);
    expect(ok.palias).toBe('stealth-owner.passki.eth');
    expect((await verifyStealthDisclosureProof(proof.paliasCommitment, { ...proof, palias: 'someone-else.passki.eth' })).valid).toBe(false);
    expect((await verifyStealthDisclosureProof(proof.paliasCommitment, { ...proof, salt: proof.salt.replace(/^./, proof.salt[0] === '0' ? '1' : '0') })).valid).toBe(false);
    expect((await verifyStealthDisclosureProof('0'.repeat(64), proof)).valid).toBe(false);
    expect((await verifyStealthDisclosureProof(proof.paliasCommitment, 'not json')).valid).toBe(false);
    const again = await createStealthDisclosureProof('stealth-owner', undefined, proof.salt);
    expect(again.paliasCommitment).toBe(proof.paliasCommitment);
  });
});

describe('anchorStealthReceiptBatch', () => {
  test('signs a stealth batch with the stealth key, anchors it, commits the palias without sending it, clears the queue', async () => {
    const queueDir = join(tmp, 'q1');
    for (const e of await stealthEnvelopes(2)) await enqueueAgentReceipt(stealth.address, e, { queueDir });
    const srv = anchorServer();
    const r = await anchorStealthReceiptBatch(stealth.address, stealth, { queueDir, commitPalias: main.fullName!, passkiApi: 'https://passki.xyz', fetch: srv.f });
    expect(r.ok).toBe(true);
    expect(r.anchored).toBe(true);
    expect(r.mode).toBe('stealth');
    expect(r.stealthAddress).toBe(stealth.address.toLowerCase());
    expect(r.receiptCount).toBe(2);
    expect(r.totalAmountUsd).toBe(0.01);
    expect(r.pendingAfter).toBe(0);
    expect(readPendingReceipts(stealth.address, { queueDir })).toHaveLength(0);
    const sent = JSON.stringify(srv.posted);
    expect(sent).not.toContain('stealth-owner');
    expect(sent).not.toContain(main.address.toLowerCase());
    expect(sent).not.toContain(r.disclosure!.salt);
    const body = srv.posted[0] as Record<string, unknown>;
    expect(body.stealth).toBe(true);
    expect(body.agentPalias).toBeUndefined();
    expect(body.paliasCommitment).toBe(r.paliasCommitment);
    expect(existsSync(r.disclosurePath!)).toBe(true);
    expect(JSON.parse(readFileSync(r.disclosurePath!, 'utf8')).batchId).toBe(r.batchId);

    const g = await srv.f('https://passki.xyz/api/receipts/batch/' + r.batchId);
    const gj = await g.json() as Record<string, unknown>;
    expect(gj).toMatchObject({ ok: true, mode: 'stealth', bound: false, verified: true, stealthAddress: stealth.address.toLowerCase(), paliasCommitment: r.paliasCommitment });
    expect(JSON.stringify(gj)).not.toContain('stealth-owner');
    const list = await (await srv.f('https://passki.xyz/api/receipts/agent/stealth-owner')).json() as { count: number };
    expect(list.count).toBe(0);

    // online verification of the anchored stealth batch
    const { fetchAnchoredReceiptBatch } = await import('./receipt-batch.js');
    const look = await fetchAnchoredReceiptBatch(r.batchId!, { api: 'https://passki.xyz', fetch: srv.f });
    const v = await verifyAnchoredReceiptBatch(look, { online: true, api: 'https://passki.xyz', fetch: srv.f });
    expect(v.ok).toBe(true);
    expect(v.anchor).toMatchObject({ mode: 'stealth', bound: false, stealthAddress: stealth.address.toLowerCase() });

    // selective disclosure, offline and online
    expect((await verifyStealthDisclosureProof(gj.paliasCommitment as string, r.disclosure)).valid).toBe(true);
    const online = await srv.f('https://passki.xyz/api/receipts/verify-disclosure', { method: 'POST', body: JSON.stringify({ batchId: r.batchId, palias: 'stealth-owner', salt: r.disclosure!.salt }) });
    expect(await online.json()).toMatchObject({ ok: true, valid: true });
    const wrong = await srv.f('https://passki.xyz/api/receipts/verify-disclosure', { method: 'POST', body: JSON.stringify({ batchId: r.batchId, palias: 'other-agent', salt: r.disclosure!.salt }) });
    expect(await wrong.json()).toMatchObject({ ok: true, valid: false });
  });

  test('dry run signs and archives without anchoring; no commitment unless requested', async () => {
    const queueDir = join(tmp, 'q2');
    for (const e of await stealthEnvelopes(1)) await enqueueAgentReceipt(stealth.address, e, { queueDir });
    const srv = anchorServer();
    const r = await anchorStealthReceiptBatch(stealth.address, stealth, { queueDir, dryRun: true, fetch: srv.f });
    expect(r.ok).toBe(true);
    expect(r.anchored).toBe(false);
    expect(r.paliasCommitment).toBeUndefined();
    expect(r.batch!.stealth).toBe(true);
    expect(srv.posted).toHaveLength(0);
    expect(readPendingReceipts(stealth.address, { queueDir })).toHaveLength(1);
  });

  test('refuses receipts that record a palias (revealed / localOnly) or come from another key', async () => {
    const queueDir = join(tmp, 'q3');
    await enqueueAgentReceipt(stealth.address, (await stealthEnvelopes(1, stealth, 'stealth-owner.passki.eth'))[0]!, { queueDir });
    await expect(anchorStealthReceiptBatch(stealth.address, stealth, { queueDir, dryRun: true })).rejects.toThrow(/records a palias/);
    const queueDir2 = join(tmp, 'q4');
    await enqueueAgentReceipt(stealth.address, (await stealthEnvelopes(1, other))[0]!, { queueDir: queueDir2 });
    await expect(anchorStealthReceiptBatch(stealth.address, stealth, { queueDir: queueDir2, dryRun: true })).rejects.toThrow(/not signed by this stealth address/);
    await expect(signReceiptBatch(await stealthEnvelopes(1, stealth, 'stealth-owner.passki.eth'), stealth, { stealth: true })).rejects.toThrow(/palias/);
    await expect(signReceiptBatch(await stealthEnvelopes(1), stealth, { stealth: true, agentPalias: 'stealth-owner' })).rejects.toThrow(/agentPalias/);
  });

  test('anchor failure keeps the queue and archives the batch as unpublished', async () => {
    const queueDir = join(tmp, 'q5');
    for (const e of await stealthEnvelopes(1)) await enqueueAgentReceipt(stealth.address, e, { queueDir });
    const f = (async () => new Response(JSON.stringify({ ok: false }), { status: 503 })) as unknown as typeof fetch;
    const r = await anchorStealthReceiptBatch(stealth.address, stealth, { queueDir, fetch: f, passkiApi: 'https://passki.xyz' });
    expect(r.ok).toBe(false);
    expect(r.pendingAfter).toBe(1);
    expect(r.archivePath).toContain('.unpublished.json');
  });
});

describe('stealth batch verification (client)', () => {
  test('verifies stealth batches offline; rejects palias leaks and foreign receipt addresses', async () => {
    const b = await signReceiptBatch(await stealthEnvelopes(2), stealth, { stealth: true });
    const v = await verifyReceiptBatchEnvelope(b, { online: true });
    expect(v.ok).toBe(true);
    expect(v.stealth).toBe(true);
    expect(v.stealthAddress).toBe(stealth.address.toLowerCase());
    expect(v.binding).toBeUndefined();

    const leaked = await signReceiptBatch(await stealthEnvelopes(1), stealth, { stealth: true });
    const tampered = { ...leaked, agentPalias: 'stealth-owner.passki.eth' };
    expect((await verifyReceiptBatchEnvelope(tampered)).ok).toBe(false);
    expect((await verifyReceiptBatchEnvelope({ ...leaked, stealth: false })).ok).toBe(false);
  });

  test('palias-bound batches still verify and bind online (backwards compatible)', async () => {
    const envs: AgentReceiptEnvelope[] = [];
    for (let i = 0; i < 2; i++) envs.push(await signAgentReceipt(receipt(i, main, 'stealth-owner.passki.eth'), main));
    const b = await signReceiptBatch(envs, main, { agentPalias: 'stealth-owner.passki.eth' });
    const srv = anchorServer();
    const post = await srv.f('https://passki.xyz/api/receipts/batch', { method: 'POST', body: JSON.stringify(b) });
    expect(post.status).toBe(201);
    const pj = await post.json() as Record<string, unknown>;
    expect(pj.agentPalias).toBe('stealth-owner.passki.eth');
    expect(pj.mode).toBeUndefined();
    const { fetchAnchoredReceiptBatch } = await import('./receipt-batch.js');
    const look = await fetchAnchoredReceiptBatch(b.batchId, { api: 'https://passki.xyz', fetch: srv.f });
    const v = await verifyAnchoredReceiptBatch(look, { online: true, api: 'https://passki.xyz', fetch: srv.f });
    expect(v.ok).toBe(true);
    expect(v.binding?.bound).toBe(true);
    expect(v.anchor).toMatchObject({ mode: 'bound', bound: true });
  });
});

describe('CLI stealth receipt anchoring', () => {
  const agentDir = join(tmp, 'agents');
  const cli = join(import.meta.dir, 'cli.ts');
  const run = (args: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawnSync([process.execPath, cli, ...args], { env: { ...process.env, PASSKI_AGENT_DIR: agentDir, PASSKI_RECEIPT_QUEUE_DIR: join(tmp, 'cliq'), ...env } });
    return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
  };
  test('flush --stealth dry-run signs with the stealth key and hides the palias; reveal + verify-disclosure work offline', async () => {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'stealth-owner.json'), JSON.stringify(main.toKeyFile()));
    const queueDir = join(tmp, 'cliq');
    for (const e of await stealthEnvelopes(1)) await enqueueAgentReceipt(stealth.address, e, { queueDir });
    const r = run(['receipts', 'flush', 'stealth-owner', '--stealth', '--stealth-scope', 'suipay-gateway.sui.io', '--commit-palias', '--dry-run']);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j.mode).toBe('stealth');
    expect(j.stealthAddress).toBe(stealth.address.toLowerCase());
    expect(j.paliasCommitment).toMatch(/^[0-9a-f]{64}$/);
    expect(r.stdout).not.toContain('stealth-owner.passki.eth');
    expect(r.stdout).not.toContain(main.address.toLowerCase());

    const rev = run(['receipt', 'reveal', 'stealth-owner', '--batch', j.batchId, '--stealth-scope', 'suipay-gateway.sui.io']);
    expect(rev.code).toBe(0);
    const proof = JSON.parse(rev.stdout);
    expect(proof.palias).toBe('stealth-owner.passki.eth');
    const proofPath = join(tmp, 'proof.json');
    writeFileSync(proofPath, JSON.stringify(proof));
    const ok = run(['receipt', 'verify-disclosure', '--commitment', j.paliasCommitment, '--proof', proofPath]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout).valid).toBe(true);
    const bad = run(['receipts', 'verify-disclosure', 'x', '--commitment', j.paliasCommitment, '--palias', 'other-agent', '--salt', proof.salt]);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.stdout).valid).toBe(false);
    const badSalt = run(['receipt', 'verify-disclosure', '--commitment', j.paliasCommitment, '--palias', 'stealth-owner', '--salt', 'ffffffffffffffff']);
    expect(JSON.parse(badSalt.stdout).valid).toBe(false);
    const missing = run(['receipts', 'flush', 'stealth-owner', '--stealth', '--dry-run']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('--stealth-scope');
  });
});

describe('MCP stealth receipt tools', () => {
  test('tools are listed and anchor/reveal/verify-disclosure round-trip against the in-process anchor', async () => {
    const queueDir = join(tmp, 'mcpq');
    const prev = process.env.PASSKI_RECEIPT_QUEUE_DIR;
    process.env.PASSKI_RECEIPT_QUEUE_DIR = queueDir;
    try {
      for (const e of await stealthEnvelopes(1)) await enqueueAgentReceipt(stealth.address, e, { queueDir });
      const srv = anchorServer();
      const s = createAgentMcpServer(main, { api: 'https://passki.xyz', fetch: srv.f });
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) as { result: { isError?: boolean; content: Array<{ text: string }> } };
        return { isError: res.result.isError === true, body: JSON.parse(res.result.content[0]!.text) as Record<string, unknown> };
      };
      const a = await call('passki_anchor_stealth_receipts', { stealthScope: 'suipay-gateway.sui.io', commitPalias: true });
      expect(a.isError).toBe(false);
      expect(a.body).toMatchObject({ ok: true, anchored: true, mode: 'stealth', disclosureSaved: true });
      expect(JSON.stringify(a.body)).not.toContain('stealth-owner');
      const batchId = a.body.batchId as string;
      const rev = await call('passki_stealth_receipt_reveal', { batchId, stealthScope: 'suipay-gateway.sui.io' });
      expect(rev.body.palias).toBe('stealth-owner.passki.eth');
      const good = await call('passki_verify_stealth_disclosure', { batchId, proof: rev.body });
      expect(good.body.valid).toBe(true);
      const bad = await call('passki_verify_stealth_disclosure', { commitment: a.body.paliasCommitment, palias: 'other-agent', salt: rev.body.salt });
      expect(bad.body.valid).toBe(false);
      const on = await call('passki_verify_stealth_disclosure', { batchId, palias: 'stealth-owner', salt: rev.body.salt, online: true });
      expect(on.body).toMatchObject({ ok: true, valid: true });
      const ver = await call('passki_verify_receipt', { batchId, online: true });
      expect(ver.body.ok).toBe(true);
      expect((ver.body.anchor as Record<string, unknown>).mode).toBe('stealth');
    } finally {
      if (prev === undefined) delete process.env.PASSKI_RECEIPT_QUEUE_DIR; else process.env.PASSKI_RECEIPT_QUEUE_DIR = prev;
    }
  });
});
