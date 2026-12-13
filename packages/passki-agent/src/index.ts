/**
 * @passki/agent — give an AI agent a Passki identity:
 *   - a post-quantum Sui wallet (ML-DSA-65, signature flag 0x07, live on mainnet),
 *   - a free name, <label>.passki.eth (also <label>.passki.xyz and the planned <label>@passki.xyz),
 *   - Sign in with Passki logins that any site can check at https://passki.xyz/api/auth/verify.
 *
 * The key never leaves the machine. The server only ever sees signatures.
 */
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
import { buildIkaRedeemMessage, normalizeCurve, type IkaVoucherCurve } from '../../../src/ika-voucher-message.js';
import { seedFromLocalSecret } from '../../../src/client/ika-user-seed.js';
import { Transaction } from '@mysten/sui/transactions';
import { SuiGrpcClient } from '@mysten/sui/grpc';

/** Fullnode gRPC endpoints. Building goes through gRPC: mainnet GraphQL now returns a
 *  TransactionExpiration variant the SDK's GraphQL resolver can't decode. */
export const SUI_FULLNODE: Record<'sui:mainnet' | 'sui:testnet', string> = {
  'sui:mainnet': 'https://fullnode.mainnet.sui.io:443',
  'sui:testnet': 'https://fullnode.testnet.sui.io:443',
};

/** One x402 v2 payment option, as returned in a 402 body's `accepts`. */
export interface X402Accept {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  extra?: Record<string, unknown>;
}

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

