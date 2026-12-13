import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { completeUsdcBridge, getUsdcBridgeStatus, quoteUsdcBridge } from './index.js';

const calls: Array<{ url: string; body?: any }> = [];
let server: ReturnType<typeof Bun.serve>;
let api: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => undefined) : undefined;
      calls.push({ url: u.pathname, body });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      if (u.pathname === '/api/bridge/usdc/quote') {
        const b = body as any;
        if (b.fromChain === b.toChain) return json({ ok: false, error: 'fromChain and toChain must differ' }, 400);
        return json({ ok: true, quote: { fromChain: b.fromChain, toChain: b.toChain, amountMicro: b.amountUsdcMicro, mode: 'fast' }, burn: { kind: 'evm' }, next: 'Sign the burn' });
      }
      if (u.pathname.startsWith('/api/bridge/usdc/status/')) return json({ ok: true, status: 'complete', sourceChain: 'base', txHash: '0x1', suiMintReady: true, messages: [] });
      if (u.pathname === '/api/bridge/usdc/complete') {
        const b = body as any;
        if (b.txHash === 'pending') return json({ ok: true, status: 'pending', retryAfterSec: 5 }, 202);
        return json({ ok: true, status: 'minted', voucher: b.voucherId ? { voucherId: b.voucherId, status: 'funded' } : undefined });
      }
      return json({ ok: false }, 404);
    },
  });
  api = 'http://127.0.0.1:' + server.port;
});
afterAll(() => server.stop(true));

const cli = async (...argv: string[]) => {
  const p = Bun.spawn(['bun', new URL('./cli.ts', import.meta.url).pathname, ...argv, '--api', api], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PASSKI_OPERATOR_TOKEN: '' } });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code, json: () => JSON.parse(stdout) };
};

describe('passki-agent USDC bridge (Circle CCTP V2)', () => {
  test('SDK quote converts nothing implicitly and forwards micro amounts as strings', async () => {
    const q = await quoteUsdcBridge({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: 2_500_000n, recipient: '0x' + '98'.repeat(32) }, { api });
    expect(q.quote).toMatchObject({ fromChain: 'base', toChain: 'sui', amountMicro: '2500000' });
    await expect(quoteUsdcBridge({ fromChain: 'sui', toChain: 'sui', amountUsdcMicro: 1, recipient: '0x1' }, { api })).rejects.toThrow(/differ/);
    await expect(quoteUsdcBridge({ fromChain: 'noble' as never, toChain: 'sui', amountUsdcMicro: 1, recipient: '0x1' }, { api })).rejects.toThrow(/chains/);
  });
  test('SDK status + complete (with voucher funding)', async () => {
    expect(await getUsdcBridgeStatus('base', '0x' + 'ab'.repeat(32), { api })).toMatchObject({ status: 'complete', suiMintReady: true });
    const done = await completeUsdcBridge({ sourceChain: 'solana', txHash: 'sig', voucherId: 'iv_' + '1'.repeat(32) }, { api });
    expect(done).toMatchObject({ status: 'minted', voucher: { status: 'funded' } });
    expect((await completeUsdcBridge({ sourceChain: 'base', txHash: 'pending' }, { api })).status).toBe('pending');
  });
  test('CLI bridge quote|status|complete', async () => {
    const q = await cli('bridge', 'quote', '--from', 'base', '--to', 'sui', '--amount', '2.5', '--recipient', '0x' + '98'.repeat(32));
    expect(q.code).toBe(0);
    expect(q.json().quote.amountMicro).toBe('2500000');
    expect((await cli('bridge', 'quote', '--from', 'moon', '--to', 'sui', '--amount', '1', '--recipient', 'x')).code).toBe(1);
    expect((await cli('bridge', 'quote', '--from', 'base', '--to', 'sui', '--amount', '1.1234567', '--recipient', 'x')).code).toBe(1);
    const s = await cli('bridge', 'status', 'base', '0x' + 'ab'.repeat(32));
    expect(s.json().status).toBe('complete');
    const c = await cli('bridge', 'complete', 'base', '0x' + 'ab'.repeat(32), '--voucher', 'iv_' + '2'.repeat(32));
    expect(c.json()).toMatchObject({ status: 'minted', voucher: { status: 'funded' } });
    expect((await cli('bridge', 'complete', 'sui', 'x')).code).toBe(1);
    expect((await cli('bridge', 'nope')).code).toBe(1);
  }, 30_000);
});

describe('agent claims bridged USDC on Sui with its own key (Passki never signs)', () => {
  test('ready_to_mint → agent submits its own mint once → minted', async () => {
    const { PasskiAgent } = await import('./index.js');
    const agent = PasskiAgent.generate();
    const seq: Array<Record<string, unknown>> = [
      { ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa', mintRecipient: agent.address },
      { ok: true, status: 'minted', mintRecipient: agent.address },
    ];
    const f = (async () => new Response(JSON.stringify(seq.length > 1 ? seq.shift() : seq[0]), { status: 200 })) as unknown as typeof fetch;
    const submitted: string[] = [];
    const r = await agent.claimUsdcBridge({ sourceChain: 'base', txHash: '0x' + '1'.repeat(64) }, {
      api: 'http://x', fetch: f, intervalMs: 0,
      submitMint: async (m, a) => { submitted.push(m + a); return 'AgentMintDigest'; },
    });
    expect(submitted).toEqual(['0xm0xa']);
    expect(r).toMatchObject({ status: 'minted', digest: 'AgentMintDigest' });
  });
});

describe('agent claim race', () => {
  test('someone else mints first (agent submit aborts) → keeps polling and reports minted', async () => {
    const { PasskiAgent } = await import('./index.js');
    const agent = PasskiAgent.generate();
    const seq: Array<Record<string, unknown>> = [
      { ok: true, status: 'ready_to_mint', message: '0xm', attestation: '0xa' },
      { ok: true, status: 'minted' },
    ];
    const f = (async () => new Response(JSON.stringify(seq.length > 1 ? seq.shift() : seq[0]), { status: 200 })) as unknown as typeof fetch;
    const r = await agent.claimUsdcBridge({ sourceChain: 'base', txHash: '0x' + '1'.repeat(64) }, {
      api: 'http://x', fetch: f, intervalMs: 0, submitMint: async () => { throw new Error('MoveAbort: nonce already used'); },
    });
    expect(r.status).toBe('minted');
  });
});
