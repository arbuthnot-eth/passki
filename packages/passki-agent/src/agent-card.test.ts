
import { expect, test } from 'bun:test';
import { PasskiAgent, createAgentMcpServer } from './index.js';
import { createMemoryAgentCardStore, handleAgentCardAuthorize, handleAgentCardGet, handleAgentCardMint, handleAgentCardRevoke, handleStepUpApprove, handleStepUpGet, type AgentCardDeps } from '../../../src/server/agent-card.js';

const owner = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'cli-owner', parent: 'passki.eth' });
const agent = PasskiAgent.from({ ...PasskiAgent.generate().toKeyFile(), name: 'cli-bot', parent: 'passki.eth' });
const reg: Record<string, string> = { 'cli-owner': owner.address.toLowerCase(), 'cli-bot': agent.address.toLowerCase() };
const d: AgentCardDeps = { store: createMemoryAgentCardStore(), lookupPq: async (l) => ({ claimed: !!reg[l], pqAddress: reg[l] ?? null }) };

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const p = new URL(req.url).pathname;
    let m: RegExpMatchArray | null;
    if (p === '/api/agent-cards' && req.method === 'POST') return handleAgentCardMint(req, d);
    if ((m = p.match(/^\/api\/agent-cards\/step-up\/([^/]+)\/approve$/))) return handleStepUpApprove(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/step-up\/([^/]+)$/))) return handleStepUpGet(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)\/revoke$/))) return handleAgentCardRevoke(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)\/authorize$/))) return handleAgentCardAuthorize(req, m[1]!, d);
    if ((m = p.match(/^\/api\/agent-cards\/([^/]+)$/))) return handleAgentCardGet(req, m[1]!, d);
    return new Response('nf', { status: 404 });
  },
});
const api = 'http://localhost:' + server.port;
const dir = '/tmp/passki-card-cli-' + Date.now();
await Bun.write(dir + '/cli-owner.json', JSON.stringify(owner.toKeyFile()));
await Bun.write(dir + '/cli-bot.json', JSON.stringify(agent.toKeyFile()));

async function cli(...args: string[]) {
  const p = Bun.spawn([process.execPath, new URL('./cli.ts', import.meta.url).pathname, ...args, '--api', api], { env: { ...process.env, PASSKI_AGENT_DIR: dir }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let json: Record<string, unknown> = {};
  try { const parts = stdout.trim().split(/\n(?=\{)/); json = JSON.parse(parts[parts.length - 1]!); } catch { /* ignore */ }
  return { code, stdout, stderr, json };
}

test('card CLI: mint -> status -> authorize (approved / step-up exit 2) -> approve -> step-up-status -> revoke', async () => {
  const m = await cli('card', 'mint', 'cli-owner', '--agent', 'cli-bot.passki.eth', '--budget-usd', '$5', '--max-per-tx-usd', '1.00', '--step-up-usd', '0.05', '--origin', 'https://search.agent.s.brave.app', '--expires-in', '1d');
  expect(m.stderr).toBe('');
  expect(m.code).toBe(0);
  const cardId = String(m.json.cardId);
  const s = await cli('card', 'status', cardId);
  expect(s.json.remainingUsd).toBe(5);

  const a = await cli('card', 'authorize', 'cli-bot', cardId, '--amount-usd', '$0.003', '--payee', 'brave-search', '--origin', 'https://search.agent.s.brave.app');
  expect(a.code).toBe(0);
  expect(a.json.decision).toBe('approved');

  const b = await cli('card', 'authorize', 'cli-bot', cardId, '--amount-usd', '0.25', '--payee', 'brave-search', '--origin', 'https://search.agent.s.brave.app');
  expect(b.code).toBe(2);
  expect(b.json.decision).toBe('step_up_required');
  const stepUpId = String(b.json.stepUpId);
  expect((await cli('card', 'step-up-status', stepUpId)).json.status).toBe('pending');
  const ap = await cli('card', 'approve', 'cli-owner', stepUpId);
  expect(ap.code).toBe(0);
  expect((await cli('card', 'step-up-status', stepUpId)).json.status).toBe('approved');

  const denied = await cli('card', 'authorize', 'cli-bot', cardId, '--amount-usd', '0.01', '--payee', 'x', '--origin', 'https://evil.example');
  expect(denied.code).toBe(1);
  expect(denied.json.reason).toBe('origin_not_allowed');

  const mcp = createAgentMcpServer(agent, { api });
  const st = await mcp.callTool('passki_agent_card_status', { cardId });
  expect((st as { spentUsd: number }).spentUsd).toBeCloseTo(0.253, 9);
  const su = await mcp.callTool('passki_agent_card_status', { stepUpId });
  expect((su as { status: string }).status).toBe('approved');
  const au = await mcp.callTool('passki_agent_card_status', { cardId, amountUsd: '0.01', payee: 'brave-search', origin: 'https://search.agent.s.brave.app' });
  expect((au as { decision: string }).decision).toBe('approved');

  expect((await cli('card', 'revoke', 'cli-owner', cardId)).json.status).toBe('revoked');
  server.stop(true);
}, 60_000);
