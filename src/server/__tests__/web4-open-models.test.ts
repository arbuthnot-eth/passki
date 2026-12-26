import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_OPEN_MODEL_ID,
  OPEN_MODELS,
  handleChatCompletionsRequest,
  quotaWeightOf,
  handleModelsRequest,
  planChat,
  renderWeb4AiConsoleHtml,
  PASSKI_WEB3_TOOLS,
  resolveOpenModel,
  runWeb4ChatCompletion,
} from '../web4-open-models.js';
import { PAID_MODELS } from '../openrouter-suipay.js';

const RETIRED_CF_MODELS = [
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
  '@cf/google/gemma-3-12b-it',
];

describe('Workers AI open model catalog', () => {
  test('includes DeepSeek V4.1 Flash 1214 and Gemma 4 26B A4B, and excludes retired Workers AI models', () => {
    const cfModels = OPEN_MODELS.map((m) => m.cfModel);
    for (const retired of RETIRED_CF_MODELS) expect(cfModels).not.toContain(retired);

    const ds = OPEN_MODELS.find((m) => m.id === 'deepseek-v4.1-flash-1214');
    expect(ds).toBeDefined();
    expect(ds?.cfModel).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1214');
    expect(ds?.license).toBe('MIT');
    expect(ds?.contextWindow).toBe(1_048_576);
    expect(ds?.supportsTools).toBe(true);
    expect(ds?.defaultReasoningEffort).toBe('low');

    const gemma = OPEN_MODELS.find((m) => m.id === 'gemma-4-26b');
    expect(gemma).toBeDefined();
    expect(gemma?.cfModel).toBe('@cf/google/gemma-4-26b-a4b-it');
    expect(gemma?.contextWindow).toBe(256_000);
    expect(gemma?.supportsTools).toBe(true);
  });

  test('legacy retired model IDs alias to their active replacements instead of falling back to Llama', () => {
    expect(resolveOpenModel('deepseek-r1-32b').id).toBe('deepseek-v4.1-flash-1214');
    expect(resolveOpenModel('@cf/deepseek-ai/deepseek-r1-distill-qwen-32b').id).toBe('deepseek-v4.1-flash-1214');
    expect(resolveOpenModel('deepseek-v4.1-flash').id).toBe('deepseek-v4.1-flash-1214');
    expect(resolveOpenModel('@cf/deepseek-ai/deepseek-v4.1-flash-1017').id).toBe('deepseek-v4.1-flash-1214');
    expect(resolveOpenModel('gemma-4-26b-a4b').id).toBe('gemma-4-26b');
    expect(resolveOpenModel('gemma-3-12b').id).toBe('gemma-4-26b');
    expect(resolveOpenModel('@cf/google/gemma-3-12b-it').id).toBe('gemma-4-26b');
  });

  test('planChat applies default reasoning_effort and larger default output budget only when reasoning is active', () => {
    const def = planChat({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] });
    expect(def.reasoningEffort).toBe('low');
    expect(def.maxTokens).toBe(1024);

    const noneDefault = planChat({
      model: 'deepseek-v4.1-flash-1214',
      reasoning_effort: 'none',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(noneDefault.reasoningEffort).toBe('none');
    expect(noneDefault.maxTokens).toBe(768);

    const explicit = planChat({
      model: 'deepseek-v4.1-flash-1214',
      reasoning_effort: 'none',
      max_tokens: 256,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(explicit.reasoningEffort).toBe('none');
    expect(explicit.maxTokens).toBe(256);

    const badEffort = planChat({
      model: 'deepseek-v4.1-flash-1214',
      reasoning_effort: 'turbo' as never,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(badEffort.reasoningEffort).toBe('low');

    const llama = planChat({ model: 'llama-3.3-70b', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] });
    expect(llama.reasoningEffort).toBeUndefined();
  });

  test('runWeb4ChatCompletion passes reasoning_effort on both tool-call passes and extracts reasoning_content', async () => {
    const seen: Array<{ model: string; input: Record<string, unknown> }> = [];
    let callNum = 0;
    const env = {
      AI: {
        async run(model: string, input: Record<string, unknown>) {
          seen.push({ model, input });
          callNum++;
          if (callNum === 1) {
            return {
              choices: [
                {
                  message: {
                    content: '',
                    reasoning_content: 'need pay link',
                    tool_calls: [{ id: 'c1', function: { name: 'create_pay_link', arguments: JSON.stringify({ handle: 'brando', amountUsd: 10 }) } }],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            };
          }
          return {
            choices: [
              {
                message: {
                  content: 'Here is the $10 link for brando.',
                  reasoning_content: 'formatted verified link',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          };
        },
      },
    };
    const res = await runWeb4ChatCompletion(
      { model: 'deepseek-v4.1-flash-1214', passki_tools: true, messages: [{ role: 'user', content: 'Pay link for brando $10' }] },
      { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false },
      env,
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]?.model).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1214');
    expect(seen[0]?.input.reasoning_effort).toBe('low');
    expect(seen[1]?.input.reasoning_effort).toBe('low');
    expect(res.choices[0]?.message.content).toBe('Here is the $10 link for brando.');
    expect(res.choices[0]?.message.reasoning).toBe('formatted verified link');
    expect(res.choices[0]?.message.reasoning_content).toBe('formatted verified link');
    expect(res.passki.toolTrace).toHaveLength(1);
    expect(res.passki.toolTrace[0]?.tool).toBe('create_pay_link');
  });

  test('planChat preserves assistant reasoning_content and normalizes reasoning to reasoning_content', () => {
    const withContent = planChat({
      model: 'deepseek-v4.1-flash-1214',
      messages: [
        { role: 'user', content: 'Pay link for brando $10' },
        { role: 'assistant', content: 'Here is the link.', reasoning_content: 'need pay link' } as never,
        { role: 'user', content: 'Make it $20 instead' },
      ],
    });
    const assistant = withContent.convo.find((m) => m.role === 'assistant');
    expect(assistant).toEqual({
      role: 'assistant',
      content: 'Here is the link.',
      reasoning_content: 'need pay link',
    });

    const fromReasoning = planChat({
      model: 'deepseek-v4.1-flash-1214',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello', reasoning: 'thinking about hi' } as never,
        { role: 'user', content: 'again' },
      ],
    });
    expect(fromReasoning.convo.find((m) => m.role === 'assistant')).toEqual({
      role: 'assistant',
      content: 'hello',
      reasoning_content: 'thinking about hi',
    });
  });

  test('runWeb4ChatCompletion sends preserved reasoning_content upstream on env.AI.run', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const env = {
      AI: {
        async run(_model: string, input: Record<string, unknown>) {
          seen.push(input);
          return {
            choices: [{ message: { content: 'done', reasoning_content: 'second turn thought' } }],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
          };
        },
      },
    };
    const res = await runWeb4ChatCompletion(
      {
        model: 'deepseek-v4.1-flash-1214',
        passki_tools: false,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello', reasoning_content: 'first turn thought' } as never,
          { role: 'user', content: 'again' },
        ],
      },
      { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false },
      env,
    );
    const messages = seen[0]?.messages as Array<Record<string, unknown>>;
    expect(messages.find((m) => m.role === 'assistant')).toEqual({
      role: 'assistant',
      content: 'hello',
      reasoning_content: 'first turn thought',
    });
    expect(res.choices[0]?.message.reasoning).toBe('second turn thought');
    expect(res.choices[0]?.message.reasoning_content).toBe('second turn thought');
  });

  test('Web3 tool-calling follow-up attaches first-turn reasoning as reasoning_content', async () => {
    const seen: Array<{ model: string; input: Record<string, unknown> }> = [];
    let callNum = 0;
    const env = {
      AI: {
        async run(model: string, input: Record<string, unknown>) {
          seen.push({ model, input });
          callNum++;
          if (callNum === 1) {
            return {
              choices: [
                {
                  message: {
                    content: '',
                    reasoning_content: 'need pay link',
                    tool_calls: [{ id: 'c1', function: { name: 'create_pay_link', arguments: JSON.stringify({ handle: 'brando', amountUsd: 10 }) } }],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            };
          }
          return {
            choices: [{ message: { content: 'Here is the $10 link for brando.', reasoning_content: 'formatted verified link' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          };
        },
      },
    };
    await runWeb4ChatCompletion(
      { model: 'deepseek-v4.1-flash-1214', passki_tools: true, messages: [{ role: 'user', content: 'Pay link for brando $10' }] },
      { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false },
      env,
    );
    expect(seen).toHaveLength(2);
    const secondMessages = seen[1]?.input.messages as Array<Record<string, unknown>>;
    const followUpAssistant = secondMessages.find((m) => m.role === 'assistant');
    expect(followUpAssistant?.reasoning_content).toBe('need pay link');
    expect(seen[1]?.input.tools).toEqual(PASSKI_WEB3_TOOLS);
  });

  test('Web3 tool-calling follow-up keeps tools so DeepSeek retains reasoning_content, and replays native tool messages', async () => {
    const seen: Array<{ model: string; input: Record<string, unknown> }> = [];
    let callNum = 0;
    const env = {
      AI: {
        async run(model: string, input: Record<string, unknown>) {
          seen.push({ model, input });
          callNum++;
          if (callNum === 1) {
            return {
              choices: [
                {
                  message: {
                    content: '',
                    reasoning_content: 'need pay link',
                    tool_calls: [{ id: 'c1', function: { name: 'create_pay_link', arguments: JSON.stringify({ handle: 'brando', amountUsd: 10 }) } }],
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            };
          }
          return {
            choices: [{ message: { content: 'Here is the $10 link for brando.', reasoning_content: 'formatted verified link' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          };
        },
      },
    };
    const res = await runWeb4ChatCompletion(
      { model: 'deepseek-v4.1-flash-1214', passki_tools: true, messages: [{ role: 'user', content: 'Pay link for brando $10' }] },
      { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false },
      env,
    );
    expect(seen).toHaveLength(2);
    expect(seen[1]?.input.tools).toEqual(PASSKI_WEB3_TOOLS);
    const secondMessages = seen[1]?.input.messages as Array<Record<string, unknown>>;
    const followUpAssistant = secondMessages.find((m) => m.role === 'assistant' && m.reasoning_content === 'need pay link');
    expect(followUpAssistant?.tool_calls).toEqual([
      { id: 'c1', type: 'function', function: { name: 'create_pay_link', arguments: JSON.stringify({ handle: 'brando', amountUsd: 10 }) } },
    ]);
    const toolMsg = secondMessages.find((m) => m.role === 'tool');
    expect(toolMsg?.tool_call_id).toBe('c1');
    expect(toolMsg?.name).toBe('create_pay_link');
    expect(String(toolMsg?.content || '')).toContain('brando');
    expect(res.choices[0]?.message.content).toBe('Here is the $10 link for brando.');
  });

  test('Web3 tool-calling follow-up falls back to tool summaries when the second turn is empty or another tool call', async () => {
    for (const second of [
      { choices: [{ message: { content: '' }, finish_reason: 'stop' }] },
      { choices: [{ message: { content: '', tool_calls: [{ id: 'c2', function: { name: 'create_pay_link', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] },
    ]) {
      let callNum = 0;
      const env = {
        AI: {
          async run() {
            callNum++;
            if (callNum === 1) {
              return {
                choices: [{
                  message: {
                    content: '',
                    reasoning_content: 'need pay link',
                    tool_calls: [{ id: 'c1', function: { name: 'create_pay_link', arguments: JSON.stringify({ handle: 'brando', amountUsd: 10 }) } }],
                  },
                }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              };
            }
            return { ...second, usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } };
          },
        },
      };
      const res = await runWeb4ChatCompletion(
        { model: 'deepseek-v4.1-flash-1214', passki_tools: true, messages: [{ role: 'user', content: 'Pay link for brando $10' }] },
        { mode: 'community', label: null, verifiedHandle: null, verifiedAddress: null, postQuantum: false },
        env,
      );
      expect(res.choices[0]?.message.content).toContain('Created');
      expect(res.choices[0]?.message.content).toContain('brando');
      expect(res.passki.toolTrace).toHaveLength(1);
    }
  });

  test('planChat preserves caller-supplied assistant tool_calls and role tool messages', () => {
    const plan = planChat({
      model: 'deepseek-v4.1-flash-1214',
      messages: [
        { role: 'user', content: 'Pay link for brando $10' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'need pay link',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'create_pay_link', arguments: '{"handle":"brando","amountUsd":10}' } }],
        } as never,
        { role: 'tool', content: '{"ok":true}', tool_call_id: 'c1', name: 'create_pay_link' },
        { role: 'user', content: 'Make it $20 instead' },
      ],
    });
    expect(plan.convo.find((m) => m.role === 'assistant')).toEqual({
      role: 'assistant',
      content: '',
      reasoning_content: 'need pay link',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'create_pay_link', arguments: '{"handle":"brando","amountUsd":10}' } }],
    });
    expect(plan.convo.find((m) => m.role === 'tool')).toEqual({
      role: 'tool',
      content: '{"ok":true}',
      tool_call_id: 'c1',
      name: 'create_pay_link',
    });
  });

  test('GET /api/ai/v1/models and GET /ai reflect updated models, and reasoning controls', async () => {
    const modelsJson = await handleModelsRequest().json() as {
      data: Array<{ id: string; passki: { upstreamModel: string; reasoning?: boolean } }>;
      passki: { payment: { suipay: { note: string } } };
    };
    const ds = modelsJson.data.find((m) => m.id === 'deepseek-v4.1-flash-1214');
    expect(ds?.passki.upstreamModel).toBe('@cf/deepseek-ai/deepseek-v4.1-flash-1214');
    expect(ds?.passki.reasoning).toBe(true);
    expect(modelsJson.passki.payment.suipay.note).toContain('/api/ai/v1/openrouter/deepseek-v4.1-flash-1214');
    expect(modelsJson.passki.payment.suipay.note).toContain('$0.005');

    const html = renderWeb4AiConsoleHtml();
    expect(html).toContain('DeepSeek V4.1 Flash 1214');
    expect(html).toContain('Gemma 4 26B');
    expect(html).not.toContain('DeepSeek-R1 Distill');
    expect(html).not.toContain('Gemma 3');
    expect(html).toContain('value="deepseek-v4.1-flash-1214" selected');
    expect(html).toContain('id="ai-effort"');
    expect(html).toContain('thinking-body');
    expect(html).toContain('reasoning_content');
    expect(html).toContain('msg.reasoning_content || msg.reasoning');
    expect(html).toContain('href="/demo"');
    expect(html).toContain('href="/?buy=deepseek"'); // the Buy 100 calls dialog
    expect(html).not.toContain('.innerHTML');
  });

  test('GET /ai offers OpenRouter models only once they are checked, and counts only what is offered', async () => {
    const html = renderWeb4AiConsoleHtml();
    const shown = await new HTMLRewriter().on('template, script', { element(e) { e.remove(); } }).transform(new Response(html)).text();
    for (const m of PAID_MODELS) {
      const offered = Boolean(m.cfModel);
      expect(shown.includes(`<option value="${m.id}" `) && shown.includes(`<td><code>${m.id}</code></td>`)).toBe(offered);
      if (!offered) expect(shown).not.toContain(m.id); // examples too
      if (!offered) expect(html.match(new RegExp(`data-paid-more="${m.id.replaceAll('.', '\\.')}"`, 'g'))?.length).toBe(2);
    }
    expect(shown).toContain(`<span id="paid-count">${PAID_MODELS.filter((m) => m.cfModel).length}</span>`);
    expect(shown).not.toMatch(/14 paid|14 frontier|fourteen/i);
    expect(html).toContain('d.available !== true');
  });

  test('GET /ai lists every free and paid model, with prices and a paid switcher snippet', () => {
    const html = renderWeb4AiConsoleHtml();
    expect(OPEN_MODELS).toHaveLength(9);
    expect(PAID_MODELS).toHaveLength(14);
    for (const m of OPEN_MODELS) {
      expect(html).toContain(`value="${m.id}"`);
      expect(html).toContain(m.name);
    }
    expect(html).toContain('inkling-2-small');
    expect(html).toContain('llama-4-scout-17b-16e-instruct');
    expect(html).toContain('Cloudflare Open Frontier');
    expect(html).toContain('OpenRouter Frontier');
    for (const m of PAID_MODELS) {
      expect(html).toContain(m.id);
      expect(html).toContain(m.name);
      expect(html).toContain('$' + String(m.priceUsdcMicros / 1e6));
      expect(html).toContain('$' + String(m.declaredAgentPriceUsdcMicros / 1e6));
    }
    expect(html).toContain('POST /api/ai/v1/openrouter/chat/completions');
    expect(html).toContain('id="paid-curl"');
    expect(html).toContain('id="paid-model"');
    expect(html).toContain('class="table-wrap"');
    expect(html).toContain('max-width:100%');
    expect(html).toContain('/api/ai/v1/chat/completions');
    expect(html).not.toContain('.innerHTML');
  });
});

// Original seven checked live on Workers AI on 2026-12-22. inkling-2-small and llama-4-scout IDs confirmed from Cloudflare docs.
const LIVE_CHECKED_CF_MODELS = [
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/zai-org/glm-5.3',
  '@cf/openai/gpt-oss-120b',
  '@cf/qwen/qwen3.8-27b',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/openai/gpt-oss-20b',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/thinkingmachines/inkling-2-small',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
];

describe('Current open model catalog (2026-12)', () => {
  test('serves only models checked live on Workers AI, with tools, and DeepSeek V4.1 Flash first as the default', () => {
    for (const m of OPEN_MODELS) {
      expect(LIVE_CHECKED_CF_MODELS).toContain(m.cfModel);
      expect(m.supportsTools).toBe(true);
    }
    expect(OPEN_MODELS[0].id).toBe('deepseek-v4.1-flash-1214');
    expect(DEFAULT_OPEN_MODEL_ID).toBe(OPEN_MODELS[0].id);
    expect(resolveOpenModel('').id).toBe('deepseek-v4.1-flash-1214');
    for (const id of ['glm-5.3', 'gpt-oss-120b', 'qwen3.8-27b', 'gpt-oss-20b', 'inkling-2-small', 'llama-4-scout-17b-16e-instruct']) expect(resolveOpenModel(id).id).toBe(id);
  });

  test('ids and aliases are unique, so no request can match two models', () => {
    const names = OPEN_MODELS.flatMap((m) => [m.id, m.cfModel, ...(m.aliases ?? [])].map((x) => x.toLowerCase()));
    expect(new Set(names).size).toBe(names.length);
  });

  test('older ids keep working through aliases', () => {
    expect(resolveOpenModel('llama-3.1-8b').id).toBe('gpt-oss-20b');
    expect(resolveOpenModel('@cf/meta/llama-3.1-8b-instruct-fast').id).toBe('gpt-oss-20b');
    expect(resolveOpenModel('qwen-2.5-coder-32b').id).toBe('qwen3.8-27b');
    expect(resolveOpenModel('llama-3.3-70b').id).toBe('llama-3.3-70b');
  });

  test('every model has a quota weight of at least 1, and GLM-5.3 costs more than DeepSeek', () => {
    for (const m of OPEN_MODELS) expect(quotaWeightOf(m)).toBeGreaterThanOrEqual(1);
    expect(quotaWeightOf(resolveOpenModel('glm-5.3'))).toBeGreaterThan(quotaWeightOf(resolveOpenModel('deepseek-v4.1-flash-1214')));
    expect(quotaWeightOf({ ...OPEN_MODELS[0], quotaWeight: undefined })).toBe(1);
    expect(quotaWeightOf({ ...OPEN_MODELS[0], quotaWeight: 0 })).toBe(1);
  });

  test('GET /models lists each model with its quota weight and aliases', async () => {
    const body = await handleModelsRequest().json() as any;
    const glm = body.data.find((m: any) => m.id === 'glm-5.3');
    expect(glm.passki.quotaWeight).toBe(4);
    expect(glm.passki.upstreamModel).toBe('@cf/zai-org/glm-5.3');
    const small = body.data.find((m: any) => m.id === 'gpt-oss-20b');
    expect(small.passki.aliases).toContain('llama-3.1-8b');
  });

  test('chat charges quota tokens times the model weight, and reserves the weighted worst case', async () => {
    const calls: { reserve: number[]; settle: Array<[number, number]> } = { reserve: [], settle: [] };
    const agent = {
      reserve: async (n: number) => { calls.reserve.push(n); return { ok: true, usedToday: n }; },
      settle: async (r: number, c: number) => { calls.settle.push([r, c]); return { usedToday: c }; },
      refund: async () => {},
      usage: async () => ({}),
    };
    const env: any = {
      AI: { run: async () => ({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 } }) },
      PASSKI_AI_AGENT: {},
    };
    const body = JSON.stringify({ model: 'glm-5.3', passki_tools: false, messages: [{ role: 'user', content: 'hi' }] });
    const req = new Request('https://passki.xyz/api/ai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body });
    const res = await handleChatCompletionsRequest(req, env, async () => null, async () => agent as any);
    expect(res.status).toBe(200);
    const out = await res.json() as any;
    expect(out.model).toBe('glm-5.3');
    expect(out.passki.quota.quotaWeight).toBe(4);
    expect(out.passki.receipt.chargedTokens).toBe(30 * 4);
    expect(calls.reserve[0] % 4).toBe(0);
    expect(calls.settle[0][1]).toBe(120);
  });

  test('an anonymous GLM-5.3 call with tools is over the daily limit, and the error says why and what to do', async () => {
    const env: any = { AI: { run: async () => { throw new Error('must not run'); } }, PASSKI_AI_AGENT: {} };
    const body = JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] });
    const req = new Request('https://passki.xyz/api/ai/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body });
    const res = await handleChatCompletionsRequest(req, env, async () => null, async () => { throw new Error('must not reserve'); });
    expect(res.status).toBe(400);
    const msg = (await res.json() as any).error.message as string;
    expect(msg).toContain('counts 4x');
    expect(msg).toContain('deepseek-v4.1-flash-1214');
    expect(msg).toContain('Signed .passki.eth agents');
  });
});
