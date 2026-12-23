import { describe, expect, test } from 'bun:test';
import { Transaction } from '@mysten/sui/transactions';
import {
  SUIPAY_MAINNET_PACKAGE, SUIPAY_MAINNET_EXCLUSION_DIRECTORY, SUIPAY_MAINNET_REFUND_CONFIG, SUIPAY_USDC,
  buildCreateAccountTx, buildFundAccountTx, buildWithdrawToOwnerTx, buildPauseAccountTx, buildResumeAccountTx, buildRevokeAccountAndRefundTx,
  buildCreateSpendPolicyTx, buildCreatePolicyGrantTx, buildCreateOpenRecipientGrantTx, buildCreatePolicyAndGrantTx,
  buildPauseGrantTx, buildResumeGrantTx, buildRevokeGrantTx,
  buildSettlePolicyTx, buildSettlePolicyToRefundVaultTx, buildSettleAnyRecipientTx, buildSettleAnyRecipientToRefundVaultTx,
  buildSettleDirectTx, buildSettleDirectToRefundVaultTx,
  suiPayOfferExclusionKey, suiPayRegistryShardIndex, suiPaySettlementShard, decodeSuiPayChallenge, encodeSuiPayProof, decodeSuiPayReceipt,
  isSuiPayMppHeader, bytesToBase64Url, bytesToBase64, sha256,
} from './suipay.js';
import { PasskiAgent } from '../packages/passki-agent/src/index.js';
import { parseUsdcAmount, fmtUsdc, suiPayAgentSnippet } from './client/suipay-ui.js';

