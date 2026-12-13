/**
 * withdrawSolUltron: move USDC off ultron's IKA-native Solana address (sol@ultron, an ed25519 dWallet) to any
 * Solana wallet.
 *
 * sol@ultron = GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW is the public key inside ultron's ed25519 dWallet
 * (0x1a5e6b22…a3a7, DWalletCap owned by ultron 0x9872…b285f7). No raw key exists for it: every signature is a
 * 2PC-MPC IKA signature (EdDSA, Hash.SHA512 — i.e. plain Ed25519 over the raw Solana message bytes), requested and
 * paid (IKA + SUI) by ultron's Sui key from the UltronSigningAgent Durable Object.
 *
 * Flow (POST /api/cache/withdraw-sol-ultron):
 *   1. read sol@ultron's USDC + SOL, resolve the amount ("all" or exact micro-USDC)
 *   2. build CreateIdempotent(recipient USDC ATA) + TransferChecked and simulate it on Solana — any failure stops
 *      here, before a single IKA is spent
 *   3. dryRun → return the simulation
 *   4. make sure ultron holds the IKA + SUI one presign + sign needs (Cetus SUI → IKA top-up if short)
 *   5. presign first, then fetch a fresh blockhash, build, sign (Solana blockhashes live ~60 s)
 *   6. verify the 64-byte signature against sol@ultron's pubkey, attach, sendTransaction, confirm
 *
 * Pure builders + the orchestrator are dependency-injected so they are unit tested without a network.
 */

import { ed25519 } from '@noble/curves/ed25519.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { fromBase64 } from '@mysten/sui/utils';
import { base58 } from '@scure/base';
import {
  SOL_PROGRAMS, SOL_USDC_MINT, associatedTokenAddress, compileLegacyMessage, serializeTransaction,
  isSolanaPubkey, computeUnitLimitIx, computeUnitPriceIx, type Instruction,
} from '../solana-cctp.js';
import { constantTimeEqual } from './ultron-key.js';

/**
 * Build-time client for ultron's Sui txs: the same GraphQL client, minus its own resolveTransactionPlugin.
 *
 * SuiGraphQLClient resolves a tx by asking the server to simulate it and decoding the server's re-encoded
 * TransactionData. Mainnet now returns an expiration variant (index 3) that @mysten/sui 2.16's BCS doesn't know,
 * so tx.build() dies with "Unknown value 3 for enum TransactionExpiration" (graphql/core.mjs resolveTransactionData).
 * Hiding the plugin makes Transaction#build fall back to the SDK's generic core resolver, which resolves objects,
 * gas price and budget locally via the same client's core API and never decodes server-built tx bytes. With explicit
 * gas coins the expiration stays None.
 */
