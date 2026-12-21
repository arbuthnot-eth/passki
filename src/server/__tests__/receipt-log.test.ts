import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskiAgent } from '../../../packages/passki-agent/src/index.js';
import { appendToReceiptLog, checkReceiptProof, proveReceipt, receiptLogStatus, syncReceiptLog, type ReceiptLogOptions } from '../../../packages/passki-agent/src/receipt-log.js';
import { checkpointHash, receiptLogHash, receiptLogPath, receiptLogRoot, signCheckpoint, verifyCheckpoint, verifyReceiptProof } from '../../../packages/passki-agent/src/receipt-log-core.js';
import { publishPaidFetchReceipt, signAgentReceipt, verifyAgentReceipt, type AgentPaymentReceipt } from '../../../packages/passki-agent/src/walrus-receipts.js';
import { ReceiptLogStore, handleReceiptLogGet, handleReceiptLogPost } from '../receipt-log.js';

const NAME = 'scout.passki.eth';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'receipt-log-')); dirs.push(d); return d; };

function setup() {
  const agent = PasskiAgent.generate();
  let signatures = 0;
  const signer = { address: agent.address, signPersonalMessage: (m: string | Uint8Array) => { signatures++; return agent.signPersonalMessage(m); } };
  const db = new Database(':memory:');
  const store = new ReceiptLogStore({ exec(q: string, ...b: unknown[]) { const s = db.query(q); if (/^\s*SELECT/i.test(q)) { const r = s.all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => r }; } s.run(...(b as never[])); return { toArray: () => [] }; } });
  const clock = { t: Date.parse('2026-12-21T12:00:00.000Z') }, net = { down: false, loseAnswers: false }, sent: string[] = [];
  const now = () => new Date(clock.t);
  const names: Record<string, string> = { scout: agent.address };
  const deps = { store: { append: async (l: string, e: any) => store.append(l, e), get: async (l: string, s: number) => store.get(l, s), list: async (l: string, b: number) => store.list(l, b) }, lookupPq: async (l: string) => ({ claimed: !!names[l], pqAddress: names[l] ?? null }), now };
  const f = (async (url: string, init?: RequestInit) => {
    if (net.down) throw new Error('offline');
    const [, name, seq] = new URL(url).pathname.replace('/api/receipts/log', '').split('/');
    if (init?.body) sent.push(String(init.body));
    const r = init?.method === 'POST' ? await handleReceiptLogPost(new Request(url, init), deps) : await handleReceiptLogGet(new Request(url), name!, seq, deps);
    if (net.loseAnswers && init?.method === 'POST') throw new Error('connection reset');
    return r;
  }) as unknown as typeof fetch;
  const o = (dir = folder()): ReceiptLogOptions => ({ dir, now, fetch: f });
  const receipt = (i: number): AgentPaymentReceipt => ({
    version: 1, protocol: 'x402', palias: NAME, agentAddress: agent.address, scheme: 'ml-dsa-65', timestamp: now().toISOString(), url: 'https://api.example/private?q=' + i, method: 'GET',
    challenge: null, paymentReceipt: null, txDigest: 'tx' + i, amount: '5000', asset: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC', recipient: '0x' + '22'.repeat(32),
  });
  return { agent, signer, store, clock, net, sent, names, deps, f, o, receipt, signed: () => signatures, add: (i: number, opts: ReceiptLogOptions) => appendToReceiptLog(receipt(i), signer, opts) };
}
const post = (s: ReturnType<typeof setup>, body: unknown) => handleReceiptLogPost(new Request('https://passki.xyz/api/receipts/log', { method: 'POST', body: JSON.stringify(body) }), s.deps);

