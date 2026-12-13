import { beforeEach, describe, expect, test } from 'bun:test';
import { decodeFunctionData, encodeFunctionResult } from 'viem';
import { ENS_REGISTER_ABI, ENS_ETH_CONTROLLER, NAME_WRAPPER, NW_ABI } from './ens-register.js';
import { registerEnsName, type Eip1193 } from './ens-register-flow.js';

const OWNER = '0xc78c5F862c96da46077B2AF3B810640067aDc327';
const RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5';
const mem = new Map<string, string>();
(globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };

function fakeChain(o: { available?: () => boolean; receipt?: (hash: string) => unknown; wrappedOwner?: string; chainId?: () => string } = {}) {
  let now = Math.floor(Date.now() / 1000); // block timestamp tracks the wall clock, advances 15 s per 'latest' query
  const sent: Array<{ fn: string; args: any; value: string }> = [];
  const eth: Eip1193 = {
    async request({ method, params }) {
      const p = (params ?? []) as any[];
      if (method === 'eth_requestAccounts') return ['0x1111111111111111111111111111111111111111'];
      if (method === 'wallet_switchEthereumChain') return null;
      if (method === 'eth_chainId') return o.chainId ? o.chainId() : '0x1';
      if (method === 'eth_call') {
        if (p[0].to === NAME_WRAPPER) return encodeFunctionResult({ abi: NW_ABI, functionName: 'ownerOf', result: o.wrappedOwner ?? '0x0000000000000000000000000000000000000000' });
        expect(p[0].to).toBe(ENS_ETH_CONTROLLER);
        const d = decodeFunctionData({ abi: ENS_REGISTER_ABI, data: p[0].data });
        const result = d.functionName === 'available' ? (o.available ? o.available() : true)
          : d.functionName === 'rentPrice' ? { base: 1_000_000n, premium: 0n }
          : `0x${'cd'.repeat(32)}`;
        return encodeFunctionResult({ abi: ENS_REGISTER_ABI, functionName: d.functionName, result } as never);
      }
      if (method === 'eth_sendTransaction') {
        const d = decodeFunctionData({ abi: ENS_REGISTER_ABI, data: p[0].data });
        sent.push({ fn: d.functionName, args: d.args, value: p[0].value });
        return `0x${String(sent.length).padStart(64, '0')}`;
      }
      if (method === 'eth_getTransactionReceipt') return o.receipt ? o.receipt(p[0]) : { status: '0x1', blockNumber: '0x10' };
      if (method === 'eth_getBlockByNumber') { if (p[0] === 'latest') now += 15; return { timestamp: `0x${now.toString(16)}` }; }
      throw new Error('unexpected ' + method);
    },
  };
  return { eth, sent };
}

beforeEach(() => mem.clear());