export function coreResolvingClient<C extends { core: object }>(client: C): C {
  const core = new Proxy(client.core, {
    get(target, prop) {
      if (prop === 'resolveTransactionPlugin') return () => undefined;
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { core } as unknown as C;
}

/** A presign ultron already paid for is reusable for sol@ultron iff it is global (no dWallet), ED25519 (curve 2) +
 * EdDSA (algorithm 0) as stored on-chain, and Completed. */
export function isReusableSolPresign(p: { curve: number; signature_algorithm: number; dwallet_id: string | null; state: { $kind?: string } }): boolean {
  return Number(p.curve) === 2 && Number(p.signature_algorithm) === 0 && !p.dwallet_id && p.state?.$kind === 'Completed';
}

/** ultron.sui on Sui mainnet: owns the DWalletCap, the IKA, and pays for every presign + sign. */
export const ULTRON_SUI_ADDRESS = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
/** ultron before the Whelm migration; its address may be baked into the ed25519 dWallet's encryption seed. */
export const LEGACY_ULTRON_ADDRESS = '0xa84cebfde3f0522cd893263d5208a633cd226a1585249b32f02d77438094b3c3';
/** brando.passki.eth's Solana address. */
export const BRANDO_SOL_ADDRESS = '8faqZQZfPB9qaDyTYqN1FJrMde7Cw1bNQE6Wou5P7yz7';
/** Ultron's ed25519 dWallet (sol@ultron) and the encrypted user share that unlocks it. */
export const ULTRON_ED25519_DWALLET = {
  dwalletId: '0x1a5e6b22b81cd644e15314b451212d9cadb6cd1446c466754760cc5a65ac82a9',
  encryptedShareId: '0x960914d549e3511d552d15930ac03c9d6c073bf61fb9291b1bc8b2e3d6231252',
} as const;

// Public salt suffixes for deterministic seed derivation. MUST match src/server/index.ts /api/cache/rumble-ultron-seed
// exactly, otherwise the keys derived here won't decrypt the share that was encrypted with the browser-side seed.
const SEED_PREFIX_ED25519 = 'ultron-dkg:ed25519:';
const SEED_PREFIX_SECP256K1 = 'ultron-dkg:secp256k1:';

/** The deterministic 32-byte encryption seed for ultron's dWallet of the given curve: sha256(secret || prefix || address). */
export async function deriveUltronSeed(keeperPrivateKey: string, ultronAddress: string, curve: 'ed25519' | 'secp256k1'): Promise<Uint8Array> {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  const prefix = curve === 'ed25519' ? SEED_PREFIX_ED25519 : SEED_PREFIX_SECP256K1;
  const keeperBytes = new TextEncoder().encode(keeperPrivateKey);
  const saltBytes = new TextEncoder().encode(prefix + ultronAddress);
  const seedInput = new Uint8Array(keeperBytes.length + saltBytes.length);
  seedInput.set(keeperBytes, 0);
  seedInput.set(saltBytes, keeperBytes.length);
  return sha256(seedInput);
}

// ── CLI (scripts/withdraw-sol-ultron.ts) ──

/** ultron's key as the CLI accepts it: suiprivkey1… (bech32), or a 32-byte secret as hex / base64. */
export function keypairFromSecret(secret: string): Ed25519Keypair {
  const s = secret.trim();
  if (s.startsWith('suiprivkey')) return Ed25519Keypair.fromSecretKey(decodeSuiPrivateKey(s).secretKey);
  const hex = s.replace(/^0x/, '');
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return Ed25519Keypair.fromSecretKey(Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
  const bytes = fromBase64(s);
  return Ed25519Keypair.fromSecretKey(bytes.length === 33 ? bytes.slice(1) : bytes);
}

export interface CliOptions { to: string; amount: 'all' | bigint; leave: bigint | null; dryRun: boolean; yes: boolean }

/** "12.5" -> 12500000n. At most 6 decimals, no signs, no exponents. */
export function usdcToMicro(text: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new Error('"' + text + '" is not a USDC amount (digits with up to 6 decimals)');
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}

export function parseCliArgs(argv: string[]): CliOptions {
  const o: CliOptions = { to: BRANDO_SOL_ADDRESS, amount: 'all', leave: null, dryRun: false, yes: false };
  let amountSet = false;
  const value = (i: number, flag: string) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(flag + ' needs a value');
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--yes') o.yes = true;
    else if (a === '--to') {
      const v = value(i, a); i++;
      o.to = v.toLowerCase() === 'brando' || v.toLowerCase() === 'brando.passki.eth' ? BRANDO_SOL_ADDRESS : v;
    } else if (a === '--amount') {
      const v = value(i, a); i++;
      o.amount = v === 'all' ? 'all' : usdcToMicro(v);
      if (o.amount !== 'all' && o.amount <= 0n) throw new Error('--amount must be positive');
      amountSet = true;
    } else if (a === '--leave') {
      o.leave = usdcToMicro(value(i, a)); i++;
    } else throw new Error('unknown argument ' + a);
  }
  if (!isSolanaPubkey(o.to)) throw new Error('--to must be "brando" or a base58 Solana address');
  if (o.to === ULTRON_SOL_ADDRESS) throw new Error('--to is sol@ultron itself');
  if (o.leave !== null && amountSet && o.amount !== 'all') throw new Error('use --amount <n> or --leave <n>, not both');
  return o;
}

/** micro-USDC to send: --amount <n>, or the balance minus --leave, or the whole balance. */
export function resolveCliAmount(o: Pick<CliOptions, 'amount' | 'leave'>, balanceMicro: bigint): bigint {
  if (balanceMicro <= 0n) throw new WithdrawError('sol@ultron holds no USDC', 409);
  if (o.amount !== 'all') {
    if (o.amount > balanceMicro) throw new WithdrawError('--amount ' + formatUsdc(o.amount) + ' exceeds the balance ' + formatUsdc(balanceMicro), 409);
    return o.amount;
  }
  const left = o.leave ?? 0n;
  if (left >= balanceMicro) throw new WithdrawError('--leave ' + formatUsdc(left) + ' leaves nothing to send from ' + formatUsdc(balanceMicro), 409);
  return balanceMicro - left;
}

export const ULTRON_SOL_ADDRESS = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';
export const ULTRON_SOL_USDC_ATA = 'EMBEoDpKMkR6DUVMM1iVTuhZ5oC5fuXP2CkppzWM3Rsf';
export const USDC_DECIMALS = 6;
export const WITHDRAW_CONTEXT = 'withdraw-sol-ultron';
/** Sanity ceiling for one withdrawal ($1,000,000). */
export const MAX_WITHDRAW_MICRO = 1_000_000_000_000n;

/** IKA ultron must hold in one coin before a presign + sign (fees are far smaller; the rest is headroom). */
export const WITHDRAW_IKA_NEED_MIST = 10_000_000_000n; // 10 IKA
/** SUI ultron must hold for the presign + sign txs (IKA's SUI fee + two gas budgets, generous). */
export const WITHDRAW_SUI_NEED_MIST = 300_000_000n; // 0.3 SUI

export const TX_FEE_LAMPORTS = 5_000n; // one signature
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n; // 165-byte SPL token account
export const PAYER_RENT_EXEMPT_LAMPORTS = 890_880n; // 0-byte system account
export const WITHDRAW_CU_LIMIT = 60_000;
export const WITHDRAW_CU_PRICE_MICROLAMPORTS = 20_000n;
/** A blockhash older than this is never sent (Solana expires them after ~150 slots ≈ 60-90 s). */
export const BLOCKHASH_MAX_AGE_MS = 60_000;

/** The exact personal message an admin signs. Binds recipient + amount + UTC day, so it can't be replayed for another. */
export const withdrawAdminMessage = (recipient: string, amountParam: string, dayUtc: string) =>
  WITHDRAW_CONTEXT + ':' + recipient + ':' + amountParam + ':' + dayUtc;

export type WithdrawAmount = { kind: 'all' } | { kind: 'exact'; micro: bigint };
export interface WithdrawRequest { recipient: string; amount: WithdrawAmount; amountParam: string; dryRun: boolean }

/** Validate the request body. amountParam is what the admin message binds: "all" or the micro-USDC integer. */
export function parseWithdrawBody(body: unknown): { ok: true; req: WithdrawRequest } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const recipient = b.recipient;
  if (!isSolanaPubkey(recipient)) return { ok: false, error: 'recipient must be a base58 Solana public key' };
  if (recipient === ULTRON_SOL_ADDRESS) return { ok: false, error: 'recipient is sol@ultron itself' };
  if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') return { ok: false, error: 'dryRun must be a boolean' };
  const hasAll = b.amount !== undefined;
  const hasMicro = b.amountMicro !== undefined;
  if (hasAll === hasMicro) return { ok: false, error: 'pass exactly one of amount: "all" or amountMicro' };
  let amount: WithdrawAmount;
  if (hasAll) {
    if (b.amount !== 'all') return { ok: false, error: 'amount must be "all" (use amountMicro for an exact amount)' };
    amount = { kind: 'all' };
  } else {
    const raw = b.amountMicro;
    const s = typeof raw === 'number' ? (Number.isSafeInteger(raw) ? String(raw) : '') : typeof raw === 'string' ? raw : '';
    if (!/^[1-9][0-9]{0,15}$/.test(s)) return { ok: false, error: 'amountMicro must be a positive integer (micro-USDC)' };
    const micro = BigInt(s);
    if (micro > MAX_WITHDRAW_MICRO) return { ok: false, error: 'amountMicro is above the sanity ceiling' };
    amount = { kind: 'exact', micro };
  }
  const amountParam = amount.kind === 'all' ? 'all' : amount.micro.toString();
  return { ok: true, req: { recipient, amount, amountParam, dryRun: b.dryRun === true } };
}

/** Optional one-time operator token: only when the secret is set and >= 32 chars; constant-time compare. */
export function withdrawTokenOk(header: string | null | undefined, secret: string | null | undefined): boolean {
  if (typeof secret !== 'string' || secret.length < 32) return false;
  return constantTimeEqual(header, secret);
}

export function resolveWithdrawAmount(amount: WithdrawAmount, balanceMicro: bigint): bigint {
  if (balanceMicro <= 0n) throw new WithdrawError('sol@ultron holds no USDC', 409);
  if (amount.kind === 'all') return balanceMicro;
  if (amount.micro > balanceMicro) throw new WithdrawError('amountMicro ' + amount.micro + ' exceeds the balance ' + balanceMicro, 409);
  return amount.micro;
}

export const formatUsdc = (micro: bigint) => {
  const s = micro.toString().padStart(7, '0');
  return s.slice(0, -6) + '.' + s.slice(-6);
};

// ── Instructions ──────────────────────────────────────────────────────

const u64le = (n: bigint) => { const b = new Uint8Array(8); let x = n; for (let i = 0; i < 8; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };

/** Associated Token Account program CreateIdempotent (instruction 1). */
export function createIdempotentAtaIx(payer: string, ata: string, owner: string, mint = SOL_USDC_MINT): Instruction {
  return {
    programId: SOL_PROGRAMS.associatedToken,
    accounts: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SOL_PROGRAMS.system, isSigner: false, isWritable: false },
      { pubkey: SOL_PROGRAMS.token, isSigner: false, isWritable: false },
    ],
    data: Uint8Array.of(1),
  };
}

/** SPL Token TransferChecked (instruction 12): amount u64 LE, then decimals. */
export function transferCheckedIx(source: string, mint: string, dest: string, authority: string, amount: bigint, decimals: number): Instruction {
  if (amount <= 0n) throw new Error('amount must be positive');
  return {
    programId: SOL_PROGRAMS.token,
    accounts: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Uint8Array.of(12, ...u64le(amount), decimals),
  };
}

export interface WithdrawBuild { message: Uint8Array; recipientAta: string; accountKeys: string[] }

/** Legacy message, fee payer + only signer = sol@ultron. */
export function buildWithdrawMessage(p: { recipient: string; amountMicro: bigint; recentBlockhash: string; cuPriceMicroLamports?: bigint; from?: string; fromAta?: string }): WithdrawBuild {
  const from = p.from ?? ULTRON_SOL_ADDRESS;
  const fromAta = p.fromAta ?? ULTRON_SOL_USDC_ATA;
  const recipientAta = associatedTokenAddress(p.recipient);
  const ixs = [
    computeUnitLimitIx(WITHDRAW_CU_LIMIT),
    computeUnitPriceIx(p.cuPriceMicroLamports ?? WITHDRAW_CU_PRICE_MICROLAMPORTS),
    createIdempotentAtaIx(from, recipientAta, p.recipient),
    transferCheckedIx(fromAta, SOL_USDC_MINT, recipientAta, from, p.amountMicro, USDC_DECIMALS),
  ];
  const { message, accountKeys, numRequiredSignatures } = compileLegacyMessage(from, ixs, p.recentBlockhash);
  if (numRequiredSignatures !== 1 || accountKeys[0] !== from) throw new Error('unexpected signer layout');
  return { message, recipientAta, accountKeys };
}

/** Lamports the fee payer spends: base fee + priority fee (+ ATA rent if the recipient has no USDC account). */
export function withdrawLamportCost(needsAta: boolean, cuPriceMicroLamports = WITHDRAW_CU_PRICE_MICROLAMPORTS): bigint {
  const priority = (BigInt(WITHDRAW_CU_LIMIT) * cuPriceMicroLamports + 999_999n) / 1_000_000n;
  return TX_FEE_LAMPORTS + priority + (needsAta ? TOKEN_ACCOUNT_RENT_LAMPORTS : 0n);
}

/** Verify a 64-byte Ed25519 signature over the message for the signer, then serialize the signed transaction. */
export function attachVerifiedSignature(message: Uint8Array, sig: Uint8Array, signer = ULTRON_SOL_ADDRESS): Uint8Array {
  if (sig.length !== 64) throw new WithdrawError('dWallet signature must be 64 bytes, got ' + sig.length, 502);
  let ok = false;
  try { ok = ed25519.verify(sig, message, base58.decode(signer)); } catch { ok = false; }
  if (!ok) throw new WithdrawError('dWallet signature does not verify for ' + signer + '; nothing was sent', 502);
  return serializeTransaction([sig], message);
}

// ── IKA funding plan ──────────────────────────────────────────────────

//
// ultron pays for its own dWallet's presign + sign (owner-paid; no shared treasury). When it has SUI but not
// enough IKA, it swaps a bounded amount of its own SUI for IKA on Cetus first.
// Cetus pool orientation (verified on-chain): Pool<IKA, SUI>, IKA is coin A and SUI is coin B, so
// SUI → IKA is a_to_b = false with the max sqrt price limit.

export const SUI_COIN_TYPE = '0x2::sui::SUI';
export const IKA_COIN_TYPE = '0x7262fb2f7a3a14c888c438a3cd9b912469a58cf60f367352c46584262e8299aa::ika::IKA';
export const CETUS_ROUTER = '0x664e941873ab88f2564ee7a4b1367d4bea554d0a6a6a7328142c02b5fc82fc78'; // @cetuspackages/integrate (MVR); the old router aborts in config::checked_package_version
export const CETUS_GLOBAL_CONFIG = '0xdaa46292632c3c4d8f31f23ea0f9b36a28ff3677e9684980e4438403a67a3d8f';
export const CETUS_IKA_SUI_POOL = '0xc23e7e8a74f0b18af4dfb7c3280e2a56916ec4d41e14416f85184a8aab6b7789';
export const CETUS_MAX_SQRT_PRICE = '79226673515401279992447579055';
/** Gas budget of ultron's own SUI → IKA swap. */
export const SWAP_GAS_BUDGET_MIST = 30_000_000n;
export const MIN_SWAP_SUI_MIST = 10_000_000n; // 0.01 SUI floor
export const MAX_SWAP_SUI_MIST = 1_000_000_000n; // never spend more than 1 SUI on one top-up
export const SUI_FOR_IKA_BUFFER_BPS = 15_000n; // 1.5x spot

export interface IkaFundingSnapshot {
  suiMist: bigint;
  ikaMist: bigint;
  /** Largest single IKA coin (presign + sign split their fees from one coin). Defaults to ikaMist. */
  maxIkaCoinMist?: bigint;
  /** Cetus spot price: SUI mist per IKA mist (both 9 decimals). null = unknown. */
  ikaPriceSui: number | null;
}

export interface IkaFundingPlan {
  mode: 'direct' | 'swap-sui' | 'empty';
  /** IKA still missing (0 when one IKA coin already covers it). */
  needIkaMist: bigint;
  /** SUI the Cetus swap spends (0 = no swap). */
  swapSuiInMist: bigint;
  reason?: string;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** SUI to spend on Cetus for needIka IKA: 1.5x spot, floored at 0.01 SUI. null when the price is unknown or the swap would cost > 1 SUI. */
export function suiForIka(needIkaMist: bigint, ikaPriceSui: number | null): bigint | null {
  if (needIkaMist <= 0n) return 0n;
  if (ikaPriceSui === null || !Number.isFinite(ikaPriceSui) || ikaPriceSui <= 0) return null;
  const p12 = BigInt(Math.ceil(ikaPriceSui * 1e12));
  const spot = ceilDiv(needIkaMist * p12, 1_000_000_000_000n);
  const withBuf = ceilDiv(spot * SUI_FOR_IKA_BUFFER_BPS, 10_000n);
  const amt = withBuf < MIN_SWAP_SUI_MIST ? MIN_SWAP_SUI_MIST : withBuf;
  return amt > MAX_SWAP_SUI_MIST ? null : amt;
}

/** direct when one IKA coin >= 10 IKA and SUI >= 0.3; otherwise a Cetus SUI → IKA swap if SUI covers it; else empty. Pure. */
export function planWithdrawIkaFunding(s: IkaFundingSnapshot, needIka = WITHDRAW_IKA_NEED_MIST, needSui = WITHDRAW_SUI_NEED_MIST): IkaFundingPlan {
  const maxCoin = s.maxIkaCoinMist ?? s.ikaMist;
  const ikaOk = maxCoin >= needIka;
  const needIkaMist = ikaOk ? 0n : (needIka > s.ikaMist ? needIka - s.ikaMist : 0n);
  if (ikaOk && s.suiMist >= needSui) return { mode: 'direct', needIkaMist: 0n, swapSuiInMist: 0n };
  if (ikaOk) return { mode: 'empty', needIkaMist: 0n, swapSuiInMist: 0n, reason: 'not enough SUI for presign + sign gas' };
  // Fragmented IKA (enough in total, no single coin big enough) still buys the floor amount so the swap PTB merges every coin.
  const swapSui = suiForIka(needIkaMist > 0n ? needIkaMist : 1n, s.ikaPriceSui);
  if (swapSui === null) return { mode: 'empty', needIkaMist, swapSuiInMist: 0n, reason: 'IKA price unavailable or out of bounds' };
  if (s.suiMist >= swapSui + SWAP_GAS_BUDGET_MIST + needSui) return { mode: 'swap-sui', needIkaMist, swapSuiInMist: swapSui };
  return { mode: 'empty', needIkaMist, swapSuiInMist: 0n, reason: 'not enough SUI to buy IKA and pay presign + sign gas' };
}

export interface CoinRef { objectId: string; version: string; digest: string }

/**
 * ultron-signed Cetus SUI → IKA swap. The IKA output is merged with ultron's existing IKA coins into one coin, and the
 * PTB aborts unless that coin holds >= needIkaMist (slippage guard). Everything lands back on ultron.
 */
export async function buildWithdrawIkaSwapTransaction(p: {
  owner: string; plan: IkaFundingPlan; needIkaMist?: bigint; gasCoins: CoinRef[]; ikaCoins: CoinRef[]; gasBudgetMist?: bigint;
}) {
  const { Transaction } = await import('@mysten/sui/transactions');
  if (p.plan.mode !== 'swap-sui' || p.plan.swapSuiInMist <= 0n) throw new Error('No swap needed for mode ' + p.plan.mode);
  if (!p.gasCoins.length) throw new Error('ultron has no SUI for gas');
  const tx = new Transaction();
  tx.setSender(p.owner);
  tx.setGasOwner(p.owner);
  tx.setGasBudget(p.gasBudgetMist ?? SWAP_GAS_BUDGET_MIST);
  tx.setGasPayment(p.gasCoins.slice(0, 3));
  const [suiIn] = tx.splitCoins(tx.gas, [tx.pure.u64(p.plan.swapSuiInMist)]);
  const [suiValue] = tx.moveCall({ target: '0x2::coin::value', typeArguments: [SUI_COIN_TYPE], arguments: [suiIn] });
  const [zeroIka] = tx.moveCall({ target: '0x2::coin::zero', typeArguments: [IKA_COIN_TYPE] });
  const [ikaOut, suiDust] = tx.moveCall({
    target: CETUS_ROUTER + '::router::swap',
    typeArguments: [IKA_COIN_TYPE, SUI_COIN_TYPE],
    arguments: [
      tx.object(CETUS_GLOBAL_CONFIG), tx.object(CETUS_IKA_SUI_POOL),
      zeroIka, suiIn,
      tx.pure.bool(false), // a_to_b = false: SUI (B) → IKA (A)
      tx.pure.bool(true), // by_amount_in
      suiValue,
      tx.pure.u128(CETUS_MAX_SQRT_PRICE),
      tx.pure.bool(false),
      tx.object.clock(),
    ],
  });
  if (p.ikaCoins.length) tx.mergeCoins(ikaOut, p.ikaCoins.map((c) => tx.objectRef(c)));
  const [guard] = tx.splitCoins(ikaOut, [tx.pure.u64(p.needIkaMist ?? WITHDRAW_IKA_NEED_MIST)]);
  tx.mergeCoins(ikaOut, [guard]);
  tx.transferObjects([ikaOut, suiDust], tx.pure.address(p.owner));
  return tx;
}

/** Gas budget of the address-balance → coin redeem tx. */
export const REDEEM_GAS_BUDGET_MIST = 5_000_000n;

/**
 * SUI sent to an address can sit in its address balance (not a Coin object). Presign, sign and the Cetus swap all
 * spend SUI coins, so ultron first turns its address balance into one coin it owns (0x2::coin::redeem_funds,
 * inserted by coinWithBalance). Gas is paid from an existing SUI coin.
 */
export async function buildRedeemAddressBalanceTransaction(p: { owner: string; amountMist: bigint; gasCoins: CoinRef[]; gasBudgetMist?: bigint }) {
  const { Transaction, coinWithBalance } = await import('@mysten/sui/transactions');
  if (p.amountMist <= 0n) throw new Error('nothing to redeem');
  if (!p.gasCoins.length) throw new Error('ultron has no SUI coin for gas');
  const tx = new Transaction();
  tx.setSender(p.owner);
  tx.setGasOwner(p.owner);
  tx.setGasBudget(p.gasBudgetMist ?? REDEEM_GAS_BUDGET_MIST);
  tx.setGasPayment(p.gasCoins.slice(0, 3));
  tx.transferObjects([coinWithBalance({ balance: p.amountMist, useGasCoin: false })], tx.pure.address(p.owner));
  return tx;
}

/** Cetus current_sqrt_price (Q64.64) → SUI mist per IKA mist. */
export function cetusPriceFromSqrt(sqrtX64: string | number | bigint): number | null {
  try {
    const s = Number(BigInt(sqrtX64)) / 2 ** 64;
    const p = s * s;
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch { return null; }
}

/** Cetus IKA/SUI spot price over Sui GraphQL. null on any failure (the planner then refuses to swap). */
export async function fetchCetusIkaPriceSui(f: typeof fetch = fetch): Promise<number | null> {
  try {
    const query = 'query($p: SuiAddress!) { object(address: $p) { asMoveObject { contents { json } } } }';
    const res = await f('https://graphql.mainnet.sui.io/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { p: CETUS_IKA_SUI_POOL } }) });
    if (!res.ok) return null;
    const j = (await res.json()) as { data?: { object?: { asMoveObject?: { contents?: { json?: { current_sqrt_price?: string } } } } } };
    const sqrt = j.data?.object?.asMoveObject?.contents?.json?.current_sqrt_price;
    return sqrt ? cetusPriceFromSqrt(sqrt) : null;
  } catch { return null; }
}

// ── Seed candidates for ultron's encrypted user share ─────────────────

/**
 * ultron's ed25519 dWallet share is encrypted to keys derived from sha256(keeperSecret || "ultron-dkg:ed25519:" ||
 * ultronAddress). The dWallet was created under the legacy ultron (0xa84c…) and later moved to 0x9872…, so the right
 * (secret, address) pair is whichever derives the share's on-chain encryption_key_address. Picking by address match
 * means a wrong seed is never used (no failed IKA spend).
 */
export async function pickShareKeys<K extends { getSuiAddress(): string }>(
  candidates: Array<{ label: string; make: () => Promise<K> }>,
  encryptionKeyAddress: string,
): Promise<{ label: string; keys: K }> {
  const norm = (a: string) => a.toLowerCase().replace(/^0x0*/, '0x');
  const tried: string[] = [];
  for (const c of candidates) {
    const keys = await c.make();
    if (norm(keys.getSuiAddress()) === norm(encryptionKeyAddress)) return { label: c.label, keys };
    tried.push(c.label);
  }
  throw new WithdrawError('No ultron seed derives the dWallet share encryption address ' + encryptionKeyAddress + ' (tried ' + tried.join(', ') + ')', 500);
}

// ── Orchestrator ──────────────────────────────────────────────────────

export class WithdrawError extends Error {
  constructor(message: string, public status = 500, public extra: Record<string, unknown> = {}) { super(message); this.name = 'WithdrawError'; }
}

export interface SolanaWithdrawRpc {
  usdcBalance(tokenAccount: string): Promise<bigint>;
  lamports(addr: string): Promise<bigint>;
  accountExists(addr: string): Promise<boolean>;
  blockhash(): Promise<string>;
  /** simulateTransaction with sigVerify off + replaceRecentBlockhash. */
  simulate(rawTx: Uint8Array): Promise<{ err: unknown; logs: string[]; unitsConsumed?: number }>;
  send(rawTx: Uint8Array): Promise<string>;
  /** Poll until confirmed/finalized ('confirmed'), failed on-chain ('failed'), or still unknown ('pending'). */
  confirmed(signature: string): Promise<'confirmed' | 'failed' | 'pending'>;
}

export interface UltronEd25519Signer {
  /** Top up ultron's IKA/SUI if needed. */
  ensureFunds(): Promise<{ mode: string; swapDigest?: string }>;
  presign(): Promise<{ presignId: string; capId: string; digest?: string }>;
  sign(presign: { presignId: string; capId: string }, message: Uint8Array): Promise<{ signature: Uint8Array; signId?: string; digest?: string }>;
}

export interface WithdrawResult {
  ok: true;
  dryRun?: true;
  signature?: string;
  explorerUrl?: string;
  from: string;
  to: string;
  recipientAta: string;
  createsAta: boolean;
  amountMicro: string;
  usdcFormatted: string;
  balanceBeforeMicro: string;
  simulation?: { unitsConsumed?: number; logs: string[] };
  ika?: { mode: string; swapDigest?: string; presignDigest?: string; signDigest?: string };
}

export const solscanTx = (sig: string) => 'https://solscan.io/tx/' + sig;

export async function executeWithdraw(req: WithdrawRequest, deps: { rpc: SolanaWithdrawRpc; signer?: UltronEd25519Signer; now?: () => number; log?: (m: string) => void; from?: string; fromAta?: string }): Promise<WithdrawResult> {
  const { rpc } = deps;
  const from = deps.from ?? ULTRON_SOL_ADDRESS;
  const fromAta = deps.fromAta ?? ULTRON_SOL_USDC_ATA;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const [balance, lamports] = await Promise.all([rpc.usdcBalance(fromAta), rpc.lamports(from)]);
  const amountMicro = resolveWithdrawAmount(req.amount, balance);
  const probe = buildWithdrawMessage({ recipient: req.recipient, amountMicro, recentBlockhash: await rpc.blockhash(), from, fromAta });
  const createsAta = !(await rpc.accountExists(probe.recipientAta));
  const cost = withdrawLamportCost(createsAta);
  if (lamports < cost + PAYER_RENT_EXEMPT_LAMPORTS) {
    throw new WithdrawError(from + ' needs ' + (cost + PAYER_RENT_EXEMPT_LAMPORTS) + ' lamports for the fee' + (createsAta ? ' + recipient USDC account rent' : '') + '; it has ' + lamports, 409);
  }
  const base = {
    from, to: req.recipient, recipientAta: probe.recipientAta, createsAta,
    amountMicro: amountMicro.toString(), usdcFormatted: formatUsdc(amountMicro), balanceBeforeMicro: balance.toString(),
  };
  // Simulate before any IKA is spent (signature slot zeroed; sigVerify off).
  const sim = await rpc.simulate(serializeTransaction([new Uint8Array(64)], probe.message));
  if (sim.err) throw new WithdrawError('Solana simulation failed: ' + JSON.stringify(sim.err), 422, { logs: sim.logs.slice(-12) });
  const simulation = { unitsConsumed: sim.unitsConsumed, logs: sim.logs.slice(-12) };
  if (req.dryRun) return { ok: true, dryRun: true, ...base, simulation };

  if (!deps.signer) throw new WithdrawError('ultron signer unavailable', 503);
  const funding = await deps.signer.ensureFunds();
  log('ika funding: ' + funding.mode);
  const presign = await deps.signer.presign();
  log('presign ready ' + presign.presignId);
  const blockhash = await rpc.blockhash();
  const blockhashAt = now();
  const { message } = buildWithdrawMessage({ recipient: req.recipient, amountMicro, recentBlockhash: blockhash, from, fromAta });
  const signed = await deps.signer.sign(presign, message);
  const raw = attachVerifiedSignature(message, signed.signature, from);
  if (now() - blockhashAt > BLOCKHASH_MAX_AGE_MS) {
    throw new WithdrawError('Signing took too long and the Solana blockhash expired, so nothing was sent; the USDC is still on sol@ultron. Retry.', 504);
  }
  const signature = await rpc.send(raw);
  const expected = base58.encode(signed.signature);
  if (signature !== expected) log('rpc returned ' + signature + ', expected ' + expected);
  const ika = { mode: funding.mode, swapDigest: funding.swapDigest, presignDigest: presign.digest, signDigest: signed.digest };
  const status = await rpc.confirmed(expected);
  if (status === 'failed') {
    throw new WithdrawError('Solana transaction ' + expected + ' failed on-chain; the USDC is still on sol@ultron', 502, { signature: expected, explorerUrl: solscanTx(expected), ika });
  }
  if (status !== 'confirmed') {
    throw new WithdrawError('Solana transaction ' + expected + ' has not confirmed yet; check ' + solscanTx(expected) + ' before retrying', 504, { signature: expected, explorerUrl: solscanTx(expected), ika });
  }
  return { ok: true, ...base, signature: expected, explorerUrl: solscanTx(expected), simulation, ika };
}

// ── Live Solana RPC ───────────────────────────────────────────────────

const toB64 = (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

export function createSolanaWithdrawRpc(url: string, f: typeof fetch = fetch): SolanaWithdrawRpc {
  const call = async (method: string, params: unknown[]) => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (!r.ok) throw new Error(method + ' HTTP ' + r.status);
    const j = (await r.json()) as { result?: any; error?: { message?: string } };
    if (j.error) throw new Error(method + ': ' + (j.error.message ?? 'error'));
    return j.result;
  };
  return {
    async usdcBalance(ata) {
      const r = await call('getTokenAccountBalance', [ata, { commitment: 'confirmed' }]).catch(() => null);
      return BigInt(r?.value?.amount ?? 0);
    },
    async lamports(a) { return BigInt((await call('getBalance', [a, { commitment: 'confirmed' }])).value ?? 0); },
    async accountExists(a) { return !!(await call('getAccountInfo', [a, { encoding: 'base64', commitment: 'confirmed' }])).value; },
    async blockhash() { return (await call('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; },
    async simulate(raw) {
      const r = await call('simulateTransaction', [toB64(raw), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' }]);
      return { err: r.value?.err ?? null, logs: r.value?.logs ?? [], unitsConsumed: r.value?.unitsConsumed };
    },
    async send(raw) { return call('sendTransaction', [toB64(raw), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }]); },
    async confirmed(sig) {
      for (let i = 0; i < 40; i++) {
        const st = (await call('getSignatureStatuses', [[sig], { searchTransactionHistory: false }]).catch(() => null))?.value?.[0];
        if (st?.err) return 'failed';
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return 'confirmed';
        await new Promise((res) => setTimeout(res, 1_500));
      }
      return 'pending';
    },
  };
}

// ── IKA protocol public parameters (GraphQL TableVec reads) ───────────

/**
 * The installed IKA SDK's getProtocolPublicParameters cannot fetch the network encryption keys any more (JSON-RPC is
 * gone from public fullnodes; its GraphQL/gRPC walk of 500 reconfiguration outputs times out or is rate limited).
 * Same bypass as the browser (src/client/ika.ts getProtocolPublicParametersDirect): the network DKG output plus the
 * reconfiguration output the browser pins, read as TableVecs over GraphQL (~20 small queries).
 */
export const IKA_PP_TABLES = {
  networkDKGOutputTableId: '0xaf474872701d540e9bd02bcac57e1708e8b735bbb8795905ac1a2a4f07e5bf1e',
  reconfigOutputTableId: '0x751cf7d555e3eac20d717422e75775b593a261e63f65687fb562a9387ae30ae8',
} as const;
const SUI_GQL = 'https://graphql.mainnet.sui.io/graphql';

/** Concatenate a TableVec<vector<u8>> in index order. */
export async function readTableVecGql(tableId: string, f: typeof fetch = fetch, url = SUI_GQL): Promise<Uint8Array> {
  const rows: Array<{ k: number; b: Uint8Array }> = [];
  let after: string | null = null;
  for (let page = 0; page < 200; page++) {
    const query = 'query($p:SuiAddress!,$a:String){ address(address:$p){ dynamicFields(first:50, after:$a){ pageInfo{ hasNextPage endCursor } nodes{ name{ json } value{ ... on MoveValue { json } } } } } }';
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables: { p: tableId, a: after } }) });
    if (!r.ok) throw new Error('TableVec read HTTP ' + r.status);
    const j = (await r.json()) as { data?: { address?: { dynamicFields?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ name: { json: unknown }; value: { json?: unknown } }> } } }; errors?: unknown };
    const df = j.data?.address?.dynamicFields;
    if (!df) throw new Error('TableVec ' + tableId + ' unreadable: ' + JSON.stringify(j.errors ?? null).slice(0, 200));
    for (const n of df.nodes) {
      if (typeof n.value?.json !== 'string') throw new Error('TableVec row is not bytes');
      rows.push({ k: Number(n.name.json), b: Uint8Array.from(atob(n.value.json), (c) => c.charCodeAt(0)) });
    }
    if (!df.pageInfo.hasNextPage) break;
    after = df.pageInfo.endCursor;
  }
  rows.sort((a, b) => a.k - b.k);
  rows.forEach((r, i) => { if (r.k !== i) throw new Error('TableVec ' + tableId + ' has a gap at ' + i); });
  const out = new Uint8Array(rows.reduce((t, r) => t + r.b.length, 0));
  let o = 0;
  for (const r of rows) { out.set(r.b, o); o += r.b.length; }
  return out;
}
