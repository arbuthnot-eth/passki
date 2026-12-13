import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { CCTP_V2, addressToBytes32, decodeCctpMessage, encodeCctpMessage, usdcBytes32, type CctpChain } from '../../cctp-v2.js';
import {
  CCTP_MINT_SCOPE_BASE,
  checkBurnMessage,
  createUsdcBridgeApp,
  nonceU256Bcs,
  type IrisLookup,
} from '../cctp-v2.js';
import { SUI_MINT_GAS_BUDGET_MIST, buildSuiMintTransaction } from '../../cctp-v2.js';
import { evaluateCctpMintTx } from '../sponsor-policy.js';
import { IkaVoucherStore, type SqlStorageLike, type VoucherCaps } from '../ika-voucher-store.js';
import {
  VOUCHER_PAY_TO,
  VOUCHER_PAY_TO_SOLANA,
  createIkaVoucherApp,
  solanaUsdcCredited,
  voucherPaymentInstructions,
  voucherSolanaReference,
  type SolanaParsedTx,
  type VoucherBackend,
} from '../ika-voucher-routes.js';
import { buildIkaRedeemMessage } from '../../ika-voucher-message.js';

function sqlite(): SqlStorageLike {
  const db = new Database(':memory:');
  return {
    exec(query: string, ...b: unknown[]) {
      const stmt = db.query(query);
      if (/^\s*SELECT/i.test(query)) return { toArray: () => stmt.all(...(b as never[])) as Record<string, unknown>[] };
      stmt.run(...(b as never[]));
      return { toArray: () => [] };
    },
  };
}

const SPONSOR = '0x' + '5a'.repeat(32);
const OTHER = '0x' + '0b'.repeat(32);
const BASE_TX = '0x' + 'ab'.repeat(32);
const SOL_SIG = '5'.repeat(87);

function voucherBackend(store: IkaVoucherStore): VoucherBackend {
  const caps = (c: Record<keyof VoucherCaps, string>) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, BigInt(v)])) as unknown as VoucherCaps;
  return {
    create: async (v) => store.create(v, Date.now()),
    get: async (id) => store.get(id, Date.now()),
    fund: async (id, p) => store.fund(id, p, Date.now()),
    beginRedeem: async (id, a, c) => store.beginRedeem(id, a, caps(c), Date.now()),
    finishRedeem: async (id, d) => store.finishRedeem(id, d),
    abortRedeem: async (id, r) => store.abortRedeem(id, Date.now(), r),
  };
}

/** A CCTP V2 burn message from sourceChain destined for Sui, minting to mintRecipient. */
function burnMessage(sourceChain: CctpChain, amount: bigint, feeExecuted: bigint, mintRecipient = VOUCHER_PAY_TO, o: { nonce?: string; burnToken?: string; dest?: number; destinationCaller?: string; expirationBlock?: bigint } = {}) {
  return encodeCctpMessage({
    version: 1, sourceDomain: CCTP_V2[sourceChain].domain, destinationDomain: o.dest ?? 8,
    nonce: o.nonce ?? '0x' + 'cd'.repeat(32),
    sender: '0x' + '0e'.repeat(32), recipient: '0x' + '0f'.repeat(32), destinationCaller: o.destinationCaller ?? '0x' + '0'.repeat(64),
    minFinalityThreshold: 1000, finalityThresholdExecuted: 1000,
    burn: { version: 1, burnToken: o.burnToken ?? usdcBytes32(sourceChain), mintRecipient: addressToBytes32('sui', mintRecipient), amount, messageSender: '0x' + '01'.repeat(32), maxFee: feeExecuted, feeExecuted, expirationBlock: o.expirationBlock ?? 0n },
  });
}

const attestation = '0x' + '77'.repeat(130);

function iris(state: { lookup: IrisLookup }) {
  return () => Promise.resolve(state.lookup);
}
const complete = (message: string): IrisLookup => ({ found: true, messages: [{ status: 'complete', message, attestation, eventNonce: 'n1', decoded: decodeCctpMessage(message) }] });
const pending = (message: string): IrisLookup => ({ found: true, messages: [{ status: 'pending', message, attestation: null, eventNonce: null, decoded: decodeCctpMessage(message) }] });

