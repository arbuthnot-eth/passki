/**
 * Sweep to USDC, Phase 1 (ETH / Base): the user's IKA dWallet (secp256k1) signs three EVM transactions from its own
 * address — swap ETH→USDC on Uniswap (deadline + minimum out), approve, and Circle CCTP V2 depositForBurn to the
 * user's Sui address. Gas comes out of the ETH being swept; nothing else needs funding on the EVM side.
 *
 * Pure planning + signature assembly only. No keys: the message to sign goes to IKA, which returns r||s.
 */
import { encodeFunctionData, keccak256, recoverAddress, serializeTransaction, type Hex, type TransactionSerializableEIP1559 } from 'viem';
import { CCTP_V2, FALLBACK_FAST_FEE_BPS, FINALITY_FAST, buildEvmBurn } from './cctp-v2.js';

export type SweepEvmChain = 'base' | 'ethereum';

/** Uniswap SwapRouter02 + WETH + the WETH/USDC 0.05% pool fee tier, per chain. */
export const SWEEP_DEX: Record<SweepEvmChain, { router: Hex; weth: Hex; fee: number }> = {
  base: { router: '0x2626664c2603336E57B271c5C0b26F421741e481', weth: '0x4200000000000000000000000000000000000006', fee: 500 },
  ethereum: { router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', fee: 500 },
};

/** Gas limits per step. Unused gas is not charged, so these are reserves, not costs. */
export const SWEEP_GAS_LIMITS = { swap: 220_000n, approve: 70_000n, burn: 220_000n } as const;
export const MIN_SWEEP_USDC_MICRO = 1_000_000n;
export const MAX_SWEEP_SLIPPAGE_BPS = 500;

export const SWAP_ROUTER_ABI = [
  { type: 'function', name: 'multicall', stateMutability: 'payable', inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'data', type: 'bytes[]' }], outputs: [{ name: '', type: 'bytes[]' }] },
  { type: 'function', name: 'exactInputSingle', stateMutability: 'payable', inputs: [{ name: 'params', type: 'tuple', components: [
    { name: 'tokenIn', type: 'address' }, { name: 'tokenOut', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'recipient', type: 'address' },
    { name: 'amountIn', type: 'uint256' }, { name: 'amountOutMinimum', type: 'uint256' }, { name: 'sqrtPriceLimitX96', type: 'uint160' },
  ] }], outputs: [{ name: 'amountOut', type: 'uint256' }] },
] as const;

export interface SweepPlanInput {
  chain: SweepEvmChain;
  /** The dWallet's EVM address (sender of all three txs). */
  from: Hex | string;
  suiRecipient: string;
  nonce: number;
  balanceWei: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** OP-stack L1 data fee reserve for all three txs (0 on Ethereum). */
  l1FeeWei: bigint;
  /** USDC the pool quotes for swapping the sweepable ETH (from the on-chain quoter). */
  quotedUsdcMicro: bigint;
  /** USDC already on the dWallet (e.g. a sweep interrupted after its swap): burned too, so nothing is stranded. */
  usdcBalanceMicro?: bigint;
  slippageBps: number;
  /** Unix seconds after which the swap reverts. */
  deadline: bigint;
}

export interface SweepTx { kind: 'swap' | 'approve' | 'burn'; tx: TransactionSerializableEIP1559 & { chainId: number; nonce: number }; signMessage: Hex }
export type SweepPlan =
  | { ok: true; reserveWei: bigint; swapWei: bigint; minUsdcMicro: bigint; burnMicro: bigint; maxFeeMicro: bigint; txs: SweepTx[] }
  | { ok: false; error: string };

