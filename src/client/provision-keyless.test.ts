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
  test('the IKA fee comes from the user\'s own SUI or USDC in the same transaction', () => {
    expect(body).toContain('addIkaFee(dkgTx, { owner: userAddress');
    expect(body).toContain('ikaFee.finish()');
  });
  test('low on SUI: buys the DKG\'s SUI fee with USDC in the same transaction too', () => {
    expect(body).toContain('planSuiBuy(');
    expect(body).toContain('addUsdcToSuiSwap(');
  });
  test('one path for every wallet (no WaaP/Phantom split)', () => {
    expect(body).not.toContain('callbacks.isWaap)');
  });
});

describe('nothing in the dWallet client leans on a server key (helpers included, e.g. the share-accept step)', () => {
  test('no ultron provision/sponsor routes, no vouchers, no sponsored gas anywhere in ika.ts', () => {
    for (const s of ['/api/ika/provision', '/api/ika/fund', '/api/ika/redeem', '/api/sponsor-info', '/api/sponsor-gas', 'setGasOwner', 'voucherId', 'sponsoredProvision']) expect(src).not.toContain(s);
  });
});

describe('provisionDWallet details', () => {
  test('uses all the IKA the wallet holds (merged), not just one coin of 4+', () => {
    expect(body).toContain('addIkaFee('); // merging is tested in ika-fee.test.ts
    expect(body).not.toMatch(/ikaCoins\.find\(/);
  });
  test('waits for the dWallet at the address that receives the cap', () => {
    expect(body).toContain('getCrossChainStatus(capOwner)');
    expect(body).not.toContain('getCrossChainStatus(userAddress)');
  });
});

describe('create sheet: the user pays for their own dWallet', () => {
  const read = (f: string) => Bun.file(new URL(f, import.meta.url)).text();
  test('no voucher, treasury or ?ikaPay payer flow is left', async () => {
    const sheet = await read('./ika-create-sheet.ts');
    expect(sheet).not.toMatch(/voucher|ikaPay|treasury|Passki covers/i);
    expect(sheet).toContain('Create with my wallet');
    const ui = await read('../ui.ts');
    expect(ui).not.toMatch(/ikaPay|ika-voucher|sponsoredProvision|openIkaPaySheet/);
  });
  test('Solana USDC is bridged to the user\'s own Sui address, then the same self-paid create runs', async () => {
    const sheet = await read('./ika-create-sheet.ts');
    expect(sheet).toContain('bridgeSolanaUsdcToSui');
    expect(sheet).toMatch(/recipientSui:\s*recipient\b/);
  });
  test('the sheet cannot be closed while a create or bridge is running (no second paid DKG)', async () => {
    const sheet = await read('./ika-create-sheet.ts');
    expect(sheet).toMatch(/canClose/);
    expect(sheet).toMatch(/if \(!canClose\(\)\) return;/);
  });
  test('an unclaimed Solana burn is offered as "claim", even without a Solana wallet', async () => {
    const sheet = await read('./ika-create-sheet.ts');
    expect(sheet).toContain('pendingSolBurn(recipient)');
  });
  test('ui: the dWallet is created for the wallet\'s raw address (same seed as signing later); empty address refused', async () => {
    const ui = await read('../ui.ts');
    const h = ui.slice(ui.indexOf("'wk-dd-dwallet-setup'"), ui.indexOf("'wk-dd-switch'"));
    expect(h).toMatch(/provisionDWallet\(rawAddress,/);
    expect(h).toMatch(/if \(!rawAddress\)/);
    expect(h).toMatch(/openIkaCreateSheet\(normalizeSuiAddress\(rawAddress\)/);
  });
  test('ui: a dWallet still activating is reported, not silently treated as done', async () => {
    const ui = await read('../ui.ts');
    const h = ui.slice(ui.indexOf("'wk-dd-dwallet-setup'"), ui.indexOf("'wk-dd-switch'"));
    expect(h).toMatch(/still activating/);
  });
});
