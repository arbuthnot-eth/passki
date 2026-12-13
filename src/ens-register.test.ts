import { describe, expect, test } from 'bun:test';
import { decodeFunctionData } from 'viem';
import { ENS_REGISTER_ABI, buildRegistration, commitCalldata, registerCalldata, valueWithBuffer, ENS_ETH_CONTROLLER } from './ens-register.js';

const OWNER = '0xc78c5F862c96da46077B2AF3B810640067aDc327';
const RESOLVER = '0x02cb45e7b49a97ec314ac45d66d8819c98a7e0c5';
const SECRET = `0x${'11'.repeat(32)}` as const;

describe('ENS .eth registration (ETHRegistrarController, Registration struct)', () => {
  test('controller is the live mainnet ETHRegistrarController', () => {
    expect(ENS_ETH_CONTROLLER).toBe('0x59E16fcCd424Cc24e280Be16E11Bcd56fb0CE547');
  });
  test('registration: owner + resolver set, 1 year, no reverse record, no records', () => {
    const r = buildRegistration({ label: 'Whelm', owner: OWNER, resolver: RESOLVER, secret: SECRET });
    expect(r).toEqual({ label: 'whelm', owner: OWNER, duration: 31_536_000n, secret: SECRET, resolver: RESOLVER, data: [], reverseRecord: 0, referrer: `0x${'00'.repeat(32)}` });
  });
  test('rejects bad labels, owners, resolvers and secrets', () => {
    expect(() => buildRegistration({ label: 'ab', owner: OWNER, resolver: RESOLVER, secret: SECRET })).toThrow();
    expect(() => buildRegistration({ label: 'whelm.eth', owner: OWNER, resolver: RESOLVER, secret: SECRET })).toThrow();
    expect(() => buildRegistration({ label: 'whelm', owner: '0x00', resolver: RESOLVER, secret: SECRET })).toThrow();
    expect(() => buildRegistration({ label: 'whelm', owner: `0x${'0'.repeat(40)}`, resolver: RESOLVER, secret: SECRET })).toThrow();
    expect(() => buildRegistration({ label: 'whelm', owner: OWNER, resolver: RESOLVER, secret: '0x12' as `0x${string}` })).toThrow();
  });
  test('commit and register calldata decode back to the same inputs', () => {
    const r = buildRegistration({ label: 'whelm', owner: OWNER, resolver: RESOLVER, secret: SECRET });
    const c = decodeFunctionData({ abi: ENS_REGISTER_ABI, data: commitCalldata(`0x${'ab'.repeat(32)}`) });
    expect(c.functionName).toBe('commit');
    const g = decodeFunctionData({ abi: ENS_REGISTER_ABI, data: registerCalldata(r) });
    expect(g.functionName).toBe('register');
    expect((g.args![0] as { owner: string }).owner).toBe(OWNER);
    expect((g.args![0] as { resolver: string }).resolver.toLowerCase()).toBe(RESOLVER);
  });
  test('value adds a 5% buffer for price movement (the controller refunds the excess)', () => {
    expect(valueWithBuffer(1_000_000n)).toBe(1_050_000n);
  });
});
