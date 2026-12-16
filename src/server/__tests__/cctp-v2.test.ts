import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Transaction } from '@mysten/sui/transactions';
import { CCTP_V2, addressToBytes32, decodeCctpMessage, encodeCctpMessage, usdcBytes32, type CctpChain } from '../../cctp-v2.js';
import {
  CCTP_MINT_SCOPE_BASE,
  checkBurnMessage,
  createUsdcBridgeApp,
  nonceU256Bcs,
  type IrisLookup,
} from '../cctp-v2.js';
import { SUI_MINT_GAS_BUDGET_MIST, buildSuiMintTransaction } from '../../cctp-v2.js';
import { associatedTokenAddress } from '../../solana-cctp.js';
import { evaluateCctpMintTx } from '../sponsor-policy.js';
const SPONSOR = '0x' + '5a'.repeat(32);
const OTHER = '0x' + '0b'.repeat(32);
const BASE_TX = '0x' + 'ab'.repeat(32);
const SOL_SIG = '5'.repeat(87);

/** A CCTP V2 burn message from sourceChain destined for Sui, minting to mintRecipient. */
function burnMessage(sourceChain: CctpChain, amount: bigint, feeExecuted: bigint, mintRecipient = OTHER, o: { nonce?: string; burnToken?: string; dest?: number; destinationCaller?: string; expirationBlock?: bigint } = {}) {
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

function setup() {
  const state: { lookup: IrisLookup } = { lookup: { found: false } };
  // Nonces the Sui MessageTransmitter has received (i.e. someone completed the mint on chain).
  const received = new Set<string>();
  const bridge = createUsdcBridgeApp({
    fetchMessages: iris(state),
    fetchFees: async () => [{ finalityThreshold: 1000, minimumFee: 1.3 }, { finalityThreshold: 2000, minimumFee: 0 }],
    nonceUsedOnSui: async (nonce) => received.has(nonce.toLowerCase()),
  });
  const post = (body: unknown) => bridge.request('/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, {});
  const mintOnChain = (msg: string) => received.add(decodeCctpMessage(msg).nonce.toLowerCase());
  return { bridge, state, received, mintOnChain, post };
}

describe('bridge routes: chains + quote', () => {
  test('GET /chains lists sui, base, ethereum, solana with domains 8/6/0/5', async () => {
    const h = setup();
    const j = (await (await h.bridge.request('/chains')).json()) as any;
    expect(j.chains.map((c: any) => [c.chain, c.domain])).toEqual([['sui', 8], ['base', 6], ['ethereum', 0], ['solana', 5]]);
    expect(j.chains.find((c: any) => c.chain === 'sui').forwardingService).toBe(false);
  });
  test('POST /quote base -> sui returns fee + approve/depositForBurn steps', async () => {
    const h = setup();
    const res = await h.bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: 10_000_000, recipient: OTHER }) });
    const j = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(j.quote).toMatchObject({ mode: 'fast', feeBps: 1.3, sourceDomain: 6, destinationDomain: 8 });
    expect(j.burn.kind).toBe('evm');
    expect(j.burn.steps).toHaveLength(2);
  });
  test('POST /quote sui -> base with forward: Circle\'s medium fee is the maxFee and the burn carries the hook', async () => {
    const fwd = (row: unknown) => createUsdcBridgeApp({ isBlockedByCircle: async () => false, fetch: (async (u: string) => { urls.push(u); return new Response(JSON.stringify(row)); }) as unknown as typeof fetch });
    const urls: string[] = [];
    const ask = (b: ReturnType<typeof fwd>, over = {}) => b.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'sui', toChain: 'base', amountUsdcMicro: 5_000_000, recipient: '0x1111111111111111111111111111111111111111', forward: true, ...over }) });
    const rows = [{ finalityThreshold: 1000, minimumFee: 0, forwardFee: { low: 1, med: 2, high: 3 } }, { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 52572, med: 52645, high: 53268 } }];
    const j = (await (await ask(fwd(rows))).json()) as any;
    expect(urls[0]).toEndWith('/v2/burn/USDC/fees/8/6?forward=true');
    expect(j.quote).toMatchObject({ forwarded: true, maxFeeMicro: '52645', minReceivedMicro: '4947355', minFinalityThreshold: 2000 });
    expect(j.burn.params.maxFee).toBe('52645');
    expect(j.burn.calls[0].arguments[6]).toContain('0x636374702d666f7277617264');
    // No fee from Circle, or a fee the amount can't cover: refuse. There is no safe guess.
    expect((await ask(fwd([{ finalityThreshold: 2000, minimumFee: 0 }]))).status).toBe(502);
    expect((await ask(fwd(rows), { amountUsdcMicro: 52_645 })).status).toBe(400);
    expect((await ask(fwd(rows), { fromChain: 'base', toChain: 'sui', recipient: OTHER })).status).toBe(400);
  });
  test('POST /quote validates chains, amount and recipient', async () => {
    const h = setup();
    const q = (b: unknown) => h.bridge.request('/quote', { method: 'POST', body: JSON.stringify(b) });
    expect((await q({ fromChain: 'noble', toChain: 'sui', amountUsdcMicro: 1, recipient: OTHER })).status).toBe(400);
    expect((await q({ fromChain: 'sui', toChain: 'sui', amountUsdcMicro: 1, recipient: OTHER })).status).toBe(400);
    expect((await q({ fromChain: 'base', toChain: 'sui', amountUsdcMicro: -1, recipient: OTHER })).status).toBe(400);
    expect((await q({ fromChain: 'base', toChain: 'solana', amountUsdcMicro: 1_000_000, recipient: '0x1234' })).status).toBe(400);
  });
});

