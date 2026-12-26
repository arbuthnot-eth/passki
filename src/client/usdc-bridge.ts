/**
 * Browser client for the Circle CCTP V2 USDC bridge into Sui. Passki holds no key and pays nothing: the source
 * chain's wallet signs and pays the burn, and the user's own Sui wallet claims the USDC (≈0.005 SUI gas).
 *
 *   bridgeSolanaUsdcToSui  → Solana wallet (Phantom, Brave, Solflare…) burns USDC to the user's own Sui address
 *   pollUsdcBridgeComplete → waits for Circle's attestation, then the Sui wallet claims once
 */

export type BridgeChain = 'base' | 'ethereum' | 'solana';

type BridgeComplete = { ok: boolean; status: string; message?: string; attestation?: string; error?: string };

/**
 * Ask Passki about a CCTP burn. Passki verifies Circle's attestation and never signs: while Sui has not received
 * the message it answers `ready_to_mint` with the message + attestation for the caller's own wallet to mint; once
 * Sui has it, `minted`.
 */
export async function completeUsdcBridge(sourceChain: BridgeChain, txHash: string, f: typeof fetch = fetch): Promise<BridgeComplete> {
  const res = await f('/api/bridge/usdc/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceChain, txHash }) });
  const data = (await res.json().catch(() => ({}))) as Partial<BridgeComplete>;
  if (!data.ok) throw new Error(data.error || `Bridge completion failed (HTTP ${res.status})`);
  return { ok: true, status: data.status ?? 'unknown', message: data.message, attestation: data.attestation };
}

/** The connected Sui wallet mints the attested USDC itself (≈0.005 SUI gas); the USDC goes to the burn's recipient. */
export async function mintUsdcOnSuiFromWallet(
  message: string, attestation: string, sender: string,
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>,
): Promise<string> {
  const [{ buildSuiMintTransaction }, { grpcClient }] = await Promise.all([import('../cctp-v2.js'), import('../rpc.js')]);
  const tx = await buildSuiMintTransaction({ message, attestation, sender });
  const { buildForAnyWallet } = await import('../gasless-send.js');
  const bytes = Object.assign(await buildForAnyWallet(tx, grpcClient), { tx });
  const { digest } = await signAndExecute(bytes);
  return digest; // WaaP can return '' on success; polling confirms on chain either way
}

/**
 * Keep calling /complete until Sui has received the message. When it is ready to mint, `mint` (the user's own
 * Sui wallet) signs the claim once; without one, this stops with a clear error.
 */
export async function pollUsdcBridgeComplete(
  sourceChain: BridgeChain, txHash: string,
  opts: { intervalMs?: number; signal?: AbortSignal; fetch?: typeof fetch; onStatus?: (m: string) => void; mint?: (message: string, attestation: string) => Promise<unknown> } = {},
): Promise<void> {
  let minted = false;
  let unseen = 0; // ready_to_mint answers after our claim: Sui never received it (the wallet's tx failed or was dropped)
  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const r = await completeUsdcBridge(sourceChain, txHash, opts.fetch).catch((e) => { if (/not found|does not|destination caller/i.test(String(e))) throw e; return null; });
    if (r?.status === 'minted') return;
    if (r?.status === 'ready_to_mint' && minted && ++unseen >= 12) {
      throw new Error('Your claim was not seen on Sui. Check the transaction in your wallet, then try again: the USDC is still waiting for you.');
    }
    if (r?.status === 'ready_to_mint' && !minted) {
      if (!opts.mint) throw new Error('Circle has attested the USDC. Connect a Sui wallet to claim it on Sui (≈0.005 SUI gas).');
      if (!r.message || !r.attestation) throw new Error('Bridge returned no attestation to claim');
      opts.onStatus?.('Claim the USDC on Sui in your wallet\u2026');
      await opts.mint(r.message, r.attestation);
      minted = true;
      opts.onStatus?.('Claimed \u2014 confirming\u2026');
    } else if (r?.status === 'pending' || r?.status === 'not_found') opts.onStatus?.('Bridging USDC via Circle CCTP\u2026');
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 5_000));
  }
}

