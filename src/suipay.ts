/**
 * SuiPay (Sui Agent Payments): protocol helpers, PTB builders and read helpers for Mysten's LIVE mainnet package.
 *
 * Verified 2026-12-19 against the on-chain disassembly of
 * 0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e (v1), @mysten-incubation/suipay-buyer 0.4.0,
 * and live mainnet transactions (DAgWVSjn… = settle_policy_to_refund_vault, 7AuSxkcG… = policy + grant in one PTB).
 *
 * No private keys here: builders return a Transaction that the owner's or the agent's own wallet signs.
 */
import { Transaction, coinWithBalance, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { normalizeStructTag, normalizeSuiAddress } from '@mysten/sui/utils';

// ─── Mainnet constants ───────────────────────────────────────────────

export type SuiPayNetwork = 'sui:mainnet' | 'sui:testnet';

export const SUIPAY_MAINNET_PACKAGE = '0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e';
/** Shared ExclusionDirectory (initial shared version 2); the directory half of offer.registryIdentity. */
export const SUIPAY_MAINNET_EXCLUSION_DIRECTORY = '0x7daf93f5df6656826d6f4e59398b756ffcf7d56929f4e299c6b70a6a548fdcb1';
/** Shared RefundConfig (initial shared version 2), passed to the *_to_refund_vault settles. */
export const SUIPAY_MAINNET_REFUND_CONFIG = '0x0b36bac32e89864e1c4b2e183a4ada666c9b3baa8dc4955bd96d4442c25cfbf5';
export const SUIPAY_MAINNET_GATEWAY = 'https://suipay-gateway.sui.io';
export const SUI_CLOCK = '0x6';
export const SUIPAY_USDC: Record<SuiPayNetwork, string> = {
  'sui:mainnet': '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
  'sui:testnet': '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
};
export const SUIPAY_GRAPHQL: Record<SuiPayNetwork, string> = {
  'sui:mainnet': 'https://graphql.mainnet.sui.io/graphql',
  'sui:testnet': 'https://graphql.testnet.sui.io/graphql',
};

export interface SuiPayDeployment { packageId: string; exclusionDirectoryId: string; refundConfigId: string }
export const SUIPAY_MAINNET: SuiPayDeployment = {
  packageId: SUIPAY_MAINNET_PACKAGE,
  exclusionDirectoryId: SUIPAY_MAINNET_EXCLUSION_DIRECTORY,
  refundConfigId: SUIPAY_MAINNET_REFUND_CONFIG,
};

type U64In = bigint | number | string;
const ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const SA = 'spend_account';

function addr(a: string, what: string): string {
  if (typeof a !== 'string' || !ADDR.test(a.trim())) throw new Error(what + ' must be a 0x Sui address');
  return normalizeSuiAddress(a.trim());
}
function u64(v: U64In, what: string): bigint {
  let b = -1n;
  if (typeof v === 'bigint') b = v;
  else if (typeof v === 'number') b = Number.isSafeInteger(v) ? BigInt(v) : -1n;
  else if (/^\d+$/.test(String(v).trim())) b = BigInt(String(v).trim());
  if (b < 0n || b > 0xffffffffffffffffn) throw new Error(what + ' must be a u64');
  return b;
}
function positive(v: U64In, what: string): bigint {
  const b = u64(v, what);
  if (b === 0n) throw new Error(what + ' must be greater than 0');
  return b;
}

// ─── Bytes / hashes ──────────────────────────────────────────────────

export function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (h.length % 2 || !/^[0-9a-fA-F]*$/.test(h)) throw new Error('invalid hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function bytesToBase64(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}
export function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
export function bytesToBase64Url(b: Uint8Array): string {
  return bytesToBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}
const enc = new TextEncoder();

/** challenge_id_hash (paymentIdHash) = SHA-256(utf8(challengeId)). */
export async function suiPayChallengeIdHash(challengeId: string): Promise<Uint8Array> {
  if (!challengeId || !challengeId.trim()) throw new Error('challengeId is required');
  return sha256(enc.encode(challengeId));
}
/** terms_hash = SHA-256(utf8(offer.digest)). */
export async function suiPayTermsHash(digest: string): Promise<Uint8Array> {
  if (!digest || !digest.trim()) throw new Error('offer.digest is required');
  return sha256(enc.encode(digest));
}
/** body_hash on the wire = base64url(SHA-256(body bytes)). */
export async function suiPayBodyHash(body: string | Uint8Array | null | undefined): Promise<string> {
  const b = body == null ? new Uint8Array() : typeof body === 'string' ? enc.encode(body) : body;
  return bytesToBase64Url(await sha256(b));
}

function uleb128(n: number): number[] {
  const out: number[] = [];
  do { let b = n & 127; n >>>= 7; if (n !== 0) b |= 128; out.push(b); } while (n !== 0);
  return out;
}
function bcsVec(b: Uint8Array): number[] { return [...uleb128(b.length), ...b]; }
function u64le(v: bigint): number[] {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, true);
  return [...out];
}
/** Coin type as the Move type name prints it: 64-hex package address, no 0x. */
export function canonicalCoinTypeBytes(coinType: string): Uint8Array {
  const n = normalizeStructTag(coinType.trim()).replace(/0x([0-9a-f]{64})/g, '$1');
  if (!/^[0-9a-f]{64}::/.test(n)) throw new Error('coin type must have a numeric package address');
  return enc.encode(n);
}
/** Offer-exclusion key: SHA-256(bcs(domain) | bcs(SHA-256(challengeId)) | u64le(amount) | bcs(coinType) | recipient). */
export async function suiPayOfferExclusionKey(p: { challengeId: string; amount: U64In; coinType: string; recipient: string }): Promise<Uint8Array> {
  const pre = [
    ...bcsVec(enc.encode('suipay:offer-exclusion:v1')),
    ...bcsVec(await suiPayChallengeIdHash(p.challengeId)),
    ...u64le(u64(p.amount, 'amount')),
    ...bcsVec(canonicalCoinTypeBytes(p.coinType)),
    ...hexToBytes(addr(p.recipient, 'recipient')),
  ];
  return sha256(Uint8Array.from(pre));
}
export const SUIPAY_REGISTRY_SHARDS = 16;
export function suiPayRegistryShardIndex(key: Uint8Array): number {
  if (key.length !== 32) throw new Error('exclusion key must be 32 bytes');
  return key[0] % SUIPAY_REGISTRY_SHARDS;
}
/** Shard of the RecipientRegistry a settlement for these terms must use. */
export async function suiPaySettlementShard(p: { challengeId: string; amount: U64In; coinType: string; recipient: string }): Promise<number> {
  return suiPayRegistryShardIndex(await suiPayOfferExclusionKey(p));
}

/** offer.registryIdentity = "<packageId>::<directoryId>". */
export function parseRegistryIdentity(s: string | undefined): { packageId: string; directoryId: string } | null {
  if (!s) return null;
  const i = s.indexOf('::');
  if (i <= 0) return null;
  const packageId = s.slice(0, i), directoryId = s.slice(i + 2);
  if (!ADDR.test(packageId) || !ADDR.test(directoryId) || directoryId.includes('::')) return null;
  return { packageId: normalizeSuiAddress(packageId), directoryId: normalizeSuiAddress(directoryId) };
}

function targetHashBytes(h: string): Uint8Array {
  const t = h.trim();
  const hex = t.replace(/^0x/, '');
  const b = /^[0-9a-fA-F]{64}$/.test(hex) ? hexToBytes(hex) : base64ToBytes(t);
  if (b.length !== 32) throw new Error('targetHash must be 32 bytes (hex or base64)');
  return b;
}
export function suiPayTargetHashHex(h: string): string { return bytesToHex(targetHashBytes(h)); }

// ─── Owner PTB builders (spend_account) ──────────────────────────────

export function buildCreateAccountTx(p: { sender: string; coinType?: string; funding: U64In; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const coinType = p.coinType ?? SUIPAY_USDC['sui:mainnet'];
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  const funding = coinWithBalance({ type: coinType, balance: u64(p.funding, 'funding') });
  tx.moveCall({ target: d.packageId + '::' + SA + '::create_account_limited', typeArguments: [coinType], arguments: [tx.object(d.exclusionDirectoryId), funding] });
  return tx;
}

export function buildFundAccountTx(p: { sender: string; accountId: string; coinType?: string; amount: U64In; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const coinType = p.coinType ?? SUIPAY_USDC['sui:mainnet'];
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  const funding = coinWithBalance({ type: coinType, balance: u64(p.amount, 'amount') });
  tx.moveCall({ target: d.packageId + '::' + SA + '::fund_account_limited', typeArguments: [coinType], arguments: [tx.object(d.exclusionDirectoryId), tx.object(addr(p.accountId, 'accountId')), funding] });
  return tx;
}

export function buildWithdrawToOwnerTx(p: { sender: string; accountId: string; coinType?: string; amount: U64In; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({ target: d.packageId + '::' + SA + '::withdraw_to_owner', typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']], arguments: [tx.object(addr(p.accountId, 'accountId')), tx.pure.u64(u64(p.amount, 'amount'))] });
  return tx;
}

export type AccountLifecycle = 'pause' | 'resume' | 'revoke';
export function buildAccountLifecycleTx(p: { sender: string; accountId: string; action: AccountLifecycle; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const fn = ({ pause: 'pause_account', resume: 'resume_account', revoke: 'revoke_account_and_refund_balance' } as Record<string, string>)[p.action];
  if (!fn) throw new Error('action must be pause, resume or revoke');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({ target: d.packageId + '::' + SA + '::' + fn, typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']], arguments: [tx.object(addr(p.accountId, 'accountId'))] });
  return tx;
}
type AcctRef = { sender: string; accountId: string; coinType?: string };
export const buildPauseAccountTx = (p: AcctRef) => buildAccountLifecycleTx({ ...p, action: 'pause' });
export const buildResumeAccountTx = (p: AcctRef) => buildAccountLifecycleTx({ ...p, action: 'resume' });
export const buildRevokeAccountAndRefundTx = (p: AcctRef) => buildAccountLifecycleTx({ ...p, action: 'revoke' });

export interface PolicyTargetInput {
  /** 32-byte target hash (hex, or base64 as GraphQL renders it): the 402 offer's target_hash. */
  targetHash: string;
  recipient: string;
  maxPerPayment: U64In;
}

function addPolicyTargets(tx: Transaction, packageId: string, targets: PolicyTargetInput[]) {
  if (!targets.length) throw new Error('at least one policy target is required');
  const results = targets.map((t) => tx.moveCall({
    target: packageId + '::' + SA + '::new_policy_target',
    arguments: [tx.pure.vector('u8', Array.from(targetHashBytes(t.targetHash))), tx.pure.address(addr(t.recipient, 'recipient')), tx.pure.u64(u64(t.maxPerPayment, 'target maxPerPayment'))],
  }));
  return tx.makeMoveVec({ type: packageId + '::' + SA + '::PolicyTarget', elements: results });
}

export interface SpendPolicyInput {
  targets: PolicyTargetInput[];
  totalCap: U64In;
  maxPerPayment: U64In;
  /** 0 / omitted = no expiry. */
  expiresAtMs?: U64In;
}

export function buildCreateSpendPolicyTx(p: { sender: string; accountId: string; policy: SpendPolicyInput; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  const vec = addPolicyTargets(tx, d.packageId, p.policy.targets);
  tx.moveCall({
    target: d.packageId + '::' + SA + '::create_spend_policy',
    typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']],
    arguments: [tx.object(addr(p.accountId, 'accountId')), vec, tx.pure.u64(positive(p.policy.totalCap, 'totalCap')), tx.pure.u64(positive(p.policy.maxPerPayment, 'maxPerPayment')), tx.pure.u64(u64(p.policy.expiresAtMs ?? 0, 'expiresAtMs'))],
  });
  return tx;
}

export type PolicyLifecycle = 'pause' | 'resume' | 'revoke';
export function buildPolicyLifecycleTx(p: { sender: string; accountId: string; policyId: U64In; action: PolicyLifecycle; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const fn = ({ pause: 'pause_policy', resume: 'resume_policy', revoke: 'revoke_policy' } as Record<string, string>)[p.action];
  if (!fn) throw new Error('action must be pause, resume or revoke');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({ target: d.packageId + '::' + SA + '::' + fn, typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']], arguments: [tx.object(addr(p.accountId, 'accountId')), tx.pure.u64(u64(p.policyId, 'policyId'))] });
  return tx;
}

export interface GrantLimitsInput {
  delegate: string;
  /** Grant total budget (Option<u64>; null = none). */
  totalBudget: U64In | null;
  maxPerPayment: U64In | null;
  /** 0 / omitted = no expiry (policy grants only; open-recipient grants need a future expiry). */
  expiresAtMs?: U64In;
}
const opt = (v: U64In | null | undefined, what: string) => (v == null || v === '' ? null : u64(v, what));

/** create_spend_policy + create_policy_grant in one PTB, feeding the new policy id into the grant (as the live console does). */
export function buildCreatePolicyAndGrantTx(p: { sender: string; accountId: string; policy: SpendPolicyInput; grant: GrantLimitsInput; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const coinType = p.coinType ?? SUIPAY_USDC['sui:mainnet'];
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  const targets = addPolicyTargets(tx, d.packageId, p.policy.targets);
  const policyId = tx.moveCall({
    target: d.packageId + '::' + SA + '::create_spend_policy',
    typeArguments: [coinType],
    arguments: [tx.object(addr(p.accountId, 'accountId')), targets, tx.pure.u64(positive(p.policy.totalCap, 'totalCap')), tx.pure.u64(positive(p.policy.maxPerPayment, 'maxPerPayment')), tx.pure.u64(u64(p.policy.expiresAtMs ?? 0, 'expiresAtMs'))],
  });
  const ids = tx.makeMoveVec({ type: 'u64', elements: [policyId] });
  tx.moveCall({
    target: d.packageId + '::' + SA + '::create_policy_grant',
    typeArguments: [coinType],
    arguments: [
      tx.object(addr(p.accountId, 'accountId')),
      tx.pure.address(addr(p.grant.delegate, 'delegate')),
      tx.pure.option('u64', opt(p.grant.totalBudget, 'totalBudget')),
      tx.pure.option('u64', opt(p.grant.maxPerPayment, 'maxPerPayment')),
      tx.pure.u64(u64(p.grant.expiresAtMs ?? 0, 'expiresAtMs')),
      ids,
    ],
  });
  return tx;
}

/** Grant bound to existing policy ids. */
export function buildCreatePolicyGrantTx(p: { sender: string; accountId: string; policyIds: U64In[]; grant: GrantLimitsInput; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  if (!p.policyIds.length) throw new Error('at least one policy id is required');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({
    target: d.packageId + '::' + SA + '::create_policy_grant',
    typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']],
    arguments: [
      tx.object(addr(p.accountId, 'accountId')),
      tx.pure.address(addr(p.grant.delegate, 'delegate')),
      tx.pure.option('u64', opt(p.grant.totalBudget, 'totalBudget')),
      tx.pure.option('u64', opt(p.grant.maxPerPayment, 'maxPerPayment')),
      tx.pure.u64(u64(p.grant.expiresAtMs ?? 0, 'expiresAtMs')),
      tx.pure.vector('u64', p.policyIds.map((x) => u64(x, 'policyId'))),
    ],
  });
  return tx;
}

export function buildCreateOpenRecipientGrantTx(p: { sender: string; accountId: string; grant: GrantLimitsInput; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const expires = u64(p.grant.expiresAtMs ?? 0, 'expiresAtMs');
  if (expires <= 0n) throw new Error('open-recipient grants need a future expiresAtMs');
  if (p.grant.totalBudget == null || p.grant.maxPerPayment == null) throw new Error('open-recipient grants need totalBudget and maxPerPayment');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({
    target: d.packageId + '::' + SA + '::create_open_recipient_grant',
    typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']],
    arguments: [
      tx.object(addr(p.accountId, 'accountId')),
      tx.pure.address(addr(p.grant.delegate, 'delegate')),
      tx.pure.option('u64', u64(p.grant.totalBudget, 'totalBudget')),
      tx.pure.option('u64', u64(p.grant.maxPerPayment, 'maxPerPayment')),
      tx.pure.u64(expires),
      tx.object(SUI_CLOCK),
    ],
  });
  return tx;
}

export type GrantLifecycle = 'pause' | 'resume' | 'revoke';
export function buildGrantLifecycleTx(p: { sender: string; grantId: string; action: GrantLifecycle; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const fn = ({ pause: 'pause_grant', resume: 'resume_grant', revoke: 'revoke_grant' } as Record<string, string>)[p.action];
  if (!fn) throw new Error('action must be pause, resume or revoke');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({ target: d.packageId + '::' + SA + '::' + fn, typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']], arguments: [tx.object(addr(p.grantId, 'grantId'))] });
  return tx;
}
type GrantRef = { sender: string; grantId: string; coinType?: string };
export const buildPauseGrantTx = (p: GrantRef) => buildGrantLifecycleTx({ ...p, action: 'pause' });
export const buildResumeGrantTx = (p: GrantRef) => buildGrantLifecycleTx({ ...p, action: 'resume' });
export const buildRevokeGrantTx = (p: GrantRef) => buildGrantLifecycleTx({ ...p, action: 'revoke' });

export function buildTightenGrantLimitsTx(p: { sender: string; grantId: string; newTotalBudget: U64In | null; newExpiresAtMs?: U64In; coinType?: string; deployment?: SuiPayDeployment }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  tx.moveCall({
    target: d.packageId + '::' + SA + '::tighten_grant_limits',
    typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']],
    arguments: [tx.object(addr(p.grantId, 'grantId')), tx.pure.option('u64', opt(p.newTotalBudget, 'newTotalBudget')), tx.pure.u64(u64(p.newExpiresAtMs ?? 0, 'newExpiresAtMs'))],
  });
  return tx;
}

// ─── Delegate / payer PTB builders ───────────────────────────────────

export interface RefundTerms {
  chainId: U64In;
  refundConfigId?: string;
  decideWindowMs: U64In;
  refundWindowMs: U64In;
  /** Offer paymentSalt, passed as its UTF-8 bytes (as the SuiPay SDK does). */
  paymentSalt: string;
  /** Direct refundable settle only: where a refund goes (defaults to the sender). */
  refundTo?: string;
}

export interface SettleBase {
  delegate: string;
  accountId: string;
  grantId: string;
  coinType?: string;
  exclusionDirectoryId?: string;
  recipientRegistryId: string;
  amount: U64In;
  challengeIdHash: Uint8Array;
  termsHash: Uint8Array;
  targetHash: string;
  expiresAtMs: U64In;
  deployment?: SuiPayDeployment;
}

function refundArgs(tx: Transaction, r: RefundTerms, d: SuiPayDeployment) {
  return [
    tx.pure.u64(u64(r.chainId, 'chainId')),
    tx.object(addr(r.refundConfigId ?? d.refundConfigId, 'refundConfigId')),
    tx.pure.u64(u64(r.decideWindowMs, 'decideWindowMs')),
    tx.pure.u64(u64(r.refundWindowMs, 'refundWindowMs')),
    tx.pure.vector('u8', Array.from(enc.encode(r.paymentSalt))),
  ];
}
function nonEmpty(b: Uint8Array, what: string): Uint8Array {
  if (!b || b.length === 0) throw new Error(what + ' must be non-empty');
  return b;
}

function settleDelegate(kind: 'policy' | 'any', p: SettleBase & { policyId?: U64In; recipient?: string; refund?: RefundTerms }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const tx = new Transaction();
  tx.setSender(addr(p.delegate, 'delegate'));
  const fn = kind === 'policy' ? (p.refund ? 'settle_policy_to_refund_vault' : 'settle_policy') : (p.refund ? 'settle_any_recipient_to_refund_vault' : 'settle_any_recipient');
  const hash = tx.pure.vector('u8', Array.from(targetHashBytes(p.targetHash)));
  tx.moveCall({
    target: d.packageId + '::' + SA + '::' + fn,
    typeArguments: [p.coinType ?? SUIPAY_USDC['sui:mainnet']],
    arguments: [
      tx.object(addr(p.exclusionDirectoryId ?? d.exclusionDirectoryId, 'exclusionDirectoryId')),
      tx.object(addr(p.recipientRegistryId, 'recipientRegistryId')),
      tx.object(addr(p.accountId, 'accountId')),
      tx.object(addr(p.grantId, 'grantId')),
      ...(kind === 'policy' ? [tx.pure.u64(u64(p.policyId ?? 0, 'policyId')), hash] : [tx.pure.address(addr(p.recipient ?? '', 'recipient'))]),
      tx.pure.u64(positive(p.amount, 'amount')),
      tx.pure.vector('u8', Array.from(nonEmpty(p.challengeIdHash, 'challengeIdHash'))),
      tx.pure.vector('u8', Array.from(nonEmpty(p.termsHash, 'termsHash'))),
      ...(kind === 'any' ? [hash] : []),
      tx.pure.u64(positive(p.expiresAtMs, 'expiresAtMs')),
      tx.object(SUI_CLOCK),
      ...(p.refund ? refundArgs(tx, p.refund, d) : []),
    ],
  });
  return tx;
}

type PolicySettle = SettleBase & { policyId: U64In };
type AnySettle = SettleBase & { recipient: string };
export const buildSettlePolicyTx = (p: PolicySettle) => settleDelegate('policy', p);
export const buildSettlePolicyToRefundVaultTx = (p: PolicySettle & { refund: RefundTerms }) => { if (!p.refund) throw new Error('refund terms required'); return settleDelegate('policy', p); };
export const buildSettleAnyRecipientTx = (p: AnySettle) => settleDelegate('any', p);
export const buildSettleAnyRecipientToRefundVaultTx = (p: AnySettle & { refund: RefundTerms }) => { if (!p.refund) throw new Error('refund terms required'); return settleDelegate('any', p); };

export interface DirectSettle {
  sender: string;
  recipient: string;
  coinType?: string;
  /** Where the exact amount comes from. Default: the sender's own coins of this type. */
  coin?: (tx: Transaction) => TransactionObjectArgument;
  amount: U64In;
  /** Raw challenge id; the contract keys the exclusion registry by SHA-256 of these bytes. */
  challengeId: string;
  exclusionDirectoryId?: string;
  recipientRegistryId: string;
  expiresAtMs: U64In;
  deployment?: SuiPayDeployment;
}

/**
 * payment::settle (direct rail): pays amount of coinType from the sender's own coins to recipient. The coin value must
 * equal amount and amount must be >= 100 base units.
 */
export function buildSettleDirectTx(p: DirectSettle): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const coinType = p.coinType ?? SUIPAY_USDC['sui:mainnet'];
  const amount = positive(p.amount, 'amount');
  const tx = new Transaction();
  tx.setSender(addr(p.sender, 'sender'));
  const coin = p.coin ? p.coin(tx) : tx.add(coinWithBalance({ type: coinType, balance: amount }));
  tx.moveCall({
    target: d.packageId + '::payment::settle',
    typeArguments: [coinType],
    arguments: [
      tx.object(addr(p.exclusionDirectoryId ?? d.exclusionDirectoryId, 'exclusionDirectoryId')),
      tx.object(addr(p.recipientRegistryId, 'recipientRegistryId')),
      coin,
      tx.pure.address(addr(p.recipient, 'recipient')),
      tx.pure.vector('u8', Array.from(enc.encode(p.challengeId))),
      tx.pure.u64(amount),
      tx.pure.u64(positive(p.expiresAtMs, 'expiresAtMs')),
      tx.object(SUI_CLOCK),
    ],
  });
  return tx;
}

/**
 * payment::settle_direct_to_refund_vault. Argument roles read off the disassembly:
 * directory, registry, coin, recipient, challenge bytes, amount, chainId, refundConfig, expiresAtMs, clock,
 * decideWindow, refundWindow, salt, refundTo.
 */
export function buildSettleDirectToRefundVaultTx(p: DirectSettle & { refund: RefundTerms }): Transaction {
  const d = p.deployment ?? SUIPAY_MAINNET;
  const coinType = p.coinType ?? SUIPAY_USDC['sui:mainnet'];
  const amount = positive(p.amount, 'amount');
  const tx = new Transaction();
  const sender = addr(p.sender, 'sender');
  tx.setSender(sender);
  const coin = p.coin ? p.coin(tx) : tx.add(coinWithBalance({ type: coinType, balance: amount }));
  tx.moveCall({
    target: d.packageId + '::payment::settle_direct_to_refund_vault',
    typeArguments: [coinType],
    arguments: [
      tx.object(addr(p.exclusionDirectoryId ?? d.exclusionDirectoryId, 'exclusionDirectoryId')),
      tx.object(addr(p.recipientRegistryId, 'recipientRegistryId')),
      coin,
      tx.pure.address(addr(p.recipient, 'recipient')),
      tx.pure.vector('u8', Array.from(enc.encode(p.challengeId))),
      tx.pure.u64(amount),
      tx.pure.u64(u64(p.refund.chainId, 'chainId')),
      tx.object(addr(p.refund.refundConfigId ?? d.refundConfigId, 'refundConfigId')),
      tx.pure.u64(positive(p.expiresAtMs, 'expiresAtMs')),
      tx.object(SUI_CLOCK),
      tx.pure.u64(u64(p.refund.decideWindowMs, 'decideWindowMs')),
      tx.pure.u64(u64(p.refund.refundWindowMs, 'refundWindowMs')),
      tx.pure.vector('u8', Array.from(enc.encode(p.refund.paymentSalt))),
      tx.pure.address(addr(p.refund.refundTo ?? sender, 'refundTo')),
    ],
  });
  return tx;
}

// ─── MPP 402 challenge parsing and proof header ───────────────────────

export type SuiPayRail = 'direct' | 'delegate' | 'recurring';

export interface SuiPayOffer {
  challengeId: string;
  resource: string;
  description: string;
  mimeType: string;
  amount: string;
  asset: string;
  decimals: number;
  network: string;
  payTo: string;
  packageId: string;
  issuedAt: number;
  expiresAt: number;
  digest: string;
  netAmount?: string;
  platformFee?: string;
  digestVersion?: number;
  settlementRail?: SuiPayRail;
  serviceId?: string;
  serviceRevision?: number;
  targetHash?: string;
  authorizationEpoch?: number;
  method?: string;
  path?: string;
  bodyHash?: string;
  contentType?: string;
  intent?: 'charge' | 'subscription';
  periodMs?: number;
  periodCount?: number;
  refundable?: boolean;
  refundWindowMs?: number;
  decideWindowMs?: number;
  chainId?: number;
  paymentSalt?: string;
  refundConfigId?: string;
  refundTo?: string;
  acceptedRails?: SuiPayRail[];
  exclusionProtocolVersion?: number;
  registryIdentity?: string;
  sig?: string;
  sigKid?: string;
  sponsorGasOwner?: string;
  sponsorGasBudget?: string;
  sponsorGasPrice?: string;
  sponsorGasPayment?: string;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function parseParams(input: string): Record<string, string> | null {
  const params: Record<string, string> = {};
  let i = 0;
  const skip = () => { while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++; };
  skip();
  while (i < input.length) {
    const ks = i;
    while (i < input.length && input[i] !== '=') i++;
    if (i >= input.length) return null;
    const key = input.slice(ks, i).trim();
    if (!TOKEN.test(key)) return null;
    i++;
    let value: string;
    if (input[i] === '"') {
      i++;
      let out = '', closed = false;
      while (i < input.length) {
        const ch = input[i];
        if (ch === '\\' && i + 1 < input.length) { out += input[i + 1]; i += 2; continue; }
        if (ch === '"') { i++; closed = true; break; }
        out += ch; i++;
      }
      if (!closed) return null;
      value = out;
    } else {
      const s = i;
      while (i < input.length && input[i] !== ',') i++;
      value = input.slice(s, i).trim();
    }
    params[key] = value;
    skip();
    if (i < input.length) { if (input[i] !== ',') return null; i++; skip(); }
  }
  return params;
}

function splitChallenges(header: string): string[] {
  const value = header.trim();
  const starts: number[] = [];
  let inQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (inQuote) { if (ch === '\\') { i++; continue; } if (ch === '"') inQuote = false; continue; }
    if (ch === '"') { inQuote = true; continue; }
    if (value.startsWith('Payment ', i)) {
      let j = i - 1;
      while (j >= 0 && (value[j] === ' ' || value[j] === '\t')) j--;
      if (j < 0 || value[j] === ',') starts.push(i);
    }
  }
  return starts.map((from, k) => value.slice(from, k + 1 < starts.length ? starts[k + 1] : value.length).replace(/,\s*$/, '').trim());
}

function railOf(s: string): SuiPayRail | null {
  if (s === 'direct' || s === 'delegate') return s;
  if (s === 'recurring' || s === 'subscription') return 'recurring';
  return null;
}

const TOP_LEVEL = new Set(['amount', 'asset', 'currency', 'description', 'externalId', 'recipient', 'subscriptionExpires']);

function decodeSingle(header: string): SuiPayOffer | null {
  const t = header.trim();
  const sp = t.indexOf(' ');
  if (sp === -1 || t.slice(0, sp) !== 'Payment') return null;
  const parsed = parseParams(t.slice(sp + 1));
  if (!parsed) return null;
  let p: Record<string, string> = { ...parsed };
  let intentParam: string | undefined;
  // Official MPP form: method=sui, intent=charge, request=<base64url JSON {amount, currency, recipient, description, methodDetails}>.
  if (parsed.method === 'sui' && parsed.request) {
    if (parsed.intent !== 'charge' && parsed.intent !== 'subscription') return null;
    intentParam = parsed.intent;
    let body: unknown;
    try { body = JSON.parse(new TextDecoder().decode(base64ToBytes(parsed.request))); } catch { return null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const rec = body as Record<string, unknown>;
    const fields: Record<string, string> = {};
    const details = rec.methodDetails;
    if (details !== undefined) {
      if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
      for (const v of Object.values(details)) if (typeof v !== 'string') return null;
      Object.assign(fields, details);
      for (const [k, v] of Object.entries(rec)) {
        if (k === 'methodDetails' || k === 'periodCount' || k === 'periodUnit') continue;
        if (typeof v !== 'string' || !TOP_LEVEL.has(k)) return null;
        if (fields[k] !== undefined && fields[k] !== v) return null;
        fields[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(rec)) { if (typeof v !== 'string') return null; fields[k] = v; }
    }
    if (fields.currency !== undefined) {
      if (fields.asset !== undefined && fields.asset !== fields.currency) return null;
      fields.asset = fields.currency;
    }
    if (parsed.expires !== undefined) {
      if (fields.expires !== undefined && fields.expires !== parsed.expires) return null;
      fields.expires ??= parsed.expires;
    }
    if (!fields.challenge && parsed.id) fields.challenge = parsed.id;
    fields.method ??= 'sui';
    if (fields.method !== 'sui.charge' && fields.method !== 'sui') return null;
    if (fields.intent !== undefined && fields.intent !== parsed.intent) return null;
    if (fields.intent === undefined && parsed.intent === 'subscription') return null;
    p = fields;
  }
  if (p.method === 'sui') p.method = 'sui.charge';
  if (p.method !== 'sui.charge') return null;
  for (const k of ['challenge', 'amount', 'asset', 'decimals', 'network', 'recipient', 'package', 'resource', 'issued', 'expires', 'digest']) if (!p[k]) return null;
  if (!/^\d+$/.test(p.amount) || !/^(?:0|[1-9]\d?)$/.test(p.decimals)) return null;
  const issuedAt = Date.parse(p.issued), expiresAt = Date.parse(p.expires);
  if (Number.isNaN(issuedAt) || Number.isNaN(expiresAt)) return null;
  const o: SuiPayOffer = {
    challengeId: p.challenge, resource: p.resource, description: p.description ?? '', mimeType: p.type ?? 'application/json',
    amount: p.amount, asset: p.asset, decimals: Number(p.decimals), network: p.network, payTo: p.recipient, packageId: p.package,
    issuedAt, expiresAt, digest: p.digest,
  };
  const num = (s: string | undefined) => (s !== undefined && s.trim() !== '' && Number.isFinite(Number(s)) ? Number(s) : undefined);
  if (p.net_amount !== undefined) o.netAmount = p.net_amount;
  if (p.platform_fee !== undefined) o.platformFee = p.platform_fee;
  const dv = num(p.digest_version);
  if (dv === 1 || dv === 2 || dv === 3 || dv === 4) o.digestVersion = dv;
  if (p.settlement_rail !== undefined) { const r = railOf(p.settlement_rail); if (!r) return null; o.settlementRail = r; }
  if (p.service_id !== undefined) o.serviceId = p.service_id;
  if (num(p.service_revision) !== undefined) o.serviceRevision = num(p.service_revision);
  if (p.target_hash !== undefined) o.targetHash = p.target_hash;
  if (num(p.authorization_epoch) !== undefined) o.authorizationEpoch = num(p.authorization_epoch);
  if (p.http_method !== undefined) o.method = p.http_method;
  if (p.http_path !== undefined) o.path = p.http_path;
  if (p.body_hash !== undefined) { if (!/^[A-Za-z0-9_-]{43}$/.test(p.body_hash)) return null; o.bodyHash = p.body_hash; }
  if (p.content_type !== undefined) o.contentType = p.content_type;
  if (p.intent === 'charge' || p.intent === 'subscription') o.intent = p.intent;
  else if (intentParam === 'subscription') o.intent = 'subscription';
  if (num(p.period_ms) !== undefined) o.periodMs = num(p.period_ms);
  if (num(p.period_count) !== undefined) o.periodCount = num(p.period_count);
  if (p.refundable !== undefined) o.refundable = p.refundable === 'true';
  if (num(p.refund_window_ms) !== undefined) o.refundWindowMs = num(p.refund_window_ms);
  if (num(p.decide_window_ms) !== undefined) o.decideWindowMs = num(p.decide_window_ms);
  if (num(p.chain_id) !== undefined) o.chainId = num(p.chain_id);
  if (p.payment_salt !== undefined) o.paymentSalt = p.payment_salt;
  if (p.refund_config_id !== undefined) o.refundConfigId = p.refund_config_id;
  if (p.refund_to !== undefined) o.refundTo = p.refund_to;
  if (p.accepted_rails !== undefined) {
    const rails = p.accepted_rails.split(',').map(railOf);
    if (rails.some((r) => !r)) return null;
    o.acceptedRails = [...new Set(rails as SuiPayRail[])];
  }
  if (p.exclusion_protocol_version !== undefined) { const v = num(p.exclusion_protocol_version); if (v === undefined) return null; o.exclusionProtocolVersion = v; }
  if (p.registry_identity !== undefined) o.registryIdentity = p.registry_identity;
  if (p.sig !== undefined) o.sig = p.sig;
  if (p.sig_kid !== undefined) o.sigKid = p.sig_kid;
  if (p.sponsor_gas_owner !== undefined) o.sponsorGasOwner = p.sponsor_gas_owner;
  if (p.sponsor_gas_budget !== undefined) o.sponsorGasBudget = p.sponsor_gas_budget;
  if (p.sponsor_gas_price !== undefined) o.sponsorGasPrice = p.sponsor_gas_price;
  if (p.sponsor_gas_payment !== undefined) o.sponsorGasPayment = p.sponsor_gas_payment;
  return o;
}

/** True if a WWW-Authenticate header is an MPP Payment challenge with realm=suipay (or method sui). */
export function isSuiPayMppHeader(header: string | null | undefined): boolean {
  return !!header && /(^|,)\s*Payment\s/i.test(header) && (/realm="?suipay/i.test(header) || /method="?sui/i.test(header));
}

/** Decode a WWW-Authenticate header carrying one or more MPP Payment challenges. Prefers the delegate rail when several. */
export function decodeSuiPayChallenge(header: string | null | undefined): SuiPayOffer | null {
  if (!header) return null;
  const parts = splitChallenges(header);
  if (parts.length <= 1) return decodeSingle(header);
  const offers = parts.map(decodeSingle).filter((o): o is SuiPayOffer => !!o);
  return offers.find((o) => offerRail(o) === 'delegate') ?? offers[0] ?? null;
}

export function offerRail(o: SuiPayOffer): SuiPayRail {
  return o.settlementRail ?? o.acceptedRails?.[0] ?? 'direct';
}

/** True when the offer settles on the live package (any rail). */
export function isSuiPayOffer(o: SuiPayOffer | null, packageId = SUIPAY_MAINNET_PACKAGE): o is SuiPayOffer {
  return !!o && ADDR.test(o.packageId) && normalizeSuiAddress(o.packageId) === normalizeSuiAddress(packageId);
}

function canonicalJsonValue(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalJsonValue).join(',') + ']';
  const f = v as Record<string, unknown>;
  return '{' + Object.keys(f).sort().map((k) => JSON.stringify(k) + ':' + canonicalJsonValue(f[k])).join(',') + '}';
}

function flatParams(offer: SuiPayOffer): Record<string, string> {
  const p: Record<string, string> = { amount: offer.amount, asset: offer.asset, network: offer.network, recipient: offer.payTo, package: offer.packageId, resource: offer.resource, digest: offer.digest };
  p.decimals = String(offer.decimals);
  if (typeof offer.description === 'string') p.description = offer.description;
  if (Number.isFinite(offer.issuedAt)) p.issued = new Date(offer.issuedAt).toISOString();
  if (Number.isFinite(offer.expiresAt)) p.expires = new Date(offer.expiresAt).toISOString();
  const map: Array<[keyof SuiPayOffer, string]> = [
    ['netAmount', 'net_amount'], ['platformFee', 'platform_fee'], ['settlementRail', 'settlement_rail'], ['serviceId', 'service_id'],
    ['targetHash', 'target_hash'], ['method', 'http_method'], ['path', 'http_path'], ['bodyHash', 'body_hash'], ['contentType', 'content_type'],
    ['intent', 'intent'], ['paymentSalt', 'payment_salt'], ['refundConfigId', 'refund_config_id'], ['refundTo', 'refund_to'],
    ['sponsorGasOwner', 'sponsor_gas_owner'], ['sponsorGasBudget', 'sponsor_gas_budget'], ['sponsorGasPrice', 'sponsor_gas_price'],
    ['sponsorGasPayment', 'sponsor_gas_payment'], ['registryIdentity', 'registry_identity'], ['sig', 'sig'], ['sigKid', 'sig_kid'],
  ];
  for (const [k, w] of map) if (offer[k] !== undefined) p[w] = String(offer[k]);
  const nums: Array<[keyof SuiPayOffer, string]> = [['digestVersion', 'digest_version'], ['serviceRevision', 'service_revision'], ['authorizationEpoch', 'authorization_epoch'], ['periodMs', 'period_ms'], ['periodCount', 'period_count'], ['refundWindowMs', 'refund_window_ms'], ['decideWindowMs', 'decide_window_ms'], ['chainId', 'chain_id'], ['exclusionProtocolVersion', 'exclusion_protocol_version']];
  for (const [k, w] of nums) if (offer[k] !== undefined) p[w] = String(offer[k]);
  if (offer.refundable !== undefined) p.refundable = offer.refundable ? 'true' : 'false';
  if (offer.acceptedRails !== undefined) p.accepted_rails = offer.acceptedRails.join(',');
  return p;
}

function requestBlob(offer: SuiPayOffer): string {
  const flat = flatParams(offer);
  const details = { ...flat };
  for (const k of ['amount', 'asset', 'recipient', 'description', 'expires']) delete details[k];
  const body: Record<string, unknown> = { amount: flat.amount, currency: flat.asset, methodDetails: details };
  if (flat.recipient !== undefined) body.recipient = flat.recipient;
  if (flat.description !== undefined) body.description = flat.description;
  return bytesToBase64Url(enc.encode(canonicalJsonValue(body)));
}

/**
 * The Authorization value proving a settled MPP payment:
 * Payment <base64url(canonical JSON {challenge:{id, realm:"suipay", method:"sui", intent, request, expires?}, payload:{payer, offer, digest}})>.
 */
function quoteParam(v: string): string {
  return '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Encode a SuiPayOffer as an official MPP WWW-Authenticate challenge header:
 * Payment id="...", realm="suipay", method="sui", intent="charge", request="<base64url>", expires="..."
 */
export function encodeSuiPayChallenge(offer: SuiPayOffer): string {
  const intent = offer.intent === 'subscription' ? 'subscription' : 'charge';
  const parts = [
    'id=' + quoteParam(offer.challengeId),
    'realm="suipay"',
    'method="sui"',
    'intent=' + quoteParam(intent),
    'request=' + quoteParam(requestBlob(offer)),
  ];
  if (Number.isFinite(offer.expiresAt)) parts.push('expires=' + quoteParam(new Date(offer.expiresAt).toISOString()));
  return 'Payment ' + parts.join(', ');
}

export function encodeSuiPayProof(p: { offer: SuiPayOffer; payer: string; txDigest: string }): string {
  const o = p.offer;
  const challenge: Record<string, string> = {
    id: o.challengeId, realm: 'suipay', method: 'sui', intent: o.intent === 'subscription' ? 'subscription' : 'charge', request: requestBlob(o),
  };
  if (Number.isFinite(o.expiresAt)) challenge.expires = new Date(o.expiresAt).toISOString();
  const body = { challenge, payload: { payer: p.payer, offer: bytesToBase64Url(enc.encode(JSON.stringify(o))), digest: p.txDigest } };
  return 'Payment ' + bytesToBase64Url(enc.encode(canonicalJsonValue(body)));
}

export interface SuiPayReceipt { challengeId: string; txDigest: string; network: string; payer: string; amount: string; asset: string; status: 'settled' }

/** Encode a SuiPayReceipt as an official base64url JSON Payment-Receipt response header. */
export function encodeSuiPayReceipt(receipt: SuiPayReceipt): string {
  return bytesToBase64Url(enc.encode(canonicalJsonValue({
    method: 'sui',
    status: receipt.status,
    challenge: receipt.challengeId,
    tx_digest: receipt.txDigest,
    reference: receipt.txDigest,
    payer: receipt.payer,
    amount: receipt.amount,
    asset: receipt.asset,
    network: receipt.network,
  })));
}
/** Decode the Payment-Receipt response header (official base64url JSON, or legacy auth-params). */
export function decodeSuiPayReceipt(header: string | null | undefined): SuiPayReceipt | null {
  if (!header) return null;
  const t = header.trim();
  let p: Record<string, string> | null = null;
  if (/^[A-Za-z0-9_-]+$/.test(t)) {
    try {
      const b = JSON.parse(new TextDecoder().decode(base64ToBytes(t)));
      if (b && typeof b === 'object' && !Array.isArray(b) && Object.values(b).every((v) => typeof v === 'string')) p = b;
    } catch { return null; }
  } else {
    p = parseParams(t.replace(/^Payment\s+/, ''));
  }
  if (!p) return null;
  if (p.method !== 'sui.charge' && p.method !== 'sui') return null;
  if (p.status !== 'success' && p.status !== 'settled') return null;
  const txDigest = p.tx_digest || p.reference;
  if (!p.challenge || !txDigest || !p.payer || !p.amount || !p.asset || !p.network) return null;
  return { challengeId: p.challenge, txDigest, network: p.network, payer: p.payer, amount: p.amount, asset: p.asset, status: 'settled' };
}

// ─── GraphQL read helpers ────────────────────────────────────────────

export interface ReadOpts { network?: SuiPayNetwork; fetch?: typeof fetch; packageId?: string }

export async function suiPayGraphql<T = any>(query: string, opts: ReadOpts = {}): Promise<T> {
  const f = opts.fetch ?? fetch;
  const res = await f(SUIPAY_GRAPHQL[opts.network ?? 'sui:mainnet'], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) });
  const j = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (j.errors?.length) throw new Error('Sui GraphQL: ' + j.errors.map((e) => e.message).join('; '));
  return j.data as T;
}

function hashField(v: unknown): string {
  if (Array.isArray(v)) return bytesToHex(Uint8Array.from(v as number[]));
  if (typeof v !== 'string') return '';
  if (/^(0x)?[0-9a-f]{64}$/i.test(v)) return v.replace(/^0x/, '').toLowerCase();
  try { return bytesToHex(base64ToBytes(v)); } catch { return v; }
}
function big(v: unknown): bigint | null {
  if (v == null) return null;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.vec)) return o.vec.length ? big(o.vec[0]) : null;
    return null;
  }
  try { return BigInt(v as string); } catch { return null; }
}
const coinTypeOf = (type: string) => { const i = type.indexOf('<'); return i < 0 ? '' : type.slice(i + 1, -1); };

export interface SuiPayPolicyTarget { targetHash: string; recipient: string; maxPerPayment: bigint }
export interface SuiPayPolicy { id: bigint; totalCap: bigint; spent: bigint; maxPerPayment: bigint; expiresAtMs: bigint; paused: boolean; revoked: boolean; targets: SuiPayPolicyTarget[] }
export interface SuiPayAccount { id: string; type: string; coinType: string; owner: string; balance: bigint; nextPolicyId: bigint; paused: boolean; revoked: boolean; policies: SuiPayPolicy[] }
export interface SuiPayGrant { id: string; type: string; coinType: string; accountId: string; owner: string; delegate: string; scopeKind: number; policyIds: bigint[]; totalBudget: bigint | null; totalSpent: bigint; maxPerPayment: bigint | null; expiresAtMs: bigint; paused: boolean; revoked: boolean }

export async function readSuiPayAccount(accountId: string, opts: ReadOpts = {}): Promise<SuiPayAccount | null> {
  const id = addr(accountId, 'accountId');
  const d = await suiPayGraphql<any>('{ object(address:"' + id + '") { asMoveObject { contents { type { repr } json } } dynamicFields(first:50) { nodes { value { ... on MoveValue { type { repr } json } } } } } }', opts);
  const c = d?.object?.asMoveObject?.contents;
  if (!c || !String(c.type?.repr).includes('::spend_account::Account<')) return null;
  const j = c.json;
  const policies: SuiPayPolicy[] = [];
  for (const n of d.object.dynamicFields?.nodes ?? []) {
    const v = n.value;
    if (!v || !String(v.type?.repr).endsWith('::spend_account::SpendPolicy')) continue;
    const s = v.json;
    policies.push({
      id: BigInt(s.id), totalCap: BigInt(s.total_cap), spent: BigInt(s.spent), maxPerPayment: BigInt(s.max_per_payment), expiresAtMs: BigInt(s.expires_at_ms),
      paused: !!s.paused, revoked: !!s.revoked,
      targets: (s.targets ?? []).map((t: any) => ({ targetHash: hashField(t.target_hash), recipient: normalizeSuiAddress(t.recipient), maxPerPayment: BigInt(t.max_per_payment) })),
    });
  }
  policies.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { id, type: c.type.repr, coinType: coinTypeOf(c.type.repr), owner: normalizeSuiAddress(j.owner), balance: BigInt(j.funds), nextPolicyId: BigInt(j.next_policy_id), paused: !!j.paused, revoked: !!j.revoked, policies };
}

export async function readSuiPayGrant(grantId: string, opts: ReadOpts = {}): Promise<SuiPayGrant | null> {
  const id = addr(grantId, 'grantId');
  const d = await suiPayGraphql<any>('{ object(address:"' + id + '") { asMoveObject { contents { type { repr } json } } } }', opts);
  const c = d?.object?.asMoveObject?.contents;
  if (!c || !String(c.type?.repr).includes('::spend_account::Grant<')) return null;
  const j = c.json;
  return {
    id, type: c.type.repr, coinType: coinTypeOf(c.type.repr), accountId: normalizeSuiAddress(j.account_id), owner: normalizeSuiAddress(j.owner), delegate: normalizeSuiAddress(j.delegate),
    scopeKind: Number(j.scope_kind), policyIds: (j.policy_ids ?? []).map((x: string) => BigInt(x)), totalBudget: big(j.total_budget), totalSpent: BigInt(j.total_spent ?? 0),
    maxPerPayment: big(j.max_per_payment), expiresAtMs: BigInt(j.expires_at_ms ?? 0), paused: !!j.paused, revoked: !!j.revoked,
  };
}

async function eventsOfType(type: string, opts: ReadOpts, maxPages = 10): Promise<any[]> {
  const out: any[] = [];
  let before: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const d: any = await suiPayGraphql('{ events(filter:{type:"' + type + '"}, last:50' + (before ? ', before:"' + before + '"' : '') + ') { nodes { contents { json } } pageInfo { hasPreviousPage startCursor } } }', opts);
    out.push(...(d?.events?.nodes ?? []).map((n: any) => n.contents?.json).filter(Boolean));
    if (!d?.events?.pageInfo?.hasPreviousPage) break;
    before = d.events.pageInfo.startCursor;
  }
  return out;
}

/** Accounts this address created on the live package (from PoolCreated events), with current state. */
export async function findSuiPayAccountsByOwner(owner: string, opts: ReadOpts = {}): Promise<SuiPayAccount[]> {
  const me = addr(owner, 'owner');
  const evs = await eventsOfType((opts.packageId ?? SUIPAY_MAINNET_PACKAGE) + '::spend_account::PoolCreated', opts);
  const ids = [...new Set(evs.filter((e) => normalizeSuiAddress(e.owner) === me).map((e) => normalizeSuiAddress(e.pool)))];
  const out: SuiPayAccount[] = [];
  for (const id of ids) { const a = await readSuiPayAccount(id, opts); if (a) out.push(a); }
  return out;
}

/** Grants matching the filter (from GrantCreated events), with current state. */
export async function findSuiPayGrants(filter: { accountId?: string; owner?: string; delegate?: string }, opts: ReadOpts = {}): Promise<SuiPayGrant[]> {
  const evs = await eventsOfType((opts.packageId ?? SUIPAY_MAINNET_PACKAGE) + '::spend_account::GrantCreated', opts);
  const n = (x?: string) => (x ? normalizeSuiAddress(x) : undefined);
  const ids = [...new Set(evs.filter((e) =>
    (!filter.accountId || normalizeSuiAddress(e.pool) === n(filter.accountId)) &&
    (!filter.owner || normalizeSuiAddress(e.owner) === n(filter.owner)) &&
    (!filter.delegate || normalizeSuiAddress(e.delegate) === n(filter.delegate)),
  ).map((e) => normalizeSuiAddress(e.grant)))];
  const out: SuiPayGrant[] = [];
  for (const id of ids) { const g = await readSuiPayGrant(id, opts); if (g) out.push(g); }
  return out;
}

/** RecipientRegistry bound to (recipient, shard) in the ExclusionDirectory; falls back to the legacy address-keyed binding. */
export async function resolveSuiPayRecipientRegistry(p: { directoryId: string; packageId?: string; recipient: string; shard: number }, opts: ReadOpts = {}): Promise<string | null> {
  const dir = addr(p.directoryId, 'directoryId');
  const recipient = addr(p.recipient, 'recipient');
  if (!Number.isInteger(p.shard) || p.shard < 0 || p.shard >= SUIPAY_REGISTRY_SHARDS) throw new Error('shard out of range');
  const nameBcs = bytesToBase64(Uint8Array.from([...hexToBytes(recipient), p.shard]));
  const shardType = normalizeSuiAddress(p.packageId ?? SUIPAY_MAINNET_PACKAGE) + '::offer_exclusion::RegistryShard';
  const q = (type: string, b: string) => '{ object(address:"' + dir + '") { dynamicField(name:{type:"' + type + '", bcs:"' + b + '"}) { value { ... on MoveValue { json } } } } }';
  const read = async (query: string) => {
    const d = await suiPayGraphql<any>(query, opts).catch(() => null);
    const v = d?.object?.dynamicField?.value?.json;
    return typeof v === 'string' && ADDR.test(v) ? normalizeSuiAddress(v) : null;
  };
  return (await read(q(shardType, nameBcs))) ?? (await read(q('address', bytesToBase64(hexToBytes(recipient)))));
}

/** Grant status for an agent: grant, its account, bound policies and remaining budget. */
export async function inspectSuiPayGrant(grantId: string, opts: ReadOpts = {}) {
  const grant = await readSuiPayGrant(grantId, opts);
  if (!grant) return null;
  const account = await readSuiPayAccount(grant.accountId, opts);
  const policies = (account?.policies ?? []).filter((p) => grant.policyIds.includes(p.id));
  const now = BigInt(Date.now());
  const remainingBudget = grant.totalBudget == null ? null : grant.totalBudget - grant.totalSpent;
  const active = !grant.paused && !grant.revoked && (grant.expiresAtMs === 0n || grant.expiresAtMs > now) && !!account && !account.paused && !account.revoked;
  return { grant, account, policies, remainingBudget, active };
}
