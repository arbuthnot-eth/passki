/**
 * Browser client for USDC-paid sponsored dWallets (no IKA SDK import — cheap to load).
 *
 *   createIkaVoucher   → payment intent (exact USDC amount, pay URL for the QR)
 *   pollIkaVoucher     → resolves once the USDC lands (pending → funded)
 *   payIkaVoucherFromWallet → 1-tap fee-free USDC send from the connected wallet
 *   payIkaVoucherWithEvm    → Base / Ethereum USDC via Circle CCTP V2 (approve + depositForBurn in
 *                             Brave Wallet or any injected EVM wallet), then auto-complete the Sui mint
 */

export type IkaPayChain = 'sui' | 'base' | 'ethereum' | 'solana';
export const IKA_PAY_CHAINS: IkaPayChain[] = ['sui', 'base', 'solana', 'ethereum'];

export interface EvmStep { chainId: number; to: string; data: string; value: string; description: string }
export interface IkaPayInstructions {
  chain: IkaPayChain;
  method: string;
  qrPayload: string;
  payUrl?: string;
  amountMicro?: string;
  payTo?: string;
  solanaPayUri?: string;
  reference?: string;
  cctp?: { amountMicro: string; usdcAmount?: string; maxFeeMicro: string; burn: { kind: string; steps?: EvmStep[]; chainId?: number } };
}

export type IkaVoucherCurve = 'secp256k1' | 'ed25519';

export interface IkaVoucherView {
  voucherId: string;
  status: 'pending' | 'funded' | 'redeeming' | 'redeemed' | 'expired';
  recipient: string;
  curve: IkaVoucherCurve;
  usdcAmountMicro: number;
  usdcAmount: string;
  payTo: string;
  coinType: string;
  payUrl: string;
  qrPayload: string;
  statusUrl: string;
  payBy: number;
  expiresAt: number;
  redeemDigest: string | null;
  sourceChain?: IkaPayChain;
  pay?: IkaPayInstructions;
}

async function json<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
  // 402 is the normal "here is what to pay" answer for a new intent.
  if (!data.ok && res.status !== 402) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
  return data;
}

export async function createIkaVoucher(recipient: string, curve: IkaVoucherCurve, f: typeof fetch = fetch, sourceChain: IkaPayChain = 'sui'): Promise<IkaVoucherView> {
  const res = await f('/api/ika/voucher', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ recipient, curve, sourceChain }) });
  return json<IkaVoucherView>(res);
}

export async function getIkaVoucher(id: string, f: typeof fetch = fetch, chain?: IkaPayChain): Promise<IkaVoucherView> {
  const q = chain && chain !== 'sui' ? `?chain=${chain}` : '';
  return json<IkaVoucherView>(await f(`/api/ika/voucher/${encodeURIComponent(id)}${q}`));
}

type BridgeComplete = { ok: boolean; status: string; voucher?: IkaVoucherView; message?: string; attestation?: string; error?: string };

/**
 * Ask Passki about a CCTP burn. Passki verifies Circle's attestation and never signs: while Sui has not received
 * the message it answers `ready_to_mint` with the message + attestation for the caller's own wallet to mint; once
 * Sui has it, `minted` (and the voucher is funded when the burn paid it).
 */
export async function completeUsdcBridge(sourceChain: IkaPayChain, txHash: string, voucherId?: string, f: typeof fetch = fetch): Promise<BridgeComplete> {
  const res = await f('/api/bridge/usdc/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceChain, txHash, voucherId }) });
  const data = (await res.json().catch(() => ({}))) as Partial<BridgeComplete>;
  if (!data.ok) throw new Error(data.error || `Bridge completion failed (HTTP ${res.status})`);
  return { ok: true, status: data.status ?? 'unknown', voucher: data.voucher, message: data.message, attestation: data.attestation };
}

/** The connected Sui wallet mints the attested USDC itself (≈0.005 SUI gas); the USDC goes to the burn's recipient. */
export async function mintUsdcOnSuiFromWallet(
  message: string, attestation: string, sender: string,
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>,
): Promise<string> {
  const [{ buildSuiMintTransaction }, { grpcClient }] = await Promise.all([import('../cctp-v2.js'), import('../rpc.js')]);
  const tx = await buildSuiMintTransaction({ message, attestation, sender });
  const bytes = Object.assign(await tx.build({ client: grpcClient as never }), { tx });
  const { digest } = await signAndExecute(bytes);
  return digest; // WaaP can return '' on success; polling confirms on chain either way
}

/**
 * Keep calling /complete until Sui has received the message (and the voucher is funded). When it is ready to mint,
 * `mint` (the user's own Sui wallet) signs the claim once; without one, this stops with a clear error.
 */
export async function pollUsdcBridgeComplete(
  sourceChain: IkaPayChain, txHash: string, voucherId: string | undefined,
  opts: { intervalMs?: number; signal?: AbortSignal; fetch?: typeof fetch; mint?: (message: string, attestation: string) => Promise<unknown> } = {},
): Promise<void> {
  let minted = false;
  let unseen = 0; // ready_to_mint answers after our claim: Sui never received it (the wallet's tx failed or was dropped)
  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const r = await completeUsdcBridge(sourceChain, txHash, voucherId, opts.fetch).catch((e) => { if (/not cover|expired|not found|does not|not made for|destination caller/i.test(String(e))) throw e; return null; });
    if (r?.status === 'minted') return;
    if (r?.status === 'ready_to_mint' && minted && ++unseen >= 12) {
      throw new Error('Your claim was not seen on Sui. Check the transaction in your wallet, then try again: the USDC is still waiting for you.');
    }
    if (r?.status === 'ready_to_mint' && !minted) {
      if (!opts.mint) throw new Error('Circle has attested the USDC. Connect a Sui wallet to claim it on Sui (≈0.005 SUI gas).');
      if (!r.message || !r.attestation) throw new Error('Bridge returned no attestation to claim');
      await opts.mint(r.message, r.attestation);
      minted = true;
    }
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 5_000));
  }
}

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };

/**
 * Pay a voucher with Base / Ethereum USDC through Circle CCTP V2: the injected
 * wallet (Brave Wallet, MetaMask, ...) signs approve + depositForBurn, the USDC
 * is minted natively on Sui to the treasury, and the voucher funds itself.
 */
export async function payIkaVoucherWithEvm(v: IkaVoucherView, opts: { ethereum?: Eip1193; signal?: AbortSignal; onStatus?: (m: string) => void; mint?: (message: string, attestation: string) => Promise<unknown> } = {}): Promise<string> {
  const eth = opts.ethereum ?? (globalThis as { ethereum?: Eip1193 }).ethereum;
  if (!eth) throw new Error('No EVM wallet found — open this in Brave or install an EVM wallet');
  const steps = v.pay?.cctp?.burn.steps;
  const chain = v.pay?.chain;
  if (!steps || steps.length !== 2 || (chain !== 'base' && chain !== 'ethereum')) throw new Error('No CCTP burn payload for this voucher');
  const [from] = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
  if (!from) throw new Error('Wallet returned no account');
  const chainHex = '0x' + steps[0].chainId.toString(16);
  await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chainHex }] });
  const send = (s: EvmStep) => eth.request({ method: 'eth_sendTransaction', params: [{ from, to: s.to, data: s.data, value: '0x0' }] }) as Promise<string>;
  const mined = async (hash: string) => {
    for (let i = 0; i < 120; i++) {
      if (opts.signal?.aborted) throw new Error('cancelled');
      const r = (await eth.request({ method: 'eth_getTransactionReceipt', params: [hash] }).catch(() => null)) as { status?: string } | null;
      if (r?.status) { if (r.status !== '0x1') throw new Error('Transaction reverted'); return; }
      await new Promise((res) => setTimeout(res, 2_000));
    }
    throw new Error('Timed out waiting for the transaction');
  };
  opts.onStatus?.('Approve USDC in your wallet\u2026');
  await mined(await send(steps[0]));
  opts.onStatus?.('Confirm the CCTP burn\u2026');
  const burnHash = await send(steps[1]);
  await mined(burnHash);
  opts.onStatus?.('Burned \u2014 waiting for Circle to attest, then you claim it on Sui\u2026');
  await pollUsdcBridgeComplete(chain, burnHash, v.voucherId, { signal: opts.signal, mint: opts.mint && (async (m, a) => { opts.onStatus?.('Claim the USDC on Sui in your wallet\u2026'); await opts.mint!(m, a); opts.onStatus?.('Claimed \u2014 confirming\u2026'); }) });
  return burnHash;
}

