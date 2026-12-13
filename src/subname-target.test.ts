import { describe, expect, it } from 'bun:test';
import { subnameTargetFrom } from './subname-target';

const OWN = '0x2b35000000000000000000000000000000000000000000000000000000007ee2';
const SAMSUNG = '0xfcaeb0c70f90b6502bdd33306a6f35da0509a329bf33b89a66ee1b966a4d5fe0';

describe('subnameTargetFrom', () => {
  it('falls back to the card address when the field is empty', () => {
    expect(subnameTargetFrom('', OWN)).toBe(OWN);
    expect(subnameTargetFrom('   ', OWN)).toBe(OWN);
  });

  it('uses another device address when one is typed', () => {
    expect(subnameTargetFrom(` ${SAMSUNG} `, OWN)).toBe(SAMSUNG);
  });

  it('normalizes case', () => {
    expect(subnameTargetFrom(SAMSUNG.toUpperCase().replace('0X', '0x'), OWN)).toBe(SAMSUNG);
  });

  it('rejects anything that is not a full Sui address', () => {
    expect(() => subnameTargetFrom('0x1234', OWN)).toThrow('Send-to must be a full 0x… Sui address');
    expect(() => subnameTargetFrom('brando.sui', OWN)).toThrow('Send-to must be a full 0x… Sui address');
  });
});