describe('receipt log', () => {
  test('1,000 paid calls need one signature, and Passki receives one small summary', async () => {
    const s = setup(), o = { ...s.o(), maxReceipts: 1000 };
    for (let i = 0; i < 1000; i++) s.add(i, o);
    expect(s.signed()).toBe(1);
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 1, notPosted: 0, waiting: 0 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.length).toBeLessThan(8000);
    expect(s.sent[0]).not.toContain('api.example');
    const proof = await proveReceipt(NAME, 'tx637', s.signer, o);
    expect(JSON.stringify({ path: proof.path }).length).toBeLessThan(800);
    expect(await checkReceiptProof(JSON.parse(JSON.stringify(proof)), o)).toMatchObject({ ok: true, posted: true, window: 1, anchoredAt: '2026-12-21T12:00:00.000Z' });
    expect((await verifyAgentReceipt(proof.envelope)).ok).toBe(true);
    expect(proof.envelope.receiptHash).toBe(receiptLogHash(proof.receipt));
  }, 30_000);

  test('every position in windows of every small size can be proven, and nothing else can', () => {
    for (let n = 1; n <= 17; n++) {
      const h = Array.from({ length: n }, (_, i) => receiptLogHash({ i }));
      expect(new Set([receiptLogRoot(h), receiptLogRoot([...h, h.at(-1)!])]).size).toBe(2); // repeating the last one changes the root
      const s = PasskiAgent.generate();
      const receipts = Array.from({ length: n }, (_, i) => ({ i, palias: NAME, agentAddress: s.address }));
      const hashes = receipts.map(receiptLogHash);
      const checkpoint = signCheckpoint({ version: 'passki-receipt-log/v1', agentPalias: NAME, seq: 1, prev: null, openedAt: '2026-12-21T12:00:00.000Z', closedAt: '2026-12-21T12:00:00.000Z', maxWindowSeconds: 60, receiptCount: n, totalReceipts: n, merkleRoot: receiptLogRoot(hashes) }, s);
      const i = n - 1, good = { receipt: receipts[i]!, index: i, path: receiptLogPath(hashes, i), checkpoint };
      for (let j = 0; j < n; j++) expect(verifyReceiptProof({ receipt: receipts[j], index: j, path: receiptLogPath(hashes, j), checkpoint }).ok).toBe(true);
      expect(verifyReceiptProof({ ...good, receipt: { ...receipts[i], i: 99 } }).ok).toBe(false);
      expect(verifyReceiptProof({ ...good, path: [...good.path, 'a'.repeat(64)] }).ok).toBe(false);
      if (n > 1) { expect(verifyReceiptProof({ ...good, index: 0 }).ok).toBe(false); expect(verifyReceiptProof({ ...good, path: good.path.slice(1) }).ok).toBe(false); }
    }
  });

  test('a window closes on time, and windows are chained', async () => {
    const s = setup(), o = { ...s.o(), windowSeconds: 60 };
    const forged = signCheckpoint({ version: 'passki-receipt-log/v1', agentPalias: NAME, seq: 1, prev: null, openedAt: '2026-12-21T12:00:00.000Z', closedAt: '2026-12-21T12:00:00.000Z', maxWindowSeconds: 60, receiptCount: 1, totalReceipts: 1, merkleRoot: 'a'.repeat(64) }, s.agent);
    expect((await post(s, { ...forged, merkleRoot: 'b'.repeat(64) })).status).toBe(400);
    s.add(1, o); s.clock.t += 30_000; expect(s.add(2, o)).toMatchObject({ waiting: 2, signed: 0 });
    s.clock.t += 31_000; expect(s.add(3, o)).toMatchObject({ waiting: 1, signed: 1 });
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 1, waiting: 1 });
    s.clock.t += 61_000;
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 1, waiting: 0 });
    const [b, a] = s.store.list('scout', 99);
    expect(b!.checkpoint).toMatchObject({ seq: 2, prev: a!.hash, receiptCount: 1, totalReceipts: 3 });
    expect(s.signed()).toBe(2);
  });

  test('a clock change or a shorter setting cannot jam the log', async () => {
    const s = setup(), dir = folder();
    s.add(1, s.o(dir)); s.clock.t += 1_800_000; s.add(2, s.o(dir));
    s.add(3, { ...s.o(dir), windowSeconds: 60 }); // the setting was shortened
    s.clock.t -= 7_200_000; s.add(4, s.o(dir)); // the clock was put back
    s.clock.t += 7_200_000;
    expect(await syncReceiptLog(NAME, s.signer, { ...s.o(dir), sealNow: true })).toMatchObject({ ok: true, notPosted: 0, waiting: 0 });
    expect(s.store.list('scout', 99)[0]!.checkpoint.totalReceipts).toBe(4);
  });

  test('posted windows cannot be replaced, skipped or signed by anyone else', async () => {
    const s = setup(), o = s.o();
    s.add(1, o); await syncReceiptLog(NAME, s.signer, { ...o, sealNow: true });
    const { signature: _, ...one } = s.store.get('scout', 1)!.checkpoint;
    expect((await post(s, s.store.get('scout', 1)!.checkpoint)).status).toBe(200); // same again is fine
    const other = 'b'.repeat(64), hash = checkpointHash(one);
    for (const c of [{ ...one, merkleRoot: other }, { ...one, seq: 3, prev: hash, totalReceipts: 2 }, { ...one, seq: 2, prev: other, totalReceipts: 2 }, { ...one, seq: 2, prev: hash, totalReceipts: 9 }]) expect((await post(s, signCheckpoint(c, s.agent))).status).toBe(409);
    const next = { ...one, seq: 2, prev: hash, totalReceipts: 2 };
    expect((await post(s, signCheckpoint(next, PasskiAgent.generate()))).status).toBe(403);
    expect((await post(s, { ...signCheckpoint(next, s.agent), receiptCount: 2 })).status).toBe(400);
    expect((await post(s, signCheckpoint({ ...next, closedAt: '2026-12-22T12:00:00.000Z', maxWindowSeconds: 86_400 }, s.agent))).status).toBe(400);
    for (const c of [{ ...next, prev: null }, { ...next, receiptCount: 0 }, { ...next, closedAt: '2026-12-21T11:00:00.000Z' }, { ...next, maxWindowSeconds: 1e9 }, { ...next, agentPalias: 'scout.whelm.eth' }]) expect(verifyCheckpoint(signCheckpoint(c as never, s.agent)).ok).toBe(false);
    expect((await post(s, signCheckpoint(next, s.agent))).status).toBe(201);
  });

  test('a proof fails if Passki never got the window, or got a different one', async () => {
    const s = setup(), a = { ...s.o(), maxReceipts: 1 }, b = { ...s.o(), maxReceipts: 1 };
    s.add(1, a);
    const proof = await proveReceipt(NAME, 'tx1', s.signer, a);
    expect(await checkReceiptProof(proof, a)).toMatchObject({ ok: false, posted: false });
    expect(await checkReceiptProof(proof, { ...a, online: false })).toMatchObject({ ok: true, posted: null });
    s.add(2, b); await syncReceiptLog(NAME, s.signer, b);
    expect(await checkReceiptProof(proof, a)).toMatchObject({ ok: false, error: expect.stringContaining('different window') });
    s.net.down = true;
    await expect(checkReceiptProof(proof, a)).rejects.toThrow('offline');
  });

  test('nothing is lost or counted twice by a crash, an outage or a lost answer', async () => {
    const s = setup(), o = s.o();
    s.add(1, o); s.add(2, o);
    const dir = receiptLogStatus(NAME, s.agent.address, o).folder, waiting = join(dir, 'waiting');
    writeFileSync(join(waiting, 'cut-short.tmp'), '{"ver');
    writeFileSync(join(dir, 'lock-7'), ''); utimesSync(join(dir, 'lock-7'), 0, 0); // left by a crashed process
    const copy = new Map(readdirSync(waiting).map((f) => [f, readFileSync(join(waiting, f), 'utf8')]));
    s.net.down = true;
    await expect(syncReceiptLog(NAME, s.signer, { ...o, sealNow: true })).rejects.toThrow('offline');
    for (const [f, text] of copy) writeFileSync(join(waiting, f), text); // the crash came after signing, before clearing
    s.net.down = false; s.net.loseAnswers = true;
    await expect(syncReceiptLog(NAME, s.signer, o)).rejects.toThrow('reset');
    s.net.loseAnswers = false;
    s.add(3, o);
    expect(await syncReceiptLog(NAME, s.signer, { ...o, sealNow: true })).toMatchObject({ ok: true, posted: 2, notPosted: 0, waiting: 0 });
    expect(s.store.list('scout', 99)[0]!.checkpoint).toMatchObject({ seq: 2, totalReceipts: 3 });
  });

  test('the same agent on two computers: both logs are kept, in one chain', async () => {
    const s = setup(), a = { ...s.o(), maxReceipts: 1 }, b = { ...s.o(), maxReceipts: 1 };
    let i = 0;
    for (let round = 0; round < 3; round++) { for (const o of [a, b, b]) s.add(++i, o); for (const o of [a, b]) expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, notPosted: 0, waiting: 0 }); }
    s.add(++i, a); s.add(++i, b);
    for (const r of await Promise.all([syncReceiptLog(NAME, s.signer, a), syncReceiptLog(NAME, s.signer, b), syncReceiptLog(NAME, s.signer, b)])) expect(r.ok).toBe(true);
    const all = s.store.list('scout', 99);
    expect(all.map((e) => e.checkpoint.totalReceipts)).toEqual(Array.from({ length: 11 }, (_, n) => 11 - n));
    for (let n = 1; n <= i; n++) expect(await checkReceiptProof(await proveReceipt(NAME, 'tx' + n, s.signer, n % 3 === 1 ? a : b).catch(() => proveReceipt(NAME, 'tx' + n, s.signer, n % 3 === 1 ? b : a)), a)).toMatchObject({ ok: true });
  });

  test('a crash at any step of renumbering loses and doubles nothing', async () => {
    for (let step = 0; step < 14; step++) {
      const s = setup(), a = { ...s.o(), maxReceipts: 1 }, b = { ...s.o(), maxReceipts: 2 };
      s.add(1, a); s.add(2, a); await syncReceiptLog(NAME, s.signer, a);
      for (let i = 3; i < 9; i++) s.add(i, b);
      const dir = receiptLogStatus(NAME, s.agent.address, b).folder, signed = readdirSync(join(dir, 'signed')).sort().reverse();
      // Repeat by hand what renumbering does, stopping after `step` file operations.
      let left = step;
      out: for (const f of signed) {
        const w = JSON.parse(readFileSync(join(dir, 'signed', f), 'utf8'));
        for (const [i, id] of w.ids.entries()) { if (left-- <= 0) break out; writeFileSync(join(dir, 'waiting', id.slice(0, 30) + '-' + f.slice(16, 32) + '.json'), JSON.stringify(w.receipts[i])); }
        if (left-- <= 0) break;
        rmSync(join(dir, 'signed', f));
      }
      s.add(9, b);
      expect(await syncReceiptLog(NAME, s.signer, { ...b, sealNow: true })).toMatchObject({ ok: true, notPosted: 0, waiting: 0 });
      expect(s.store.list('scout', 99)[0]!.checkpoint.totalReceipts).toBe(9);
      for (let i = 3; i < 10; i++) expect(await checkReceiptProof(await proveReceipt(NAME, 'tx' + i, s.signer, b), b)).toMatchObject({ ok: true });
    }
  }, 30_000);

  test('two processes that both signed the same window number keep every receipt, once', async () => {
    const s = setup(), a = s.o(), b = s.o();
    s.add(1, a); s.add(2, a);
    const at = (o: ReceiptLogOptions, d: string) => join(receiptLogStatus(NAME, s.agent.address, o).folder, d);
    const copy = (d: string) => { for (const f of readdirSync(at(a, d))) writeFileSync(join(at(b, d), f), readFileSync(join(at(a, d), f))); };
    copy('waiting'); s.add(3, b); // b signs receipts 1, 2 and 3; a signs 1 and 2
    s.net.down = true;
    for (const o of [a, b]) await expect(syncReceiptLog(NAME, s.signer, { ...o, sealNow: true })).rejects.toThrow('offline');
    s.net.down = false;
    copy('signed');
    expect(readdirSync(at(b, 'signed'))).toHaveLength(2);
    expect(await syncReceiptLog(NAME, s.signer, b)).toMatchObject({ ok: true, notPosted: 0, waiting: 0 });
    expect(s.store.list('scout', 99)[0]!.checkpoint.totalReceipts).toBe(3);
    for (const i of [1, 2, 3]) expect(await checkReceiptProof(await proveReceipt(NAME, 'tx' + i, s.signer, b), b)).toMatchObject({ ok: true });
  });

  test('recording a payment never waits and never loses the receipt', async () => {
    const s = setup(), o = { ...s.o(), maxReceipts: 2 };
    const dir = (s.add(1, o), receiptLogStatus(NAME, s.agent.address, o).folder);
    for (const f of readdirSync(dir)) if (f.startsWith('lock-')) rmSync(join(dir, f));
    writeFileSync(join(dir, 'lock-1'), '');
    const t = performance.now();
    expect(s.add(2, o)).toMatchObject({ waiting: 2, signed: 0 });
    expect(performance.now() - t).toBeLessThan(500);
    expect(s.add(3, { ...o, windowSeconds: NaN })).toMatchObject({ waiting: 3, error: expect.stringContaining('window') });
    utimesSync(join(dir, 'lock-1'), 0, 0);
    expect(s.add(4, o)).toMatchObject({ waiting: 0, signed: 2 });
    const failed = await publishPaidFetchReceipt(s.receipt(5), s.signer, { mode: 'log' }, { log: async () => { throw new Error('disk full'); } });
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining('disk full') });
    expect((await verifyAgentReceipt(failed.envelope!)).ok).toBe(true);
  });

  test('a payment signs two windows at most, and stops if another process took over', async () => {
    const s = setup(), slow = { ...s.o(), maxReceipts: 9 }, o = { ...slow, maxReceipts: 1 };
    for (let i = 0; i < 6; i++) s.add(i, slow);
    expect(s.add(6, o)).toMatchObject({ signed: 2, waiting: 5 });
    // While this process is busy signing, it is paused so long that another one takes over and signs instead.
    const dir = receiptLogStatus(NAME, s.agent.address, o).folder;
    const paused = { address: s.agent.address, signPersonalMessage: (m: string | Uint8Array) => {
      for (const f of readdirSync(dir)) if (f.startsWith('lock-')) utimesSync(join(dir, f), 0, 0);
      expect(s.add(8, o)).toMatchObject({ signed: 2 });
      return s.agent.signPersonalMessage(m);
    } };
    expect(appendToReceiptLog(s.receipt(7), paused, o)).toMatchObject({ signed: 0, waiting: 5, error: expect.stringContaining('took over') });
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 9, waiting: 0 });
    expect(s.store.list('scout', 99)[0]!.checkpoint.totalReceipts).toBe(9);
  });

  test('a public log that lies is refused', async () => {
    const s = setup(), o = { ...s.o(), maxReceipts: 1 };
    s.add(1, o);
    const lie = (latest: unknown) => (async (_: string, init?: RequestInit) => (init?.method === 'POST' ? Response.json({ ok: false }, { status: 409 }) : Response.json({ ok: true, checkpoints: [latest] }))) as unknown as typeof fetch;
    for (const c of [{ seq: '3' }, { seq: 9, totalReceipts: 9 }, 5]) expect(await syncReceiptLog(NAME, s.signer, { ...o, fetch: lie(c) })).toMatchObject({ ok: false, error: expect.stringContaining('not valid') });
    const proof = await proveReceipt(NAME, 'tx1', s.signer, o);
    expect(await checkReceiptProof(proof, { ...o, fetch: (async () => Response.json({ ok: true })) as unknown as typeof fetch })).toMatchObject({ ok: false, posted: null });
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 1 });
  });

  test('one name cannot fill the log', async () => {
    const s = setup(), o = { ...s.o(), maxReceipts: 1 };
    for (let i = 0; i < 301; i++) s.add(i, o);
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: false, posted: 300, notPosted: 1, error: expect.stringContaining('longer windows') });
    s.clock.t += 86_400_001;
    expect(await syncReceiptLog(NAME, s.signer, o)).toMatchObject({ ok: true, posted: 1 });
  }, 30_000);

  test('paying in log mode signs nothing by itself, and a failure never breaks the payment', async () => {
    const s = setup(), o = s.o();
    const log = async (r: AgentPaymentReceipt) => appendToReceiptLog(r, s.signer, o);
    expect(await publishPaidFetchReceipt(s.receipt(1), s.signer, { mode: 'log' }, { log })).toMatchObject({ ok: true, waiting: 1, receiptHash: receiptLogHash(s.receipt(1)) });
    expect(s.signed()).toBe(0);
    expect((await signAgentReceipt(s.receipt(1), s.signer)).receiptHash).toBe(receiptLogHash(s.receipt(1)));
    expect(await publishPaidFetchReceipt({ ...s.receipt(2), palias: '' }, s.signer, { mode: 'log' }, { log })).toMatchObject({ ok: false, error: expect.stringContaining('name') });
    expect(receiptLogStatus(NAME, s.agent.address, o)).toMatchObject({ waiting: 1, notPosted: 0 });
  });

  test('the public pages list windows without gaps', async () => {
    const s = setup(), o = { ...s.o(), maxReceipts: 1 };
    for (let i = 0; i < 25; i++) s.add(i, o);
    await syncReceiptLog(NAME, s.signer, o);
    const get = async (path: string, seq?: string) => { const r = await handleReceiptLogGet(new Request('https://passki.xyz/' + path), 'scout', seq, s.deps); return { status: r.status, body: await r.json() as any }; };
    const a = await get(''), b = await get('?before=' + a.body.before);
    expect(a.body.windows).toBe(25);
    expect([...a.body.checkpoints, ...b.body.checkpoints].map((c: any) => c.seq)).toEqual(Array.from({ length: 25 }, (_, i) => 25 - i));
    expect(b.body.before).toBeUndefined();
    expect((await get('', '3')).body.checkpoint.seq).toBe(3);
    for (const bad of ['0', '26', 'x', '1e3']) expect((await get('', bad)).status).toBe(404);
    expect((await get('?before=x')).status).toBe(400);
  });
});
