import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import {
  evaluateSuiPaySponsoredSettlement, targetsSuiPayPackage, evaluateSponsorTx, enforceSponsorInputOwnership,
  MAX_SUIPAY_SPONSOR_BUDGET_MIST,
} from '../sponsor-policy.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC } from '../../suipay.js';

const SPONSOR = '0x' + 'a'.repeat(64);
const AGENT = '0x' + 'b'.repeat(64);
const DIR = '0x7daf93f5df6656826d6f4e59398b756ffcf7d56929f4e299c6b70a6a548fdcb1';
const REFUND = '0x0b36bac32e89864e1c4b2e183a4ada666c9b3baa8dc4955bd96d4442c25cfbf5';
const USDC = SUIPAY_USDC['sui:mainnet'];
const ref = (n: string) => ({ objectId: '0x' + n.repeat(64), version: '1', digest: '11111111111111111111111111111111' });

type Fn = 'settle_policy' | 'settle_policy_to_refund_vault' | 'settle_any_recipient' | 'settle_any_recipient_to_refund_vault';

async function settleBytes(fn: Fn, o: {
  sender?: string; owner?: string; budget?: number; pkg?: string; module?: string; type?: string;
  dir?: string; clock?: string; refund?: string; extra?: (tx: Transaction) => void; ownedArg?: boolean; gasArg?: boolean;
  mutate?: (args: any[], tx: Transaction) => void;
} = {}) {
  const tx = new Transaction();
  tx.setSender(o.sender ?? AGENT);
  const sh = (id: string, mut = true) => tx.sharedObjectRef({ objectId: id, initialSharedVersion: 2, mutable: mut });
  const any = fn.startsWith('settle_any');
  const refund = fn.endsWith('refund_vault');
  const args: any[] = [
    sh(o.dir ?? DIR), sh('0x' + '5'.repeat(64)),
    o.ownedArg ? tx.objectRef(ref('3')) : sh('0x' + '3'.repeat(64)),
    sh('0x' + '4'.repeat(64)),
    any ? tx.pure.address('0x' + '6'.repeat(64)) : tx.pure.u64(7),
    any ? tx.pure.u64(1000) : tx.pure.vector('u8', new Array(32).fill(1)),
    any ? tx.pure.vector('u8', new Array(32).fill(1)) : tx.pure.u64(1000),
    tx.pure.vector('u8', new Array(32).fill(1)),
    tx.pure.vector('u8', new Array(32).fill(2)),
    any ? tx.pure.vector('u8', new Array(32).fill(3)) : tx.pure.u64(1_900_000_000_000),
    sh(o.clock ?? '0x6', false),
  ];
  if (any) args[9] = tx.pure.u64(1_900_000_000_000);
  if (refund) args.push(tx.pure.u64(1), sh(o.refund ?? REFUND), tx.pure.u64(30000), tx.pure.u64(300000), tx.pure.vector('u8', [1, 2, 3]));
  if (o.gasArg) args[1] = tx.gas;
  o.mutate?.(args, tx);
  tx.moveCall({ target: (o.pkg ?? SUIPAY_MAINNET_PACKAGE) + '::' + (o.module ?? 'spend_account') + '::' + fn, typeArguments: [o.type ?? USDC], arguments: args });
  o.extra?.(tx);
  tx.setGasOwner(o.owner ?? SPONSOR);
  tx.setGasPayment([ref('1')]);
  tx.setGasBudget(o.budget ?? 50_000_000);
  tx.setGasPrice(1000);
  return tx.build();
}

describe('evaluateSuiPaySponsoredSettlement — allows the four delegate settlements', () => {
  for (const fn of ['settle_policy', 'settle_policy_to_refund_vault', 'settle_any_recipient', 'settle_any_recipient_to_refund_vault'] as Fn[]) {
    test(fn, async () => {
      const b = await settleBytes(fn);
      expect(targetsSuiPayPackage(b)).toBe(true);
      expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR, AGENT)).toMatchObject({ ok: true, function: fn, sender: AGENT });
      // senderAddress is optional on this path
      expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR)).toMatchObject({ ok: true });
    });
  }
});

