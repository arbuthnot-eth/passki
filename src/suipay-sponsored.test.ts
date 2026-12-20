import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import { PasskiAgent } from '../packages/passki-agent/src/index.js';
import { suiPayFetch, readSuiPayChallenge } from '../packages/passki-agent/src/suipay.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToBase64, bytesToBase64Url } from './suipay.js';
import { evaluateSuiPaySponsoredSettlement } from './server/sponsor-policy.js';

const OWNER = '0x' + '11'.repeat(32);
const ACCOUNT = '0x' + '33'.repeat(32);
const GRANT = '0x' + '44'.repeat(32);
const REGISTRY = '0x' + '55'.repeat(32);
const PAYTO = '0x' + '66'.repeat(32);
const SPONSOR = '0x9872c1f5edf4daffbdcf5f577567ce997a00db9d63a8a8fac4feb8b135b285f7';
const TARGET = '4cab1b3fcdd6f902f84532ae685af6b151c36eddcec11627c92dbff24bb9f598';
const PKG = SUIPAY_MAINNET_PACKAGE;
const LIVE_URL = 'https://suipay-gateway.sui.io/v1/alibaba/chat/glm-5-2';
const LIVE_402 = "Payment id=ch_udePqRx66bT1PccIEIsTdSWy.yq3qFjO9DnRNFtkH7UhOnImMDWkQQXfyyfxPN5rQcXQ, realm=suipay, method=sui, intent=charge, request=eyJhbW91bnQiOiI0MDUxMyIsImN1cnJlbmN5IjoiMHhkYmEzNDY3MmUzMGNiMDY1YjFmOTNlM2FiNTUzMTg3NjhmZDZmZWY2NmMxNTk0MmM5ZjdjYjg0NmUyZjkwMGU3Ojp1c2RjOjpVU0RDIiwiZGVzY3JpcHRpb24iOiJTZW5kIG9uZSB0ZXh0IHByb21wdCBhbmQgcmVjZWl2ZSBhIGNvbXBsZXRpb24gZnJvbSBnbG0tNS4yIG9uIEFsaWJhYmEgQ2xvdWQgTW9kZWwgU3R1ZGlvLiBUaGlua2luZyBtb2RlIGlzIG9mZiBhbmQgdGhlIG91dHB1dCBjYXAgaXMgb3BlcmF0b3ItY29uZmlndXJlZDsgYnV5ZXJzIGNvbnRyb2wgb25seSB0aGUgcHJvbXB0LiIsIm1ldGhvZERldGFpbHMiOnsiYWNjZXB0ZWRfcmFpbHMiOiJkZWxlZ2F0ZSIsImF1dGhvcml6YXRpb25fZXBvY2giOiIyIiwiYm9keV9oYXNoIjoiRkVlZlRvZlRRUDRNb05VaTJIcGJPZ0tPdXhyeVQ3dU5QdlJWTUVUOGJiWSIsImNoYWluX2lkIjoiMSIsImNvbnRlbnRfdHlwZSI6ImFwcGxpY2F0aW9uL2pzb24iLCJkZWNpZGVfd2luZG93X21zIjoiMzAwMDAiLCJkZWNpbWFscyI6IjYiLCJkaWdlc3QiOiI3ZjUyRVlfREVLeENZYWk2SXNHY2NMcmZmY0M0TmNycGZCby14Mk5TX1AwIiwiZGlnZXN0X3ZlcnNpb24iOiI0IiwiZXhjbHVzaW9uX3Byb3RvY29sX3ZlcnNpb24iOiIxIiwiaHR0cF9tZXRob2QiOiJQT1NUIiwiaHR0cF9wYXRoIjoiL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwiaXNzdWVkIjoiMjAyNi0xMi0xOVQxNzozMDoxNy40MDVaIiwibmV0X2Ftb3VudCI6IjQwNTEzIiwibmV0d29yayI6InN1aTptYWlubmV0IiwicGFja2FnZSI6IjB4N2E3ZjQyNzMxYzEwMTNlNjc2OTVjMjU4YTI1YTlmZTQxNTJhMDAxYzRjOThkNWZlMTQxYzMwOTc0Mzg3ZTkwZSIsInBheW1lbnRfc2FsdCI6InE2Q1RrVHJmZHlDN05nbTdFaUNTNXciLCJwbGF0Zm9ybV9mZWUiOiIwIiwicmVmdW5kX2NvbmZpZ19pZCI6IjB4MGIzNmJhYzMyZTg5ODY0ZTFjNGIyZTE4M2E0YWRhNjY2YzliM2JhYThkYzQ5NTViZDk2ZDQ0NDJjMjVjZmJmNSIsInJlZnVuZF93aW5kb3dfbXMiOiIzMDAwMDAiLCJyZWZ1bmRhYmxlIjoidHJ1ZSIsInJlZ2lzdHJ5X2lkZW50aXR5IjoiMHg3YTdmNDI3MzFjMTAxM2U2NzY5NWMyNThhMjVhOWZlNDE1MmEwMDFjNGM5OGQ1ZmUxNDFjMzA5NzQzODdlOTBlOjoweDdkYWY5M2Y1ZGY2NjU2ODI2ZDZmNGU1OTM5OGI3NTZmZmNmN2Q1NjkyOWY0ZTI5OWM2YjcwYTZhNTQ4ZmRjYjEiLCJyZXNvdXJjZSI6Imh0dHBzOi8vc3VpcGF5LWdhdGV3YXkuc3VpLmlvL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwic2VydmljZV9pZCI6ImFsaWJhYmEtZ2xtLTUtMiIsInNlcnZpY2VfcmV2aXNpb24iOiIyIiwic2V0dGxlbWVudF9yYWlsIjoiZGVsZWdhdGUiLCJzaWciOiJfY2x5bGY2b240ZnM3UmNDUjBVLVgzT09ydFFhcmp1dDBqX2ppTUQtc2hndjdGTFNsZFhLY0NUNXVkdkh3NlBDWFhUSFRBSUE1NnZka2JFNmtpbFpCUSIsInNpZ19raWQiOiJERmJsSjRMMlNzbE1uSWlReENpZ2Zic250UDlqcWpTcmttYjhkU0dLM0JnIiwidGFyZ2V0X2hhc2giOiI0Y2FiMWIzZmNkZDZmOTAyZjg0NTMyYWU2ODVhZjZiMTUxYzM2ZWRkY2VjMTE2MjdjOTJkYmZmMjRiYjlmNTk4In0sInJlY2lwaWVudCI6IjB4MTc3NGM5Y2RmM2Y5ZjBiNDdjODk1YzM2ZGQ1NmViYTZlNmQ2YjM5N2E0MmIxNTA4ZjUyOWMwMmNjODA5ZjAzYyJ9, expires=\"2026-12-19T17:32:17.405Z\"";