// ── Solana USDC -> the user's own Sui address ───────────────────────

/** Minimal injected Solana provider (Brave Wallet's window.braveSolana, Phantom's window.solana / window.phantom.solana). */
export interface InjectedSolana {
  connect(opts?: unknown): Promise<{ publicKey?: { toBase58?: () => string; toString(): string } } | void>;
  publicKey?: { toBase58?: () => string; toString(): string } | null;
  request?(a: { method: string; params?: unknown }): Promise<unknown>;
}

export function injectedSolana(): InjectedSolana | null {
  const g = globalThis as { braveSolana?: unknown; phantom?: { solana?: unknown }; solana?: unknown };
  const cand = [g.braveSolana, g.phantom?.solana, g.solana].find((w) => !!w && typeof (w as InjectedSolana).connect === 'function');
  return (cand as InjectedSolana | undefined) ?? null;
}

type WsAccount = { address: string; publicKey: Uint8Array; chains: readonly string[] };
type WsSolanaWallet = {
  name: string; accounts: readonly WsAccount[];
  features: Record<string, unknown> & {
    'standard:connect'?: { connect(): Promise<{ accounts: readonly WsAccount[] }> };
    'solana:signTransaction'?: { signTransaction(...inputs: Array<{ account: WsAccount; transaction: Uint8Array; chain?: string }>): Promise<Array<{ signedTransaction: Uint8Array }>> };
  };
};

/** Wallet Standard Solana wallets (Phantom, Brave, Solflare, Backpack register here). */
async function standardSolanaWallets(): Promise<WsSolanaWallet[]> {
  try {
    const { getWallets } = await import('@wallet-standard/app');
    return (getWallets().get() as unknown as WsSolanaWallet[]).filter((w) => !!w.features['solana:signTransaction'] && !!w.features['standard:connect']);
  } catch { return []; }
}

export async function hasSolanaWallet(): Promise<boolean> {
  return !!injectedSolana() || (await standardSolanaWallets()).length > 0;
}

export interface SolanaSigner { owner: string; sign(txBytes: Uint8Array): Promise<Uint8Array> }

/**
 * Connect a Solana wallet and return a signer that yields the fully serialized, owner-signed transaction.
 * The wallet must sign our exact message: anything it changes is caught here (and again by the server).
 */
export async function connectSolanaSigner(): Promise<SolanaSigner> {
  const { parseTransaction, verifySignature, withSignature } = await import('../solana-cctp.js');
  const { base58 } = await import('@scure/base');
  const guard = (orig: Uint8Array, owner: string, signedOrSig: Uint8Array): Uint8Array => {
    const o = parseTransaction(orig);
    let sig: Uint8Array;
    if (signedOrSig.length === 64) sig = signedOrSig;
    else {
      const s = parseTransaction(signedOrSig);
      if (s.message.length !== o.message.length || s.message.some((b, i) => b !== o.message[i])) throw new Error('Your wallet changed the transaction; please try again with Brave Wallet or Phantom');
      sig = s.signatures[s.accountKeys.indexOf(owner)];
    }
    if (!verifySignature(sig, o.message, owner)) throw new Error('Wallet returned an invalid signature');
    return withSignature(orig, owner, sig);
  };
  const inj = injectedSolana();
  if (inj && typeof inj.request === 'function') {
    const res = (await inj.connect()) as { publicKey?: { toBase58?: () => string; toString(): string } } | undefined;
    const pk = res?.publicKey ?? inj.publicKey;
    if (!pk) throw new Error('Solana wallet did not share an address');
    const owner = pk.toBase58 ? pk.toBase58() : pk.toString();
    return {
      owner,
      sign: async (tx) => {
        const out = (await inj.request!({ method: 'signTransaction', params: { message: base58.encode(tx) } })) as { signature?: string; transaction?: string } | string;
        const sigB58 = typeof out === 'string' ? out : out?.signature;
        if (typeof sigB58 === 'string') { const b = base58.decode(sigB58); return guard(tx, owner, b); }
        if (out && typeof out === 'object' && typeof out.transaction === 'string') return guard(tx, owner, base58.decode(out.transaction));
        throw new Error('Solana wallet returned no signature');
      },
    };
  }
  const [w] = await standardSolanaWallets();
  if (!w) throw new Error('No Solana wallet found. Use Brave Wallet or Phantom, or scan the QR.');
  const { accounts } = await w.features['standard:connect']!.connect();
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith('solana:'))) ?? accounts[0];
  if (!account) throw new Error('Solana wallet did not share an address');
  return {
    owner: account.address,
    sign: async (tx) => {
      const [r] = await w.features['solana:signTransaction']!.signTransaction({ account, transaction: tx, chain: 'solana:mainnet' });
      return guard(tx, account.address, r.signedTransaction);
    },
  };
}

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const burnKey = (recipientSui: string) => 'passki:sol-burn:' + recipientSui.toLowerCase();
const defaultStorage = (): KV | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** A Solana burn to this Sui address that has not been claimed on Sui yet (its signature), or null. */
export function pendingSolBurn(recipientSui: string, storage: KV | null = defaultStorage()): string | null {
  try { return storage?.getItem(burnKey(recipientSui)) ?? null; } catch { return null; }
}

