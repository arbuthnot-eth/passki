/**
 * Sweep to USDC (Phase 1): move all ETH on the user's dWallet EVM address into USDC on their Sui address.
 * The dWallet signs swap → approve → CCTP burn; gas comes out of the ETH; the user's Sui wallet claims on Sui.
 */
import { bytesToHex, hexToBytes, keccak256, type Hex } from 'viem';
import { assembleEvmSignature, planEvmSweep, type SweepEvmChain } from '../evm-sweep.js';
import { signMessagesWithDWallet, type DWalletSignBackend } from './dwallet-sign.js';

export interface EvmSweepReader {
  balance(addr: string): Promise<bigint>;
  /** USDC (micro) already on the address. */
  usdcBalance(addr: string): Promise<bigint>;
  nonce(addr: string): Promise<number>;
  fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  /** OP-stack L1 data fee for one signed tx of this unsigned serialization (0 on Ethereum). */
  l1Fee(unsignedTx: Hex): Promise<bigint>;
  /** USDC micro the pool returns for `amountInWei` ETH. */
  quote(amountInWei: bigint): Promise<bigint>;
  now(): Promise<bigint>;
  broadcast(rawTx: Hex): Promise<Hex>;
  receipt(hash: Hex): Promise<{ success: boolean }>;
}

export interface SweepResult { swapWei: bigint; burnMicro: bigint; txHashes: Hex[]; burnTxHash: Hex }

export async function sweepEthToUsdc(p: {
  chain: SweepEvmChain; ethAddress: string; suiAddress: string;
  reader: EvmSweepReader; backend: DWalletSignBackend;
  /** Finish on Sui: Circle attestation + the user's wallet claims (pollUsdcBridgeComplete with mint). */
  claim: (burnTxHash: Hex) => Promise<void>;
  slippageBps?: number; onStatus?: (m: string) => void;
  /** Shown before anything is signed: the ETH swapped, the gas kept back, and the USDC guaranteed. */
  confirm?: (q: { swapWei: bigint; reserveWei: bigint; minUsdcMicro: bigint; burnMicro: bigint }) => Promise<boolean> | boolean;
}): Promise<SweepResult> {
  const say = p.onStatus ?? (() => {});
  const r = p.reader;
  const [balanceWei, usdcBalanceMicro, nonce, fees, now] = await Promise.all([r.balance(p.ethAddress), r.usdcBalance(p.ethAddress), r.nonce(p.ethAddress), r.fees(), r.now()]);
  const base = { chain: p.chain, from: p.ethAddress, suiRecipient: p.suiAddress, nonce, balanceWei, usdcBalanceMicro, ...fees, slippageBps: p.slippageBps ?? 100, deadline: now + 1_200n };
  // First pass sizes the L1 data fee from the real transactions; the second uses the live quote for what's left.
  const draft = planEvmSweep({ ...base, l1FeeWei: 0n, quotedUsdcMicro: 10n ** 12n });
  if (!draft.ok) throw new Error(draft.error);
  const l1 = (await Promise.all(draft.txs.map((t) => r.l1Fee(t.signMessage)))).reduce((a, b) => a + b, 0n);
  const l1FeeWei = (l1 * 3n) / 2n; // L1 base fee can move between now and inclusion
  const sizing = planEvmSweep({ ...base, l1FeeWei, quotedUsdcMicro: 10n ** 12n });
  if (!sizing.ok) throw new Error(sizing.error);
  const plan = planEvmSweep({ ...base, l1FeeWei, quotedUsdcMicro: sizing.swapWei > 0n ? await r.quote(sizing.swapWei) : 0n });
  if (!plan.ok) throw new Error(plan.error);

  if (p.confirm && !(await p.confirm({ swapWei: plan.swapWei, reserveWei: plan.reserveWei, minUsdcMicro: plan.minUsdcMicro, burnMicro: plan.burnMicro }))) throw new Error('Sweep cancelled');
  say('Approve the IKA signing in your Sui wallet (2 approvals)\u2026');
  const sigs = await signMessagesWithDWallet(p.backend, plan.txs.map((t) => hexToBytes(t.signMessage)));
  const raws = await Promise.all(plan.txs.map((t, i) => assembleEvmSignature(t.tx, bytesToHex(sigs[i]), p.ethAddress)));

  const txHashes: Hex[] = [];
  for (let i = 0; i < raws.length; i++) {
    const kind = plan.txs[i].kind;
    say(kind === 'swap' ? 'Swapping ETH to USDC…' : kind === 'approve' ? 'Approving USDC for Circle…' : 'Sending USDC to Sui via Circle…');
    const swapped = plan.txs.slice(0, i).some((t) => t.kind === 'swap');
    const stop = (why: string) => new Error(`The ${kind} ${why}; nothing after it was sent.` + (swapped ? ' Your USDC is safe on your ETH address: run the sweep again to send it to Sui.' : ''));
    const h = await r.broadcast(raws[i]).catch((e) => { throw stop('was not accepted (' + (e instanceof Error ? e.message : String(e)) + ')'); });
    if (h.toLowerCase() !== keccak256(raws[i]).toLowerCase()) throw new Error('RPC returned an unexpected tx hash');
    txHashes.push(h);
    const ok = await r.receipt(h).then((x) => x.success, () => null);
    if (ok === null) throw new Error(`The ${kind} has not confirmed yet (${h}); nothing after it was sent. Once it confirms, run the sweep again to send the USDC to Sui.`);
    if (!ok) throw stop(`reverted (${h})`);
  }
  const burnTxHash = txHashes[txHashes.length - 1];
  say('Waiting for Circle, then claim the USDC on Sui…');
  await p.claim(burnTxHash);
  return { swapWei: plan.swapWei, burnMicro: plan.burnMicro, txHashes, burnTxHash };
}

