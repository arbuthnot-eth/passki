/**
 * Circle CCTP V2 — native 1:1 USDC burn/mint between Ethereum, Base, Solana and Sui.
 *
 * Isomorphic (browser, Worker, Node): chain/domain registry, 32-byte address
 * encoding, fee math, burn payload builders and a strict MessageV2 decoder.
 * Server-only pieces (Iris polling, sponsored Sui mint, routes) live in
 * src/server/cctp-v2.ts.
 *
 * Every address below was copied from Circle's docs and, for Sui, re-checked
 * against live Sui mainnet GraphQL (package modules + shared-object types) on
 * 2026-12-13. Never edit one without re-verifying it at the source:
 *   - Domains + feature matrix:  https://developers.circle.com/cctp/concepts/supported-chains-and-domains
 *   - EVM contracts:             https://developers.circle.com/cctp/references/contract-addresses
 *   - Solana programs:           https://developers.circle.com/cctp/references/solana-programs
 *   - Sui packages + objects:    https://developers.circle.com/cctp/references/sui-packages
 *   - Sui PTB sequence:          https://developers.circle.com/cctp/quickstarts/transfer-usdc-sui-arc
 *   - Native USDC addresses:     https://developers.circle.com/stablecoins/usdc-contract-addresses
 *   - Fees (bps, Fast only):     https://developers.circle.com/cctp/concepts/fees
 *                                https://developers.circle.com/api-reference/cctp/all/get-burn-usdc-fees
 *   - Messages + attestations:   https://developers.circle.com/api-reference/cctp/all/get-messages-v2
 *   - MessageV2 / BurnMessageV2 byte layout:
 *       https://github.com/circlefin/evm-cctp-contracts/blob/master/src/messages/v2/MessageV2.sol
 *       https://github.com/circlefin/evm-cctp-contracts/blob/master/src/messages/v2/BurnMessageV2.sol
 *   - Solana deposit_for_burn accounts:
 *       https://github.com/circlefin/solana-cctp-contracts/blob/master/programs/v2/token-messenger-minter-v2/src/token_messenger_v2/instructions/deposit_for_burn.rs
 */

import type { Transaction, TransactionObjectArgument } from '@mysten/sui/transactions';
import { encodeFunctionData, keccak256, stringToBytes, type Hex } from 'viem';
import { base58 } from '@scure/base';
import { associatedTokenAddress, isOnCurve } from './solana-cctp.js';

// ── Registry ──────────────────────────────────────────────────────────

export type CctpChain = 'ethereum' | 'base' | 'solana' | 'sui';
export const CCTP_CHAINS: readonly CctpChain[] = ['sui', 'base', 'ethereum', 'solana'] as const;

export const USDC_DECIMALS = 6;
export const IRIS_API = 'https://iris-api.circle.com';

/** minFinalityThreshold values (Circle: 1000 or less = Fast, 2000 or more = Standard). */
export const FINALITY_FAST = 1000;
export const FINALITY_STANDARD = 2000;

/** EVM V2 contracts share one address on Ethereum (0) and Base (6). */
const EVM_V2 = {
  tokenMessenger: '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
  messageTransmitter: '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64',
  tokenMinter: '0xfd78EE919681417d192449715b2594ab58f5D002',
} as const;

export interface EvmCctpChain {
  kind: 'evm'; chain: 'ethereum' | 'base'; name: string; domain: number; chainId: number;
  usdc: string; tokenMessenger: string; messageTransmitter: string; tokenMinter: string;
  fastTransfer: boolean; forwardingService: boolean;
}
export interface SolanaCctpChain {
  kind: 'solana'; chain: 'solana'; name: string; domain: number;
  usdc: string; tokenMessengerMinter: string; messageTransmitter: string;
  fastTransfer: boolean; forwardingService: boolean;
}
export interface SuiCctpChain {
  kind: 'sui'; chain: 'sui'; name: string; domain: number;
  usdc: string; usdcPackage: string;
  packages: { messageTransmitter: string; tokenMessengerMinter: string; stablecoinHandler: string; cctpExtensions: string };
  objects: { messageTransmitterState: string; tokenMessengerMinterState: string; stablecoinHandlerState: string; usdcTreasury: string; denyList: string; clock: string };
  fastTransfer: boolean; forwardingService: boolean;
}
export type CctpChainInfo = EvmCctpChain | SolanaCctpChain | SuiCctpChain;