export function planEvmSweep(i: SweepPlanInput): SweepPlan {
  if (!Number.isInteger(i.slippageBps) || i.slippageBps < 1 || i.slippageBps > MAX_SWEEP_SLIPPAGE_BPS) return { ok: false, error: `Slippage must be 1–${MAX_SWEEP_SLIPPAGE_BPS} bps` };
  const c = CCTP_V2[i.chain];
  const dex = SWEEP_DEX[i.chain];
  const from = i.from as Hex;
  const held = i.usdcBalanceMicro ?? 0n;
  const reserveFull = (SWEEP_GAS_LIMITS.swap + SWEEP_GAS_LIMITS.approve + SWEEP_GAS_LIMITS.burn) * i.maxFeePerGas + i.l1FeeWei;
  const reserveNoSwap = (SWEEP_GAS_LIMITS.approve + SWEEP_GAS_LIMITS.burn) * i.maxFeePerGas + i.l1FeeWei;
  const minOut = i.balanceWei > reserveFull ? (i.quotedUsdcMicro * BigInt(10_000 - i.slippageBps)) / 10_000n : 0n;
  const withSwap = minOut >= MIN_SWEEP_USDC_MICRO;
  const reserveWei = withSwap ? reserveFull : reserveNoSwap;
  if (i.balanceWei <= reserveWei) return { ok: false, error: 'Balance does not cover the gas for the sweep' };
  const swapWei = withSwap ? i.balanceWei - reserveWei : 0n;
  const minUsdcMicro = withSwap ? minOut : 0n;
  // Burn what is guaranteed to be there: USDC already held plus the swap's minimum. Any surplus stays as USDC.
  const burnMicro = held + minUsdcMicro;
  if (burnMicro < MIN_SWEEP_USDC_MICRO) return { ok: false, error: 'Sweep must yield at least 1 USDC after gas and slippage' };

  const maxFeeMicro = (burnMicro * BigInt(FALLBACK_FAST_FEE_BPS) + 9_999n) / 10_000n;
  const burn = buildEvmBurn({ fromChain: i.chain, toChain: 'sui', amountMicro: burnMicro, recipient: i.suiRecipient, maxFeeMicro, minFinalityThreshold: FINALITY_FAST });
  const txs: SweepTx[] = [];
  const mk = (kind: SweepTx['kind'], to: string, data: Hex, value: bigint, gasLimit: bigint) => {
    const tx = { type: 'eip1559' as const, chainId: c.chainId, nonce: i.nonce + txs.length, to: to as Hex, data, value, gas: gasLimit, maxFeePerGas: i.maxFeePerGas, maxPriorityFeePerGas: i.maxPriorityFeePerGas };
    txs.push({ kind, tx, signMessage: serializeTransaction(tx) });
  };
  if (withSwap) {
    mk('swap', dex.router, encodeFunctionData({ abi: SWAP_ROUTER_ABI, functionName: 'multicall', args: [i.deadline, [
      encodeFunctionData({ abi: SWAP_ROUTER_ABI, functionName: 'exactInputSingle', args: [{
        tokenIn: dex.weth, tokenOut: c.usdc as Hex, fee: dex.fee, recipient: from, amountIn: swapWei, amountOutMinimum: minUsdcMicro, sqrtPriceLimitX96: 0n,
      }] }),
    ]] }), swapWei, SWEEP_GAS_LIMITS.swap);
  }
  mk('approve', burn.steps[0].to, burn.steps[0].data as Hex, 0n, SWEEP_GAS_LIMITS.approve);
  mk('burn', burn.steps[1].to, burn.steps[1].data as Hex, 0n, SWEEP_GAS_LIMITS.burn);
  return { ok: true, reserveWei, swapWei, minUsdcMicro, burnMicro, maxFeeMicro, txs };
}

/**
 * IKA returns a 64-byte r||s ECDSA signature over keccak256(signMessage). Find the recovery bit that yields the
 * dWallet's address and return the signed raw transaction. Throws if neither bit recovers it.
 */
export async function assembleEvmSignature(tx: SweepTx['tx'], rs: Hex, expectedFrom: string): Promise<Hex> {
  const hex = rs.replace(/^0x/, '');
  if (hex.length !== 128) throw new Error('Expected a 64-byte r||s signature');
  const r = ('0x' + hex.slice(0, 64)) as Hex;
  // Ethereum only accepts low-s (EIP-2); n - s is the same signature with the other recovery bit.
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  let sn = BigInt('0x' + hex.slice(64));
  if (sn > N / 2n) sn = N - sn;
  const s = ('0x' + sn.toString(16).padStart(64, '0')) as Hex;
  const hash = keccak256(serializeTransaction(tx));
  for (const yParity of [0, 1] as const) {
    const who = await recoverAddress({ hash, signature: { r, s, yParity } }).catch(() => null);
    if (who && who.toLowerCase() === expectedFrom.toLowerCase()) return serializeTransaction(tx, { r, s, yParity });
  }
  throw new Error('Signature does not recover to the dWallet address ' + expectedFrom);
}
