import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import {
  enforceSponsorInputOwnership,
  evaluateSponsorTx,
  evaluateVoucherDkgTx,
  isIkaCoordinatorOnlyTx,
  type OwnerLookup,
} from '../sponsor-policy.js';
import { buildVoucherDkgTransaction, IKA_COORDINATOR, type RedeemDkgPayload } from '../ika-voucher-routes.js';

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

// ── Voucher-scoped DKG ───────────────────────────────────────────────

const b64 = (n: number, fill: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(fill)));
const DKG: RedeemDkgPayload = {
  userDKGMessage: b64(64, 1),
  encryptedUserShareAndProof: b64(64, 2),
  userPublicOutput: b64(64, 3),
  signerPublicKey: b64(32, 4),
  encryptionKeyAddress: USER.replace('b', 'd'),
  sessionIdentifier: b64(32, 5),
  encryptionKey: b64(32, 6),
  encryptionKeySignature: b64(64, 7),
};
const MAX_IKA = 5_000_000_000n;
const scope = { sponsor: SPONSOR, recipient: USER, coordinatorPackage: IKA_COORDINATOR.package, coordinatorId: IKA_COORDINATOR.objectId, sponsorIkaCoinIds: [IKA.objectId], maxIkaMist: MAX_IKA };

async function dkgTx(over: Partial<Parameters<typeof buildVoucherDkgTransaction>[0]> = {}, mutate?: (tx: Transaction) => void) {
  const tx = await buildVoucherDkgTransaction({
    sponsor: SPONSOR, recipient: USER, curve: 'secp256k1', dkg: DKG, ikaCoin: IKA, gasCoins: [ref('1')],
    maxIkaMist: MAX_IKA, gasPrice: 1000n, ...over,
  });
  mutate?.(tx);
  return tx.build();
}

describe('evaluateVoucherDkgTx — sponsor IKA/SUI only inside the scoped DKG', () => {
  test('accepts the exact voucher DKG (with and without key registration)', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx(), scope)).toMatchObject({ ok: true });
    const { encryptionKey: _k, encryptionKeySignature: _s, ...noKey } = DKG;
    expect(evaluateVoucherDkgTx(await dkgTx({ dkg: noKey }), scope)).toMatchObject({ ok: true });
    expect(evaluateVoucherDkgTx(await dkgTx({ curve: 'ed25519' }), scope)).toMatchObject({ ok: true });
  });

  test('refuses sending the DWalletCap anywhere but the recipient', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx({ recipient: ATTACKER }), scope)).toMatchObject({ ok: false });
  });

  test('refuses an IKA split above the voucher limit', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx({ maxIkaMist: MAX_IKA + 1n }), scope)).toMatchObject({ ok: false, reason: 'IKA fee split exceeds the voucher limit' });
  });

  test('refuses extra transfers of the sponsor IKA coin', async () => {
    const b = await dkgTx({}, (tx) => tx.transferObjects([tx.objectRef(IKA)], ATTACKER));
    expect(evaluateVoucherDkgTx(b, scope)).toMatchObject({ ok: false });
  });

  test('refuses extra splits of the gas coin / IKA coin', async () => {
    const g = await dkgTx({}, (tx) => { const [c] = tx.splitCoins(tx.gas, [tx.pure.u64(1)]); tx.transferObjects([c], ATTACKER); });
    expect(evaluateVoucherDkgTx(g, scope)).toMatchObject({ ok: false });
    const i = await dkgTx({}, (tx) => { const [c] = tx.splitCoins(tx.objectRef(IKA), [tx.pure.u64(1)]); tx.transferObjects([c], ATTACKER); });
    expect(evaluateVoucherDkgTx(i, scope)).toMatchObject({ ok: false });
  });

  test('refuses arbitrary Move calls', async () => {
    const b = await dkgTx({}, (tx) => { tx.moveCall({ target: '0x2::coin::into_balance', typeArguments: ['0x2::sui::SUI'], arguments: [tx.objectRef(IKA)] }); });
    expect(evaluateVoucherDkgTx(b, scope)).toMatchObject({ ok: false });
  });

  test('refuses a share encrypted to the sponsor', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx({ dkg: { ...DKG, encryptionKeyAddress: SPONSOR } }), scope)).toMatchObject({ ok: false, reason: 'Share must be encrypted to the recipient' });
  });

  test('refuses an IKA coin the builder was not given, or a non-sponsor sender', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx({ ikaCoin: ref('8') }), scope)).toMatchObject({ ok: false, reason: 'Unexpected owned object input' });
    const notSponsor = await dkgTx({ sponsor: USER });
    expect(evaluateVoucherDkgTx(notSponsor, scope)).toMatchObject({ ok: false });
  });

  test('refuses an over-budget gas setting', async () => {
    expect(evaluateVoucherDkgTx(await dkgTx({ gasBudgetMist: 600_000_000n }), scope)).toMatchObject({ ok: false });
  });

  test('isIkaCoordinatorOnlyTx: coordinator calls only', async () => {
    const accept = await userTx((tx) => { tx.moveCall({ target: `${IKA_COORDINATOR.package}::coordinator::accept_encrypted_user_share`, arguments: [tx.pure.u64(1)] }); });
    expect(isIkaCoordinatorOnlyTx(accept, IKA_COORDINATOR.package)).toBe(true);
    const mixed = await userTx((tx) => {
      tx.moveCall({ target: `${IKA_COORDINATOR.package}::coordinator::accept_encrypted_user_share`, arguments: [tx.pure.u64(1)] });
      tx.transferObjects([tx.objectRef(USER_COIN)], ATTACKER);
    });
    expect(isIkaCoordinatorOnlyTx(mixed, IKA_COORDINATOR.package)).toBe(false);
  });
});
