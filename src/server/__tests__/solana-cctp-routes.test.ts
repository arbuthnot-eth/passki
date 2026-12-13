import { describe, expect, test } from 'bun:test';
import { base58, base64 } from '@scure/base';
import { createUsdcBridgeApp, type BridgeEnv } from '../cctp-v2.js';
import { ephemeralKeypair, parseTransaction, signMessage, verifySignature, withSignature, type Ed25519Pair } from '../../solana-cctp.js';
import { voucherBurnAmountMicro } from '../../cctp-v2.js';
import type { SponsorVoucher } from '../ika-voucher-store.js';

const TREASURY = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
const VID = 'iv_' + 'ab'.repeat(16);
const BLOCKHASH = base58.encode(new Uint8Array(32).fill(3));

function voucher(over: Partial<SponsorVoucher> = {}): SponsorVoucher {
  return {
    voucherId: VID, sponsorAddress: null, recipientAddress: '0x' + '11'.repeat(32), curve: 'ed25519', usdcPriceMicro: 1_600_000, usdcPaidMicro: 0,
    paymentRail: null, paymentRef: null, payTo: TREASURY, maxIkaMist: '0', maxSuiMist: '0', createdAt: 0, payBy: Date.now() + 60_000,
    expiresAt: Date.now() + 60_000, fundedAt: null, redeemedAt: null, redeemDigest: null, status: 'pending', sourceChain: 'solana', ...over,
  } as SponsorVoucher;
}

function setup(o: { sponsor?: Ed25519Pair; v?: SponsorVoucher | null } = {}) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const app = createUsdcBridgeApp({
    treasury: TREASURY,
    fetchFees: async () => [{ finalityThreshold: 1000, minimumFee: 1 }, { finalityThreshold: 2000, minimumFee: 0 }],
    voucherBackend: () => ({ get: async () => (o.v === undefined ? voucher() : o.v), fund: async () => ({ ok: false, error: 'n/a', code: 'bad_state' }) as never }),
    solanaRpc: async (_env, method, params) => {
      calls.push({ method, params });
      if (method === 'getLatestBlockhash') return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 123 } };
      if (method === 'sendTransaction') return base58.encode(parseTransaction(base64.decode(params[0] as string)).signatures[0]);
      throw new Error('unexpected ' + method);
    },
  });
  const env: BridgeEnv = o.sponsor ? { SOLANA_SPONSOR_KEY: JSON.stringify([...o.sponsor.seed, ...base58.decode(o.sponsor.publicKey)]) } : {};
  const req = (path: string, body?: unknown) => app.request(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, env);
  return { req, calls };
}
const ownerSign = (txB64: string, k: Ed25519Pair) => {
  const tx = base64.decode(txB64);
  return base64.encode(withSignature(tx, k.publicKey, signMessage(k.seed, parseTransaction(tx).message)));
};

describe('GET /chains solanaGasless', () => {
  test('false without SOLANA_SPONSOR_KEY, true with it', async () => {
    expect((await (await setup().req('/chains')).json() as { solanaGasless: boolean }).solanaGasless).toBe(false);
    expect((await (await setup({ sponsor: ephemeralKeypair() }).req('/chains')).json() as { solanaGasless: boolean }).solanaGasless).toBe(true);
  });
});

