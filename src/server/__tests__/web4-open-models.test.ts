import { describe, expect, test } from 'bun:test';
import {
  OPEN_MODELS,
  handleModelsRequest,
  planChat,
  renderWeb4AiConsoleHtml,
  resolveOpenModel,
  runWeb4ChatCompletion,
} from '../web4-open-models.js';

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
    expect(res.passki.toolTrace).toHaveLength(1);
    expect(res.passki.toolTrace[0]?.tool).toBe('create_pay_link');
  });

  test('GET /api/ai/v1/models and GET /ai reflect updated models, reasoning controls, and Buy 100 calls link', async () => {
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
    expect(html).toContain('href="/demo"');
    expect(html).toContain('/?buy=deepseek');
    expect(html).not.toContain('.innerHTML');
  });
});

describe('wrangler.jsonc production defaults', () => {
  test('uses current compatibility_date, enables traces, and binds SIGNIN_STATS Analytics Engine', async () => {
    const raw = await Bun.file(new URL('../../../wrangler.jsonc', import.meta.url)).text();
    const compat = raw.match(/"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/);
    expect(compat?.[1]).toBeDefined();
    expect(compat![1] >= '2026-12-01').toBe(true);

    // Strip single-line comments so commented-out bindings cannot pass the test.
    const uncommented = raw.replace(/^\s*\/\/.*$/gm, '');
    expect(uncommented).toMatch(/"traces"\s*:\s*\{[^}]*"enabled"\s*:\s*true/);
    expect(uncommented).toMatch(/"analytics_engine_datasets"\s*:\s*\[\s*\{[^}]*"binding"\s*:\s*"SIGNIN_STATS"[^}]*"dataset"\s*:\s*"passki_signin"/);
  });
});
