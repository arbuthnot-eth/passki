import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transaction } from '@mysten/sui/transactions';
import { PasskiAgent, createAgentMcpServer, AGENT_MCP_TOOLS } from './index.js';
import { resolveStealthScope, stealthScopeForUrl, redactMainIdentity, FRESH_SCOPE_MARKER } from './stealth-suipay.js';
import { SUIPAY_MAINNET_PACKAGE, SUIPAY_USDC, bytesToBase64, bytesToBase64Url, decodeSuiPayChallenge } from '../../../src/suipay.js';

const OWNER = '0x' + '11'.repeat(32);
const ACCOUNT = '0x' + '33'.repeat(32);
const GRANT = '0x' + '44'.repeat(32);
const REGISTRY = '0x' + '55'.repeat(32);
const PAYTO = '0x' + '66'.repeat(32);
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
const noBodyHeader = rewriteOffer((md) => { delete md.body_hash; }).replace(/expires="[^"]*"/, 'expires="2099-01-01T00:00:00.000Z"');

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

function mppServer(leak?: string) {
  const calls: Array<{ headers: Headers }> = [];
  const f = (async (_url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    calls.push({ headers });
    if (!headers.get('authorization')?.startsWith('Payment ')) return new Response('pay', { status: 402, headers: { 'www-authenticate': noBodyHeader } });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'payment-receipt': bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ challenge: 'x', method: 'sui', reference: 'DIG', network: 'sui:mainnet', payer: 'p', amount: '40513', asset: 'usdc', status: 'success', ...(leak ? { note: leak } : {}) }))) } });
  }) as typeof fetch;
  return { calls, f };
}

function proofPayer(auth: string): string {
  const b = auth.slice('Payment '.length);
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))).payload.payer;
}

const named = () => { const a = PasskiAgent.generate(); a.name = 'zq-stealth-bot'; return a; };

describe('stealth scope resolution', () => {
  test('defaults to the target URL host and normalizes URLs / case', () => {
    expect(stealthScopeForUrl('https://SuiPay-Gateway.sui.io/v1/llm/workers')).toBe('suipay-gateway.sui.io');
    expect(resolveStealthScope({ stealth: true }, LIVE_URL)).toEqual({ scope: 'suipay-gateway.sui.io', fresh: false });
    expect(resolveStealthScope({ stealthScope: 'https://Example.com/x' }, LIVE_URL)).toEqual({ scope: 'example.com', fresh: false });
    expect(resolveStealthScope({ stealth: 'Other.Example' })).toEqual({ scope: 'other.example', fresh: false });
    expect(resolveStealthScope({}, LIVE_URL)).toBeNull();
    expect(resolveStealthScope({ stealth: false }, LIVE_URL)).toBeNull();
  });

  test('fresh scopes are one-time and re-derivable from the returned scope', () => {
    const a = resolveStealthScope({ stealth: true, fresh: true }, LIVE_URL)!;
    const b = resolveStealthScope({ stealth: true, fresh: true }, LIVE_URL)!;
    expect(a.scope.startsWith('suipay-gateway.sui.io' + FRESH_SCOPE_MARKER)).toBe(true);
    expect(a.scope).not.toBe(b.scope);
    expect(resolveStealthScope({ freshScope: a.scope })).toEqual({ scope: a.scope, fresh: true });
    expect(() => resolveStealthScope({ freshScope: 'example.com' })).toThrow();
  });
});

describe('stealth Sui identities', () => {
  test('per-scope ML-DSA-65 addresses are deterministic, unnamed and distinct from the main address and each other', () => {
    const agent = named();
    const a = agent.stealthSuiIdentity('suipay-gateway.sui.io');
    expect(a.address).toBe(agent.stealthSuiIdentity('https://suipay-gateway.sui.io/v1/llm/workers').address);
    expect(a.address).toBe(agent.forApp('suipay-gateway.sui.io').address);
    expect(a.address).not.toBe(agent.address);
    expect(a.address).not.toBe(agent.stealthSuiIdentity('other-merchant.example').address);
    expect(a.signer.name).toBeNull();
    expect(a.address).toMatch(/^0x[0-9a-f]{64}$/);
    const f = agent.stealthSuiIdentity('suipay-gateway.sui.io', { fresh: true });
    expect(f.fresh).toBe(true);
    expect(f.address).not.toBe(a.address);
    expect(agent.stealthSuiIdentity('suipay-gateway.sui.io', { freshScope: f.scope }).address).toBe(f.address);
  });
});