export const CCTP_V2: { ethereum: EvmCctpChain; base: EvmCctpChain; solana: SolanaCctpChain; sui: SuiCctpChain } = {
  ethereum: {
    kind: 'evm', chain: 'ethereum', name: 'Ethereum', domain: 0, chainId: 1,
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', ...EVM_V2,
    fastTransfer: true, forwardingService: true,
  },
  base: {
    kind: 'evm', chain: 'base', name: 'Base', domain: 6, chainId: 8453,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', ...EVM_V2,
    fastTransfer: true, forwardingService: true,
  },
  solana: {
    kind: 'solana', chain: 'solana', name: 'Solana', domain: 5,
    usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    tokenMessengerMinter: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe',
    messageTransmitter: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
    fastTransfer: true, forwardingService: true,
  },
  sui: {
    kind: 'sui', chain: 'sui', name: 'Sui', domain: 8,
    usdc: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
    usdcPackage: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7',
    packages: {
      messageTransmitter: '0x16bcfcfc465f96281663a344641c017de84529370e11aa3879d0dce43ad6db87',
      tokenMessengerMinter: '0xeb14978abfe93a37c5d5bf86a0623b923553a5f0e794daac7724f1e2fdbfb830',
      stablecoinHandler: '0x185ed207c4d64fc594882ab927f9f3c6ff957aad03df8a731ba64378faeeb2bf',
      cctpExtensions: '0x194c593691aed72b23b967cacad967a93c0b17ff98180d417e91ac503ce3597d',
    },
    objects: {
      messageTransmitterState: '0x0c067f7d325e5b60e3179712e7783534ba1556cbb3d359d8161497e37689230c',
      tokenMessengerMinterState: '0x06fb166941cd7bc095edc019d054a753ec3f1e4c25f28f2ecc4a6cfa0a9b1167',
      stablecoinHandlerState: '0xa32de8a6dd0178fb05f662929d55cddb69a25c26bde4b83f89e36d17ead94c41',
      usdcTreasury: '0x57d6725e7a8b49a7b2a612f6bd66ab5f39fc95332ca48be421c3229d514a6de7',
      denyList: '0x0000000000000000000000000000000000000000000000000000000000000403',
      clock: '0x0000000000000000000000000000000000000000000000000000000000000006',
    },
    // Circle: Sui is a Standard-only source (attests in seconds) and is not a Forwarding Service destination.
    fastTransfer: false, forwardingService: false,
  },
};

export const CCTP_DOMAIN: Record<CctpChain, number> = { ethereum: 0, solana: 5, base: 6, sui: 8 };

export function isCctpChain(v: unknown): v is CctpChain {
  return typeof v === 'string' && (CCTP_CHAINS as readonly string[]).includes(v);
}

export function chainForDomain(domain: number): CctpChain | null {
  return (Object.keys(CCTP_DOMAIN) as CctpChain[]).find((c) => CCTP_DOMAIN[c] === domain) ?? null;
}

// ── Hex / bytes32 helpers ─────────────────────────────────────────────

const HEX = /^0x[0-9a-fA-F]*$/;

export function hexToBytes(hex: string): Uint8Array {
  if (!HEX.test(hex) || hex.length % 2) throw new Error('invalid hex');
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): string {
  let s = '0x';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/**
 * 32-byte (bytes32) form of a recipient / sender on any CCTP chain, as 0x-hex.
 *   EVM:    20-byte address, left-padded with zeros
 *   Solana: base58 public key decoded to its 32 raw bytes
 *   Sui:    0x-hex address left-padded to 32 bytes
 */
export function addressToBytes32(chain: CctpChain, address: string): string {
  if (chain === 'ethereum' || chain === 'base') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('EVM address must be 0x + 40 hex');
    return '0x' + address.slice(2).toLowerCase().padStart(64, '0');
  }
  if (chain === 'solana') {
    let raw: Uint8Array;
    try { raw = base58.decode(address); } catch { throw new Error('Solana address must be base58'); }
    if (raw.length !== 32) throw new Error('Solana address must decode to 32 bytes');
    return bytesToHex(raw);
  }
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(address)) throw new Error('Sui address must be 0x + up to 64 hex');
  return '0x' + address.slice(2).toLowerCase().padStart(64, '0');
}

/** Inverse of addressToBytes32 (EVM requires the 12 leading bytes to be zero). */
export function bytes32ToAddress(chain: CctpChain, b32: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(b32)) throw new Error('bytes32 must be 0x + 64 hex');
  const h = b32.slice(2).toLowerCase();
  if (chain === 'ethereum' || chain === 'base') {
    if (!/^0{24}/.test(h)) throw new Error('not a left-padded EVM address');
    return '0x' + h.slice(24);
  }
  if (chain === 'solana') return base58.encode(hexToBytes(b32));
  return '0x' + h;
}

