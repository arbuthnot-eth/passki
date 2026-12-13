import { describe, expect, test } from 'bun:test';

const src = await Bun.file(new URL('./ika.ts', import.meta.url)).text();
const start = src.indexOf('export async function provisionDWallet(');
const body = src.slice(start, src.indexOf('\n}\n', start));

describe('provisionDWallet is keyless: the user pays, no server key funds or sponsors it', () => {
  test('never asks the server for IKA, eligibility or gas sponsorship', () => {
    expect(body).not.toContain('/api/ika/fund');
    expect(body).not.toContain('/api/ika/provision');
    expect(body).not.toContain('/api/sponsor-gas');
    expect(body).not.toContain('setGasOwner');
  });
  test('buys the IKA fee with the user\'s USDC in the same transaction when needed', () => {
    expect(body).toContain('planIkaBuy(');
    expect(body).toContain('addUsdcToIkaSwap(');
  });
  test('low on SUI: buys the DKG\'s SUI fee with USDC in the same transaction too', () => {
    expect(body).toContain('planSuiBuy(');
    expect(body).toContain('addUsdcToSuiSwap(');
  });
  test('one path for every wallet (no WaaP/Phantom split)', () => {
    expect(body).not.toContain('callbacks.isWaap)');
  });
});
