import { describe, expect, test } from 'bun:test';
import { burnAndCloseIxs, splSweepMode, DEAD_SPL_MINTS } from './solana-spl.js';
import { b58decode } from './solana-spl.js';

const ATA = b58decode('7V8b38Df6VtC4ykmdqZq657o2KoA4zEEpAy5j3pGZYgw');
const MINT = b58decode('Jk4P1ADUyiEY9e6X4VRPt9vN8Za87tjZ7sq2QWRgpps');
const OWNER = b58decode('GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW');

describe('burning dead SPL tokens instead of moving them', () => {
  test('the old Solana iUSD is burned on sweep; USDC and everything else is transferred', () => {
    expect(DEAD_SPL_MINTS.has('Jk4P1ADUyiEY9e6X4VRPt9vN8Za87tjZ7sq2QWRgpps')).toBe(true);
    expect(splSweepMode('Jk4P1ADUyiEY9e6X4VRPt9vN8Za87tjZ7sq2QWRgpps')).toBe('burn');
    expect(splSweepMode('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe('transfer');
  });
  test('BurnChecked (opcode 15, amount, decimals) then CloseAccount (rent back to the owner)', () => {
    const [burn, close] = burnAndCloseIxs(ATA, MINT, OWNER, 90_750_000_001n, 9);
    expect(Array.from(burn.data)).toEqual([15, ...Array.from(new Uint8Array(new BigUint64Array([90_750_000_001n]).buffer)), 9]);
    expect(burn.accounts.map((a) => [a.isSigner, a.isWritable])).toEqual([[false, true], [false, true], [true, false]]);
    expect(burn.accounts[1].pubkey).toEqual(MINT);
    expect(Array.from(close.data)).toEqual([9]);
    expect(close.accounts[1].pubkey).toEqual(OWNER);
  });
});

describe('sweep-sol-ultron route', () => {
  test('burns dead mints instead of transferring them to the recipient', async () => {
    const src = await Bun.file(new URL('./index.ts', import.meta.url)).text();
    const start = src.indexOf("app.post('/api/cache/sweep-sol-ultron'");
    const route = src.slice(start, src.indexOf('app.post(', start + 10));
    expect(route).toContain("splSweepMode(acc.mint) === 'burn'");
    expect(route).toContain('burnAndCloseSplAccount(');
  });
});