const OWNER = '0x' + '11'.repeat(32);
const AGENT = '0x' + '22'.repeat(32);
const ACCOUNT = '0x' + '33'.repeat(32);
const GRANT = '0x' + '44'.repeat(32);
const REGISTRY = '0x' + '55'.repeat(32);
const PAYTO = '0x' + '66'.repeat(32);
const TARGET = '4cab1b3fcdd6f902f84532ae685af6b151c36eddcec11627c92dbff24bb9f598';
// Captured live SuiPay 402 challenge from https://suipay-gateway.sui.io (Dec 19 2026).
// Captured live SuiPay 402 challenge from https://suipay-gateway.sui.io (Dec 19 2026).
const LIVE_402 = "Payment id=ch_udePqRx66bT1PccIEIsTdSWy.yq3qFjO9DnRNFtkH7UhOnImMDWkQQXfyyfxPN5rQcXQ, realm=suipay, method=sui, intent=charge, request=eyJhbW91bnQiOiI0MDUxMyIsImN1cnJlbmN5IjoiMHhkYmEzNDY3MmUzMGNiMDY1YjFmOTNlM2FiNTUzMTg3NjhmZDZmZWY2NmMxNTk0MmM5ZjdjYjg0NmUyZjkwMGU3Ojp1c2RjOjpVU0RDIiwiZGVzY3JpcHRpb24iOiJTZW5kIG9uZSB0ZXh0IHByb21wdCBhbmQgcmVjZWl2ZSBhIGNvbXBsZXRpb24gZnJvbSBnbG0tNS4yIG9uIEFsaWJhYmEgQ2xvdWQgTW9kZWwgU3R1ZGlvLiBUaGlua2luZyBtb2RlIGlzIG9mZiBhbmQgdGhlIG91dHB1dCBjYXAgaXMgb3BlcmF0b3ItY29uZmlndXJlZDsgYnV5ZXJzIGNvbnRyb2wgb25seSB0aGUgcHJvbXB0LiIsIm1ldGhvZERldGFpbHMiOnsiYWNjZXB0ZWRfcmFpbHMiOiJkZWxlZ2F0ZSIsImF1dGhvcml6YXRpb25fZXBvY2giOiIyIiwiYm9keV9oYXNoIjoiRkVlZlRvZlRRUDRNb05VaTJIcGJPZ0tPdXhyeVQ3dU5QdlJWTUVUOGJiWSIsImNoYWluX2lkIjoiMSIsImNvbnRlbnRfdHlwZSI6ImFwcGxpY2F0aW9uL2pzb24iLCJkZWNpZGVfd2luZG93X21zIjoiMzAwMDAiLCJkZWNpbWFscyI6IjYiLCJkaWdlc3QiOiI3ZjUyRVlfREVLeENZYWk2SXNHY2NMcmZmY0M0TmNycGZCby14Mk5TX1AwIiwiZGlnZXN0X3ZlcnNpb24iOiI0IiwiZXhjbHVzaW9uX3Byb3RvY29sX3ZlcnNpb24iOiIxIiwiaHR0cF9tZXRob2QiOiJQT1NUIiwiaHR0cF9wYXRoIjoiL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwiaXNzdWVkIjoiMjAyNi0xMi0xOVQxNzozMDoxNy40MDVaIiwibmV0X2Ftb3VudCI6IjQwNTEzIiwibmV0d29yayI6InN1aTptYWlubmV0IiwicGFja2FnZSI6IjB4N2E3ZjQyNzMxYzEwMTNlNjc2OTVjMjU4YTI1YTlmZTQxNTJhMDAxYzRjOThkNWZlMTQxYzMwOTc0Mzg3ZTkwZSIsInBheW1lbnRfc2FsdCI6InE2Q1RrVHJmZHlDN05nbTdFaUNTNXciLCJwbGF0Zm9ybV9mZWUiOiIwIiwicmVmdW5kX2NvbmZpZ19pZCI6IjB4MGIzNmJhYzMyZTg5ODY0ZTFjNGIyZTE4M2E0YWRhNjY2YzliM2JhYThkYzQ5NTViZDk2ZDQ0NDJjMjVjZmJmNSIsInJlZnVuZF93aW5kb3dfbXMiOiIzMDAwMDAiLCJyZWZ1bmRhYmxlIjoidHJ1ZSIsInJlZ2lzdHJ5X2lkZW50aXR5IjoiMHg3YTdmNDI3MzFjMTAxM2U2NzY5NWMyNThhMjVhOWZlNDE1MmEwMDFjNGM5OGQ1ZmUxNDFjMzA5NzQzODdlOTBlOjoweDdkYWY5M2Y1ZGY2NjU2ODI2ZDZmNGU1OTM5OGI3NTZmZmNmN2Q1NjkyOWY0ZTI5OWM2YjcwYTZhNTQ4ZmRjYjEiLCJyZXNvdXJjZSI6Imh0dHBzOi8vc3VpcGF5LWdhdGV3YXkuc3VpLmlvL3YxL2FsaWJhYmEvY2hhdC9nbG0tNS0yIiwic2VydmljZV9pZCI6ImFsaWJhYmEtZ2xtLTUtMiIsInNlcnZpY2VfcmV2aXNpb24iOiIyIiwic2V0dGxlbWVudF9yYWlsIjoiZGVsZWdhdGUiLCJzaWciOiJfY2x5bGY2b240ZnM3UmNDUjBVLVgzT09ydFFhcmp1dDBqX2ppTUQtc2hndjdGTFNsZFhLY0NUNXVkdkh3NlBDWFhUSFRBSUE1NnZka2JFNmtpbFpCUSIsInNpZ19raWQiOiJERmJsSjRMMlNzbE1uSWlReENpZ2Zic250UDlqcWpTcmttYjhkU0dLM0JnIiwidGFyZ2V0X2hhc2giOiI0Y2FiMWIzZmNkZDZmOTAyZjg0NTMyYWU2ODVhZjZiMTUxYzM2ZWRkY2VjMTE2MjdjOTJkYmZmMjRiYjlmNTk4In0sInJlY2lwaWVudCI6IjB4MTc3NGM5Y2RmM2Y5ZjBiNDdjODk1YzM2ZGQ1NmViYTZlNmQ2YjM5N2E0MmIxNTA4ZjUyOWMwMmNjODA5ZjAzYyJ9, expires=\"2026-12-19T17:32:17.405Z\"";

