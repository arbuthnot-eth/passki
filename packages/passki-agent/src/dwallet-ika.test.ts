import { describe, expect, test } from 'bun:test';
import { dkgIdsFromEvents } from './dwallet-ika.js';

describe('DKG ids from the DKG transaction events', () => {
  const T = '0xdd24::sessions_manager::DWalletSessionEvent<0xdd24::coordinator_inner::DWalletDKGRequestEvent>';
  test('reads dwallet id, encrypted share id and the user public output (array or base64)', () => {
    const json = (upo: unknown) => ({ epoch: '1', event_data: { dwallet_id: '0xd1', encrypted_user_secret_key_share_id: '0xe1', user_public_output: upo } });
    expect(dkgIdsFromEvents([{ type: 'x::sessions_manager::UserSessionIdentifierRegisteredEvent', json: {} }, { type: T, json: json([1, 2, 3]) }]))
      .toEqual({ dwalletId: '0xd1', encryptedShareId: '0xe1', userPublicOutput: Uint8Array.from([1, 2, 3]) });
    expect(dkgIdsFromEvents([{ type: T, json: json(Buffer.from([4, 5]).toString('base64')) }])!.userPublicOutput).toEqual(Uint8Array.from([4, 5]));
  });
  test('null when the transaction has no DKG event; throws for a public-share DKG', () => {
    expect(dkgIdsFromEvents([{ type: 'x::coordinator_inner::SignRequestEvent', json: {} }])).toBeNull();
    expect(() => dkgIdsFromEvents([{ type: T, json: { dwallet_id: '0xd1' } }])).toThrow(/encrypted user share/);
  });
});