describe('POST /solana/prepare', () => {
  test('fallback (no sponsor key): owner pays, exact voucher amount, treasury recipient', async () => {
    const owner = ephemeralKeypair();
    const { req, calls } = setup();
    const res = await req('/solana/prepare', { owner: owner.publicKey, voucherId: VID });
    expect(res.status).toBe(200);
    const j = await res.json() as Record<string, string | boolean>;
    expect(j.gasless).toBe(false);
    expect(j.feePayer).toBe(owner.publicKey);
    expect(j.amountMicro).toBe(voucherBurnAmountMicro(1_600_000n).toString());
    expect(j.usdcAmount).toBe('1.610000');
    expect(j.recipientSui).toBe(TREASURY);
    expect(j.submitUrl).toBe('/api/bridge/usdc/solana/submit');
    expect(calls[0].method).toBe('getLatestBlockhash');
    const p = parseTransaction(base64.decode(j.txBase64 as string));
    expect(p.accountKeys[0]).toBe(owner.publicKey);
    expect(p.recentBlockhash).toBe(BLOCKHASH);
    const ei = p.accountKeys.indexOf(j.messageSentEventData as string);
    expect(verifySignature(p.signatures[ei], p.message, j.messageSentEventData as string)).toBe(true);
  });
  test('gasless with a sponsor key and a voucher', async () => {
    const owner = ephemeralKeypair(), sponsor = ephemeralKeypair();
    const j = await (await setup({ sponsor }).req('/solana/prepare', { owner: owner.publicKey, voucherId: VID })).json() as Record<string, unknown>;
    expect(j.gasless).toBe(true);
    expect(j.feePayer).toBe(sponsor.publicKey);
    expect(j.eventRentPayer).toBe(sponsor.publicKey);
    expect(JSON.stringify(j)).not.toContain(base58.encode(sponsor.seed));
  });
  test('non-voucher burns are never sponsored', async () => {
    const owner = ephemeralKeypair(), sponsor = ephemeralKeypair();
    const res = await setup({ sponsor }).req('/solana/prepare', { owner: owner.publicKey, amountMicro: '1610000', recipientSui: TREASURY });
    expect(res.status).toBe(200);
    const j = await res.json() as Record<string, unknown>;
    expect(j.gasless).toBe(false);
    expect(j.feePayer).toBe(owner.publicKey);
    expect(j.amountMicro).toBe('1610000');
  });
  test('validates input', async () => {
    const { req } = setup();
    expect((await req('/solana/prepare', { owner: 'nope', voucherId: VID })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: ephemeralKeypair().publicKey })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: ephemeralKeypair().publicKey, amountMicro: '1610000', recipientSui: '0x12' })).status).toBe(400);
    expect((await req('/solana/prepare', { owner: ephemeralKeypair().publicKey, voucherId: VID, recipientSui: '0x' + '22'.repeat(32) })).status).toBe(400);
    expect((await setup({ v: voucher({ status: 'funded' }) }).req('/solana/prepare', { owner: ephemeralKeypair().publicKey, voucherId: VID })).status).toBe(409);
    expect((await setup({ v: null }).req('/solana/prepare', { owner: ephemeralKeypair().publicKey, voucherId: VID })).status).toBe(404);
  });
});

describe('POST /solana/submit', () => {
  test('gasless: policy passes, sponsor co-signs, broadcasts, returns the complete call', async () => {
    const owner = ephemeralKeypair(), sponsor = ephemeralKeypair();
    const { req, calls } = setup({ sponsor });
    const prep = await (await req('/solana/prepare', { owner: owner.publicKey, voucherId: VID })).json() as { txBase64: string };
    const res = await req('/solana/submit', { signedTxBase64: ownerSign(prep.txBase64, owner), voucherId: VID });
    expect(res.status).toBe(200);
    const j = await res.json() as { signature: string; gasless: boolean; complete: { url: string; body: Record<string, string> } };
    expect(j.gasless).toBe(true);
    const send = calls.find((c) => c.method === 'sendTransaction')!;
    expect(send.params[1]).toEqual({ encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 });
    const sent = parseTransaction(base64.decode(send.params[0] as string));
    sent.signatures.forEach((s, i) => expect(verifySignature(s, sent.message, sent.accountKeys[i])).toBe(true));
    expect(sent.accountKeys[0]).toBe(sponsor.publicKey);
    expect(j.signature).toBe(base58.encode(sent.signatures[0]));
    expect(j.complete).toEqual({ method: 'POST', url: '/api/bridge/usdc/complete', body: { sourceChain: 'solana', txHash: j.signature, voucherId: VID } } as never);
  });
  test('fallback: broadcasts the owner-paid burn as-is', async () => {
    const owner = ephemeralKeypair();
    const { req, calls } = setup();
    const prep = await (await req('/solana/prepare', { owner: owner.publicKey, voucherId: VID })).json() as { txBase64: string };
    const signed = ownerSign(prep.txBase64, owner);
    const res = await req('/solana/submit', { signedTxBase64: signed, voucherId: VID });
    expect(res.status).toBe(200);
    expect((await res.json() as { gasless: boolean }).gasless).toBe(false);
    expect(calls.find((c) => c.method === 'sendTransaction')!.params[0]).toBe(signed);
  });
  test('403 before signing anything: missing owner sig, voucher mismatch, unsponsored voucherless gasless', async () => {
    const owner = ephemeralKeypair(), sponsor = ephemeralKeypair();
    const { req, calls } = setup({ sponsor });
    const prep = await (await req('/solana/prepare', { owner: owner.publicKey, voucherId: VID })).json() as { txBase64: string };
    expect((await req('/solana/submit', { signedTxBase64: prep.txBase64, voucherId: VID })).status).toBe(403);
    // A burn made for a different price cannot pay this voucher.
    const other = setup({ sponsor, v: voucher({ usdcPriceMicro: 1_610_000 }) });
    expect((await other.req('/solana/submit', { signedTxBase64: ownerSign(prep.txBase64, owner), voucherId: VID })).status).toBe(403);
    // Sponsored tx without a voucher is refused (Passki only pays SOL for voucher burns).
    expect((await req('/solana/submit', { signedTxBase64: ownerSign(prep.txBase64, owner) })).status).toBe(403);
    expect(calls.filter((c) => c.method === 'sendTransaction').length).toBe(0);
    expect((await req('/solana/submit', { signedTxBase64: '!!' })).status).toBe(400);
  });
});
