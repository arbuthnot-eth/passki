import { describe, expect, test } from 'bun:test';
import { limitReverseNames } from './name-index-privacy.js';

describe('public reverse lookup never enumerates every name for an address', () => {
  test('returns at most the first name', () => {
    const out = limitReverseNames({ address: '0x2b35', names: ['waap', 'brando', 'arbuthnot', 'iusd'] });
    expect(out).toEqual({ address: '0x2b35', names: ['waap'] });
  });
  test('empty and malformed stay empty', () => {
    expect(limitReverseNames({ address: '0x1', names: [] }).names).toEqual([]);
    expect(limitReverseNames({ address: '0x1' } as never).names).toEqual([]);
    expect(limitReverseNames(null).names).toEqual([]);
  });
});
