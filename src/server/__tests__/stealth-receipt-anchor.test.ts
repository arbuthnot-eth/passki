import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import { signAgentReceipt, type AgentPaymentReceipt, type AgentReceiptEnvelope } from '../../../packages/passki-agent/src/walrus-receipts.js';
import { signReceiptBatch } from '../../../packages/passki-agent/src/receipt-batch.js';
import { computePaliasCommitment, createStealthDisclosureProof } from '../../../packages/passki-agent/src/stealth-receipt-anchor.js';
import {
  computeStealthPaliasCommitment,
  createMemoryReceiptBatchStore,
  handleReceiptBatchAgentList,
  handleReceiptBatchAnchorGet,
  handleReceiptBatchAnchorPost,
  handleStealthDisclosureVerify,
  verifyReceiptBatchForAnchor,
  type ReceiptBatchAnchorDeps,
} from '../receipt-batch-anchor.js';

const owner = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'anchor-bot', parent: 'passki.eth' });
const stealth = owner.stealthSuiIdentity('suipay-gateway.sui.io').signer;
const stranger = PasskiAgent.generate();
const PAY_TO = '0x' + 'cd'.repeat(32);

function sample(i: number, signer: { address: string }, palias: string, protocol: 'suipay' | 'x402' = 'suipay'): AgentPaymentReceipt {
  return {
    version: 1, protocol, palias, agentAddress: signer.address.toLowerCase(), scheme: 'ml-dsa-65',
    timestamp: new Date(Date.UTC(2026, 11, 21, 8, 30, i)).toISOString(), url: 'https://suipay-gateway.sui.io/v1/x' + i, method: 'POST',
    challenge: { status: 402 }, paymentReceipt: { success: true }, txDigest: 'DG' + i, amount: '5000',
    asset: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', recipient: PAY_TO,
  };
}
async function envs(n: number, signer: PasskiAgent, palias: string): Promise<AgentReceiptEnvelope[]> {
  const out: AgentReceiptEnvelope[] = [];
  for (let i = 0; i < n; i++) out.push(await signAgentReceipt(sample(i, signer, palias), signer));
  return out;
}
const stealthBatch = async (n = 2, signer = stealth, paliasCommitment?: string) =>
  signReceiptBatch(await envs(n, signer, ''), signer, { stealth: true, ...(paliasCommitment ? { paliasCommitment } : {}) });

