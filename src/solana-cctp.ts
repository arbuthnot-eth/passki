/**
 * Solana side of Circle CCTP V2: a dependency-light builder, parser and fail-closed policy for the
 * TokenMessengerMinterV2 \`deposit_for_burn\` transaction (Solana USDC -> native USDC on Sui).
 *
 * Isomorphic (browser, Worker, bun): only @noble/curves (ed25519), @noble/hashes (sha256) and
 * @scure/base (base58), which are already bundled — no @solana/web3.js.
 *
 * Verified against:
 *   - Circle's program source (DepositForBurnContext + DepositForBurnParams, #[event_cpi]):
 *     https://github.com/circlefin/solana-cctp-contracts/blob/master/programs/v2/token-messenger-minter-v2/src/token_messenger_v2/instructions/deposit_for_burn.rs
 *   - Live mainnet deposit_for_burn transactions on CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe (account list,
 *     PDAs and the Anchor discriminator sha256("global:deposit_for_burn")[0..8] are byte-for-byte what we build;
 *     see src/__tests__/solana-cctp.test.ts for the pinned mainnet fixture).
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { base58, base64 } from '@scure/base';

// ── Program ids ───────────────────────────────────────────────────────

export const SOL_PROGRAMS = {
  tokenMessengerMinterV2: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
  messageTransmitterV2: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  associatedToken: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  system: '11111111111111111111111111111111',
  computeBudget: 'ComputeBudget111111111111111111111111111111',
} as const;
export const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SUI_CCTP_DOMAIN = 8;

const enc = new TextEncoder();
const pk = (s: string): Uint8Array => {
  const b = base58.decode(s);
  if (b.length !== 32) throw new Error('Solana public key must be 32 bytes');
  return b;
};
export const isSolanaPubkey = (s: unknown): s is string => {
  if (typeof s !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try { return base58.decode(s).length === 32; } catch { return false; }
};
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ── PDAs ──────────────────────────────────────────────────────────────

/** Is this 32-byte string a valid ed25519 point? (Same test as @solana/web3.js PublicKey.isOnCurve.) */
export function isOnCurve(bytes: Uint8Array): boolean {
  try { ed25519.Point.fromBytes(bytes, true); return true; } catch { return false; }
}

export function createProgramAddress(seeds: Uint8Array[], programId: string): Uint8Array {
  const parts: number[] = [];
  for (const s of seeds) { if (s.length > 32) throw new Error('seed longer than 32 bytes'); parts.push(...s); }
  parts.push(...pk(programId), ...enc.encode('ProgramDerivedAddress'));
  const h = sha256(Uint8Array.from(parts));
  if (isOnCurve(h)) throw new Error('Invalid seeds, address must fall off the curve');
  return h;
}

/** Solana findProgramAddressSync: highest bump in 255..0 whose address is off the ed25519 curve. */
export function findProgramAddress(seeds: Array<Uint8Array | string>, programId: string): [string, number] {
  const raw = seeds.map((s) => typeof s === 'string' ? enc.encode(s) : s);
  for (let bump = 255; bump >= 0; bump--) {
    try { return [base58.encode(createProgramAddress([...raw, Uint8Array.of(bump)], programId)), bump]; } catch { /* on curve, try next */ }
  }
  throw new Error('Unable to find a viable program address bump seed');
}

export const associatedTokenAddress = (owner: string, mint = SOL_USDC_MINT, tokenProgram: string = SOL_PROGRAMS.token) =>
  findProgramAddress([pk(owner), pk(tokenProgram), pk(mint)], SOL_PROGRAMS.associatedToken)[0];

// ── deposit_for_burn ──────────────────────────────────────────────────

/** Anchor discriminator: sha256("global:deposit_for_burn")[0..8]. */
export const DEPOSIT_FOR_BURN_DISCRIMINATOR = sha256(enc.encode('global:deposit_for_burn')).slice(0, 8);

