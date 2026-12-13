import { describe, expect, test } from 'bun:test';
import { nextSweepAction } from './sweep-action.js';

const DW = '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7';
describe('nextSweepAction (the one sweep button on the main screen)', () => {
  test("USDC on the user's own Solana dWallet: one tap sends it to their Sui address (Circle CCTP V2)", () => {
    expect(nextSweepAction({ solDWallet: DW, dwalletUsdcMicro: 136_467_773n }))
      .toEqual({ kind: 'sol-to-sui', label: 'Sweep $136.46 to Sui' });
  });
  test('the action never mentions ultron', () => {
    const a = nextSweepAction({ solDWallet: DW, dwalletUsdcMicro: 136_467_773n });
    expect(JSON.stringify(a)).not.toMatch(/ultron/i);
  });
  test('nothing worth sweeping (under $1) or no Solana dWallet: no button', () => {
    expect(nextSweepAction({ solDWallet: DW, dwalletUsdcMicro: 999_999n })).toBeNull();
    expect(nextSweepAction({ solDWallet: '', dwalletUsdcMicro: 136_467_773n })).toBeNull();
  });
});