describe('POST /quote toward Solana checks the recipient first', () => {
  // A real mainnet wallet and its USDC token account.
  const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const ATA = associatedTokenAddress(WALLET, CCTP_V2.solana.usdc);
  const SYSTEM = '11111111111111111111111111111111';
  const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const quote = async (accounts: unknown[] | Error, recipient = WALLET) => {
    const bridge = createUsdcBridgeApp({
      fetchFees: async () => [{ finalityThreshold: 2000, minimumFee: 0 }],
      solanaRpc: async (_e, method, params) => {
        expect(method).toBe('getMultipleAccounts');
        expect((params as [string[]])[0]).toEqual([WALLET, ATA]);
        if (accounts instanceof Error) throw accounts;
        return { value: accounts };
      },
    });
    const res = await bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'base', toChain: 'solana', amountUsdcMicro: 1_000_000, recipient }) });
    return { status: res.status, j: await res.json() as any };
  };
  test('a wallet gets a burn to its token account, and says whether that account exists', async () => {
    const ready = await quote([{ owner: SYSTEM }, { owner: TOKEN }]);
    expect(ready.status).toBe(200);
    expect(JSON.stringify(ready.j.burn)).toContain(addressToBytes32('solana', ATA).slice(2));
    expect(ready.j.recipientTokenAccount).toEqual({ address: ATA, exists: true });
    const fresh = await quote([null, null]);
    expect(fresh.status).toBe(200);
    expect(fresh.j.recipientTokenAccount).toEqual({ address: ATA, exists: false });
  });
  test('an address owned by a program, such as a token account, is refused', async () => {
    const r = await quote([{ owner: TOKEN }, null]);
    expect(r.status).toBe(400);
    expect(r.j.burn).toBeUndefined();
    expect(r.j.error).toContain('wallet address');
  });
  test('no burn is offered when the recipient cannot be checked', async () => {
    const r = await quote(new Error('rpc down'));
    expect(r.status).toBe(502);
    expect(r.j.burn).toBeUndefined();
  });
  test('a derived token account gets the same clear message', async () => {
    const r = await quote([], ATA);
    expect(r.status).toBe(400);
    expect(r.j.error).toContain('wallet address');
  });
});

describe('a real Sui burn (mainnet CsFYDs4rLdvG1MyRurnGpfyUUqPFMagT7EZM5XpsDDs8: 6,000 USDC, Sui to Base)', () => {
  test('is recognised as native USDC going to Base', () => {
    const real = '0x000000010000000800000006ac1c72ad65b195f3872f2ff04dc4efb2f22ffe93e6a7e0f580dd860e26e898b0f47842a2b5ac4483731927a7500175a9354d2eccd94312aa591ec50b9e8657e600000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d0000000000000000000000000000000000000000000000000000000000000000000007d0000007d0000000013f2e28d163e25042ac7c9543c15675af5aa5d3c27dbc656a67f37f4293a3fdef0000000000000000000000008cff1622c743f28666fe0d2bbd60c57781d60ac20000000000000000000000000000000000000000000000000000000165a0bc008dca2eb378ad09341fb607f4ff72441c6a35116d6af25002c09e92735b03b9f7000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
    expect(checkBurnMessage(decodeCctpMessage(real), 'sui')).toEqual({ ok: true, sourceChain: 'sui', toChain: 'base', receivedMicro: 6_000_000_000n, mintRecipient: '0x8cff1622c743f28666fe0d2bbd60c57781d60ac2' });
  });
});