export const SWEEP_RPC: Record<SweepEvmChain, string> = { base: 'https://mainnet.base.org', ethereum: 'https://ethereum-rpc.publicnode.com' };
const QUOTER_V2: Record<SweepEvmChain, Hex> = { base: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', ethereum: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e' };
const OP_GAS_ORACLE: Hex = '0x420000000000000000000000000000000000000F';
const QUOTER_ABI = [{ type: 'function', name: 'quoteExactInputSingle', stateMutability: 'nonpayable', inputs: [{ name: 'params', type: 'tuple', components: [{ name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'amountIn', type: 'uint256' }, { name: 'fee', type: 'uint24' }, { name: 'sqrtPriceLimitX96', type: 'uint160' }] }], outputs: [{ name: 'amountOut', type: 'uint256' }, { name: 'sqrtPriceX96After', type: 'uint160' }, { name: 'initializedTicksCrossed', type: 'uint32' }, { name: 'gasEstimate', type: 'uint256' }] }] as const;
const L1_FEE_ABI = [{ type: 'function', name: 'getL1Fee', stateMutability: 'view', inputs: [{ name: '_data', type: 'bytes' }], outputs: [{ name: '', type: 'uint256' }] }] as const;

/** Live reader over a public RPC. Fees get 2× headroom on the base fee; unused gas is never charged. */
export async function createViemSweepReader(chain: SweepEvmChain, rpcUrl = SWEEP_RPC[chain]): Promise<EvmSweepReader> {
  const [{ createPublicClient, http, concatHex }, chains, { SWEEP_DEX }, { CCTP_V2 }] = await Promise.all([import('viem'), import('viem/chains'), import('../evm-sweep.js'), import('../cctp-v2.js')]);
  const c = createPublicClient({ chain: chain === 'base' ? chains.base : chains.mainnet, transport: http(rpcUrl) });
  return {
    balance: (a) => c.getBalance({ address: a as Hex }),
    usdcBalance: (a) => c.readContract({ address: CCTP_V2[chain].usdc as Hex, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] }] as const, functionName: 'balanceOf', args: [a as Hex] }),
    nonce: (a) => c.getTransactionCount({ address: a as Hex, blockTag: 'pending' }),
    async fees() {
      const [block, tip] = await Promise.all([c.getBlock(), c.estimateMaxPriorityFeePerGas()]);
      return { maxFeePerGas: (block.baseFeePerGas ?? 0n) * 2n + tip, maxPriorityFeePerGas: tip };
    },
    async l1Fee(unsigned) {
      if (chain !== 'base') return 0n;
      // Pad by a signature's worth of bytes so the estimate covers the signed tx.
      return c.readContract({ address: OP_GAS_ORACLE, abi: L1_FEE_ABI, functionName: 'getL1Fee', args: [concatHex([unsigned, ('0x' + 'ff'.repeat(68)) as Hex])] });
    },
    async quote(amountIn) {
      const r = await c.simulateContract({ address: QUOTER_V2[chain], abi: QUOTER_ABI, functionName: 'quoteExactInputSingle', args: [{ tokenIn: SWEEP_DEX[chain].weth, tokenOut: CCTP_V2[chain].usdc as Hex, amountIn, fee: SWEEP_DEX[chain].fee, sqrtPriceLimitX96: 0n }] });
      return r.result[0];
    },
    async now() { return (await c.getBlock()).timestamp; },
    broadcast: (raw) => c.sendRawTransaction({ serializedTransaction: raw }),
    async receipt(hash) { return { success: (await c.waitForTransactionReceipt({ hash, timeout: 180_000 })).status === 'success' }; },
  };
}