export interface DepositForBurnParams {
  amount: bigint;
  destinationDomain: number;
  /** 32 raw bytes (for Sui: the 0x address, left-padded). */
  mintRecipient: Uint8Array;
  destinationCaller: Uint8Array;
  maxFee: bigint;
  minFinalityThreshold: number;
}

const u64le = (v: bigint) => { const b = new Uint8Array(8); let x = v; for (let i = 0; i < 8; i++, x >>= 8n) b[i] = Number(x & 0xffn); return b; };
const u32le = (v: number) => Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
const readU64 = (b: Uint8Array, o: number) => { let x = 0n; for (let i = 7; i >= 0; i--) x = (x << 8n) | BigInt(b[o + i]); return x; };
const readU32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** discriminator ‖ Borsh(DepositForBurnParams): u64, u32, [u8;32], [u8;32], u64, u32 = 8 + 88 bytes. */
export function encodeDepositForBurnData(p: DepositForBurnParams): Uint8Array {
  if (p.mintRecipient.length !== 32 || p.destinationCaller.length !== 32) throw new Error('mintRecipient and destinationCaller must be 32 bytes');
  if (p.amount <= 0n || p.amount >= 1n << 64n || p.maxFee < 0n || p.maxFee >= 1n << 64n) throw new Error('amount / maxFee out of u64 range');
  const out = new Uint8Array(96);
  out.set(DEPOSIT_FOR_BURN_DISCRIMINATOR, 0);
  out.set(u64le(p.amount), 8);
  out.set(u32le(p.destinationDomain), 16);
  out.set(p.mintRecipient, 20);
  out.set(p.destinationCaller, 52);
  out.set(u64le(p.maxFee), 84);
  out.set(u32le(p.minFinalityThreshold), 92);
  return out;
}

export function decodeDepositForBurnData(d: Uint8Array): DepositForBurnParams | null {
  if (d.length !== 96 || !eq(d.slice(0, 8), DEPOSIT_FOR_BURN_DISCRIMINATOR)) return null;
  return {
    amount: readU64(d, 8), destinationDomain: readU32(d, 16), mintRecipient: d.slice(20, 52),
    destinationCaller: d.slice(52, 84), maxFee: readU64(d, 84), minFinalityThreshold: readU32(d, 92),
  };
}

export interface AccountMeta { name: string; pubkey: string; isSigner: boolean; isWritable: boolean }

/** DepositForBurnContext in declaration order, then the two #[event_cpi] accounts. */
export function depositForBurnAccounts(p: { owner: string; eventRentPayer: string; messageSentEventData: string; destinationDomain: number; burnTokenAccount?: string }): AccountMeta[] {
  const tmm = SOL_PROGRAMS.tokenMessengerMinterV2;
  const mt = SOL_PROGRAMS.messageTransmitterV2;
  const a = (name: string, pubkey: string, isSigner = false, isWritable = false): AccountMeta => ({ name, pubkey, isSigner, isWritable });
  return [
    a('owner', p.owner, true, false),
    a('event_rent_payer', p.eventRentPayer, true, true),
    a('sender_authority_pda', findProgramAddress(['sender_authority'], tmm)[0]),
    a('burn_token_account', p.burnTokenAccount ?? associatedTokenAddress(p.owner), false, true),
    a('denylist_account', findProgramAddress(['denylist_account', pk(p.owner)], tmm)[0]),
    a('message_transmitter', findProgramAddress(['message_transmitter'], mt)[0], false, true),
    a('token_messenger', findProgramAddress(['token_messenger'], tmm)[0]),
    a('remote_token_messenger', findProgramAddress(['remote_token_messenger', String(p.destinationDomain)], tmm)[0]),
    a('token_minter', findProgramAddress(['token_minter'], tmm)[0]),
    a('local_token', findProgramAddress(['local_token', pk(SOL_USDC_MINT)], tmm)[0], false, true),
    a('burn_token_mint', SOL_USDC_MINT, false, true),
    a('message_sent_event_data', p.messageSentEventData, true, true),
    a('message_transmitter_program', mt),
    a('token_messenger_minter_program', tmm),
    a('token_program', SOL_PROGRAMS.token),
    a('system_program', SOL_PROGRAMS.system),
    a('event_authority', findProgramAddress(['__event_authority'], tmm)[0]),
    a('program', tmm),
  ];
}