describe('stealth SuiPay settlement', () => {
  test('settles as the stealth address (proof payer = stealth), sponsored path uses the stealth signer', async () => {
    const agent = named();
    const stealth = agent.stealthSuiIdentity('suipay-gateway.sui.io').address;
    const gql = graphqlMock(stealth);
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const senders: string[] = [];
    const orig = PasskiAgent.prototype.executeSponsoredTransaction;
    PasskiAgent.prototype.executeSponsoredTransaction = async function (tx: Transaction) { tx.setSenderIfNotSet(this.address); senders.push((tx.getData() as any).sender); return 'DIG'; };
    try {
      const r = await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { stealth: true, suipay: { grantId: GRANT, accountId: ACCOUNT, sponsorGas: true }, fetch: f });
      expect(r.status).toBe(200);
      expect(senders).toEqual([stealth]);
      const paid = srv.calls.find((c) => c.headers.get('authorization')?.startsWith('Payment '));
      expect(proofPayer(paid!.headers.get('authorization')!)).toBe(stealth);
      expect(r.stealth).toEqual({ enabled: true, scope: 'suipay-gateway.sui.io', address: stealth, fresh: false });
      const all = JSON.stringify(r);
      expect(all).not.toContain('zq-stealth-bot');
      expect(all).not.toContain(agent.address);
      for (const c of srv.calls) expect(JSON.stringify([...c.headers])).not.toContain('zq-stealth-bot');
    } finally { PasskiAgent.prototype.executeSponsoredTransaction = orig; }
  });

  test('a grant delegated to the main address is refused in stealth mode and nothing falls back to the main key', async () => {
    const agent = named();
    const gql = graphqlMock(agent.address.toLowerCase());
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    let mainPaid = 0;
    (agent as any).executeTransaction = async () => { mainPaid++; return 'MAIN'; };
    await expect(agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { stealth: true, suipay: { grantId: GRANT }, fetch: f })).rejects.toThrow(/not the delegate/);
    expect(mainPaid).toBe(0);
  });

  test('stealth receipts are signed by the stealth key with palias empty unless revealPalias', async () => {
    const agent = named();
    const stealth = agent.stealthSuiIdentity('suipay-gateway.sui.io').address;
    const run = async (revealPalias: boolean) => {
      const gql = graphqlMock(stealth);
      const srv = mppServer(agent.fullName!);
      const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
      const orig = PasskiAgent.prototype.executeTransaction;
      PasskiAgent.prototype.executeTransaction = async function () { return 'DIG'; };
      const dir = mkdtempSync(join(tmpdir(), 'passki-stealth-q-'));
      try {
        return await agent.fetchWithSuiPay(LIVE_URL, { method: 'POST', body: '{}' }, { stealth: true, revealPalias, suipay: { grantId: GRANT }, fetch: f, walrusReceipt: { mode: 'queue', queueDir: dir } });
      } finally { PasskiAgent.prototype.executeTransaction = orig; rmSync(dir, { recursive: true, force: true }); }
    };
    const priv = await run(false);
    expect(priv.walrusReceipt?.ok).toBe(true);
    expect(priv.walrusReceipt!.envelope.receipt).toMatchObject({ protocol: 'suipay', palias: '', agentAddress: stealth });
    expect(JSON.stringify(priv)).not.toContain('zq-stealth-bot');
    const rev = await run(true);
    expect(rev.walrusReceipt!.envelope.receipt).toMatchObject({ palias: 'zq-stealth-bot.passki.eth', agentAddress: stealth });
    expect((rev.walrusReceipt as any).localOnly).toBe(true);
    expect(rev.stealth?.ownerPalias).toBe('zq-stealth-bot.passki.eth');
  });

  test('redactMainIdentity replaces the palias and main address anywhere in a JSON value', () => {
    const main = { palias: 'juno-agent.passki.eth', address: '0x' + 'ab'.repeat(32) };
    const st = '0x' + 'cd'.repeat(32);
    const out = redactMainIdentity({ a: 'paid by JUNO-agent.passki.eth', b: [main.address, { c: main.address.slice(2) }], n: 3 }, main, st);
    expect(out).toEqual({ a: 'paid by stealth', b: [st, { c: st.slice(2) }], n: 3 });
  });
});