function deps(over: Partial<ReceiptBatchAnchorDeps> = {}): ReceiptBatchAnchorDeps & { store: NonNullable<ReceiptBatchAnchorDeps['store']> } {
  let lookups = 0;
  const d = {
    store: createMemoryReceiptBatchStore(),
    lookupPq: async (label: string) => { lookups++; return label === 'anchor-bot' ? { claimed: true, pqAddress: owner.address.toLowerCase() } : { claimed: false, pqAddress: null }; },
    ...over,
  } as ReceiptBatchAnchorDeps & { store: NonNullable<ReceiptBatchAnchorDeps['store']> };
  return Object.assign(d, { lookups: () => lookups });
}
const post = (body: unknown) => new Request('https://passki.xyz/api/receipts/batch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const dpost = (body: unknown) => new Request('https://passki.xyz/api/receipts/verify-disclosure', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const get = (path: string) => new Request('https://passki.xyz' + path);

describe('stealth receipt batch anchor', () => {
  test('anchors a stealth batch verified against signerPublicKey, without a palias lookup, and serves stealth metadata', async () => {
    const d = deps();
    const proof = await createStealthDisclosureProof('anchor-bot.passki.eth');
    const b = await stealthBatch(2, stealth, proof.paliasCommitment);
    const r = await handleReceiptBatchAnchorPost(post(b), d);
    expect(r.status).toBe(201);
    const j = await r.json() as Record<string, unknown>;
    expect(j).toMatchObject({ ok: true, batchId: b.batchId, mode: 'stealth', bound: false, verified: true, stealthAddress: stealth.address.toLowerCase(), paliasCommitment: proof.paliasCommitment, idempotent: false });
    expect(j.agentPalias).toBeUndefined();
    expect((d as unknown as { lookups: () => number }).lookups()).toBe(0);
    expect(JSON.stringify(j)).not.toContain('anchor-bot');

    const g = await handleReceiptBatchAnchorGet(get('/api/receipts/batch/' + b.batchId), b.batchId, d);
    const gj = await g.json() as Record<string, unknown>;
    expect(g.status).toBe(200);
    expect(gj).toMatchObject({ ok: true, mode: 'stealth', bound: false, verified: true, stealthAddress: stealth.address.toLowerCase(), paliasCommitment: proof.paliasCommitment });
    expect(gj.agentPalias).toBeUndefined();
    expect(JSON.stringify(gj)).not.toContain('anchor-bot');
    expect((gj.batch as Record<string, unknown>).batchHash).toBe(b.batchHash);

    const again = await handleReceiptBatchAnchorPost(post(b), d);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ idempotent: true, mode: 'stealth' });

    for (const name of ['anchor-bot', stealth.address.toLowerCase()]) {
      const l = await (await handleReceiptBatchAgentList(get('/api/receipts/agent/' + name), name, d)).json() as { count?: number; ok: boolean };
      expect(l.count ?? 0).toBe(0);
    }
  });

  test('stealth batch without a commitment is fine and omits paliasCommitment', async () => {
    const d = deps();
    const b = await stealthBatch(1);
    const r = await handleReceiptBatchAnchorPost(post(b), d);
    expect(r.status).toBe(201);
    const j = await r.json() as Record<string, unknown>;
    expect(j.mode).toBe('stealth');
    expect(j.paliasCommitment).toBeUndefined();
  });

  test('rejects a stealth batch that names a palias, carries a revealed receipt, or claims a foreign agentAddress', async () => {
    const d = deps();
    const b = await stealthBatch(1);
    const named = await handleReceiptBatchAnchorPost(post({ ...b, agentPalias: 'anchor-bot.passki.eth' }), d);
    expect(named.status).toBe(400);

    const revealed = await signReceiptBatch(await envs(1, stealth, ''), stealth, { stealth: true });
    const withPalisReceipt = { ...revealed, receipts: await envs(1, stealth, 'anchor-bot.passki.eth') };
    const rr = await handleReceiptBatchAnchorPost(post(withPalisReceipt), d);
    expect(rr.status).toBeGreaterThanOrEqual(400);

    // Address spoofing: a receipt whose agentAddress names another address (e.g. the main palias address).
    const spoofReceipt = { ...(await envs(1, stealth, ''))[0]!, receipt: { ...(await envs(1, stealth, ''))[0]!.receipt, agentAddress: owner.address.toLowerCase() } };
    const spoof = { ...revealed, receipts: [spoofReceipt] };
    const sr = await handleReceiptBatchAnchorPost(post(spoof), d);
    expect(sr.status).toBeGreaterThanOrEqual(400);
    expect(await d.store.get(revealed.batchId)).toBeNull();
  });

  test('rejects tampered signatures and a signerPublicKey that does not match the signature key', async () => {
    const d = deps();
    const b = await stealthBatch(1);
    const other = await stealthBatch(1, stranger);
    const swapped = { ...b, signerPublicKey: other.signerPublicKey };
    const r = await handleReceiptBatchAnchorPost(post(swapped), d);
    expect(r.status).toBe(401);
    const badSig = { ...b, signature: other.signature };
    expect((await handleReceiptBatchAnchorPost(post(badSig), d)).status).toBe(401);
    const v = await verifyReceiptBatchForAnchor({ ...b, paliasCommitment: 'zz' });
    expect(v.ok).toBe(false);
  });

  test('palias-bound batches are unchanged and cannot smuggle paliasCommitment', async () => {
    const d = deps();
    const b = await signReceiptBatch(await envs(2, owner, 'anchor-bot.passki.eth'), owner, { agentPalias: 'anchor-bot.passki.eth' });
    const r = await handleReceiptBatchAnchorPost(post(b), d);
    expect(r.status).toBe(201);
    const j = await r.json() as Record<string, unknown>;
    expect(j).toMatchObject({ ok: true, agentPalias: 'anchor-bot.passki.eth' });
    expect(j.mode).toBeUndefined();
    const g = await (await handleReceiptBatchAnchorGet(get('/api/receipts/batch/' + b.batchId), b.batchId, d)).json() as Record<string, unknown>;
    expect(g.agentPalias).toBe('anchor-bot.passki.eth');
    expect(g.mode).toBeUndefined();
    const l = await (await handleReceiptBatchAgentList(get('/api/receipts/agent/anchor-bot'), 'anchor-bot', d)).json() as { count: number };
    expect(l.count).toBe(1);
    const smuggle = await signReceiptBatch(await envs(1, owner, 'anchor-bot.passki.eth'), owner, { agentPalias: 'anchor-bot.passki.eth' });
    expect((await handleReceiptBatchAnchorPost(post({ ...smuggle, paliasCommitment: 'a'.repeat(64) }), d)).status).toBe(400);
    const noPalias = await stealthBatch(1);
    const { stealth: _s, ...plain } = noPalias;
    expect((await handleReceiptBatchAnchorPost(post(plain), d)).status).toBe(400);
  });
});

