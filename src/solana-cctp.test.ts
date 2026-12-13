import { describe, expect, test } from 'bun:test';
import { base58, base64 } from '@scure/base';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  DEPOSIT_FOR_BURN_DISCRIMINATOR,
  SOL_PROGRAMS,
  SOL_USDC_MINT,
  associatedTokenAddress,
  buildSolanaCctpBurnTx,
  compileLegacyMessage,
  computeUnitLimitIx,
  decodeDepositForBurnData,
  depositForBurnAccounts,
  encodeDepositForBurnData,
  ephemeralKeypair,
  evaluateSolanaCctpBurnTx,
  findProgramAddress,
  isOnCurve,
  parseTransaction,
  serializeTransaction,
  signMessage,
  verifySignature,
  withSignature,
  type Ed25519Pair,
  type Instruction,
} from './solana-cctp.js';

const TMM = SOL_PROGRAMS.tokenMessengerMinterV2;
const MT = SOL_PROGRAMS.messageTransmitterV2;
const TREASURY_SUI = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
const suiB32 = (a: string) => Uint8Array.from(a.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
const BLOCKHASH = base58.encode(new Uint8Array(32).fill(7));

/**
 * Mainnet fixture: tx 2BDK4hHjEyUkbp6jDXbvjdBexRe3CUd7VzG9ApMr4DQitaQurjZ3byyJB6Fam3GTbJqBHfeUF1ahWKtoNApjpwBJ,
 * a real deposit_for_burn on CCTPV2vPZ… (1.000000 USDC, Solana -> Base, Fast), pulled from public Solana RPC 2026-12-13.
 */
const MAINNET = {
  data: '2H9Ja8XuEQY9CA4a7wNYGuf1xzMcLstBxe6QDnSRFys5ZhibeNxAQudDqmVBUSSGYskcCe27BKvNAfpKrY9T2qY4dLoS5kYUUDZtjBN93RN61AcfJ1SJ8Qp647SonmsWXKrX',
  accounts: ['7y5eZqMyAQsBUxhw6nMY4GHsKe6qy1yNc9UpDRUzqjVw', '7y5eZqMyAQsBUxhw6nMY4GHsKe6qy1yNc9UpDRUzqjVw', '45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE',
    'Do95tZwVNDX26eNSvj73CPYsWbm96Wmg6xgn6zqLL8yb', 'CLZNdmibZNypZVQxLTeQTSHdu7UnE3A7a3tjZYoMVg6K', 'W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU',
    'AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W', 'BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM', 'E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux',
    'CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', '4UHmb2d126iLagteMyAZ3hBgt5zmEufqZwrwFvwLDgqk',
    'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC', 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    '11111111111111111111111111111111', '6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd', 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe'],
};

function key(): Ed25519Pair { return ephemeralKeypair(); }

describe('Solana PDAs (pinned to live mainnet accounts)', () => {
  test('CCTP V2 PDAs', () => {
    expect(findProgramAddress(['sender_authority'], TMM)[0]).toBe('45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE');
    expect(findProgramAddress(['message_transmitter'], MT)[0]).toBe('W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU');
    expect(findProgramAddress(['token_messenger'], TMM)[0]).toBe('AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W');
    expect(findProgramAddress(['token_minter'], TMM)[0]).toBe('E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux');
    expect(findProgramAddress(['local_token', base58.decode(SOL_USDC_MINT)], TMM)[0]).toBe('CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1');
    expect(findProgramAddress(['__event_authority'], TMM)[0]).toBe('6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd');
    // remote_token_messenger PDAs exist on mainnet, owned by TokenMessengerMinterV2 (Ethereum 0, Base 6, Sui 8).
    expect(findProgramAddress(['remote_token_messenger', '0'], TMM)[0]).toBe('3EzN2mcmdfSNGXRCAixSpTteK6ywdmFDZZWvkMnznFt9');
    expect(findProgramAddress(['remote_token_messenger', '6'], TMM)[0]).toBe('BwmDYtQ7jFj8ddaTmKa7fz9hyuK9n58mvc8G7DYNcKjM');
    expect(findProgramAddress(['remote_token_messenger', '8'], TMM)[0]).toBe('2i8X8yeW6nwc8sM5TspYpeBrkQLDm16prZRxXgKuGf6w');
    expect(findProgramAddress(['denylist_account', base58.decode(MAINNET.accounts[0])], TMM)[0]).toBe('CLZNdmibZNypZVQxLTeQTSHdu7UnE3A7a3tjZYoMVg6K');
  });
  test('associated token account', () => {
    expect(associatedTokenAddress(MAINNET.accounts[0])).toBe('Do95tZwVNDX26eNSvj73CPYsWbm96Wmg6xgn6zqLL8yb');
  });
  test('PDAs are off curve, real keys are on curve', () => {
    expect(isOnCurve(base58.decode('45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE'))).toBe(false);
    expect(isOnCurve(base58.decode(key().publicKey))).toBe(true);
  });
});

describe('deposit_for_burn encoding (mainnet)', () => {
  test('discriminator = sha256("global:deposit_for_burn")[0..8] and matches mainnet data', () => {
    expect(Buffer.from(DEPOSIT_FOR_BURN_DISCRIMINATOR).toString('hex')).toBe('d73c3d2e723780b0');
    expect(Buffer.from(base58.decode(MAINNET.data).slice(0, 8)).toString('hex')).toBe('d73c3d2e723780b0');
  });
  test('decode + re-encode the mainnet instruction byte-for-byte', () => {
    const raw = base58.decode(MAINNET.data);
    const p = decodeDepositForBurnData(raw)!;
    expect(p.amount).toBe(1_000_000n);
    expect(p.destinationDomain).toBe(6);
    expect(p.minFinalityThreshold).toBe(1000);
    expect(Buffer.from(encodeDepositForBurnData(p))).toEqual(Buffer.from(raw));
  });
  test('our account list equals the mainnet account list', () => {
    const p = decodeDepositForBurnData(base58.decode(MAINNET.data))!;
    const ours = depositForBurnAccounts({ owner: MAINNET.accounts[0], eventRentPayer: MAINNET.accounts[1], messageSentEventData: MAINNET.accounts[11], destinationDomain: p.destinationDomain });
    expect(ours.map((a) => a.pubkey)).toEqual(MAINNET.accounts);
    expect(ours.map((a) => a.name)).toEqual(['owner', 'event_rent_payer', 'sender_authority_pda', 'burn_token_account', 'denylist_account', 'message_transmitter', 'token_messenger', 'remote_token_messenger', 'token_minter', 'local_token', 'burn_token_mint', 'message_sent_event_data', 'message_transmitter_program', 'token_messenger_minter_program', 'token_program', 'system_program', 'event_authority', 'program']);
  });
});

function burn(o: { owner: Ed25519Pair; payer?: Ed25519Pair; amount?: bigint; recipient?: string }) {
  const payer = o.payer ?? o.owner;
  return buildSolanaCctpBurnTx({
    owner: o.owner.publicKey, feePayer: payer.publicKey, eventRentPayer: payer.publicKey, recentBlockhash: BLOCKHASH,
    amountMicro: o.amount ?? 1_610_000n, mintRecipient: suiB32(o.recipient ?? TREASURY_SUI), maxFeeMicro: 387n, minFinalityThreshold: 1000,
  });
}
const signAs = (txB64: string, k: Ed25519Pair) => {
  const tx = base64.decode(txB64);
  return withSignature(tx, k.publicKey, signMessage(k.seed, parseTransaction(tx).message));
};

/** Hand-assembled variants for the policy (owner and event key signed; a third-party payer only with signPayer). */
function custom(o: { owner: Ed25519Pair; payer: Ed25519Pair; extra?: Instruction[]; mutate?: (ix: Instruction) => void; data?: Partial<Parameters<typeof encodeDepositForBurnData>[0]>; skipOwnerSig?: boolean; signPayer?: boolean }) {
  const ev = key();
  const accounts = depositForBurnAccounts({ owner: o.owner.publicKey, eventRentPayer: o.payer.publicKey, messageSentEventData: ev.publicKey, destinationDomain: 8 });
  const ix: Instruction = { programId: TMM, accounts, data: encodeDepositForBurnData({ amount: 1_610_000n, destinationDomain: 8, mintRecipient: suiB32(TREASURY_SUI), destinationCaller: new Uint8Array(32), maxFee: 387n, minFinalityThreshold: 1000, ...o.data }) };
  o.mutate?.(ix);
  const { message, accountKeys, numRequiredSignatures } = compileLegacyMessage(o.payer.publicKey, [computeUnitLimitIx(200_000), ix, ...(o.extra ?? [])], BLOCKHASH);
  const sigs = Array.from({ length: numRequiredSignatures }, () => new Uint8Array(64));
  const put = (k: Ed25519Pair) => { const i = accountKeys.indexOf(k.publicKey); if (i >= 0 && i < numRequiredSignatures) sigs[i] = signMessage(k.seed, message); };
  put(ev); if (!o.skipOwnerSig) put(o.owner);
  if (o.signPayer) put(o.payer);
  return serializeTransaction(sigs, message);
}

describe('buildSolanaCctpBurnTx', () => {
  test('owner pays; pre-signed event key; owner signature completes it', () => {
    const owner = key();
    const b = burn({ owner });
    const p = parseTransaction(base64.decode(b.txBase64));
    expect(p.accountKeys[0]).toBe(owner.publicKey);
    expect(p.header.numRequiredSignatures).toBe(2);
    const ei = p.accountKeys.indexOf(b.messageSentEventData);
    expect(verifySignature(p.signatures[ei], p.message, b.messageSentEventData)).toBe(true);
    expect(evaluateSolanaCctpBurnTx(base64.decode(b.txBase64)).ok).toBe(false); // owner has not signed yet
    const v = evaluateSolanaCctpBurnTx(signAs(b.txBase64, owner), { expectMintRecipient: suiB32(TREASURY_SUI), expectAmountMicro: 1_610_000n });
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.params.amount).toBe(1_610_000n); expect(v.params.destinationDomain).toBe(8); }
  });
});