function setup(over: { fees?: () => Promise<null> } = {}) {
  const store = new IkaVoucherStore(sqlite());
  const backend = voucherBackend(store);
  const ika = createIkaVoucherApp({
    backend: () => backend,
    detectSuiPayment: async () => null,
    detectSolanaPayment: async () => null,
    verifySolanaSignature: async (_e, sig, v) => sig === SOL_SIG ? { signature: sig, amountMicro: v.usdcPriceMicro } : null,
    executeDkg: async () => ({ digest: 'DkgDigest111' }),
    checkTreasury: async () => ({ ready: true, mode: 'direct', suiMist: '2000000000', ikaMist: '10000000000', usdcMicro: '0', checkedAt: 0 }),
    ensureTreasuryFunds: async () => ({ mode: 'direct' }),
  });
  const state: { lookup: IrisLookup } = { lookup: { found: false } };
  // Nonces the Sui MessageTransmitter has received (i.e. someone completed the mint on chain).
  const received = new Set<string>();
  const bridge = createUsdcBridgeApp({
    fetchMessages: iris(state),
    fetchFees: async () => [{ finalityThreshold: 1000, minimumFee: 1.3 }, { finalityThreshold: 2000, minimumFee: 0 }],
    voucherBackend: () => backend,
    nonceUsedOnSui: async (nonce) => received.has(nonce.toLowerCase()),
  });
  const postIka = (path: string, body: unknown) => ika.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, {});
  const post = (body: unknown) => bridge.request('/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, {});
  const kp = Ed25519Keypair.generate();
  const createVoucher = async (sourceChain: string) => {
    const res = await postIka('/voucher', { recipient: kp.toSuiAddress(), curve: 'secp256k1', sourceChain });
    return { status: res.status, json: (await res.json()) as any };
  };
  const redeem = async (id: string) => {
    const timestamp = Date.now();
    const { signature } = await kp.signPersonalMessage(new TextEncoder().encode(buildIkaRedeemMessage({ voucherId: id, recipient: kp.toSuiAddress(), curve: 'secp256k1', timestamp })));
    return postIka('/redeem', { voucherId: id, recipient: kp.toSuiAddress(), curve: 'secp256k1', timestamp, signature, dkg: DKG });
  };
  const mintOnChain = (msg: string) => received.add(decodeCctpMessage(msg).nonce.toLowerCase());
  return { store, ika, bridge, state, received, mintOnChain, post, postIka, createVoucher, redeem, kp };
}

const b64 = (n: number, f: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(f)));
const DKG = { userDKGMessage: b64(64, 1), encryptedUserShareAndProof: b64(64, 2), userPublicOutput: b64(64, 3), signerPublicKey: b64(32, 4), encryptionKeyAddress: '0x' + 'd'.repeat(64), sessionIdentifier: b64(32, 5) };

describe('bridge routes: chains + quote', () => {
  test('GET /chains lists sui, base, ethereum, solana with domains 8/6/0/5', async () => {
    const h = setup();
    const j = (await (await h.bridge.request('/chains')).json()) as any;
    expect(j.chains.map((c: any) => [c.chain, c.domain])).toEqual([['sui', 8], ['base', 6], ['ethereum', 0], ['solana', 5]]);
    expect(j.chains.find((c: any) => c.chain === 'sui').forwardingService).toBe(false);
  });
  test('POST /quote base -> sui returns fee + approve/depositForBurn steps', async () => {
    const h = setup();
    const res = await h.bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: 10_000_000, recipient: VOUCHER_PAY_TO }) });
    const j = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(j.quote).toMatchObject({ mode: 'fast', feeBps: 1.3, sourceDomain: 6, destinationDomain: 8 });
    expect(j.burn.kind).toBe('evm');
    expect(j.burn.steps).toHaveLength(2);
  });
  test('POST /quote validates chains, amount and recipient', async () => {
    const h = setup();
    const q = (b: unknown) => h.bridge.request('/quote', { method: 'POST', body: JSON.stringify(b) });
    expect((await q({ fromChain: 'noble', toChain: 'sui', amountUsdcMicro: 1, recipient: VOUCHER_PAY_TO })).status).toBe(400);
    expect((await q({ fromChain: 'sui', toChain: 'sui', amountUsdcMicro: 1, recipient: VOUCHER_PAY_TO })).status).toBe(400);
    expect((await q({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: -1, recipient: VOUCHER_PAY_TO })).status).toBe(400);
    expect((await q({ fromChain: 'base', toChain: 'solana', amountUsdcMicro: 1_000_000, recipient: '0x1234' })).status).toBe(400);
  });
});

