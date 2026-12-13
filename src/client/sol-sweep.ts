/**
 * Sweep to USDC, Phase 2 (Solana): move all USDC on the user's ed25519 dWallet Solana address to USDC on their Sui
 * address over Circle CCTP V2. The dWallet signs the burn (and pays the Solana fee from its own SOL); a one-time
 * event-account key, generated here and discarded, signs only to create Circle's message account (holds no funds).
 * The user's Sui wallet claims on Sui (Phase 0).
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { buildSolanaBurnMessage } from '../sol-cctp-burn.js';
import { b58decode, b58encode } from '../server/solana-spl.js';
import type { DWalletSignBackend } from './dwallet-sign.js';
import { MIN_SWEEP_USDC_MICRO } from '../evm-sweep.js';

export interface SolSweepReader {
  lamports(addr: string): Promise<bigint>;
  /** USDC (micro) in the address's USDC token account. */
  usdcBalance(addr: string): Promise<bigint>;
  /** Rent for Circle's message_sent_event_data account (reclaimable later). */
  eventRentLamports(): Promise<bigint>;
  blockhash(): Promise<string>;
  send(rawTx: Uint8Array): Promise<string>;
  confirmed(signature: string): Promise<boolean>;
}

const TX_FEE_LAMPORTS = 10_000n; // 2 signatures × 5,000

export async function sweepSolUsdcToSui(p: {
  solAddress: string; suiAddress: string; reader: SolSweepReader; backend: DWalletSignBackend;
  claim: (burnSignature: string) => Promise<void>;
  confirm?: (q: { burnMicro: bigint }) => Promise<boolean> | boolean;
  onStatus?: (m: string) => void;
}): Promise<{ burnMicro: bigint; signature: string }> {
  const say = p.onStatus ?? (() => {});
  const r = p.reader;
  const [lamports, usdc, rent] = await Promise.all([r.lamports(p.solAddress), r.usdcBalance(p.solAddress), r.eventRentLamports()]);
  if (usdc < MIN_SWEEP_USDC_MICRO) throw new Error('Sweep needs at least 1 USDC on the Solana address');
  const need = TX_FEE_LAMPORTS + rent;
  if (lamports < need) throw new Error(`The Solana address needs ${(Number(need) / 1e9).toFixed(4)} SOL for the fee and Circle's message account; it has ${(Number(lamports) / 1e9).toFixed(4)} SOL`);
  if (p.confirm && !(await p.confirm({ burnMicro: usdc }))) throw new Error('Sweep cancelled');

  const eventSecret = ed25519.utils.randomSecretKey();
  const eventAccount = b58encode(ed25519.getPublicKey(eventSecret));
  const ownerPub = b58decode(p.solAddress);

  // Presign first, then build with a fresh blockhash: Solana blockhashes expire in about a minute.
  say('Approve the IKA presign in your Sui wallet…');
  const refs = await p.backend.requestPresigns(1);
  if (refs.length !== 1) throw new Error('Expected 1 presign, got ' + refs.length);
  const [ready] = await p.backend.waitPresigns(refs);
  const { message, signers } = await buildSolanaBurnMessage({ owner: p.solAddress, eventAccount, amountMicro: usdc, suiRecipient: p.suiAddress, recentBlockhash: await r.blockhash() });
  if (signers[0] !== p.solAddress || signers[1] !== eventAccount || signers.length !== 2) throw new Error('Unexpected signer layout');
  say('Approve the IKA signature in your Sui wallet…');
  const [sid] = await p.backend.requestSigns([{ message, presign: ready }]);
  const [ownerSig] = await p.backend.waitSignatures([sid]);
  if (ownerSig.length !== 64 || !ed25519.verify(ownerSig, message, ownerPub)) throw new Error('The dWallet signature does not verify for ' + p.solAddress);
  const eventSig = ed25519.sign(message, eventSecret);
  eventSecret.fill(0);

  const raw = new Uint8Array(1 + 128 + message.length);
  raw[0] = 2; raw.set(ownerSig, 1); raw.set(eventSig, 65); raw.set(message, 129);
  say('Sending USDC to Sui via Circle…');
  const signature = await r.send(raw);
  if (!(await r.confirmed(signature))) throw new Error(`The Solana burn did not confirm (${signature}). Your USDC is still on Solana if it failed: run the sweep again.`);
  say('Waiting for Circle, then claim the USDC on Sui…');
  await p.claim(signature);
  return { burnMicro: usdc, signature };
}

export const SOL_RPC = 'https://api.mainnet-beta.solana.com';

/** Live reader over a public Solana RPC. */
export function createSolSweepReader(rpcUrl = SOL_RPC): SolSweepReader {
  const rpc = async (method: string, params: unknown[]) => {
    const j = (await (await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: any; error?: { message?: string } };
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  };
  return {
    async lamports(a) { return BigInt((await rpc('getBalance', [a, { commitment: 'confirmed' }])).value); },
    async usdcBalance(a) {
      const res = await rpc('getTokenAccountsByOwner', [a, { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      const ata = await (await import('../server/solana-spl.js')).deriveATA(b58decode(a), b58decode('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'));
      const mine = (res.value as any[]).find((v) => v.pubkey === b58encode(ata));
      return BigInt(mine?.account.data.parsed.info.tokenAmount.amount ?? 0);
    },
    async eventRentLamports() { return BigInt(await rpc('getMinimumBalanceForRentExemption', [428])); },
    async blockhash() { return (await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])).value.blockhash; },
    async send(raw) { return rpc('sendTransaction', [btoa(String.fromCharCode(...raw)), { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 5 }]); },
    async confirmed(sig) {
      for (let i = 0; i < 40; i++) {
        const st = (await rpc('getSignatureStatuses', [[sig]])).value[0];
        if (st?.err) return false;
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return true;
        await new Promise((res) => setTimeout(res, 1_500));
      }
      return false;
    },
  };
}