function data(tx: Transaction) { return tx.getData() as any; }
function calls(d: any) {
  return d.commands.filter((c: any) => c.$kind === 'MoveCall').map((c: any) => ({
    target: [c.MoveCall.package, c.MoveCall.module, c.MoveCall.function].join('::'), fn: c.MoveCall.function, typeArgs: c.MoveCall.typeArguments, args: c.MoveCall.arguments,
  }));
}
const objId = (d: any, arg: any) => {
  const inp = d.inputs[arg.Input];
  if (!inp) return null;
  return inp.UnresolvedObject?.objectId ?? inp.Object?.SharedObject?.objectId ?? inp.Object?.ImmOrOwnedObject?.objectId ?? null;
};

describe('SuiPay owner PTBs', () => {
  test('create / fund / withdraw / lifecycle target the live package', async () => {
    const c = calls(await data(buildCreateAccountTx({ sender: OWNER, funding: 5_000_000 })));
    expect(c[0].target).toBe(SUIPAY_MAINNET_PACKAGE + '::spend_account::create_account_limited');
    expect(c[0].typeArgs).toEqual([SUIPAY_USDC['sui:mainnet']]);
    const f = await data(buildFundAccountTx({ sender: OWNER, accountId: ACCOUNT, amount: 1_000_000 }));
    expect(calls(f)[0].fn).toBe('fund_account_limited');
    expect(objId(f, calls(f)[0].args[0])).toBe(SUIPAY_MAINNET_EXCLUSION_DIRECTORY);
    expect(objId(f, calls(f)[0].args[1])).toBe(ACCOUNT);
    expect(calls(await data(buildWithdrawToOwnerTx({ sender: OWNER, accountId: ACCOUNT, amount: 1 })))[0].fn).toBe('withdraw_to_owner');
    expect(calls(await data(buildPauseAccountTx({ sender: OWNER, accountId: ACCOUNT })))[0].fn).toBe('pause_account');
    expect(calls(await data(buildResumeAccountTx({ sender: OWNER, accountId: ACCOUNT })))[0].fn).toBe('resume_account');
    expect(calls(await data(buildRevokeAccountAndRefundTx({ sender: OWNER, accountId: ACCOUNT })))[0].fn).toBe('revoke_account_and_refund_balance');
  });

  test('create policy + grant in one PTB feeds the new policy id into the grant', async () => {
    const d = await data(buildCreatePolicyAndGrantTx({
      sender: OWNER, accountId: ACCOUNT,
      policy: { targets: [{ targetHash: TARGET, recipient: PAYTO, maxPerPayment: 100_000 }], totalCap: 5_000_000, maxPerPayment: 100_000 },
      grant: { delegate: AGENT, totalBudget: 5_000_000, maxPerPayment: 100_000, expiresAtMs: 1_800_000_000_000 },
    }));
    const c = calls(d);
    expect(c.map((x: any) => x.fn)).toEqual(['new_policy_target', 'create_spend_policy', 'create_policy_grant']);
    const grantCall = c[2];
    const ids = grantCall.args[5];
    expect(ids.$kind).toBe('Result');
    expect(d.commands[ids.Result].$kind).toBe('MakeMoveVec');
    expect(d.commands[d.commands[ids.Result].MakeMoveVec.elements[0].Result].MoveCall.function).toBe('create_spend_policy');
  });

  test('policy, policy grant, open grant and grant lifecycle', async () => {
    expect(calls(await data(buildCreateSpendPolicyTx({ sender: OWNER, accountId: ACCOUNT, policy: { targets: [{ targetHash: TARGET, recipient: PAYTO, maxPerPayment: 1 }], totalCap: 10, maxPerPayment: 1 } }))).map((x: any) => x.fn)).toEqual(['new_policy_target', 'create_spend_policy']);
    expect(calls(await data(buildCreatePolicyGrantTx({ sender: OWNER, accountId: ACCOUNT, policyIds: [7], grant: { delegate: AGENT, totalBudget: null, maxPerPayment: null } })))[0].fn).toBe('create_policy_grant');
    const open = calls(await data(buildCreateOpenRecipientGrantTx({ sender: OWNER, accountId: ACCOUNT, grant: { delegate: AGENT, totalBudget: 1_000_000, maxPerPayment: 1000, expiresAtMs: 1_800_000_000_000 } })));
    expect(open[0].fn).toBe('create_open_recipient_grant');
    expect(calls(await data(buildPauseGrantTx({ sender: OWNER, grantId: GRANT })))[0].fn).toBe('pause_grant');
    expect(calls(await data(buildResumeGrantTx({ sender: OWNER, grantId: GRANT })))[0].fn).toBe('resume_grant');
    expect(calls(await data(buildRevokeGrantTx({ sender: OWNER, grantId: GRANT })))[0].fn).toBe('revoke_grant');
  });
});

