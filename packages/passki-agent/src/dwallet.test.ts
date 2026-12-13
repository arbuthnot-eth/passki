import { describe, expect, test } from 'bun:test';
import { PasskiAgent, type SponsoredDkgPayload } from './index.js';
import { seedFromLocalSecret } from '../../../src/client/ika-user-seed.js';

const b64 = (n: number, f: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(f)));
const DKG: SponsoredDkgPayload = {
  userDKGMessage: b64(64, 1), encryptedUserShareAndProof: b64(64, 2), userPublicOutput: b64(64, 3),
  signerPublicKey: b64(32, 4), encryptionKeyAddress: '0x' + 'd'.repeat(64), sessionIdentifier: b64(32, 5),
};
const coin = (n: number, balance: string) => ({ coinObjectId: '0x' + n.toString(16).padStart(64, '0'), balance });
const calls = (tx: any) => tx.getData().commands.filter((c: any) => c.MoveCall).map((c: any) => `${c.MoveCall.module}::${c.MoveCall.function}`);

describe('passki-agent dWallets: the agent pays for its own (no voucher, no sponsor, no Passki key)', () => {
  test('the dWallet tx is sent and paid by the agent, and the cap goes to the agent', () => {
    const agent = PasskiAgent.generate();
    const tx: any = agent.buildDWalletTransaction(DKG, { ikaCoins: [coin(1, '9000000000')], usdcCoins: [], suiMist: 500_000_000n }, { curve: 'ed25519', ikaAsks: [], suiAsks: [] });
    expect(tx.getData().sender).toBe(agent.address);
    expect(calls(tx)).toContain('coordinator::request_dwallet_dkg');
  });
  test('an agent with only USDC buys its IKA fee inside the same tx', () => {
    const agent = PasskiAgent.generate();
    const tx: any = agent.buildDWalletTransaction(DKG, { ikaCoins: [], usdcCoins: [coin(2, '2000000')], suiMist: 500_000_000n }, { ikaAsks: [['0.000486', '15160']], suiAsks: [] });
    expect(calls(tx)).toContain('pool::swap_exact_quote_for_base');
  });
  test('refuses to carry a raw secret share', () => {
    const agent = PasskiAgent.generate();
    expect(() => agent.buildDWalletTransaction({ ...DKG, userSecretKeyShare: 'x' } as never, { ikaCoins: [coin(1, '9000000000')], usdcCoins: [], suiMist: 500_000_000n }, { ikaAsks: [], suiAsks: [] })).toThrow(/secret share/);
  });
  test('the voucher API is gone', () => {
    const agent = PasskiAgent.generate() as unknown as Record<string, unknown>;
    expect(agent.redeemSponsoredDWallet).toBeUndefined();
  });
  test('ikaEncryptionSeed is the local-secret HKDF seed (stable across reloads)', () => {
    const agent = PasskiAgent.generate();
    const again = PasskiAgent.from(JSON.stringify(agent.toKeyFile()));
    expect(Array.from(agent.ikaEncryptionSeed())).toEqual(Array.from(again.ikaEncryptionSeed()));
    expect(agent.ikaEncryptionSeed().length).toBe(32);
    expect(Array.from(agent.ikaEncryptionSeed())).not.toEqual(Array.from(seedFromLocalSecret(PasskiAgent.generate().address, new Uint8Array(32))));
  });
});