describe('Iris V2 attestation status', () => {
  test('not_found -> pending -> complete with Sui mint readiness', async () => {
    const h = setup();
    const url = '/status/base/' + BASE_TX;
    expect(await (await h.bridge.request(url)).json()).toMatchObject({ status: 'not_found', suiMintReady: false });
    const msg = burnMessage('base', 1_600_000n, 0n);
    h.state.lookup = pending(msg);
    expect(await (await h.bridge.request(url)).json()).toMatchObject({ status: 'pending', suiMintReady: false });
    h.state.lookup = complete(msg);
    const j = (await (await h.bridge.request(url)).json()) as any;
    expect(j).toMatchObject({ status: 'complete', suiMintReady: true });
    expect(j.messages[0]).toMatchObject({ toChain: 'sui', mintRecipient: VOUCHER_PAY_TO, receivedMicro: '1600000', valid: true });
  });
  test('rejects bad chain / hash and surfaces Iris failures as 502', async () => {
    const h = setup();
    expect((await h.bridge.request('/status/noble/' + BASE_TX)).status).toBe(400);
    expect((await h.bridge.request('/status/base/0x12')).status).toBe(400);
    const broken = createUsdcBridgeApp({ fetchMessages: async () => { throw new Error('Iris V2 returned HTTP 500'); } });
    expect((await broken.request('/status/base/' + BASE_TX)).status).toBe(502);
  });
  test('checkBurnMessage rejects non-USDC burns and unsupported destinations', () => {
    expect(checkBurnMessage(decodeCctpMessage(burnMessage('base', 1n, 0n, VOUCHER_PAY_TO, { burnToken: '0x' + '99'.repeat(32) })), 'base')).toMatchObject({ ok: false });
    expect(checkBurnMessage(decodeCctpMessage(burnMessage('base', 1n, 0n)), 'solana')).toMatchObject({ ok: false });
    expect(checkBurnMessage(decodeCctpMessage(burnMessage('solana', 5n, 2n)), 'solana')).toMatchObject({ ok: true, receivedMicro: 3n, toChain: 'sui' });
  });
});

