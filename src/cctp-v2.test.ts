import { describe, expect, test } from 'bun:test';
import { decodeFunctionData } from 'viem';
import { base58 } from '@scure/base';
import {
  CCTP_DOMAIN,
  CCTP_V2,
  DEPOSIT_FOR_BURN_ABI,
  FINALITY_FAST,
  FINALITY_STANDARD,
  MAX_FAST_FEE_BPS,
  addressToBytes32,
  buildBurnPayload,
  buildEvmBurn,
  buildQuote,
  buildSolanaBurn,
  buildSuiBurnPlan,
  bytes32ToAddress,
  chainForDomain,
  decodeCctpMessage,
  encodeCctpMessage,
  feeForBps,
  grossUpForFee,
  isValidRecipient,
  maxFeeFor,
  solanaPayUri,
  usdcBytes32,
} from './cctp-v2.js';

const SUI_ADDR = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
const EVM_ADDR = '0x1111111111111111111111111111111111111111';
const SOL_ADDR = 'GfVzGHiSPyTnX6bawnahJnUPXeASF6qKPd224VQws1DW';
// A real mainnet wallet and the USDC token account it owns on chain.
const SOL_WALLET = 'GcSoPa7phzocVtZYy7NrWJVxnnbo6p8KTrztghKusNQr';
const SOL_WALLET_USDC = '374mT5sDkF53j3uhxhAFWi14RJzfLkUE9FKSMUmyGNZA';