describe('evaluateSuiPaySponsoredSettlement — refuses', () => {
  test('sponsor as sender', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { sender: SPONSOR }), SPONSOR)).toMatchObject({ ok: false, reason: 'Sponsor cannot be the sender' });
  });
  test('gas owner is not the sponsor', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { owner: AGENT }), SPONSOR)).toMatchObject({ ok: false, reason: 'Gas owner is not the sponsor' });
  });
  test('budget over the SuiPay sponsorship limit', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { budget: Number(MAX_SUIPAY_SPONSOR_BUDGET_MIST) + 1 }), SPONSOR)).toMatchObject({ ok: false });
  });
  test('senderAddress mismatch', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy'), SPONSOR, '0x' + 'c'.repeat(64))).toMatchObject({ ok: false });
  });
  test('other SuiPay functions (direct settle, owner calls)', async () => {
    for (const [module, fn] of [['payment', 'settle'], ['spend_account', 'withdraw_to_owner'], ['spend_account', 'create_account_limited']] as const) {
      const b = await settleBytes(fn as Fn, { module });
      expect(targetsSuiPayPackage(b)).toBe(true);
      expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR, AGENT)).toMatchObject({ ok: false });
    }
  });
  test('extra commands after the settlement', async () => {
    const b = await settleBytes('settle_policy', { extra: (tx) => { tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.object.clock()] }); } });
    expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR, AGENT)).toMatchObject({ ok: false, reason: 'SuiPay settlement must be exactly one Move call' });
  });
  test('transfer tacked on', async () => {
    const b = await settleBytes('settle_policy', { extra: (tx) => { tx.transferObjects([tx.objectRef(ref('7'))], AGENT); } });
    expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR, AGENT)).toMatchObject({ ok: false });
  });
  test('non-USDC type argument', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { type: '0x2::sui::SUI' }), SPONSOR)).toMatchObject({ ok: false });
  });
  test('owned object input', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { ownedArg: true }), SPONSOR)).toMatchObject({ ok: false });
  });
  test('gas coin as an argument', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { gasArg: true }), SPONSOR)).toMatchObject({ ok: false });
  });
  test('wrong ExclusionDirectory, clock or RefundConfig', async () => {
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { dir: '0x' + 'd'.repeat(64) }), SPONSOR)).toMatchObject({ ok: false, reason: 'Unexpected SuiPay ExclusionDirectory' });
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy', { clock: '0x' + 'd'.repeat(64) }), SPONSOR)).toMatchObject({ ok: false, reason: 'Unexpected clock object' });
    expect(evaluateSuiPaySponsoredSettlement(await settleBytes('settle_policy_to_refund_vault', { refund: '0x' + 'd'.repeat(64) }), SPONSOR)).toMatchObject({ ok: false, reason: 'Unexpected SuiPay RefundConfig' });
  });
  test('pure value where a shared object is expected', async () => {
    const b = await settleBytes('settle_policy', { mutate: (args, tx) => { args[2] = tx.pure.u64(1); } });
    expect(evaluateSuiPaySponsoredSettlement(b, SPONSOR)).toMatchObject({ ok: false });
  });
  test('garbage bytes', () => {
    expect(evaluateSuiPaySponsoredSettlement(new Uint8Array([1, 2, 3]), SPONSOR)).toMatchObject({ ok: false });
    expect(targetsSuiPayPackage(new Uint8Array([1, 2, 3]))).toBe(false);
  });
});

describe('existing policy is unchanged for non-SuiPay transactions', () => {
  test('a non-SuiPay tx is not routed to the SuiPay path', async () => {
    const tx = new Transaction();
    tx.setSender(AGENT);
    tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.object.clock()] });
    tx.setGasOwner(SPONSOR);
    tx.setGasPayment([ref('1')]);
    tx.setGasBudget(10_000_000);
    tx.setGasPrice(1000);
    const b = await tx.build();
    expect(targetsSuiPayPackage(b)).toBe(false);
    expect(evaluateSponsorTx(b, SPONSOR)).toMatchObject({ ok: false, reason: 'senderAddress required for this transaction' });
  });
  test('ownership guard still refuses sponsor-owned inputs on a SuiPay-shaped tx with an owned input', async () => {
    const b = await settleBytes('settle_policy', { ownedArg: true });
    const r = await enforceSponsorInputOwnership(b, [SPONSOR], async (ids) => new Map(ids.map((id) => [id, SPONSOR])));
    expect(r.ok).toBe(false);
  });
});
