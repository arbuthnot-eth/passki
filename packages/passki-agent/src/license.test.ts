import { describe, expect, mock, test } from 'bun:test';

mock.module('cloudflare:workers', () => ({ DurableObject: class {} }));
const ledgers = new Map<string, { digests: Set<string>; receipts: unknown[] }>();
const getLedger = async (_ns: unknown, name: string) => {
  if (!ledgers.has(name)) ledgers.set(name, { digests: new Set(), receipts: [] });
  const l = ledgers.get(name)!;
  return {
    async claim(r: { digest: string }) { if (l.digests.has(r.digest)) return { ok: false }; l.digests.add(r.digest); l.receipts.push(r); return { ok: true }; },
    async list() { return { count: l.receipts.length, totalPaidMist: '0', receipts: l.receipts }; },
  } as never;
};

const lic = await import('../../../src/server/creator-license.js');
const { PasskiAgent } = await import('./index.js');

const CREATOR = '0x' + 'c1'.repeat(32);
const NOW = Date.UTC(2026, 11, 11, 4, 0, 0);
const DIGEST = '99nfqzWFNRfGCE3hD6iFHpJ5Pm69GTdvqvDaxvSpwkBS';
const SUI = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';

const tx = (over: Partial<import('../../../src/server/creator-license.js').SuiTxFacts> = {}) => ({
  digest: DIGEST,
  sender: '0x' + 'aa'.repeat(32),
  success: true,
  timestampMs: NOW - 60_000,
  balanceChanges: [
    { owner: CREATOR, coinType: SUI, amount: 10_000_000n },
    { owner: '0x' + 'aa'.repeat(32), coinType: SUI, amount: -12_000_000n },
  ],
  ...over,
});

describe('checkLicensePayment', () => {
  const want = { payTo: CREATOR, asset: '0x2::sui::SUI', amount: 10_000_000n, now: NOW };
  test('accepts an exact recent payment to the creator (short and long coin types match)', () => {
    expect(lic.checkLicensePayment(tx(), want)).toEqual({ ok: true, paid: 10_000_000n });
  });
  test('refuses underpayment, failure, stale and unfinalized transactions', () => {
    expect(lic.checkLicensePayment(tx({ balanceChanges: [{ owner: CREATOR, coinType: SUI, amount: 9_999_999n }] }), want).ok).toBe(false);
    expect(lic.checkLicensePayment(tx({ success: false }), want).ok).toBe(false);
    expect(lic.checkLicensePayment(tx({ timestampMs: NOW - 16 * 60_000 }), want).ok).toBe(false);
    expect(lic.checkLicensePayment(tx({ timestampMs: null }), want).ok).toBe(false);
  });
  test('refuses payment to someone else or in another coin', () => {
    expect(lic.checkLicensePayment(tx({ balanceChanges: [{ owner: '0x' + 'dd'.repeat(32), coinType: SUI, amount: 10_000_000n }] }), want).ok).toBe(false);
    expect(lic.checkLicensePayment(tx({ balanceChanges: [{ owner: CREATOR, coinType: '0xabc::usdc::USDC', amount: 10_000_000n }] }), want).ok).toBe(false);
  });
  test('when a signed agent is given, the payment must come from it', () => {
    expect(lic.checkLicensePayment(tx(), { ...want, sender: '0x' + 'bb'.repeat(32) }).ok).toBe(false);
    expect(lic.checkLicensePayment(tx(), { ...want, sender: '0x' + 'aa'.repeat(32) }).ok).toBe(true);
  });
});

describe('payment header', () => {
  test('round-trips and rejects junk', () => {
    expect(lic.decodeLicensePayment(lic.encodeLicensePayment(DIGEST))).toEqual({ digest: DIGEST });
    expect(lic.decodeLicensePayment(null)).toBeNull();
    expect(lic.decodeLicensePayment('not base64 json')).toHaveProperty('error');
    expect(lic.decodeLicensePayment(btoa(JSON.stringify({ scheme: 'exact', network: 'sui:testnet', payload: { digest: DIGEST } })))).toHaveProperty('error');
    expect(lic.decodeLicensePayment(lic.encodeLicensePayment(DIGEST, 'testnet'), 'testnet')).toEqual({ digest: DIGEST });
  });
});

