import { describe, expect, test } from 'bun:test';
import { keccak256, parseTransaction, hexToBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sweepEthToUsdc, type EvmSweepReader } from './eth-sweep.js';
import type { DWalletSignBackend } from './dwallet-sign.js';

const acct = privateKeyToAccount(('0x' + '22'.repeat(32)) as `0x${string}`); // test stand-in for the dWallet key
const SUI = '0x' + '2b'.repeat(32);

function setup(o: { failKind?: string; balance?: bigint; usdc?: bigint } = {}) {
  const sent: string[] = [];
  const reader: EvmSweepReader = {
    async balance() { return o.balance ?? 2_000_000_000_000_000n; },
    async usdcBalance() { return o.usdc ?? 0n; },
    async nonce() { return 7; },
    async fees() { return { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n }; },
    async l1Fee() { return 1_000_000_000n; },
    async quote(amountIn) { return (amountIn * 3_000n) / 1_000_000_000_000n; }, // ~$3000/ETH in micro-USDC
    async now() { return 1_800_000_000n; },
    async broadcast(raw) { sent.push(raw); return keccak256(raw); },
    async receipt(hash) { const i = sent.findIndex((r) => keccak256(r) === hash); const kinds = (o.usdc && (o.balance ?? 0n) < 10n ** 15n) ? ['approve', 'burn'] : ['swap', 'approve', 'burn']; return { success: !(o.failKind && kinds[i] === o.failKind) }; },
  };
  const backend: DWalletSignBackend = {
    async requestPresigns(n) { return Array.from({ length: n }, (_, i) => ({ presignId: 'p' + i, capId: 'c' + i })); },
    async waitPresigns(r) { return r.map((x) => ({ ...x, presign: {} })); },
    async requestSigns(items) { return items.map((it) => it.message.length.toString() + ':' + Buffer.from(it.message).toString('hex')); },
    async waitSignatures(ids) {
      return Promise.all(ids.map(async (id) => { const sig = await acct.sign({ hash: keccak256(('0x' + id.split(':')[1]) as `0x${string}`) }); return hexToBytes(sig.slice(0, 130) as `0x${string}`); }));
    },
  };
  return { sent, reader, backend };
}

describe('sweepEthToUsdc (Base)', () => {
  test('signs all three with the dWallet, broadcasts swap → approve → burn in nonce order, then claims on Sui', async () => {
    const s = setup();
    const claimed: string[] = [];
    const r = await sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async (h) => { claimed.push(h); } });
    expect(s.sent.map((raw) => parseTransaction(raw as `0x${string}`).nonce)).toEqual([7, 8, 9]);
    expect(r.burnTxHash).toBe(keccak256(s.sent[2] as `0x${string}`));
    expect(claimed).toEqual([r.burnTxHash]);
    expect(r.burnMicro).toBeGreaterThan(5_000_000n);
  });
  test('a reverted swap stops before approve/burn are sent', async () => {
    const s = setup({ failKind: 'swap' });
    await expect(sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/swap reverted/i);
    expect(s.sent.length).toBe(1);
  });
  test('nothing is signed when the balance is too small', async () => {
    const s = setup({ balance: 1_000n });
    let signed = false;
    s.backend.requestPresigns = async () => { signed = true; return []; };
    await expect(sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/gas/);
    expect(signed).toBe(false);
  });
});

describe('sweep confirmation', () => {
  test('shows the exact amounts first; declining signs and sends nothing', async () => {
    const s = setup();
    let signed = false; const orig = s.backend.requestPresigns; s.backend.requestPresigns = async (n) => { signed = true; return orig(n); };
    let shown: any = null;
    await expect(sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {}, confirm: async (q) => { shown = q; return false; } })).rejects.toThrow(/cancel/i);
    expect(signed).toBe(false);
    expect(s.sent.length).toBe(0);
    expect(shown.minUsdcMicro).toBeGreaterThan(0n);
    expect(shown.swapWei + shown.reserveWei).toBe(2_000_000_000_000_000n);
  });
});

describe('interrupted sweeps', () => {
  test('USDC left on the dWallet from an earlier swap is sent on the next run (2 txs, no swap)', async () => {
    const s = setup({ balance: 20_000_000_000_000n, usdc: 29_800_000n });
    const r = await sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} });
    expect(s.sent.length).toBe(2);
    expect(r.burnMicro).toBe(29_800_000n);
    expect(r.burnTxHash).toBe(keccak256(s.sent[1] as `0x${string}`));
  });
  test('a failure after the swap says the USDC is safe and a re-run finishes it', async () => {
    const s = setup({ failKind: 'approve' });
    await expect(sweepEthToUsdc({ chain: 'base', ethAddress: acct.address, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/run the sweep again/i);
  });
});