describe('SuiPay delegate and direct settlement PTBs', () => {
  const base = {
    delegate: AGENT, accountId: ACCOUNT, grantId: GRANT, recipientRegistryId: REGISTRY, amount: 1000,
    challengeIdHash: new Uint8Array(32).fill(1), termsHash: new Uint8Array(32).fill(2), targetHash: TARGET, expiresAtMs: 1_900_000_000_000,
  };
  const refund = { chainId: 1, decideWindowMs: 30000, refundWindowMs: 300000, paymentSalt: 'q6CTkTrfdyC7Ngm7EhCS5w' };

  test('settle_policy argument order', async () => {
    const d = await data(buildSettlePolicyTx({ ...base, policyId: 7 }));
    const c = calls(d)[0];
    expect(c.target).toBe(SUIPAY_MAINNET_PACKAGE + '::spend_account::settle_policy');
    expect(c.args.length).toBe(11);
    expect(objId(d, c.args[0])).toBe(SUIPAY_MAINNET_EXCLUSION_DIRECTORY);
    expect(objId(d, c.args[1])).toBe(REGISTRY);
    expect(objId(d, c.args[2])).toBe(ACCOUNT);
    expect(objId(d, c.args[3])).toBe(GRANT);
    expect(objId(d, c.args[10])).toBe('0x0000000000000000000000000000000000000000000000000000000000000006');
  });

  test('refundable settle_policy_to_refund_vault adds chain id, RefundConfig, windows and salt (live tx shape, 16 args)', async () => {
    const d = await data(buildSettlePolicyToRefundVaultTx({ ...base, policyId: 7, refund }));
    const c = calls(d)[0];
    expect(c.fn).toBe('settle_policy_to_refund_vault');
    expect(c.args.length).toBe(16);
    expect(objId(d, c.args[12])).toBe(SUIPAY_MAINNET_REFUND_CONFIG);
  });

  test('settle_any_recipient variants and direct payment::settle variants', async () => {
    expect(calls(await data(buildSettleAnyRecipientTx({ ...base, recipient: PAYTO })))[0].fn).toBe('settle_any_recipient');
    expect(calls(await data(buildSettleAnyRecipientToRefundVaultTx({ ...base, recipient: PAYTO, refund })))[0].fn).toBe('settle_any_recipient_to_refund_vault');
    const direct = { sender: AGENT, recipient: PAYTO, amount: 1000, challengeId: 'ch_abc', recipientRegistryId: REGISTRY, expiresAtMs: 1_900_000_000_000 };
    const s = calls(await data(buildSettleDirectTx(direct)))[0];
    expect(s.target).toBe(SUIPAY_MAINNET_PACKAGE + '::payment::settle');
    expect(s.args.length).toBe(8);
    const r = calls(await data(buildSettleDirectToRefundVaultTx({ ...direct, refund })))[0];
    expect(r.fn).toBe('settle_direct_to_refund_vault');
    expect(r.args.length).toBe(14);
  });
});