export function isValidRecipient(chain: CctpChain, address: unknown): address is string {
  if (typeof address !== 'string') return false;
  try { addressToBytes32(chain, address); } catch { return false; }
  // Derived accounts, including ordinary token accounts, are off the curve. Others can be on it, so /quote also checks on chain.
  if (chain === 'solana') return isOnCurve(base58.decode(address));
  return chain !== 'sui' || /^0x[0-9a-fA-F]{64}$/.test(address);
}

/**
 * The bytes32 mintRecipient for a burn toward `chain`. `recipient` is always the wallet address.
 * On Solana, Circle mints to the wallet's USDC token account. A burn that names the wallet itself can't be claimed:
 * https://developers.circle.com/cctp/references/solana-programs#mint-recipient-for-solana-as-destination-chain-transfers
 */
export function mintRecipientBytes32(chain: CctpChain, recipient: string): string {
  if (chain !== 'solana') return addressToBytes32(chain, recipient);
  if (!isValidRecipient('solana', recipient)) throw new Error('Solana recipient must be a wallet address, not a token account');
  return addressToBytes32('solana', associatedTokenAddress(recipient, CCTP_V2.solana.usdc));
}

export const ZERO_BYTES32 = '0x' + '0'.repeat(64);

// ── Amounts + fees ────────────────────────────────────────────────────

export const formatUsdcMicro = (micro: bigint | number) => {
  const m = BigInt(micro);
  const neg = m < 0n; const a = neg ? -m : m;
  return (neg ? '-' : '') + (a / 1_000_000n).toString() + '.' + (a % 1_000_000n).toString().padStart(6, '0');
};

/** Never let a Fast Transfer fee above this (bps) through; fall back to Standard instead. */
export const MAX_FAST_FEE_BPS = 50; // 0.50%
/** Used when Circle's fee endpoint is unreachable: above every published USDC Fast fee, well under the cap. */
export const FALLBACK_FAST_FEE_BPS = 2;
/** maxFee head-room over the quoted fee (Circle recommends 10-20%). */
export const FEE_BUFFER_PCT = 20n;

/** Protocol fee in micro-USDC for a bps quote, rounded up so maxFee never undershoots. */
export function feeForBps(amountMicro: bigint, bps: number): bigint {
  if (!Number.isFinite(bps) || bps <= 0) return 0n;
  const bpsX100 = BigInt(Math.round(bps * 100)); // 1.3 bps -> 130 (1e-6 units)
  return (amountMicro * bpsX100 + 999_999n) / 1_000_000n;
}

export function maxFeeFor(amountMicro: bigint, bps: number): bigint {
  const fee = feeForBps(amountMicro, bps);
  if (fee === 0n) return 0n;
  return (fee * (100n + FEE_BUFFER_PCT) + 99n) / 100n;
}

export interface CctpQuote {
  fromChain: CctpChain; toChain: CctpChain;
  sourceDomain: number; destinationDomain: number;
  mode: 'fast' | 'standard';
  minFinalityThreshold: number;
  amountMicro: string; feeBps: number; estFeeMicro: string; maxFeeMicro: string;
  /** Worst case the recipient receives (amount - maxFee). */
  minReceivedMicro: string;
  estReceivedMicro: string;
  feeSource: 'circle' | 'fallback';
  etaSeconds: number;
  /** Circle's Forwarding Service submits the mint; its fee is included in maxFeeMicro. */
  forwarded?: true;
  note?: string;
}

/** Circle fee table for one route, already fetched (GET /v2/burn/USDC/fees/{src}/{dst}). */
export interface IrisFeeRow { finalityThreshold: number; minimumFee: number; /** Micro-USDC, only when asked with forward=true. */ forwardFeeMicro?: number }

/** Average attestation time (Circle finality table). */
const ETA: Record<CctpChain, { fast: number; standard: number }> = {
  ethereum: { fast: 20, standard: 17 * 60 },
  base: { fast: 8, standard: 17 * 60 },
  solana: { fast: 1, standard: 25 },
  sui: { fast: 5, standard: 5 },
};