// ── Legacy transaction wire format ────────────────────────────────────

export interface Instruction { programId: string; accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>; data: Uint8Array }

function shortvec(n: number): number[] {
  const out: number[] = [];
  let x = n;
  for (;;) { const b = x & 0x7f; x >>= 7; if (!x) { out.push(b); return out; } out.push(b | 0x80); }
}
function readShortvec(b: Uint8Array, o: number): [number, number] {
  let n = 0, size = 0;
  for (;;) {
    if (o + size >= b.length || size > 2) throw new Error('bad compact-u16');
    const x = b[o + size]; n |= (x & 0x7f) << (7 * size); size++;
    if (!(x & 0x80)) return [n, size];
  }
}

export const computeUnitLimitIx = (units: number): Instruction => ({ programId: SOL_PROGRAMS.computeBudget, accounts: [], data: Uint8Array.of(2, ...u32le(units)) });
export const computeUnitPriceIx = (microLamports: bigint): Instruction => ({ programId: SOL_PROGRAMS.computeBudget, accounts: [], data: Uint8Array.of(3, ...u64le(microLamports)) });

/** Compile a legacy message: fee payer first, then writable signers, readonly signers, writable, readonly. */
export function compileLegacyMessage(feePayer: string, ixs: Instruction[], recentBlockhash: string): { message: Uint8Array; accountKeys: string[]; numRequiredSignatures: number } {
  const metas = new Map<string, { s: boolean; w: boolean; order: number }>();
  let order = 0;
  const add = (k: string, s: boolean, w: boolean) => { const m = metas.get(k); if (m) { m.s ||= s; m.w ||= w; } else metas.set(k, { s, w, order: order++ }); };
  add(feePayer, true, true);
  for (const ix of ixs) { for (const a of ix.accounts) add(a.pubkey, a.isSigner, a.isWritable); add(ix.programId, false, false); }
  const all = [...metas.entries()].filter(([k]) => k !== feePayer).sort((a, b) => a[1].order - b[1].order);
  const group = (s: boolean, w: boolean) => all.filter(([, m]) => m.s === s && m.w === w).map(([k]) => k);
  const keys = [feePayer, ...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const numReq = 1 + group(true, true).length + group(true, false).length;
  const roSigned = group(true, false).length;
  const roUnsigned = group(false, false).length;
  const idx = (k: string) => keys.indexOf(k);
  const bytes: number[] = [numReq, roSigned, roUnsigned, ...shortvec(keys.length)];
  for (const k of keys) bytes.push(...pk(k));
  bytes.push(...pk(recentBlockhash));
  bytes.push(...shortvec(ixs.length));
  for (const ix of ixs) {
    bytes.push(idx(ix.programId), ...shortvec(ix.accounts.length), ...ix.accounts.map((a) => idx(a.pubkey)), ...shortvec(ix.data.length), ...ix.data);
  }
  return { message: Uint8Array.from(bytes), accountKeys: keys, numRequiredSignatures: numReq };
}

export function serializeTransaction(signatures: Uint8Array[], message: Uint8Array): Uint8Array {
  const out = [...shortvec(signatures.length)];
  for (const s of signatures) { if (s.length !== 64) throw new Error('signature must be 64 bytes'); out.push(...s); }
  out.push(...message);
  return Uint8Array.from(out);
}

export interface ParsedTransaction {
  signatures: Uint8Array[];
  message: Uint8Array;
  header: { numRequiredSignatures: number; numReadonlySigned: number; numReadonlyUnsigned: number };
  accountKeys: string[];
  recentBlockhash: string;
  instructions: Array<{ programIdIndex: number; accountIndexes: number[]; data: Uint8Array }>;
}

/** Strict legacy-transaction parser (versioned / v0 messages are rejected). */
export function parseTransaction(tx: Uint8Array): ParsedTransaction {
  let o = 0;
  const [nSig, a] = readShortvec(tx, o); o += a;
  if (nSig < 1 || nSig > 8) throw new Error('bad signature count');
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < nSig; i++) { if (o + 64 > tx.length) throw new Error('truncated'); signatures.push(tx.slice(o, o + 64)); o += 64; }
  const message = tx.slice(o);
  let m = 0;
  if (message.length < 3) throw new Error('truncated');
  if (message[0] & 0x80) throw new Error('versioned transactions are not accepted');
  const header = { numRequiredSignatures: message[0], numReadonlySigned: message[1], numReadonlyUnsigned: message[2] };
  m = 3;
  const [nKeys, b] = readShortvec(message, m); m += b;
  const accountKeys: string[] = [];
  for (let i = 0; i < nKeys; i++) { if (m + 32 > message.length) throw new Error('truncated'); accountKeys.push(base58.encode(message.slice(m, m + 32))); m += 32; }
  if (m + 32 > message.length) throw new Error('truncated');
  const recentBlockhash = base58.encode(message.slice(m, m + 32)); m += 32;
  const [nIx, c] = readShortvec(message, m); m += c;
  const instructions: ParsedTransaction['instructions'] = [];
  for (let i = 0; i < nIx; i++) {
    if (m >= message.length) throw new Error('truncated');
    const programIdIndex = message[m++];
    const [nAcc, d] = readShortvec(message, m); m += d;
    if (m + nAcc > message.length) throw new Error('truncated');
    const accountIndexes = Array.from(message.slice(m, m + nAcc)); m += nAcc;
    const [nData, e] = readShortvec(message, m); m += e;
    if (m + nData > message.length) throw new Error('truncated');
    instructions.push({ programIdIndex, accountIndexes, data: message.slice(m, m + nData) }); m += nData;
  }
  if (m !== message.length) throw new Error('trailing bytes in message');
  if (header.numRequiredSignatures !== nSig) throw new Error('signature count does not match the message header');
  if (header.numRequiredSignatures > nKeys || header.numReadonlySigned >= header.numRequiredSignatures || header.numRequiredSignatures + header.numReadonlyUnsigned > nKeys) throw new Error('bad message header');
  if (new Set(accountKeys).size !== accountKeys.length) throw new Error('duplicate account keys');
  for (const ix of instructions) {
    if (ix.programIdIndex >= nKeys || ix.accountIndexes.some((x) => x >= nKeys)) throw new Error('account index out of range');
  }
  return { signatures, message, header, accountKeys, recentBlockhash, instructions };
}

