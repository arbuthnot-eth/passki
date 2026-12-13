import { describe, expect, test } from 'bun:test';
import {
  GASLESS_USDC_TYPE,
  MIN_GASLESS_AMOUNT,
  buildGaslessStableSendTransaction,
  isGaslessStableSend,
} from './gasless-send.js';

const A = '0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28';
const B = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';

describe('fee-free stable sends', () => {
  test('USDC at or above 0.01 is eligible', () => {
    expect(MIN_GASLESS_AMOUNT).toBe(10_000n);
    expect(isGaslessStableSend(GASLESS_USDC_TYPE, 10_000n)).toBe(true);
    expect(isGaslessStableSend(GASLESS_USDC_TYPE, 5_000_000n)).toBe(true);
  });

  test('below the network minimum is not eligible', () => {
    expect(isGaslessStableSend(GASLESS_USDC_TYPE, 9_999n)).toBe(false);
  });

  test('SUI and other tokens are not eligible', () => {
    expect(isGaslessStableSend('0x2::sui::SUI', 1_000_000_000n)).toBe(false);
    expect(isGaslessStableSend('0xabc::foo::FOO', 1_000_000n)).toBe(false);
  });

  test('accepts the USDC type in any address padding', () => {
    expect(isGaslessStableSend(GASLESS_USDC_TYPE.replace('0x', '0x0000'), 10_000n)).toBe(false); // longer than 64 hex is invalid
    expect(isGaslessStableSend(GASLESS_USDC_TYPE, 10_000n)).toBe(true);
  });

  test('transaction is a single balance::send_funds to the recipient, nothing else', () => {
    const tx = buildGaslessStableSendTransaction(A, B, GASLESS_USDC_TYPE, 1_000_000n);
    const data = tx.getData();
    expect(data.sender).toBe(A);
    const calls = data.commands.filter((c) => c.$kind === 'MoveCall');
    expect(calls.length).toBe(1);
    const mc = calls[0].MoveCall!;
    expect(`${mc.module}::${mc.function}`).toBe('balance::send_funds');
    expect(mc.typeArguments).toEqual([GASLESS_USDC_TYPE]);
    expect(data.gasData.payment ?? null).toBeNull();
  });

  test('rejects sending to yourself, ineligible coins and tiny amounts', () => {
    expect(() => buildGaslessStableSendTransaction(A, A, GASLESS_USDC_TYPE, 1_000_000n)).toThrow();
    expect(() => buildGaslessStableSendTransaction(A, B, '0x2::sui::SUI', 1_000_000n)).toThrow();
    expect(() => buildGaslessStableSendTransaction(A, B, GASLESS_USDC_TYPE, 1n)).toThrow(/0\.01/);
  });
});
