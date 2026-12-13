import { describe, test, expect } from 'bun:test';
import fx from './fixtures/dwallet-public-outputs.json';
import { collectDWalletAddresses } from '../ika.js';

const bytes = (b64: string) => Array.from(Buffer.from(b64, 'base64'));
// brando's two March-2026 dWallets: their user shares were encrypted to random, unsaved keys, so they can never
// be activated. Their addresses must never be offered as brando's (8faq… / 0xc78c… would swallow funds forever).
const dead = [
  { dwalletId: '0xe649', capObjectId: '0xcapA', stateVariant: 'AwaitingKeyHolderSignature', publicOutput: bytes(fx.ed25519_8faq) },
  { dwalletId: '0x662f', capObjectId: '0xcapB', stateVariant: 'AwaitingKeyHolderSignature', publicOutput: bytes(fx.secp256k1_c78c) },
];

describe('cross-chain status only offers addresses a dWallet can sign for', () => {
  test('dWallets that are not Active give no addresses and are listed as inactive', async () => {
    const r = await collectDWalletAddresses(dead);
    expect(r.solAddress).toBe('');
    expect(r.ethAddress).toBe('');
    expect(r.btcAddress).toBe('');
    expect(r.addresses).toEqual([]);
    expect(r.inactiveDWallets).toEqual([
      { dwalletId: '0xe649', state: 'AwaitingKeyHolderSignature' },
      { dwalletId: '0x662f', state: 'AwaitingKeyHolderSignature' },
    ]);
    expect(r.dwalletCaps).toEqual(['0xcapA', '0xcapB']);
  });
  test('Active dWallets still give their addresses (same derivation)', async () => {
    const r = await collectDWalletAddresses(dead.map((d) => ({ ...d, stateVariant: 'Active' })));
    expect(r.solAddress).toBe('8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7');
    expect(r.ethAddress.toLowerCase()).toBe('0xc78c5f862c96da46077b2af3b810640067adc327');
    expect(r.solDWalletId).toBe('0xe649');
    expect(r.ethDWalletId).toBe('0x662f');
    expect(r.inactiveDWallets).toEqual([]);
  });
});