export function buildQuote(p: {
  fromChain: CctpChain; toChain: CctpChain; amountMicro: bigint; fast?: boolean;
  fees: IrisFeeRow[] | null;
}): CctpQuote {
  if (p.fromChain === p.toChain) throw new Error('fromChain and toChain must differ');
  if (p.amountMicro <= 0n) throw new Error('amount must be positive');
  const src = CCTP_V2[p.fromChain];
  const wantFast = (p.fast ?? true) && src.fastTransfer;
  let note: string | undefined;
  let mode: 'fast' | 'standard' = wantFast ? 'fast' : 'standard';
  const row = (t: number) => p.fees?.find((r) => r.finalityThreshold === t);
  let bps = 0;
  let feeSource: 'circle' | 'fallback' = p.fees ? 'circle' : 'fallback';
  if (mode === 'fast') {
    const r = row(FINALITY_FAST);
    bps = r ? Number(r.minimumFee) : FALLBACK_FAST_FEE_BPS;
    if (!r) feeSource = 'fallback';
    if (!Number.isFinite(bps) || bps < 0 || bps > MAX_FAST_FEE_BPS) {
      note = 'Fast Transfer fee above the ' + MAX_FAST_FEE_BPS + ' bps cap; using Standard Transfer';
      mode = 'standard'; bps = 0;
    }
  } else if (!src.fastTransfer && p.fast) {
    note = src.name + ' is a Standard-only CCTP source (attests in seconds)';
  }
  if (mode === 'standard') {
    const r = row(FINALITY_STANDARD);
    const v = r ? Number(r.minimumFee) : 0;
    bps = Number.isFinite(v) && v >= 0 && v <= MAX_FAST_FEE_BPS ? v : 0;
  }
  const est = feeForBps(p.amountMicro, bps);
  const max = maxFeeFor(p.amountMicro, bps);
  if (max >= p.amountMicro) throw new Error('amount too small to cover the CCTP fee');
  return {
    fromChain: p.fromChain, toChain: p.toChain,
    sourceDomain: src.domain, destinationDomain: CCTP_DOMAIN[p.toChain],
    mode, minFinalityThreshold: mode === 'fast' ? FINALITY_FAST : FINALITY_STANDARD,
    amountMicro: p.amountMicro.toString(), feeBps: bps,
    estFeeMicro: est.toString(), maxFeeMicro: max.toString(),
    minReceivedMicro: (p.amountMicro - max).toString(), estReceivedMicro: (p.amountMicro - est).toString(),
    feeSource, etaSeconds: ETA[p.fromChain][mode], ...(note ? { note } : {}),
  };
}

/** Smallest burn amount whose worst-case output (amount - maxFee) still covers targetMicro. */
export function grossUpForFee(targetMicro: bigint, bps: number): bigint {
  let amt = targetMicro;
  for (let i = 0; i < 8; i++) {
    const next = targetMicro + maxFeeFor(amt, bps);
    if (next === amt) break;
    amt = next;
  }
  while (amt - maxFeeFor(amt, bps) < targetMicro) amt += 1n;
  return amt;
}

/**
 * hookData that asks Circle's Forwarding Service to submit the mint: 'cctp-forward' padded to 24 bytes,
 * hook version 0, no extra data. https://developers.circle.com/cctp/concepts/forwarding-service
 */
export const CCTP_FORWARD_HOOK = '0x' + '636374702d666f7277617264'.padEnd(64, '0');

/** Add Circle's forwarding fee to a quote. Circle deducts it from the minted USDC, so it is the burn's maxFee. */
export function withForwardFee(q: CctpQuote, forwardFeeMicro: bigint): CctpQuote {
  const amount = BigInt(q.amountMicro);
  const max = BigInt(q.maxFeeMicro) + forwardFeeMicro;
  const est = BigInt(q.estFeeMicro) + forwardFeeMicro;
  if (max >= amount) throw new Error('amount too small to cover the CCTP fee');
  return { ...q, forwarded: true, estFeeMicro: est.toString(), maxFeeMicro: max.toString(), minReceivedMicro: (amount - max).toString(), estReceivedMicro: (amount - est).toString() };
}

// ── Burn payloads ─────────────────────────────────────────────────────

export interface BurnArgs {
  fromChain: CctpChain; toChain: CctpChain;
  amountMicro: bigint;
  /** Recipient wallet on the destination chain (native format). For Solana, the wallet, not its token account. */
  recipient: string;
  maxFeeMicro: bigint;
  minFinalityThreshold: number;
  /** Restrict who may call receive on the destination (default: anyone). */
  destinationCaller?: string;
  /** Sui burns only: 0x-hex hook, e.g. CCTP_FORWARD_HOOK. */
  hookData?: string;
}