export const isWritableIndex = (p: ParsedTransaction, i: number) => {
  const { numRequiredSignatures: s, numReadonlySigned: rs, numReadonlyUnsigned: ru } = p.header;
  return i < s ? i < s - rs : i < p.accountKeys.length - ru;
};
export const isSignerIndex = (p: ParsedTransaction, i: number) => i < p.header.numRequiredSignatures;

// ── Keys ──────────────────────────────────────────────────────────────

export interface Ed25519Pair { seed: Uint8Array; publicKey: string }

export function ephemeralKeypair(): Ed25519Pair {
  const seed = ed25519.utils.randomSecretKey();
  return { seed, publicKey: base58.encode(ed25519.getPublicKey(seed)) };
}

/**
 * Parse a Solana signer from an env secret. Accepts a base58 64-byte keypair (Phantom export), a JSON byte array
 * (solana-keygen file, 64 or 32 bytes), or a 32-byte seed / 64-byte keypair as hex or base64. Returns null on garbage;
 * a 64-byte keypair whose public half does not match its seed is rejected.
 */
export function parseSolanaSigner(raw: unknown): Ed25519Pair | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const cands: Uint8Array[] = [];
  if (s.startsWith('[')) { try { const a = JSON.parse(s) as unknown; if (Array.isArray(a) && a.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) cands.push(Uint8Array.from(a as number[])); } catch { /* not json */ } }
  else {
    const hex = s.replace(/^0x/, '');
    if (/^[0-9a-fA-F]+$/.test(hex) && (hex.length === 64 || hex.length === 128)) cands.push(Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
    if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(s)) { try { cands.push(base58.decode(s)); } catch { /* not base58 */ } }
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(s)) { try { cands.push(base64.decode(s)); } catch { /* not base64 */ } }
  }
  for (const b of cands) {
    if (b.length !== 32 && b.length !== 64) continue;
    const seed = b.slice(0, 32);
    const pub = ed25519.getPublicKey(seed);
    if (b.length === 64 && !eq(pub, b.slice(32))) continue;
    return { seed, publicKey: base58.encode(pub) };
  }
  return null;
}