describe('RecipientRegistry shards', () => {
  test('16 shards, index = key[0] % 16, deterministic', async () => {
    const key = await suiPayOfferExclusionKey({ challengeId: 'ch_x', amount: 1000, coinType: SUIPAY_USDC['sui:mainnet'], recipient: PAYTO });
    expect(key.length).toBe(32);
    expect(suiPayRegistryShardIndex(key)).toBe(key[0] % 16);
    const s = await suiPaySettlementShard({ challengeId: 'ch_x', amount: 1000, coinType: SUIPAY_USDC['sui:mainnet'], recipient: PAYTO });
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(16);
    expect(await suiPaySettlementShard({ challengeId: 'ch_x', amount: 1000, coinType: SUIPAY_USDC['sui:mainnet'], recipient: PAYTO })).toBe(s);
  });
});

describe('MPP 402 wire format', () => {
  test('parses the live SuiPay 402 challenge', () => {
    expect(isSuiPayMppHeader(LIVE_402)).toBe(true);
    const o = decodeSuiPayChallenge(LIVE_402)!;
    expect(o.challengeId.startsWith('ch_')).toBe(true);
    expect(o.amount).toBe('40513');
    expect(o.settlementRail).toBe('delegate');
    expect(o.refundable).toBe(true);
    expect(o.packageId).toBe(SUIPAY_MAINNET_PACKAGE);
    expect(o.targetHash).toBe(TARGET);
    expect(o.method).toBe('POST');
    expect(o.path).toBe('/v1/alibaba/chat/glm-5-2');
  });
  test('rejects non-Payment headers', () => {
    expect(decodeSuiPayChallenge('Bearer realm="x"')).toBeNull();
    expect(isSuiPayMppHeader('Basic abc')).toBe(false);
  });
  test('encodes a canonical Authorization: Payment proof', async () => {
    const o = decodeSuiPayChallenge(LIVE_402)!;
    const h = encodeSuiPayProof({ offer: o, payer: AGENT, txDigest: 'DAgWVSjnqJtjy9t5MjTecUNBmE1TRGPw7GKcc9tV1fkJ' });
    expect(h.startsWith('Payment ')).toBe(true);
    const b = h.slice(8);
    const json = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
    expect(json.challenge.id).toBe(o.challengeId);
    expect(json.challenge.realm).toBe('suipay');
    expect(json.challenge.method).toBe('sui');
    expect(json.payload.payer).toBe(AGENT);
    expect(json.payload.digest).toBe('DAgWVSjnqJtjy9t5MjTecUNBmE1TRGPw7GKcc9tV1fkJ');
    expect(Object.keys(json)).toEqual([...Object.keys(json)].sort());
    expect(Object.keys(json.payload)).toEqual([...Object.keys(json.payload)].sort());
    expect(bytesToBase64Url(new Uint8Array([251, 255]))).toBe('-_8');
  });
  test('decodes Payment-Receipt', () => {
    const rec = { challenge: 'ch_1', method: 'sui', reference: 'abc', network: 'sui:mainnet', payer: AGENT, amount: '1000', asset: SUIPAY_USDC['sui:mainnet'], status: 'success' };
    expect(decodeSuiPayReceipt(bytesToBase64Url(new TextEncoder().encode(JSON.stringify(rec))))?.txDigest).toBe('abc');
    expect(decodeSuiPayReceipt(null)).toBeNull();
  });
});