describe('Sui mint tx builder + sponsor policy', () => {
  const GAS = { objectId: '0x' + '9c'.repeat(32), version: '1', digest: '11111111111111111111111111111111' };
  const versions = Object.fromEntries(Object.values(CCTP_V2.sui.objects).map((id) => [id, 1]));
  const build = async (over: Partial<Parameters<typeof buildSuiMintTransaction>[0]> = {}) => {
    const tx = await buildSuiMintTransaction({ message: burnMessage('base', 1_600_000n, 0n), attestation, sender: SPONSOR, sharedVersions: versions, gasPrice: 1000n, gasCoins: [GAS], gasBudgetMist: SUI_MINT_GAS_BUDGET_MIST, ...over });
    return tx.build({ onlyTransactionKind: false });
  };
  test('builds exactly Circle\'s receive sequence and the policy accepts it', async () => {
    const bytes = await build();
    const data = Transaction.from(bytes).getData();
    const targets = data.commands.map((c: any) => c.MoveCall.package.slice(0, 6) + '::' + c.MoveCall.module + '::' + c.MoveCall.function);
    expect(targets).toEqual([
      CCTP_V2.sui.packages.messageTransmitter.slice(0, 6) + '::receive_message::receive_message',
      CCTP_V2.sui.packages.tokenMessengerMinter.slice(0, 6) + '::handle_receive_message::prepare_mint',
      CCTP_V2.sui.packages.stablecoinHandler.slice(0, 6) + '::handler::mint',
      CCTP_V2.sui.packages.tokenMessengerMinter.slice(0, 6) + '::handle_receive_message::complete_mint',
    ]);
    expect(evaluateCctpMintTx(bytes, { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: true });
  });
  test('policy rejects a different sender, over-budget gas, owned inputs and extra commands', async () => {
    const bytes = await build();
    expect(evaluateCctpMintTx(bytes, { sponsor: OTHER, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false });
    expect(evaluateCctpMintTx(await build({ gasBudgetMist: 500_000_000n }), { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false });

    const owned = new Transaction();
    owned.setSender(SPONSOR); owned.setGasBudget(10_000_000n); owned.setGasPrice(1000n); owned.setGasPayment([GAS]);
    owned.moveCall({ target: '0x2::coin::join', typeArguments: ['0x2::sui::SUI'], arguments: [owned.objectRef({ objectId: '0x' + 'aa'.repeat(32), version: '1', digest: GAS.digest }), owned.objectRef({ objectId: '0x' + 'bb'.repeat(32), version: '1', digest: GAS.digest })] });
    expect(evaluateCctpMintTx(await owned.build(), { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false });

    const base = await buildSuiMintTransaction({ message: burnMessage('base', 1_600_000n, 0n), attestation, sender: SPONSOR, sharedVersions: versions, gasPrice: 1000n, gasCoins: [GAS], gasBudgetMist: SUI_MINT_GAS_BUDGET_MIST });
    base.setGasPayment([GAS]);
    base.transferObjects([base.gas], base.pure.address(OTHER));
    expect(evaluateCctpMintTx(await base.build(), { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false });
  });
  test('policy rejects a spoofed Circle package or a fake shared state object', async () => {
    const bytes = await build();
    const spoof = '0x' + 'de'.repeat(32);
    const sp = new Transaction();
    sp.setSender(SPONSOR); sp.setGasBudget(10_000_000n); sp.setGasPrice(1000n); sp.setGasPayment([GAS]);
    const S = CCTP_V2.sui;
    const sh = (id: string, mutable = false) => sp.sharedObjectRef({ objectId: id, initialSharedVersion: 1, mutable });
    const [sr] = sp.moveCall({ target: spoof + '::receive_message::receive_message', arguments: [sp.pure.vector('u8', [1]), sp.pure.vector('u8', [2]), sh(S.objects.messageTransmitterState, true)] });
    const [sm] = sp.moveCall({ target: S.packages.tokenMessengerMinter + '::handle_receive_message::prepare_mint', typeArguments: [S.usdc], arguments: [sr, sh(S.objects.tokenMessengerMinterState, true), sh(S.objects.clock)] });
    const [stk] = sp.moveCall({ target: S.packages.stablecoinHandler + '::handler::mint', arguments: [sh(S.objects.stablecoinHandlerState), sm, sh(S.objects.tokenMessengerMinterState, true), sh(S.objects.usdcTreasury, true), sh(S.objects.denyList)] });
    sp.moveCall({ target: S.packages.tokenMessengerMinter + '::handle_receive_message::complete_mint', typeArguments: [S.usdc, S.packages.stablecoinHandler + '::handler::Auth'], arguments: [stk, sh(S.objects.tokenMessengerMinterState, true), sh(S.objects.messageTransmitterState, true)] });
    expect(evaluateCctpMintTx(await sp.build(), { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false, reason: expect.stringContaining('Unexpected Move call') });
    expect(evaluateCctpMintTx(bytes, { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE, messageTransmitterPackage: spoof })).toMatchObject({ ok: false });
    expect(evaluateCctpMintTx(bytes, { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE, stablecoinHandlerPackage: spoof })).toMatchObject({ ok: false });
    const fakeState = { ...versions, ['0x' + 'fe'.repeat(32)]: 1 };
    const fake = await build({ sharedVersions: fakeState });
    void fake;
    // Build a tx that swaps the MT state for an attacker-controlled shared object.
    const t = new Transaction();
    t.setSender(SPONSOR); t.setGasBudget(10_000_000n); t.setGasPrice(1000n); t.setGasPayment([GAS]);
    const evil = t.sharedObjectRef({ objectId: '0x' + 'fe'.repeat(32), initialSharedVersion: 1, mutable: true });
    const [r] = t.moveCall({ target: CCTP_V2.sui.packages.messageTransmitter + '::receive_message::receive_message', arguments: [t.pure.vector('u8', [1]), t.pure.vector('u8', [2]), evil] });
    const s = CCTP_V2.sui;
    const [m] = t.moveCall({ target: s.packages.tokenMessengerMinter + '::handle_receive_message::prepare_mint', typeArguments: [s.usdc], arguments: [r, t.sharedObjectRef({ objectId: s.objects.tokenMessengerMinterState, initialSharedVersion: 1, mutable: true }), t.sharedObjectRef({ objectId: s.objects.clock, initialSharedVersion: 1, mutable: false })] });
    const [tk] = t.moveCall({ target: s.packages.stablecoinHandler + '::handler::mint', arguments: [t.sharedObjectRef({ objectId: s.objects.stablecoinHandlerState, initialSharedVersion: 1, mutable: false }), m, t.sharedObjectRef({ objectId: s.objects.tokenMessengerMinterState, initialSharedVersion: 1, mutable: true }), t.sharedObjectRef({ objectId: s.objects.usdcTreasury, initialSharedVersion: 1, mutable: true }), t.sharedObjectRef({ objectId: s.objects.denyList, initialSharedVersion: 1, mutable: false })] });
    t.moveCall({ target: s.packages.tokenMessengerMinter + '::handle_receive_message::complete_mint', typeArguments: [s.usdc, s.packages.stablecoinHandler + '::handler::Auth'], arguments: [tk, t.sharedObjectRef({ objectId: s.objects.tokenMessengerMinterState, initialSharedVersion: 1, mutable: true }), t.sharedObjectRef({ objectId: s.objects.messageTransmitterState, initialSharedVersion: 1, mutable: true })] });
    expect(evaluateCctpMintTx(await t.build(), { sponsor: SPONSOR, ...CCTP_MINT_SCOPE_BASE })).toMatchObject({ ok: false, reason: expect.stringContaining('verified CCTP') });
  });
});

describe('auto-bridge voucher funding (Base & Solana -> Sui)', () => {
  for (const [chain, tx] of [['base', BASE_TX], ['solana', SOL_SIG]] as const) {
    test(chain + ': voucher with sourceChain -> complete (pending -> minted) -> funded -> redeem', async () => {
      const h = setup();
      const v = await h.createVoucher(chain);
      expect(v.status).toBe(402);
      expect(v.json.sourceChain).toBe(chain);
      expect(v.json.pay.chain).toBe(chain);
      const id = v.json.voucherId as string;
      const gross = BigInt(v.json.pay.cctp.amountMicro);
      expect(gross).toBeGreaterThanOrEqual(BigInt(v.json.usdcAmountMicro));

      const msg = burnMessage(chain, gross, 100n);
      h.state.lookup = pending(msg);
      expect((await h.post({ sourceChain: chain, txHash: tx, voucherId: id })).status).toBe(202);
      expect(((await (await h.ika.request('/voucher/' + id, undefined, {})).json()) as any).status).toBe('pending');

      h.state.lookup = complete(msg);
      // Attested but not yet minted: the server hands back what the caller's own wallet needs to mint.
      const ready = (await (await h.post({ sourceChain: chain, txHash: tx, voucherId: id })).json()) as any;
      expect(ready).toMatchObject({ ok: true, status: 'ready_to_mint', message: msg, attestation, mintRecipient: VOUCHER_PAY_TO });
      expect(((await (await h.ika.request('/voucher/' + id, undefined, {})).json()) as any).status).toBe('pending');

      // The caller mints on Sui; the server sees the nonce received on chain and funds the voucher.
      h.mintOnChain(msg);
      const done = await h.post({ sourceChain: chain, txHash: tx, voucherId: id });
      const dj = (await done.json()) as any;
      expect(done.status).toBe(200);
      expect(dj.status).toBe('minted');
      expect(dj.voucher.status).toBe('funded');
      expect(h.store.get(id, Date.now())).toMatchObject({ paymentRail: 'cctp' });

      // Idempotent retry returns the already-funded voucher.
      const again = (await (await h.post({ sourceChain: chain, txHash: tx, voucherId: id })).json()) as any;
      expect(again.voucher.status).toBe('funded');

      const r = await h.redeem(id);
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).digest).toBe('DkgDigest111');
      expect(((await (await h.ika.request('/voucher/' + id, undefined, {})).json()) as any).status).toBe('redeemed');
    });
  }

  test('underpaid burn -> 402 and voucher stays pending (no mint)', async () => {
    const h = setup();
    const v = await h.createVoucher('base');
    h.state.lookup = complete(burnMessage('base', 1_000_000n, 0n));
    const res = await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: v.json.voucherId });
    expect(res.status).toBe(402);
    expect(((await res.json()) as any).message).toBeUndefined();
    expect(((await (await h.ika.request('/voucher/' + v.json.voucherId, undefined, {})).json()) as any).status).toBe('pending');
  });

  test('fee-adjusted underpay: amount covers price but net of fee does not', async () => {
    const h = setup();
    const v = await h.createVoucher('base');
    h.state.lookup = complete(burnMessage('base', BigInt(v.json.usdcAmountMicro), 1n));
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: v.json.voucherId })).status).toBe(402);
  });

  test('burn minted to someone other than the treasury cannot fund a voucher', async () => {
    const h = setup();
    const v = await h.createVoucher('solana');
    h.state.lookup = complete(burnMessage('solana', 5_000_000n, 0n, OTHER));
    expect((await h.post({ sourceChain: 'solana', txHash: SOL_SIG, voucherId: v.json.voucherId })).status).toBe(422);
  });

  test('replay: one CCTP message cannot fund two vouchers', async () => {
    const h = setup();
    const a = await h.createVoucher('base');
    const b = await h.createVoucher('base');
    const m = burnMessage('base', BigInt(a.json.pay.cctp.amountMicro), 0n);
    h.state.lookup = complete(m);
    h.mintOnChain(m);
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: a.json.voucherId })).status).toBe(200);
    expect([402, 409]).toContain((await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: b.json.voucherId })).status);
    expect(((await (await h.ika.request('/voucher/' + b.json.voucherId, undefined, {})).json()) as any).status).toBe('pending');
  });

  test("someone else's treasury burn cannot fund my voucher: the burn must be exactly my voucher's amount", async () => {
    const h = setup();
    // The thief picks the cheaper voucher, so the victim's net amount covers its price: only the binding stops it.
    const [x, y] = [await h.createVoucher('base'), await h.createVoucher('base')];
    const [thief, victim] = BigInt(x.json.usdcAmountMicro) <= BigInt(y.json.usdcAmountMicro) ? [x, y] : [y, x];
    expect(BigInt(victim.json.pay.cctp.amountMicro)).toBeGreaterThan(BigInt(thief.json.pay.cctp.amountMicro));
    // Victim pays their exact amount; it is minted on chain (by anyone — receive is permissionless).
    const m = burnMessage('base', BigInt(victim.json.pay.cctp.amountMicro), 0n);
    h.state.lookup = complete(m);
    h.mintOnChain(m);
    const steal = await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: thief.json.voucherId });
    expect(steal.status).toBe(409);
    expect(((await steal.json()) as any).error).toMatch(/not made for this voucher/);
    expect(((await (await h.ika.request('/voucher/' + thief.json.voucherId, undefined, {})).json()) as any).status).toBe('pending');
    // The real payer still gets theirs.
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: victim.json.voucherId })).status).toBe(200);
  });

  test('unmintable burns are refused, not offered as ready_to_mint', async () => {
    const h = setup();
    h.state.lookup = complete(burnMessage('base', 5_000_000n, 0n, OTHER, { destinationCaller: '0x' + '0a'.repeat(32) }));
    const r1 = await h.post({ sourceChain: 'base', txHash: BASE_TX });
    expect(r1.status).toBe(422);
    expect(((await r1.json()) as any).error).toMatch(/destination caller/i);
  });

  test('validation errors; not-yet-attested is 202', async () => {
    const h = setup();
    expect((await h.post({ sourceChain: 'sui', txHash: SOL_SIG })).status).toBe(400);
    expect((await h.post({ sourceChain: 'base', txHash: 'nope' })).status).toBe(400);
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: 'iv_bad' })).status).toBe(400);
    h.state.lookup = { found: false };
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX })).status).toBe(202);
  });

  test('no voucher: any amount is ready to mint by the caller; reported minted once received on chain', async () => {
    const h = setup();
    const m = burnMessage('ethereum', 500_000n, 0n, OTHER);
    h.state.lookup = complete(m);
    expect((await (await h.post({ sourceChain: 'ethereum', txHash: BASE_TX })).json()) as any).toMatchObject({ status: 'ready_to_mint', mintRecipient: OTHER, message: m, attestation });
    h.mintOnChain(m);
    expect((await (await h.post({ sourceChain: 'ethereum', txHash: BASE_TX })).json()) as any).toMatchObject({ status: 'minted', mintRecipient: OTHER });
    h.state.lookup = complete(burnMessage('ethereum', 5_000_000n, 0n, OTHER, { dest: 6 }));
    expect((await h.post({ sourceChain: 'ethereum', txHash: BASE_TX })).status).toBe(422);
  });

  test('the bridge never signs on the server: no ultron key, no executeSuiMint', () => {
    const src = readFileSync(new URL('../cctp-v2.ts', import.meta.url), 'utf8');
    expect(src).not.toContain('ultron');
    expect(src).not.toContain('executeSuiMint');
    expect(src).not.toMatch(/signTransaction|PRIVATE_KEY/);
  });

  test('nonce lookup key: u256 BCS is the 32-byte nonce little-endian (checked against a real Sui used_nonces entry)', () => {
    const be = '0x' + BigInt('34693486378682877232173915098688853288504429520103446486113649898883827755403').toString(16).padStart(64, '0');
    expect(nonceU256Bcs(be)).toBe('i+ldyxwQGih6qtFyJBl/56X11NlcPcIrBshgpULRs0w=');
  });
});