function rewriteOffer(mut: (md: Record<string, unknown>, top: Record<string, unknown>) => void): string {
  const m = LIVE_402.match(/request=([A-Za-z0-9_-]+)/)!;
  const top = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  mut(top.methodDetails, top);
  return LIVE_402.replace(m[1], bytesToBase64Url(new TextEncoder().encode(JSON.stringify(top))));
}
const HEADER = rewriteOffer((md) => { delete md.body_hash; }).replace(/expires=\"[^"]*\"/, 'expires=\"2099-01-01T00:00:00.000Z\"');

function graphqlMock(delegate: string) {
  const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  const grant = { account_id: ACCOUNT, owner: OWNER, delegate, scope_kind: 0, policy_ids: ['7'], total_budget: '5000000', total_spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false };
  const policy = { id: '7', total_cap: '5000000', spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false, targets: [{ target_hash: bytesToBase64(Uint8Array.from(TARGET.match(/../g)!.map((h) => parseInt(h, 16)))), recipient: PAYTO, max_per_payment: '100000' }] };
  return async (_url: string, init: RequestInit = {}) => {
    const q = JSON.parse(String(init.body)).query as string;
    if (q.includes('dynamicField(')) return ok({ object: { dynamicField: { value: { json: REGISTRY } } } });
    if (q.includes(GRANT)) return ok({ object: { asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Grant<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: grant } } } });
    if (q.includes(ACCOUNT)) return ok({ object: { asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Account<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: { funds: '5000000', owner: OWNER, next_policy_id: '8', paused: false, revoked: false } } }, dynamicFields: { nodes: [{ value: { type: { repr: PKG + '::spend_account::SpendPolicy' }, json: policy } }] } } });
    return ok({});
  };
}
function mppServer() {
  const calls: Array<{ headers: Headers }> = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ headers });
    if (!headers.get('authorization')?.startsWith('Payment ')) return new Response('pay', { status: 402, headers: { 'www-authenticate': HEADER } });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  return { calls, f };
}