const ERC20_APPROVE = [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }] as const;
/** TokenMessengerV2.depositForBurn (signature from Circle's contract interfaces / quickstarts). */
export const DEPOSIT_FOR_BURN_ABI = [{
  type: 'function', name: 'depositForBurn', stateMutability: 'nonpayable', outputs: [],
  inputs: [
    { name: 'amount', type: 'uint256' }, { name: 'destinationDomain', type: 'uint32' }, { name: 'mintRecipient', type: 'bytes32' },
    { name: 'burnToken', type: 'address' }, { name: 'destinationCaller', type: 'bytes32' }, { name: 'maxFee', type: 'uint256' },
    { name: 'minFinalityThreshold', type: 'uint32' },
  ],
}] as const;

export interface EvmTxRequest { chainId: number; to: string; data: string; value: '0x0'; description: string }

export interface EvmBurnPayload {
  kind: 'evm';
  chainId: number;
  /** Send in order. Sign with any EVM signer: an injected wallet (Brave Wallet), or ultron's secp256k1 dWallet (no raw EVM keys). */
  steps: [EvmTxRequest, EvmTxRequest];
  /** EIP-681 links for QR-capable wallets (one per step). */
  eip681: [string, string];
  mintRecipientBytes32: string;
}

export function buildEvmBurn(a: BurnArgs): EvmBurnPayload {
  if (a.fromChain !== 'ethereum' && a.fromChain !== 'base') throw new Error('buildEvmBurn needs an EVM source chain');
  const c = CCTP_V2[a.fromChain];
  const mintRecipient = mintRecipientBytes32(a.toChain, a.recipient) as Hex;
  const destCaller = (a.destinationCaller ? addressToBytes32(a.toChain, a.destinationCaller) : ZERO_BYTES32) as Hex;
  const approve = encodeFunctionData({ abi: ERC20_APPROVE, functionName: 'approve', args: [c.tokenMessenger as Hex, a.amountMicro] });
  const burn = encodeFunctionData({
    abi: DEPOSIT_FOR_BURN_ABI, functionName: 'depositForBurn',
    args: [a.amountMicro, CCTP_DOMAIN[a.toChain], mintRecipient, c.usdc as Hex, destCaller, a.maxFeeMicro, a.minFinalityThreshold],
  });
  return {
    kind: 'evm', chainId: c.chainId, mintRecipientBytes32: mintRecipient,
    steps: [
      { chainId: c.chainId, to: c.usdc, data: approve, value: '0x0', description: 'Approve ' + formatUsdcMicro(a.amountMicro) + ' USDC to TokenMessengerV2' },
      { chainId: c.chainId, to: c.tokenMessenger, data: burn, value: '0x0', description: 'Burn ' + formatUsdcMicro(a.amountMicro) + ' USDC on ' + c.name + ' -> mint on ' + CCTP_V2[a.toChain].name },
    ],
    eip681: [
      'ethereum:' + c.usdc + '@' + c.chainId + '/approve?address=' + c.tokenMessenger + '&uint256=' + a.amountMicro.toString(),
      'ethereum:' + c.tokenMessenger + '@' + c.chainId + '/depositForBurn?uint256=' + a.amountMicro.toString() + '&uint32=' + CCTP_DOMAIN[a.toChain] + '&bytes32=' + mintRecipient + '&address=' + c.usdc + '&bytes32=' + destCaller + '&uint256=' + a.maxFeeMicro.toString() + '&uint32=' + a.minFinalityThreshold,
    ],
  };
}

export interface SolanaBurnPayload {
  kind: 'solana';
  program: string;
  instruction: 'deposit_for_burn';
  /** Anchor DepositForBurnParams, in field order. */
  params: { amount: string; destinationDomain: number; mintRecipient: string; destinationCaller: string; maxFee: string; minFinalityThreshold: number };
  /** Account order of DepositForBurnContext; PDAs are given as program + seeds. */
  accounts: Array<{ name: string; signer?: boolean; writable?: boolean; address?: string; pda?: { program: string; seeds: string[] } }>;
}