export class PasskiAgent {
  readonly address: string;
  name: string | null;
  /** Parent of the primary name. */
  parent: AgentNameParent = DEFAULT_AGENT_NAME_PARENT;
  #seed: Uint8Array;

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
   * Redeem a funded sponsored-dWallet voucher. Run prepareDKG locally first (with the
   * treasury address as DKG sender) and pass only the encrypted share; Passki fronts the
   * SUI gas, the 0.1 SUI DKG fee and the IKA fee, and this agent receives the DWalletCap.
   */
  async redeemSponsoredDWallet(
    voucherId: string,
    dkg: SponsoredDkgPayload,
    opts: { curve?: IkaVoucherCurve; api?: string; fetch?: typeof fetch; now?: number } = {},
  ): Promise<{ digest: string; voucher: DWalletVoucher }> {
    const curve = normalizeCurve(opts.curve ?? 'secp256k1', null);
    if (!curve) throw new Error("curve must be 'secp256k1' or 'ed25519'");
    if ('userSecretKeyShare' in (dkg as object)) throw new Error('Never send the user secret share');
    const timestamp = opts.now ?? Date.now();
    const { signature } = this.signPersonalMessage(buildIkaRedeemMessage({ voucherId, recipient: this.address, curve, timestamp }));
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    return postJson(opts.fetch ?? fetch, `${api}/api/ika/redeem`, { voucherId, recipient: this.address, curve, timestamp, signature, dkg });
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
  signIn(opts: { domain: string; nonce: string; uri?: string; ttlSeconds?: number; now?: number }): SignInResult {
    if (!this.name) throw new Error('Claim a name first (agent.claimName)');
    const domain = opts.domain.trim().toLowerCase();
    const uri = opts.uri ?? `https://${domain}`;
    if (new URL(uri).host !== domain) throw new Error('uri host must equal domain');
    if (!/^[A-Za-z0-9]{8,}$/.test(opts.nonce)) throw new Error('nonce must be at least 8 letters/digits');
    const now = opts.now ?? Date.now();
    const ttl = Math.min(Math.max(opts.ttlSeconds ?? 300, 30), 24 * 60 * 60);
    const message = buildPasskiLoginMessage({
      domain,
      name: this.fullName!,
      address: this.address,
      uri,
      nonce: opts.nonce,
      issuedAt: new Date(now).toISOString(),
      expirationTime: new Date(now + ttl * 1000).toISOString(),
    });
    const { signature } = this.signPersonalMessage(message);
    return { message, signature, name: this.fullName!, address: this.address };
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
   * Fetch an x402-priced resource, paying in SUI on Sui (mainnet preferred, testnet accepted) if asked:
   * GET → 402 → send `amount` of `asset` to `payTo` signed with this agent's ML-DSA-65 key
   * → retry with PAYMENT-SIGNATURE and, if named, X-Passki-* headers that sign that header.
   * Refuses to pay more than `maxMist`.
   */
  /**
   * Finish a Circle CCTP V2 burn whose USDC is minted on Sui: Passki checks Circle's attestation, and this agent
   * signs the Sui claim with its own key (it pays ≈0.005 SUI gas). Polls until Sui has received the message.
   */
  async claimUsdcBridge(
    p: { sourceChain: Exclude<UsdcBridgeChain, 'sui'>; txHash: string; voucherId?: string },
    opts: { api?: string; fetch?: typeof fetch; fullnodeUrl?: string; intervalMs?: number; maxPolls?: number; submitMint?: (message: string, attestation: string) => Promise<string> } = {},
  ): Promise<{ status: 'minted'; digest: string | null; voucher?: DWalletVoucher; receivedMicro?: string }> {
    const submit = opts.submitMint ?? ((m: string, a: string) => this.submitSuiMint(m, a, opts.fullnodeUrl));
    let digest: string | null = null;
    for (let i = 0; i < (opts.maxPolls ?? 120); i++) {
      const r = await completeUsdcBridge(p, opts);
      if (r.status === 'minted') return { status: 'minted', digest, voucher: r.voucher, receivedMicro: r.receivedMicro };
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

  async payPerUse(url: string, opts: { maxMist?: bigint; fullnodeUrl?: string; fetch?: typeof fetch } = {}): Promise<PayPerUseResult> {
    const f = opts.fetch ?? fetch;
    const first = await f(url);
    if (first.status !== 402) return { status: first.status, data: (await first.json().catch(() => ({}))) as Record<string, unknown>, digest: null };
    const challenge = (await first.json()) as { accepts?: X402Accept[] };
    const accepts = (challenge.accepts ?? []).filter((a) => a.scheme === 'exact' && (a.network === 'sui:mainnet' || a.network === 'sui:testnet'));
    const opt = accepts.find((a) => a.network === 'sui:mainnet') ?? accepts[0];
    if (!opt) throw new Error('No Sui payment option offered');
    const network = opt.network as 'sui:mainnet' | 'sui:testnet';
    const amount = BigInt(opt.amount);
    const max = opts.maxMist ?? 100_000_000n; // 0.1 SUI
    if (amount > max) throw new Error(`Price ${amount} MIST is over this agent's limit of ${max}`);
    if (opt.asset !== '0x2::sui::SUI') throw new Error(`Only SUI payments are supported here, not ${opt.asset}`);

    const client = new SuiGrpcClient({ baseUrl: opts.fullnodeUrl ?? SUI_FULLNODE[network], network: network === 'sui:mainnet' ? 'mainnet' : 'testnet' });
    const tx = new Transaction();
    tx.setSender(this.address);
    const [coin] = tx.splitCoins(tx.gas, [amount]);
    tx.transferObjects([coin], opt.payTo);
    const bytes = await tx.build({ client: client as never });
    const { signature } = this.signTransaction(bytes);
    const exec = await client.executeTransaction({ transaction: bytes, signatures: [signature] }) as {
      Transaction?: { digest: string }; FailedTransaction?: { digest: string };
    };
    if (!exec.Transaction) throw new Error(`Payment transaction failed (${exec.FailedTransaction?.digest ?? 'no digest'})`);
    const digest = exec.Transaction.digest;
    await client.waitForTransaction({ digest, timeout: 30_000 });

    const payment = btoa(JSON.stringify({ x402Version: 2, scheme: 'exact', network, payload: { digest } }));
    const headers: Record<string, string> = { 'payment-signature': payment };
    if (this.name) Object.assign(headers, await this.aiHeaders(payment));
    // The indexer can lag finality by a moment: retry briefly while it says "not found yet".
    for (let i = 0; ; i++) {
      const res = await f(url, { headers: i === 0 ? headers : this.name ? { ...headers, ...(await this.aiHeaders(payment)) } : headers });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const notYet = res.status === 402 && /not found yet|not finalized/i.test(String(data.error ?? ''));
      if (!notYet || i >= 5) return { status: res.status, data, digest };
      await new Promise((r) => setTimeout(r, 1500));
    }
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

// ── USDC-paid sponsored dWallets ─────────────────────────────────────

/** A sponsored-dWallet voucher as the server reports it. */
export interface DWalletVoucher {
  voucherId: string;
  status: 'pending' | 'funded' | 'redeeming' | 'redeemed' | 'expired';
  recipient: string;
  curve: IkaVoucherCurve;
  usdcAmountMicro: number;
  usdcAmount: string;
  payTo: string;
  payUrl: string;
  qrPayload: string;
  statusUrl: string;
  payBy: number;
  expiresAt: number;
  redeemDigest: string | null;
  /** x402 v2 payment options (present while pending). */
  accepts?: unknown[];
}

/** Locally prepared DKG material (base64) — never contains the secret share. */
export interface SponsoredDkgPayload {
  userDKGMessage: string;
  encryptedUserShareAndProof: string;
  userPublicOutput: string;
  signerPublicKey: string;
  encryptionKeyAddress: string;
  sessionIdentifier: string;
  encryptionKey?: string;
  encryptionKeySignature?: string;
}

/**
 * Sponsor a dWallet for `recipient`. Without an operator token this returns a
 * pending voucher (HTTP 402) with the exact USDC amount + pay URL; it funds as
 * soon as that USDC lands. With PASSKI_OPERATOR_TOKEN (Grok Build) it's funded at once.
 */
export async function sponsorDWallet(
  recipient: string,
  opts: { curve?: IkaVoucherCurve; sponsor?: string; expiresInSec?: number; operatorToken?: string; api?: string; fetch?: typeof fetch; sourceChain?: UsdcBridgeChain } = {},
): Promise<DWalletVoucher> {
  const curve = normalizeCurve(opts.curve ?? 'secp256k1', null);
  if (!curve) throw new Error("curve must be 'secp256k1' or 'ed25519'");
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/ika/voucher`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(opts.operatorToken ? { 'x-passki-operator': opts.operatorToken } : {}) },
    body: JSON.stringify({ recipient: recipient.toLowerCase(), curve, ...(opts.sponsor ? { sponsor: opts.sponsor.toLowerCase() } : {}), ...(opts.expiresInSec ? { expiresInSec: opts.expiresInSec } : {}), ...(opts.sourceChain ? { sourceChain: opts.sourceChain } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as DWalletVoucher & { ok?: boolean; error?: string };
  if (!data.ok || (res.status !== 402 && !res.ok)) throw new Error(data.error || `Voucher failed (HTTP ${res.status})`);
  return data;
}

/** One source chain's line in the read-only DKG quote. */
export interface DWalletQuoteChain {
  usdcAmount: string;
  usdcAmountMicro: number;
  method: 'sui-transfer' | 'solana-pay' | 'x402-or-cctp' | 'cctp';
  payTo: string | null;
  howToPay: string;
  /** Non-Sui chains: the CCTP burn that covers the price plus the worst-case Fast fee, rounded up to the cent. */
  cctp?: { amountMicro: number; usdcAmount: string; maxFeeMicro: number };
}

/** GET /api/ika/quote: the cent-rounded USDC price to sponsor a dWallet, per source chain. */
export interface DWalletQuote {
  ok: true;
  curve: IkaVoucherCurve;
  usdcAmount: string;
  usdcAmountMicro: number;
  quotedAt: number;
  chains: Record<'sui' | 'solana' | 'base' | 'ethereum', DWalletQuoteChain>;
}

/** Read-only quote for the USDC (rounded up to the nearest cent) a sponsored dWallet costs on each chain. Creates no voucher. */
export async function getDWalletQuote(opts: { curve?: IkaVoucherCurve; api?: string; fetch?: typeof fetch } = {}): Promise<DWalletQuote> {
  const curve = normalizeCurve(opts.curve ?? 'secp256k1', null);
  if (!curve) throw new Error("curve must be 'secp256k1' or 'ed25519'");
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/ika/quote?curve=${curve}`);
  const data = (await res.json().catch(() => ({}))) as Partial<DWalletQuote> & { error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || `Quote failed (HTTP ${res.status})`);
  return data as DWalletQuote;
}

/** Voucher status (pending → funded → redeemed, or expired). Polling also detects the USDC payment. */
export async function getDWalletVoucher(voucherId: string, opts: { api?: string; fetch?: typeof fetch } = {}): Promise<DWalletVoucher> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/ika/voucher/${encodeURIComponent(voucherId)}`);
  const data = (await res.json().catch(() => ({}))) as DWalletVoucher & { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || `Voucher lookup failed (HTTP ${res.status})`);
  return data;
}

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
 * does it with the agent's key); 'minted' once Sui has it. With voucherId (burn paid to the treasury) the voucher funds.
 * status 'pending' / 'not_found' (HTTP 202) means call again in a few seconds.
 */
export async function completeUsdcBridge(
  p: { sourceChain: Exclude<UsdcBridgeChain, 'sui'>; txHash: string; voucherId?: string },
  opts: { api?: string; fetch?: typeof fetch } = {},
): Promise<{ status: 'minted' | 'ready_to_mint' | 'pending' | 'not_found'; message?: string; attestation?: string; mintRecipient?: string; receivedMicro?: string; voucher?: DWalletVoucher }> {
  const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
  const res = await (opts.fetch ?? fetch)(`${api}/api/bridge/usdc/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceChain: p.sourceChain, txHash: p.txHash, ...(p.voucherId ? { voucherId: p.voucherId } : {}) }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; status?: string; message?: string; attestation?: string; mintRecipient?: string; receivedMicro?: string; voucher?: DWalletVoucher };
  if (!data.ok) throw new Error(data.error || `Bridge completion failed (HTTP ${res.status})`);
  return { status: (data.status ?? 'pending') as 'minted', message: data.message, attestation: data.attestation, mintRecipient: data.mintRecipient, receivedMicro: data.receivedMicro, voucher: data.voucher };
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
