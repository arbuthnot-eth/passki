import { describe, expect, test } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sweepSolUsdcToSui, type SolSweepReader } from './sol-sweep.js';
import type { DWalletSignBackend } from './dwallet-sign.js';
import { b58encode } from '../server/solana-spl.js';

const dwSecret = new Uint8Array(32).fill(5); // test stand-in for the dWallet's key
const dwPub = ed25519.getPublicKey(dwSecret);
const SOL = b58encode(dwPub);
const SUI = '0x' + '2b'.repeat(32);

function setup(o: { lamports?: bigint; usdc?: bigint; badSig?: boolean } = {}) {
  const order: string[] = [];
  const sent: Uint8Array[] = [];
  const reader: SolSweepReader = {
    async lamports() { return o.lamports ?? 11_000_000n; },
    async usdcBalance() { return o.usdc ?? 136_470_000n; },
    async eventRentLamports() { return 3_000_000n; },
    async blockhash() { order.push('blockhash'); return b58encode(new Uint8Array(32).fill(3)); },
    async send(raw) { sent.push(raw); return 'SolSig111'; },
    async confirmed() { return true; },
  };
  const backend: DWalletSignBackend = {
    async requestPresigns(n) { order.push('presign'); return Array.from({ length: n }, (_, i) => ({ presignId: 'p' + i, capId: 'c' + i })); },
    async waitPresigns(r) { order.push('presignReady'); return r.map((x) => ({ ...x, presign: {} })); },
    async requestSigns(items) { order.push('sign'); return items.map((it) => Buffer.from(it.message).toString('hex')); },
    async waitSignatures(ids) { return ids.map((h) => o.badSig ? new Uint8Array(64) : ed25519.sign(Uint8Array.from(Buffer.from(h, 'hex')), dwSecret)); },
  };
  return { reader, backend, order, sent };
}

describe('sweepSolUsdcToSui (USDC on the Solana dWallet → USDC on Sui via CCTP)', () => {
  test('presign first, then a fresh blockhash, then sign; both signatures valid and in signer order; claims on Sui', async () => {
    const s = setup();
    const claimed: string[] = [];
    const r = await sweepSolUsdcToSui({ solAddress: SOL, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async (sig) => { claimed.push(sig); } });
    expect(s.order).toEqual(['presign', 'presignReady', 'blockhash', 'sign']);
    const raw = s.sent[0];
    expect(raw[0]).toBe(2);
    const message = raw.slice(1 + 128);
    expect(ed25519.verify(raw.slice(1, 65), message, dwPub)).toBe(true); // dWallet = fee payer, first signer
    const eventPub = message.slice(4 + 32, 4 + 64);
    expect(ed25519.verify(raw.slice(65, 129), message, eventPub)).toBe(true);
    expect(r.burnMicro).toBe(136_470_000n);
    expect(claimed).toEqual(['SolSig111']);
  });
  test('not enough SOL for fees + the event account: refused before any signing', async () => {
    const s = setup({ lamports: 1_000_000n });
    await expect(sweepSolUsdcToSui({ solAddress: SOL, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/SOL/);
    expect(s.order).toEqual([]);
  });
  test('a dWallet signature that does not verify is never broadcast', async () => {
    const s = setup({ badSig: true });
    await expect(sweepSolUsdcToSui({ solAddress: SOL, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/signature/i);
    expect(s.sent.length).toBe(0);
  });
  test('under 1 USDC: refused', async () => {
    const s = setup({ usdc: 500_000n });
    await expect(sweepSolUsdcToSui({ solAddress: SOL, suiAddress: SUI, reader: s.reader, backend: s.backend, claim: async () => {} })).rejects.toThrow(/at least 1 USDC/);
  });
});
