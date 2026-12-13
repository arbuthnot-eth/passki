import { describe, expect, test } from 'bun:test';
import { pqBadgeFor } from './pq-badge.js';

const PASSKEY = 'Passki PQ';
const isPq = (a: string) => a === '0xpq';

describe('PQ / Classic badge on the wallet pill', () => {
  test('passkey wallet with an ML-DSA-65 key shows PQ', () => {
    expect(pqBadgeFor(PASSKEY, '0xpq', PASSKEY, isPq)).toBe('pq');
  });
  test('passkey wallet that fell back to P-256 shows Classic (no silent downgrade)', () => {
    expect(pqBadgeFor(PASSKEY, '0xp256', PASSKEY, isPq)).toBe('classic');
  });
  test('other wallets get no badge', () => {
    expect(pqBadgeFor('Slush', '0xpq', PASSKEY, isPq)).toBeNull();
  });
  test('no address → no badge', () => {
    expect(pqBadgeFor(PASSKEY, '', PASSKEY, isPq)).toBeNull();
  });
});
