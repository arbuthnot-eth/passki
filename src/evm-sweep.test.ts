import { describe, expect, test } from 'bun:test';
import { decodeFunctionData, keccak256, parseTransaction, recoverAddress, serializeTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SWEEP_DEX, SWEEP_GAS_LIMITS, assembleEvmSignature, planEvmSweep, SWAP_ROUTER_ABI } from './evm-sweep.js';
import { CCTP_V2, decodeCctpMessage } from './cctp-v2.js';

const FROM = '0xc78c5F862c96da46077B2AF3B810640067aDc327';
const SUI = '0x' + '2b'.repeat(32);
const base = {
  chain: 'base' as const, from: FROM, suiRecipient: SUI, nonce: 0,
  balanceWei: 10_000_000_000_000_000n, // 0.01 ETH
  maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n, l1FeeWei: 50_000_000_000n,
  quotedUsdcMicro: 30_000_000n, slippageBps: 100, deadline: 1_800_000_000n,
};

describe('planEvmSweep (Base: ETH → USDC → CCTP to Sui, one dWallet signs all three)', () => {
  test('keeps exactly the gas reserve, swaps the rest with a minimum out, burns that minimum to the Sui address', () => {
    const p = planEvmSweep(base);
    if (!p.ok) throw new Error(p.error);
    const gas = SWEEP_GAS_LIMITS.swap + SWEEP_GAS_LIMITS.approve + SWEEP_GAS_LIMITS.burn;
    expect(p.reserveWei).toBe(gas * base.maxFeePerGas + base.l1FeeWei);
    expect(p.swapWei).toBe(base.balanceWei - p.reserveWei);
    expect(p.minUsdcMicro).toBe(29_700_000n); // 1% slippage
    expect(p.txs.map((t) => t.kind)).toEqual(['swap', 'approve', 'burn']);
    expect(p.txs.map((t) => t.tx.nonce)).toEqual([0, 1, 2]);
    for (const t of p.txs) { expect(t.tx.chainId).toBe(8453); expect(t.tx.type).toBe('eip1559'); }

    const swap = p.txs[0].tx;
    expect(swap.to).toBe(SWEEP_DEX.base.router);
    expect(swap.value).toBe(p.swapWei);
    const mc = decodeFunctionData({ abi: SWAP_ROUTER_ABI, data: swap.data! });
    expect(mc.functionName).toBe('multicall');
    expect(mc.args[0]).toBe(base.deadline);
    const inner = decodeFunctionData({ abi: SWAP_ROUTER_ABI, data: (mc.args[1] as `0x${string}`[])[0] });
    expect(inner.functionName).toBe('exactInputSingle');
    expect(inner.args[0]).toMatchObject({ tokenIn: SWEEP_DEX.base.weth, tokenOut: CCTP_V2.base.usdc, fee: 500, recipient: FROM, amountIn: p.swapWei, amountOutMinimum: 29_700_000n });

    expect(p.txs[1].tx.to).toBe(CCTP_V2.base.usdc);
    expect(p.txs[2].tx.to).toBe(CCTP_V2.base.tokenMessenger);
    expect(p.burnMicro).toBe(29_700_000n);
    expect(p.txs[2].tx.data!.toLowerCase()).toContain(SUI.slice(2)); // mintRecipient = the Sui address
  });

  test('refuses when the balance cannot cover gas, or the swap would be dust', () => {
    expect(planEvmSweep({ ...base, balanceWei: 1_000n })).toMatchObject({ ok: false, error: expect.stringMatching(/gas/) });
    expect(planEvmSweep({ ...base, quotedUsdcMicro: 400_000n })).toMatchObject({ ok: false, error: expect.stringMatching(/at least/) });
    expect(planEvmSweep({ ...base, slippageBps: 0 })).toMatchObject({ ok: false });
    expect(planEvmSweep({ ...base, slippageBps: 600 })).toMatchObject({ ok: false });
  });

  test('message to sign is the unsigned serialized tx; r||s from IKA becomes a valid signed tx from the dWallet address', async () => {
    const acct = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`); // stands in for the dWallet in the test only
    const p = planEvmSweep({ ...base, from: acct.address });
    if (!p.ok) throw new Error(p.error);
    const t = p.txs[0];
    expect(t.signMessage).toBe(serializeTransaction(t.tx));
    const sig = await acct.sign({ hash: keccak256(t.signMessage) });
    const rs = sig.slice(0, 130) as `0x${string}`; // IKA returns r||s, no recovery id
    const raw = await assembleEvmSignature(t.tx, rs, acct.address);
    const parsed = parseTransaction(raw);
    expect(parsed.value).toBe(p.swapWei);
    expect(await recoverAddress({ hash: keccak256(t.signMessage), signature: { r: parsed.r!, s: parsed.s!, yParity: parsed.yParity! } })).toBe(acct.address);
    await expect(assembleEvmSignature(t.tx, rs, FROM)).rejects.toThrow(/does not recover/);
    // A high-s form of the same signature (valid ECDSA, rejected by Ethereum) is normalised to low-s.
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const hiS = rs.slice(0, 66) + (N - BigInt('0x' + rs.slice(66))).toString(16).padStart(64, '0');
    const raw2 = parseTransaction(await assembleEvmSignature(t.tx, hiS as `0x${string}`, acct.address));
    expect(BigInt(raw2.s!)).toBeLessThanOrEqual(N / 2n);
  });
});

describe('USDC already on the dWallet (a sweep interrupted after the swap) is recovered, not stranded', () => {
  test('little ETH left + USDC present → approve + burn of the whole USDC balance, no swap', () => {
    const gas2 = (SWEEP_GAS_LIMITS.approve + SWEEP_GAS_LIMITS.burn) * base.maxFeePerGas + base.l1FeeWei;
    const p = planEvmSweep({ ...base, balanceWei: gas2 + 1_000n, quotedUsdcMicro: 0n, usdcBalanceMicro: 29_800_000n });
    if (!p.ok) throw new Error(p.error);
    expect(p.txs.map((t) => t.kind)).toEqual(['approve', 'burn']);
    expect(p.txs.map((t) => t.tx.nonce)).toEqual([0, 1]);
    expect(p.burnMicro).toBe(29_800_000n);
    expect(p.swapWei).toBe(0n);
  });
  test('ETH to sweep + USDC present → swap, then burn the USDC plus the swap minimum', () => {
    const p = planEvmSweep({ ...base, usdcBalanceMicro: 5_000_000n });
    if (!p.ok) throw new Error(p.error);
    expect(p.txs.map((t) => t.kind)).toEqual(['swap', 'approve', 'burn']);
    expect(p.burnMicro).toBe(5_000_000n + 29_700_000n);
  });
  test('no ETH for gas → refused even with USDC', () => {
    expect(planEvmSweep({ ...base, balanceWei: 1_000n, usdcBalanceMicro: 29_800_000n })).toMatchObject({ ok: false, error: expect.stringMatching(/gas/) });
  });
});

// keep import used
void decodeCctpMessage;