export async function reportIkaVoucherPayment(id: string, digest: string, f: typeof fetch = fetch): Promise<IkaVoucherView> {
  const res = await f(`/api/ika/voucher/${encodeURIComponent(id)}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ digest }) });
  return json<IkaVoucherView>(res);
}

/** Poll until funded (or a terminal state). `signal` cancels; `onTick` sees every status. */
export async function pollIkaVoucher(
  id: string,
  opts: { intervalMs?: number; signal?: AbortSignal; onTick?: (v: IkaVoucherView) => void; fetch?: typeof fetch; chain?: () => IkaPayChain } = {},
): Promise<IkaVoucherView> {
  const interval = opts.intervalMs ?? 4_000;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const v = await getIkaVoucher(id, opts.fetch, opts.chain?.()).catch(() => null);
    if (v) {
      opts.onTick?.(v);
      if (v.status !== 'pending') return v;
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** USDC (micro) the address holds on Sui (coins + address balance). */
export async function usdcBalanceMicro(address: string, coinType: string, f: typeof fetch = fetch): Promise<bigint> {
  const res = await f('/api/sui-rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'suix_getBalance', params: [address, coinType] }),
  });
  const j = (await res.json().catch(() => ({}))) as { result?: { totalBalance?: string } };
  try { return BigInt(j.result?.totalBalance ?? '0'); } catch { return 0n; }
}

/**
 * 1-tap pay: fee-free (gasless) USDC send of the voucher's exact amount from
 * the connected wallet, then report the digest so the voucher funds instantly.
 */
export async function payIkaVoucherFromWallet(
  v: IkaVoucherView,
  payer: string,
  signAndExecute: (txBytes: Uint8Array & { tx?: unknown }) => Promise<{ digest: string }>,
): Promise<IkaVoucherView> {
  const [{ buildGaslessStableSendTx }, { grpcClient }] = await Promise.all([import('../gasless-send.js'), import('../rpc.js')]);
  const bytes = await buildGaslessStableSendTx(payer, v.payTo, v.coinType, BigInt(v.usdcAmountMicro), grpcClient);
  const { digest } = await signAndExecute(bytes);
  if (!digest) throw new Error('Payment returned no digest');
  return reportIkaVoucherPayment(v.voucherId, digest).catch(() => getIkaVoucher(v.voucherId));
}

// ── Solana USDC -> Sui via Circle CCTP V2 (1 tap) ─────────────────────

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

type SolPrepare = { ok: boolean; error?: string; gasless?: boolean; txBase64?: string; usdcAmount?: string };
type SolSubmit = { ok: boolean; error?: string; signature?: string; gasless?: boolean };

/** Is Passki sponsoring Solana fees + rent right now (GET /api/bridge/usdc/chains -> solanaGasless)? */
export async function solanaGaslessActive(f: typeof fetch = fetch): Promise<boolean> {
  try { const j = (await (await f('/api/bridge/usdc/chains')).json()) as { solanaGasless?: boolean }; return !!j.solanaGasless; } catch { return false; }
}

/**
 * Pay a voucher with USDC on Solana through Circle CCTP V2 in one tap: Passki prepares the deposit_for_burn
 * (minting natively to the Sui treasury), the Solana wallet signs it, Passki co-signs as fee payer when gasless
 * and broadcasts it, then /complete is polled until Sui has the USDC and the voucher is funded. Returns the
 * Solana signature.
 */
export async function payIkaVoucherWithSolana(v: IkaVoucherView, opts: { signal?: AbortSignal; onStatus?: (m: string) => void; mint?: (message: string, attestation: string) => Promise<unknown>; signer?: SolanaSigner; fetch?: typeof fetch; intervalMs?: number } = {}): Promise<string> {
  const f = opts.fetch ?? fetch;
  const { base64 } = await import('@scure/base');
  opts.onStatus?.('Connecting your Solana wallet\u2026');
  const signer = opts.signer ?? await connectSolanaSigner();
  const post = async <T>(url: string, body: unknown) => {
    const res = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
    if (!j.ok) throw new Error(j.error || 'HTTP ' + res.status);
    return j;
  };
  const prep = await post<SolPrepare>('/api/bridge/usdc/solana/prepare', { owner: signer.owner, voucherId: v.voucherId });
  opts.onStatus?.(prep.gasless ? 'Approve the burn in your wallet (Passki pays the SOL)\u2026' : 'Approve the burn in your wallet\u2026');
  const signed = await signer.sign(base64.decode(prep.txBase64!));
  opts.onStatus?.('Sending\u2026');
  const sub = await post<SolSubmit>('/api/bridge/usdc/solana/submit', { signedTxBase64: base64.encode(signed), voucherId: v.voucherId });
  const sig = sub.signature!;
  opts.onStatus?.('Bridging USDC via Circle CCTP\u2026');
  let claimed = false;
  let unseen = 0;
  for (;;) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const r = await completeUsdcBridge('solana', sig, v.voucherId, f).catch((e) => { if (/not cover|expired|not made for|destination caller|does not/i.test(String(e))) throw e; return null; });
    if (r?.status === 'minted') { opts.onStatus?.('Bridged \u2014 confirming\u2026'); return sig; }
    if (r?.status === 'ready_to_mint') {
      if (!opts.mint) opts.onStatus?.('Circle attested your USDC \u2014 waiting for it to be claimed on Sui (connect a Sui wallet to claim it now)\u2026');
      else if (!claimed) {
        if (!r.message || !r.attestation) throw new Error('Bridge returned no attestation to claim');
        opts.onStatus?.('Claim the USDC on Sui in your wallet\u2026');
        await opts.mint(r.message, r.attestation);
        claimed = true;
        opts.onStatus?.('Claimed \u2014 confirming\u2026');
      } else if (++unseen >= 12) throw new Error('Your claim was not seen on Sui. Check your Sui wallet, then try again: the USDC is still waiting.');
    } else if (r?.status === 'pending' || r?.status === 'not_found') opts.onStatus?.('Bridging USDC via Circle CCTP\u2026');
    await new Promise((res) => setTimeout(res, opts.intervalMs ?? 4_000));
  }
}
