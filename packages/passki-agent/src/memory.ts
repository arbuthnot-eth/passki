/**
 * Long-term agent memory on Walrus Memory (https://docs.wal.app/walrus-memory).
 *
 * Walrus Memory authenticates with an Ed25519 "delegate key" that the memory account's owner registers on Sui. The
 * agent derives that key from its own seed (HKDF-SHA256), so there is no extra secret to store or to leak: the owner
 * registers the public key once, and can remove it at any time without touching the agent's wallet.
 *
 * The hosted relayer sees the text of a memory while it embeds and encrypts it, before the encrypted copy goes to
 * Walrus. Never store keys, passwords or anything else the relayer must not read.
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';

export const WALRUS_MEMORY_RELAYER = 'https://relayer.memory.walrus.xyz';
export const AGENT_MEMORY_SALT = 'passki/agent/walrus-memory/v1';
export const AGENT_MEMORY_MAX_TEXT = 8_000;
const enc = new TextEncoder();

/** The agent's Walrus Memory delegate key. Separate from its wallet key: knowing one does not reveal the other. */
export function deriveMemoryDelegateSeed(rootSeed: Uint8Array): Uint8Array {
  if (rootSeed.length !== 32) throw new Error('Expected a 32-byte agent seed');
  return hkdf(sha256, rootSeed, enc.encode(AGENT_MEMORY_SALT), enc.encode('ed25519:delegate'), 32);
}

export interface MemoryDelegate {
  /** 64 hex characters: register this on the memory account. */
  publicKey: string;
  suiAddress: string;
}

export function memoryDelegateOf(rootSeed: Uint8Array): MemoryDelegate {
  const seed = deriveMemoryDelegateSeed(rootSeed);
  try {
    const pk = Ed25519Keypair.fromSecretKey(seed).getPublicKey();
    return { publicKey: [...pk.toRawBytes()].map((b) => b.toString(16).padStart(2, '0')).join(''), suiAddress: pk.toSuiAddress() };
  } finally { seed.fill(0); }
}

export interface AgentMemoryConfig {
  /** MemWalAccount object id on Sui. */
  accountId: string;
  /** Memory space inside the account; defaults to the agent's name or address. */
  namespace?: string;
  serverUrl?: string;
}

export interface MemoryHit { text: string; distance: number; blobId: string; createdAt: string | null }

/** The part of the Walrus Memory client Passki uses; tests pass a fake. */
export interface MemoryClient {
  rememberAndWait(text: string, opts?: { timeoutMs?: number }): Promise<{ blob_id: string; namespace: string }>;
  recall(p: { query: string; limit?: number }): Promise<{ results: Array<{ text: string; distance: number; blob_id: string; created_at?: string }>; dropped_count?: number }>;
  destroy(): void;
}
export type MemoryClientFactory = (cfg: { key: Uint8Array; accountId: string; serverUrl: string; namespace: string }) => MemoryClient | Promise<MemoryClient>;

const defaultFactory: MemoryClientFactory = async (cfg) => (await import('@mysten-incubation/memwal')).MemWal.create(cfg);

/** Text that looks like a private key or seed phrase never leaves the machine. */
const SECRET_RE = /suiprivkey1[0-9a-z]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|xox[abp]|ghp|gho|github_pat)[-_][A-Za-z0-9_-]{16,}|\b(?:private[ _-]?key|seed phrase|mnemonic|password)\b\s*(?:is|[:=])\s*\S+/i;

export function normalizeMemoryConfig(cfg: AgentMemoryConfig, fallbackNamespace: string): Required<AgentMemoryConfig> {
  const accountId = String(cfg.accountId ?? '').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(accountId)) throw new Error('memory account must be a MemWalAccount object id (0x + 64 hex)');
  const namespace = (cfg.namespace ?? fallbackNamespace).trim();
  if (!namespace || enc.encode(namespace).length > 255) throw new Error('memory namespace must be 1 to 255 bytes');
  let url: URL;
  try { url = new URL(cfg.serverUrl ?? WALRUS_MEMORY_RELAYER); } catch { throw new Error('memory relayer must be a URL'); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('memory relayer must use https');
  return { accountId, namespace, serverUrl: url.origin };
}

/** Remember and recall as this agent. Each call opens a client and wipes its key copy afterwards. */
export class AgentMemory {
  readonly config: Required<AgentMemoryConfig>;
  readonly delegate: MemoryDelegate;
  #seed: Uint8Array;
  #factory: MemoryClientFactory;

  constructor(rootSeed: Uint8Array, config: Required<AgentMemoryConfig>, factory: MemoryClientFactory = defaultFactory) {
    this.#seed = deriveMemoryDelegateSeed(rootSeed);
    this.delegate = memoryDelegateOf(rootSeed);
    this.config = config;
    this.#factory = factory;
  }

  async #with<T>(f: (c: MemoryClient) => Promise<T>): Promise<T> {
    const c = await this.#factory({ key: this.#seed, ...this.config });
    try {
      return await f(c);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/\b401\b|unauthori[sz]ed/i.test(msg)) {
        throw new Error('Walrus Memory refused this agent. Ask the memory account owner to register delegate key ' + this.delegate.publicKey + ' on account ' + this.config.accountId);
      }
      throw e;
    } finally { c.destroy(); }
  }

  /** Store one fact and wait until it can be recalled. */
  async remember(text: string, opts: { timeoutMs?: number } = {}): Promise<{ blobId: string; namespace: string }> {
    const t = String(text ?? '').trim();
    if (!t) throw new Error('memory text is required');
    if (t.length > AGENT_MEMORY_MAX_TEXT) throw new Error('memory text is too long (max ' + AGENT_MEMORY_MAX_TEXT + ' characters)');
    if (SECRET_RE.test(t)) throw new Error('this looks like it contains a secret; it was not sent');
    const r = await this.#with((c) => c.rememberAndWait(t, { timeoutMs: opts.timeoutMs ?? 60_000 }));
    return { blobId: r.blob_id, namespace: r.namespace };
  }

  /** Search by meaning. `dropped` counts matches Walrus or Seal could not return, so an empty list is not mistaken for "nothing stored". */
  async recall(query: string, limit = 5): Promise<{ namespace: string; memories: MemoryHit[]; dropped: number }> {
    const q = String(query ?? '').trim();
    if (!q) throw new Error('recall query is required');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be a whole number from 1 to 100');
    const r = await this.#with((c) => c.recall({ query: q, limit }));
    return {
      namespace: this.config.namespace,
      memories: r.results.map((m) => ({ text: m.text, distance: m.distance, blobId: m.blob_id, createdAt: m.created_at ?? null })),
      dropped: r.dropped_count ?? 0,
    };
  }
}
