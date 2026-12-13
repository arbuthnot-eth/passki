import { describe, expect, test } from 'bun:test';
import { cachedPasskiEthName, passkiEthNameAfterLookup } from './identity-cache.js';

// Bug 2026-12-12: signed in with a passkey wallet (0xb4ff…d85a23) and the pill/card showed
// "brando" / brando.passki.eth, which belongs to the WaaP wallet 0x2b35…ee28.
const WAAP = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const PASSKEY = '0xb4ff0b0000000000000000000000000000000000000000000000000000d85a23';

const storage = (entries: Record<string, string>) => ({
  getItem: (k: string) => (k in entries ? entries[k] : null),
});

describe('passki.eth name never bleeds across wallets', () => {
  const s = storage({
    'ski:last-address': WAAP,
    [`ski:passki-eth:${WAAP}`]: 'brando.passki.eth',
  });

  test('a wallet with no claimed name gets no name, even if the last wallet had one', () => {
    expect(cachedPasskiEthName(PASSKEY, s)).toBe('');
  });

  test('the owning wallet still gets its own cached name (any address casing)', () => {
    expect(cachedPasskiEthName(WAAP, s)).toBe('brando.passki.eth');
    expect(cachedPasskiEthName(WAAP.toUpperCase().replace('0X', '0x'), s)).toBe('brando.passki.eth');
  });

  test('no address → no name', () => {
    expect(cachedPasskiEthName('', s)).toBe('');
    expect(cachedPasskiEthName(null, s)).toBe('');
  });

  test('a successful lookup that finds no passki.eth record clears a stale name', () => {
    expect(passkiEthNameAfterLookup('brando.passki.eth', { records: [] })).toBe('');
  });

  test('a successful lookup that finds a record uses it', () => {
    expect(passkiEthNameAfterLookup('', {
      records: [{ parent: 'passki.eth', fullName: 'alice.passki.eth' }],
    })).toBe('alice.passki.eth');
  });

  test('a failed lookup keeps what we had (flaky network must not wipe a real name)', () => {
    expect(passkiEthNameAfterLookup('alice.passki.eth', null)).toBe('alice.passki.eth');
  });
});
