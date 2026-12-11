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

/** What gets saved to disk (or an env var). `privateKey` is a suiprivkey… ML-DSA-65 seed. Keep it secret. */
export interface AgentKeyFile {
  kind: 'passki-agent';
  version: 1;
  name: string | null;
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
  fetch?: typeof fetch;
}

const enc = new TextEncoder();
const toBytes = (m: string | Uint8Array) => (typeof m === 'string' ? enc.encode(m) : m);

export class PasskiAgent {
  readonly address: string;
  name: string | null;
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
    const agent = new PasskiAgent(seedOf(key.privateKey), key.name);
    if (agent.address !== key.address) throw new Error('Key file address does not match its private key');
    return agent;
  }

  /** The full name, e.g. scout.passki.eth (null until claimed). */
  get fullName(): string | null {
    return this.name ? `${this.name}.passki.eth` : null;
  }

  toKeyFile(): AgentKeyFile {
    return {
      kind: 'passki-agent',
      version: 1,
      name: this.name,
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
      name: `${this.name}.passki.eth`,
      address: this.address,
      uri,
      nonce: opts.nonce,
      issuedAt: new Date(now).toISOString(),
      expirationTime: new Date(now + ttl * 1000).toISOString(),
    });
    const { signature } = this.signPersonalMessage(message);
    return { message, signature, name: `${this.name}.passki.eth`, address: this.address };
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

  /** Claim <label>.passki.eth for this agent's address. */
  async claimName(label: string, opts: ClaimOptions = {}): Promise<{ fullName: string; profile: string; email: string }> {
    const api = (opts.api ?? DEFAULT_API).replace(/\/$/, '');
    const f = opts.fetch ?? fetch;
    const bare = label.trim().toLowerCase().replace(/\.passki\.eth$/, '');
    const texts: Record<string, string> = {};
    if (opts.description) texts.description = opts.description.slice(0, 280);
    if (opts.url) texts.url = opts.url;
    if (opts.avatar) texts.avatar = opts.avatar;
    const timestamp = Date.now();
    // Must match buildEnsClaimMessage on the server, byte for byte.
    const lines = [
      'Passki ENS Claim',
      `Name: ${bare}.passki.eth`,
      `Owner: ${this.address.toLowerCase()}`,
      `Timestamp: ${timestamp}`,
    ];
    const t = Object.entries(texts).filter(([, v]) => v).sort(([a], [b]) => a.localeCompare(b));
    if (t.length) lines.push(`Texts: ${t.map(([k, v]) => `${k}=${v}`).join(',')}`);
    const { signature } = this.signPersonalMessage(lines.join('\n'));
    const res = await f(`${api}/api/ens/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.operatorToken ? { 'x-passki-operator': opts.operatorToken } : {}),
      },
      body: JSON.stringify({ label: bare, parent: 'passki.eth', ownerSui: this.address, timestamp, signature, texts }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; record?: { label: string; fullName: string } };
    if (!res.ok || !data.ok || !data.record) throw new Error(data.error || `Claim failed (HTTP ${res.status})`);
    this.name = data.record.label;
    return { fullName: data.record.fullName, profile: `https://${data.record.label}.passki.xyz`, email: `${data.record.label}@passki.xyz` };
  }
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