describe('CCTP V2 registry (verified against developers.circle.com + Sui mainnet)', () => {
  test('domains: Ethereum 0, Solana 5, Base 6, Sui 8', () => {
    expect(CCTP_DOMAIN).toEqual({ ethereum: 0, solana: 5, base: 6, sui: 8 });
    expect(chainForDomain(8)).toBe('sui');
    expect(chainForDomain(4)).toBeNull(); // Noble is V1-only
  });
  test('EVM V2 contracts + native USDC', () => {
    for (const c of [CCTP_V2.ethereum, CCTP_V2.base]) {
      expect(c.tokenMessenger).toBe('0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d');
      expect(c.messageTransmitter).toBe('0x81D40F21F12A8F0E3252Bccb954D722d4c464B64');
    }
    expect(CCTP_V2.ethereum.usdc).toBe('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
    expect(CCTP_V2.base.usdc).toBe('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
  });
  test('Solana V2 programs + USDC mint', () => {
    expect(CCTP_V2.solana.tokenMessengerMinter).toBe('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe');
    expect(CCTP_V2.solana.messageTransmitter).toBe('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC');
    expect(CCTP_V2.solana.usdc).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  });
  test('Sui: Standard-only source, no Forwarding Service, verified packages', () => {
    expect(CCTP_V2.sui.fastTransfer).toBe(false);
    expect(CCTP_V2.sui.forwardingService).toBe(false);
    expect(CCTP_V2.sui.packages.messageTransmitter).toBe('0x16bcfcfc465f96281663a344641c017de84529370e11aa3879d0dce43ad6db87');
    expect(CCTP_V2.sui.packages.tokenMessengerMinter).toBe('0xeb14978abfe93a37c5d5bf86a0623b923553a5f0e794daac7724f1e2fdbfb830');
    expect(CCTP_V2.sui.usdc.startsWith(CCTP_V2.sui.usdcPackage + '::usdc::USDC')).toBe(true);
  });
});

describe('32-byte address encoding', () => {
  test('EVM: 20 bytes left-padded, round-trips', () => {
    const b = addressToBytes32('base', EVM_ADDR);
    expect(b).toBe('0x000000000000000000000000' + '11'.repeat(20));
    expect(bytes32ToAddress('ethereum', b)).toBe(EVM_ADDR);
    expect(() => bytes32ToAddress('base', '0x' + 'ff'.repeat(32))).toThrow();
    expect(() => addressToBytes32('base', '0x1234')).toThrow();
  });
  test('Solana: base58 32-byte pubkey, round-trips', () => {
    const b = addressToBytes32('solana', SOL_ADDR);
    expect(b).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bytes32ToAddress('solana', b)).toBe(SOL_ADDR);
    expect(addressToBytes32('solana', '11111111111111111111111111111111')).toBe('0x' + '0'.repeat(64));
    expect(() => addressToBytes32('solana', 'not-base58!')).toThrow();
    expect(() => addressToBytes32('solana', base58.encode(new Uint8Array(31).fill(1)))).toThrow();
  });
  test('Sui: hex left-padded to 32 bytes', () => {
    expect(addressToBytes32('sui', '0x6')).toBe('0x' + '0'.repeat(63) + '6');
    expect(addressToBytes32('sui', SUI_ADDR)).toBe(SUI_ADDR);
    expect(bytes32ToAddress('sui', SUI_ADDR)).toBe(SUI_ADDR);
    expect(isValidRecipient('sui', '0x6')).toBe(false); // recipients must be full addresses
    expect(isValidRecipient('sui', SUI_ADDR)).toBe(true);
    expect(isValidRecipient('solana', SOL_ADDR)).toBe(true);
    expect(isValidRecipient('base', SUI_ADDR)).toBe(false);
  });
  test('usdcBytes32 per chain', () => {
    expect(usdcBytes32('base')).toBe(addressToBytes32('base', CCTP_V2.base.usdc));
    expect(usdcBytes32('sui')).toBe('0x3f2e28d163e25042ac7c9543c15675af5aa5d3c27dbc656a67f37f4293a3fdef'); // burnToken on real Sui burns
    expect(bytes32ToAddress('solana', usdcBytes32('solana'))).toBe(CCTP_V2.solana.usdc);
  });
});

describe('fees + quotes', () => {
  test('fee math rounds up; maxFee carries a 20% buffer', () => {
    expect(feeForBps(1_000_000n, 1)).toBe(100n);
    expect(feeForBps(1_000_000n, 1.3)).toBe(130n);
    expect(feeForBps(1n, 1)).toBe(1n);
    expect(feeForBps(5_000_000n, 0)).toBe(0n);
    expect(maxFeeFor(1_000_000n, 1.3)).toBe(156n);
  });
  test('grossUpForFee: worst case output still covers the target', () => {
    for (const t of [1n, 1_594_385n, 250_000_000n]) {
      const a = grossUpForFee(t, 2);
      expect(a - maxFeeFor(a, 2)).toBeGreaterThanOrEqual(t);
      expect(a - 1n - maxFeeFor(a - 1n, 2)).toBeLessThan(t);
    }
  });
  test('Base -> Sui fast quote uses Circle fees', () => {
    const q = buildQuote({ fromChain: 'base', toChain: 'sui', amountMicro: 10_000_000n, fees: [{ finalityThreshold: 1000, minimumFee: 1.3 }, { finalityThreshold: 2000, minimumFee: 0 }] });
    expect(q).toMatchObject({ mode: 'fast', minFinalityThreshold: FINALITY_FAST, sourceDomain: 6, destinationDomain: 8, feeBps: 1.3, estFeeMicro: '1300', maxFeeMicro: '1560', minReceivedMicro: '9998440', feeSource: 'circle' });
  });
  test('falls back when Circle is unreachable, caps abusive fees, Standard is free', () => {
    const fb = buildQuote({ fromChain: 'ethereum', toChain: 'sui', amountMicro: 1_000_000n, fees: null });
    expect(fb).toMatchObject({ mode: 'fast', feeSource: 'fallback', feeBps: 2 });
    const capped = buildQuote({ fromChain: 'base', toChain: 'sui', amountMicro: 1_000_000n, fees: [{ finalityThreshold: 1000, minimumFee: MAX_FAST_FEE_BPS + 1 }] });
    expect(capped.mode).toBe('standard');
    expect(capped.maxFeeMicro).toBe('0');
    expect(capped.note).toContain('cap');
    const std = buildQuote({ fromChain: 'solana', toChain: 'sui', amountMicro: 1_000_000n, fast: false, fees: null });
    expect(std).toMatchObject({ mode: 'standard', minFinalityThreshold: FINALITY_STANDARD, maxFeeMicro: '0', minReceivedMicro: '1000000' });
  });
  test('Sui source is Standard-only', () => {
    const q = buildQuote({ fromChain: 'sui', toChain: 'base', amountMicro: 1_000_000n, fast: true, fees: null });
    expect(q.mode).toBe('standard');
    expect(q.note).toContain('Standard-only');
  });
  test('rejects same chain / zero amount', () => {
    expect(() => buildQuote({ fromChain: 'sui', toChain: 'sui', amountMicro: 1n, fees: null })).toThrow();
    expect(() => buildQuote({ fromChain: 'base', toChain: 'sui', amountMicro: 0n, fees: null })).toThrow();
  });
});

describe('burn payloads', () => {
  const common = { toChain: 'sui' as const, amountMicro: 1_600_000n, recipient: SUI_ADDR, maxFeeMicro: 384n, minFinalityThreshold: FINALITY_FAST };
  for (const chain of ['base', 'ethereum'] as const) {
    test(chain + ': approve + TokenMessengerV2.depositForBurn calldata', () => {
      const p = buildEvmBurn({ ...common, fromChain: chain });
      expect(p.chainId).toBe(chain === 'base' ? 8453 : 1);
      expect(p.steps[0].to).toBe(CCTP_V2[chain].usdc);
      expect(p.steps[1].to).toBe(CCTP_V2[chain].tokenMessenger);
      expect(p.steps[0].data.slice(0, 10)).toBe('0x095ea7b3'); // approve(address,uint256)
      const d = decodeFunctionData({ abi: DEPOSIT_FOR_BURN_ABI, data: p.steps[1].data as `0x${string}` });
      expect(d.functionName).toBe('depositForBurn');
      expect(d.args).toEqual([1_600_000n, 8, SUI_ADDR, CCTP_V2[chain].usdc, '0x' + '0'.repeat(64), 384n, 1000]);
      expect(p.eip681[1]).toContain('@' + p.chainId + '/depositForBurn');
    });
  }
  test('solana: deposit_for_burn params + account layout', () => {
    const p = buildSolanaBurn({ ...common, fromChain: 'solana', owner: SOL_ADDR });
    expect(p.program).toBe(CCTP_V2.solana.tokenMessengerMinter);
    expect(p.params).toEqual({ amount: '1600000', destinationDomain: 8, mintRecipient: base58.encode(Buffer.from(SUI_ADDR.slice(2), 'hex')), destinationCaller: '11111111111111111111111111111111', maxFee: '384', minFinalityThreshold: 1000 });
    expect(p.accounts.map((a) => a.name)).toEqual(['owner', 'event_rent_payer', 'sender_authority_pda', 'burn_token_account', 'denylist_account', 'message_transmitter', 'token_messenger', 'remote_token_messenger', 'token_minter', 'local_token', 'burn_token_mint', 'message_sent_event_data', 'message_transmitter_program', 'token_messenger_minter_program', 'token_program', 'system_program']);
    expect(p.accounts.find((a) => a.name === 'remote_token_messenger')!.pda!.seeds).toEqual(['remote_token_messenger', '8']);
  });
  test('sui: deposit_for_burn -> handler::burn -> complete_burn plan toward Base', () => {
    const p = buildSuiBurnPlan({ fromChain: 'sui', toChain: 'base', amountMicro: 5_000_000n, recipient: EVM_ADDR, maxFeeMicro: 0n, minFinalityThreshold: FINALITY_STANDARD });
    expect(p.calls.map((c) => c.target.split('::').slice(1).join('::'))).toEqual(['deposit_for_burn::deposit_for_burn', 'handler::burn', 'deposit_for_burn::complete_burn']);
    expect(p.params.destinationDomain).toBe(6);
    expect(p.params.mintRecipient).toBe(addressToBytes32('base', EVM_ADDR));
    expect(p.calls[2].typeArguments[1]).toBe(CCTP_V2.sui.packages.stablecoinHandler + '::handler::Auth');
  });
  test('toward Solana: mintRecipient is the wallet\'s USDC token account, never the wallet itself', () => {
    const toSol = { toChain: 'solana' as const, amountMicro: 5_000_000n, recipient: SOL_WALLET, maxFeeMicro: 0n, minFinalityThreshold: FINALITY_STANDARD };
    const want = addressToBytes32('solana', SOL_WALLET_USDC);
    expect(buildSuiBurnPlan({ ...toSol, fromChain: 'sui' }).params.mintRecipient).toBe(want);
    for (const fromChain of ['base', 'ethereum'] as const) {
      const p = buildEvmBurn({ ...toSol, fromChain });
      const d = decodeFunctionData({ abi: DEPOSIT_FOR_BURN_ABI, data: p.steps[1].data as `0x${string}` });
      expect(d.args![2]).toBe(want as `0x${string}`);
      expect(p.mintRecipientBytes32).toBe(want);
      expect(p.eip681[1]).toContain('&bytes32=' + want);
    }
  });
  test('toward Solana: a token account is refused as the recipient (it would derive an account nobody controls)', () => {
    expect(isValidRecipient('solana', SOL_WALLET)).toBe(true);
    expect(isValidRecipient('solana', SOL_WALLET_USDC)).toBe(false);
    expect(() => buildSuiBurnPlan({ fromChain: 'sui', toChain: 'solana', amountMicro: 1n, recipient: SOL_WALLET_USDC, maxFeeMicro: 0n, minFinalityThreshold: FINALITY_STANDARD })).toThrow();
  });
  test('buildBurnPayload dispatches by source chain', () => {
    expect(buildBurnPayload({ ...common, fromChain: 'base' }).kind).toBe('evm');
    expect(buildBurnPayload({ ...common, fromChain: 'solana' }).kind).toBe('solana');
    expect(buildBurnPayload({ ...common, fromChain: 'sui', toChain: 'solana', recipient: SOL_ADDR }).kind).toBe('sui');
  });
  test('Solana Pay URI carries amount, USDC mint, reference and memo', () => {
    const u = solanaPayUri({ recipient: SOL_ADDR, amountMicro: 1_594_385n, reference: SOL_ADDR, memo: 'iv_1' });
    expect(u.startsWith('solana:' + SOL_ADDR + '?')).toBe(true);
    const q = new URLSearchParams(u.split('?')[1]);
    expect(q.get('amount')).toBe('1.594385');
    expect(q.get('spl-token')).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(q.get('memo')).toBe('iv_1');
    expect(solanaPayUri({ recipient: SOL_ADDR, amountMicro: 2_000_000n }).includes('amount=2&')).toBe(true);
  });
});

describe('MessageV2 decoding (Circle byte layout)', () => {
  test('round-trips header + burn body at the documented offsets', () => {
    const hex = encodeCctpMessage({
      version: 1, sourceDomain: 6, destinationDomain: 8, nonce: '0x' + 'ab'.repeat(32),
      sender: addressToBytes32('base', CCTP_V2.base.tokenMessenger), recipient: '0x' + '0e'.repeat(32), destinationCaller: '0x' + '0'.repeat(64),
      minFinalityThreshold: 1000, finalityThresholdExecuted: 1000,
      burn: { version: 1, burnToken: usdcBytes32('base'), mintRecipient: SUI_ADDR, amount: 1_600_000n, messageSender: addressToBytes32('base', EVM_ADDR), maxFee: 384n, feeExecuted: 208n, expirationBlock: 0n, hookData: '0xbeef' },
    });
    expect((hex.length - 2) / 2).toBe(148 + 228 + 2);
    expect(hex.slice(10, 26)).toBe('0000000600000008'); // sourceDomain @4, destinationDomain @8
    const d = decodeCctpMessage(hex);
    expect(d).toMatchObject({ version: 1, sourceDomain: 6, destinationDomain: 8, nonce: '0x' + 'ab'.repeat(32), minFinalityThreshold: 1000, finalityThresholdExecuted: 1000 });
    expect(d.burn).toMatchObject({ burnToken: usdcBytes32('base'), mintRecipient: SUI_ADDR, amount: 1_600_000n, maxFee: 384n, feeExecuted: 208n, hookData: '0xbeef' });
  });
  test('rejects truncated messages', () => {
    expect(() => decodeCctpMessage('0x' + '00'.repeat(200))).toThrow();
    expect(() => decodeCctpMessage('nothex')).toThrow();
  });
});