describe('sponsored SuiPay settlement (agent side)', () => {
  test('sponsorGas routes the delegate settlement through executeSponsored with the API url', async () => {
    const agent = PasskiAgent.generate();
    const gql = graphqlMock(agent.address.toLowerCase());
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const selfPaid: string[] = [];
    const sponsored: Array<{ fn: string; api: string }> = [];
    (agent as any).executeTransaction = async () => { selfPaid.push('x'); return 'SELF'; };
    (agent as any).executeSponsoredTransaction = async (tx: Transaction, o: { sponsorApi?: string }) => {
      const d = tx.getData() as any;
      sponsored.push({ fn: d.commands[0].MoveCall.function, api: o.sponsorApi ?? '' });
      return 'SPONSORED';
    };
    const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT, accountId: ACCOUNT, sponsorGas: 'https://sponsor.example' }, fetch: f });
    expect(r.status).toBe(200);
    expect(selfPaid).toEqual([]);
    expect(sponsored).toEqual([{ fn: 'settle_policy_to_refund_vault', api: 'https://sponsor.example' }]);
    expect(r.suipayPaid?.digest).toBe('SPONSORED');
  });

  test('without sponsorGas the agent pays its own gas (unchanged default)', async () => {
    const agent = PasskiAgent.generate();
    const gql = graphqlMock(agent.address.toLowerCase());
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const seen: string[] = [];
    (agent as any).executeTransaction = async () => { seen.push('self'); return 'SELF'; };
    (agent as any).executeSponsoredTransaction = async () => { seen.push('sponsored'); return 'SPONSORED'; };
    const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT }, fetch: f });
    expect(r.suipayPaid?.digest).toBe('SELF');
    expect(seen).toEqual(['self']);
  });

  test('sponsorGas without a sponsored executor fails closed before paying', async () => {
    const agent = PasskiAgent.generate();
    const gql = graphqlMock(agent.address.toLowerCase());
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const first = await f(LIVE_URL, { method: 'POST', body: '{}' });
    let executed = false;
    await expect(suiPayFetch(LIVE_URL, { method: 'POST', body: '{}' }, { grantId: GRANT, sponsorGas: true }, {
      address: agent.address, fetch: f, execute: async () => { executed = true; return 'SELF'; },
    }, first)).rejects.toThrow(/not available/);
    expect(executed).toBe(false);
    expect(readSuiPayChallenge(new Response('', { status: 402, headers: { 'www-authenticate': HEADER } }))).not.toBeNull();
  });

  test('executeSponsoredTransaction: sponsor-info -> sponsor-gas -> dual-signed submit; bytes pass the server policy', async () => {
    const agent = PasskiAgent.generate();
    const me = agent.address.toLowerCase();
    // Build a real settlement tx shape with shared refs (as the SDK resolves them).
    const tx = new Transaction();
    tx.setSender(me);
    const sh = (id: string, mut = true) => tx.sharedObjectRef({ objectId: id, initialSharedVersion: 2, mutable: mut });
    tx.moveCall({
      target: PKG + '::spend_account::settle_policy', typeArguments: [SUIPAY_USDC['sui:mainnet']],
      arguments: [sh('0x7daf93f5df6656826d6f4e59398b756ffcf7d56929f4e299c6b70a6a548fdcb1'), sh(REGISTRY), sh(ACCOUNT), sh(GRANT), tx.pure.u64(7), tx.pure.vector('u8', new Array(32).fill(1)), tx.pure.u64(1000), tx.pure.vector('u8', new Array(32).fill(1)), tx.pure.vector('u8', new Array(32).fill(2)), tx.pure.u64(1_900_000_000_000), sh('0x6', false)],
    });
    const sponsorCalls: any[] = [];
    const f = (async (url: string, init: RequestInit = {}) => {
      const u = String(url);
      if (u.endsWith('/api/sponsor-info')) return new Response(JSON.stringify({ sponsorAddress: SPONSOR, gasCoins: [{ objectId: '0x' + '9'.repeat(64), version: '5', digest: '11111111111111111111111111111111' }] }), { status: 200 });
      if (u.endsWith('/api/sponsor-gas')) {
        const body = JSON.parse(String(init.body));
        const bytes = Uint8Array.from(atob(body.txBytes), (c) => c.charCodeAt(0));
        sponsorCalls.push({ senderAddress: body.senderAddress, decision: evaluateSuiPaySponsoredSettlement(bytes, SPONSOR, body.senderAddress), data: Transaction.from(bytes).getData() });
        return new Response(JSON.stringify({ sponsorSig: 'SPONSORSIG', sponsorAddress: SPONSOR }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    let submitted: { signatures: string[]; bytes: Uint8Array } | null = null;
    const digest = await agent.executeSponsoredTransaction(tx, { sponsorApi: 'https://sponsor.example', fetch: f, submit: async (bytes, signatures) => { submitted = { bytes, signatures }; return 'OKDIG'; } });
    expect(digest).toBe('OKDIG');
    expect(sponsorCalls.length).toBe(1);
    expect(sponsorCalls[0].senderAddress).toBe(agent.address);
    expect(sponsorCalls[0].decision).toMatchObject({ ok: true, function: 'settle_policy' });
    expect(sponsorCalls[0].data.gasData.owner).toBe(SPONSOR);
    expect(submitted!.signatures.length).toBe(2);
    expect(submitted!.signatures[1]).toBe('SPONSORSIG');
    const { verifySuiTransactionMlDsa65 } = await import('./sui-pq.js');
    expect(verifySuiTransactionMlDsa65(submitted!.bytes, submitted!.signatures[0], me).address).toBe(me);
  });

  test('executeSponsoredTransaction surfaces a sponsor refusal', async () => {
    const agent = PasskiAgent.generate();
    const tx = new Transaction();
    tx.setSender(agent.address);
    tx.moveCall({ target: '0x2::clock::timestamp_ms', arguments: [tx.sharedObjectRef({ objectId: '0x6', initialSharedVersion: 1, mutable: false })] });
    const f = (async (url: string) => String(url).endsWith('/api/sponsor-info')
      ? new Response(JSON.stringify({ sponsorAddress: SPONSOR, gasCoins: [{ objectId: '0x' + '9'.repeat(64), version: '5', digest: '11111111111111111111111111111111' }] }), { status: 200 })
      : new Response(JSON.stringify({ error: 'Sponsorship refused: nope' }), { status: 403 })) as typeof fetch;
    await expect(agent.executeSponsoredTransaction(tx, { fetch: f, submit: async () => { throw new Error('must not submit'); } })).rejects.toThrow(/refused: Sponsorship refused: nope/);
  });
});

describe('SuiPay USD ceiling and $ results', () => {
  test('maxPriceUsd rejects a SuiPay USDC offer over the $ cap before settling, and passes under it with amountUsd attached', async () => {
    const agent = PasskiAgent.generate();
    const gql = graphqlMock(agent.address.toLowerCase());
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    let executed = 0;
    (agent as any).executeTransaction = async () => { executed++; return 'SELF'; };
    // Offer is 40513 micro-USDC = $0.040513.
    await expect(agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT }, fetch: f, maxPriceUsd: 0.04 })).rejects.toThrow(/USD ceiling of \$0\.04/);
    await expect(agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT, maxPriceUsd: 0.04 }, fetch: f })).rejects.toThrow(/USD ceiling/);
    expect(executed).toBe(0);
    const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT }, fetch: f, maxPriceUsd: 0.05 });
    expect(r.status).toBe(200);
    expect(executed).toBe(1);
    expect(r.suipayPaid).toMatchObject({ amount: '40513', amountUsd: 0.040513, amountUsdFormatted: '$0.040513' });
  });
});