describe('POST /quote toward an EVM chain asks the USDC contract about the recipient', () => {
  const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const ask = async (answer: boolean | Error) => {
    const bridge = createUsdcBridgeApp({
      fetchFees: async () => [{ finalityThreshold: 2000, minimumFee: 0, forwardFeeMicro: 52_000 }],
      isBlockedByCircle: async (chain, address) => { expect([chain, address]).toEqual(['base', USDC_BASE]); if (answer instanceof Error) throw answer; return answer; },
    });
    const res = await bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'sui', toChain: 'base', forward: true, amountUsdcMicro: 5_000_000, recipient: USDC_BASE }) });
    return { status: res.status, j: await res.json() as any };
  };
  test('a blocked address is refused: USDC burned for it could never be minted', async () => {
    const r = await ask(true);
    expect(r.status).toBe(400);
    expect(r.j.burn).toBeUndefined();
    expect(r.j.error).toContain('cannot receive USDC');
  });
  test('no burn is offered when the contract cannot be asked', async () => {
    const r = await ask(new Error('rpc down'));
    expect(r.status).toBe(502);
    expect(r.j.burn).toBeUndefined();
  });
  test('one server answering is enough, because each refuses some requests from Cloudflare', async () => {
    const ask = async (working: string) => {
      const bridge = createUsdcBridgeApp({ fetchFees: async () => [{ finalityThreshold: 2000, minimumFee: 0, forwardFeeMicro: 52_000 }], fetch: (async (u: string) => new URL(u).hostname === working ? Response.json({ result: '0x' + '0'.repeat(64) }) : new Response('rate limited', { status: 429 })) as unknown as typeof fetch });
      return (await bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'sui', toChain: 'base', forward: true, amountUsdcMicro: 5_000_000, recipient: '0x1111111111111111111111111111111111111111' }) }, {})).status;
    };
    expect(await ask('base.drpc.org')).toBe(200);
    expect(await ask('mainnet.base.org')).toBe(200);
    expect(await ask('nobody.example')).toBe(502);
  });
  test('one "blocked" answer wins over servers that say otherwise', async () => {
    const bridge = createUsdcBridgeApp({ fetchFees: async () => [{ finalityThreshold: 2000, minimumFee: 0, forwardFeeMicro: 52_000 }], fetch: (async (u: string) => Response.json({ result: '0x' + '0'.repeat(63) + (new URL(u).hostname === 'mainnet.base.org' ? '1' : '0') })) as unknown as typeof fetch });
    expect((await bridge.request('/quote', { method: 'POST', body: JSON.stringify({ fromChain: 'sui', toChain: 'base', forward: true, amountUsdcMicro: 5_000_000, recipient: '0x1111111111111111111111111111111111111111' }) }, {})).status).toBe(400);
  });
  test('an ordinary address gets its quote', async () => { expect((await ask(false)).status).toBe(200); });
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
    expect(j.messages[0]).toMatchObject({ toChain: 'sui', mintRecipient: OTHER, receivedMicro: '1600000', valid: true });
  });
  test('rejects bad chain / hash and surfaces Iris failures as 502', async () => {
    const h = setup();
    expect((await h.bridge.request('/status/noble/' + BASE_TX)).status).toBe(400);
    expect((await h.bridge.request('/status/base/0x12')).status).toBe(400);
    const broken = createUsdcBridgeApp({ fetchMessages: async () => { throw new Error('Iris V2 returned HTTP 500'); } });
    expect((await broken.request('/status/base/' + BASE_TX)).status).toBe(502);
  });
  test('checkBurnMessage rejects non-USDC burns and unsupported destinations', () => {
    expect(checkBurnMessage(decodeCctpMessage(burnMessage('base', 1n, 0n, OTHER, { burnToken: '0x' + '99'.repeat(32) })), 'base')).toMatchObject({ ok: false });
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

describe('POST /complete: the receiver mints on Sui with their own wallet', () => {
  test('ignores voucherId and never answers with a voucher', async () => {
    const h = setup();
    const m = burnMessage('base', 1_610_000n, 0n, OTHER);
    h.state.lookup = complete(m);
    h.mintOnChain(m);
    const j = (await (await h.post({ sourceChain: 'base', txHash: BASE_TX, voucherId: 'iv_' + 'ab'.repeat(16) })).json()) as any;
    expect(j).toMatchObject({ ok: true, status: 'minted', mintRecipient: OTHER });
    expect(j).not.toHaveProperty('voucher');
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
    h.state.lookup = { found: false };
    expect((await h.post({ sourceChain: 'base', txHash: BASE_TX })).status).toBe(202);
  });

  test('any amount is ready to mint by the caller; reported minted once received on chain', async () => {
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