describe('POST /api/receipts/verify-disclosure', () => {
  test('valid disclosure, wrong palias, wrong salt; nothing revealed is stored or echoed', async () => {
    const d = deps();
    const proof = await createStealthDisclosureProof('anchor-bot.passki.eth');
    const b = await stealthBatch(1, stealth, proof.paliasCommitment);
    expect((await handleReceiptBatchAnchorPost(post(b), d)).status).toBe(201);

    const ok = await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, palias: 'anchor-bot', salt: proof.salt }), d);
    const okj = await ok.json() as Record<string, unknown>;
    expect(ok.status).toBe(200);
    expect(okj).toMatchObject({ ok: true, valid: true, batchId: b.batchId, stored: false });
    expect(JSON.stringify(okj)).not.toContain('anchor-bot');
    expect(JSON.stringify(okj)).not.toContain(proof.salt);

    expect(await (await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, palias: 'someone-else', salt: proof.salt }), d)).json()).toMatchObject({ valid: false });
    expect(await (await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, palias: 'anchor-bot', salt: 'ffffffffffffffff' }), d)).json()).toMatchObject({ valid: false });

    const byCommitment = await handleStealthDisclosureVerify(dpost({ paliasCommitment: proof.paliasCommitment, palias: 'ANCHOR-BOT.passki.eth', salt: proof.salt }), d);
    expect(await byCommitment.json()).toMatchObject({ ok: true, valid: true });
    const mismatch = await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, paliasCommitment: 'b'.repeat(64), palias: 'anchor-bot', salt: proof.salt }), d);
    expect(await mismatch.json()).toMatchObject({ valid: false });

    const stored = await d.store.get(b.batchId);
    expect(JSON.stringify(stored)).not.toContain('anchor-bot');

    expect((await handleStealthDisclosureVerify(dpost({ batchId: 'rb-20261221T000000Z-00000000000000aa', palias: 'anchor-bot', salt: proof.salt }), d)).status).toBe(404);
    expect((await handleStealthDisclosureVerify(dpost({ palias: 'anchor-bot', salt: proof.salt }), d)).status).toBe(400);
    expect((await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, palias: 'anchor-bot', salt: 'x' }), d)).status).toBe(400);
    expect((await handleStealthDisclosureVerify(dpost('{'), d)).status).toBe(400);
  });

  test('server and SDK compute identical commitments', async () => {
    expect(await computeStealthPaliasCommitment('Anchor-Bot', '0123456789abcdef')).toBe(await computePaliasCommitment('anchor-bot.passki.eth', '0123456789abcdef'));
  });

  test('a stealth batch without a commitment cannot be disclosed', async () => {
    const d = deps();
    const b = await stealthBatch(1);
    await handleReceiptBatchAnchorPost(post(b), d);
    expect(await (await handleStealthDisclosureVerify(dpost({ batchId: b.batchId, palias: 'anchor-bot', salt: '0123456789abcdef' }), d)).json()).toMatchObject({ valid: false });
  });
});
