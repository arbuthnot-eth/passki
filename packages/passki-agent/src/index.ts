/**
 * @passki/agent — give an AI agent a Passki identity:
 *   - a post-quantum Sui wallet (ML-DSA-65, signature flag 0x07, live on mainnet),
 *   - a free name, <label>.passki.eth (also <label>.passki.xyz and the planned <label>@passki.xyz),
 *   - Sign in with Passki logins that any site can check at https://passki.xyz/api/auth/verify.
 *
 * The key never leaves the machine. The server only ever sees signatures.
 */
import { isPasskiHost, kyaSigningFetch } from './kya-fetch.js';
import { usdAmountInfo, normalizeMaxPriceUsd } from './usd.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
export * from './usd.js';
export * from './mpp-tempo.js';
import {
  decodeSuiPrivateKeyPQ,
  deriveMlDsa65Keypair,
  encodeMlDsa65PrivateKey,
  signSuiPersonalMessageMlDsa65,
  signSuiTransactionMlDsa65,
} from '../../../src/sui-pq.js';
import { buildPasskiLoginMessage } from '../../../src/passki-login-message.js';
import { buildAiRequestMessage, sha256Hex } from '../../../src/passki-ai-message.js';
import {
  buildPersonaGrantMessage,
  buildPersonaRevokeMessage,
  normalizePersonaPrefix,
  personaGrantId,
} from '../../../src/persona-grant-message.js';
import { normalizeCurve, type IkaCurveName } from '../../../src/ika-curve.js';
import { buildSelfPaidDkgTransaction, type DkgPayload, type HeldCoins } from '../../../src/ika-dkg-tx.js';

/** A SuiPay payment record plus optional $ measurement. */
export type SuiPayPaidUsd = SuiPayPaid & { amountUsd?: number; amountUsdFormatted?: string };

/** Attach amountUsd / amountUsdFormatted to paid / suipayPaid (best effort; never fails the paid request). */
async function withUsdAmounts<T extends { paid: ({ asset: string; amount: string } & Record<string, unknown>) | null; suipayPaid?: ({ asset: string; amount: string } & Record<string, unknown>) | null }>(
  r: T,
  getSuiUsdPrice?: () => Promise<number | null>,
): Promise<T> {
  const out = { ...r } as T & { suipayPaid?: unknown };
  if (r.paid) (out as { paid: unknown }).paid = { ...r.paid, ...(await usdAmountInfo(r.paid.asset, r.paid.amount, { getSuiUsdPrice })) };
  if (r.suipayPaid) out.suipayPaid = { ...r.suipayPaid, ...(await usdAmountInfo(r.suipayPaid.asset, r.suipayPaid.amount, { getSuiUsdPrice })) };
  return out;
}

export interface DWalletFunds { suiMist: bigint; ikaMist: bigint; usdcMicro: bigint }

/**
 * What is missing for one self-paid dWallet, in plain words, or null when the wallet can pay. SUI covers gas for the
 * DKG and the share accept plus the 0.1 SUI DKG fee (partly refunded); the IKA fee is 4 IKA, or USDC swapped in the tx.
 */
export function dwalletFundingProblem(f: DWalletFunds, address: string, count = 1): string | null {
  const n = BigInt(count);
  const missing: string[] = [];
  // Per dWallet: DKG ≈0.065 SUI gas + 0.1 SUI fee coin (partly refunded) + the share-accept gas, with headroom.
  if (f.suiMist < 250_000_000n * n) missing.push(`${(0.25 * count).toFixed(2)} SUI (it has ${(Number(f.suiMist) / 1e9).toFixed(3)})`);
  if (f.ikaMist < 4_000_000_000n * n && f.usdcMicro < 100_000n * n) missing.push(`${4 * count} IKA or about ${(0.1 * count).toFixed(2)} USDC on Sui`);
  return missing.length ? `To create ${count === 1 ? 'a dWallet' : `${count} dWallets`}, send ${missing.join(' and ')} to ${address}.` : null;
}

/** The IKA network steps of setupDWallet (the default runs the IKA SDK in Node; tests pass fakes). */
export interface DWalletIkaOps {
  prepare(p: { curve: IkaCurveName; seed: Uint8Array; sender: string }): Promise<{ dkg: DkgPayload }>;
  accept(p: { digest: string; curve: IkaCurveName; seed: Uint8Array; sender: string; execute: (tx: unknown) => Promise<string> }): Promise<{ dwalletId: string }>;
  addresses(p: { dwalletId: string; curve: IkaCurveName }): Promise<Record<string, string>>;
}
import { seedFromLocalSecret } from '../../../src/client/ika-user-seed.js';
import { Transaction, TransactionDataBuilder, coinWithBalance } from '@mysten/sui/transactions';
import { x402Fetch, type X402Accept, type X402AssetKind, type X402Choice, type X402FetchResult } from './x402.js';
import { suiPayFetch, inspectSuiPayGrant, type SuiPayAgentConfig, type SuiPayPaid } from './suipay.js';
import type { SuiPayNetwork } from '../../../src/suipay.js';
import { deriveAppSeed, deriveAgentStealthKeys, deriveAppEvmStealthAddress, normalizeAppScope, type AppEvmStealth } from './stealth.js';
import { PSEUDONYMOUS_LOGIN_NAME } from './sign-in.js';
import {
  captureChallengeFetch, publishPaidFetchReceipt, receiptFromPaidFetch, resolveWalrusReceiptOption,
  type AgentReceiptEnvelope, type WalrusReceiptConfig, type WalrusReceiptOption, type WalrusReceiptRecord,
} from './walrus-receipts.js';
import { enqueueAgentReceipt } from './receipt-batch.js';
import { appendToReceiptLog, syncReceiptLog } from './receipt-log.js';
import {
  resolveStealthScope, stealthSuiIdentityFor, stealthPaymentInfo, redactMainIdentity,
  type StealthSuiPayOption, type StealthSuiIdentity, type StealthPaymentInfo,
} from './stealth-suipay.js';
import { buildCreatePolicyAndGrantTx, buildCreateOpenRecipientGrantTx, findSuiPayGrants, type PolicyTargetInput } from '../../../src/suipay.js';
import { usdToUsdcBaseUnits, formatUsdcAmount } from './usd.js';
import { AgentMemory, memoryDelegateOf, normalizeMemoryConfig, type AgentMemoryConfig, type MemoryClientFactory, type MemoryDelegate } from './memory.js';

export * from './x402.js';
export * from './suipay.js';
export * from './stealth.js';
export * from './stealth-suipay.js';
export * from './sign-in.js';
export * from './init.js';
export { createAgentMcpServer, AGENT_MCP_TOOLS } from './mcp.js';
export * from './walrus-receipts.js';
export * from './receipt-batch.js';
export * from './stealth-receipt-anchor.js';
export * from './doctor.js';
export * from './memory.js';
export * from './rfc9421.js';
export * from './web-bot-auth.js';
export * from './x402-payee.js';
export * from './inbox-postage.js';
export * from './call.js';
export { isPasskiHost, kyaSigningFetch } from './kya-fetch.js';
export * from './agent-card.js'; // usdToMicroUsd (number) is the SDK name
export * from './agent-recourse.js';
export * from './agent-human.js';
export * from './mandate.js';
export * from './receipt-log.js';
export { verifyCheckpoint, verifyReceiptProof, type ReceiptLogCheckpoint, type ReceiptProof, type SignedCheckpoint } from './receipt-log-core.js';

/** Local $0 receipt queue writer used by fetch / fetchWithSuiPay when walrusReceipt mode is 'queue'. */
const queueReceiptHook = (agentName: string, envelope: AgentReceiptEnvelope, cfg: WalrusReceiptConfig) =>
  enqueueAgentReceipt(agentName, envelope, cfg.queueDir ? { queueDir: cfg.queueDir } : {});
/** Mode 'log'. A payment never waits for or fails on the post: whatever is not posted now goes with the next one. */
const logReceiptHook: NonNullable<Parameters<typeof publishPaidFetchReceipt>[3]>['log'] = async (receipt, signer) => {
  const api = process.env.PASSKI_API?.trim();
  const windowSeconds = process.env.PASSKI_RECEIPT_WINDOW_SECONDS ? Number(process.env.PASSKI_RECEIPT_WINDOW_SECONDS) : undefined;
  const o = { ...(api ? { api } : {}), ...(windowSeconds !== undefined ? { windowSeconds } : {}) };
  const r = appendToReceiptLog(receipt, signer, o);
  if (r.signed) void syncReceiptLog(receipt.palias, signer, o).catch(() => {});
  return { receiptHash: r.receiptHash, waiting: r.waiting, ...(r.error ? { error: r.error } : {}) };
};
export * from './agent-vault.js';
export * from './x402-evm.js';
// usdToMicroUsd is also exported by ./agent-card.js; re-export the dWallet bigint parser under its own name.
export * from './dwallet-sign.js';
export { usdToMicroUsd as dwalletUsdToMicroUsd } from './dwallet-sign.js';
import { evmAccountFromPrivateKey, x402FetchMultiChain, type EvmAccount, type X402NetworkPreference, type MultiChainX402Result } from './x402-evm.js';
import { SuiGrpcClient } from '@mysten/sui/grpc';

/** Fullnode gRPC endpoints. Building goes through gRPC: mainnet GraphQL now returns a
 *  TransactionExpiration variant the SDK's GraphQL resolver can't decode. */
export const SUI_FULLNODE: Record<'sui:mainnet' | 'sui:testnet', string> = {
  'sui:mainnet': 'https://fullnode.mainnet.sui.io:443',
  'sui:testnet': 'https://fullnode.testnet.sui.io:443',
};

