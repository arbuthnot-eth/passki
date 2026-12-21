import { afterEach, describe, expect, test } from 'bun:test';
import { showSendIntentDialog } from './send-intent.js';
import { NotConfirmedError } from './sign-once.js';

/** Just enough of a page for the dialog: elements found by id, with click handlers. */
function fakePage() {
  const make = () => {
    const kids: Record<string, any> = {};
    let html = '';
    const on: Record<string, Array<(e: unknown) => unknown>> = {};
    const el: any = {
      style: {}, textContent: '', disabled: false, setAttribute() {}, remove() {},
      querySelector: (s: string) => (kids[s] ??= make()),
      addEventListener: (k: string, f: (e: unknown) => unknown) => { (on[k] ??= []).push(f); },
      click: async () => { for (const f of on.click ?? []) await f({ target: el }); },
      set innerHTML(v: string) { html = v; }, get innerHTML() { return html; },
    };
    return el;
  };
  const wrap = make();
  (globalThis as any).document = { createElement: () => wrap, body: { appendChild() {} } };
  return { send: wrap.querySelector('#ski-si-send'), status: wrap.querySelector('#ski-si-status'), cancel: wrap.querySelector('#ski-si-cancel') };
}
const before = (globalThis as any).document;
afterEach(() => { if (before === undefined) delete (globalThis as any).document; else (globalThis as any).document = before; });

const TO = '0x1111111111111111111111111111111111111111';
const quote = { amountMicro: 5_000_000n, feeMicro: 52_645n, arrivesMicro: 4_947_355n };
async function open(send: () => Promise<string>, wait: () => Promise<string> = async () => '0xabc', getQuote = async () => quote) {
  const page = fakePage();
  let sends = 0;
  void showSendIntentDialog({
    intent: { to: TO, amount: '5', coin: 'USDC', chain: 'base' }, from: '0x' + '2b'.repeat(32),
    send: async () => { throw new Error('a Base send must never use the plain Sui send'); },
    base: { quote: getQuote, send: async () => { sends++; return send(); }, wait },
  });
  await new Promise((r) => setTimeout(r, 5));
  return { ...page, sends: () => sends };
}

describe('the Send to Base dialog', () => {
  test('shows what arrives and the fee before Send is offered', async () => {
    const d = await open(async () => 'D1');
    expect(d.status.textContent).toContain('4.947355 USDC arrives on Base');
    expect(d.status.textContent).toContain('0.052645');
    expect(d.send.disabled).toBe(false);
  });
  test('delivers, links the Base transaction, and cannot be sent twice', async () => {
    let onSui = '';
    const d: Awaited<ReturnType<typeof open>> = await open(async () => 'D1', async () => { onSui = d.status.innerHTML; return '0xabc'; });
    await d.send.click();
    expect(onSui).toContain('suiscan.xyz/mainnet/tx/D1'); // trackable while waiting
    expect(d.status.innerHTML).toContain('basescan.org/tx/0xabc');
    expect(d.send.disabled).toBe(true);
    expect(d.sends()).toBe(1);
  });
  test('an unconfirmed payment keeps Send switched off', async () => {
    const d = await open(async () => { throw new NotConfirmedError('D9'); });
    await d.send.click();
    expect(d.send.disabled).toBe(true);
    expect(d.status.textContent).toContain('D9');
  });
  test('a payment stopped in the wallet can be tried again', async () => {
    const d = await open(async () => { throw new Error('User rejected the request'); });
    await d.send.click();
    expect(d.send.disabled).toBe(false);
    expect(d.status.textContent).toBe('Cancelled in wallet');
  });
  test('says how much SUI will be converted before Send is offered', async () => {
    const d = await open(async () => 'D', undefined, async () => ({ ...quote, topUp: { suiMist: 8_400_000_000n, haveMicro: 509_452n, shortMicro: 4_490_548n } }));
    expect(d.status.textContent).toContain('You have 0.509452 USDC, so up to 8.4 SUI is converted');
  });
  test('no quote, no Send', async () => {
    const d = await open(async () => 'D', undefined, async () => { throw new Error('This address cannot receive USDC.'); });
    expect(d.status.textContent).toContain('cannot receive USDC');
  });
});
