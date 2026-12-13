import { describe, expect, test } from 'bun:test';
import { buildSelfPaidDkgTransaction, IKA_COORDINATOR } from './ika-dkg-tx.js';

const OWNER = '0x' + '2b'.repeat(32);
const b64 = (n: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(7)));
const DKG = { userDKGMessage: b64(8), encryptedUserShareAndProof: b64(8), userPublicOutput: b64(8), signerPublicKey: b64(32), encryptionKeyAddress: OWNER, sessionIdentifier: b64(32), encryptionKey: b64(8), encryptionKeySignature: b64(8) };
const IKA_ASKS: Array<[string, string]> = [['0.000486', '15160']];
const SUI_ASKS: Array<[string, string]> = [['0.58142', '400']];
const calls = (tx: any) => tx.getData().commands.filter((c: any) => c.MoveCall).map((c: any) => `${c.MoveCall.module}::${c.MoveCall.function}`);
const id = (n: number) => '0x' + n.toString(16).padStart(64, '0');

describe('buildSelfPaidDkgTransaction (an agent or user pays for its own dWallet, no sponsor)', () => {
  test('owner is sender and gas owner, cap goes to the owner, no sponsor anywhere', () => {
    const tx: any = buildSelfPaidDkgTransaction({ owner: OWNER, curve: 'ed25519', dkg: DKG,
      held: { ikaCoins: [{ coinObjectId: id(1), balance: '9000000000' }], usdcCoins: [], suiMist: 500_000_000n }, ikaAsks: [], suiAsks: [] });
    const d = tx.getData();
    expect(d.sender).toBe(OWNER);
    expect(d.gasData.owner ?? OWNER).toBe(OWNER);
    expect(calls(tx)).toEqual(['coordinator::register_encryption_key', 'coordinator::register_session_identifier', 'option::none', 'coordinator::request_dwallet_dkg']);
    expect(JSON.stringify(d.inputs)).toContain(IKA_COORDINATOR.objectId.slice(2));
  });
  test('no IKA: buys it with USDC in the same tx (DeepBook), returns leftovers to the owner', () => {
    const tx: any = buildSelfPaidDkgTransaction({ owner: OWNER, curve: 'secp256k1', dkg: { ...DKG, encryptionKey: undefined, encryptionKeySignature: undefined },
      held: { ikaCoins: [], usdcCoins: [{ coinObjectId: id(2), balance: '2000000' }], suiMist: 500_000_000n }, ikaAsks: IKA_ASKS, suiAsks: [] });
    expect(calls(tx).filter((c: string) => c === 'pool::swap_exact_quote_for_base').length).toBe(1);
    expect(calls(tx)).toContain('coordinator::request_dwallet_dkg');
    expect(calls(tx)).not.toContain('coordinator::register_encryption_key');
  });
  test('low on SUI: the 0.1 SUI DKG fee is bought with USDC too (two swaps)', () => {
    const tx: any = buildSelfPaidDkgTransaction({ owner: OWNER, curve: 'ed25519', dkg: DKG,
      held: { ikaCoins: [], usdcCoins: [{ coinObjectId: id(2), balance: '2000000' }], suiMist: 70_000_000n }, ikaAsks: IKA_ASKS, suiAsks: SUI_ASKS });
    expect(calls(tx).filter((c: string) => c === 'pool::swap_exact_quote_for_base').length).toBe(2);
  });
  test('refuses to carry a raw secret share', () => {
    expect(() => buildSelfPaidDkgTransaction({ owner: OWNER, curve: 'ed25519', dkg: { ...DKG, userSecretKeyShare: 'x' } as never,
      held: { ikaCoins: [{ coinObjectId: id(1), balance: '9000000000' }], usdcCoins: [], suiMist: 500_000_000n }, ikaAsks: [], suiAsks: [] })).toThrow(/secret share/);
  });
});