describe('stealth SuiPay grant delegation', () => {
  const pureAddr = (d: any, arg: any) => Buffer.from(d.inputs[arg.Input].Pure.bytes, 'base64').toString('hex');
  test('dry-run grant is delegated to the stealth address for the scope', async () => {
    const agent = named();
    const stealth = agent.stealthSuiIdentity('suipay-gateway.sui.io').address;
    const r = await agent.createSuiPayGrant({ accountId: ACCOUNT, stealth: true, stealthScope: 'https://suipay-gateway.sui.io', budgetUsd: '0.01', maxPerPaymentUsd: 0.01, expiresInDays: 7, targets: [{ targetHash: TARGET, recipient: PAYTO, maxPerPayment: 10_000n }], dryRun: true });
    expect(r).toMatchObject({ dryRun: true, delegate: stealth, digest: null, policyBound: true, totalBudget: '10000', maxPerPayment: '10000', totalBudgetUsd: '0.01' });
    expect(r.stealth?.address).toBe(stealth);
    const plain = await agent.createSuiPayGrant({ accountId: ACCOUNT, budgetUsd: 0.05, maxPerPaymentUsd: 0.01, dryRun: true });
    expect(plain.delegate).toBe(agent.address);
    const other = '0x' + '77'.repeat(32);
    expect((await agent.createSuiPayGrant({ accountId: ACCOUNT, delegate: other, budgetUsd: 0.05, maxPerPaymentUsd: 0.01, dryRun: true })).delegate).toBe(other);
    await expect(agent.createSuiPayGrant({ accountId: ACCOUNT, delegate: other, stealthScope: 'x.example', dryRun: true })).rejects.toThrow(/either delegate or a stealth scope/);
    void pureAddr;
  });
});