describe('registerEnsName flow', () => {
  test('commit, wait ≥60 s on-chain, then register with owner + resolver and a buffered value', async () => {
    const { eth, sent } = fakeChain();
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(sent.map((s) => s.fn)).toEqual(['commit', 'register']);
    expect(sent[0].args[0]).toBe(`0x${'cd'.repeat(32)}`);
    expect(sent[1].args[0].owner).toBe(OWNER);
    expect(sent[1].args[0].resolver.toLowerCase()).toBe(RESOLVER);
    expect(sent[1].value).toBe(`0x${(1_050_000n).toString(16)}`);
    expect(mem.size).toBe(0);
  }, 20_000);
  test('declining step 2 keeps the commit; the next run skips straight to register', async () => {
    const a = fakeChain();
    let n = 0;
    const r1 = await registerEnsName(a.eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => ++n === 1, sleep: async () => {} });
    expect(r1.ok).toBe(false);
    expect(a.sent.map((s) => s.fn)).toEqual(['commit']);
    const b = fakeChain();
    const r2 = await registerEnsName(b.eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r2.ok).toBe(true);
    expect(b.sent.map((s) => s.fn)).toEqual(['register']);
  }, 20_000);
  test('refuses when the name is taken, before any transaction', async () => {
    const { eth, sent } = fakeChain({ available: () => false });
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r).toEqual({ ok: false, error: 'whelm.eth is not available (someone holds it)' });
    expect(sent).toEqual([]);
  });
  test('re-checks availability right before paying', async () => {
    let calls = 0;
    const { eth, sent } = fakeChain({ available: () => ++calls === 1 });
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r).toEqual({ ok: false, error: 'whelm.eth was taken before step 2' });
    expect(sent.map((s) => s.fn)).toEqual(['commit']);
  }, 20_000);

  const nowSec = () => Math.floor(Date.now() / 1000);
  const seed = (s: object) => mem.set('ski:ens-reg:whelm', JSON.stringify({ secret: `0x${'42'.repeat(32)}`, owner: OWNER, resolver: RESOLVER, ...s }));

  test('reload mid-wait (commitTx saved, no committedAt): waits on that commit, never commits again', async () => {
    seed({ commitTx: `0x${'99'.repeat(32)}` });
    const { eth, sent } = fakeChain();
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(sent.map((s) => s.fn)).toEqual(['register']);
  });
  test('commit older than ENS max age at pay time: no register, saved entry cleared, says restart', async () => {
    seed({ commitTx: `0x${'99'.repeat(32)}`, committedAt: nowSec() - 86_300 });
    const { eth, sent } = fakeChain();
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(sent.map((s) => s.fn)).not.toContain('register');
    expect(r.ok).toBe(false);
    expect(mem.has('ski:ens-reg:whelm')).toBe(false);
  });
  test('register receipt never found (wallet sped it up) but the owner now holds the name → success', async () => {
    let regHash = '';
    const c = fakeChain({ receipt: (h) => (h === regHash ? null : { status: '0x1', blockNumber: '0x10' }), wrappedOwner: OWNER });
    const orig = c.eth.request;
    c.eth.request = async (a) => { const out = await orig(a); if (a.method === 'eth_sendTransaction' && c.sent.at(-1)?.fn === 'register') regHash = out as string; return out; };
    const r = await registerEnsName(c.eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(mem.has('ski:ens-reg:whelm')).toBe(false);
  });
  test('wallet switched off mainnet before paying: no register', async () => {
    let n = 0;
    const { eth, sent } = fakeChain({ chainId: () => (++n === 1 ? '0x1' : '0x2105') });
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(false);
    expect(sent.map((s) => s.fn)).not.toContain('register');
  });
  test('a corrupted saved entry is ignored, not a permanent error', async () => {
    mem.set('ski:ens-reg:whelm', JSON.stringify({ secret: 5 }));
    const { eth, sent } = fakeChain();
    const r = await registerEnsName(eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(sent.map((s) => s.fn)).toEqual(['commit', 'register']);
  });
});

describe('registerEnsName — dropped saved commit', () => {
  test('saved commit that never landed: starts over with a NEW secret and commits that one', async () => {
    mem.clear();
    const oldSecret = `0x${'42'.repeat(32)}`;
    mem.set('ski:ens-reg:whelm', JSON.stringify({ secret: oldSecret, owner: OWNER, resolver: RESOLVER, commitTx: `0x${'99'.repeat(32)}` }));
    const secretsCommitted: string[] = [];
    const c = fakeChain({ receipt: (h) => (h === `0x${'99'.repeat(32)}` ? null : { status: '0x1', blockNumber: '0x10' }) });
    const orig = c.eth.request;
    c.eth.request = async (a) => {
      if (a.method === 'eth_call') {
        const d = decodeFunctionData({ abi: ENS_REGISTER_ABI, data: (a.params as any[])[0].data });
        if (d.functionName === 'makeCommitment') secretsCommitted.push((d.args![0] as any).secret);
      }
      return orig(a);
    };
    const r = await registerEnsName(c.eth, { label: 'whelm', owner: OWNER, resolver: RESOLVER, confirm: () => true, sleep: async () => {} });
    expect(r.ok).toBe(true);
    expect(c.sent.map((s) => s.fn)).toEqual(['commit', 'register']);
    expect(secretsCommitted.length).toBe(1);
    expect(secretsCommitted[0]).not.toBe(oldSecret);
    expect(c.sent[1].args[0].secret).toBe(secretsCommitted[0]);
  });
});