export interface PayPerUseResult {
  status: number;
  /** Whatever the server returned after payment (item + receipt for Passki licenses). */
  data: Record<string, unknown>;
  /** The Sui transaction this agent sent, if it paid. */
  digest: string | null;
}

export const DEFAULT_API = 'https://passki.xyz';

/** ENS parents a free agent name can live under (matches ALLOWED_SUBNAME_PARENTS on the server). */
export const AGENT_NAME_PARENTS = ['passki.eth', 'whelm.eth', 'waap.eth'] as const;
export type AgentNameParent = (typeof AGENT_NAME_PARENTS)[number];
export const DEFAULT_AGENT_NAME_PARENT: AgentNameParent = 'passki.eth';

/**
 * Split a requested name into its bare label and parent.
 * Accepts a bare label (defaults to passki.eth, or `parent` when given) or `<label>.<parent>`
 * for passki.eth / whelm.eth / waap.eth.
 * Throws on an unsupported parent or a conflict between the suffix and the override.
 */
export function parseAgentName(input: string, parent?: string): { label: string; parent: AgentNameParent; fullName: string } {
  let raw = String(input ?? '').trim().toLowerCase().replace(/^@+/, '');
  let override: AgentNameParent | undefined;
  if (parent != null && String(parent).trim() !== '') {
    const o = String(parent).trim().toLowerCase().replace(/^\./, '');
    if (!(AGENT_NAME_PARENTS as readonly string[]).includes(o)) {
      throw new Error(`Unsupported parent "${parent}" (use ${AGENT_NAME_PARENTS.join(', ')})`);
    }
    override = o as AgentNameParent;
  }
  let suffix: AgentNameParent | undefined;
  for (const p of AGENT_NAME_PARENTS) {
    if (raw.endsWith('.' + p)) { suffix = p; raw = raw.slice(0, -(p.length + 1)); break; }
  }
  if (!suffix && /\.(eth|xyz)$/.test(raw)) {
    throw new Error(`Unsupported name "${input}" (supported parents: ${AGENT_NAME_PARENTS.join(', ')})`);
  }
  if (suffix && override && suffix !== override) {
    throw new Error(`Name "${input}" is under ${suffix}, but --parent says ${override}`);
  }
  if (!raw || raw.includes('.')) throw new Error(`Invalid name "${input}"`);
  const par = suffix ?? override ?? DEFAULT_AGENT_NAME_PARENT;
  return { label: raw, parent: par, fullName: `${raw}.${par}` };
}

/** Bare label used for the key file name: strips any supported parent suffix. */
export function agentKeyLabel(input: string): string {
  const raw = String(input ?? '').trim().toLowerCase();
  for (const p of AGENT_NAME_PARENTS) if (raw.endsWith('.' + p)) return raw.slice(0, -(p.length + 1));
  return raw;
}

/** What gets saved to disk (or an env var). `privateKey` is a suiprivkey… ML-DSA-65 seed. Keep it secret. */
export interface AgentKeyFile {
  kind: 'passki-agent';
  version: 1;
  name: string | null;
  /** Parent of the primary name (passki.eth, whelm.eth or waap.eth). Absent on older files = passki.eth. */
  parent?: string;
  /** Full primary name, e.g. grok.whelm.eth. */
  fullName?: string;
  address: string;
  privateKey: string;
  createdAt: string;
}

export interface SignInResult {
  /** Send these to the site; it verifies them with POST https://passki.xyz/api/auth/verify. */
  message: string;
  signature: string;
  name: string;
  address: string;
}

export interface ClaimOptions {
  api?: string;
  /** Operator token: skips the daily claim limits (brand names stay protected). */
  operatorToken?: string;
  description?: string;
  url?: string;
  avatar?: string;
  /** Claim under an owner's persona grant (this agent must be the grant's delegate). */
  grantId?: string;
  /** Parent domain when `label` is bare: passki.eth (default), whelm.eth or waap.eth. A suffix on the label wins if it agrees. */
  parent?: string;
  fetch?: typeof fetch;
}

/** A persona grant as the server reports it. */
export interface PersonaGrant {
  grantId: string;
  ownerSui: string;
  delegateSui: string;
  prefix: string | null;
  maxClaims: number;
  claimed: number;
  remaining: number;
  expiresAt: number;
  nonce: string;
  authMode: 'signature' | 'operator';
  status: 'active' | 'revoked' | 'expired' | 'exhausted';
  createdAt: number;
  revokedAt: number | null;
}

export interface PersonaName {
  grantId: string;
  ownerSui: string;
  delegateSui: string;
  parent: string;
  label: string;
  fullName: string;
  status: 'active' | 'revoked';
  createdAt: number;
  revokedAt: number | null;
}

export interface PersonaGrantOptions {
  /** Delegate agent's Sui address (or a PasskiAgent). */
  delegate: string | { address: string };
  /** Labels claimed under the grant must start with this. */
  prefix?: string;
  /** Default 10, max 100. */
  maxClaims?: number;
  /** Default 30 days, max 365 days. */
  expiresInSeconds?: number;
  api?: string;
  fetch?: typeof fetch;
  now?: number;
}

const DEFAULT_GRANT_TTL_S = 30 * 24 * 60 * 60;

function randomNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function grantTerms(owner: string, opts: PersonaGrantOptions) {
  const now = opts.now ?? Date.now();
  const delegateSui = (typeof opts.delegate === 'string' ? opts.delegate : opts.delegate.address).trim().toLowerCase();
  return {
    ownerSui: owner.toLowerCase(),
    delegateSui,
    prefix: normalizePersonaPrefix(opts.prefix),
    maxClaims: opts.maxClaims ?? 10,
    expiresAt: now + Math.round((opts.expiresInSeconds ?? DEFAULT_GRANT_TTL_S) * 1000),
    nonce: randomNonce(),
  };
}

