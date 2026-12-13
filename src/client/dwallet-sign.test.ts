import { describe, expect, test } from 'bun:test';
import { pickUserShareId, signMessagesWithDWallet, type DWalletSignBackend } from './dwallet-sign.js';

const KEYS_ADDR = '0x' + '16'.repeat(32);
const share = (id: string, addr: string, state: string, src: string | null = null) => ({ id, encryption_key_address: addr, state: { '@variant': state }, source_encrypted_user_secret_key_share_id: src });

describe('pickUserShareId', () => {
  test("picks the share encrypted to this user's keys that the key holder has signed", () => {
    expect(pickUserShareId([share('0xa', '0x' + '99'.repeat(32), 'KeyHolderSigned'), share('0xb', KEYS_ADDR, 'KeyHolderSigned')], KEYS_ADDR)).toBe('0xb');
  });
  test('ignores unsigned or other-key shares; null when none fits', () => {
    expect(pickUserShareId([share('0xa', KEYS_ADDR, 'AwaitingNetworkVerification')], KEYS_ADDR)).toBeNull();
    expect(pickUserShareId([share('0xa', '0x' + '99'.repeat(32), 'KeyHolderSigned')], KEYS_ADDR)).toBeNull();
  });
  test('prefers the original share over re-encrypted copies to the same key', () => {
    expect(pickUserShareId([share('0xc', KEYS_ADDR, 'KeyHolderSigned', '0xb'), share('0xb', KEYS_ADDR, 'KeyHolderSigned')], KEYS_ADDR)).toBe('0xb');
  });
});

function fakeBackend(o: { presignShort?: boolean; signFail?: boolean } = {}) {
  const calls: string[] = [];
  const b: DWalletSignBackend = {
    async requestPresigns(n) { calls.push('presign:' + n); const k = o.presignShort ? n - 1 : n; return Array.from({ length: k }, (_, i) => ({ presignId: 'p' + i, capId: 'c' + i })); },
    async waitPresigns(ids) { calls.push('waitPresign:' + ids.length); return ids.map((p) => ({ presignId: p.presignId, capId: p.capId, presign: { id: p.presignId } })); },
    async requestSigns(items) { calls.push('sign:' + items.length); if (o.signFail) throw new Error('Insufficient IKA'); return items.map((it, i) => 's' + i + ':' + Buffer.from(it.message).toString('hex')); },
    async waitSignatures(ids) { calls.push('waitSign:' + ids.length); return ids.map((id) => new Uint8Array(Buffer.from(id.split(':')[1], 'hex'))); },
  };
  return { b, calls };
}

describe('signMessagesWithDWallet', () => {
  test('one presign request and one sign request for all messages; signatures come back in message order', async () => {
    const { b, calls } = fakeBackend();
    const msgs = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
    const sigs = await signMessagesWithDWallet(b, msgs);
    expect(sigs.map((s) => s[0])).toEqual([1, 2, 3]);
    expect(calls).toEqual(['presign:3', 'waitPresign:3', 'sign:3', 'waitSign:3']);
  });
  test('refuses empty input and a short presign batch; surfaces sign failures', async () => {
    await expect(signMessagesWithDWallet(fakeBackend().b, [])).rejects.toThrow(/nothing to sign/i);
    await expect(signMessagesWithDWallet(fakeBackend().b, [new Uint8Array(0)])).rejects.toThrow(/empty/i);
    await expect(signMessagesWithDWallet(fakeBackend({ presignShort: true }).b, [new Uint8Array([1]), new Uint8Array([2])])).rejects.toThrow(/presign/i);
    await expect(signMessagesWithDWallet(fakeBackend({ signFail: true }).b, [new Uint8Array([1])])).rejects.toThrow('Insufficient IKA');
  });
});

import { signIdsByMessage, presignPairsFromCaps } from './dwallet-sign.js';
describe('reading IKA results from the Sui transaction', () => {
  test('maps each SignRequestEvent back to its message (several signs in one tx)', () => {
    const ev = (signId: string, msg: Uint8Array) => ({ type: '0xdd::sessions_manager::DWalletSessionEvent<0xdd::coordinator_inner::SignRequestEvent>', json: { event_data: { sign_id: signId, message: Buffer.from(msg).toString('base64') } } });
    const m = signIdsByMessage([ev('0x2', new Uint8Array([2])), { type: '0xdd::coordinator_inner::Other', json: {} }, ev('0x1', new Uint8Array([1]))]);
    expect(m.get('01')).toBe('0x1');
    expect(m.get('02')).toBe('0x2');
  });
  test('pairs each new UnverifiedPresignCap with its presign', () => {
    const p = presignPairsFromCaps([
      { id: '0xcap1', type: '0xdd::coordinator_inner::UnverifiedPresignCap', json: { presign_id: '0xp1' } },
      { id: '0xx', type: '0x2::coin::Coin<0x2::sui::SUI>', json: {} },
      { id: '0xcap2', type: '0xdd::coordinator_inner::UnverifiedPresignCap', json: { presign_id: '0xp2' } },
    ]);
    expect(p).toEqual([{ presignId: '0xp1', capId: '0xcap1' }, { presignId: '0xp2', capId: '0xcap2' }]);
  });
});

import { presignMode } from './dwallet-sign.js';
describe('presignMode (matches the IKA SDK guard for ECDSA secp256k1)', () => {
  test('v1 zero-trust and imported-key dWallets use a per-dWallet presign; newer ones use a global presign', () => {
    expect(presignMode({ is_imported_key_dwallet: false, state: { Active: { public_output: [1, 33] } } })).toBe('dwallet');
    expect(presignMode({ is_imported_key_dwallet: true, state: { Active: { public_output: [0] } } })).toBe('dwallet');
    expect(presignMode({ is_imported_key_dwallet: false, state: { Active: { public_output: [0, 33] } } })).toBe('global');
    expect(presignMode({ is_imported_key_dwallet: false, state: { Active: { public_output: [2] } } })).toBe('global');
  });
  test('a dWallet that is not Active cannot sign', () => {
    expect(() => presignMode({ is_imported_key_dwallet: false, state: { AwaitingKeyHolderSignature: {} } })).toThrow(/not active/i);
  });
});

describe('presignMode for ed25519 (EdDSA)', () => {
  test('EdDSA always uses a global presign, even for a v1 dWallet', () => {
    expect(presignMode({ is_imported_key_dwallet: false, state: { Active: { public_output: [1] } } }, 'ed25519')).toBe('global');
    expect(presignMode({ is_imported_key_dwallet: true, state: { Active: { public_output: [1] } } }, 'ed25519')).toBe('global');
  });
});
