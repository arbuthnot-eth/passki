import { describe, expect, test } from 'bun:test';
import { OPENROUTER_ROUTE_PATH, PASS_MAX_PROMPT_BYTES, handleOpenRouterDeepSeek } from '../openrouter-suipay.js';
import { planChat } from '../web4-open-models.js';

const big = 'x'.repeat(PASS_MAX_PROMPT_BYTES + 1);
const user = { role: 'user', content: 'hi' };
const tool = (description: string) => ({ type: 'function', function: { name: 'f', description } });

async function paid(body: Record<string, unknown>) {
  const seen: unknown[] = [];
  let taken = 0;
  const ledger = { takeCall: async () => { taken++; return { state: 'go', token: 't', left: 1 }; }, callDone: async () => {}, giveCallBack: async () => true };
  const env = { PASSKI_LICENSE_LEDGER: {}, AI: { run: async (_m: string, input: unknown) => { seen.push(input); return { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }; } } };
  const res = await handleOpenRouterDeepSeek(new Request(`https://passki.xyz${OPENROUTER_ROUTE_PATH}`, { method: 'POST', headers: { 'x-passki-pass': 's' }, body: JSON.stringify(body) }), env as never, { getLedger: async () => ledger, resolveName: async () => [] } as never);
  return { res, seen, taken };
}

describe('everything the model is sent counts toward the prompt limit', () => {
  const cases: Record<string, Record<string, unknown>> = {
    tools: { prompt: 'hi', tools: [tool(big)] },
    tool_choice: { prompt: 'hi', tool_choice: { type: 'function', function: { name: big } } },
    'tool message name': { messages: [user, { role: 'tool', content: 'r', tool_call_id: 'c1', name: big }] },
    'assistant tool_calls': { messages: [user, { role: 'assistant', content: null, tool_calls: [tool(big)] }] },
  };
  for (const [name, body] of Object.entries(cases)) {
    test(`oversized ${name}: refused before the model runs or a pass call is used`, async () => {
      const { res, seen, taken } = await paid(body);
      expect(res.status).toBe(400);
      expect(seen).toHaveLength(0);
      expect(taken).toBe(0);
    });
  }

  test('normal tools are forwarded, and streamed tool calls reach the caller', async () => {
    const { res, seen } = await paid({ prompt: 'hi', stream: true, tools: [tool('ok')], tool_choice: 'auto' });
    expect(res.status).toBe(200);
    expect(seen[0]).toMatchObject({ tools: [tool('ok')], tool_choice: 'auto' });
    expect(await res.text()).toContain('"tool_calls":[{"index":0,"id":"c1"');
  });

  test('pass calls on /chat/completions count tool fields too', () => {
    const p = planChat({ messages: [user, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: big } }] }, { role: 'tool', content: 'r', tool_call_id: 'c1', name: 'f' }] } as never);
    expect(p.rawPromptBytes).toBeGreaterThan(PASS_MAX_PROMPT_BYTES);
    expect(p.convo.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1', name: 'f' });
  });
});
