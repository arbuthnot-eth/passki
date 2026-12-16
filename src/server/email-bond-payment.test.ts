import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { bondMessage, checkBondPayment } from './email-bond-payment.js';
import type { SuiTxFacts } from './creator-license.js';

const USDC = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
const INBOX = '0x' + '1a'.repeat(32), OTHER = '0x' + '3c'.repeat(32);
const wallet = new Ed25519Keypair(), PAYER = wallet.toSuiAddress();
const sign = async (w: Ed25519Keypair, id = 'bond-1') => (await w.signPersonalMessage(new TextEncoder().encode(bondMessage(id)))).signature;
const signature = await sign(wallet);
const DIGEST = '7xxQBBiNsRs6PdHG23rpHeT2rNGpp7HUG9Q9dsygsqYY';
const NOW = 1_790_000_000_000;
const option = { network: 'sui:mainnet', asset: USDC, amount: '50000', payTo: INBOX };
const paid = (o: Partial<SuiTxFacts> = {}): SuiTxFacts => ({ digest: DIGEST, sender: PAYER, success: true, timestampMs: NOW - 60_000, balanceChanges: [{ owner: INBOX, coinType: USDC, amount: 50_000n }], ...o });
const run = (tx: SuiTxFacts | null, over: object = {}, opt = option, used = new Set<string>()) =>
  checkBondPayment(opt, { payer: PAYER, txDigest: DIGEST, signature, ...over }, { bondId: 'bond-1', heldSince: NOW - 3_600_000, now: NOW, fetchFacts: async () => tx, useOnce: async (k) => !used.has(k) && !!used.add(k) });

describe('releasing a held email needs a real payment', () => {
  test('USDC that reached the inbox owner releases it, once', async () => {
    const used = new Set<string>();
    expect(await run(paid(), {}, option, used)).toEqual({ ok: true });
    expect((await run(paid(), { paymentId: 'a-new-made-up-id' }, option, used)).ok).toBe(false);
  });
  test.each([
    ['any other successful transaction', paid({ balanceChanges: [] })],
    ['money sent to someone else', paid({ balanceChanges: [{ owner: OTHER, coinType: USDC, amount: 50_000n }] })],
    ['a different coin', paid({ balanceChanges: [{ owner: INBOX, coinType: '0x2::sui::SUI', amount: 50_000n }] })],
    ['too little', paid({ balanceChanges: [{ owner: INBOX, coinType: USDC, amount: 49_999n }] })],
    ['a failed transaction', paid({ success: false })],
    ['a payment made before the email arrived', paid({ timestampMs: NOW - 2 * 3_600_000 })],
    ['a payment from last week', paid({ timestampMs: NOW - 7 * 86_400_000 })],
    ['a payment somebody else made', paid({ sender: OTHER })],
    ['an unknown transaction', null],
  ])('%s is refused', async (_what: string, tx: SuiTxFacts | null) => { expect((await run(tx)).ok).toBe(false); });
  test("a stranger's payment can't be borrowed, and theirs is not used up", async () => {
    const used = new Set<string>();
    expect((await run(paid(), { signature: '' }, option, used)).ok).toBe(false);
    expect((await run(paid(), { signature: await sign(new Ed25519Keypair()) }, option, used)).ok).toBe(false);
    expect((await run(paid(), { signature: await sign(wallet, 'bond-2') }, option, used)).ok).toBe(false); // signed for another email
    expect(await run(paid(), {}, option, used)).toEqual({ ok: true });
  });
  test('a refund address is required, and a signed Base promise is not a payment', async () => {
    expect((await run(paid(), { payer: '' })).ok).toBe(false);
    expect((await run(paid(), {}, { ...option, network: 'eip155:8453' })).ok).toBe(false);
  });
  test('the email hub uses this check', () => {
    const hub = readFileSync(new URL('./agents/passki-x402-hub.ts', import.meta.url), 'utf8');
    expect(hub).toContain('checkBondPayment(');
    expect(hub).not.toContain("{ showEffects: true }");
  });
});