describe('evaluateSolanaCctpBurnTx (fail-closed, owner pays)', () => {
  const owner = key(), other = key();
  const ok = (tx: Uint8Array) => evaluateSolanaCctpBurnTx(tx);
  test('accepts the canonical owner-paid burn', () => { expect(ok(custom({ owner, payer: owner })).ok).toBe(true); });
  test('rejects any third-party fee payer or event rent payer: Passki never pays Solana fees', () => {
    expect(ok(custom({ owner, payer: other })).ok).toBe(false);
    const signedByBoth = custom({ owner, payer: other, signPayer: true });
    expect(ok(signedByBoth).ok).toBe(false);
  });
  test('rejects a SOL transfer riding along', () => {
    const transfer: Instruction = { programId: SOL_PROGRAMS.system, accounts: [{ pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: other.publicKey, isSigner: false, isWritable: true }], data: Uint8Array.of(2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0) };
    expect(ok(custom({ owner, payer: owner, extra: [transfer] })).ok).toBe(false);
  });
  test('rejects wrong destination domain', () => {
    expect(ok(custom({ owner, payer: owner, data: { destinationDomain: 6 } })).ok).toBe(false);
  });
  test('rejects a wrong mint / tampered account list', () => {
    const fake = key().publicKey;
    expect(ok(custom({ owner, payer: owner, mutate: (ix) => { ix.accounts[10] = { ...ix.accounts[10], pubkey: fake }; } })).ok).toBe(false);
    expect(ok(custom({ owner, payer: owner, mutate: (ix) => { ix.accounts.pop(); } })).ok).toBe(false);
  });
  test('rejects extra instructions, duplicate burns and unknown compute-budget ops', () => {
    const memo: Instruction = { programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: new TextEncoder().encode('hi') };
    expect(ok(custom({ owner, payer: owner, extra: [memo] })).ok).toBe(false);
    const heap: Instruction = { programId: SOL_PROGRAMS.computeBudget, accounts: [], data: Uint8Array.of(1, 0, 0, 1, 0) };
    expect(ok(custom({ owner, payer: owner, extra: [heap] })).ok).toBe(false);
  });
  test('rejects a missing owner signature', () => {
    const r = ok(custom({ owner, payer: owner, skipOwnerSig: true }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/owner/);
  });
  test('rejects bad amounts, fees and destination callers', () => {
    expect(ok(custom({ owner, payer: owner, data: { amount: 50_000n, maxFee: 1n } })).ok).toBe(false);
    expect(ok(custom({ owner, payer: owner, data: { maxFee: 1_610_000n } })).ok).toBe(false);
    expect(ok(custom({ owner, payer: owner, data: { destinationCaller: new Uint8Array(32).fill(1) } })).ok).toBe(false);
  });
  test('rejects a burn that does not match the expected amount or recipient', () => {
    const tx = custom({ owner, payer: owner });
    expect(evaluateSolanaCctpBurnTx(tx, { expectAmountMicro: 1_620_000n }).ok).toBe(false);
    expect(evaluateSolanaCctpBurnTx(tx, { expectMintRecipient: new Uint8Array(32).fill(9) }).ok).toBe(false);
  });
  test('rejects v0 messages', () => {
    const p = parseTransaction(custom({ owner, payer: owner }));
    expect(evaluateSolanaCctpBurnTx(serializeTransaction(p.signatures, Uint8Array.of(0x80, ...p.message))).ok).toBe(false);
  });
  test('no Solana signer can be loaded from a secret', async () => {
    expect(Object.keys(await import('./solana-cctp.js'))).not.toContain('parseSolanaSigner');
  });
});