describe('handleLicenseRequest', () => {
  const env = { PASSKI_LICENSE_LEDGER: {} as never };
  const url = 'https://passki.test/api/license/brando/ep-1-notes';
  const deps = (facts: ReturnType<typeof tx> | null, owners: Record<string, string[]> = {}) => ({
    resolveName: async (label: string) => owners[label] ?? (label === 'brando' ? [CREATOR] : []),
    fetchTx: async () => facts,
    now: () => NOW,
    getLedger,
  });

  test('LICENSE_SUI_NETWORK=testnet switches the challenge and explorer network', async () => {
    const res = await lic.handleLicenseRequest(new Request(url), 'brando', 'ep-1-notes', { ...env, LICENSE_SUI_NETWORK: 'testnet' }, deps(null));
    expect(((await res.json()) as { accepts: Array<{ network: string }> }).accepts[0].network).toBe('sui:testnet');
  });

  test('no payment → 402 with the creator as payTo and a PAYMENT-REQUIRED header', async () => {
    const res = await lic.handleLicenseRequest(new Request(url), 'brando', 'ep-1-notes', env, deps(null));
    expect(res.status).toBe(402);
    expect(res.headers.get('payment-required')).toBeTruthy();
    const body = await res.json() as { accepts: Array<{ payTo: string; amount: string; network: string }> };
    expect(body.accepts[0]).toMatchObject({ payTo: CREATOR, amount: '10000000', network: 'sui:mainnet' });
  });

  test('unsigned valid payment → item + receipt, then the same digest is refused', async () => {
    ledgers.clear();
    const h = { 'payment-signature': lic.encodeLicensePayment(DIGEST) };
    const ok = await lic.handleLicenseRequest(new Request(url, { headers: h }), 'brando', 'ep-1-notes', env, deps(tx()));
    expect(ok.status).toBe(200);
    const d = await ok.json() as { item: { content: string }; receipt: { agentName: string | null; payer: string } };
    expect(d.item.content).toContain('pay per use');
    expect(d.receipt.agentName).toBeNull();
    expect(d.receipt.payer).toBe('0x' + 'aa'.repeat(32));
    const again = await lic.handleLicenseRequest(new Request(url, { headers: h }), 'brando', 'ep-1-notes', env, deps(tx()));
    expect(again.status).toBe(409);
  });

  test('signed agent: receipt carries its name; payment must be from its address', async () => {
    ledgers.clear();
    const agent = PasskiAgent.generate();
    (agent as unknown as { name: string }).name = 'scout';
    const pay = lic.encodeLicensePayment(DIGEST);
    const signed = { 'payment-signature': pay, ...(await agent.aiHeaders(pay, NOW)) };
    const owners = { scout: [agent.address] };
    const wrongSender = await lic.handleLicenseRequest(new Request(url, { headers: signed }), 'brando', 'ep-1-notes', env, deps(tx(), owners));
    expect(wrongSender.status).toBe(402);
    const ok = await lic.handleLicenseRequest(new Request(url, { headers: signed }), 'brando', 'ep-1-notes', env, deps(tx({ sender: agent.address }), owners));
    expect(ok.status).toBe(200);
    const d = await ok.json() as { receipt: { agentName: string; postQuantum: boolean } };
    expect(d.receipt).toMatchObject({ agentName: 'scout.passki.eth', postQuantum: true });
  });

  test('agent headers signed over a different payment header are rejected', async () => {
    const agent = PasskiAgent.generate();
    (agent as unknown as { name: string }).name = 'scout';
    const h = { 'payment-signature': lic.encodeLicensePayment(DIGEST), ...(await agent.aiHeaders('something else', NOW)) };
    const res = await lic.handleLicenseRequest(new Request(url, { headers: h }), 'brando', 'ep-1-notes', env, deps(tx({ sender: agent.address }), { scout: [agent.address] }));
    expect(res.status).toBe(401);
  });

  test('underpaid → 402 explaining why', async () => {
    const h = { 'payment-signature': lic.encodeLicensePayment(DIGEST) };
    const res = await lic.handleLicenseRequest(new Request(url, { headers: h }), 'brando', 'ep-1-transcript', env, deps(tx()));
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toContain('price is 20000000');
  });
});
