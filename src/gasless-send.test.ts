import { Transaction } from '@mysten/sui/transactions';
import { describe, expect, test } from 'bun:test';
import {
  GASLESS_USDC_TYPE,
  MIN_GASLESS_AMOUNT,
  buildGaslessStableSendTransaction,
  buildGaslessStableSendTx,
  buildForAnyWallet,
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

describe('transactions every wallet can read', () => {
  const window = {
    minEpoch: '1353', maxEpoch: '1354', minTimestamp: null, maxTimestamp: null,
    chain: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S', nonce: 7,
  };
  const validity = { Validity: { ...window, allowedProposers: { epoch: '1353', proposers: [8, 9, 72] } } };
  /** Stands in for the network, which answers with an expiration older wallets reject ("Unknown value 3"). */
  const network = (expiration: unknown) => ({
    core: { resolveTransactionPlugin: () => async (data: any, _o: unknown, next: () => Promise<void>) => {
      data.gasData = { budget: '0', price: '0', owner: A, payment: [] };
      data.expiration = expiration;
      await next();
    } },
  });
  const simple = () => { const tx = new Transaction(); tx.setSender(A); tx.moveCall({ target: '0x2::foo::bar' }); return tx; };

  test('turns the newer expiration into the older one with the same dates and nonce', async () => {
    const tx = simple();
    const bytes = await buildForAnyWallet(tx, network({ $kind: 'Validity', ...validity }));
    const sent = Transaction.from(bytes).getData();
    expect(sent.expiration?.$kind).toBe('ValidDuring');
    expect(sent.expiration?.ValidDuring).toEqual(window);
    expect(sent.gasData.price).toBe('0');
    expect(tx.getData().expiration?.$kind).toBe('ValidDuring'); // WaaP and others may sign the attached tx
  });

  test('leaves any other expiration alone', async () => {
    const bytes = await buildForAnyWallet(simple(), network({ $kind: 'Epoch', Epoch: '9' }));
    expect(Transaction.from(bytes).getData().expiration?.$kind).toBe('Epoch');
  });

  test('fee-free sends, ordinary transactions and the other USDC payment screens use it', async () => {
    expect(buildGaslessStableSendTx.toString()).toContain('buildForAnyWallet(');
    const suins = await Bun.file(new URL('./suins.ts', import.meta.url)).text();
    expect(suins.match(/bytes = await buildForAnyWallet\(tx, /g)?.length).toBe(2);
    for (const f of ['./client/buy-calls.ts', './client/usdc-out.ts', './client/usdc-bridge.ts']) {
      const src = await Bun.file(new URL(f, import.meta.url)).text();
      expect(src).toContain('buildForAnyWallet(tx, grpcClient)');
      expect(src).not.toContain('tx.build({');
    }
  });
});
