import { describe, expect, test } from 'bun:test';
import { cctpSolanaBurnAccounts, depositForBurnData, buildSolanaBurnMessage } from './sol-cctp-burn.js';
import { b58decode, b58encode } from './server/solana-spl.js';

// Ground truth: Solana mainnet tx 67qeTM5e… (a CCTP V2 burn to domain 19), accounts in instruction order.
const REAL_OWNER = 'C3YaYCJk9Ycxh7tNzJi49KpXnyJWMv6JgqHJKrCzev6r';
const REAL = ['C3YaYCJk9Ycxh7tNzJi49KpXnyJWMv6JgqHJKrCzev6r', '7V8b38Df6VtC4ykmdqZq657o2KoA4zEEpAy5j3pGZYgw', '45hzrGLQ2EGo1Ln7QpXjDwb589GDQ9H2aEXXw6ds6BFE',
  'CSMB68n43AwRYJRHrhdJydSh75DJLdYDDuGyR2xyH8Hr', 'DCmwSnFmT4HcQPWmkVNrtM53noog7WtkdxRYSz1FTACX', 'W1k5ijkaSTo5iA5zChNpfzcy796fLhkBxfmJuR8W8HU',
  'AawthJCGRmggpfv9MMWV6Jmo9cue4gL9wUZgRBShg58W', '3WG7G3vPxz4a6bdBb9Xic2YL4QM84ru1YcVYskcweVHY', 'E1bQJ8eMMn3zmeSewW3HQ8zmJr7KR75JonbwAtWx2bux',
  'CRBBbuLCyrkQy4dCTHxqstSmDQv4ajBeUVb9qUdMVaP1', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'rHJpQhdaggHLN8GxMifTDbebVuFAR7KGWW9vjtGVjP7',
  'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC', 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  '11111111111111111111111111111111', '6TCCnJ9R1m1RXFzyoH7GYH2J6NJDtZaUvfipPuLWxHNd', 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe'];

describe('Solana CCTP V2 deposit_for_burn', () => {
  test('derives exactly the 18 accounts of a real mainnet burn (PDAs, event authority, program)', async () => {
    const accs = await cctpSolanaBurnAccounts({ owner: REAL_OWNER, rentPayer: REAL[1], burnTokenAccount: REAL[3], eventAccount: REAL[11], destinationDomain: 19 });
    expect(accs.map((a) => b58encode(a.pubkey))).toEqual(REAL);
    expect(accs.filter((a) => a.isSigner).map((a) => b58encode(a.pubkey))).toEqual([REAL[0], REAL[1], REAL[11]]);
  });
  test('instruction data: discriminator + amount, domain, recipient, caller, max fee, finality (96 bytes)', () => {
    const sui = '0x' + '2b'.repeat(32);
    const d = depositForBurnData({ amountMicro: 125_497_794n, destinationDomain: 8, mintRecipientHex: sui, maxFeeMicro: 257_794n, minFinalityThreshold: 1000 });
    expect(d.length).toBe(96);
    expect(Buffer.from(d.slice(0, 8)).toString('hex')).toBe('d73c3d2e723780b0');
    expect(Buffer.from(d.slice(8, 20)).toString('hex')).toBe('c2f17a0700000000' + '08000000');
    expect(Buffer.from(d.slice(20, 52)).toString('hex')).toBe('2b'.repeat(32));
    expect(Buffer.from(d.slice(52, 84)).toString('hex')).toBe('00'.repeat(32));
    expect(Buffer.from(d.slice(84)).toString('hex')).toBe('02ef030000000000' + 'e8030000');
  });
  test('message: the dWallet pays and signs first, the one-time event account signs second', async () => {
    const owner = b58encode(new Uint8Array(32).fill(7));
    const event = b58encode(new Uint8Array(32).fill(9));
    const m = await buildSolanaBurnMessage({ owner, eventAccount: event, amountMicro: 2_000_000n, suiRecipient: '0x' + '2b'.repeat(32), recentBlockhash: b58encode(new Uint8Array(32).fill(1)) });
    expect(m.signers).toEqual([owner, event]);
    expect(m.message[0]).toBe(2); // two required signatures
    expect(b58encode(m.message.slice(4, 36))).toBe(owner); // fee payer is account 0
  });
});
void b58decode;