// ── mock end-to-end: 402 -> settle -> retry ──
const PKG = SUIPAY_MAINNET_PACKAGE;
function graphqlMock(o: { delegate: string; scopeKind?: number; policyIds?: string[] }) {
  const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  const grant = {
    account_id: ACCOUNT, owner: OWNER, delegate: o.delegate, scope_kind: o.scopeKind ?? 0, policy_ids: o.policyIds ?? ['7'],
    total_budget: '5000000', total_spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false,
  };
  const policy = {
    id: '7', total_cap: '5000000', spent: '0', max_per_payment: '100000', expires_at_ms: '0', paused: false, revoked: false,
    targets: [{ target_hash: bytesToBase64(Uint8Array.from(TARGET.match(/../g)!.map((h) => parseInt(h, 16)))), recipient: PAYTO, max_per_payment: '100000' }],
  };
  return async (_url: string, init: RequestInit = {}) => {
    const q = JSON.parse(String(init.body)).query as string;
    if (q.includes('dynamicField(')) return ok({ object: { dynamicField: { value: { json: REGISTRY } } } });
    if (q.includes(GRANT)) return ok({ object: { asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Grant<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: grant } } } });
    if (q.includes(ACCOUNT)) return ok({
      object: {
        asMoveObject: { contents: { type: { repr: PKG + '::spend_account::Account<' + SUIPAY_USDC['sui:mainnet'] + '>' }, json: { funds: '5000000', owner: OWNER, next_policy_id: '8', paused: false, revoked: false } } },
        dynamicFields: { nodes: [{ value: { type: { repr: PKG + '::spend_account::SpendPolicy' }, json: policy } }] },
      },
    });
    return ok({});
  };
}

const LIVE_URL = 'https://suipay-gateway.sui.io/v1/alibaba/chat/glm-5-2';
function mppServer(o: { bodyHash?: boolean } = {}) {
  const calls: Array<{ headers: Headers }> = [];
  let header = LIVE_402;
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ headers });
    if (!headers.get('authorization')?.startsWith('Payment ')) return new Response('pay', { status: 402, headers: { 'www-authenticate': header } });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'payment-receipt': bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ challenge: 'x', method: 'sui', reference: 'DIG', network: 'sui:mainnet', payer: 'p', amount: '40513', asset: 'usdc', status: 'success' }))) } });
  }) as typeof fetch;
  return { calls, f, setHeader: (h: string) => { header = h; } };
}

/** Rebuild the live header with a replaced methodDetails field. */
function rewriteOffer(mut: (md: Record<string, unknown>, top: Record<string, unknown>) => void): string {
  const m = LIVE_402.match(/request=([A-Za-z0-9_-]+)/)!;
  const b = m[1];
  const top = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  mut(top.methodDetails, top);
  const nb = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(top)));
  return LIVE_402.replace(m[1], nb);
}

