import { describe, expect, test } from 'bun:test';
import { base58, base64 } from '@scure/base';
import { createUsdcBridgeApp } from '../cctp-v2.js';
import { buildSolanaCctpBurnTx, ephemeralKeypair, parseTransaction, signMessage, verifySignature, withSignature, type Ed25519Pair } from '../../solana-cctp.js';

const RECIPIENT = '0x' + '22'.repeat(32);
const BLOCKHASH = base58.encode(new Uint8Array(32).fill(3));

function setup() {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const app = createUsdcBridgeApp({
    fetchFees: async () => [{ finalityThreshold: 1000, minimumFee: 1 }, { finalityThreshold: 2000, minimumFee: 0 }],
    solanaRpc: async (_env, method, params) => {
      calls.push({ method, params });
      if (method === 'getLatestBlockhash') return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 123 } };
      if (method === 'sendTransaction') return base58.encode(parseTransaction(base64.decode(params[0] as string)).signatures[0]);
      throw new Error('unexpected ' + method);
    },
  });
  const req = (path: string, body?: unknown) => app.request(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, {});
  return { req, calls };
}
const sign = (tx: Uint8Array, k: Ed25519Pair) => withSignature(tx, k.publicKey, signMessage(k.seed, parseTransaction(tx).message));
const ownerSign = (txB64: string, k: Ed25519Pair) => base64.encode(sign(base64.decode(txB64), k));

describe('GET /chains', () => {
  test('advertises no gasless Solana mode', async () => {
    expect(await (await setup().req('/chains')).json()).not.toHaveProperty('solanaGasless');
  });
});

describe('POST /solana/prepare', () => {
  test('the owner pays; USDC mints to the given Sui address', async () => {
    const owner = ephemeralKeypair();
    const { req, calls } = setup();
    const res = await req('/solana/prepare', { owner: owner.publicKey, amountMicro: '1610000', recipientSui: RECIPIENT });
    expect(res.status).toBe(200);
    const j = await res.json() as Record<string, string>;
    expect(j).not.toHaveProperty('gasless');
    expect(j.feePayer).toBe(owner.publicKey);
    expect(j.eventRentPayer).toBe(owner.publicKey);
    expect(j.amountMicro).toBe('1610000');
    expect(j.recipientSui).toBe(RECIPIENT);
    expect(j.submitUrl).toBe('/api/bridge/usdc/solana/submit');
    expect(calls[0].method).toBe('getLatestBlockhash');
    const p = parseTransaction(base64.decode(j.txBase64));
    expect(p.accountKeys[0]).toBe(owner.publicKey);
    expect(p.recentBlockhash).toBe(BLOCKHASH);
    const ei = p.accountKeys.indexOf(j.messageSentEventData);
    expect(verifySignature(p.signatures[ei], p.message, j.messageSentEventData)).toBe(true);
  });
  test('validates input; voucherId is no longer a way in', async () => {
    const { req } = setup();
    const o = ephemeralKeypair().publicKey;
    expect((await req('/solana/prepare', { owner: 'nope', amountMicro: '1610000', recipientSui: RECIPIENT })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: o })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: o, voucherId: 'iv_' + 'ab'.repeat(16) })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: o, amountMicro: '1610000', recipientSui: '0x12' })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: o, amountMicro: '50000', recipientSui: RECIPIENT })).status).toBe(400);
  });
});

describe('POST /solana/submit', () => {
  test('broadcasts the owner-paid burn as-is and returns the complete call', async () => {
    const owner = ephemeralKeypair();
    const { req, calls } = setup();
    const prep = await (await req('/solana/prepare', { owner: owner.publicKey, amountMicro: '1610000', recipientSui: RECIPIENT })).json() as { txBase64: string };
    const signed = ownerSign(prep.txBase64, owner);
    const res = await req('/solana/submit', { signedTxBase64: signed });
    expect(res.status).toBe(200);
    const j = await res.json() as { signature: string; complete: unknown };
    expect(j).not.toHaveProperty('gasless');
    const send = calls.find((c) => c.method === 'sendTransaction')!;
    expect(send.params[0]).toBe(signed);
    expect(send.params[1]).toEqual({ encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 });
    expect(j.complete).toEqual({ method: 'POST', url: '/api/bridge/usdc/complete', body: { sourceChain: 'solana', txHash: j.signature } });
  });
  test('403 without broadcasting: unsigned, or paid by anyone but the owner', async () => {
    const owner = ephemeralKeypair(), payer = ephemeralKeypair();
    const { req, calls } = setup();
    const prep = await (await req('/solana/prepare', { owner: owner.publicKey, amountMicro: '1610000', recipientSui: RECIPIENT })).json() as { txBase64: string };
    expect((await req('/solana/submit', { signedTxBase64: prep.txBase64 })).status).toBe(403);
    const third = buildSolanaCctpBurnTx({
      owner: owner.publicKey, feePayer: payer.publicKey, eventRentPayer: payer.publicKey, recentBlockhash: BLOCKHASH,
      amountMicro: 1_610_000n, mintRecipient: new Uint8Array(32).fill(0x22), maxFeeMicro: 387n, minFinalityThreshold: 1000,
    });
    const both = sign(sign(base64.decode(third.txBase64), owner), payer);
    expect((await req('/solana/submit', { signedTxBase64: base64.encode(both) })).status).toBe(403);
    expect(calls.filter((c) => c.method === 'sendTransaction').length).toBe(0);
    expect((await req('/solana/submit', { signedTxBase64: '!!' })).status).toBe(400);
  });
});