async function postJson<T>(f: typeof fetch, url: string, body: unknown, operatorToken?: string): Promise<T> {
  const res = await f(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(operatorToken ? { 'x-passki-operator': operatorToken } : {}) },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

const enc = new TextEncoder();
const toBytes = (m: string | Uint8Array) => (typeof m === 'string' ? enc.encode(m) : m);

/** Stealth options for fetchWithSuiPay (see stealth-suipay.ts). */
export interface StealthFetchOption extends StealthSuiPayOption {
  /**
   * Stealth receipts only: also record this agent's main palias in the signed receipt. Default false. A revealed
   * receipt links the stealth address to the palias, so it is marked localOnly and should not be published.
   */
  revealPalias?: boolean;
}

export interface CreateSuiPayGrantOptions extends Pick<StealthSuiPayOption, 'stealth' | 'stealthScope' | 'freshScope'> {
  accountId: string;
  /** Explicit delegate address. Omit to delegate to this agent (or its stealth identity when stealth is set). */
  delegate?: string;
  /** Stealth scope for the delegate (host, URL or id). */
  stealthFor?: string;
  stealthFresh?: boolean;
  totalBudget?: bigint | string;
  maxPerPayment?: bigint | string;
  /** Budget in US dollars ($) of USDC. */
  budgetUsd?: number | string;
  /** Per-payment cap in US dollars ($) of USDC. */
  maxPerPaymentUsd?: number | string;
  expiresAtMs?: bigint | string | number;
  /** Expiry from now in days (default 7). */
  expiresInDays?: number;
  /** Bind the grant to a new spend policy covering these targets. */
  targets?: PolicyTargetInput[];
  policyTotalCap?: bigint | string;
  dryRun?: boolean;
  fullnodeUrl?: string;
  fetch?: typeof fetch;
}

export interface CreateSuiPayGrantResult {
  delegate: string;
  stealth: StealthPaymentInfo | null;
  accountId: string;
  totalBudget: string | null;
  totalBudgetUsd: string | null;
  maxPerPayment: string | null;
  maxPerPaymentUsd: string | null;
  expiresAtMs: string;
  expiresAt: string;
  policyBound: boolean;
  dryRun: boolean;
  digest: string | null;
  grantId: string | null;
}

export class PasskiAgent {
  readonly address: string;
  name: string | null;
  /** Parent of the primary name. */
  parent: AgentNameParent = DEFAULT_AGENT_NAME_PARENT;
  #seed: Uint8Array;
  /** EVM account for Base x402 (EIP-3009) payments; never serialized into the agent key file. */
  #evm: EvmAccount | null = null;

  private constructor(seed: Uint8Array, name: string | null) {
    this.#seed = Uint8Array.from(seed);
    this.address = deriveMlDsa65Keypair(this.#seed).address;
    this.name = name;
  }

  /** A brand-new agent with a fresh random post-quantum key. */
  static generate(): PasskiAgent {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    try { return new PasskiAgent(seed, null); } finally { seed.fill(0); }
  }

  /** Load from a key file object, its JSON text, or a bare suiprivkey… string. */
  static from(key: AgentKeyFile | string): PasskiAgent {
    if (typeof key === 'string') {
      const t = key.trim();
      if (t.startsWith('{')) return PasskiAgent.from(JSON.parse(t) as AgentKeyFile);
      return new PasskiAgent(seedOf(t), null);
    }
    if (key.kind !== 'passki-agent') throw new Error('Not a Passki agent key file');
    let name = key.name;
    let parent: AgentNameParent = DEFAULT_AGENT_NAME_PARENT;
    const stored = key.parent ?? (key.fullName && key.name && key.fullName.toLowerCase().startsWith(key.name.toLowerCase() + '.')
      ? key.fullName.toLowerCase().slice(key.name.length + 1) : undefined);
    if (name) {
      const parsed = parseAgentName(name, stored);
      name = parsed.label;
      parent = parsed.parent;
    } else if (key.fullName) {
      const parsed = parseAgentName(key.fullName, stored);
      name = parsed.label;
      parent = parsed.parent;
    }
    const agent = new PasskiAgent(seedOf(key.privateKey), name);
    agent.parent = parent;
    if (agent.address !== key.address) throw new Error('Key file address does not match its private key');
    return agent;
  }

  /**
   * Configure the EVM key used to sign Base x402 (EIP-3009) payments: a 32-byte hex private key, an EvmAccount,
   * or null to clear. When unset, fetch() uses PASSKI_EVM_PRIVATE_KEY if present, otherwise stays Sui-only.
   */
  setEvmKey(key: string | EvmAccount | null): this {
    this.#evm = key == null ? null : typeof key === 'string' ? evmAccountFromPrivateKey(key) : key;
    return this;
  }

  /** The EVM address that pays Base x402 requests, or null when no EVM key is configured. */
  get evmAddress(): string | null {
    return this.#evmAccount()?.address ?? null;
  }

  #evmAccount(explicit?: string | EvmAccount | null): EvmAccount | null {
    if (explicit === null) return null;
    if (explicit) return typeof explicit === 'string' ? evmAccountFromPrivateKey(explicit) : explicit;
    if (this.#evm) return this.#evm;
    const env = typeof process !== 'undefined' ? process.env?.PASSKI_EVM_PRIVATE_KEY?.trim() : undefined;
    return env ? evmAccountFromPrivateKey(env) : null;
  }

  /** The full name, e.g. scout.passki.eth or grok.whelm.eth (null until claimed). */
  get fullName(): string | null {
    return this.name ? `${this.name}.${this.parent}` : null;
  }

  toKeyFile(): AgentKeyFile {
    return {
      kind: 'passki-agent',
      version: 1,
      name: this.name,
      ...(this.name ? { parent: this.parent, fullName: `${this.name}.${this.parent}` } : {}),
      address: this.address,
      privateKey: encodeMlDsa65PrivateKey(this.#seed),
      createdAt: new Date().toISOString(),
    };
  }

  /** Raw NIST FIPS 204 ML-DSA-65 signature over message bytes (no Sui intent), e.g. an RFC 9421 signature base. */
  signMlDsa65Raw(message: Uint8Array): Uint8Array {
    const kp = deriveMlDsa65Keypair(this.#seed);
    try { return ml_dsa65.sign(message, kp.secretKey); } finally { kp.wipe(); }
  }

  /** This agent's 1,952-byte ML-DSA-65 public key. */
  mlDsa65PublicKey(): Uint8Array {
    const kp = deriveMlDsa65Keypair(this.#seed);
    try { return Uint8Array.from(kp.publicKey); } finally { kp.wipe(); }
  }

  /** Sign a Sui personal message. Returns base64 bytes + a flag-0x07 serialized signature. */
  signPersonalMessage(message: string | Uint8Array): { bytes: string; signature: string } {
    const kp = deriveMlDsa65Keypair(this.#seed);
    try { return signSuiPersonalMessageMlDsa65(toBytes(message), kp.secretKey, kp.publicKey); } finally { kp.wipe(); }
  }

  /**
   * Root seed for this agent's IKA share-encryption keys. ML-DSA-65 signatures are
   * hedged (non-deterministic), so the seed comes from the key itself via HKDF —
   * re-derivable forever from the key file. Feed it to UserShareEncryptionKeys.fromRootSeedKey.
   */
  ikaEncryptionSeed(): Uint8Array {
    return seedFromLocalSecret(this.address, this.#seed);
  }

  /**
   * The self-paid dWallet transaction for this agent (unbuilt): the agent is sender and gas payer and receives the
   * DWalletCap; when it lacks IKA (or SUI for the 0.1 SUI DKG fee) they are bought with its own USDC in the same tx.
   * `dkg` comes from prepareDKG run locally with this agent's address as sender; never the secret share.
   */
  buildDWalletTransaction(dkg: SponsoredDkgPayload, held: HeldCoins, opts: { curve?: IkaCurveName; ikaAsks: Array<[string, string]>; suiAsks: Array<[string, string]> }) {
    const curve = normalizeCurve(opts.curve ?? 'secp256k1', null);
    if (!curve) throw new Error("curve must be 'secp256k1' or 'ed25519'");
    return buildSelfPaidDkgTransaction({ owner: this.address, curve, dkg, held, ikaAsks: opts.ikaAsks, suiAsks: opts.suiAsks });
  }

  /** Create a dWallet paid entirely by this agent: reads its coins and DeepBook asks, builds, signs and executes. */
  async createDWallet(dkg: SponsoredDkgPayload, opts: { curve?: IkaCurveName; fullnodeUrl?: string; onSigned?: (digest: string) => void } = {}): Promise<{ digest: string }> {
    const { fetchAsks, IKA_TYPE, SUI_USDC_TYPE } = await import('../../../src/client/ika-buy.js');
    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE['sui:mainnet'], network: 'mainnet' });
    const coins = async (coinType: string) => ((await client.listCoins({ owner: this.address, coinType })) as { objects: Array<{ objectId: string; balance: string }> })
      .objects.map((c) => ({ coinObjectId: c.objectId, balance: String(c.balance) }));
    const [ikaCoins, usdcCoins, sui, ikaAsks, suiAsks] = await Promise.all([
      coins(IKA_TYPE), coins(SUI_USDC_TYPE),
      client.getBalance({ owner: this.address }) as Promise<{ balance: { balance: string } }>,
      fetchAsks('IKA_USDC'), fetchAsks('SUI_USDC'),
    ]);
    const tx = this.buildDWalletTransaction(dkg, { ikaCoins, usdcCoins, suiMist: BigInt(sui.balance.balance) }, { curve: opts.curve, ikaAsks, suiAsks });
    return { digest: await this.executeTransaction(tx, { fullnodeUrl: opts.fullnodeUrl, onSigned: opts.onSigned }) };
  }

  /** This agent's SUI, IKA and Sui USDC balances. */
  async dwalletFunds(opts: { fullnodeUrl?: string } = {}): Promise<DWalletFunds> {
    const { IKA_TYPE, SUI_USDC_TYPE } = await import('../../../src/client/ika-buy.js');
    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE['sui:mainnet'], network: 'mainnet' });
    const bal = async (coinType?: string) => BigInt(((await client.getBalance({ owner: this.address, ...(coinType ? { coinType } : {}) })) as { balance: { balance: string } }).balance.balance);
    const [suiMist, ikaMist, usdcMicro] = await Promise.all([bal(), bal(IKA_TYPE), bal(SUI_USDC_TYPE)]);
    return { suiMist, ikaMist, usdcMicro };
  }

  /** Build, sign (ML-DSA-65) and execute a transaction this agent sends and pays for; waits until it is indexed. */
  async executeTransaction(tx: Transaction, opts: { fullnodeUrl?: string; onSigned?: (digest: string) => void } = {}): Promise<string> {
    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE['sui:mainnet'], network: 'mainnet' });
    tx.setSenderIfNotSet(this.address);
    const bytes = await tx.build({ client: client as never });
    const { signature } = this.signTransaction(bytes);
    const digest = TransactionDataBuilder.getDigestFromBytes(bytes);
    opts.onSigned?.(digest); // before sending: whatever happens next, the caller knows which tx may have been paid for
    type Failed = { digest?: string; status?: { error?: unknown }; effects?: { status?: { error?: unknown } } };
    const exec = await client.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true } } as never) as { Transaction?: { digest: string }; FailedTransaction?: Failed };
    if (!exec.Transaction) {
      const f = exec.FailedTransaction;
      throw new Error(`Transaction ${f?.digest ?? digest} failed: ${JSON.stringify(f?.status?.error ?? f?.effects?.status?.error ?? 'unknown')}`);
    }
    // It executed: a slow index is not a failure.
    await client.waitForTransaction({ digest, timeout: 60_000 }).catch(() => {});
    return digest;
  }

  /**
   * Execute a transaction this agent sends while Passki (/api/sponsor-gas) pays the SUI gas: fetch the sponsor's
   * address and gas coins, set the sponsor as gas owner, sign the built bytes with this agent's ML-DSA-65 key, ask
   * /api/sponsor-gas to co-sign, and submit both signatures. The agent needs no SUI. The server only co-signs the
   * pinned SuiPay delegate settlement shape (see src/server/sponsor-policy.ts).
   */
  async executeSponsoredTransaction(tx: Transaction, opts: { sponsorApi?: string; fullnodeUrl?: string; fetch?: typeof fetch; gasBudgetMist?: bigint; submit?: (bytes: Uint8Array, signatures: string[]) => Promise<string> } = {}): Promise<string> {
    const api = (opts.sponsorApi ?? DEFAULT_API).replace(/\/$/, '');
    const f = opts.fetch ?? fetch;
    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE['sui:mainnet'], network: 'mainnet' });
    const infoRes = await f(api + '/api/sponsor-info');
    const info = await infoRes.json().catch(() => ({})) as { sponsorAddress?: string; gasCoins?: Array<{ objectId: string; version: string; digest: string }>; error?: string };
    if (!infoRes.ok || !info.sponsorAddress || !info.gasCoins?.length) {
      throw new Error('Gas sponsorship unavailable: ' + (info.error ?? ('HTTP ' + infoRes.status + ' from ' + api + '/api/sponsor-info')));
    }
    tx.setSenderIfNotSet(this.address);
    tx.setGasOwner(info.sponsorAddress);
    tx.setGasPayment(info.gasCoins.map((c) => ({ objectId: c.objectId, version: String(c.version), digest: c.digest })));
    tx.setGasBudget(opts.gasBudgetMist ?? 50_000_000n);
    const { referenceGasPrice } = await client.getReferenceGasPrice();
    tx.setGasPrice(BigInt(referenceGasPrice));
    const bytes = await tx.build({ client: client as never });
    const { signature } = this.signTransaction(bytes);
    let b64 = '';
    for (let i = 0; i < bytes.length; i += 0x8000) b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const sigRes = await f(api + '/api/sponsor-gas', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ txBytes: btoa(b64), senderAddress: this.address }),
    });
    const sig = await sigRes.json().catch(() => ({})) as { sponsorSig?: string; error?: string };
    if (!sigRes.ok || !sig.sponsorSig) throw new Error('Gas sponsorship refused: ' + (sig.error ?? ('HTTP ' + sigRes.status)));
    const digest = TransactionDataBuilder.getDigestFromBytes(bytes);
    type Failed = { digest?: string; status?: { error?: unknown }; effects?: { status?: { error?: unknown } } };
    if (opts.submit) return opts.submit(bytes, [signature, sig.sponsorSig]);
    const exec = await client.executeTransaction({ transaction: bytes, signatures: [signature, sig.sponsorSig], include: { effects: true } } as never) as { Transaction?: { digest: string }; FailedTransaction?: Failed };
    if (!exec.Transaction) {
      const fl = exec.FailedTransaction;
      throw new Error(`Sponsored transaction ${fl?.digest ?? digest} failed: ${JSON.stringify(fl?.status?.error ?? fl?.effects?.status?.error ?? 'unknown')}`);
    }
    await client.waitForTransaction({ digest, timeout: 60_000 }).catch(() => {});
    return digest;
  }

  /**
   * From nothing to an active dWallet in one call, paid by this agent: prepare the DKG locally (its own seed and
   * address), pay for it, accept the encrypted share, wait until active, and return the new addresses. The DKG's
   * digest is remembered in `pending` the moment it is paid for, so a failure later resumes instead of paying twice.
   */
  async setupDWallet(opts: {
    curve?: IkaCurveName;
    pending?: { get(): string | null; set(digest: string): void; clear(): void };
    ops?: DWalletIkaOps;
    /** Pays for the DKG; calls onSigned with the digest before sending it. */
    pay?: (dkg: DkgPayload, onSigned?: (digest: string) => void) => Promise<{ digest: string }>;
    /** Balances checked before the DKG is prepared (default: read from chain when `pay` is the real one). */
    funds?: () => Promise<DWalletFunds>;
    onStatus?: (msg: string) => void;
  } = {}): Promise<{ digest: string; dwalletId: string; addresses: Record<string, string> }> {
    const curve = normalizeCurve(opts.curve ?? 'secp256k1', null);
    if (!curve) throw new Error("curve must be 'secp256k1' or 'ed25519'");
    const log = opts.onStatus ?? (() => {});
    const ops = opts.ops ?? (await import('./dwallet-ika.js')).nodeIkaOps();
    let memo: string | null = null;
    const pending = opts.pending ?? { get: () => memo, set: (d: string) => { memo = d; }, clear: () => { memo = null; } };
    const seed = this.ikaEncryptionSeed();
    let digest = pending.get();
    if (digest) log(`Resuming the dWallet paid for in ${digest}`);
    else {
      const funds = opts.funds ?? (opts.pay ? null : () => this.dwalletFunds());
      if (funds) { const problem = dwalletFundingProblem(await funds(), this.address); if (problem) throw new Error(problem); }
      log('Preparing the DKG locally (about 30s)…');
      const { dkg } = await ops.prepare({ curve, seed, sender: this.address });
      log('Paying for the dWallet…');
      const pay = opts.pay ?? ((d, onSigned) => this.createDWallet(d, { curve, onSigned }));
      digest = (await pay(dkg, (d) => pending.set(d))).digest;
      pending.set(digest);
    }
    let dwalletId: string;
    try {
      log('Waiting for the IKA network, then accepting the share (a few minutes)…');
      ({ dwalletId } = await ops.accept({ digest, curve, seed, sender: this.address, execute: (tx) => this.executeTransaction(tx as Transaction) }));
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : String(e)}. The dWallet is paid for (${digest}): run it again to finish, it will not pay twice.`);
    }
    const addresses = await ops.addresses({ dwalletId, curve });
    if (!Object.keys(addresses).length) throw new Error(`dWallet ${dwalletId} is active but its address could not be read yet; run it again to finish.`);
    pending.clear();
    return { digest, dwalletId, addresses };
  }

  /** Sign Sui TransactionData bytes (built elsewhere, e.g. with @mysten/sui). */
  signTransaction(txBytes: Uint8Array): { bytes: string; signature: string } {
    const kp = deriveMlDsa65Keypair(this.#seed);
    try { return signSuiTransactionMlDsa65(txBytes, kp.secretKey, kp.publicKey); } finally { kp.wipe(); }
  }

  /**
   * Sign in with Passki to a site. The site supplies the nonce; the login is valid
   * for `ttlSeconds` (default 5 minutes, max 24 hours).
   */
  signIn(opts: { domain: string; nonce: string; uri?: string; ttlSeconds?: number; now?: number; stealth?: boolean }): SignInResult {
    if (opts.stealth) {
      // Per-app pseudonymous login: signed by this agent's app-scoped key, so the site never sees the main address or name.
      const child = this.forApp(opts.domain);
      return child.#signInAs(PSEUDONYMOUS_LOGIN_NAME, { ...opts, stealth: false });
    }
    if (!this.name) throw new Error('Claim a name first (agent.claimName)');
    return this.#signInAs(this.fullName!, opts);
  }

  #signInAs(name: string, opts: { domain: string; nonce: string; uri?: string; ttlSeconds?: number; now?: number }): SignInResult {
    const domain = opts.domain.trim().toLowerCase();
    const uri = opts.uri ?? `https://${domain}`;
    if (new URL(uri).host !== domain) throw new Error('uri host must equal domain');
    if (!/^[A-Za-z0-9]{8,}$/.test(opts.nonce)) throw new Error('nonce must be at least 8 letters/digits');
    const now = opts.now ?? Date.now();
    const ttl = Math.min(Math.max(opts.ttlSeconds ?? 300, 30), 24 * 60 * 60);
    const message = buildPasskiLoginMessage({
      domain,
      name,
      address: this.address,
      uri,
      nonce: opts.nonce,
      issuedAt: new Date(now).toISOString(),
      expirationTime: new Date(now + ttl * 1000).toISOString(),
    });
    const { signature } = this.signPersonalMessage(message);
    return { message, signature, name, address: this.address };
  }

  /**
   * This agent's identity at one app or domain: a separate post-quantum Sui key derived from this agent's seed
   * (HKDF, scope = normalized app). Unnamed, unlinkable to the main address without the seed, re-derivable forever.
   */
  forApp(app: string): PasskiAgent {
    const seed = deriveAppSeed(this.#seed, app);
    try { return new PasskiAgent(seed, null); } finally { seed.fill(0); }
  }

  /**
   * This agent's stealth Sui identity for SuiPay / Sui Agent Payments at one merchant: the app-scoped ML-DSA-65
   * key of forApp(scope). `scope` defaults to nothing here; pass a host such as suipay-gateway.sui.io (URLs are
   * reduced to their host). fresh: true makes a one-time identity; keep the returned scope to re-derive it.
   */
  stealthSuiIdentity(scope: string, opts: { fresh?: boolean; freshScope?: string } = {}): StealthSuiIdentity {
    const r = resolveStealthScope({ stealthScope: scope, fresh: opts.fresh, freshScope: opts.freshScope })!;
    return stealthSuiIdentityFor(this, r.scope, r.fresh);
  }

  /** This agent's public ERC-5564 stealth meta-address (st:eth:0x…): senders derive one-time EVM addresses from it. */
  stealthMetaAddress(): string {
    const k = deriveAgentStealthKeys(this.#seed);
    k.spendPriv32.fill(0); k.viewPriv32.fill(0);
    return k.metaAddress;
  }

  /** Public half of this agent's Walrus Memory key: the memory account owner registers it once. */
  memoryDelegate(): MemoryDelegate { return memoryDelegateOf(this.#seed); }

  /** Long-term memory on Walrus, in a space named after this agent's address unless `namespace` is given. */
  memory(config: AgentMemoryConfig, factory?: MemoryClientFactory): AgentMemory {
    return new AgentMemory(this.#seed, normalizeMemoryConfig(config, this.address), factory);
  }

  /** Fresh unlinkable receive addresses for one app: its Sui address and an ERC-5564 EVM stealth address. */
  appAddresses(app: string, opts: { fresh?: boolean } = {}): { app: string; sui: string; evm: AppEvmStealth } {
    return { app: normalizeAppScope(app), sui: this.forApp(app).address, evm: deriveAppEvmStealthAddress(this.#seed, app, opts) };
  }

  /**
   * Headers that sign one request to passki.xyz/api/ai/v1 under this agent's name.
   * Sign the exact body you send (use '' for GET /usage); each signature works once.
   */
  async aiHeaders(body: string, now = Date.now()): Promise<Record<string, string>> {
    if (!this.name) throw new Error('Claim a name first (agent.claimName)');
    const message = buildAiRequestMessage(this.name, this.address, now, await sha256Hex(body));
    const { signature } = this.signPersonalMessage(message);
    return {
      'x-passki-name': this.name,
      'x-passki-address': this.address.toLowerCase(),
      'x-passki-timestamp': String(now),
      'x-passki-signature': signature,
    };
  }

  /** Chat with an open model through Passki, metered under this agent's name. Returns the OpenAI-style response. */
  async chat(
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>,
    opts: { model?: string; maxTokens?: number; tools?: boolean; api?: string; fetch?: typeof fetch } = {},
  ): Promise<Record<string, unknown>> {
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    const f = opts.fetch ?? fetch;
    const body = JSON.stringify({ model: opts.model, max_tokens: opts.maxTokens, passki_tools: opts.tools ?? true, messages });
    const res = await f(`${api}/api/ai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await this.aiHeaders(body)) },
      body,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { message?: string } };
    if (!res.ok) throw new Error(data.error?.message || `AI request failed (HTTP ${res.status})`);
    return data;
  }

  /**
   * Finish a Circle CCTP V2 burn whose USDC is minted on Sui: Passki checks Circle's attestation, and this agent
   * signs the Sui claim with its own key (it pays ≈0.005 SUI gas). Polls until Sui has received the message.
   */
  async claimUsdcBridge(
    p: { sourceChain: Exclude<UsdcBridgeChain, 'sui'>; txHash: string },
    opts: { api?: string; fetch?: typeof fetch; fullnodeUrl?: string; intervalMs?: number; maxPolls?: number; submitMint?: (message: string, attestation: string) => Promise<string> } = {},
  ): Promise<{ status: 'minted'; digest: string | null; receivedMicro?: string }> {
    const submit = opts.submitMint ?? ((m: string, a: string) => this.submitSuiMint(m, a, opts.fullnodeUrl));
    let digest: string | null = null;
    for (let i = 0; i < (opts.maxPolls ?? 120); i++) {
      const r = await completeUsdcBridge(p, opts);
      if (r.status === 'minted') return { status: 'minted', digest, receivedMicro: r.receivedMicro };
      if (r.status === 'ready_to_mint' && digest === null) {
        if (!r.message || !r.attestation) throw new Error('Bridge returned no attestation to claim');
        // If someone else mints first, our receive aborts on the used nonce: keep polling, /complete will say minted.
        digest = await submit(r.message, r.attestation).catch(() => '');
      }
      await new Promise((res) => setTimeout(res, opts.intervalMs ?? 5_000));
    }
    throw new Error('Timed out waiting for the Sui claim to be seen on chain');
  }

  /** Build Circle's Sui receive PTB, sign it with this agent's key and execute it (this agent pays the gas). */
  async submitSuiMint(message: string, attestation: string, fullnodeUrl?: string): Promise<string> {
    const { buildSuiMintTransaction } = await import('../../../src/cctp-v2.js');
    const client = new SuiGrpcClient({ baseUrl: fullnodeUrl ?? SUI_FULLNODE['sui:mainnet'], network: 'mainnet' });
    const tx = await buildSuiMintTransaction({ message, attestation, sender: this.address });
    const bytes = await tx.build({ client: client as never });
    const { signature } = this.signTransaction(bytes);
    const exec = await client.executeTransaction({ transaction: bytes, signatures: [signature] }) as { Transaction?: { digest: string }; FailedTransaction?: { digest: string } };
    if (!exec.Transaction) throw new Error(`Sui claim failed (${exec.FailedTransaction?.digest ?? 'no digest'})`);
    await client.waitForTransaction({ digest: exec.Transaction.digest, timeout: 30_000 });
    return exec.Transaction.digest;
  }

  /**
   * Send one x402 payment (USDC or SUI on Sui) from this agent's own wallet and return its digest. The agent signs
   * (ML-DSA-65) and pays gas; USDC is merged/split from its coins with coinWithBalance.
   */
  async sendX402Payment(choice: X402Choice, opts: { fullnodeUrl?: string } = {}): Promise<string> {
    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE[choice.network], network: choice.network === 'sui:mainnet' ? 'mainnet' : 'testnet' });
    const tx = new Transaction();
    tx.setSender(this.address);
    if (choice.kind === 'SUI') {
      const [coin] = tx.splitCoins(tx.gas, [choice.amount]);
      tx.transferObjects([coin], choice.payTo);
    } else {
      tx.transferObjects([coinWithBalance({ type: choice.coinType, balance: choice.amount })], choice.payTo);
    }
    const bytes = await tx.build({ client: client as never });
    const { signature } = this.signTransaction(bytes);
    const exec = await client.executeTransaction({ transaction: bytes, signatures: [signature] }) as {
      Transaction?: { digest: string }; FailedTransaction?: { digest: string };
    };
    if (!exec.Transaction) throw new Error(`Payment transaction failed (${exec.FailedTransaction?.digest ?? 'no digest'})`);
    const digest = exec.Transaction.digest;
    await client.waitForTransaction({ digest, timeout: 30_000 });
    return digest;
  }

  /**
   * fetch() with native x402 auto-pay: on HTTP 402 it reads the requirements (PAYMENT-REQUIRED header or JSON
   * body), pays the Sui USDC (preferred) or SUI option from this agent's wallet, and retries with PAYMENT-SIGNATURE
   * plus, for a named agent, X-Passki-* headers signing it. The wallet's balance is the limit; `maxPrice` is only a
   * per-request ceiling (default 1 USDC / 0.1 SUI).
   */
  /**
   * fetch() with opt-in SuiPay (Sui Agent Payments) MPP support. When the 402 carries a live SuiPay MPP challenge
   * and opts.suipay has a grantId (delegate rail) or allowDirect (direct rail), the agent settles it on chain and
   * retries with Authorization: Payment. Every other response goes through the unchanged plain x402 flow (fetch()).
   */
  async fetchWithSuiPay(url: string, init: RequestInit = {}, opts: {
    suipay?: SuiPayAgentConfig;
    prefer?: X402AssetKind;
    maxPrice?: Partial<Record<X402AssetKind, bigint>>;
    fullnodeUrl?: string;
    fetch?: typeof fetch;
    pay?: (choice: X402Choice) => Promise<string>;
    retryDelayMs?: number;
    onPaying?: (choice: X402Choice) => void;
    /**
     * Opt-in: sign this payment as a Walrus agent receipt (ML-DSA-65) and store it on Walrus. Default off
     * (or PASSKI_WALRUS_RECEIPTS=1). A Walrus failure never fails the paid request; see result.walrusReceipt.
     */
    walrusReceipt?: WalrusReceiptOption;
    /** Walrus HTTP transport (tests). Defaults to global fetch. */
    walrusFetch?: typeof fetch;
    /** Base x402 EVM key for the plain-x402 fallback (see fetch). */
    evmKey?: string | EvmAccount | null;
    preferNetwork?: X402NetworkPreference;
    /**
     * Per-request ceiling in US dollars. USDC (Sui x402, Base EIP-3009, SuiPay) is compared exactly; a SUI x402
     * payment is converted with the live SUI/USD price and refused if that price cannot be fetched.
     */
    maxPriceUsd?: number;
    /** SUI/USD price lookup override (tests). */
    getSuiUsdPrice?: () => Promise<number | null>;
    /** Sign requests to `url` with the agent's RFC 9421 KYA identity (named .passki.eth agents only). Default: on for passki.xyz, off elsewhere; never in stealth mode. */
    kya?: boolean;
  } & StealthFetchOption): Promise<MultiChainX402Result & { suipayPaid?: SuiPayPaidUsd | null; retryAuthorization?: string; walrusReceipt?: WalrusReceiptRecord; stealth?: StealthPaymentInfo }> {
    normalizeMaxPriceUsd(opts.maxPriceUsd);
    const st = resolveStealthScope(opts, url);
    if (st) return this.#fetchStealthSuiPay(url, init, opts, st);
    // Not stealth, so the agent's name is already on the payment: prove it to the seller too, for its declared-agent price.
    if (opts.kya === true || (opts.kya !== false && isPasskiHost(url))) opts = { ...opts, fetch: kyaSigningFetch(this, url, opts.fetch ?? fetch) };
    const rc = resolveWalrusReceiptOption(opts.walrusReceipt);
    const cap = rc ? captureChallengeFetch(opts.fetch ?? fetch) : null;
    const inner = cap ? { ...opts, fetch: cap.fetch, walrusReceipt: false as WalrusReceiptOption } : opts;
    const r = await withUsdAmounts(await this.#fetchWithSuiPayInner(url, init, inner), opts.getSuiUsdPrice);
    if (!rc || !cap) return r;
    const suipay = !!r.suipayPaid;
    if (!suipay && !r.paid) return r;
    const receipt = receiptFromPaidFetch({
      protocol: suipay ? 'suipay' : 'x402', palias: this.fullName, agentAddress: this.address, url,
      method: init.method ?? 'GET', challenge: cap.challenge(), result: r,
    });
    return { ...r, walrusReceipt: await publishPaidFetchReceipt(receipt, this, rc, { fetch: opts.walrusFetch, queue: queueReceiptHook, log: logReceiptHook }) };
  }

  async #fetchWithSuiPayInner(url: string, init: RequestInit = {}, opts: Parameters<PasskiAgent['fetchWithSuiPay']>[2] = {}, payer: PasskiAgent = this): Promise<MultiChainX402Result & { suipayPaid?: SuiPayPaid | null; retryAuthorization?: string }> {
    const cfg = opts.suipay;
    if (cfg && (cfg.grantId || cfg.allowDirect)) {
      const f = opts.fetch ?? fetch;
      const first = await f(url, init);
      if (first.status === 402) {
        const { readSuiPayChallenge } = await import('./suipay.js');
        const offer = readSuiPayChallenge(first.clone(), cfg.deployment);
        if (offer) {
          const { assertPaymentWithinMandate } = await import('./mandate.js');
          await assertPaymentWithinMandate(this, { url, amount: offer.amount, asset: 'USDC', payTo: offer.payTo }, { fetch: opts.fetch });
        }
        const r = await suiPayFetch(url, init, opts.maxPriceUsd != null && cfg.maxPriceUsd == null ? { ...cfg, maxPriceUsd: opts.maxPriceUsd } : cfg, {
          getSuiUsdPrice: opts.getSuiUsdPrice,
          address: payer.address,
          fetch: opts.fetch,
          execute: (tx, network: SuiPayNetwork) => payer.executeTransaction(tx, { fullnodeUrl: opts.fullnodeUrl ?? SUI_FULLNODE[network] }),
          executeSponsored: (tx, network: SuiPayNetwork, sponsorApi: string) => payer.executeSponsoredTransaction(tx, { sponsorApi, fullnodeUrl: opts.fullnodeUrl ?? SUI_FULLNODE[network], fetch: opts.fetch }),
        }, first.clone());
        if (r) return { status: r.status, ok: r.ok, data: r.data, headers: r.headers, paid: null, receipt: (r.receipt as Record<string, unknown> | null) ?? null, suipayPaid: r.paid, ...(r.retryAuthorization ? { retryAuthorization: r.retryAuthorization } : {}) };
      }
      let used = false;
      const replay = (async (input: any, i?: RequestInit) => {
        if (!used) { used = true; return first; }
        return f(input, i);
      }) as typeof fetch;
      return this.fetch(url, init, { ...opts, fetch: replay });
    }
    return this.fetch(url, init, opts);
  }

  /**
   * Stealth SuiPay fetch: the app-scoped stealth ML-DSA-65 identity (scope = stealthScope, else the URL host) signs
   * and sends the settlement, so the merchant's payment proof and the chain only see the stealth address. Receipts
   * are signed by the stealth key with palias '' unless revealPalias is set (then they are marked localOnly).
   * A stealth request never falls back to a payment from the main address: if the 402 is not settled by SuiPay as
   * the stealth delegate, it is returned unpaid.
   */
  async #fetchStealthSuiPay(url: string, init: RequestInit, opts: Parameters<PasskiAgent['fetchWithSuiPay']>[2] & StealthFetchOption, st: { scope: string; fresh: boolean }): Promise<MultiChainX402Result & { suipayPaid?: SuiPayPaidUsd | null; retryAuthorization?: string; walrusReceipt?: WalrusReceiptRecord; stealth?: StealthPaymentInfo }> {
    const id = stealthSuiIdentityFor(this, st.scope, st.fresh);
    const signer = id.signer;
    const stealth = stealthPaymentInfo(id, this.fullName, opts.revealPalias === true);
    const main = { palias: this.fullName, address: this.address };
    const cfg = opts.suipay;
    const f = opts.fetch ?? fetch;
    const rc = resolveWalrusReceiptOption(opts.walrusReceipt);
    const cap = rc ? captureChallengeFetch(opts.fetch ?? fetch) : null;
    const rf = cap ? cap.fetch : f;
    let result: MultiChainX402Result & { suipayPaid?: SuiPayPaid | null; retryAuthorization?: string };
    const first = await rf(url, init);
    let settled: Awaited<ReturnType<typeof suiPayFetch>> = null;
    if (first.status === 402 && cfg && (cfg.grantId || cfg.allowDirect)) {
      const { readSuiPayChallenge } = await import('./suipay.js');
      const offer = readSuiPayChallenge(first.clone(), cfg.deployment);
      if (offer) {
        const { assertPaymentWithinMandate } = await import('./mandate.js');
        await assertPaymentWithinMandate(this, { url, amount: offer.amount, asset: 'USDC', payTo: offer.payTo }, { fetch: opts.fetch });
      }
      settled = await suiPayFetch(url, init, opts.maxPriceUsd != null && cfg.maxPriceUsd == null ? { ...cfg, maxPriceUsd: opts.maxPriceUsd } : cfg, {
        getSuiUsdPrice: opts.getSuiUsdPrice,
        address: signer.address,
        fetch: rf,
        execute: (tx, network: SuiPayNetwork) => signer.executeTransaction(tx, { fullnodeUrl: opts.fullnodeUrl ?? SUI_FULLNODE[network] }),
        executeSponsored: (tx, network: SuiPayNetwork, sponsorApi: string) => signer.executeSponsoredTransaction(tx, { sponsorApi, fullnodeUrl: opts.fullnodeUrl ?? SUI_FULLNODE[network], fetch: rf }),
      }, first.clone());
    }
    if (settled) {
      result = { status: settled.status, ok: settled.ok, data: settled.data, headers: settled.headers, paid: null, receipt: (settled.receipt as Record<string, unknown> | null) ?? null, suipayPaid: settled.paid, ...(settled.retryAuthorization ? { retryAuthorization: settled.retryAuthorization } : {}) };
    } else {
      const hs: Record<string, string> = {};
      first.headers.forEach((v, k) => { hs[k] = v; });
      const data = await first.json().catch(() => ({})) as Record<string, unknown>;
      result = { status: first.status, ok: first.ok, data, headers: hs, paid: null, receipt: null, suipayPaid: null };
    }
    type StealthResult = MultiChainX402Result & { suipayPaid?: SuiPayPaidUsd | null; retryAuthorization?: string; walrusReceipt?: WalrusReceiptRecord; stealth?: StealthPaymentInfo };
    const withUsd = await withUsdAmounts(result as unknown as Parameters<typeof withUsdAmounts>[0], opts.getSuiUsdPrice) as unknown as StealthResult;
    let walrusReceipt: WalrusReceiptRecord | undefined;
    if (rc && cap && withUsd.suipayPaid) {
      const receipt = receiptFromPaidFetch({
        protocol: 'suipay', palias: opts.revealPalias === true ? this.fullName : '', agentAddress: signer.address, url,
        method: init.method ?? 'GET', challenge: cap.challenge(), result: withUsd as Parameters<typeof receiptFromPaidFetch>[0]['result'],
      });
      walrusReceipt = await publishPaidFetchReceipt(receipt, signer, rc, { fetch: opts.walrusFetch, queue: queueReceiptHook, log: logReceiptHook });
      if (opts.revealPalias === true) (walrusReceipt as WalrusReceiptRecord & { localOnly?: boolean }).localOnly = true;
    }
    const clean = redactMainIdentity(withUsd, main, signer.address);
    return { ...clean, stealth, ...(walrusReceipt ? { walrusReceipt: opts.revealPalias === true ? walrusReceipt : redactMainIdentity(walrusReceipt, main, signer.address) } : {}) };
  }

  /**
   * Create a SuiPay grant on a spend account this agent owns, delegated to `delegate`, to this agent's stealth
   * identity for `stealthScope` (or `stealthFor` host), or to this agent itself. With `targets` the grant is bound to
   * a new spend policy for those targets (e.g. one Sui Agent Payments service); otherwise it is an open-recipient
   * grant (needs totalBudget, maxPerPayment and a future expiry). Amounts are USDC base units, or pass *Usd in $.
   */
  async createSuiPayGrant(opts: CreateSuiPayGrantOptions): Promise<CreateSuiPayGrantResult> {
    let delegate = opts.delegate ? opts.delegate.toLowerCase() : this.address;
    let stealth: StealthPaymentInfo | undefined;
    const st = opts.delegate ? null : resolveStealthScope({ stealth: opts.stealth, stealthScope: opts.stealthScope ?? opts.stealthFor, fresh: opts.stealthFresh, freshScope: opts.freshScope });
    if (opts.delegate && (opts.stealth || opts.stealthScope || opts.stealthFor)) throw new Error('Pass either delegate or a stealth scope, not both');
    if (!opts.delegate && (opts.stealth || opts.stealthScope || opts.stealthFor || opts.stealthFresh || opts.freshScope)) {
      if (!st) throw new Error('stealth grant needs stealthScope (e.g. suipay-gateway.sui.io)');
      const id = stealthSuiIdentityFor(this, st.scope, st.fresh);
      delegate = id.address;
      stealth = stealthPaymentInfo(id, this.fullName, true);
    }
    const micro = (units: bigint | string | undefined, usd: number | string | undefined, what: string): bigint | null => {
      if (units != null) return BigInt(units);
      if (usd != null) return usdToUsdcBaseUnits(usd);
      void what;
      return null;
    };
    const totalBudget = micro(opts.totalBudget, opts.budgetUsd, 'budget');
    const maxPerPayment = micro(opts.maxPerPayment, opts.maxPerPaymentUsd, 'cap');
    const expiresAtMs = opts.expiresAtMs != null ? BigInt(opts.expiresAtMs) : BigInt(Date.now() + Math.round((opts.expiresInDays ?? 7) * 86_400_000));
    const grant = { delegate, totalBudget, maxPerPayment, expiresAtMs };
    const tx = opts.targets?.length
      ? buildCreatePolicyAndGrantTx({
          sender: this.address, accountId: opts.accountId, grant,
          policy: { targets: opts.targets, totalCap: opts.policyTotalCap ?? totalBudget ?? 0n, maxPerPayment: maxPerPayment ?? 0n, expiresAtMs },
        })
      : buildCreateOpenRecipientGrantTx({ sender: this.address, accountId: opts.accountId, grant });
    const base = {
      delegate, stealth: stealth ?? null, accountId: opts.accountId.toLowerCase(),
      totalBudget: totalBudget?.toString() ?? null, totalBudgetUsd: totalBudget == null ? null : formatUsdcAmount(totalBudget),
      maxPerPayment: maxPerPayment?.toString() ?? null, maxPerPaymentUsd: maxPerPayment == null ? null : formatUsdcAmount(maxPerPayment),
      expiresAtMs: expiresAtMs.toString(), expiresAt: new Date(Number(expiresAtMs)).toISOString(),
      policyBound: !!opts.targets?.length,
    };
    if (opts.dryRun) return { ...base, dryRun: true, digest: null, grantId: null };
    const digest = await this.executeTransaction(tx, { fullnodeUrl: opts.fullnodeUrl });
    let grantId: string | null = null;
    for (let i = 0; i < 10 && !grantId; i++) {
      const grants = await findSuiPayGrants({ accountId: opts.accountId, delegate }, { fetch: opts.fetch }).catch(() => []);
      const mine = grants.filter((g) => g.delegate === delegate).sort((a, b) => Number(b.expiresAtMs - a.expiresAtMs));
      grantId = mine.find((g) => g.expiresAtMs === expiresAtMs)?.id ?? null;
      if (!grantId) await new Promise((r) => setTimeout(r, 1500));
    }
    return { ...base, dryRun: false, digest, grantId };
  }

  /** SuiPay grant status (grant, account, policies, remaining budget) and whether this agent is its delegate. */
  async suiPayGrantStatus(grantId: string, opts: { network?: SuiPayNetwork; fetch?: typeof fetch } = {}) {
    const s = await inspectSuiPayGrant(grantId, opts);
    if (!s) return null;
    return { ...s, isDelegate: s.grant.delegate === this.address.toLowerCase() };
  }

  async fetch(url: string, init: RequestInit = {}, opts: {
    prefer?: X402AssetKind;
    maxPrice?: Partial<Record<X402AssetKind, bigint>>;
    fullnodeUrl?: string;
    fetch?: typeof fetch;
    pay?: (choice: X402Choice) => Promise<string>;
    retryDelayMs?: number;
    onPaying?: (choice: X402Choice) => void;
    /** Opt-in Walrus agent receipt for a paid x402 request (see fetchWithSuiPay). */
    walrusReceipt?: WalrusReceiptOption;
    walrusFetch?: typeof fetch;
    /**
     * Base x402 (EIP-3009) EVM key for this call: hex private key or EvmAccount. null disables Base for this call.
     * Default: setEvmKey(), then PASSKI_EVM_PRIVATE_KEY. Without any EVM key the agent stays Sui-only.
     */
    evmKey?: string | EvmAccount | null;
    /** Rail to try first when a 402 offers both Sui and Base (default "sui"). */
    preferNetwork?: X402NetworkPreference;
    /** Send a failed Base payment again instead of signing a new one (retryPayment from the earlier result or error). */
    retryPayment?: string;
    /** Per-request ceiling in US dollars (see fetchWithSuiPay). */
    maxPriceUsd?: number;
    /** SUI/USD price lookup override (tests). */
    getSuiUsdPrice?: () => Promise<number | null>;
  } = {}): Promise<MultiChainX402Result & { walrusReceipt?: WalrusReceiptRecord }> {
    normalizeMaxPriceUsd(opts.maxPriceUsd);
    const rc = resolveWalrusReceiptOption(opts.walrusReceipt);
    const evmAccount = this.#evmAccount(opts.evmKey);
    const innerPay = opts.pay ?? ((c: X402Choice) => this.sendX402Payment(c, { fullnodeUrl: opts.fullnodeUrl }));
    const pay = async (c: X402Choice) => {
      const { assertPaymentWithinMandate } = await import('./mandate.js');
      await assertPaymentWithinMandate(this, { url, amount: c.amount, asset: c.kind, payTo: c.payTo }, { fetch: opts.fetch });
      return innerPay(c);
    };
    const run = (f?: typeof fetch) => evmAccount || opts.retryPayment !== undefined
      ? x402FetchMultiChain(url, init, {
        fetch: f ?? opts.fetch, prefer: opts.prefer, maxPrice: opts.maxPrice, maxPriceUsd: opts.maxPriceUsd, getSuiUsdPrice: opts.getSuiUsdPrice, retryDelayMs: opts.retryDelayMs,
        onPaying: opts.onPaying, pay,
        signHeaders: this.name ? (payment) => this.aiHeaders(payment) : undefined,
        evmAccount, preferNetwork: opts.preferNetwork, retryPayment: opts.retryPayment,
      })
      : x402Fetch(url, init, {
        fetch: f ?? opts.fetch, prefer: opts.prefer, maxPrice: opts.maxPrice, maxPriceUsd: opts.maxPriceUsd, getSuiUsdPrice: opts.getSuiUsdPrice, retryDelayMs: opts.retryDelayMs,
        onPaying: opts.onPaying, pay,
        signHeaders: this.name ? (payment) => this.aiHeaders(payment) : undefined,
      });
    if (rc) {
      const cap = captureChallengeFetch(opts.fetch ?? fetch);
      const r = await withUsdAmounts(await run(cap.fetch), opts.getSuiUsdPrice);
      if (!r.paid) return r;
      const receipt = receiptFromPaidFetch({
        protocol: 'x402', palias: this.fullName, agentAddress: this.address, url, method: init.method ?? 'GET',
        challenge: cap.challenge(), result: r,
      });
      return { ...r, walrusReceipt: await publishPaidFetchReceipt(receipt, this, rc, { fetch: opts.walrusFetch, queue: queueReceiptHook, log: logReceiptHook }) };
    }
    return withUsdAmounts(await run(), opts.getSuiUsdPrice);
  }

  /**
   * Fetch an x402-priced resource (GET), paying in USDC or SUI on Sui if asked. Kept for existing callers; same as
   * agent.fetch(url) with SUI preferred and `maxMist` as the SUI ceiling.
   */
  async payPerUse(url: string, opts: { maxMist?: bigint; maxUsdcMicro?: bigint; fullnodeUrl?: string; fetch?: typeof fetch; pay?: (choice: X402Choice) => Promise<string>; retryDelayMs?: number } = {}): Promise<PayPerUseResult> {
    const r = await this.fetch(url, {}, {
      prefer: 'SUI',
      maxPrice: { ...(opts.maxMist != null ? { SUI: opts.maxMist } : {}), ...(opts.maxUsdcMicro != null ? { USDC: opts.maxUsdcMicro } : {}) },
      fullnodeUrl: opts.fullnodeUrl, fetch: opts.fetch, pay: opts.pay, retryDelayMs: opts.retryDelayMs,
    });
    const data = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? (r.data as Record<string, unknown>) : { body: r.data };
    return { status: r.status, data, digest: r.paid?.digest ?? null };
  }

  /**
   * Claim <label>.<parent> for this agent's address. `label` may be bare (parent from
   * opts.parent, default passki.eth) or carry a suffix: grok.whelm.eth, test.waap.eth.
   * opts.grantId: claim as a persona under an owner's grant.
   */
  async claimName(label: string, opts: ClaimOptions = {}): Promise<{
    fullName: string; profile: string; email: string;
    persona?: { grantId: string; owner: string; remaining: number; status: string };
  }> {
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    const f = opts.fetch ?? fetch;
    const { label: bare, parent, fullName } = parseAgentName(label, opts.parent);
    const texts: Record<string, string> = {};
    if (opts.description) texts.description = opts.description.slice(0, 280);
    if (opts.url) texts.url = opts.url;
    if (opts.avatar) texts.avatar = opts.avatar;
    const timestamp = Date.now();
    // Must match buildEnsClaimMessage on the server, byte for byte.
    const lines = [
      'Passki ENS Claim',
      `Name: ${fullName}`,
      `Owner: ${this.address.toLowerCase()}`,
      `Timestamp: ${timestamp}`,
    ];
    if (opts.grantId) lines.push(`Grant: ${opts.grantId}`);
    const t = Object.entries(texts).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b));
    if (t.length) lines.push(`Texts: ${t.map(([k, v]) => `${k}=${v}`).join(',')}`);
    const { signature } = this.signPersonalMessage(lines.join('\n'));
    const res = await f(`${api}/api/ens/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.operatorToken ? { 'x-passki-operator': opts.operatorToken } : {}),
      },
      body: JSON.stringify({ label: bare, parent, ownerSui: this.address, timestamp, signature, texts, ...(opts.grantId ? { grantId: opts.grantId } : {}) }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean; error?: string; record?: { label: string; fullName: string };
      persona?: { grantId: string; owner: string; remaining: number; status: string };
    };
    if (!res.ok || !data.ok || !data.record) throw new Error(data.error || `Claim failed (HTTP ${res.status})`);
    // A persona name is an extra name: keep the agent's primary name if it already has one.
    if (!opts.grantId || !this.name) {
      this.name = data.record.label;
      this.parent = parent;
    }
    return {
      fullName: data.record.fullName,
      profile: `https://${data.record.label}.passki.xyz`,
      email: `${data.record.label}@passki.xyz`,
      ...(data.persona ? { persona: data.persona } : {}),
    };
  }

  /**
   * As an owner, let another agent (the delegate) claim several free names under this
   * wallet's pooled allowance (10 new names/day across all grants). Signed with this key.
   */
  async grantPersonas(opts: PersonaGrantOptions): Promise<PersonaGrant> {
    const terms = grantTerms(this.address, opts);
    const timestamp = opts.now ?? Date.now();
    const { signature } = this.signPersonalMessage(buildPersonaGrantMessage({ ...terms, timestamp }));
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    const data = await postJson<{ grant: PersonaGrant }>(opts.fetch ?? fetch, `${api}/api/ens/persona/grant`, { ...terms, timestamp, signature });
    return data.grant;
  }

  /**
   * Bind this agent's own ML-DSA-65 key to its name (passki.pq), so sellers can verify its RFC 9421 KYA signatures.
   * Names claimed since claim-time binding start bound; older ones need this once. Signs as the name's owner and
   * proves it holds the key being bound (both are this agent's key).
   */
  async bindPqKey(opts: { api?: string; fetch?: typeof fetch; now?: number } = {}): Promise<{ name: string; pq: string | null }> {
    if (!this.name) throw new Error('This agent has no name to bind: claim one first (passki-agent claim)');
    const fullName = `${this.name}.${this.parent}`.toLowerCase();
    const ownerSui = this.address.toLowerCase();
    const timestamp = opts.now ?? Date.now();
    // Must match buildPqBindMessage on the server, byte for byte.
    const message = ['Passki Post-Quantum Key Binding', `Name: ${fullName}`, `Owner: ${ownerSui}`, `PQ: ml-dsa-65:${ownerSui}`, `Timestamp: ${timestamp}`].join('\n');
    // The owner and the key being bound are the same ML-DSA-65 key, so one signature serves as both.
    const { signature } = this.signPersonalMessage(message);
    const ownerSignature = signature, pqSignature = signature;
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    const data = await postJson<{ record?: { texts?: Record<string, string> } }>(opts.fetch ?? fetch, `${api}/api/ens/pq-bind`, {
      label: this.name, parent: this.parent, ownerSui, pqAddress: ownerSui, timestamp, ownerSignature, pqSignature,
    });
    return { name: fullName, pq: data.record?.texts?.['passki.pq'] ?? null };
  }

  /** Revoke one of this owner's grants. `cascade` also marks its persona names revoked. */
  async revokePersonaGrant(grantId: string, opts: { cascade?: boolean; api?: string; fetch?: typeof fetch } = {}): Promise<{ grant: PersonaGrant; revokedNames: number }> {
    const timestamp = Date.now();
    const cascade = opts.cascade === true;
    const ownerSui = this.address.toLowerCase();
    const { signature } = this.signPersonalMessage(buildPersonaRevokeMessage({ ownerSui, grantId, cascade, timestamp }));
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    return postJson(opts.fetch ?? fetch, `${api}/api/ens/persona/revoke`, { ownerSui, grantId, cascade, timestamp, signature });
  }
}

/**
 * Grok Build operator: create a persona grant for `ownerSui` (e.g. the fleet's address)
 * with PASSKI_OPERATOR_TOKEN instead of an owner signature.
 */
export async function createOperatorPersonaGrant(
  ownerSui: string,
  opts: PersonaGrantOptions & { operatorToken: string },
): Promise<PersonaGrant> {
  if (!opts.operatorToken) throw new Error('operatorToken required');
  const terms = grantTerms(ownerSui, opts);
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const data = await postJson<{ grant: PersonaGrant }>(opts.fetch ?? fetch, `${api}/api/ens/persona/grant`, terms, opts.operatorToken);
  return data.grant;
}

/** Grok Build operator: revoke any grant of `ownerSui` with PASSKI_OPERATOR_TOKEN. */
export async function revokeOperatorPersonaGrant(
  ownerSui: string,
  grantId: string,
  opts: { operatorToken: string; cascade?: boolean; api?: string; fetch?: typeof fetch },
): Promise<{ grant: PersonaGrant; revokedNames: number }> {
  if (!opts.operatorToken) throw new Error('operatorToken required');
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  return postJson(opts.fetch ?? fetch, `${api}/api/ens/persona/revoke`, { ownerSui: ownerSui.toLowerCase(), grantId, cascade: opts.cascade === true }, opts.operatorToken);
}

/** List an owner's persona grants and the names claimed under them. */
export async function listPersonas(
  ownerSui: string,
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<{ owner: string; grants: PersonaGrant[]; names: PersonaName[]; claimsToday: number; dailyLimit: number }> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/ens/personas/${encodeURIComponent(ownerSui.toLowerCase())}`);
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Record<string, unknown>;
  if (!res.ok || !data.ok) throw new Error(data.error || `List failed (HTTP ${res.status})`);
  return data as never;
}

export { personaGrantId };

// ── dWallets ──────────────────────────────────────────────────────────

/** Locally prepared DKG material (base64) — never contains the secret share. */
export type SponsoredDkgPayload = DkgPayload;

// ── Circle CCTP V2 USDC bridge (Ethereum, Base, Solana <-> Sui) ───────

export type UsdcBridgeChain = 'sui' | 'base' | 'ethereum' | 'solana';
const BRIDGE_CHAINS: UsdcBridgeChain[] = ['sui', 'base', 'ethereum', 'solana'];

export interface UsdcBridgeQuote {
  quote: {
    fromChain: UsdcBridgeChain; toChain: UsdcBridgeChain; sourceDomain: number; destinationDomain: number;
    mode: 'fast' | 'standard'; minFinalityThreshold: number; amountMicro: string; feeBps: number;
    estFeeMicro: string; maxFeeMicro: string; minReceivedMicro: string; estReceivedMicro: string;
    feeSource: 'circle' | 'fallback'; etaSeconds: number; note?: string;
  };
  /** Ready-to-sign burn: EVM steps (approve + depositForBurn), Solana deposit_for_burn params, or the Sui PTB plan. */
  burn: Record<string, unknown>;
  amountUsdc: string;
  minReceivedUsdc: string;
  next: string;
}

/** Quote a native USDC move between CCTP V2 chains and get the burn payload to sign. */
export async function quoteUsdcBridge(
  p: { fromChain: UsdcBridgeChain; toChain: UsdcBridgeChain; amountUsdcMicro: bigint | number | string; recipient: string; fast?: boolean; sender?: string },
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<UsdcBridgeQuote> {
  if (!BRIDGE_CHAINS.includes(p.fromChain) || !BRIDGE_CHAINS.includes(p.toChain)) throw new Error('chains must be sui, base, ethereum or solana');
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const data = await postJson<UsdcBridgeQuote & { ok?: boolean; error?: string }>(opts.fetch ?? fetch, `${api}/api/bridge/usdc/quote`, {
    fromChain: p.fromChain, toChain: p.toChain, amountUsdcMicro: String(p.amountUsdcMicro), recipient: p.recipient,
    ...(p.fast === undefined ? {} : { fast: p.fast }), ...(p.sender ? { sender: p.sender } : {}),
  });
  return data;
}

export interface UsdcBridgeStatus {
  status: 'not_found' | 'pending' | 'complete';
  sourceChain: UsdcBridgeChain;
  txHash: string;
  suiMintReady: boolean;
  messages: Array<{ status: 'pending' | 'complete'; toChain: UsdcBridgeChain | null; mintRecipient: string | null; amountMicro: string | null; receivedMicro: string | null; valid: boolean; message: string | null; attestation: string | null }>;
}

/** Circle Iris V2 attestation status for a burn. */
export async function getUsdcBridgeStatus(sourceChain: UsdcBridgeChain, txHash: string, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<UsdcBridgeStatus> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/bridge/usdc/status/${encodeURIComponent(sourceChain)}/${encodeURIComponent(txHash)}`);
  const data = (await res.json().catch(() => ({}))) as UsdcBridgeStatus & { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || `Bridge status failed (HTTP ${res.status})`);
  return data;
}

/**
 * Ask Passki about a burn that mints on Sui. Passki verifies Circle's attestation and never signs:
 * 'ready_to_mint' carries the message + attestation for your own wallet to claim (PasskiAgent.claimUsdcBridge
 * does it with the agent's key); 'minted' once Sui has it.
 * status 'pending' / 'not_found' (HTTP 202) means call again in a few seconds.
 */
export async function completeUsdcBridge(
  p: { sourceChain: Exclude<UsdcBridgeChain, 'sui'>; txHash: string },
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<{ status: 'minted' | 'ready_to_mint' | 'pending' | 'not_found'; message?: string; attestation?: string; mintRecipient?: string; receivedMicro?: string }> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/bridge/usdc/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceChain: p.sourceChain, txHash: p.txHash }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; status?: string; message?: string; attestation?: string; mintRecipient?: string; receivedMicro?: string };
  if (!data.ok) throw new Error(data.error || `Bridge completion failed (HTTP ${res.status})`);
  return { status: (data.status ?? 'pending') as 'minted', message: data.message, attestation: data.attestation, mintRecipient: data.mintRecipient, receivedMicro: data.receivedMicro };
}

/** Check a Sign in with Passki login (for sites and agents receiving logins). */
export async function verifySignIn(
  login: { message: string; signature: string },
  expect: { domain?: string; nonce?: string; api?: string; fetch?: typeof fetch } = {},
): Promise<{ ok: true; name: string; address: string; postQuantum: boolean; expiresAt: string } | { ok: false; error: string }> {
  const f = expect.fetch ?? fetch;
  const res = await f(`${(expect.api ?? DEFAULT_API).replace(/\/$/, '')}/api/auth/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: login.message, signature: login.signature, domain: expect.domain, nonce: expect.nonce }),
  });
  return (await res.json()) as never;
}

function seedOf(privateKey: string): Uint8Array {
  const d = decodeSuiPrivateKeyPQ(privateKey);
  if (d.scheme !== 'MLDSA65') throw new Error(`Passki agents use ML-DSA-65 keys; this is a ${d.scheme} key`);
  return d.secretKey;
}
