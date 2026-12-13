import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import {
  enforceSponsorInputOwnership,
  evaluateSponsorTx,
  type OwnerLookup,
} from '../sponsor-policy.js';

const SPONSOR = '0x' + 'a'.repeat(64);
const SPONSOR_LEGACY = '0x' + 'e'.repeat(64);
const USER = '0x' + 'b'.repeat(64);
const ATTACKER = '0x' + 'c'.repeat(64);
const ref = (n: string) => ({ objectId: '0x' + n.repeat(64), version: '1', digest: '11111111111111111111111111111111' });
const IKA = ref('9'); // ultron's IKA coin
const USER_COIN = ref('3');

async function userTx(build: (tx: Transaction) => void) {
  const tx = new Transaction();
  tx.setSender(USER);
  tx.setGasOwner(SPONSOR);
  tx.setGasPayment([ref('1')]);
  tx.setGasBudget(50_000_000);
  tx.setGasPrice(1000);
  build(tx);
  return tx.build();
}

const owners = (m: Record<string, string | null>): OwnerLookup => async (ids) => {
  const out = new Map<string, string | null>();
  for (const id of ids) if (id in m) out.set(id, m[id]);
  return out;
};
const lookup = owners({ [IKA.objectId]: SPONSOR, [USER_COIN.objectId]: USER, [ref('5').objectId]: SPONSOR_LEGACY });

describe('sponsor-gas: sponsor-owned non-gas inputs (exfiltration gap)', () => {
  test('GAP: evaluateSponsorTx alone accepts a tx that transfers an ultron-owned IKA coin', async () => {
    const b = await userTx((tx) => tx.transferObjects([tx.objectRef(IKA)], ATTACKER));
    // The gas-coin rules can't see this — which is why the ownership guard exists.
    expect(evaluateSponsorTx(b, SPONSOR, USER)).toMatchObject({ ok: true });
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], lookup)).toEqual({ ok: false, reason: 'Transaction spends a sponsor-owned object', status: 403 });
  });

  test('refuses a sponsor coin passed into an arbitrary Move call', async () => {
    const b = await userTx((tx) => { tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: ['0x2::sui::SUI'], arguments: [tx.objectRef(IKA)] }); });
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], lookup)).toMatchObject({ ok: false, status: 403 });
  });

  test('refuses objects owned by any sponsor address (legacy ultron too)', async () => {
    const b = await userTx((tx) => tx.transferObjects([tx.objectRef(ref('5'))], ATTACKER));
    expect(await enforceSponsorInputOwnership(b, [SPONSOR, SPONSOR_LEGACY], lookup)).toMatchObject({ ok: false, status: 403 });
  });

  test('refuses a gas payment coin smuggled in as a regular input', async () => {
    const b = await userTx((tx) => tx.transferObjects([tx.objectRef(ref('1'))], ATTACKER));
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], lookup)).toMatchObject({ ok: false, reason: 'Gas payment coin used as a regular input' });
  });

  test('fails closed when ownership cannot be resolved', async () => {
    const b = await userTx((tx) => tx.transferObjects([tx.objectRef(ref('7'))], USER));
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], owners({}))).toMatchObject({ ok: false, status: 503 });
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], async () => { throw new Error('rpc down'); })).toMatchObject({ ok: false, status: 503 });
  });

  test("allows the sender's own coins and shared objects", async () => {
    const b = await userTx((tx) => { const [c] = tx.splitCoins(tx.objectRef(USER_COIN), [tx.pure.u64(1)]); tx.transferObjects([c], USER); });
    expect(await enforceSponsorInputOwnership(b, [SPONSOR], lookup)).toEqual({ ok: true });
    let called = false;
    const shared = await userTx((tx) => { tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.object.clock()] }); });
    expect(await enforceSponsorInputOwnership(shared, [SPONSOR], async () => { called = true; return new Map(); })).toEqual({ ok: true });
    expect(called).toBe(false);
  });
});