export const signMessage = (seed: Uint8Array, message: Uint8Array) => ed25519.sign(message, seed);
export const verifySignature = (sig: Uint8Array, message: Uint8Array, pubkey: string) => {
  try { return ed25519.verify(sig, message, pk(pubkey)); } catch { return false; }
};

/** Put a signature into the slot of \`signer\` (must be one of the first numRequiredSignatures keys). */
export function withSignature(tx: Uint8Array, signer: string, sig: Uint8Array): Uint8Array {
  const p = parseTransaction(tx);
  const i = p.accountKeys.indexOf(signer);
  if (i < 0 || i >= p.header.numRequiredSignatures) throw new Error('not a signer of this transaction');
  const sigs = p.signatures.slice(); sigs[i] = sig;
  return serializeTransaction(sigs, p.message);
}

export const txSignature = (tx: Uint8Array) => base58.encode(parseTransaction(tx).signatures[0]);

// ── Build ─────────────────────────────────────────────────────────────

export const DEFAULT_CU_LIMIT = 100_000; // mainnet simulation of this burn: ~42k CU
export const DEFAULT_CU_PRICE_MICROLAMPORTS = 20_000n;
export const MAX_CU_LIMIT = 400_000;
export const MAX_CU_PRICE_MICROLAMPORTS = 1_000_000n;

export interface SolanaCctpBurnBuild {
  txBase64: string;
  feePayer: string;
  eventRentPayer: string;
  messageSentEventData: string;
  burnTokenAccount: string;
  accountKeys: string[];
}

/**
 * Build the unsigned-by-owner deposit_for_burn transaction. The ephemeral message_sent_event_data key is
 * generated here and pre-signs its slot; the owner (and, when sponsored, the fee payer) sign afterwards.
 */
export function buildSolanaCctpBurnTx(p: {
  owner: string; feePayer: string; eventRentPayer: string; recentBlockhash: string;
  amountMicro: bigint; mintRecipient: Uint8Array; maxFeeMicro: bigint; minFinalityThreshold: number;
  destinationDomain?: number; computeUnitLimit?: number; computeUnitPriceMicroLamports?: bigint;
  eventKey?: Ed25519Pair;
}): SolanaCctpBurnBuild {
  const eventKey = p.eventKey ?? ephemeralKeypair();
  const destinationDomain = p.destinationDomain ?? SUI_CCTP_DOMAIN;
  const accounts = depositForBurnAccounts({ owner: p.owner, eventRentPayer: p.eventRentPayer, messageSentEventData: eventKey.publicKey, destinationDomain });
  const data = encodeDepositForBurnData({
    amount: p.amountMicro, destinationDomain, mintRecipient: p.mintRecipient, destinationCaller: new Uint8Array(32),
    maxFee: p.maxFeeMicro, minFinalityThreshold: p.minFinalityThreshold,
  });
  const ixs: Instruction[] = [
    computeUnitLimitIx(p.computeUnitLimit ?? DEFAULT_CU_LIMIT),
    computeUnitPriceIx(p.computeUnitPriceMicroLamports ?? DEFAULT_CU_PRICE_MICROLAMPORTS),
    { programId: SOL_PROGRAMS.tokenMessengerMinterV2, accounts, data },
  ];
  const { message, accountKeys, numRequiredSignatures } = compileLegacyMessage(p.feePayer, ixs, p.recentBlockhash);
  const sigs = Array.from({ length: numRequiredSignatures }, () => new Uint8Array(64));
  sigs[accountKeys.indexOf(eventKey.publicKey)] = signMessage(eventKey.seed, message);
  return {
    txBase64: base64.encode(serializeTransaction(sigs, message)),
    feePayer: p.feePayer, eventRentPayer: p.eventRentPayer, messageSentEventData: eventKey.publicKey,
    burnTokenAccount: accounts[3].pubkey, accountKeys,
  };
}