describe('SuiPay agent flow', () => {
  const noBodyHeader = rewriteOffer((md) => { delete md.body_hash; }).replace(/expires=\"[^"]*\"/, 'expires=\"2099-01-01T00:00:00.000Z\"');

  test('delegate refundable policy settlement via fetchWithSuiPay', async () => {
    const agent = PasskiAgent.generate();
    const me = agent.address.toLowerCase();
    const gql = graphqlMock({ delegate: me });
    const srv = mppServer(); srv.setHeader(noBodyHeader);
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const executed: any[] = [];
    (agent as any).executeTransaction = async (tx: Transaction) => { executed.push(calls(await data(tx))[0].fn); return 'DIG'; };
    const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT, accountId: ACCOUNT }, fetch: f });
    expect(r.status).toBe(200);
    expect(executed).toEqual(['settle_policy_to_refund_vault']);
    expect(r.suipayPaid?.digest).toBe('DIG');
    const auth = srv.calls[1].headers.get('authorization')!;
    expect(auth.startsWith('Payment ')).toBe(true);
    expect((r.receipt as any)?.txDigest).toBe('DIG');
  });

  test('open-scope grant uses settle_any_recipient_to_refund_vault', async () => {
    const agent = PasskiAgent.generate();
    const gql = graphqlMock({ delegate: agent.address.toLowerCase(), scopeKind: 1, policyIds: [] });
    const srv = mppServer(); srv.setHeader(noBodyHeader);
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const executed: any[] = [];
    (agent as any).executeTransaction = async (tx: Transaction) => { executed.push(calls(await data(tx))[0].fn); return 'DIG'; };
    const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { suipay: { grantId: GRANT }, fetch: f });
    expect(r.status).toBe(200);
    expect(executed).toEqual(['settle_any_recipient_to_refund_vault']);
  });

  test('plain x402 402 is not treated as SuiPay and falls back to the x402 flow', async () => {
    const agent = PasskiAgent.generate();
    const req = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'sui:mainnet', amount: '25000', asset: SUIPAY_USDC['sui:mainnet'], payTo: PAYTO }] };
    const seen: string[] = [];
    const f = (async (_u: string, init: RequestInit = {}) => {
      const h = new Headers(init.headers);
      if (h.get('payment-signature')) { seen.push('paid'); return new Response('{"item":1}', { status: 200 }); }
      seen.push('402');
      return new Response('{}', { status: 402, headers: { 'payment-required': btoa(JSON.stringify(req)) } });
    }) as typeof fetch;
    const r = await agent.fetchWithSuiPay('https://example.com/item', {}, { suipay: { grantId: GRANT }, fetch: f, pay: async () => 'X402DIG', retryDelayMs: 0 });
    expect(r.status).toBe(200);
    expect(r.paid?.digest ?? (r.paid as any)?.txDigest).toBe('X402DIG');
    expect(seen).toEqual(['402', 'paid']);
  });

  test('without SuiPay config, fetchWithSuiPay is the plain x402 fetch', async () => {
    const agent = PasskiAgent.generate();
    let n = 0;
    const f = (async () => { n++; return new Response('free', { status: 200 }); }) as typeof fetch;
    const r = await agent.fetchWithSuiPay('https://example.com/', {}, { fetch: f });
    expect(r.status).toBe(200);
    expect(n).toBe(1);
  });
});

describe('Settings UI helpers', () => {
  test('USDC parsing and formatting', () => {
    expect(parseUsdcAmount('5')).toBe(5_000_000n);
    expect(parseUsdcAmount('0.25')).toBe(250_000n);
    expect(() => parseUsdcAmount('-1')).toThrow();
    expect(fmtUsdc(1_250_000n)).toBe('1.25');
    expect(suiPayAgentSnippet(ACCOUNT, GRANT)).toContain('PASSKI_SUIPAY_GRANT=' + GRANT);
  });

  test('DirectSettle custom coin builder is used by both settle and settle_direct_to_refund_vault', () => {
    const CUSTOM_COIN = '0x' + '99'.repeat(32);
    const direct = buildSettleDirectTx({
      sender: OWNER, recipient: PAYTO, amount: 500_000, challengeId: 'ch_custom', recipientRegistryId: REGISTRY, expiresAtMs: Date.now() + 60_000,
      coin: (tx) => tx.object(CUSTOM_COIN),
    });
    const d1 = data(direct);
    const c1 = calls(d1);
    expect(c1[0].fn).toBe('settle');
    expect(objId(d1, c1[0].args[2])).toBe(CUSTOM_COIN);

    const refund = buildSettleDirectToRefundVaultTx({
      sender: OWNER, recipient: PAYTO, amount: 500_000, challengeId: 'ch_custom', recipientRegistryId: REGISTRY, expiresAtMs: Date.now() + 60_000,
      coin: (tx) => tx.object(CUSTOM_COIN),
      refund: { chainId: 1, decideWindowMs: 30_000, refundWindowMs: 300_000, paymentSalt: 'salt' },
    });
    const d2 = data(refund);
    const c2 = calls(d2);
    expect(c2[0].fn).toBe('settle_direct_to_refund_vault');
    expect(objId(d2, c2[0].args[2])).toBe(CUSTOM_COIN);
  });
});

