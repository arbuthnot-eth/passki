import { describe, expect, test } from 'bun:test';
import { isNameTaken, isSuinsHolder } from './suins-lookup.js';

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

describe('isNameTaken', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const expiring = (ms: number) => async () => ({ expirationTimestampMs: Date.now() + ms });
  test('registered names and names in their 30-day grace period are taken', async () => {
    expect(await isNameTaken('brando', expiring(DAY))).toBe(true);
    expect(await isNameTaken('brando', expiring(-29 * DAY))).toBe(true);
  });
  test('never registered or past grace is free', async () => {
    expect(await isNameTaken('brando', expiring(-31 * DAY))).toBe(false);
    expect(await isNameTaken('brando', async () => { throw Object.assign(new Error('gone'), { code: 'notFound' }); })).toBe(false);
  });
  test('a failed lookup is an error, not "available"', async () => {
    await expect(isNameTaken('brando', async () => { throw new Error('network down'); })).rejects.toThrow('network down');
  });
});