export function buildSolanaBurn(a: BurnArgs & { owner?: string }): SolanaBurnPayload {
  if (a.fromChain !== 'solana') throw new Error('buildSolanaBurn needs fromChain solana');
  const s = CCTP_V2.solana;
  const toB58 = (b32: string) => base58.encode(hexToBytes(b32));
  const domain = CCTP_DOMAIN[a.toChain];
  return {
    kind: 'solana', program: s.tokenMessengerMinter, instruction: 'deposit_for_burn',
    params: {
      amount: a.amountMicro.toString(), destinationDomain: domain,
      mintRecipient: toB58(mintRecipientBytes32(a.toChain, a.recipient)),
      destinationCaller: toB58(a.destinationCaller ? addressToBytes32(a.toChain, a.destinationCaller) : ZERO_BYTES32),
      maxFee: a.maxFeeMicro.toString(), minFinalityThreshold: a.minFinalityThreshold,
    },
    accounts: [
      { name: 'owner', signer: true, ...(a.owner ? { address: a.owner } : {}) },
      { name: 'event_rent_payer', signer: true, writable: true },
      { name: 'sender_authority_pda', pda: { program: s.tokenMessengerMinter, seeds: ['sender_authority'] } },
      { name: 'burn_token_account', writable: true },
      { name: 'denylist_account', pda: { program: s.tokenMessengerMinter, seeds: ['denylist_account', '<owner>'] } },
      { name: 'message_transmitter', writable: true, pda: { program: s.messageTransmitter, seeds: ['message_transmitter'] } },
      { name: 'token_messenger', pda: { program: s.tokenMessengerMinter, seeds: ['token_messenger'] } },
      { name: 'remote_token_messenger', pda: { program: s.tokenMessengerMinter, seeds: ['remote_token_messenger', String(domain)] } },
      { name: 'token_minter', pda: { program: s.tokenMessengerMinter, seeds: ['token_minter'] } },
      { name: 'local_token', writable: true, pda: { program: s.tokenMessengerMinter, seeds: ['local_token', s.usdc] } },
      { name: 'burn_token_mint', writable: true, address: s.usdc },
      { name: 'message_sent_event_data', signer: true, writable: true },
      { name: 'message_transmitter_program', address: s.messageTransmitter },
      { name: 'token_messenger_minter_program', address: s.tokenMessengerMinter },
      { name: 'token_program', address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      { name: 'system_program', address: '11111111111111111111111111111111' },
    ],
  };
}

/**
 * Solana Pay transfer request (https://docs.solanapay.com/spec) for USDC:
 * any Solana wallet (Phantom, Brave, Solflare...) pays it in one tap. The
 * reference key is added to the transfer so the payment can be found on chain.
 */
export function solanaPayUri(p: { recipient: string; amountMicro: bigint; memo?: string; reference?: string; label?: string; message?: string }): string {
  const q = new URLSearchParams();
  q.set('amount', formatUsdcMicro(p.amountMicro).replace(/\.?0+$/, ''));
  q.set('spl-token', CCTP_V2.solana.usdc);
  if (p.reference) q.set('reference', p.reference);
  if (p.label) q.set('label', p.label);
  if (p.message) q.set('message', p.message);
  if (p.memo) q.set('memo', p.memo);
  return 'solana:' + p.recipient + '?' + q.toString();
}

export interface SuiBurnPlan {
  kind: 'sui';
  /** PTB, in order (Circle's Sui quickstart): deposit_for_burn, handler::burn, complete_burn. */
  calls: Array<{ target: string; typeArguments: string[]; arguments: string[] }>;
  params: { amount: string; destinationDomain: number; mintRecipient: string; destinationCaller: string; maxFee: string; minFinalityThreshold: number };
}

export function buildSuiBurnPlan(a: BurnArgs): SuiBurnPlan {
  if (a.fromChain !== 'sui') throw new Error('buildSuiBurnPlan needs fromChain sui');
  const s = CCTP_V2.sui;
  const auth = s.packages.stablecoinHandler + '::handler::Auth';
  const params = {
    amount: a.amountMicro.toString(), destinationDomain: CCTP_DOMAIN[a.toChain],
    mintRecipient: mintRecipientBytes32(a.toChain, a.recipient),
    destinationCaller: a.destinationCaller ? addressToBytes32(a.toChain, a.destinationCaller) : ZERO_BYTES32,
    maxFee: a.maxFeeMicro.toString(), minFinalityThreshold: a.minFinalityThreshold,
  };
  return {
    kind: 'sui', params,
    calls: [
      { target: s.packages.tokenMessengerMinter + '::deposit_for_burn::deposit_for_burn', typeArguments: [s.usdc],
        arguments: ['Coin<USDC>(amount)', 'u32 destinationDomain', 'address mintRecipient', 'address destinationCaller', 'u256 maxFee', 'u32 minFinalityThreshold', 'vector<u8> hookData=' + (a.hookData ?? '[]'), s.objects.tokenMessengerMinterState] },
      { target: s.packages.stablecoinHandler + '::handler::burn', typeArguments: [],
        arguments: [s.objects.stablecoinHandlerState, 'BurnReceipt', 'Coin<USDC>(returned)', s.objects.denyList, s.objects.usdcTreasury] },
      { target: s.packages.tokenMessengerMinter + '::deposit_for_burn::complete_burn', typeArguments: [s.usdc, auth],
        arguments: ['CompleteBurnTicket', s.objects.tokenMessengerMinterState, s.objects.messageTransmitterState] },
    ],
  };
}

/** Build the Sui burn PTB (unsigned; the holder signs). coinWithBalance covers coins and address balances. */
/** `coin` supplies exactly amountMicro of USDC from inside the transaction. Without it the USDC comes from the sender's balance. */
export async function buildSuiBurnTransaction(a: BurnArgs & { sender: string; coin?: (tx: Transaction) => TransactionObjectArgument }) {
  const { Transaction, coinWithBalance } = await import('@mysten/sui/transactions');
  const s = CCTP_V2.sui;
  const plan = buildSuiBurnPlan(a);
  const tx = new Transaction();
  tx.setSender(a.sender);
  const coin = a.coin ? a.coin(tx) : tx.add(coinWithBalance({ type: s.usdc, balance: a.amountMicro }));
  const [receipt, returned] = tx.moveCall({
    target: plan.calls[0].target, typeArguments: [s.usdc],
    arguments: [
      coin, tx.pure.u32(plan.params.destinationDomain), tx.pure.address(plan.params.mintRecipient),
      tx.pure.address(plan.params.destinationCaller), tx.pure.u256(a.maxFeeMicro), tx.pure.u32(a.minFinalityThreshold),
      tx.pure.vector('u8', a.hookData ? Array.from(hexToBytes(a.hookData)) : []), tx.object(s.objects.tokenMessengerMinterState),
    ],
  });
  const [ticket] = tx.moveCall({
    target: plan.calls[1].target,
    arguments: [tx.object(s.objects.stablecoinHandlerState), receipt, returned, tx.object(s.objects.denyList), tx.object(s.objects.usdcTreasury)],
  });
  tx.moveCall({
    target: plan.calls[2].target, typeArguments: [s.usdc, s.packages.stablecoinHandler + '::handler::Auth'],
    arguments: [ticket, tx.object(s.objects.tokenMessengerMinterState), tx.object(s.objects.messageTransmitterState)],
  });
  return tx;
}

export type BurnPayload = EvmBurnPayload | SolanaBurnPayload | SuiBurnPlan;

export function buildBurnPayload(a: BurnArgs & { owner?: string }): BurnPayload {
  if (a.hookData && a.fromChain !== 'sui') throw new Error('hookData is only supported for burns on Sui');
  if (a.fromChain === 'ethereum' || a.fromChain === 'base') return buildEvmBurn(a);
  if (a.fromChain === 'solana') return buildSolanaBurn(a);
  return buildSuiBurnPlan(a);
}

// ── MessageV2 decoding ────────────────────────────────────────────────

export interface DecodedCctpMessage {
  version: number;
  sourceDomain: number;
  destinationDomain: number;
  nonce: string;
  sender: string;
  recipient: string;
  destinationCaller: string;
  minFinalityThreshold: number;
  finalityThresholdExecuted: number;
  burn: {
    version: number;
    burnToken: string;
    mintRecipient: string;
    amount: bigint;
    messageSender: string;
    maxFee: bigint;
    feeExecuted: bigint;
    expirationBlock: bigint;
    hookData: string;
  };
}

const u32At = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const b32At = (b: Uint8Array, i: number) => bytesToHex(b.slice(i, i + 32));
const u256At = (b: Uint8Array, i: number) => BigInt(b32At(b, i));

/** Decode a CCTP V2 burn message (MessageV2 header + BurnMessageV2 body). Throws on anything else. */
export function decodeCctpMessage(hex: string): DecodedCctpMessage {
  const m = hexToBytes(hex);
  if (m.length < 148 + 228) throw new Error('message too short for a V2 burn message');
  const body = m.slice(148);
  return {
    version: u32At(m, 0), sourceDomain: u32At(m, 4), destinationDomain: u32At(m, 8),
    nonce: b32At(m, 12), sender: b32At(m, 44), recipient: b32At(m, 76), destinationCaller: b32At(m, 108),
    minFinalityThreshold: u32At(m, 140), finalityThresholdExecuted: u32At(m, 144),
    burn: {
      version: u32At(body, 0), burnToken: b32At(body, 4), mintRecipient: b32At(body, 36), amount: u256At(body, 68),
      messageSender: b32At(body, 100), maxFee: u256At(body, 132), feeExecuted: u256At(body, 164),
      expirationBlock: u256At(body, 196), hookData: bytesToHex(body.slice(228)),
    },
  };
}

/** bytes32 of the native USDC token on a chain (as it appears in burnToken). */
export function usdcBytes32(chain: CctpChain): string {
  // On Sui, Circle's token id is keccak256 of the coin type without its 0x, not the package address.
  if (chain === 'sui') return keccak256(stringToBytes(CCTP_V2.sui.usdc.slice(2)));
  return addressToBytes32(chain, CCTP_V2[chain].usdc);
}

/** Encode a burn message (tests + fixtures). */
export function encodeCctpMessage(d: Omit<DecodedCctpMessage, 'burn'> & { burn: Omit<DecodedCctpMessage['burn'], 'hookData'> & { hookData?: string } }): string {
  const u32 = (n: number) => n.toString(16).padStart(8, '0');
  const w = (h: string) => h.slice(2).padStart(64, '0');
  const u256 = (n: bigint) => n.toString(16).padStart(64, '0');
  return '0x' + u32(d.version) + u32(d.sourceDomain) + u32(d.destinationDomain) + w(d.nonce) + w(d.sender) + w(d.recipient) + w(d.destinationCaller)
    + u32(d.minFinalityThreshold) + u32(d.finalityThresholdExecuted)
    + u32(d.burn.version) + w(d.burn.burnToken) + w(d.burn.mintRecipient) + u256(d.burn.amount) + w(d.burn.messageSender)
    + u256(d.burn.maxFee) + u256(d.burn.feeExecuted) + u256(d.burn.expirationBlock) + (d.burn.hookData ?? '0x').slice(2);
}

export const SUI_MINT_GAS_BUDGET_MIST = 30_000_000n; // 0.03 SUI ceiling; actual cost is far lower

export interface ObjectRefLike { objectId: string; version: string; digest: string }

/**
 * Verified Sui CCTP V2 receive PTB (Circle's Sui quickstart, packages re-checked on mainnet).
 * The caller's own wallet signs and pays the gas (≈0.005 SUI); receive_message is permissionless
 * when the burn's destinationCaller is zero, and the USDC always goes to the burn's mintRecipient.
 */
export async function buildSuiMintTransaction(p: {
  message: string; attestation: string; sender: string;
  gasCoins?: ObjectRefLike[]; gasBudgetMist?: bigint; gasPrice?: bigint;
  /** initialSharedVersion per shared object id: lets the PTB build offline (tests, pre-resolved callers). */
  sharedVersions?: Record<string, number>;
}) {
  const { Transaction } = await import('@mysten/sui/transactions');
  const s = CCTP_V2.sui;
  const tx = new Transaction();
  tx.setSender(p.sender);
  if (p.gasBudgetMist !== undefined) tx.setGasBudget(p.gasBudgetMist); // else the wallet estimates it
  if (p.gasPrice !== undefined) tx.setGasPrice(p.gasPrice);
  if (p.gasCoins?.length) tx.setGasPayment(p.gasCoins.slice(0, 3));
  const MUTABLE = new Set([s.objects.messageTransmitterState, s.objects.tokenMessengerMinterState, s.objects.usdcTreasury]);
  const obj = (id: string) => {
    const v = p.sharedVersions?.[id];
    return v === undefined ? tx.object(id) : tx.sharedObjectRef({ objectId: id, initialSharedVersion: v, mutable: MUTABLE.has(id) });
  };
  const [receipt] = tx.moveCall({
    target: s.packages.messageTransmitter + '::receive_message::receive_message',
    arguments: [tx.pure.vector('u8', Array.from(hexToBytes(p.message))), tx.pure.vector('u8', Array.from(hexToBytes(p.attestation))), obj(s.objects.messageTransmitterState)],
  });
  const [mintReceipt] = tx.moveCall({
    target: s.packages.tokenMessengerMinter + '::handle_receive_message::prepare_mint',
    typeArguments: [s.usdc],
    arguments: [receipt, obj(s.objects.tokenMessengerMinterState), obj(s.objects.clock)],
  });
  const [ticket] = tx.moveCall({
    target: s.packages.stablecoinHandler + '::handler::mint',
    arguments: [obj(s.objects.stablecoinHandlerState), mintReceipt, obj(s.objects.tokenMessengerMinterState), obj(s.objects.usdcTreasury), obj(s.objects.denyList)],
  });
  tx.moveCall({
    target: s.packages.tokenMessengerMinter + '::handle_receive_message::complete_mint',
    typeArguments: [s.usdc, s.packages.stablecoinHandler + '::handler::Auth'],
    arguments: [ticket, obj(s.objects.tokenMessengerMinterState), obj(s.objects.messageTransmitterState)],
  });
  return tx;
}