describe('multi-chain voucher payment instructions', () => {
  test('POST /voucher defaults to sui; solana returns a Solana Pay URI with a reference', async () => {
    const h = setup();
    const sui = await h.createVoucher('sui');
    expect(sui.json.qrPayload).toContain('?ikaPay=' + sui.json.voucherId);
    const sol = await h.createVoucher('solana');
    const uri: string = sol.json.pay.solanaPayUri;
    expect(uri.startsWith('solana:' + VOUCHER_PAY_TO_SOLANA + '?')).toBe(true);
    const q = new URLSearchParams(uri.split('?')[1]);
    expect(q.get('spl-token')).toBe(CCTP_V2.solana.usdc);
    expect(q.get('reference')).toBe(voucherSolanaReference(sol.json.voucherId));
    expect(q.get('memo')).toBe(sol.json.voucherId);
    expect(sol.json.qrPayload).toBe(uri);
    const eth = await h.createVoucher('ethereum');
    expect(eth.json.pay.cctp.burn.chainId).toBe(1);
    expect(eth.json.pay.cctp.destinationDomain).toBe(8);
    expect((await h.postIka('/voucher', { recipient: h.kp.toSuiAddress(), sourceChain: 'noble' })).status).toBe(400);
  });

  test('GET /voucher/:id?chain=base returns Base instructions; voucherPaymentInstructions is stable', async () => {
    const h = setup();
    const v = await h.createVoucher('sui');
    const j = (await (await h.ika.request('/voucher/' + v.json.voucherId + '?chain=base', undefined, {})).json()) as any;
    expect(j.sourceChain).toBe('base');
    expect(j.pay.cctp.burn.steps[0].chainId).toBe(8453);
    const stored = h.store.get(v.json.voucherId, Date.now())!;
    expect(voucherPaymentInstructions(stored, 'https://passki.xyz', 'sui').qrPayload).toBe('https://passki.xyz/?ikaPay=' + v.json.voucherId);
  });

  test('Solana Pay: reported signature funds the voucher; wrong signature does not', async () => {
    const h = setup();
    const v = await h.createVoucher('solana');
    const id = v.json.voucherId;
    expect((await h.postIka('/voucher/' + id + '/pay', { chain: 'solana', signature: '6'.repeat(87) })).status).toBe(402);
    const ok = await h.postIka('/voucher/' + id + '/pay', { chain: 'solana', signature: SOL_SIG });
    expect(ok.status).toBe(200);
    const j = (await ok.json()) as any;
    expect(j.status).toBe('funded');
    expect(h.store.get(id, Date.now())).toMatchObject({ paymentRail: 'solana' });
  });

  test('solanaUsdcCredited: requires the reference key, treasury USDC gain, success and time window', () => {
    const store = new IkaVoucherStore(sqlite());
    const t = Date.now();
    store.create({ voucherId: 'iv_' + '1'.repeat(32), sponsorAddress: null, recipientAddress: OTHER, curve: 'secp256k1', usdcPriceMicro: 1_594_385, payTo: VOUCHER_PAY_TO, maxIkaMist: '1', maxSuiMist: '1', createdAt: t, payBy: t + 1_800_000, expiresAt: t + 86_400_000 }, t);
    const v = store.get('iv_' + '1'.repeat(32), t)!;
    const ref = voucherSolanaReference(v.voucherId);
    const tx = (o: { ref?: string; amount?: string; err?: unknown; treasury?: string } = {}): SolanaParsedTx => ({
      blockTime: Math.floor(t / 1000) + 5, meta: { err: o.err ?? null,
        preTokenBalances: [{ owner: o.treasury ?? VOUCHER_PAY_TO_SOLANA, mint: CCTP_V2.solana.usdc, uiTokenAmount: { amount: '1000' } }],
        postTokenBalances: [{ owner: o.treasury ?? VOUCHER_PAY_TO_SOLANA, mint: CCTP_V2.solana.usdc, uiTokenAmount: { amount: String(1000 + Number(o.amount ?? 1_594_385)) } }] },
      transaction: { message: { accountKeys: ['Payer111', { pubkey: o.ref ?? ref }] } },
    });
    expect(solanaUsdcCredited(tx(), v)).toBe(1_594_385);
    expect(solanaUsdcCredited(tx({ ref: 'OtherRef' }), v)).toBe(0);
    expect(solanaUsdcCredited(tx({ treasury: 'SomeoneElse' }), v)).toBe(0);
    expect(solanaUsdcCredited(tx({ err: { InstructionError: [] } }), v)).toBe(0);
    expect(solanaUsdcCredited(tx({ amount: '10' }), v)).toBe(10);
    expect(solanaUsdcCredited(null, v)).toBe(0);
  });

  test('solanaUsdcCredited (cent-priced): reference transfers accept >= price, hand-typed ones only the exact cent amount', () => {
    const store = new IkaVoucherStore(sqlite());
    const t = Date.now();
    store.create({ voucherId: 'iv_' + '2'.repeat(32), sponsorAddress: null, recipientAddress: OTHER, curve: 'ed25519', usdcPriceMicro: 1_600_000, payTo: VOUCHER_PAY_TO, maxIkaMist: '1', maxSuiMist: '1', createdAt: t, payBy: t + 1_800_000, expiresAt: t + 86_400_000 }, t);
    const v = store.get('iv_' + '2'.repeat(32), t)!;
    const ref = voucherSolanaReference(v.voucherId);
    const tx = (amount: number, withRef: boolean): SolanaParsedTx => ({
      blockTime: Math.floor(t / 1000) + 5, meta: { err: null,
        preTokenBalances: [{ owner: VOUCHER_PAY_TO_SOLANA, mint: CCTP_V2.solana.usdc, uiTokenAmount: { amount: '1000' } }],
        postTokenBalances: [{ owner: VOUCHER_PAY_TO_SOLANA, mint: CCTP_V2.solana.usdc, uiTokenAmount: { amount: String(1000 + amount) } }] },
      transaction: { message: { accountKeys: withRef ? ['Payer111', ref] : ['Payer111'] } },
    });
    expect(solanaUsdcCredited(tx(1_600_000, true), v)).toBe(1_600_000);
    expect(solanaUsdcCredited(tx(2_000_000, true), v)).toBe(2_000_000); // typed-in $2.00 with the Solana Pay reference
    expect(solanaUsdcCredited(tx(1_600_000, false), v)).toBe(1_600_000); // typed $1.60 by hand, no reference
    expect(solanaUsdcCredited(tx(2_000_000, false), v)).toBe(0); // unattributable overpay
    expect(solanaUsdcCredited(tx(1_590_000, false), v)).toBe(0);
  });
});
