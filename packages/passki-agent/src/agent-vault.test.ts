import { describe, expect, test } from 'bun:test';
import { PasskiAgent } from './index.js';
import { createAgentMcpServer } from './mcp.js';
import { inspectAgentVault, listAgentVaults, buildSpendTx, AgentVaultNotPublishedError, agentVaultPackageFromEnv } from './agent-vault.js';

const PKG = '0x' + 'ab'.repeat(32);
const OWNER = '0x' + '11'.repeat(32);
const HEIR = '0x' + '22'.repeat(32);
const VAULT = '0x' + '33'.repeat(32);
const BAG = '0x' + '66'.repeat(32);
const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'zq-vault-bot', parent: 'passki.eth' });
const AGENT = agent.address.toLowerCase();

const now = Date.now();
const vaultJson = {
  heir_alias: HEIR, agent: AGENT, lease_ms: '21600000', last_beat_ms: String(now - 1000), expires_ms: String(now + 86_400_000),
  window_ms: '86400000', window_limit: '1000', per_tx_cap: '400', pay_to: { contents: [] }, frozen: false, revoked: false,
  spend_log: [{ at_ms: String(now - 5000), amount: '250' }], balances: { id: BAG, size: '1' }, cap_count: '0',
};

const f = (async (_url: string, init: RequestInit) => {
  const q = JSON.parse(String(init.body)).query as string;
  let data: unknown;
  if (q.includes('dynamicFields')) data = { object: { dynamicFields: { nodes: [{ name: { json: { name: '2::sui::SUI' } }, value: { json: { value: '900' } } }] } } };
  else if (q.includes('VaultCreated')) data = { events: { nodes: [{ sender: { address: OWNER }, contents: { json: { vault_id: VAULT, heir_alias: HEIR, agent: AGENT } } }], pageInfo: { hasPreviousPage: false } } };
  else if (q.includes(VAULT)) data = { object: { asMoveObject: { contents: { type: { repr: PKG + '::agent_vault::AgentVault' }, json: vaultJson } } } };
  else if (q.includes(HEIR)) data = { object: { asMoveObject: { contents: { type: { repr: PKG + '::alias::PasskiAlias' }, json: { aliases: { contents: [OWNER] }, primary_alias: OWNER, ens_name: 'o.passki.eth', epoch: '1' } } } } };
  else data = { object: null };
  return new Response(JSON.stringify({ data }));
}) as unknown as typeof fetch;

describe('@passki/agent AgentVault helpers', () => {
  test('inspectAgentVault reports status, window budget, balances, heir and isAgent', async () => {
    const s = await inspectAgentVault(VAULT, { fetch: f, packageId: PKG, agentAddress: agent.address, nowMs: now });
    expect(s).not.toBeNull();
    expect(s!.status).toBe('active');
    expect(s!.spentInWindow).toBe(250n);
    expect(s!.remainingWindowBudget).toBe(750n);
    expect(s!.balances).toEqual([{ coinType: '0x2::sui::SUI', amount: 900n }]);
    expect(s!.heir?.controllers).toEqual([OWNER]);
    expect(s!.isAgent).toBe(true);
    expect(await inspectAgentVault(BAG, { fetch: f, packageId: PKG })).toBeNull();
  });

  test('unpublished package is reported clearly; env override works', async () => {
    await expect(inspectAgentVault(VAULT, { fetch: f, packageId: null })).rejects.toThrow(AgentVaultNotPublishedError);
    expect(agentVaultPackageFromEnv(undefined, { PASSKI_ALIAS_PACKAGE: PKG })).toBe(PKG);
    expect(agentVaultPackageFromEnv(undefined, {})).toBeNull();
    const refs = await listAgentVaults({ agent: AGENT }, { fetch: f, packageId: PKG });
    expect(refs.map((r) => r.vaultId)).toEqual([VAULT]);
  });

  test('builders are re-exported for agents', () => {
    const tx = buildSpendTx({ sender: AGENT, vaultId: VAULT, heirAliasId: HEIR, amount: 10, recipient: OWNER, packageId: PKG });
    expect((tx.getData() as any).commands[0].MoveCall.function).toBe('spend');
  });

  test('MCP passki_agent_vault_status returns JSON with string bigints or a clear unpublished error', async () => {
    const s = createAgentMcpServer(agent, { fetch: f });
    const call = async (args: Record<string, unknown>) => {
      const res = await s.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'passki_agent_vault_status', arguments: args } });
      const r = res!.result as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: !!r.isError, text: r.content[0].text };
    };
    const prev = process.env.PASSKI_ALIAS_PACKAGE;
    delete process.env.PASSKI_ALIAS_PACKAGE;
    try {
      const unpub = await call({ vaultId: VAULT });
      expect(unpub.isError).toBe(true);
      expect(unpub.text).toMatch(/not published/);
      const ok = await call({ vaultId: VAULT, packageId: PKG });
      expect(ok.isError).toBe(false);
      const j = JSON.parse(ok.text);
      expect(j).toMatchObject({ found: true, status: 'active', remainingWindowBudget: '750', isAgent: true });
      const missing = JSON.parse((await call({ vaultId: BAG, packageId: PKG })).text);
      expect(missing).toEqual({ found: false, vaultId: BAG });
    } finally {
      if (prev !== undefined) process.env.PASSKI_ALIAS_PACKAGE = prev;
    }
  });
});
