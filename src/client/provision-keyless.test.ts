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

describe('provisionDWallet details', () => {
  test('uses all the IKA the wallet holds (merged), not just one coin of 4+', () => {
    expect(body).toContain('pickIkaCoins(');
    expect(body).not.toMatch(/ikaCoins\.find\(/);
  });
  test('waits for the dWallet at the address that receives the cap', () => {
    expect(body).toContain('getCrossChainStatus(capOwner)');
    expect(body).not.toContain('getCrossChainStatus(userAddress)');
  });
});

describe('pay sheet wording', () => {
  test('the wallet-paid option no longer promises a free dWallet', async () => {
    const modal = await Bun.file(new URL('./ika-pay-modal.ts', import.meta.url)).text();
    expect(modal).not.toContain('Create free');
    expect(modal).toContain('Create with my wallet');
  });
});
