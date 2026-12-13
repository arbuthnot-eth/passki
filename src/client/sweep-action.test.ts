import { describe, expect, test } from 'bun:test';
import { nextSweepAction } from './sweep-action.js';

const DW = '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7';
describe('nextSweepAction (the one sweep button on the main screen)', () => {
  test('admin, ultron still holds USDC: step 1 moves it to the admin\'s own Solana dWallet', () => {
    expect(nextSweepAction({ isAdmin: true, solDWallet: DW, ultronUsdcMicro: 136_467_773n, dwalletUsdcMicro: 0n }))
      .toEqual({ kind: 'drain-ultron', recipient: DW, label: 'Move $136.46 from ultron' });
  });
  test('USDC on the user\'s Solana dWallet: step 2 sends it to Sui', () => {
    expect(nextSweepAction({ isAdmin: true, solDWallet: DW, ultronUsdcMicro: 0n, dwalletUsdcMicro: 136_467_773n }))
      .toEqual({ kind: 'sol-to-sui', label: 'Sweep $136.46 to Sui' });
  });
  test('non-admin never sees the ultron step', () => {
    expect(nextSweepAction({ isAdmin: false, solDWallet: DW, ultronUsdcMicro: 136_467_773n, dwalletUsdcMicro: 0n })).toBeNull();
  });
  test('nothing worth sweeping (under $1) or no Solana dWallet: no button', () => {
    expect(nextSweepAction({ isAdmin: true, solDWallet: DW, ultronUsdcMicro: 999_999n, dwalletUsdcMicro: 999_999n })).toBeNull();
    expect(nextSweepAction({ isAdmin: true, solDWallet: '', ultronUsdcMicro: 136_467_773n, dwalletUsdcMicro: 0n })).toBeNull();
  });
});
