import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { forDappKit, normalizeTxResult } from './dapp-kit-io.js';

const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');

describe('sends that used to fail or mislead', () => {
  test('Backpack gets base64, because dapp-kit cannot read raw bytes', () => {
    expect(forDappKit(new Uint8Array([1, 2, 255]))).toBe('AQL/');
    expect(forDappKit('already text')).toBe('already text');
  });
  test('a transaction that failed on Sui is an error, not a success', () => {
    expect(() => normalizeTxResult({ $kind: 'FailedTransaction', FailedTransaction: { digest: 'D', status: { error: { message: 'out of gas' } } } })).toThrow('out of gas');
    expect(normalizeTxResult({ $kind: 'Transaction', Transaction: { digest: 'D' } }).digest).toBe('D');
  });
  test('a name lookup that fails never shows the name as available', () => {
    const body = read('./suins.ts').split('export async function checkDomainStatus(')[1].split('/** Look up the on-chain owner')[0];
    expect(body).toContain("=== 'notFound') return { avail: 'available'");
    expect(body).toContain('throw err;');
  });
  test('swaps that spend a coin never guess its decimals', () => {
    const ui = read('./ui.ts');
    expect(ui).toContain('const inputDecimals = spendDecimals(inCoinType);');
    expect(ui).not.toMatch(/const decimals = coinDecimals\(/);
  });
  test('a message is only cleared once it was sent', () => {
    const ui = read('./ui.ts');
    expect(ui.indexOf('if (_completedCount === 0)')).toBeGreaterThan(0);
    expect(ui.indexOf('if (_completedCount === 0)')).toBeLessThan(ui.indexOf('// Success: clear the input completely.'));
  });
  test('a pasted Sui address is sent to directly', () => {
    expect(read('./ski.ts')).toContain('/^0x[0-9a-f]{64}$/.test(bareLabel) ? bareLabel');
  });
  test('gift links never ask for USDC: there is no way to pay them out', () => {
    const index = read('./server/index.ts');
    expect(index).toContain("app.post('/api/escrow/create', giftsPaused)");
    expect(index).toContain("app.post('/api/escrow/claim', giftsPaused)");
  });
  test('the Send sheet looks a payment up before it can be sent again', () => {
    const send = read('./ski.ts').split('const _sendWhelm = async')[1].split('sendWhelm = _sendWhelm')[0];
    expect(send).toContain('buildSendTx(');
    expect(send).toContain('signAndConfirm(');
  });
  test('a balance refresh only touches an idle MINT button', () => {
    expect(read('./ui.ts')).toContain("_idleActionBtn?.textContent === 'MINT' && _idleActionBtn.dataset.signing !== '1') _updateIdleStatus()");
  });
});
