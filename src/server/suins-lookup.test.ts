import { describe, expect, test } from 'bun:test';
import { isSuinsHolder } from './suins-lookup.js';

const OWNER = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const TARGET = '0x3ca0da71d19d9a1837ad3da155f03aab776aa33963864064eb81569f10e5222b';

describe('isSuinsHolder (SuiNS owner wins)', () => {
  const name = { target: TARGET, owner: OWNER };
  test('owner and target both count', () => {
    expect(isSuinsHolder(name, OWNER)).toBe(true);
    expect(isSuinsHolder(name, TARGET)).toBe(true);
  });
  test('case and missing leading zeros are normalised', () => {
    expect(isSuinsHolder(name, OWNER.toUpperCase().replace('0X', '0x'))).toBe(true);
    const short = { target: '0x00000000000000000000000000000000000000000000000000000000000000ab', owner: null };
    expect(isSuinsHolder(short, '0xab')).toBe(true);
  });
  test('anyone else loses', () => {
    expect(isSuinsHolder(name, '0x' + '1'.repeat(64))).toBe(false);
    expect(isSuinsHolder(name, '')).toBe(false);
    expect(isSuinsHolder(name, null)).toBe(false);
    expect(isSuinsHolder(name, 'not-an-address')).toBe(false);
  });
});