describe('CLI stealth SuiPay flags', () => {
  const CLI = join(import.meta.dir, 'cli.ts');
  const dir = mkdtempSync(join(tmpdir(), 'passki-stealth-cli-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[]) => {
    const p = Bun.spawnSync([process.execPath, CLI, ...args], { env: { ...process.env, PASSKI_AGENT_DIR: dir, PASSKI_API: 'http://127.0.0.1:9', PASSKI_AGENT_KEY: '' } });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  test('suipay stealth-address and suipay grant --dry-run --stealth-scope', () => {
    expect(run(['init', 'zq-cli-stealth', '--no-claim']).code).toBe(0);
    const a = JSON.parse(run(['suipay', 'stealth-address', 'zq-cli-stealth', 'https://suipay-gateway.sui.io/v1/llm/workers']).out);
    expect(a).toMatchObject({ scope: 'suipay-gateway.sui.io', distinctFromMain: true });
    const g = JSON.parse(run(['suipay', 'grant', 'zq-cli-stealth', '--account', ACCOUNT, '--stealth-scope', 'suipay-gateway.sui.io', '--budget-usd', '$0.01', '--max-per-payment-usd', '0.01', '--expires-in-days', '7', '--target-hash', TARGET, '--recipient', PAYTO, '--dry-run']).out);
    expect(g).toMatchObject({ ok: true, dryRun: true, delegate: a.stealthAddress, totalBudgetUsd: '$0.01', maxPerPaymentUsd: '$0.01', policyBound: true });
    const d = JSON.parse(run(['suipay', 'grant', 'zq-cli-stealth', '--account', ACCOUNT, '--delegate', a.stealthAddress, '--budget-usd', '0.01', '--max-per-payment-usd', '0.01', '--dry-run']).out);
    expect(d.delegate).toBe(a.stealthAddress);
    const fresh = JSON.parse(run(['suipay', 'stealth-address', 'zq-cli-stealth', 'suipay-gateway.sui.io', '--stealth-fresh']).out);
    expect(fresh.fresh).toBe(true);
    expect(fresh.stealthAddress).not.toBe(a.stealthAddress);
    expect(JSON.parse(run(['suipay', 'stealth-address', 'zq-cli-stealth', 'suipay-gateway.sui.io', '--fresh-scope', fresh.scope]).out).stealthAddress).toBe(fresh.stealthAddress);
    expect(run(['suipay', 'nope']).code).not.toBe(0);
  });
});

describe('MCP stealth SuiPay tools', () => {
  const call = async (server: ReturnType<typeof createAgentMcpServer>, name: string, args: Record<string, unknown>) => {
    const res = await server.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const result = res!.result as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: !!result.isError, json: () => JSON.parse(result.content[0].text) };
  };

  test('schemas expose stealth options; stealth address + create grant (dryRun) handlers', async () => {
    const fetchTool = AGENT_MCP_TOOLS.find((t) => t.name === 'passki_suipay_fetch')!;
    expect(Object.keys(fetchTool.inputSchema.properties)).toEqual(expect.arrayContaining(['stealth', 'stealthScope', 'stealthFresh', 'freshScope', 'revealPalias']));
    expect(AGENT_MCP_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['passki_suipay_stealth_address', 'passki_suipay_create_grant']));
    const agent = named();
    const server = createAgentMcpServer(agent);
    const stealth = agent.stealthSuiIdentity('suipay-gateway.sui.io').address;
    const a = await call(server, 'passki_suipay_stealth_address', { scope: 'https://suipay-gateway.sui.io/v1/llm/workers' });
    expect(a.isError).toBe(false);
    expect(a.json()).toEqual({ scope: 'suipay-gateway.sui.io', stealthAddress: stealth, fresh: false, distinctFromMain: true });
    const g = await call(server, 'passki_suipay_create_grant', { accountId: ACCOUNT, stealthScope: 'suipay-gateway.sui.io', budgetUsd: 0.01, maxPerPaymentUsd: 0.01, dryRun: true });
    expect(g.json()).toMatchObject({ delegate: stealth, dryRun: true, totalBudgetUsd: '$0.01', maxPerPaymentUsd: '$0.01' });
  });

  test('passki_suipay_fetch stealth=true settles as the stealth address and hides the main palias', async () => {
    const agent = named();
    const stealth = agent.stealthSuiIdentity('suipay-gateway.sui.io').address;
    const gql = graphqlMock(stealth);
    const srv = mppServer();
    const f = (async (url: string, init: RequestInit = {}) => (String(url).includes('graphql') ? gql(String(url), init) : srv.f(url, init))) as typeof fetch;
    const orig = PasskiAgent.prototype.executeSponsoredTransaction;
    const senders: string[] = [];
    PasskiAgent.prototype.executeSponsoredTransaction = async function (tx: Transaction) { tx.setSenderIfNotSet(this.address); senders.push((tx.getData() as any).sender); return 'DIG'; };
    try {
      const r = await call(createAgentMcpServer(agent, { fetch: f }), 'passki_suipay_fetch', { url: LIVE_URL, method: 'POST', body: '{}', grantId: GRANT, accountId: ACCOUNT, sponsorGas: true, stealth: true });
      expect(r.isError).toBe(false);
      expect(senders).toEqual([stealth]);
      expect(r.json()).toMatchObject({ status: 200, stealth: { address: stealth, scope: 'suipay-gateway.sui.io' } });
      expect(JSON.stringify(r.json())).not.toContain('zq-stealth-bot');
    } finally { PasskiAgent.prototype.executeSponsoredTransaction = orig; }
  });

  test('passki_suipay_create_grant dryRun delegates to the stealth address', async () => {
    const agent = named();
    const g = await agent.createSuiPayGrant({ accountId: ACCOUNT, stealth: true, stealthScope: 'suipay-gateway.sui.io', budgetUsd: 0.01, maxPerPaymentUsd: 0.01, dryRun: true });
    expect(g.delegate).toBe(agent.stealthSuiIdentity('suipay-gateway.sui.io').address);
  });
});