type SolPrepare = { txBase64: string; usdcAmount?: string };
type SolSubmit = { signature: string };

/**
 * Move USDC from the user's Solana wallet to their own Sui address: Passki prepares the deposit_for_burn
 * (owner = fee payer = event rent payer, ~0.004 SOL), the Solana wallet signs, Passki checks and broadcasts it,
 * then the user's Sui wallet claims the attested USDC. Returns the Solana signature.
 * If an earlier burn to this address was never claimed, it claims that one instead of burning again.
 */
export async function bridgeSolanaUsdcToSui(opts: {
  recipientSui: string; amountMicro: bigint;
  mint: (message: string, attestation: string) => Promise<unknown>;
  signer?: SolanaSigner; fetch?: typeof fetch; signal?: AbortSignal; intervalMs?: number; onStatus?: (m: string) => void;
  /** Where the unclaimed burn's signature is kept (default localStorage), so a failed claim resumes instead of burning again. */
  storage?: KV | null;
}): Promise<string> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(opts.recipientSui)) throw new Error('recipientSui must be a full 0x + 64 hex Sui address');
  const f = opts.fetch ?? fetch;
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const claim = async (signature: string) => {
    await pollUsdcBridgeComplete('solana', signature, { fetch: f, signal: opts.signal, intervalMs: opts.intervalMs ?? 4_000, onStatus: opts.onStatus, mint: opts.mint });
    try { storage?.removeItem(burnKey(opts.recipientSui)); } catch { /* private mode */ }
    return signature;
  };
  const pending = pendingSolBurn(opts.recipientSui, storage);
  if (pending) { opts.onStatus?.('Claiming the USDC you already sent from Solana\u2026'); return claim(pending); }
  const { base64 } = await import('@scure/base');
  const post = async <T>(url: string, body: unknown) => {
    const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
    if (!j.ok) throw new Error(j.error || 'HTTP ' + res.status);
    return j;
  };
  opts.onStatus?.('Connecting your Solana wallet\u2026');
  const signer = opts.signer ?? await connectSolanaSigner();
  const prep = await post<SolPrepare>('/api/bridge/usdc/solana/prepare', { owner: signer.owner, amountMicro: opts.amountMicro.toString(), recipientSui: opts.recipientSui });
  opts.onStatus?.('Approve the burn in your Solana wallet (it pays ~0.004 SOL)\u2026');
  const signed = await signer.sign(base64.decode(prep.txBase64));
  opts.onStatus?.('Sending\u2026');
  const { signature } = await post<SolSubmit>('/api/bridge/usdc/solana/submit', { signedTxBase64: base64.encode(signed) });
  try { storage?.setItem(burnKey(opts.recipientSui), signature); } catch { /* private mode */ }
  return claim(signature);
}