// ── Fail-closed policy ────────────────────────────────────────────────

export const MIN_BURN_MICRO = 100_000n; // $0.10
export const MAX_BURN_MICRO = 1_000_000_000_000n; // $1,000,000 sanity ceiling

export interface SolanaCctpPolicyOk {
  ok: true;
  parsed: ParsedTransaction;
  owner: string;
  feePayer: string;
  eventRentPayer: string;
  messageSentEventData: string;
  params: DepositForBurnParams;
  /** True when the fee payer is the sponsor (its signature slot is still empty and must be co-signed). */
  sponsored: boolean;
}
export type SolanaCctpPolicyResult = SolanaCctpPolicyOk | { ok: false; error: string };

/**
 * Decide whether a submitted Solana transaction is exactly one CCTP V2 USDC burn to Sui that Passki may
 * broadcast (and, when sponsorPubkey is given and is the fee payer, co-sign). Anything else is rejected.
 */
export function evaluateSolanaCctpSponsorTx(txBytes: Uint8Array, opts: { sponsorPubkey?: string | null; expectMintRecipient?: Uint8Array; expectAmountMicro?: bigint } = {}): SolanaCctpPolicyResult {
  const no = (error: string): SolanaCctpPolicyResult => ({ ok: false, error });
  let p: ParsedTransaction;
  try { p = parseTransaction(txBytes); } catch (e) { return no('Unparseable transaction: ' + (e instanceof Error ? e.message : String(e))); }
  const sponsor = opts.sponsorPubkey ?? null;
  const prog = (ix: ParsedTransaction['instructions'][number]) => p.accountKeys[ix.programIdIndex];

  let burnIx: ParsedTransaction['instructions'][number] | null = null;
  let cuLimitSeen = 0, cuPriceSeen = 0;
  for (const ix of p.instructions) {
    const id = prog(ix);
    if (id === SOL_PROGRAMS.computeBudget) {
      if (ix.accountIndexes.length) return no('ComputeBudget instruction must not take accounts');
      if (ix.data[0] === 2 && ix.data.length === 5) { cuLimitSeen++; if (readU32(ix.data, 1) > MAX_CU_LIMIT) return no('Compute unit limit too high'); continue; }
      if (ix.data[0] === 3 && ix.data.length === 9) { cuPriceSeen++; if (readU64(ix.data, 1) > MAX_CU_PRICE_MICROLAMPORTS) return no('Compute unit price too high'); continue; }
      return no('Only SetComputeUnitLimit / SetComputeUnitPrice are allowed');
    }
    if (id === SOL_PROGRAMS.tokenMessengerMinterV2) {
      if (burnIx) return no('Exactly one deposit_for_burn is allowed');
      burnIx = ix; continue;
    }
    return no('Instruction for program ' + id + ' is not allowed');
  }
  if (cuLimitSeen > 1 || cuPriceSeen > 1) return no('Duplicate ComputeBudget instruction');
  if (!burnIx) return no('No deposit_for_burn instruction');
  const params = decodeDepositForBurnData(burnIx.data);
  if (!params) return no('Instruction is not deposit_for_burn');
  if (params.destinationDomain !== SUI_CCTP_DOMAIN) return no('Destination domain must be Sui (8)');
  if (params.amount < MIN_BURN_MICRO || params.amount > MAX_BURN_MICRO) return no('Burn amount out of bounds');
  if (params.maxFee >= params.amount) return no('max_fee must be below amount');
  if (!params.destinationCaller.every((x) => x === 0)) return no('destination_caller must be empty (anyone may mint on Sui)');
  if (params.mintRecipient.every((x) => x === 0)) return no('mint_recipient is empty');
  if (params.minFinalityThreshold !== 1000 && params.minFinalityThreshold !== 2000) return no('min_finality_threshold must be 1000 or 2000');
  if (opts.expectMintRecipient && !eq(params.mintRecipient, opts.expectMintRecipient)) return no('Burn does not mint to the expected Sui recipient');
  if (opts.expectAmountMicro !== undefined && params.amount !== opts.expectAmountMicro) return no('Burn amount does not match the voucher');

  if (burnIx.accountIndexes.length !== 18) return no('deposit_for_burn must list exactly 18 accounts');
  const at = (i: number) => p.accountKeys[burnIx!.accountIndexes[i]];
  const owner = at(0), eventRentPayer = at(1), messageSentEventData = at(11);
  const expected = depositForBurnAccounts({ owner, eventRentPayer, messageSentEventData, destinationDomain: SUI_CCTP_DOMAIN });
  for (let i = 0; i < 18; i++) {
    const k = at(i);
    if (k !== expected[i].pubkey) return no('Account ' + expected[i].name + ' does not match the CCTP V2 layout');
    const gi = burnIx.accountIndexes[i];
    if (expected[i].isSigner && !isSignerIndex(p, gi)) return no(expected[i].name + ' must sign');
    if (expected[i].isWritable && !isWritableIndex(p, gi)) return no(expected[i].name + ' must be writable');
  }
  if (expected[10].pubkey !== SOL_USDC_MINT) return no('Burn mint must be native USDC');
  const feePayer = p.accountKeys[0];
  if (messageSentEventData === owner || messageSentEventData === feePayer) return no('message_sent_event_data must be a fresh key');

  // Signers must be exactly { fee payer, owner, event rent payer, message_sent_event_data }.
  const allowedSigners = new Set([feePayer, owner, eventRentPayer, messageSentEventData]);
  for (let i = 0; i < p.header.numRequiredSignatures; i++) if (!allowedSigners.has(p.accountKeys[i])) return no('Unexpected signer ' + p.accountKeys[i]);

  let sponsored = false;
  if (sponsor && feePayer === sponsor) {
    sponsored = true;
    if (eventRentPayer !== sponsor) return no('Sponsored burns must use the sponsor as event_rent_payer');
    if (owner === sponsor) return no('Sponsor cannot be the burn owner');
    if (at(3) === sponsor || at(3) === associatedTokenAddress(sponsor)) return no('Sponsor token account cannot be burned');
    // The sponsor may appear only as the fee payer (index 0): nowhere else in any instruction but event_rent_payer.
    for (const ix of p.instructions) ix.accountIndexes.forEach((gi, j) => {
      if (gi === 0 && !(ix === burnIx && j === 1)) sponsored = false;
    });
    if (!sponsored) return no('Sponsor key appears in an unexpected position');
  } else {
    if (sponsor && p.accountKeys.includes(sponsor)) return no('Sponsor key may only appear as the fee payer');
    if (feePayer !== owner || eventRentPayer !== owner) return no('Unsponsored burns must be paid by the owner (fee payer and event_rent_payer)');
  }

  // Every signature except the sponsor's (still empty) must be present and valid over the message bytes.
  for (let i = 0; i < p.header.numRequiredSignatures; i++) {
    const k = p.accountKeys[i];
    if (sponsored && k === sponsor) {
      if (!p.signatures[i].every((x) => x === 0) && !verifySignature(p.signatures[i], p.message, k)) return no('Bad sponsor signature slot');
      continue;
    }
    if (!verifySignature(p.signatures[i], p.message, k)) return no('Missing or invalid signature for ' + (k === owner ? 'owner' : k === messageSentEventData ? 'message_sent_event_data' : k));
  }
  return { ok: true, parsed: p, owner, feePayer, eventRentPayer, messageSentEventData, params, sponsored };
}
